//! Database connections held by the app, addressed by id.
//!
//! SQLite runs natively through rusqlite, on the file in place. It used to be
//! loaded whole into the webview through sql.js and saved by rewriting the
//! file, which capped database size at what fits in memory twice and made
//! sharing the file with an agent a matter of careful locking.
//!
//! Postgres keeps a small pool for the grid and metadata, plus one dedicated
//! session per connection for the SQL editor, so a `BEGIN` typed in the editor
//! stays on the connection that will see the `COMMIT`. MySQL and MariaDB
//! (mysql.rs), SQL Server (mssql.rs) and Oracle (oracle.rs) work the same way.

#[cfg(test)]
mod bridge;
pub mod datafile;
pub mod mssql;
pub mod mysql;
pub mod oracle;
pub mod postgres;
mod scan;
pub mod sqlite;
pub mod ssh;
mod tls;
pub mod value;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Manager, State};
use tokio::sync::RwLock;

/// How a run behaves. Every field defaults, so metadata queries send nothing.
#[derive(Deserialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct RunOptions {
    /// Rows kept per result set. The rest are counted as truncated, not held.
    pub max_rows: Option<usize>,
    /// Lets `db_cancel` find this run.
    pub query_id: Option<String>,
    /// Wrap every statement in one transaction, rolled back on the first error.
    pub transaction: bool,
    /// Keep going after a failed statement. Ignored inside a transaction.
    pub continue_on_error: bool,
    /// Ask the server to stop producing rows once `max_rows` is reached.
    /// Only honoured for a single statement, where nothing else can be hit.
    /// A transaction pooler has no stable backend to signal, so the extra rows
    /// are dropped here and the server runs the statement out.
    pub stop_at_limit: bool,
    /// Send blobs whole rather than as a size (exports).
    pub full_blobs: bool,
    /// Servers: run on the editor's own session instead of the pool.
    pub session: bool,
    /// Change nothing, whatever the SQL says. SQLite refuses any statement
    /// that would write and sets `query_only` for the run; Postgres runs on
    /// the pool in a READ ONLY transaction that is always rolled back, one
    /// statement per string. For agents' reads, where the classifier that
    /// decided this was a read is the thing being guarded against. MySQL and
    /// Oracle do as Postgres does. SQL Server has no READ ONLY transaction:
    /// only a single SELECT gets past its scanner, and is rolled back.
    pub read_only: bool,
    /// With `transaction`: roll the run back if its INSERT, UPDATE and DELETE
    /// statements change more rows than this. The limit agents' direct writes
    /// are held to, enforced when they run rather than only when previewed.
    pub max_changes: Option<u64>,
}

/// The error a run gets when it changes more rows than `max_changes` allows.
pub fn too_many_changes(statement: usize, changed: u64, limit: u64) -> RunError {
    RunError {
        statement,
        message: format!(
            "Rolled back, nothing changed: this would change {changed} rows, more than the {limit} allowed."
        ),
        code: Some("TooManyChanges".into()),
        cancelled: false,
        position: None,
    }
}

#[derive(Serialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StatementResult {
    /// Index into the statements the request carried.
    pub statement: usize,
    pub columns: Vec<String>,
    pub column_types: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    /// Whether the statement produces a result set, even an empty one.
    pub returns_rows: bool,
    /// Rows changed, as the engine reports them.
    pub rows_affected: u64,
    /// More rows existed than `max_rows`.
    pub truncated: bool,
    pub elapsed_ms: u64,
}

