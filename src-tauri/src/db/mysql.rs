//! MySQL and MariaDB: a pool for the app, a session for the editor, an
//! optional tunnel. The same shape as postgres.rs, with MySQL's differences:
//!
//! - Cancel is `KILL QUERY <connection id>` from another connection.
//! - DDL commits on its own, so a READ ONLY transaction is not enough to keep
//!   an agent's read from writing: reads also run with the session's
//!   `transaction_read_only` on, which refuses DDL too, set again before every
//!   statement so the statement before it cannot have turned it off.
//! - The server does not say whether a transaction is open, so the editor's
//!   session tracks it from the statements it runs.

use super::{
    ssh, too_many_changes, value, Canceller, DbState, OpenInfo, RunError, RunOptions, RunResponse,
    StatementResult,
};
use futures_util::future::BoxFuture;
use futures_util::TryStreamExt;
use serde::Deserialize;
use serde_json::Value;
use sqlx::mysql::{
    MySqlConnectOptions, MySqlConnection, MySqlDatabaseError, MySqlPool, MySqlPoolOptions,
    MySqlRow, MySqlSslMode,
};
use sqlx::{Column, Connection as _, Either, Executor, Row, TypeInfo};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

/// ER_PARSE_ERROR: what preparing more than one statement reports.
const PARSE_ERROR: u16 = 1064;
/// ER_QUERY_INTERRUPTED: what a statement stopped by KILL QUERY reports.
const INTERRUPTED: u16 = 1317;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MySqlConnectConfig {
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub database: String,
    pub username: String,
    #[serde(default)]
    pub password: String,
    /// disable | prefer | require | verify-ca | verify-full, as for Postgres.
    pub ssl_mode: Option<String>,
    /// CA certificate (PEM file) to verify the server against.
    pub ssl_root_cert: Option<String>,
    pub ssh: Option<ssh::SshConfig>,
}

pub fn ssl_mode(config: &MySqlConnectConfig) -> Result<MySqlSslMode, String> {
    let mode = config
        .ssl_mode
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty());
    Ok(match mode {
        None | Some("prefer") | Some("allow") => MySqlSslMode::Preferred,
        Some("disable") => MySqlSslMode::Disabled,
        Some("require") => MySqlSslMode::Required,
        Some("verify-ca") => MySqlSslMode::VerifyCa,
        Some("verify-full") => MySqlSslMode::VerifyIdentity,
        Some(other) => return Err(format!("Unknown SSL mode \"{other}\".")),
    })
}

struct Session {
    conn: MySqlConnection,
    /// CONNECTION_ID(), which KILL QUERY names.
    id: u64,
    /// A transaction the user opened is still open. Tracked from statements.
    open: bool,
}

pub struct MyConn {
    pool: MySqlPool,
    options: MySqlConnectOptions,
    session: Mutex<Option<Session>>,
    tunnel: Option<ssh::SshTunnel>,
}

/// What a statement does to an open transaction, from its first words.
#[derive(PartialEq, Debug)]
pub enum TxEffect {
    Opens,
    Closes,
    None,
}

/// MySQL commits implicitly before and after these, ending any transaction.
const IMPLICIT_COMMIT: &[&str] = &[
    "CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME", "LOCK", "UNLOCK", "GRANT", "REVOKE",
    "ANALYZE", "OPTIMIZE", "REPAIR",
];

pub fn tx_effect(sql: &str) -> TxEffect {
    let upper = strip_comments(sql).to_ascii_uppercase();
    let words: Vec<&str> = upper.split_whitespace().take(3).collect();
    match words.as_slice() {
        ["BEGIN", ..] | ["START", "TRANSACTION", ..] => TxEffect::Opens,
        ["ROLLBACK", "TO", ..] => TxEffect::None,
        ["COMMIT", ..] | ["ROLLBACK", ..] => TxEffect::Closes,
        [first, ..] if IMPLICIT_COMMIT.contains(first) => TxEffect::Closes,
        _ => TxEffect::None,
    }
}

/// Whether MySQL ends the open transaction at this statement by itself. An
/// executable comment may hold anything, so it counts.
fn commits(sql: &str) -> bool {
    if sql.trim_start().starts_with("/*!") || sql.trim_start().starts_with("/*M!") {
        return true;
    }
    let first = strip_comments(sql)
        .split(|c: char| !c.is_ascii_alphabetic())
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    IMPLICIT_COMMIT.contains(&first.as_str())
}

/// Leading `-- `, `#` and `/* */` comments off, for reading a statement's first words.
fn strip_comments(sql: &str) -> &str {
    let mut rest = sql.trim_start();
    loop {
        if let Some(after) = rest.strip_prefix("--").or_else(|| rest.strip_prefix('#')) {
            rest = after
                .split_once('\n')
                .map(|(_, r)| r)
                .unwrap_or("")
                .trim_start();
        } else if let Some(after) = rest.strip_prefix("/*") {
            rest = after
                .split_once("*/")
                .map(|(_, r)| r)
                .unwrap_or("")
                .trim_start();
        } else {
            return rest;
        }
    }
}

fn looks_like_query(sql: &str) -> bool {
    let head = strip_comments(sql).to_ascii_uppercase();
    [
        "SELECT", "WITH", "VALUES", "TABLE", "SHOW", "DESCRIBE", "DESC ", "EXPLAIN",
    ]
    .iter()
    .any(|kw| head.starts_with(kw))
}

/// A string that might hold more than one statement: a semicolon anywhere but the end.
fn may_hold_several(sql: &str) -> bool {
    sql.trim_end().trim_end_matches(';').contains(';')
}

impl MyConn {
    pub async fn open(
        config: MySqlConnectConfig,
        known_hosts: PathBuf,
    ) -> Result<(Self, OpenInfo), String> {
        let mut notices = Vec::new();
        let mut mode = ssl_mode(&config)?;

        let tunnel = match &config.ssh {
            Some(ssh_config) if !ssh_config.host.trim().is_empty() => {
                let tunnel =
                    ssh::SshTunnel::open(ssh_config, &config.host, config.port, known_hosts)
                        .await?;
                notices.extend(tunnel.notices.iter().cloned());
                if matches!(mode, MySqlSslMode::VerifyIdentity) {
                    mode = MySqlSslMode::VerifyCa;
                    notices.push(
                        "Through the SSH tunnel the certificate is checked against your CA, \
                         but not against the host name."
                            .into(),
                    );
                }
                Some(tunnel)
            }
            _ => None,
        };
        let (host, port) = match &tunnel {
            Some(t) => ("127.0.0.1".to_string(), t.local_port),
            None => (config.host.trim().to_string(), config.port),
        };

        let mut options = MySqlConnectOptions::new()
            .host(&host)
            .port(port)
            .username(&config.username)
            .password(&config.password)
            .ssl_mode(mode)
            .charset("utf8mb4");
        if !config.database.trim().is_empty() {
            options = options.database(config.database.trim());
        }
        if let Some(cert) = config
            .ssl_root_cert
            .as_deref()
            .map(str::trim)
            .filter(|c| !c.is_empty())
        {
            options = options.ssl_ca(cert);
        }

        let pool = MySqlPoolOptions::new()
            .max_connections(4)
            .acquire_timeout(Duration::from_secs(30))
            .idle_timeout(Some(Duration::from_secs(300)))
            // The app's own SQL (grid edits, imports, undo) doubles a backslash
            // in a string, which NO_BACKSLASH_ESCAPES would store twice. The
            // editor's session keeps the server's mode.
            .after_connect(|conn, _| {
                Box::pin(async move {
                    conn.execute(
                        "SET SESSION sql_mode = REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', '')",
                    )
                    .await
                    .map(|_| ())
                })
            })
            .connect_with(options.clone())
            .await
            .map_err(|e| e.to_string())?;

        let version: String = sqlx::query_scalar("SELECT VERSION()")
            .fetch_one(&pool)
            .await
            .unwrap_or_default();
        let read_only = sqlx::query_scalar::<_, i64>("SELECT @@read_only + 0")
            .fetch_one(&pool)
            .await
            .map(|v| v != 0)
            .unwrap_or(false);
        if read_only {
            notices.push("The server only accepts reads (a replica, or read_only is on).".into());
        }
        let engine = if version.to_ascii_lowercase().contains("mariadb") {
            "mariadb"
        } else {
            "mysql"
        };

        let info = OpenInfo {
            engine: engine.into(),
            server_version: version,
            read_only,
            agent_host: Some(host),
            agent_port: Some(port),
            notices,
            ..Default::default()
        };
        Ok((
            Self {
                pool,
                options,
                session: Mutex::new(None),
                tunnel,
            },
            info,
        ))
    }

    pub async fn close(&self) {
        if let Some(session) = self.session.lock().await.take() {
            let _ = session.conn.close().await;
        }
        self.pool.close().await;
        if let Some(tunnel) = &self.tunnel {
            tunnel.shutdown();
        }
    }