impl StatementResult {
    pub fn new(statement: usize) -> Self {
        Self {
            statement,
            ..Default::default()
        }
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RunError {
    pub statement: usize,
    pub message: String,
    /// SQLSTATE for Postgres, the extended result code name for SQLite, the
    /// error number for SQL Server, and ORA-00942 and the like for Oracle.
    pub code: Option<String>,
    pub cancelled: bool,
    /// 1-based character offset of the error in the statement, when known.
    pub position: Option<usize>,
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RunResponse {
    pub results: Vec<StatementResult>,
    pub errors: Vec<RunError>,
    /// The run's own transaction was rolled back after an error.
    pub rolled_back: bool,
    /// A transaction the user opened is still open on this connection.
    pub in_transaction: bool,
    pub elapsed_ms: u64,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct OpenInfo {
    pub id: String,
    pub engine: String,
    pub server_version: String,
    /// Opened read-only because the file or role refuses writes.
    pub read_only: bool,
    /// Where an agent should connect: the tunnel's local end when there is one.
    pub agent_host: Option<String>,
    pub agent_port: Option<u16>,
    /// Things the user should know about how the connection was made.
    pub notices: Vec<String>,
}

pub enum Connection {
    Sqlite(sqlite::SqliteConn),
    Postgres(Box<postgres::PgConn>),
    MySql(Box<mysql::MyConn>),
    MsSql(Box<mssql::MsConn>),
    Oracle(Box<oracle::OraConn>),
}

/// What `db_cancel` needs to stop a run.
pub enum Canceller {
    Sqlite {
        interrupt: Arc<rusqlite::InterruptHandle>,
        cancelled: Arc<AtomicBool>,
    },
    /// Direct connection, or a session-mode pooler: the backend process stays
    /// put, so `pg_cancel_backend` names this run.
    Postgres {
        pool: sqlx::PgPool,
        pid: i32,
        cancelled: Arc<AtomicBool>,
    },
    /// Transaction-mode pooler. The backend process changes with every
    /// transaction, so a pid would cancel someone else. Wake the run and let
    /// it drop the connection; the server is not signalled.
    PostgresDetach {
        notify: Arc<tokio::sync::Notify>,
        cancelled: Arc<AtomicBool>,
    },
    /// MySQL: `KILL QUERY` on the connection running it, from another.
    MySql {
        pool: sqlx::MySqlPool,
        id: u64,
        cancelled: Arc<AtomicBool>,
    },
    /// SQL Server: the run is selecting on this notify, and asks the server to
    /// stop on the connection it is reading from.
    MsSql {
        notify: Arc<tokio::sync::Notify>,
        cancelled: Arc<AtomicBool>,
    },
    /// Oracle: a break on the connection running it, sent by the thread that
    /// waits for the answer.
    Oracle {
        stop: Arc<oracle::Stop>,
        cancelled: Arc<AtomicBool>,
    },
}

#[derive(Default)]
pub struct DbState {
    connections: RwLock<HashMap<String, Arc<Connection>>>,
    running: std::sync::Mutex<HashMap<String, Canceller>>,
}

impl DbState {
    async fn get(&self, id: &str) -> Result<Arc<Connection>, String> {
        self.connections
            .read()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| "That connection is closed. Open it again.".to_string())
    }

    async fn insert(&self, id: String, conn: Connection) {
        let previous = self.connections.write().await.insert(id, Arc::new(conn));
        if let Some(previous) = previous {
            close_connection(previous).await;
        }
    }

    pub fn register(&self, query_id: &Option<String>, canceller: Canceller) {
        if let Some(id) = query_id {
            if let Ok(mut running) = self.running.lock() {
                running.insert(id.clone(), canceller);
            }
        }
    }

    pub fn unregister(&self, query_id: &Option<String>) {
        if let Some(id) = query_id {
            if let Ok(mut running) = self.running.lock() {
                running.remove(id);
            }
        }
    }

    pub(crate) async fn cancel(&self, query_id: &str) -> Result<bool, String> {
        let canceller = self
            .running
            .lock()
            .map_err(|_| "cancel registry poisoned".to_string())?
            .remove(query_id);
        match canceller {
            None => Ok(false),
            Some(Canceller::Sqlite {
                interrupt,
                cancelled,
            }) => {
                cancelled.store(true, Ordering::SeqCst);
                interrupt.interrupt();
                Ok(true)
            }
            Some(Canceller::Postgres {
                pool,
                pid,
                cancelled,
            }) => {
                cancelled.store(true, Ordering::SeqCst);
                postgres::cancel_backend(&pool, pid).await?;
                Ok(true)
            }
            Some(Canceller::MySql {
                pool,
                id,
                cancelled,
            }) => {
                cancelled.store(true, Ordering::SeqCst);
                mysql::kill_query(&pool, id).await?;
                Ok(true)
            }
            Some(Canceller::MsSql { notify, cancelled }) => {
                cancelled.store(true, Ordering::SeqCst);
                notify.notify_one();
                Ok(true)
            }
            Some(Canceller::Oracle { stop, cancelled }) => {
                cancelled.store(true, Ordering::SeqCst);
                stop.cancel();
                Ok(true)
            }
            Some(Canceller::PostgresDetach { notify, cancelled }) => {
                // No server process is signalled. The run is selecting on this
                // notify, including a statement that has not produced a row.
                cancelled.store(true, Ordering::SeqCst);
                notify.notify_one();
                Ok(true)
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn is_running(&self, query_id: &str) -> bool {
        self.running
            .lock()
            .map(|running| running.contains_key(query_id))
            .unwrap_or(false)
    }
}

async fn close_connection(conn: Arc<Connection>) {
    match conn.as_ref() {
        Connection::Postgres(pg) => pg.close().await,
        Connection::MySql(my) => my.close().await,
        Connection::MsSql(ms) => ms.close().await,
        Connection::Oracle(ora) => ora.close().await,
        Connection::Sqlite(_) => {}
    }
    // SQLite closes when the last Arc drops; a query still running holds one.
}

// --- SQLite file access -----------------------------------------------------

const ALLOWLIST_FILE: &str = "sqlite-files.json";
const ALLOWLIST_MAX: usize = 200;

fn allowlist_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|dir| dir.join(ALLOWLIST_FILE))
}

fn normalized(path: &Path) -> String {
    std::fs::canonicalize(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .to_string()
}

fn read_allowlist(app: &AppHandle) -> Vec<String> {
    allowlist_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default()
}

fn remember_file(app: &AppHandle, path: &Path) {
    let Some(file) = allowlist_path(app) else {
        return;
    };
    let key = normalized(path);
    let mut list = read_allowlist(app);
    list.retain(|p| p != &key);
    list.insert(0, key);
    list.truncate(ALLOWLIST_MAX);
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_string(&list) {
        let _ = std::fs::write(file, json);
    }
}

/// Only files the user picked (dialog, drop) are reachable, SQLite databases
/// and the CSV, Excel and JSON files `db_open_file` reads alike, as plugin-fs
/// enforces for the webview. A file picked once stays reachable after a
/// restart through a remembered list, so saved connections can reopen it
/// without widening access to anything the user never chose.
fn check_sqlite_path(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    use tauri_plugin_fs::FsExt;
    let path = PathBuf::from(path);
    if app.fs_scope().is_allowed(&path) {
        remember_file(app, &path);
        return Ok(path);
    }
    let key = normalized(&path);
    if read_allowlist(app).iter().any(|p| p == &key) {
        return Ok(path);
    }
    Err("LiteDB does not have access to that file. Open it again from the file picker.".into())
}

// --- The sample database -----------------------------------------------------

const SAMPLE_DIR: &str = "samples";
const SAMPLE_FILE: &str = "shop.db";

#[derive(Serialize)]
pub struct SamplePath {
    path: String,
    /// The file is new and empty: the app fills it before opening it.
    created: bool,
}

/// Where the sample shop database lives, in the app's own data folder, and
/// leave it openable. `reset` deletes it first, for a fresh copy.
///
/// The empty file is made here rather than by SQLite so the allowlist entry
/// is the file's canonical path, which is what `check_sqlite_path` compares.
#[tauri::command]
pub async fn db_sample_path(app: AppHandle, reset: Option<bool>) -> Result<SamplePath, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join(SAMPLE_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(SAMPLE_FILE);
    if reset.unwrap_or(false) {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let file = dir.join(format!("{SAMPLE_FILE}{suffix}"));
            if file.exists() {
                std::fs::remove_file(&file).map_err(|e| e.to_string())?;
            }
        }
    }
    let created = !path.exists()
        || std::fs::metadata(&path)
            .map(|m| m.len() == 0)
            .unwrap_or(true);
    if !path.exists() {
        std::fs::File::create(&path).map_err(|e| e.to_string())?;
    }
    remember_file(&app, &path);
    Ok(SamplePath {
        path: path.to_string_lossy().to_string(),
        created,
    })
}

// --- Commands ---------------------------------------------------------------

#[tauri::command]
pub async fn db_open_sqlite(
    app: AppHandle,
    state: State<'_, DbState>,
    id: String,
    path: String,
    create: Option<bool>,
    read_only: Option<bool>,
) -> Result<OpenInfo, String> {
    let path = check_sqlite_path(&app, &path)?;
    let create = create.unwrap_or(false);
    let read_only = read_only.unwrap_or(false);
    let (conn, info) = tauri::async_runtime::spawn_blocking(move || {
        sqlite::SqliteConn::open(&path, create, read_only)
    })
    .await
    .map_err(|e| e.to_string())??;
    let info = OpenInfo {
        id: id.clone(),
        ..info
    };
    state.insert(id, Connection::Sqlite(conn)).await;
    Ok(info)
}

/// Open a CSV, Excel or JSON file as a read-only database: a copy in memory,
/// read now. The same access rule as a SQLite file: the user picked it.
#[tauri::command]
pub async fn db_open_file(
    app: AppHandle,
    state: State<'_, DbState>,
    id: String,
    path: String,
) -> Result<OpenInfo, String> {
    let path = check_sqlite_path(&app, &path)?;
    let (conn, info) = tauri::async_runtime::spawn_blocking(move || datafile::open(&path))
        .await
        .map_err(|e| e.to_string())??;
    let info = OpenInfo {
        id: id.clone(),
        ..info
    };
    state.insert(id, Connection::Sqlite(conn)).await;
    Ok(info)
}

#[tauri::command]
pub async fn db_open_postgres(
    app: AppHandle,
    state: State<'_, DbState>,
    id: String,
    config: postgres::PgConnectConfig,
) -> Result<OpenInfo, String> {
    let known_hosts = app
        .path()
        .app_local_data_dir()
        .map(|d| d.join("known_hosts"))
        .map_err(|e| e.to_string())?;
    let (conn, info) = postgres::PgConn::open(config, known_hosts).await?;
    let info = OpenInfo {
        id: id.clone(),
        ..info
    };
    state.insert(id, Connection::Postgres(Box::new(conn))).await;
    Ok(info)
}

#[tauri::command]
pub async fn db_open_mysql(
    app: AppHandle,
    state: State<'_, DbState>,
    id: String,
    config: mysql::MySqlConnectConfig,
) -> Result<OpenInfo, String> {
    let known_hosts = app
        .path()
        .app_local_data_dir()
        .map(|d| d.join("known_hosts"))
        .map_err(|e| e.to_string())?;
    let (conn, info) = mysql::MyConn::open(config, known_hosts).await?;
    let info = OpenInfo {
        id: id.clone(),
        ..info
    };
    state.insert(id, Connection::MySql(Box::new(conn))).await;
    Ok(info)
}

#[tauri::command]
pub async fn db_open_mssql(
    app: AppHandle,
    state: State<'_, DbState>,
    id: String,
    config: mssql::MsSqlConnectConfig,
) -> Result<OpenInfo, String> {
    let known_hosts = app
        .path()
        .app_local_data_dir()
        .map(|d| d.join("known_hosts"))
        .map_err(|e| e.to_string())?;
    let (conn, info) = mssql::MsConn::open(config, known_hosts).await?;
    let info = OpenInfo {
        id: id.clone(),
        ..info
    };
    state.insert(id, Connection::MsSql(Box::new(conn))).await;
    Ok(info)
}

#[tauri::command]
pub async fn db_open_oracle(
    app: AppHandle,
    state: State<'_, DbState>,
    id: String,
    config: oracle::OracleConnectConfig,
) -> Result<OpenInfo, String> {
    let known_hosts = app
        .path()
        .app_local_data_dir()
        .map(|d| d.join("known_hosts"))
        .map_err(|e| e.to_string())?;
    let (conn, info) = oracle::OraConn::open(config, known_hosts).await?;
    let info = OpenInfo {
        id: id.clone(),
        ..info
    };
    state.insert(id, Connection::Oracle(Box::new(conn))).await;
    Ok(info)
}

#[tauri::command]
pub async fn db_close(state: State<'_, DbState>, id: String) -> Result<(), String> {
    let removed = state.connections.write().await.remove(&id);
    if let Some(conn) = removed {
        close_connection(conn).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn db_run(
    state: State<'_, DbState>,
    id: String,
    statements: Vec<String>,
    options: Option<RunOptions>,
) -> Result<RunResponse, String> {
    let options = options.unwrap_or_default();
    let conn = state.get(&id).await?;
    let started = std::time::Instant::now();
    let cancelled = Arc::new(AtomicBool::new(false));

    let mut response = match conn.as_ref() {
        Connection::Sqlite(sqlite) => {
            state.register(
                &options.query_id,
                Canceller::Sqlite {
                    interrupt: sqlite.interrupt.clone(),
                    cancelled: cancelled.clone(),
                },
            );
            let handle = sqlite.conn.clone();
            let opts = options.clone();
            let flag = cancelled.clone();
            let outcome = tauri::async_runtime::spawn_blocking(move || {
                let guard = handle
                    .lock()
                    .map_err(|_| "SQLite connection poisoned".to_string())?;
                Ok::<_, String>(sqlite::run(&guard, &statements, &opts, &flag))
            })
            .await
            .map_err(|e| e.to_string());
            state.unregister(&options.query_id);
            outcome??
        }
        Connection::Postgres(pg) => {
            let outcome = pg
                .run(&state, &statements, &options, cancelled.clone())
                .await;
            state.unregister(&options.query_id);
            outcome?
        }
        Connection::MySql(my) => {
            let outcome = my
                .run(&state, &statements, &options, cancelled.clone())
                .await;
            state.unregister(&options.query_id);
            outcome?
        }
        Connection::MsSql(ms) => {
            let outcome = ms
                .run(&state, &statements, &options, cancelled.clone())
                .await;
            state.unregister(&options.query_id);
            outcome?
        }
        Connection::Oracle(ora) => {
            let outcome = ora
                .run(&state, &statements, &options, cancelled.clone())
                .await;
            state.unregister(&options.query_id);
            outcome?
        }
    };
    response.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(response)
}

/// Stop a run. True when something was running under that id.
#[tauri::command]
pub async fn db_cancel(state: State<'_, DbState>, query_id: String) -> Result<bool, String> {
    state.cancel(&query_id).await
}

/// SQLite's `data_version`: changes when another connection writes the file.
/// None for the servers, and while a query holds the connection.
#[tauri::command]
pub async fn db_data_version(state: State<'_, DbState>, id: String) -> Result<Option<i64>, String> {
    let conn = state.get(&id).await?;
    match conn.as_ref() {
        Connection::Sqlite(sqlite) => Ok(sqlite.data_version()),
        Connection::Postgres(_)
        | Connection::MySql(_)
        | Connection::MsSql(_)
        | Connection::Oracle(_) => Ok(None),
    }
}

/// The password in a test server's address.
#[cfg(test)]
fn test_password(url: &url::Url) -> String {
    let query = format!("password={}", url.password().unwrap_or_default());
    url::form_urlencoded::parse(query.as_bytes())
        .next()
        .map(|(_, password)| password.into_owned())
        .unwrap_or_default()
}