    pub fn run<'a>(
        &'a self,
        state: &'a DbState,
        statements: &'a [String],
        opts: &'a RunOptions,
        cancelled: Arc<AtomicBool>,
    ) -> BoxFuture<'a, Result<RunResponse, String>> {
        Box::pin(async move {
            if opts.session && !opts.read_only {
                let mut guard = self.session.lock().await;
                if guard.is_none() {
                    let mut conn = MySqlConnection::connect_with(&self.options)
                        .await
                        .map_err(|e| e.to_string())?;
                    let id = connection_id(&mut conn).await?;
                    *guard = Some(Session {
                        conn,
                        id,
                        open: false,
                    });
                }
                let session = guard.as_mut().expect("session was just opened");
                self.arm_cancel(state, opts, &cancelled, session.id);
                let ctx = RunCtx {
                    pool: &self.pool,
                    id: session.id,
                    cancelled: &cancelled,
                };
                let mut response = run_statements(&mut session.conn, statements, opts, &ctx).await;
                // Statements that ran, in order, move the transaction state.
                let ran = response
                    .results
                    .iter()
                    .map(|r| r.statement)
                    .max()
                    .map(|m| m + 1)
                    .unwrap_or(0);
                for sql in &statements[..ran.min(statements.len())] {
                    match tx_effect(sql) {
                        TxEffect::Opens => session.open = true,
                        TxEffect::Closes => session.open = false,
                        TxEffect::None => {}
                    }
                }
                if opts.transaction {
                    // The run's own transaction is over either way.
                    session.open = false;
                }
                response.in_transaction = session.open;
                if !response.errors.is_empty() && session.conn.ping().await.is_err() {
                    *guard = None;
                    response.in_transaction = false;
                }
                return Ok(response);
            }

            let mut conn = self.pool.acquire().await.map_err(|e| e.to_string())?;
            let id = connection_id(&mut conn).await?;
            self.arm_cancel(state, opts, &cancelled, id);
            let ctx = RunCtx {
                pool: &self.pool,
                id,
                cancelled: &cancelled,
            };
            if opts.read_only {
                return Ok(run_read_only(&mut conn, statements, opts, &ctx).await);
            }
            let mut response = run_statements(&mut conn, statements, opts, &ctx).await;
            // A pooled connection must not go back with a transaction open.
            if statements.iter().any(|s| tx_effect(s) == TxEffect::Opens) {
                let _ = (&mut *conn).execute("ROLLBACK").await;
                response.rolled_back = true;
            }
            Ok(response)
        })
    }

    fn arm_cancel(&self, state: &DbState, opts: &RunOptions, cancelled: &Arc<AtomicBool>, id: u64) {
        if opts.query_id.is_some() {
            state.register(
                &opts.query_id,
                Canceller::MySql {
                    pool: self.pool.clone(),
                    id,
                    cancelled: Arc::clone(cancelled),
                },
            );
        }
    }
}

struct RunCtx<'a> {
    pool: &'a MySqlPool,
    id: u64,
    cancelled: &'a AtomicBool,
}

fn connection_id(conn: &mut MySqlConnection) -> BoxFuture<'_, Result<u64, String>> {
    Box::pin(async move {
        let row = (&mut *conn)
            .fetch_one("SELECT CONNECTION_ID()")
            .await
            .map_err(|e| e.to_string())?;
        text(&row, 0)
            .and_then(|t| t.parse::<u64>().ok())
            .ok_or_else(|| "The server did not say which connection this is.".to_string())
    })
}

pub async fn kill_query(pool: &MySqlPool, id: u64) -> Result<(), String> {
    let sql = format!("KILL QUERY {id}");
    pool.execute(sql.as_str())
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// A text-protocol value as a string, whatever the column's type.
fn text(row: &MySqlRow, i: usize) -> Option<String> {
    row.try_get_unchecked::<Option<String>, _>(i).ok().flatten()
}

/// Whether the column holds bytes. Text with a `_bin` collation does not, though
/// the server flags it as binary too: vendor/sqlx-mysql names it as the text it is.
fn is_binary(type_name: &str) -> bool {
    type_name.contains("BLOB")
        || type_name.contains("BINARY")
        || type_name == "BIT"
        || type_name == "GEOMETRY"
}

/// One row as JSON values, in column order.
pub fn row_values(row: &MySqlRow, full_blobs: bool) -> Vec<Value> {
    (0..row.columns().len())
        .map(|i| cell(row, i, full_blobs))
        .collect()
}

fn cell(row: &MySqlRow, i: usize, full_blobs: bool) -> Value {
    let type_name = row.columns()[i].type_info().name();
    if is_binary(type_name) {
        return match row.try_get_unchecked::<Option<Vec<u8>>, _>(i) {
            Ok(Some(bytes)) if type_name == "BIT" && bytes.len() <= 8 => {
                // BIT(n) as the number it holds.
                let n = bytes.iter().fold(0u64, |acc, b| (acc << 8) | *b as u64);
                value::int_value(n as i64)
            }
            Ok(Some(bytes)) => value::blob_value(&bytes, full_blobs),
            _ => Value::Null,
        };
    }
    let Some(raw) = text(row, i) else {
        return Value::Null;
    };
    match type_name {
        "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "BIGINT" | "BOOLEAN" | "YEAR"
        | "TINYINT UNSIGNED" | "SMALLINT UNSIGNED" | "MEDIUMINT UNSIGNED" | "INT UNSIGNED"
        | "BIGINT UNSIGNED" => match raw.parse::<i64>() {
            Ok(n) => value::int_value(n),
            Err(_) => Value::String(raw),
        },
        "FLOAT" => raw
            .parse::<f32>()
            .map(value::float32_value)
            .unwrap_or(Value::String(raw)),
        "DOUBLE" => raw
            .parse::<f64>()
            .map(value::float_value)
            .unwrap_or(Value::String(raw)),
        // DECIMAL, dates, times, JSON, ENUM, SET and text: the server's own text.
        _ => Value::String(raw),
    }
}

fn run_error(statement: usize, e: &sqlx::Error, cancelled: &AtomicBool) -> RunError {
    let my = e
        .as_database_error()
        .and_then(|d| d.try_downcast_ref::<MySqlDatabaseError>());
    let number = my.map(|m| m.number());
    let user_cancelled = number == Some(INTERRUPTED) && cancelled.load(Ordering::SeqCst);
    RunError {
        statement,
        message: if user_cancelled {
            "Cancelled.".into()
        } else {
            my.map(|m| m.message().to_string())
                .unwrap_or_else(|| e.to_string())
        },
        code: my.and_then(|m| {
            m.code()
                .map(str::to_string)
                .or(Some(m.number().to_string()))
        }),
        cancelled: user_cancelled,
        position: None,
    }
}

fn cancelled_error(statement: usize) -> RunError {
    RunError {
        statement,
        message: "Cancelled.".into(),
        code: None,
        cancelled: true,
        position: None,
    }
}

/// A run that changes nothing.
///
/// Each statement runs with the session's `transaction_read_only` on and
/// inside a READ ONLY transaction that is rolled back. Read-only mode refuses
/// DDL as well as row changes, which matters in MySQL because DDL commits
/// implicitly and would otherwise run outside the transaction. The setting is
/// put back before every statement, so one statement cannot turn it off for
/// the next, and a string that may hold several statements is refused unless
/// the server prepares it as one.
fn run_read_only<'a>(
    conn: &'a mut MySqlConnection,
    statements: &'a [String],
    opts: &'a RunOptions,
    ctx: &'a RunCtx<'a>,
) -> BoxFuture<'a, RunResponse> {
    Box::pin(async move {
        let mut response = RunResponse::default();
        for (index, sql) in statements.iter().enumerate() {
            if may_hold_several(sql) && (&mut *conn).prepare(sql.as_str()).await.is_err() {
                response.errors.push(RunError {
                    statement: index,
                    message: "This run is read-only and takes one statement at a time.".into(),
                    code: Some("ReadOnly".into()),
                    cancelled: false,
                    position: None,
                });
                return response;
            }
        }
        let inner = RunOptions {
            transaction: false,
            session: false,
            ..opts.clone()
        };
        for (index, sql) in statements.iter().enumerate() {
            let guard = "SET SESSION TRANSACTION READ ONLY";
            if let Err(e) = (&mut *conn).execute(guard).await {
                response.errors.push(run_error(index, &e, ctx.cancelled));
                break;
            }
            if let Err(e) = (&mut *conn).execute("START TRANSACTION READ ONLY").await {
                response.errors.push(run_error(index, &e, ctx.cancelled));
                break;
            }
            let one = std::slice::from_ref(sql);
            let mut step = run_statements(conn, one, &inner, ctx).await;
            let _ = (&mut *conn).execute("ROLLBACK").await;
            for mut result in step.results.drain(..) {
                result.statement = index;
                response.results.push(result);
            }
            if let Some(mut error) = step.errors.into_iter().next() {
                error.statement = index;
                response.errors.push(error);
                break;
            }
        }
        // The connection goes back to the pool writable, as it came.
        let _ = (&mut *conn)
            .execute("SET SESSION TRANSACTION READ WRITE")
            .await;
        response
    })
}

fn run_statements<'a>(
    conn: &'a mut MySqlConnection,
    statements: &'a [String],
    opts: &'a RunOptions,
    ctx: &'a RunCtx<'a>,
) -> BoxFuture<'a, RunResponse> {
    Box::pin(async move {
        let mut response = RunResponse::default();
        let stop_on_error = opts.transaction || !opts.continue_on_error;
        let max = opts.max_rows.unwrap_or(usize::MAX);
        let single = statements.len() == 1;

        // A statement that commits on its own would end the transaction
        // half way, and a later ROLLBACK would undo only what came after it.
        if opts.transaction && statements.len() > 1 {
            if let Some(index) = statements.iter().position(|s| commits(s)) {
                response.errors.push(RunError {
                    statement: index,
                    message: "MySQL commits at this statement, so the script cannot run as all or \
                              nothing. Nothing ran. Run the statements one at a time, or with \
                              Transaction off."
                        .into(),
                    code: Some("ImplicitCommit".into()),
                    cancelled: false,
                    position: None,
                });
                return response;
            }
        }

        if opts.transaction {
            if let Err(e) = (&mut *conn).execute("START TRANSACTION").await {
                response.errors.push(run_error(0, &e, ctx.cancelled));
                return response;
            }
        }

        for (index, sql) in statements.iter().enumerate() {
            if ctx.cancelled.load(Ordering::SeqCst) {
                response.errors.push(cancelled_error(index));
                break;
            }
            // The connection would run every statement in the string. Only one
            // was classified and approved, so a string that does not prepare as
            // one is refused. (What cannot be prepared at all, such as CREATE
            // TRIGGER with its body, reports a different error.)
            if may_hold_several(sql) {
                if let Err(e) = (&mut *conn).prepare(sql.as_str()).await {
                    let number = e
                        .as_database_error()
                        .and_then(|d| d.try_downcast_ref::<MySqlDatabaseError>())
                        .map(|m| m.number());
                    if number == Some(PARSE_ERROR) {
                        response.errors.push(run_error(index, &e, ctx.cancelled));
                        if stop_on_error {
                            break;
                        }
                        continue;
                    }
                }
            }
            let started = Instant::now();
            let mut current = StatementResult::new(index);
            let mut stop_sent = false;
            let mut failure: Option<RunError> = None;
            {
                let mut stream = (&mut *conn).fetch_many(sql.as_str());
                loop {
                    match stream.try_next().await {
                        Ok(Some(Either::Right(row))) => {
                            if !current.returns_rows {
                                current.returns_rows = true;
                                for col in row.columns() {
                                    current.columns.push(col.name().to_string());
                                    current
                                        .column_types
                                        .push(col.type_info().name().to_string());
                                }
                            }
                            if current.rows.len() >= max {
                                current.truncated = true;
                                if opts.stop_at_limit && single && !stop_sent {
                                    stop_sent = true;
                                    let pool = ctx.pool.clone();
                                    let id = ctx.id;
                                    tokio::spawn(async move {
                                        let _ = kill_query(&pool, id).await;
                                    });
                                }
                                continue;
                            }
                            current.rows.push(row_values(&row, opts.full_blobs));
                        }
                        Ok(Some(Either::Left(done))) => {
                            if !current.returns_rows {
                                current.rows_affected = done.rows_affected();
                            }
                            current.elapsed_ms = started.elapsed().as_millis() as u64;
                            response
                                .results
                                .push(std::mem::replace(&mut current, StatementResult::new(index)));
                        }
                        Ok(None) => break,
                        Err(e) => {
                            let own_stop = stop_sent
                                && e.as_database_error()
                                    .and_then(|d| d.try_downcast_ref::<MySqlDatabaseError>())
                                    .map(|m| m.number())
                                    == Some(INTERRUPTED);
                            if !own_stop {
                                failure = Some(run_error(index, &e, ctx.cancelled));
                            }
                            break;
                        }
                    }
                }
            }
            if current.returns_rows {
                current.elapsed_ms = started.elapsed().as_millis() as u64;
                response.results.push(current);
            }

            // A killed SLEEP() returns a row instead of an error. A read that was
            // cancelled says so; a write that still finished is reported as done.
            if failure.is_none() && ctx.cancelled.load(Ordering::SeqCst) {
                let read = response
                    .results
                    .last()
                    .is_some_and(|r| r.statement == index && r.returns_rows);
                if read {
                    response.results.pop();
                    failure = Some(cancelled_error(index));
                }
            }

            // An empty result carries no row to read column names from.
            if failure.is_none() && looks_like_query(sql) {
                if let Some(last) = response
                    .results
                    .iter_mut()
                    .rev()
                    .find(|r| r.statement == index)
                {
                    if !last.returns_rows {
                        if let Ok(described) = (&mut *conn).describe(sql.as_str()).await {
                            if !described.columns().is_empty() {
                                last.returns_rows = true;
                                last.rows_affected = 0;
                                for col in described.columns() {
                                    last.columns.push(col.name().to_string());
                                    last.column_types.push(col.type_info().name().to_string());
                                }
                            }
                        }
                    }
                }
            }

            if let Some(error) = failure {
                response.errors.push(error);
                if stop_on_error {
                    break;
                }
            }
        }

        if let (true, true, Some(limit)) = (
            opts.transaction,
            response.errors.is_empty(),
            opts.max_changes,
        ) {
            let changed: u64 = response
                .results
                .iter()
                .filter(|r| !r.returns_rows)
                .map(|r| r.rows_affected)
                .sum();
            if changed > limit {
                response.errors.push(too_many_changes(
                    statements.len().saturating_sub(1),
                    changed,
                    limit,
                ));
            }
        }

        if opts.transaction {
            let finish = if response.errors.is_empty() {
                "COMMIT"
            } else {
                response.rolled_back = true;
                "ROLLBACK"
            };
            if let Err(e) = (&mut *conn).execute(finish).await {
                response.errors.push(run_error(
                    statements.len().saturating_sub(1),
                    &e,
                    ctx.cancelled,
                ));
                if finish == "COMMIT" {
                    let _ = (&mut *conn).execute("ROLLBACK").await;
                    response.rolled_back = true;
                }
            }
        }
        response
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transaction_state_follows_the_statements() {
        assert_eq!(tx_effect("BEGIN"), TxEffect::Opens);
        assert_eq!(tx_effect("  start transaction read write"), TxEffect::Opens);
        assert_eq!(tx_effect("COMMIT"), TxEffect::Closes);
        assert_eq!(tx_effect("rollback"), TxEffect::Closes);
        assert_eq!(tx_effect("ROLLBACK TO SAVEPOINT a"), TxEffect::None);
        assert_eq!(
            tx_effect("-- note\nCREATE TABLE t (id INT)"),
            TxEffect::Closes
        );
        assert_eq!(
            tx_effect("/* x */ ALTER TABLE t ADD c INT"),
            TxEffect::Closes
        );
        assert_eq!(tx_effect("UPDATE t SET a = 1"), TxEffect::None);
        assert_eq!(tx_effect("SELECT 1"), TxEffect::None);
    }

    #[test]
    fn ssl_modes_map_to_mysql_names() {
        let config = |mode: Option<&str>| MySqlConnectConfig {
            host: "h".into(),
            port: 3306,
            database: String::new(),
            username: "u".into(),
            password: String::new(),
            ssl_mode: mode.map(str::to_string),
            ssl_root_cert: None,
            ssh: None,
        };
        assert!(matches!(
            ssl_mode(&config(None)).unwrap(),
            MySqlSslMode::Preferred
        ));
        assert!(matches!(
            ssl_mode(&config(Some("disable"))).unwrap(),
            MySqlSslMode::Disabled
        ));
        assert!(matches!(
            ssl_mode(&config(Some("verify-full"))).unwrap(),
            MySqlSslMode::VerifyIdentity
        ));
        assert!(ssl_mode(&config(Some("nope"))).is_err());
    }

    #[test]
    fn queries_are_recognised_past_comments() {
        assert!(looks_like_query("# hi\nSELECT 1"));
        assert!(looks_like_query("show tables"));
        assert!(!looks_like_query("DELETE FROM t"));
    }

    /// Against a real server: `EVAL_MYSQL_URL=mysql://root:pw@127.0.0.1:3306/db`.
    fn live() -> Option<MySqlConnectOptions> {
        let url = std::env::var("EVAL_MYSQL_URL").ok()?;
        url.parse::<MySqlConnectOptions>().ok()
    }

    #[tokio::test]
    async fn values_reads_writes_and_read_only_against_a_server() {
        let Some(options) = live() else {
            eprintln!("skipped: set EVAL_MYSQL_URL");
            return;
        };
        let pool = MySqlPoolOptions::new()
            .max_connections(2)
            .connect_with(options)
            .await
            .unwrap();
        let cancelled = AtomicBool::new(false);
        let mut conn = pool.acquire().await.unwrap();
        let id = connection_id(&mut conn).await.unwrap();
        let ctx = RunCtx {
            pool: &pool,
            id,
            cancelled: &cancelled,
        };
        let run = |sqls: &[&str]| sqls.iter().map(|s| s.to_string()).collect::<Vec<_>>();

        let setup = run(&[
            "DROP TABLE IF EXISTS litedb_types",
            "CREATE TABLE litedb_types (id BIGINT UNSIGNED PRIMARY KEY, n INT, d DECIMAL(10,2), f DOUBLE, b BLOB, flag TINYINT(1), j JSON, t TEXT, at DATETIME)",
            "INSERT INTO litedb_types VALUES (18446744073709551615, -5, 12.50, 1.5, X'00FF', 1, '{\"a\": 1}', 'héllo', '2026-01-02 03:04:05')",
        ]);
        let r = run_statements(&mut conn, &setup, &RunOptions::default(), &ctx).await;
        assert!(r.errors.is_empty(), "{:?}", r.errors);

        let r = run_statements(
            &mut conn,
            &run(&["SELECT * FROM litedb_types"]),
            &RunOptions::default(),
            &ctx,
        )
        .await;
        let row = &r.results[0].rows[0];
        assert_eq!(row[0], Value::String("18446744073709551615".into()));
        assert_eq!(row[1], serde_json::json!(-5));
        assert_eq!(row[2], Value::String("12.50".into()));
        assert_eq!(row[3], serde_json::json!(1.5));
        assert_eq!(row[4]["$blob"], serde_json::json!("AP8="));
        assert_eq!(row[5], serde_json::json!(1));
        assert_eq!(row[7], Value::String("héllo".into()));
        assert_eq!(row[8], Value::String("2026-01-02 03:04:05".into()));

        let empty = run_statements(
            &mut conn,
            &run(&["SELECT id, n FROM litedb_types WHERE 1 = 0"]),
            &RunOptions::default(),
            &ctx,
        )
        .await;
        assert!(empty.results[0].returns_rows);
        assert_eq!(empty.results[0].columns, vec!["id", "n"]);

        let opts = RunOptions {
            read_only: true,
            ..Default::default()
        };
        let refused = run_read_only(
            &mut conn,
            &run(&["UPDATE litedb_types SET n = 1"]),
            &opts,
            &ctx,
        )
        .await;
        assert!(
            !refused.errors.is_empty(),
            "a write in a read-only run is refused"
        );
        let ddl = run_read_only(
            &mut conn,
            &run(&["CREATE TABLE litedb_escape (id INT)"]),
            &opts,
            &ctx,
        )
        .await;
        assert!(
            !ddl.errors.is_empty(),
            "DDL in a read-only run is refused, though it would commit on its own"
        );
        let sneak = run_read_only(
            &mut conn,
            &run(&[
                "SET SESSION TRANSACTION READ WRITE",
                "DELETE FROM litedb_types",
            ]),
            &opts,
            &ctx,
        )
        .await;
        assert!(
            !sneak.errors.is_empty(),
            "one statement cannot turn read-only off for the next"
        );
        let reads = run_read_only(
            &mut conn,
            &run(&["SELECT COUNT(*) FROM litedb_types"]),
            &opts,
            &ctx,
        )
        .await;
        assert!(reads.errors.is_empty());
        assert_eq!(reads.results[0].rows[0][0], serde_json::json!(1));

        let smuggled = run_statements(
            &mut conn,
            &run(&["SELECT /*! '*/', 1 */ ; DELETE FROM litedb_types -- '"]),
            &RunOptions::default(),
            &ctx,
        )
        .await;
        assert!(
            !smuggled.errors.is_empty(),
            "two statements in one string are refused on a writable run too"
        );
        let body = run_statements(
            &mut conn,
            &run(&[
                "CREATE TRIGGER litedb_body BEFORE UPDATE ON litedb_types FOR EACH ROW BEGIN SET NEW.n = NEW.n; SET NEW.f = NEW.f; END",
                "DROP TRIGGER litedb_body",
                "SELECT 'a;b'",
            ]),
            &RunOptions::default(),
            &ctx,
        )
        .await;
        assert!(body.errors.is_empty(), "{:?}", body.errors);

        let atomic = RunOptions {
            transaction: true,
            ..Default::default()
        };
        let mixed = run_statements(
            &mut conn,
            &run(&[
                "UPDATE litedb_types SET n = 99",
                "/* x */ CREATE TABLE litedb_mixed (id INT)",
            ]),
            &atomic,
            &ctx,
        )
        .await;
        assert_eq!(mixed.errors[0].code.as_deref(), Some("ImplicitCommit"));
        assert!(mixed.results.is_empty(), "nothing ran");

        let limited = RunOptions {
            transaction: true,
            max_changes: Some(0),
            ..Default::default()
        };
        let too_many = run_statements(
            &mut conn,
            &run(&["UPDATE litedb_types SET n = 2"]),
            &limited,
            &ctx,
        )
        .await;
        assert!(too_many.rolled_back);
        let after = run_statements(
            &mut conn,
            &run(&["SELECT n FROM litedb_types"]),
            &RunOptions::default(),
            &ctx,
        )
        .await;
        assert_eq!(
            after.results[0].rows[0][0],
            serde_json::json!(-5),
            "rolled back"
        );

        let _ = run_statements(
            &mut conn,
            &run(&["DROP TABLE litedb_types"]),
            &RunOptions::default(),
            &ctx,
        )
        .await;
    }

    /// A row whose first value is 16 MB or more starts with the byte that also
    /// marks the end of a result. sqlx 0.9.1 mixes the two up.
    #[tokio::test]
    async fn a_first_value_of_16_mb_does_not_end_the_result() {
        let Some(options) = live() else {
            eprintln!("skipped: set EVAL_MYSQL_URL");
            return;
        };
        let pool = MySqlPoolOptions::new()
            .max_connections(2)
            .connect_with(options)
            .await
            .unwrap();
        let cancelled = AtomicBool::new(false);
        let mut conn = pool.acquire().await.unwrap();
        let id = connection_id(&mut conn).await.unwrap();
        let ctx = RunCtx {
            pool: &pool,
            id,
            cancelled: &cancelled,
        };
        let size = 16 * 1024 * 1024;
        let statements = [
            format!("SELECT REPEAT('a', {size}), 'one' UNION ALL SELECT 'small', 'two'"),
            "SELECT 'next'".to_string(),
        ];
        let r = run_statements(&mut conn, &statements, &RunOptions::default(), &ctx).await;
        assert!(r.errors.is_empty(), "{:?}", r.errors);
        let rows = &r.results[0].rows;
        assert_eq!(rows.len(), 2, "both rows arrive");
        assert_eq!(rows[0][0].as_str().map(str::len), Some(size));
        assert_eq!(rows[1][1], serde_json::json!("two"));
        assert_eq!(
            r.results[1].rows[0][0],
            serde_json::json!("next"),
            "nothing is left over for the next statement to read"
        );
    }

    /// Every MariaDB JSON column is LONGTEXT with a `_bin` collation. The bytes here
    /// are valid UTF-8, so only the column can say which is which.
    #[tokio::test]
    async fn text_with_a_bin_collation_is_text_and_bytes_stay_bytes() {
        let Some(options) = live() else {
            eprintln!("skipped: set EVAL_MYSQL_URL");
            return;
        };
        let pool = MySqlPoolOptions::new()
            .max_connections(2)
            .connect_with(options)
            .await
            .unwrap();
        let cancelled = AtomicBool::new(false);
        let mut conn = pool.acquire().await.unwrap();
        let id = connection_id(&mut conn).await.unwrap();
        let ctx = RunCtx {
            pool: &pool,
            id,
            cancelled: &cancelled,
        };
        let run = |sqls: &[&str]| sqls.iter().map(|s| s.to_string()).collect::<Vec<_>>();

        let setup = run(&[
            "DROP TABLE IF EXISTS litedb_bin_text",
            "CREATE TABLE litedb_bin_text (code VARCHAR(20) CHARACTER SET latin1 COLLATE latin1_bin PRIMARY KEY, doc LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin, kind ENUM('a', 'é') CHARACTER SET utf8mb4 COLLATE utf8mb4_bin, tags SET('x', 'y') CHARACTER SET utf8mb4 COLLATE utf8mb4_bin, photo BLOB, thumb VARBINARY(20), hash BINARY(2))",
            "INSERT INTO litedb_bin_text VALUES ('é1', '{\"a\": 1}', 'é', 'x,y', X'C3A9', X'616263', X'6162')",
        ]);
        let r = run_statements(&mut conn, &setup, &RunOptions::default(), &ctx).await;
        assert!(r.errors.is_empty(), "{:?}", r.errors);

        let r = run_statements(
            &mut conn,
            &run(&["SELECT code, doc, kind, tags, CONCAT(doc, kind), photo, thumb, hash, CAST(doc AS BINARY) FROM litedb_bin_text"]),
            &RunOptions::default(),
            &ctx,
        )
        .await;
        assert!(r.errors.is_empty(), "{:?}", r.errors);
        let row = &r.results[0].rows[0];
        let text = ["é1", "{\"a\": 1}", "é", "x,y", "{\"a\": 1}é"];
        for (i, expected) in text.iter().enumerate() {
            assert_eq!(row[i], Value::String(expected.to_string()), "column {i}");
        }
        let bytes = ["w6k=", "YWJj", "YWI=", "eyJhIjogMX0="];
        for (i, expected) in bytes.iter().enumerate() {
            assert_eq!(
                row[text.len() + i]["$blob"],
                serde_json::json!(expected),
                "byte column {i}"
            );
        }

        // MySQL 8 compares the names in its own catalog byte by byte. Read as
        // bytes, every table name is lost and the database looks empty.
        for sql in [
            "SHOW TABLES LIKE 'litedb_bin_text'",
            "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'litedb_bin_text'",
        ] {
            let r = run_statements(&mut conn, &run(&[sql]), &RunOptions::default(), &ctx).await;
            assert_eq!(
                r.results[0].rows[0][0],
                Value::String("litedb_bin_text".into()),
                "{sql}"
            );
        }

        let _ = run_statements(
            &mut conn,
            &run(&["DROP TABLE litedb_bin_text"]),
            &RunOptions::default(),
            &ctx,
        )
        .await;
    }
}
