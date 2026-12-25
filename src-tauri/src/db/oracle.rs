//! Oracle Database: a small pool for the app, a session for the editor, an optional
//! tunnel. The same shape as mssql.rs, with Oracle's differences:
//!
//! - The driver is written in Rust and blocks, so every call runs on a thread for
//!   blocking work and `Stop` is how a cancel gets to it.
//! - Oracle has no autocommit and opens a transaction by itself. Here a statement is
//!   committed as soon as it has run, as with the other engines, unless the run is a
//!   script in one transaction or the user opened one with SET TRANSACTION.
//! - DDL commits, before and after itself. A script that is to be saved whole or not
//!   at all cannot hold any.
//! - EXPLAIN PLAN writes the plan to a table. An EXPLAIN without PLAN at the start of
//!   a statement does that, reads the plan and undoes it (see `explain`).
//! - A procedure with a mistake in it is created all the same. The mistakes are read
//!   from the dictionary and reported as the statement's error.

use super::scan::{char_offset, Dialect, Kind, Scan, Token};
use super::{
    ssh, tls, too_many_changes, value, Canceller, DbState, OpenInfo, RunError, RunOptions,
    RunResponse, StatementResult,
};
use futures_util::future::BoxFuture;
use oracledb::{
    Connection, Cursor, DbType, ErrorKind, Interrupt, JsonValue, Lob, Metadata, OracleIntervalDS,
    OracleIntervalYM, OracleNumber, OracleTimestamp, Row, Statement, TlsVerifier, Vector,
    VectorData,
};
use serde::Deserialize;
use serde_json::Value;
use std::fmt::Write as _;
use std::io::Read as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, Notify, Semaphore, SemaphorePermit};

const POOL_SIZE: usize = 4;
const ACQUIRE_LIMIT: Duration = Duration::from_secs(30);
const CONNECT_LIMIT: Duration = Duration::from_secs(20);
/// A pooled connection unused for longer than this is closed.
const IDLE_LIMIT: Duration = Duration::from_secs(300);
/// One unused for longer than this is tried out before it gets a statement.
const PING_AFTER: Duration = Duration::from_secs(15);
/// How long the server has to confirm that it stopped a statement.
const STOP_LIMIT: Duration = Duration::from_secs(10);
/// How long a goodbye, or a sign of life, may take.
const GOODBYE_LIMIT: Duration = Duration::from_secs(5);
/// Oracle keeps when a table was made or changed to the second or so, and a READ
/// ONLY transaction that starts within it cannot read the table yet (ORA-01466).
/// How long such a read is tried again.
const SETTLE_LIMIT: Duration = Duration::from_secs(5);
/// Rows fetched at a time.
const PAGE: u32 = 200;

/// Dates and numbers in the form the app writes them, whatever the server's or the
/// computer's language is.
const SESSION_START: &str = "ALTER SESSION SET \
NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' \
NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' \
NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM' \
NLS_NUMERIC_CHARACTERS = '.,'";

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OracleConnectConfig {
    pub host: String,
    pub port: u16,
    /// The service name, or the SID with `sid`.
    pub database: String,
    #[serde(default)]
    pub sid: bool,
    /// sysdba | sysoper
    pub role: Option<String>,
    pub username: String,
    #[serde(default)]
    pub password: String,
    /// disable (the default) is plain TCP. Every other mode is TLS, on a port the
    /// server's listener has set up for it: Oracle cannot start in plain text and
    /// then switch, so `prefer` has nothing to fall back to.
    pub ssl_mode: Option<String>,
    /// CA certificate (PEM file) to verify the server against.
    pub ssl_root_cert: Option<String>,
    pub ssh: Option<ssh::SshConfig>,
}

/// How the server's certificate is looked at, or `None` for a connection without TLS.
fn verifier(config: &OracleConnectConfig, host: &str) -> Result<Option<TlsVerifier>, String> {
    let root = config.ssl_root_cert.as_deref().map(str::trim);
    let root = root.filter(|path| !path.is_empty());
    let mode = config.ssl_mode.as_deref().map(str::trim);
    let verifier = match mode.filter(|m| !m.is_empty()) {
        None | Some("disable") => return Ok(None),
        Some("allow") | Some("prefer") | Some("require") => tls::trust_any(),
        Some("verify-ca") => tls::checked(root, None)?,
        Some("verify-full") => tls::checked(root, Some(host))?,
        Some(other) => return Err(format!("Unknown SSL mode \"{other}\".")),
    };
    Ok(Some(TlsVerifier::new(verifier)))
}

/// Text for a connect descriptor, whose own marks would let it say something else.
fn plain<'a>(what: &str, text: &'a str) -> Result<&'a str, String> {
    let text = text.trim();
    if text.is_empty() {
        return Err(format!("Enter the {what}."));
    }
    let odd = |c: char| c.is_whitespace() || c.is_control() || "()='\"\\,".contains(c);
    if text.contains(odd) {
        return Err(format!("\"{text}\" is not a {what} Oracle can use."));
    }
    Ok(text)
}

fn descriptor(
    config: &OracleConnectConfig,
    host: &str,
    port: u16,
    encrypted: bool,
) -> Result<String, String> {
    let host = plain("host", host)?;
    let (kind, name) = if config.sid {
        ("SID", plain("SID", &config.database)?)
    } else {
        ("SERVICE_NAME", plain("service name", &config.database)?)
    };
    let protocol = if encrypted { "tcps" } else { "tcp" };
    Ok(format!(
        "(DESCRIPTION=(ADDRESS=(PROTOCOL={protocol})(HOST={host})(PORT={port}))\
         (CONNECT_DATA=({kind}={name})))"
    ))
}

fn auth_mode(role: Option<&str>) -> Result<Option<u8>, String> {
    match role.map(str::trim).filter(|r| !r.is_empty()) {
        None => Ok(None),
        Some(role) if role.eq_ignore_ascii_case("sysdba") => Ok(Some(oracledb::AUTH_MODE_SYSDBA)),
        Some(role) if role.eq_ignore_ascii_case("sysoper") => Ok(Some(oracledb::AUTH_MODE_SYSOPER)),
        Some(other) => Err(format!("Unknown role \"{other}\". Use sysdba or sysoper.")),
    }
}

/// The text of an error, without the help link the driver adds to the server's own.
fn message(e: &oracledb::Error) -> String {
    match e.kind() {
        ErrorKind::DbError(db) => db.message().trim_end().to_string(),
        _ => e.to_string(),
    }
}

/// Whether the connection is of no use after this error. After one from the server,
/// or one the driver found before it sent anything, it still is.
fn ends_connection(e: &oracledb::Error) -> bool {
    !matches!(
        e.kind(),
        ErrorKind::DbError(_)
            | ErrorKind::CallTimeoutExceeded
            | ErrorKind::EmptyStatement
            | ErrorKind::InvalidBindName(_)
            | ErrorKind::MissingBindValue(_)
            | ErrorKind::ParseError(..)
            | ErrorKind::WrongNumPositionalBinds(..)
    )
}

/// Runs the driver where it may block. A panic in it is an error like any other.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| "The Oracle driver stopped unexpectedly. Run it again.".to_string())
}

/// How `db_cancel` gets to a run whose thread is waiting in the driver.
///
/// The driver looks at its interrupt five times a second while it waits. On a cancel
/// it sends Oracle's own break on the connection that is running, the server ends the
/// statement and confirms it, and the connection can be used again. If no
/// confirmation comes, the connection is given up, which frees the thread: a
/// DBMS_SESSION.SLEEP, for one, hears of a break only when it is over.
#[derive(Default)]
pub struct Stop {
    running: std::sync::Mutex<Option<Interrupt>>,
    /// Wakes a run that is still waiting for a connection.
    waiting: Notify,
}

impl Stop {
    fn interrupt(&self) -> Option<Interrupt> {
        self.running.lock().ok()?.clone()
    }

    fn watch(&self, interrupt: Option<Interrupt>) {
        if let Ok(mut running) = self.running.lock() {
            *running = interrupt;
        }
    }

    pub fn cancel(self: Arc<Self>) {
        self.waiting.notify_one();
        let Some(interrupt) = self.interrupt() else {
            return;
        };
        interrupt.cancel();
        tokio::spawn(async move {
            tokio::time::sleep(STOP_LIMIT).await;
            if let Some(interrupt) = self.interrupt() {
                interrupt.abandon();
            }
        });
    }
}

/// A connection, and what has to be known about it between two statements.
struct Link {
    conn: Connection,
    interrupt: Interrupt,
    /// The user opened a transaction with SET TRANSACTION and has not ended it.
    open: bool,
    since: Instant,
}

impl Link {
    fn in_transaction(&self) -> bool {
        self.conn.transaction_in_progress().unwrap_or(false)
    }
}

/// Logs off, which talks to the server and so may take a while, somewhere else.
fn retire(link: Link) {
    let interrupt = link.interrupt.clone();
    tokio::task::spawn_blocking(move || drop(link));
    give_up_after(GOODBYE_LIMIT, interrupt);
}

fn give_up_after(limit: Duration, interrupt: Interrupt) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        tokio::time::sleep(limit).await;
        interrupt.abandon();
    })
}

/// The connection again if the server still answers on it.
async fn alive(link: Link) -> Option<Link> {
    let timer = give_up_after(GOODBYE_LIMIT, link.interrupt.clone());
    let answered = blocking(move || link.conn.ping().is_ok().then_some(link)).await;
    timer.abort();
    answered.ok().flatten()
}

pub struct OraConn {
    config: oracledb::Config,
    permits: Semaphore,
    idle: std::sync::Mutex<Vec<Link>>,
    session: Mutex<Option<Link>>,
    tunnel: Option<ssh::SshTunnel>,
}

impl OraConn {
    pub async fn open(
        config: OracleConnectConfig,
        known_hosts: PathBuf,
    ) -> Result<(Self, OpenInfo), String> {
        let mut notices = Vec::new();
        let real_host = config.host.trim().to_string();
        let verifier = verifier(&config, &real_host)?;
        let role = auth_mode(config.role.as_deref())?;
        // Before the tunnel, so that a name Oracle cannot use is said at once.
        descriptor(&config, &real_host, config.port, verifier.is_some())?;

        let tunnel = match &config.ssh {
            Some(ssh_config) if !ssh_config.host.trim().is_empty() => {
                let tunnel =
                    ssh::SshTunnel::open(ssh_config, &real_host, config.port, known_hosts).await?;
                notices.extend(tunnel.notices.iter().cloned());
                Some(tunnel)
            }
            _ => None,
        };
        let (host, port) = match &tunnel {
            Some(t) => ("127.0.0.1".to_string(), t.local_port),
            None => (real_host, config.port),
        };

        let mut login = oracledb::Config::default()
            .set_credentials(&config.username, &config.password)
            .set_transport_connect_timeout(Some(CONNECT_LIMIT))
            .set_connect_string(&descriptor(&config, &host, port, verifier.is_some())?)
            .and_then(|login| login.set_program("LiteDB"))
            .map_err(|e| message(&e))?;
        if let Some(role) = role {
            login = login.set_auth_mode(role);
        }
        if let Some(verifier) = verifier {
            login = login.set_tls_verifier(verifier);
        }

        let conn = Self {
            config: login,
            permits: Semaphore::new(POOL_SIZE),
            idle: std::sync::Mutex::new(Vec::new()),
            session: Mutex::new(None),
            tunnel,
        };
        let link = conn.connect().await?;
        let (link, version, read_only) = blocking(move || {
            let version = link.conn.version().map(|v| v.to_string());
            let read_only = only_reads(&link.conn);
            (link, version.unwrap_or_default(), read_only)
        })
        .await?;
        if read_only {
            notices.push("The database only accepts reads (a standby, or open read-only).".into());
        }

        let info = OpenInfo {
            engine: "oracle".into(),
            server_version: version,
            read_only,
            agent_host: Some(host),
            agent_port: Some(port),
            notices,
            ..Default::default()
        };
        conn.release(link);
        Ok((conn, info))
    }

    pub async fn close(&self) {
        if let Some(link) = self.session.lock().await.take() {
            retire(link);
        }
        self.permits.close();
        let idle = self.idle.lock().map(|mut idle| std::mem::take(&mut *idle));
        idle.unwrap_or_default().into_iter().for_each(retire);
        if let Some(tunnel) = &self.tunnel {
            tunnel.shutdown();
        }
    }

    async fn connect(&self) -> Result<Link, String> {
        let config = self.config.clone();
        blocking(move || {
            let conn = oracledb::connect(config)?;
            let interrupt = conn.interrupt()?;
            conn.execute(SESSION_START, &[])?;
            Ok::<_, oracledb::Error>(Link {
                conn,
                interrupt,
                open: false,
                since: Instant::now(),
            })
        })
        .await?
        .map_err(|e| message(&e))
    }

    /// A connection from the pool, or a new one. It goes back with `release`, or to
    /// `retire`, before the permit is given up.
    async fn acquire(&self) -> Result<(SemaphorePermit<'_>, Link), String> {
        let permit = tokio::time::timeout(ACQUIRE_LIMIT, self.permits.acquire())
            .await
            .map_err(|_| "Every connection is busy. Cancel a query or try again.".to_string())?
            .map_err(|_| "That connection is closed. Open it again.".to_string())?;
        while let Some(link) = self.take_idle() {
            if link.since.elapsed() < PING_AFTER {
                return Ok((permit, link));
            }
            if let Some(link) = alive(link).await {
                return Ok((permit, link));
            }
        }
        Ok((permit, self.connect().await?))
    }

    fn take_idle(&self) -> Option<Link> {
        let (link, stale) = {
            let mut idle = self.idle.lock().ok()?;
            let (mut fresh, stale): (Vec<_>, Vec<_>) = idle
                .drain(..)
                .partition(|link| link.since.elapsed() < IDLE_LIMIT);
            let link = fresh.pop();
            *idle = fresh;
            (link, stale)
        };
        stale.into_iter().for_each(retire);
        link
    }

    fn release(&self, mut link: Link) {
        link.since = Instant::now();
        if !self.permits.is_closed() {
            if let Ok(mut idle) = self.idle.lock() {
                idle.push(link);
                return;
            }
        }
        retire(link);
    }

    pub fn run<'a>(
        &'a self,
        state: &'a DbState,
        statements: &'a [String],
        opts: &'a RunOptions,
        cancelled: Arc<AtomicBool>,
    ) -> BoxFuture<'a, Result<RunResponse, String>> {
        Box::pin(async move {
            let stop = Arc::new(Stop::default());
            state.register(
                &opts.query_id,
                Canceller::Oracle {
                    stop: Arc::clone(&stop),
                    cancelled: Arc::clone(&cancelled),
                },
            );
            let job = Job {
                statements: statements.to_vec(),
                opts: opts.clone(),
                stop,
                cancelled,
            };
            if opts.session && !opts.read_only {
                self.run_in_session(job).await
            } else {
                self.run_in_pool(job).await
            }
        })
    }

    async fn run_in_session(&self, job: Job) -> Result<RunResponse, String> {
        let mut guard = self.session.lock().await;
        let link = match guard.take() {
            Some(link) => link,
            None => match job.unless_cancelled(self.connect()).await {
                Some(connected) => connected?,
                None => return Ok(cancelled_response()),
            },
        };
        let was_open = link.open;
        let (link, ran) = job.run(link).await?;
        let mut response = ran.response;
        response.in_transaction = link.open && !ran.broken;
        if was_open && !response.in_transaction && !response.errors.is_empty() {
            response.rolled_back = true;
        }
        if ran.broken {
            retire(link);
        } else {
            *guard = Some(link);
        }
        Ok(response)
    }

    async fn run_in_pool(&self, job: Job) -> Result<RunResponse, String> {
        let Some(acquired) = job.unless_cancelled(self.acquire()).await else {
            return Ok(cancelled_response());
        };
        let (permit, link) = acquired?;
        let plain = job
            .statements
            .iter()
            .all(|sql| explained(sql).is_some() || leaves_nothing_behind(sql));
        let (link, ran) = job.run(link).await?;
        // After an error, or a cancel, what the connection was left with is not known.
        if plain && !ran.broken && ran.response.errors.is_empty() {
            self.release(link);
        } else {
            retire(link);
        }
        drop(permit);
        Ok(ran.response)
    }
}

/// Whether the database refuses writes. Most users may not see `open_mode`, but the
/// role of the database is there for everyone.
fn only_reads(conn: &Connection) -> bool {
    let first = |sql: &str| -> Option<String> {
        let mut cursor = conn.query(sql, &[]).ok()?;
        let row = cursor.next()?.ok()?;
        row.get::<Option<String>>(0).ok().flatten()
    };
    let role = first("SELECT sys_context('USERENV', 'DATABASE_ROLE') FROM dual");
    let mode = first("SELECT open_mode FROM v$database");
    role.is_some_and(|role| role == "PHYSICAL STANDBY")
        || mode.is_some_and(|mode| mode.starts_with("READ ONLY"))
}

/// A run, as it goes to its thread.
struct Job {
    statements: Vec<String>,
    opts: RunOptions,
    stop: Arc<Stop>,
    cancelled: Arc<AtomicBool>,
}

impl Job {
    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    fn max(&self) -> usize {
        self.opts.max_rows.unwrap_or(usize::MAX)
    }

    /// Waits for a connection, unless the run is cancelled first.
    async fn unless_cancelled<T>(&self, wait: impl std::future::Future<Output = T>) -> Option<T> {
        tokio::select! {
            biased;
            _ = self.stop.waiting.notified() => None,
            done = wait => Some(done),
        }
    }

    async fn run(self, mut link: Link) -> Result<(Link, Ran), String> {
        blocking(move || {
            self.stop.watch(Some(link.interrupt.clone()));
            let mut ran = if self.opts.read_only {
                run_read_only(&link, &self)
            } else {
                run_statements(&mut link, &self)
            };
            self.stop.watch(None);
            if !self.opts.session && !ran.broken && link.in_transaction() {
                // Nobody else can see this connection to end what it began.
                ran.broken = link.conn.rollback().is_err();
                ran.response.rolled_back = true;
            }
            (link, ran)
        })
        .await
    }
}

/// What came of a run, and whether the connection can still be used.
#[derive(Default)]
struct Ran {
    response: RunResponse,
    broken: bool,
}

/// What came of one statement.
#[derive(Default)]
struct Outcome {
    result: Option<StatementResult>,
    failure: Option<RunError>,
    broken: bool,
}

/// Why a statement did not get to its end.
enum Trouble {
    Driver(oracledb::Error),
    /// The server did its part, and this cannot show what it gave.
    Unreadable(String),
}

impl From<oracledb::Error> for Trouble {
    fn from(e: oracledb::Error) -> Self {
        Self::Driver(e)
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

fn cancelled_response() -> RunResponse {
    RunResponse {
        errors: vec![cancelled_error(0)],
        ..Default::default()
    }
}

fn refusal(statement: usize, code: &str, message: &str) -> RunError {
    RunError {
        statement,
        message: message.into(),
        code: Some(code.into()),
        cancelled: false,
        position: None,
    }
}

/// `place` turns the byte offset the server gives, in the text it was sent, into the
/// character offset in the user's.
fn run_error(
    statement: usize,
    e: &oracledb::Error,
    place: impl Fn(usize) -> Option<usize>,
) -> RunError {
    let (code, position) = match e.kind() {
        ErrorKind::CallTimeoutExceeded => return cancelled_error(statement),
        // "user requested cancel of current operation"
        ErrorKind::DbError(db) if db.code() == 1013 => return cancelled_error(statement),
        ErrorKind::DbError(db) => {
            // An offset of 0 also stands for none, except when the first word is wrong.
            let known = db.offset() > 0 || db.code() == 900;
            let position = known.then(|| place(db.offset())).flatten();
            (Some(format!("ORA-{:05}", db.code())), position)
        }
        _ => (None, None),
    };
    RunError {
        statement,
        message: message(e),
        code,
        cancelled: false,
        position,
    }
}

/// Runs `work` where a cancel can stop it. Everything else is out of its reach: a
/// commit that is broken off would leave nobody knowing whether it happened.
fn stoppable<T>(
    link: &Link,
    job: &Job,
    work: impl FnOnce() -> Result<T, Trouble>,
) -> Option<Result<T, Trouble>> {
    link.interrupt.arm();
    // After `arm`, so that a cancel either shows here or reaches the call.
    if job.is_cancelled() {
        link.interrupt.shield();
        return None;
    }
    let done = work();
    link.interrupt.shield();
    Some(done)
}

/// Runs one statement and collects what it gives.
fn run_one(link: &Link, index: usize, sql: &str, job: &Job) -> Outcome {
    let Some(sent) = sendable(sql) else {
        // Nothing but comments.
        return Outcome {
            result: Some(StatementResult::new(index)),
            ..Default::default()
        };
    };
    let started = Instant::now();
    let mut result = StatementResult::new(index);
    let done = stoppable(link, job, || {
        perform(
            &link.conn,
            &sent.text,
            job.max(),
            job.opts.full_blobs,
            &mut result,
        )
    });
    result.elapsed_ms = started.elapsed().as_millis() as u64;
    let mut out = Outcome::default();
    match done {
        None => out.failure = Some(cancelled_error(index)),
        Some(Ok(())) => {
            // The warning is that of the last call, so it is read before another one.
            let warned = matches!(link.conn.last_warning(), Ok(Some(_)));
            if let (true, Some(unit)) = (warned, &sent.unit) {
                out.failure = Some(compile_error(&link.conn, index, sql, unit));
            } else {
                out.result = Some(result);
            }
        }
        Some(Err(Trouble::Unreadable(what))) => {
            out.failure = Some(refusal(index, "Unreadable", &what));
        }
        Some(Err(Trouble::Driver(e))) => {
            let place = |offset: usize| Some(char_offset(sql, sent.start + offset));
            out.failure = Some(run_error(index, &e, place));
            out.broken = ends_connection(&e);
            if !result.rows.is_empty() {
                out.result = Some(result);
            }
        }
    }
    if out.broken && job.is_cancelled() {
        // Given up because the server did not confirm the cancel.
        out.failure = Some(cancelled_error(index));
    }
    out
}

fn perform(
    conn: &Connection,
    sql: &str,
    max: usize,
    full_blobs: bool,
    result: &mut StatementResult,
) -> Result<(), Trouble> {
    // One more than asked for, to know whether there are more.
    let first = u32::try_from(max.saturating_add(1)).map_or(PAGE, |rows| rows.min(PAGE));
    let mut statement = prepare(conn, sql, first)?;
    if !statement.is_query() {
        result.rows_affected = statement.execute(&[])?.rows_affected();
        return Ok(());
    }

    let queried = match statement.query(&[]) {
        Ok(cursor) => {
            let columns = columns_of(cursor.columns());
            if columns.iter().any(|(_, t)| is_xml(t)) {
                drop(cursor);
                None
            } else {
                Some((cursor, columns))
            }
        }
        // Rows come with the first answer, so it may be this that meets the XML.
        Err(e) if matches!(e.kind(), ErrorKind::UnsupportedDbType(_)) => None,
        Err(e) => return Err(e.into()),
    };
    let (cursor, columns) = match queried {
        Some(readable) => readable,
        None => xml_as_text(conn, sql, first)?,
    };
    let types: Vec<&'static DbType> = cursor.columns().iter().map(|c| c.db_type()).collect();
    result.returns_rows = true;
    result.column_types = columns.iter().map(|(_, t)| type_name(t).into()).collect();
    result.columns = columns.into_iter().map(|(name, _)| name).collect();
    // The server makes rows only as they are fetched, so leaving the loop is all it
    // takes to stop there.
    for row in cursor {
        let mut row = row?;
        if result.rows.len() >= max {
            result.truncated = true;
            break;
        }
        let values: Result<Vec<Value>, Trouble> = types
            .iter()
            .enumerate()
            .map(|(at, db_type)| cell_value(&mut row, at, db_type, full_blobs))
            .collect();
        result.rows.push(values?);
    }
    Ok(())
}

fn prepare(conn: &Connection, sql: &str, first: u32) -> Result<Statement, oracledb::Error> {
    conn.statement(sql)?
        .prefetch_rows(first)
        .fetch_array_size(PAGE)
        .exclude_from_cache()
        .build()
}

type Column = (String, &'static DbType);

fn columns_of(columns: &[Metadata]) -> Vec<Column> {
    let column = |c: &Metadata| (c.name().to_string(), c.db_type());
    columns.iter().map(column).collect()
}

fn is_xml(db_type: &DbType) -> bool {
    type_name(db_type) == "XMLTYPE"
}

/// The rows of a query with XML in them, which the driver cannot read: the server
/// writes it out as text. The columns are the query's own.
fn xml_as_text(conn: &Connection, sql: &str, first: u32) -> Result<(Cursor, Vec<Column>), Trouble> {
    let mut asked = prepare(conn, sql, first)?;
    asked.ensure_fully_parsed()?;
    let columns = columns_of(asked.out_metadata());
    drop(asked);
    let xml: Vec<bool> = columns.iter().map(|(_, t)| is_xml(t)).collect();
    // A query that cannot stand inside another, such as one FOR UPDATE.
    let refused = |e: oracledb::Error| match e.db_error_code() {
        Some(900..=999 | 2014 | 2287 | 32031..=32049) => Trouble::Unreadable(
            "This query returns XML, which has to be made text here. Write \
             XMLSERIALIZE(CONTENT x AS CLOB) in the query, for the column x."
                .into(),
        ),
        _ => Trouble::Driver(e),
    };
    let cursor = prepare(conn, &with_xml_as_text(sql, &xml), first)
        .and_then(|statement| statement.query(&[]))
        .map_err(refused)?;
    Ok((cursor, columns))
}

/// The query inside another one that names its columns anew, since two of them may have
/// the same name.
fn with_xml_as_text(sql: &str, xml: &[bool]) -> String {
    let names: Vec<String> = (1..=xml.len()).map(|n| format!("c{n}")).collect();
    let read: Vec<String> = names
        .iter()
        .zip(xml)
        .map(|(name, is_xml)| {
            if *is_xml {
                format!("XMLSERIALIZE(CONTENT {name} AS CLOB)")
            } else {
                name.clone()
            }
        })
        .collect();
    format!(
        "WITH litedb_q ({}) AS (\n{sql}\n)\nSELECT {} FROM litedb_q",
        names.join(", "),
        read.join(", ")
    )
}

/// The plan of the statement after EXPLAIN, as text, one row a line.
///
/// EXPLAIN PLAN compiles the statement and runs nothing, but it writes the plan to a
/// table, which is a change like any other. So it is undone: to a savepoint when the
/// transaction it ran in was there before, and altogether when it was not.
fn explain(link: &Link, index: usize, sql: &str, rest: usize, job: &Job) -> Outcome {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let id = format!("litedb_{}", NEXT.fetch_add(1, Ordering::Relaxed));
    let prefix = format!("EXPLAIN PLAN SET STATEMENT_ID = '{id}' FOR ");
    let text = format!("{prefix}{}\n", without_semicolon(&sql[rest..]));
    let read =
        format!("SELECT plan_table_output FROM TABLE(DBMS_XPLAN.DISPLAY(NULL, '{id}', 'TYPICAL'))");

    let conn = &link.conn;
    let started = Instant::now();
    let nested = link.in_transaction();
    let mut result = StatementResult::new(index);
    let done = stoppable(link, job, || {
        if nested {
            conn.execute("SAVEPOINT litedb_explain", &[])?;
        }
        conn.execute(&text, &[])?;
        perform(conn, &read, usize::MAX, false, &mut result)
    });

    let mut out = Outcome::default();
    match done {
        None => {
            out.failure = Some(cancelled_error(index));
            return out;
        }
        Some(Ok(())) => {
            result.columns = vec!["plan".into()];
            result.elapsed_ms = started.elapsed().as_millis() as u64;
            out.result = Some(result);
        }
        Some(Err(Trouble::Unreadable(what))) => {
            out.failure = Some(refusal(index, "Unreadable", &what));
        }
        Some(Err(Trouble::Driver(e))) => {
            let place = |offset: usize| {
                let inside = offset.checked_sub(prefix.len())?;
                Some(char_offset(sql, rest + inside))
            };
            out.failure = Some(run_error(index, &e, place));
            out.broken = ends_connection(&e);
        }
    }
    if !out.broken {
        let undone = if nested {
            conn.execute("ROLLBACK TO SAVEPOINT litedb_explain", &[])
                .map(|_| ())
        } else {
            conn.rollback()
        };
        if let Err(e) = undone {
            out.broken = true;
            out.failure.get_or_insert(run_error(index, &e, |_| None));
        }
    }
    out
}

/// A run that changes nothing: each statement has to pass `read_only_problem` before
/// any of them runs, and then gets a READ ONLY transaction that is rolled back.
fn run_read_only(link: &Link, job: &Job) -> Ran {
    let mut ran = Ran::default();
    for (index, sql) in job.statements.iter().enumerate() {
        if explained(sql).is_some() {
            continue;
        }
        if let Some(problem) = read_only_problem(sql) {
            let refused = refusal(index, "ReadOnly", &problem);
            ran.response.errors.push(refused);
            return ran;
        }
    }
    for (index, sql) in job.statements.iter().enumerate() {
        let mut out = if let Some(rest) = explained(sql) {
            // Its plan could not be written in a READ ONLY transaction.
            explain(link, index, sql, rest, job)
        } else {
            let asked = Instant::now();
            loop {
                if let Err(e) = link.conn.execute("SET TRANSACTION READ ONLY", &[]) {
                    ran.broken = true;
                    ran.response.errors.push(run_error(index, &e, |_| None));
                    return ran;
                }
                let out = run_one(link, index, sql, job);
                let code = out.failure.as_ref().and_then(|f| f.code.as_deref());
                let again = code == Some("ORA-01466")
                    && !out.broken
                    && !job.is_cancelled()
                    && asked.elapsed() < SETTLE_LIMIT;
                if !again || link.conn.rollback().is_err() {
                    break out;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        };
        if !out.broken && link.conn.rollback().is_err() {
            out.broken = true;
        }
        ran.response.results.extend(out.result);
        ran.broken = out.broken;
        if let Some(failure) = out.failure {
            ran.response.errors.push(failure);
            break;
        }
        if ran.broken {
            break;
        }
    }
    ran
}

fn run_statements(link: &mut Link, job: &Job) -> Ran {
    let opts = &job.opts;
    let mut ran = Ran::default();
    let stop_on_error = opts.transaction || !opts.continue_on_error;
    if opts.transaction {
        if let Some(error) = transaction_problem(link, job) {
            ran.response.errors.push(error);
            return ran;
        }
    }

    let mut changed = 0u64;
    for (index, sql) in job.statements.iter().enumerate() {
        let was_in_transaction = link.in_transaction();
        let mut out = match explained(sql) {
            Some(rest) => explain(link, index, sql, rest, job),
            None => run_one(link, index, sql, job),
        };
        if !out.broken {
            if !opts.transaction {
                settle(link, index, sql, opts.session, &mut out);
            } else if out.failure.is_none() && was_in_transaction && !link.in_transaction() {
                // A procedure can end the transaction from the inside.
                out.failure = Some(refusal(
                    index,
                    "ImplicitCommit",
                    "This statement ended the transaction the script ran in. What came before it \
                     may be saved, and what comes after it did not run.",
                ));
            }
        }
        changed += out.result.as_ref().map_or(0, |r| r.rows_affected);
        ran.response.results.extend(out.result);
        let failed = out.failure.is_some();
        ran.response.errors.extend(out.failure);
        if out.broken {
            ran.broken = true;
            break;
        }
        if failed && (stop_on_error || job.is_cancelled()) {
            break;
        }
    }

    if opts.transaction {
        let last = job.statements.len().saturating_sub(1);
        if let (true, Some(limit)) = (ran.response.errors.is_empty(), opts.max_changes) {
            if changed > limit {
                let error = too_many_changes(last, changed, limit);
                ran.response.errors.push(error);
            }
        }
        finish(link, &mut ran, last);
    }
    ran
}

/// What a statement leaves open is saved at once, or undone if it failed, unless it
/// is in a transaction the user opened. That one stays until something ends it: a
/// COMMIT, a ROLLBACK, or DDL.
fn settle(link: &mut Link, index: usize, sql: &str, session: bool, out: &mut Outcome) {
    let failed = out.failure.is_some();
    // The server says with every answer whether a transaction is open, but the
    // driver does not take that from an error.
    if failed && link.conn.ping().is_err() {
        out.broken = true;
        return;
    }
    let in_transaction = link.in_transaction();
    if link.open || (session && !failed && opens_transaction(sql)) {
        link.open = in_transaction;
        return;
    }
    if !in_transaction {
        return;
    }
    let settled = if failed {
        link.conn.rollback()
    } else {
        link.conn.commit()
    };
    if let Err(e) = settled {
        out.broken = ends_connection(&e);
        if !failed {
            out.failure = Some(unsaved(index, &e));
            out.result = out.result.take().filter(|r| r.returns_rows);
        }
    }
}

/// The error of a COMMIT that failed.
fn unsaved(index: usize, e: &oracledb::Error) -> RunError {
    let mut error = run_error(index, e, |_| None);
    if ends_connection(e) {
        error.message = format!(
            "The connection was lost while the changes were being saved, so they may or may not \
             be. {}",
            error.message
        );
    }
    error
}

/// Ends the run's own transaction: saved if nothing went wrong, otherwise undone.
fn finish(link: &Link, ran: &mut Ran, last: usize) {
    if !ran.broken && ran.response.errors.is_empty() {
        let Err(e) = link.conn.commit() else {
            return;
        };
        ran.response.errors.push(unsaved(last, &e));
        if ends_connection(&e) {
            ran.broken = true;
            return;
        }
    }
    // The server undoes it by itself when the connection is lost.
    ran.response.rolled_back = true;
    if !ran.broken && link.conn.rollback().is_err() {
        ran.broken = true;
    }
}

/// Why a script cannot run as all or nothing, before any of it has.
fn transaction_problem(link: &Link, job: &Job) -> Option<RunError> {
    if link.open {
        return Some(refusal(
            0,
            "TransactionOpen",
            "A transaction is already open in this session, and undoing the script would undo it \
             too. Nothing ran. Commit it or roll it back first, or run with Transaction off.",
        ));
    }
    for (index, sql) in job.statements.iter().enumerate() {
        if explained(sql).is_some() {
            continue;
        }
        // On its own, a statement that commits is still all or nothing.
        if job.statements.len() > 1 && commits(sql) {
            return Some(refusal(
                index,
                "ImplicitCommit",
                "Oracle commits at this statement, so the script cannot run as all or nothing. \
                 Nothing ran. Run the statements one at a time, or with Transaction off.",
            ));
        }
        if job.opts.max_changes.is_some() && hides_changes(sql) {
            return Some(refusal(
                index,
                "TooManyChanges",
                "This run has a limit on the rows it changes, and what this statement changes \
                 cannot be counted. Nothing ran.",
            ));
        }
    }
    None
}

// --- Reading Oracle SQL -----------------------------------------------------

fn tokens(sql: &str) -> Vec<Token<'_>> {
    Scan::new(Dialect::Oracle, sql).all_or_none()
}

/// A PL/SQL unit that a statement creates, and where to look for its mistakes.
struct Unit {
    /// As the dictionary writes it: PROCEDURE, PACKAGE BODY.
    kind: String,
    owner: Option<String>,
    name: String,
    /// The byte the dictionary counts lines from.
    base: usize,
}

const UNITS: &[&str] = &[
    "FUNCTION",
    "PROCEDURE",
    "PACKAGE",
    "TRIGGER",
    "TYPE",
    "LIBRARY",
];

fn created_unit(all: &[Token]) -> Option<Unit> {
    let mut rest = all
        .iter()
        .skip_while(|t| t.kind == Kind::Semicolon)
        .peekable();
    rest.next().filter(|t| t.is("CREATE"))?;
    if rest.next_if(|t| t.is("OR")).is_some() {
        rest.next();
    }
    rest.next_if(|t| t.is_any(&["EDITIONABLE", "NONEDITIONABLE"]));
    let first = rest.next()?;
    let word = UNITS.iter().find(|word| first.is(word))?;
    let mut kind = word.to_string();
    if rest.next_if(|t| t.is("BODY")).is_some() {
        kind.push_str(" BODY");
    }
    if rest.next_if(|t| t.is("IF")).is_some() {
        // IF NOT EXISTS
        rest.next();
        rest.next();
    }
    let mut owner = None;
    let mut name = identifier(rest.next()?);
    if rest.next_if(|t| t.text == ".").is_some() {
        owner = Some(name);
        name = identifier(rest.next()?);
    }
    // The dictionary keeps a unit from its first word on, and of a trigger the body.
    let body = rest.find(|t| kind == "TRIGGER" && t.is_any(&["DECLARE", "BEGIN", "COMPOUND"]));
    Some(Unit {
        owner,
        name,
        base: body.map_or(first.start, |t| t.start),
        kind,
    })
}

/// A name as the dictionary has it.
fn identifier(token: &Token) -> String {
    match token.kind {
        Kind::Quoted => token.text.trim_matches('"').to_string(),
        _ => token.text.to_uppercase(),
    }
}

/// Whether the text is a PL/SQL block, which may start with a label.
fn is_block(all: &[Token]) -> bool {
    let mut rest = all.iter().skip_while(|t| t.kind == Kind::Semicolon);
    match rest.next() {
        Some(t) if t.text == "<" => rest.next().is_some_and(|t| t.text == "<"),
        Some(t) => t.is_any(&["BEGIN", "DECLARE"]),
        None => false,
    }
}

/// A statement as the server takes it.
struct Sent {
    text: String,
    /// The byte of the user's text it starts at.
    start: usize,
    unit: Option<Unit>,
}

/// The statement without the comments before it, which hide from the driver what
/// kind it is, and with the semicolon the server wants: PL/SQL ends with one, on a
/// line of its own in case the last line ends in a comment, and SQL with none.
/// `None` when there is nothing to run.
fn sendable(sql: &str) -> Option<Sent> {
    let first = Scan::new(Dialect::Oracle, sql)
        .find(|token| !matches!(token, Ok(t) if t.kind == Kind::Semicolon))?;
    let start = first.map_or(0, |t| t.start);
    let all = tokens(sql);
    let unit = created_unit(&all);
    let body = &sql[start..];
    let text = if unit.is_none() && !is_block(&all) {
        // The driver sees the first word only when something follows it.
        format!("{}\n", without_semicolon(body))
    } else if all.last().is_some_and(|t| t.kind == Kind::Semicolon) {
        body.to_string()
    } else {
        format!("{body}\n;")
    };
    Some(Sent { text, start, unit })
}

fn without_semicolon(sql: &str) -> &str {
    match tokens(sql).last() {
        Some(last) if last.kind == Kind::Semicolon => &sql[..last.start],
        _ => sql,
    }
}

/// The byte at which the statement after a leading EXPLAIN starts. The user's own
/// EXPLAIN PLAN is Oracle's, and left alone.
fn explained(sql: &str) -> Option<usize> {
    let mut rest = Scan::new(Dialect::Oracle, sql)
        .skip_while(|token| matches!(token, Ok(t) if t.kind == Kind::Semicolon));
    let first = rest.next()?.ok()?;
    let plan = matches!(rest.next(), Some(Ok(next)) if next.is("PLAN"));
    (first.kind == Kind::Word && first.is("EXPLAIN") && !plan).then(|| first.end())
}

/// Why a text cannot run for an agent that may only read, or `None` when it can.
fn read_only_problem(sql: &str) -> Option<String> {
    const ONE: &str = "This run is read-only and takes one statement at a time.";
    let scanned = Scan::new(Dialect::Oracle, sql).collect::<Result<Vec<_>, _>>();
    let all = match scanned {
        Ok(all) => all,
        Err(what) => {
            return Some(format!(
                "This run is read-only, and the statement has {what}."
            ))
        }
    };
    let start = all.iter().position(|t| t.kind != Kind::Semicolon);
    let end = all.iter().rposition(|t| t.kind != Kind::Semicolon);
    let (Some(start), Some(end)) = (start, end) else {
        return Some("This run is read-only, and there is nothing in it to read.".into());
    };
    let all = &all[start..=end];
    if all[0].kind != Kind::Word || !all[0].is_any(&["SELECT", "WITH"]) {
        return Some("This run is read-only and takes only SELECT.".into());
    }
    for (at, token) in all.iter().enumerate() {
        let next = |words: &[&str]| all.get(at + 1).is_some_and(|n| n.is_any(words));
        // Its body can do anything, in a transaction of its own.
        if token.is("WITH") && next(&["FUNCTION", "PROCEDURE"]) {
            return Some("This run is read-only and cannot use WITH FUNCTION.".into());
        }
        if token.is("FOR") && next(&["UPDATE"]) {
            return Some("This run is read-only and cannot use FOR UPDATE.".into());
        }
        // A sequence keeps the number it gave out, rolled back or not.
        if token.text == "." && next(&["NEXTVAL"]) {
            return Some("This run is read-only and cannot use NEXTVAL.".into());
        }
        if token.kind == Kind::Semicolon {
            return Some(ONE.into());
        }
    }
    None
}

/// Whether a ROLLBACK at `at` goes back to a savepoint and leaves the transaction.
fn to_savepoint(all: &[Token], at: usize) -> bool {
    let next = all.get(at + 1);
    let next = next.filter(|t| !t.is("WORK")).or_else(|| all.get(at + 2));
    next.is_some_and(|t| t.is("TO"))
}

/// Whether the statement ends the transaction it runs in: COMMIT, ROLLBACK, DDL, or
/// a block with one of the first two in it.
fn commits(sql: &str) -> bool {
    const COMMITTING: &[&str] = &[
        "ADMINISTER",
        "ALTER",
        "ANALYZE",
        "ASSOCIATE",
        "AUDIT",
        "COMMENT",
        "COMMIT",
        "CREATE",
        "DISASSOCIATE",
        "DROP",
        "FLASHBACK",
        "GRANT",
        "NOAUDIT",
        "PURGE",
        "RENAME",
        "REVOKE",
        "TRUNCATE",
    ];
    let all = tokens(sql);
    if is_block(&all) {
        return all
            .iter()
            .enumerate()
            .any(|(at, t)| t.is("COMMIT") || (t.is("ROLLBACK") && !to_savepoint(&all, at)));
    }
    let Some(at) = all.iter().position(|t| t.kind != Kind::Semicolon) else {
        return false;
    };
    let first = all[at];
    if first.is("ALTER") && all.get(at + 1).is_some_and(|t| t.is("SESSION")) {
        return false;
    }
    first.is_any(COMMITTING) || (first.is("ROLLBACK") && !to_savepoint(&all, at))
}

fn opens_transaction(sql: &str) -> bool {
    let all = tokens(sql);
    let mut rest = all.iter().skip_while(|t| t.kind == Kind::Semicolon);
    rest.next().is_some_and(|t| t.is("SET")) && rest.next().is_some_and(|t| t.is("TRANSACTION"))
}

/// Whether the statement could change rows without a count of them.
fn hides_changes(sql: &str) -> bool {
    let first = Scan::new(Dialect::Oracle, sql).first();
    is_block(&tokens(sql)) || first.is_some_and(|t| t.is_any(&["CALL", "TRUNCATE"]))
}

/// Whether a pooled connection is as it was after this statement: a plain read or
/// write, and no ALTER SESSION, package or anything else that could outlast it.
fn leaves_nothing_behind(sql: &str) -> bool {
    const PLAIN: &[&str] = &["SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "MERGE"];
    let first = Scan::new(Dialect::Oracle, sql).first();
    first.is_some_and(|t| t.kind == Kind::Word && t.is_any(PLAIN))
}

/// The mistakes in a unit that was created with some, as one error.
fn compile_error(conn: &Connection, index: usize, sql: &str, unit: &Unit) -> RunError {
    let quoted = |text: &str| format!("'{}'", text.replace('\'', "''"));
    let owner = match &unit.owner {
        Some(owner) => quoted(owner),
        None => "sys_context('USERENV', 'CURRENT_SCHEMA')".into(),
    };
    let query = format!(
        "SELECT line, position, text FROM all_errors WHERE owner = {owner} AND name = {} \
         AND type = {} AND attribute = 'ERROR' ORDER BY sequence",
        quoted(&unit.name),
        quoted(&unit.kind),
    );
    let mistakes = mistakes(conn, &query).unwrap_or_default();
    // "Statement ignored" only repeats, one level up, what the line below it says.
    let telling = |m: &&Mistake| m.line > 0 && !m.text.contains("Statement ignored");
    let mut told: Vec<&Mistake> = mistakes.iter().filter(telling).collect();
    if told.is_empty() {
        told = mistakes.iter().collect();
    }

    let mut message = format!(
        "The {} {} was created, but it does not compile.",
        unit.kind.to_lowercase(),
        unit.name
    );
    for mistake in &told {
        let text = mistake.text.trim_end();
        let _ = match spot(sql, unit.base, mistake) {
            Some((line, _)) => write!(message, "\nLine {line}: {text}"),
            None => write!(message, "\n{text}"),
        };
    }
    let position = told
        .first()
        .and_then(|mistake| spot(sql, unit.base, mistake))
        .map(|(_, position)| position);
    RunError {
        statement: index,
        message,
        code: Some("ORA-24344".into()),
        cancelled: false,
        position,
    }
}

struct Mistake {
    line: usize,
    column: usize,
    text: String,
}

fn mistakes(conn: &Connection, query: &str) -> Result<Vec<Mistake>, oracledb::Error> {
    let mut mistakes = Vec::new();
    for row in conn.query(query, &[])? {
        let row = row?;
        let number = |at: usize| -> Result<usize, oracledb::Error> {
            let text = row.get::<Option<String>>(at)?;
            Ok(text.and_then(|t| t.parse().ok()).unwrap_or(0))
        };
        mistakes.push(Mistake {
            line: number(0)?,
            column: number(1)?,
            text: row.get::<Option<String>>(2)?.unwrap_or_default(),
        });
    }
    Ok(mistakes)
}

/// The line and the character of the user's text a mistake is at. The dictionary
/// counts both from `base`.
fn spot(sql: &str, base: usize, mistake: &Mistake) -> Option<(usize, usize)> {
    let start = match mistake.line {
        0 => return None,
        1 => base,
        line => base + sql[base..].match_indices('\n').nth(line - 2)?.0 + 1,
    };
    let line = sql[..start].matches('\n').count() + 1;
    let position = char_offset(sql, start) + mistake.column.saturating_sub(1);
    Some((line, position))
}

// --- Values -----------------------------------------------------------------

/// The database's own names of the types a column can have.
const TYPE_NAMES: &[(&DbType, &str)] = &[
    (oracledb::DB_TYPE_VARCHAR, "VARCHAR2"),
    (oracledb::DB_TYPE_NVARCHAR, "NVARCHAR2"),
    (oracledb::DB_TYPE_CHAR, "CHAR"),
    (oracledb::DB_TYPE_NCHAR, "NCHAR"),
    (oracledb::DB_TYPE_NUMBER, "NUMBER"),
    (oracledb::DB_TYPE_BINARY_INTEGER, "BINARY_INTEGER"),
    (oracledb::DB_TYPE_BINARY_FLOAT, "BINARY_FLOAT"),
    (oracledb::DB_TYPE_BINARY_DOUBLE, "BINARY_DOUBLE"),
    (oracledb::DB_TYPE_BOOLEAN, "BOOLEAN"),
    (oracledb::DB_TYPE_DATE, "DATE"),
    (oracledb::DB_TYPE_TIMESTAMP, "TIMESTAMP"),
    (oracledb::DB_TYPE_TIMESTAMP_TZ, "TIMESTAMP WITH TIME ZONE"),
    (
        oracledb::DB_TYPE_TIMESTAMP_LTZ,
        "TIMESTAMP WITH LOCAL TIME ZONE",
    ),
    (oracledb::DB_TYPE_INTERVAL_DS, "INTERVAL DAY TO SECOND"),
    (oracledb::DB_TYPE_INTERVAL_YM, "INTERVAL YEAR TO MONTH"),
    (oracledb::DB_TYPE_RAW, "RAW"),
    (oracledb::DB_TYPE_LONG, "LONG"),
    (oracledb::DB_TYPE_LONG_NVARCHAR, "LONG"),
    (oracledb::DB_TYPE_LONG_RAW, "LONG RAW"),
    (oracledb::DB_TYPE_CLOB, "CLOB"),
    (oracledb::DB_TYPE_NCLOB, "NCLOB"),
    (oracledb::DB_TYPE_BLOB, "BLOB"),
    (oracledb::DB_TYPE_BFILE, "BFILE"),
    (oracledb::DB_TYPE_ROWID, "ROWID"),
    (oracledb::DB_TYPE_UROWID, "UROWID"),
    (oracledb::DB_TYPE_JSON, "JSON"),
    (oracledb::DB_TYPE_VECTOR, "VECTOR"),
    (oracledb::DB_TYPE_XMLTYPE, "XMLTYPE"),
    (oracledb::DB_TYPE_OBJECT, "OBJECT"),
    (oracledb::DB_TYPE_CURSOR, "CURSOR"),
];

fn type_name(db_type: &DbType) -> &'static str {
    let known = TYPE_NAMES.iter().find(|(known, _)| *known == db_type);
    known.map_or("UNKNOWN", |(_, name)| *name)
}

/// A cell as JSON, or an error that names the type when it is one the driver or this
/// cannot read.
fn cell_value(
    row: &mut Row,
    at: usize,
    db_type: &DbType,
    full_blobs: bool,
) -> Result<Value, Trouble> {
    let value = match type_name(db_type) {
        "VARCHAR2" | "NVARCHAR2" | "CHAR" | "NCHAR" | "LONG" | "CLOB" | "NCLOB" | "ROWID"
        | "UROWID" => row.get::<Option<String>>(at)?.map(Value::String),
        "NUMBER" | "BINARY_INTEGER" => row
            .get::<Option<OracleNumber>>(at)?
            .map(|number| number_value(number.to_string())),
        "BINARY_FLOAT" => row.get::<Option<f32>>(at)?.map(value::float32_value),
        "BINARY_DOUBLE" => row.get::<Option<f64>>(at)?.map(value::float_value),
        "BOOLEAN" => row.get::<Option<bool>>(at)?.map(Value::Bool),
        "DATE" | "TIMESTAMP" => row
            .get::<Option<OracleTimestamp>>(at)?
            .map(|t| Value::String(moment(&t))),
        "TIMESTAMP WITH TIME ZONE" | "TIMESTAMP WITH LOCAL TIME ZONE" => row
            .get::<Option<OracleTimestamp>>(at)?
            .map(|t| Value::String(zoned_moment(&t))),
        "INTERVAL DAY TO SECOND" => row
            .get::<Option<OracleIntervalDS>>(at)?
            .map(|i| Value::String(days_text(&i))),
        "INTERVAL YEAR TO MONTH" => row
            .get::<Option<OracleIntervalYM>>(at)?
            .map(|i| Value::String(months_text(&i))),
        "RAW" | "LONG RAW" => row
            .get::<Option<Vec<u8>>>(at)?
            .map(|bytes| value::blob_value(&bytes, full_blobs)),
        "BLOB" => match row.take::<Option<Lob>>(at)? {
            Some(lob) => Some(lob_value(lob, full_blobs)?),
            None => None,
        },
        "JSON" => row.get::<Option<JsonValue>>(at)?.map(|json| {
            let mut text = String::new();
            write_json(&mut text, &json);
            Value::String(text)
        }),
        "VECTOR" => row
            .get::<Option<Vector>>(at)?
            .map(|vector| Value::String(vector_text(&vector))),
        other => {
            return Err(Trouble::Unreadable(format!(
                "Column {} is of type {other}, which cannot be shown. Convert it to text in the \
                 query.",
                at + 1
            )));
        }
    };
    Ok(value.unwrap_or(Value::Null))
}

/// A whole number as one, where JSON can hold it. Everything else as the digits the
/// database has, because a double would round them.
fn number_value(digits: String) -> Value {
    match digits.parse::<i64>() {
        Ok(whole) => value::int_value(whole),
        Err(_) => Value::String(digits),
    }
}

/// The content of a BLOB, which takes a trip to the server for each piece, or its
/// size alone when it is too large to show.
fn lob_value(mut lob: Lob, full: bool) -> Result<Value, Trouble> {
    let size = lob.get_size()?;
    if !full && size > value::BLOB_INLINE_LIMIT {
        return Ok(value::blob_size(size));
    }
    let mut bytes = Vec::with_capacity(size);
    let mut piece = vec![0; size.clamp(1, 1 << 20)];
    while bytes.len() < size {
        match lob.read(&mut piece) {
            Ok(0) => break,
            Ok(read) => bytes.extend_from_slice(&piece[..read]),
            Err(e) => {
                // The driver's own error is inside, a cancel among them.
                let inner = e.into_inner().map(|e| e.downcast::<oracledb::Error>());
                return Err(match inner {
                    Some(Ok(e)) => Trouble::Driver(*e),
                    _ => Trouble::Unreadable("A BLOB could not be read to its end.".into()),
                });
            }
        }
    }
    Ok(value::blob_value(&bytes, full))
}

/// The time of day in nanoseconds.
fn nanoseconds(minutes: i64, t: &OracleTimestamp) -> u64 {
    let seconds = minutes * 60 + i64::from(t.second());
    seconds.unsigned_abs() * 1_000_000_000 + u64::from(t.nanoseconds())
}

fn moment(t: &OracleTimestamp) -> String {
    let minutes = i64::from(t.hour()) * 60 + i64::from(t.minute());
    format!(
        "{:04}-{:02}-{:02} {}",
        t.year(),
        t.month(),
        t.day(),
        value::time_text(nanoseconds(minutes, t), 9)
    )
}

/// The driver gives these in UTC. A time zone that is an offset is applied again; one
/// that is a name, and the session's own, stay in UTC and say so.
fn zoned_moment(t: &OracleTimestamp) -> String {
    let offset = i64::from(t.offset_minutes());
    if offset == 0 {
        return format!("{} +00:00", moment(t));
    }
    let minutes = i64::from(t.hour()) * 60 + i64::from(t.minute()) + offset;
    let day = value::day_number(t.year().into(), t.month().into(), t.day().into());
    format!(
        "{} {} {}",
        value::date_text(day + minutes.div_euclid(24 * 60)),
        value::time_text(nanoseconds(minutes.rem_euclid(24 * 60), t), 9),
        value::offset_text(offset)
    )
}

/// '+01 02:03:04[.5]', as Oracle writes it. Every part of a negative one is negative.
fn days_text(i: &OracleIntervalDS) -> String {
    let parts = [i.days(), i32::from(i.hours()), i32::from(i.minutes())];
    let rest = [i32::from(i.seconds()), i.nanoseconds()];
    let sign = if parts.iter().chain(&rest).any(|part| *part < 0) {
        '-'
    } else {
        '+'
    };
    let [days, hours, minutes] = parts.map(|part| u64::from(part.unsigned_abs()));
    let [seconds, nanos] = rest.map(|part| u64::from(part.unsigned_abs()));
    let time = ((hours * 60 + minutes) * 60 + seconds) * 1_000_000_000 + nanos;
    format!("{sign}{days:02} {}", value::time_text(time, 9))
}

/// '+01-02', as Oracle writes it.
fn months_text(i: &OracleIntervalYM) -> String {
    let (years, months) = (i.years(), i.months());
    let sign = if years < 0 || months < 0 { '-' } else { '+' };
    format!(
        "{sign}{:02}-{:02}",
        years.unsigned_abs(),
        months.unsigned_abs()
    )
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02X}")).collect()
}

/// JSON as text, with every digit of its numbers. The driver does not keep the order
/// of an object's names, so they are sorted.
fn write_json(out: &mut String, json: &JsonValue) {
    let quoted = |text: String| Value::String(text).to_string();
    match json {
        JsonValue::Null => out.push_str("null"),
        JsonValue::Boolean(v) => out.push_str(if *v { "true" } else { "false" }),
        JsonValue::Number(v) => out.push_str(&v.to_string()),
        JsonValue::BinaryFloat(v) => out.push_str(&value::float32_value(*v).to_string()),
        JsonValue::BinaryDouble(v) => out.push_str(&value::float_value(*v).to_string()),
        JsonValue::String(v) => out.push_str(&quoted(v.clone())),
        JsonValue::Timestamp(v) => out.push_str(&quoted(moment(v).replacen(' ', "T", 1))),
        JsonValue::IntervalDS(v) => out.push_str(&quoted(v.to_string())),
        JsonValue::IntervalYM(v) => out.push_str(&quoted(v.to_string())),
        JsonValue::Raw(v) | JsonValue::JsonId(v) => out.push_str(&quoted(hex(v))),
        JsonValue::Vector(v) => out.push_str(&vector_text(v)),
        JsonValue::JsonArray(items) => {
            out.push('[');
            for (at, item) in items.iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                write_json(out, item);
            }
            out.push(']');
        }
        JsonValue::JsonObject(members) => {
            let mut names: Vec<&String> = members.keys().collect();
            names.sort();
            out.push('{');
            for (at, name) in names.into_iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                out.push_str(&quoted(name.clone()));
                out.push(':');
                write_json(out, &members[name]);
            }
            out.push('}');
        }
    }
}

fn list<T: ToString>(items: &[T]) -> String {
    let items: Vec<String> = items.iter().map(T::to_string).collect();
    format!("[{}]", items.join(","))
}

fn numbers(data: &VectorData) -> String {
    match data {
        VectorData::Float32(v) => list(v),
        VectorData::Float64(v) => list(v),
        VectorData::Int8(v) => list(v),
        VectorData::Binary(v) => list(v),
    }
}

/// '[1,2.5]', and a sparse one as Oracle writes it: its size, where, and what.
fn vector_text(vector: &Vector) -> String {
    match vector {
        Vector::Dense(data) => numbers(data),
        Vector::Sparse(sparse) => format!(
            "[{},{},{}]",
            sparse.num_dimensions(),
            list(sparse.indices()),
            numbers(sparse.values())
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_text_sent_ends_as_the_server_wants_it() {
        let sent = |sql| sendable(sql).unwrap().text;
        assert_eq!(sent("SELECT 1 FROM dual;"), "SELECT 1 FROM dual\n");
        assert_eq!(
            sent("-- a\n/* b */ SELECT ';' FROM dual -- c"),
            "SELECT ';' FROM dual -- c\n"
        );
        assert_eq!(sent("COMMIT"), "COMMIT\n");
        assert_eq!(sent("BEGIN NULL; END -- a"), "BEGIN NULL; END -- a\n;");
        assert_eq!(sent("BEGIN NULL; END;"), "BEGIN NULL; END;");
        assert_eq!(sent("<<a>> BEGIN NULL; END"), "<<a>> BEGIN NULL; END\n;");
        for unit in [
            "CREATE PROCEDURE p AS BEGIN NULL; END",
            "create or replace editionable package body a.b as end",
            "CREATE OR REPLACE NONEDITIONABLE TYPE t AS OBJECT (a NUMBER)",
        ] {
            assert_eq!(sent(unit), format!("{unit}\n;"));
        }
        assert_eq!(
            sent("CREATE TABLE type (a NUMBER);"),
            "CREATE TABLE type (a NUMBER)\n"
        );
        for nothing in ["", " ; ", "-- a", "/* a */"] {
            assert!(sendable(nothing).is_none(), "{nothing}");
        }
        // The server says what is wrong with text that does not hold together.
        assert_eq!(sent("SELECT 'a"), "SELECT 'a\n");
        assert_eq!(sendable("/* a */ SELECT 1 FROM dual").unwrap().start, 8);
    }

    #[test]
    fn a_unit_is_known_by_the_name_the_dictionary_has() {
        let unit = |sql| {
            let unit = created_unit(&tokens(sql)).unwrap();
            (unit.kind, unit.owner, unit.name, unit.base)
        };
        assert_eq!(
            unit("CREATE OR REPLACE PACKAGE BODY hr.\"Pay\" AS END;"),
            ("PACKAGE BODY".into(), Some("HR".into()), "Pay".into(), 18)
        );
        assert_eq!(
            unit("CREATE FUNCTION IF NOT EXISTS f RETURN NUMBER IS BEGIN RETURN 1; END;"),
            ("FUNCTION".into(), None, "F".into(), 7)
        );
        let trigger = "CREATE TRIGGER g BEFORE INSERT ON t BEGIN NULL; END;";
        assert_eq!(unit(trigger).3, trigger.find("BEGIN").unwrap());
        assert!(created_unit(&tokens("CREATE TABLE t (a NUMBER)")).is_none());
        assert!(created_unit(&tokens("DROP PROCEDURE p")).is_none());
    }

    #[test]
    fn a_mistake_is_placed_in_the_text_the_user_wrote() {
        let sql = "-- \u{e9}\nCREATE PROCEDURE p AS\nBEGIN\n  nope;\nEND;";
        let base = sql.find("PROCEDURE").unwrap();
        let at = |line, column| {
            let text = String::new();
            spot(sql, base, &Mistake { line, column, text })
        };
        let nope = char_offset(sql, sql.find("nope").unwrap());
        assert_eq!(at(3, 3), Some((4, nope)));
        assert_eq!(at(1, 11), Some((2, char_offset(sql, base) + 10)));
        assert_eq!(at(0, 0), None);
        assert_eq!(at(9, 1), None);
    }

    #[test]
    fn explain_is_ours_and_explain_plan_is_oracles() {
        assert_eq!(explained("EXPLAIN SELECT 1 FROM dual"), Some(7));
        assert_eq!(explained("/* x */ explain/**/DELETE FROM t"), Some(15));
        assert_eq!(explained("EXPLAIN"), Some(7));
        assert_eq!(explained("EXPLAIN 'a"), Some(7));
        for sql in [
            "EXPLAIN PLAN FOR SELECT 1 FROM dual",
            "SELECT 1",
            "\"EXPLAIN\" 1",
            "",
        ] {
            assert_eq!(explained(sql), None, "{sql}");
        }
    }

    #[test]
    fn a_read_is_one_select_and_nothing_else() {
        for sql in [
            "SELECT 1 FROM dual",
            "WITH a AS (SELECT 1 x FROM dual) SELECT * FROM a;",
            "SELECT 'a; FOR UPDATE', q'[it's; NEXTVAL]' FROM dual -- ; DROP",
            "SELECT nextval, \"UPDATE\" FROM t",
        ] {
            assert_eq!(read_only_problem(sql), None, "{sql}");
        }
        for sql in [
            "",
            "-- nothing",
            "DELETE FROM t",
            "BEGIN NULL; END;",
            "EXPLAIN PLAN FOR SELECT 1 FROM dual",
            "SELECT 1 FROM dual; DELETE FROM t",
            "SELECT * FROM t FOR UPDATE",
            "SELECT * FROM t FOR/**/UPDATE NOWAIT",
            "WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM dual",
            "SELECT s.NEXTVAL FROM dual",
            "SELECT 'a",
        ] {
            assert!(read_only_problem(sql).is_some(), "{sql}");
        }
    }

    #[test]
    fn statements_that_commit_are_recognised() {
        for sql in [
            "CREATE TABLE t (a NUMBER)",
            "commit work",
            "ROLLBACK",
            "TRUNCATE TABLE t",
            "ALTER TABLE t ADD b NUMBER",
            "BEGIN DELETE FROM t; COMMIT; END;",
        ] {
            assert!(commits(sql), "{sql}");
        }
        for sql in [
            "DELETE FROM t",
            "ALTER SESSION SET NLS_LANGUAGE = 'GERMAN'",
            "ROLLBACK TO a",
            "ROLLBACK WORK TO SAVEPOINT a",
            "BEGIN ROLLBACK TO a; END;",
            "SELECT 'commit' FROM dual",
        ] {
            assert!(!commits(sql), "{sql}");
        }
        assert!(opens_transaction("set /* a */ transaction read only"));
        assert!(!opens_transaction("SET ROLE a"));
        assert!(hides_changes("DECLARE a NUMBER; BEGIN NULL; END;"));
        assert!(hides_changes("CALL p()"));
        assert!(!hides_changes("DELETE FROM t"));
        assert!(leaves_nothing_behind("select 1 from dual"));
        assert!(!leaves_nothing_behind(
            "ALTER SESSION SET NLS_LANGUAGE = 'GERMAN'"
        ));
    }

    fn config(value: Value) -> OracleConnectConfig {
        serde_json::from_value(value).expect("a config as the app sends it")
    }

    #[test]
    fn the_address_says_only_what_was_entered() {
        let service = config(json!({
            "host": "db", "port": 1521, "database": "FREEPDB1", "username": "u"
        }));
        assert_eq!(
            descriptor(&service, "db", 1521, false).unwrap(),
            "(DESCRIPTION=(ADDRESS=(PROTOCOL=tcp)(HOST=db)(PORT=1521))\
             (CONNECT_DATA=(SERVICE_NAME=FREEPDB1)))"
        );
        let sid = OracleConnectConfig {
            sid: true,
            ..service.clone()
        };
        let address = descriptor(&sid, "127.0.0.1", 2484, true).unwrap();
        assert!(address.contains("(PROTOCOL=tcps)") && address.contains("(SID=FREEPDB1)"));
        for bad in ["", "a)(b", "a=b", "a b"] {
            let odd = OracleConnectConfig {
                database: bad.into(),
                ..service.clone()
            };
            assert!(descriptor(&odd, "db", 1521, false).is_err(), "{bad}");
        }
        assert!(oracledb::Config::default()
            .set_connect_string(&address)
            .is_ok());
    }

    #[test]
    fn roles_and_ssl_modes_are_known_or_refused() {
        assert_eq!(auth_mode(None), Ok(None));
        assert_eq!(
            auth_mode(Some("SYSDBA")),
            Ok(Some(oracledb::AUTH_MODE_SYSDBA))
        );
        assert!(auth_mode(Some("root")).is_err());
        let with = |mode: &str| {
            let config = config(json!({
                "host": "db", "port": 1521, "database": "x", "username": "u", "sslMode": mode
            }));
            verifier(&config, "db").map(|v| v.is_some())
        };
        assert_eq!(with("disable"), Ok(false));
        assert_eq!(with("require"), Ok(true));
        assert!(with("maybe").unwrap_err().contains("maybe"));
    }

    #[test]
    fn values_keep_every_digit() {
        assert_eq!(number_value("42".into()), json!(42));
        assert_eq!(
            number_value("9007199254740993".into()),
            json!("9007199254740993")
        );
        assert_eq!(number_value("0.5".into()), json!("0.5"));
        assert_eq!(
            days_text(&OracleIntervalDS::new(1, 2, 3, 4, 500_000_000)),
            "+01 02:03:04.5"
        );
        assert_eq!(
            days_text(&OracleIntervalDS::new(0, -2, 0, 0, 0)),
            "-00 02:00:00"
        );
        assert_eq!(months_text(&OracleIntervalYM::new(100, 2)), "+100-02");
        assert_eq!(months_text(&OracleIntervalYM::new(0, -6)), "-00-06");
        let date = OracleTimestamp::new_date(2026, 2, 3).unwrap();
        assert_eq!(moment(&date), "2026-02-03 00:00:00");
        assert_eq!(zoned_moment(&date), "2026-02-03 00:00:00 +00:00");
        assert_eq!(
            vector_text(&Vector::Dense(VectorData::Float32(vec![1.0, 2.5]))),
            "[1,2.5]"
        );

        let mut members = std::collections::HashMap::new();
        members.insert("b\"".to_string(), JsonValue::Null);
        members.insert(
            "a".to_string(),
            JsonValue::JsonArray(vec![JsonValue::Boolean(true)]),
        );
        let mut text = String::new();
        write_json(&mut text, &JsonValue::JsonObject(members));
        assert_eq!(text, r#"{"a":[true],"b\"":null}"#);
    }

    // --- Against a server ---

    async fn open() -> Option<OraConn> {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let Some(url) = std::env::var("EVAL_ORACLE_URL")
            .ok()
            .and_then(|url| url::Url::parse(&url).ok())
        else {
            eprintln!("skipped: set EVAL_ORACLE_URL to run against Oracle");
            return None;
        };
        let config = config(json!({
            "host": url.host_str().unwrap_or("localhost"),
            "port": url.port().unwrap_or(1521),
            "database": url.path().trim_start_matches('/'),
            "username": url.username(),
            "password": crate::db::test_password(&url),
        }));
        let (conn, info) = OraConn::open(config, PathBuf::new())
            .await
            .expect("connect");
        assert_eq!(info.engine, "oracle");
        assert_eq!(
            info.server_version.split('.').count(),
            5,
            "{}",
            info.server_version
        );
        assert!(!info.read_only);
        Some(conn)
    }

    async fn run(conn: &OraConn, sql: &[&str], opts: RunOptions) -> RunResponse {
        let state = DbState::default();
        let statements: Vec<String> = sql.iter().map(|s| s.to_string()).collect();
        conn.run(&state, &statements, &opts, Arc::default())
            .await
            .expect("a connection")
    }

    /// A run that has to work, on the pool.
    async fn rows(conn: &OraConn, sql: &str) -> Vec<Vec<Value>> {
        let mut response = run(conn, &[sql], RunOptions::default()).await;
        assert!(response.errors.is_empty(), "{sql}: {:?}", response.errors);
        response.results.pop().map(|r| r.rows).unwrap_or_default()
    }

    /// A table of its own for each test, because they run at the same time.
    async fn table(conn: &OraConn, name: &str) -> String {
        let name = format!("litedb_{name}");
        rows(conn, &format!("DROP TABLE IF EXISTS {name} PURGE")).await;
        rows(
            conn,
            &format!("CREATE TABLE {name} (id NUMBER PRIMARY KEY)"),
        )
        .await;
        let fill = format!("INSERT INTO {name} SELECT level FROM dual CONNECT BY level <= 3");
        rows(conn, &fill).await;
        name
    }

    async fn count(conn: &OraConn, table: &str) -> Value {
        rows(conn, &format!("SELECT COUNT(*) FROM {table}")).await[0][0].clone()
    }

    fn session() -> RunOptions {
        RunOptions {
            session: true,
            ..Default::default()
        }
    }

    #[test]
    fn a_query_with_xml_is_read_through_another() {
        assert_eq!(
            with_xml_as_text("SELECT a, x, a FROM t -- all", &[false, true, false]),
            "WITH litedb_q (c1, c2, c3) AS (\nSELECT a, x, a FROM t -- all\n)\n\
             SELECT c1, XMLSERIALIZE(CONTENT c2 AS CLOB), c3 FROM litedb_q"
        );
    }

    #[tokio::test]
    async fn xml_is_read_as_text() {
        let Some(conn) = open().await else { return };
        let name = table(&conn, "xml").await;
        rows(&conn, &format!("ALTER TABLE {name} ADD x XMLTYPE")).await;
        let fill = format!("UPDATE {name} SET x = XMLTYPE('<a n=\"1\"/>') WHERE id > 1");
        rows(&conn, &fill).await;

        // The first row has none, so the driver stumbles after it has begun.
        let sql = format!("SELECT t.*, id FROM {name} t ORDER BY id");
        let response = run(&conn, &[&sql], RunOptions::default()).await;
        assert!(response.errors.is_empty(), "{:?}", response.errors);
        let result = &response.results[0];
        assert_eq!(result.columns, ["ID", "X", "ID"]);
        assert_eq!(result.column_types, ["NUMBER", "XMLTYPE", "NUMBER"]);
        let text = |at: usize| result.rows[at][1].as_str().map(str::trim_end);
        assert_eq!(result.rows.len(), 3);
        assert_eq!([text(0), text(1)], [None, Some("<a n=\"1\"/>")]);

        let none = format!("SELECT x FROM {name} WHERE id = 9");
        let response = run(&conn, &[&none], RunOptions::default()).await;
        assert!(response.errors.is_empty(), "{:?}", response.errors);
        assert_eq!(response.results[0].column_types, ["XMLTYPE"]);

        let locked = format!("SELECT x FROM {name} WHERE id = 2 FOR UPDATE");
        let response = run(&conn, &[&locked], RunOptions::default()).await;
        assert!(response.errors[0].message.contains("XMLSERIALIZE"));
        rows(&conn, &format!("DROP TABLE {name} PURGE")).await;
    }

    #[tokio::test]
    async fn values_arrive_as_the_database_has_them() {
        let Some(conn) = open().await else { return };
        let sql = "SELECT 42 a, 9007199254740993 b, 12.50 c, -0.5 d, CAST(0.1 AS BINARY_FLOAT) e, \
             CAST(0.1 AS BINARY_DOUBLE) f, TRUE g, DATE '2026-02-03' h, \
             TIMESTAMP '2026-02-03 04:05:06.123' i, TIMESTAMP '2026-02-03 23:30:00 -02:00' j, \
             INTERVAL '-1 02:03:04.5' DAY TO SECOND k, INTERVAL '1-6' YEAR TO MONTH l, \
             HEXTORAW('6869') m, TO_BLOB(HEXTORAW('6869')) n, TO_CLOB('long') o, \
             '\u{e9}\u{1f600}' p, CAST('x' AS CHAR(3)) q, NULL r, \
             JSON('{\"b\":1.5,\"a\":[true,null]}') s, TO_VECTOR('[1,2.5]') t FROM dual";
        let response = run(&conn, &[sql], RunOptions::default()).await;
        assert!(response.errors.is_empty(), "{:?}", response.errors);
        let result = &response.results[0];
        assert!(result.returns_rows && result.rows_affected == 0);
        let blob = json!({ "$blob": "aGk=", "size": 2 });
        assert_eq!(
            result.rows[0],
            vec![
                json!(42),
                json!("9007199254740993"),
                json!("12.5"),
                json!("-0.5"),
                json!(0.1),
                json!(0.1),
                json!(true),
                json!("2026-02-03 00:00:00"),
                json!("2026-02-03 04:05:06.123"),
                json!("2026-02-03 23:30:00 -02:00"),
                json!("-01 02:03:04.5"),
                json!("+01-06"),
                blob.clone(),
                blob,
                json!("long"),
                json!("\u{e9}\u{1f600}"),
                json!("x  "),
                Value::Null,
                json!("{\"a\":[true,null],\"b\":1.5}"),
                json!("[1,2.5]"),
            ]
        );
        assert_eq!(result.columns[..2], ["A", "B"]);
        let types: Vec<&str> = result.column_types.iter().map(String::as_str).collect();
        assert_eq!(
            types[6..11],
            [
                "BOOLEAN",
                "DATE",
                "TIMESTAMP",
                "TIMESTAMP WITH TIME ZONE",
                "INTERVAL DAY TO SECOND"
            ]
        );
    }

    #[tokio::test]
    async fn a_script_is_saved_whole_or_not_at_all() {
        let Some(conn) = open().await else { return };
        let t = table(&conn, "script").await;
        let all = |max_changes| RunOptions {
            transaction: true,
            max_changes,
            ..Default::default()
        };
        let insert = format!("INSERT INTO {t} VALUES (4)");
        let again = format!("INSERT INTO {t} VALUES (1)");
        let failed = run(&conn, &[&insert, &again], all(None)).await;
        assert!(failed.rolled_back);
        assert_eq!(failed.errors[0].statement, 1);
        assert_eq!(failed.errors[0].code.as_deref(), Some("ORA-00001"));
        assert_eq!(count(&conn, &t).await, json!(3));

        let ddl = format!("TRUNCATE TABLE {t}");
        let refused = run(&conn, &[&insert, &ddl], all(None)).await;
        assert_eq!(refused.errors[0].code.as_deref(), Some("ImplicitCommit"));
        assert_eq!(count(&conn, &t).await, json!(3));

        let delete = format!("DELETE FROM {t}");
        let many = run(&conn, &[&delete], all(Some(2))).await;
        assert!(many.rolled_back);
        assert_eq!(many.errors[0].code.as_deref(), Some("TooManyChanges"));
        assert_eq!(count(&conn, &t).await, json!(3));

        let saved = run(&conn, &[&insert], all(Some(1))).await;
        assert!(saved.errors.is_empty() && !saved.rolled_back);
        assert_eq!(saved.results[0].rows_affected, 1);
        assert_eq!(count(&conn, &t).await, json!(4));
        // DDL on its own is all or nothing already.
        let alone = run(&conn, &[&ddl], all(None)).await;
        assert!(alone.errors.is_empty(), "{:?}", alone.errors);
        assert_eq!(count(&conn, &t).await, json!(0));
    }

    #[tokio::test]
    async fn a_long_result_is_cut() {
        let Some(conn) = open().await else { return };
        let long = "SELECT a.object_id FROM all_objects a CROSS JOIN all_objects b";
        let opts = RunOptions {
            max_rows: Some(10),
            stop_at_limit: true,
            ..Default::default()
        };
        let cut = run(&conn, &[long], opts).await;
        assert!(cut.errors.is_empty(), "{:?}", cut.errors);
        assert_eq!(cut.results[0].rows.len(), 10);
        assert!(cut.results[0].truncated);
        let exact = RunOptions {
            max_rows: Some(3),
            ..Default::default()
        };
        let three = "SELECT level FROM dual CONNECT BY level <= 3";
        let whole = run(&conn, &[three], exact).await;
        assert_eq!(whole.results[0].rows.len(), 3);
        assert!(!whole.results[0].truncated);
    }

    #[tokio::test]
    async fn cancel_stops_the_statement_and_keeps_the_session() {
        let Some(conn) = open().await else { return };
        let mark = "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY'";
        run(&conn, &[mark], session()).await;
        let state = DbState::default();
        for sql in [
            "DECLARE n NUMBER := 0; BEGIN LOOP n := n + 1; END LOOP; END;",
            "SELECT COUNT(*) FROM all_objects a CROSS JOIN all_objects b CROSS JOIN all_objects c",
        ] {
            let opts = RunOptions {
                query_id: Some("long".into()),
                ..session()
            };
            let statements = [sql.to_string()];
            let started = Instant::now();
            let (response, stopped) = tokio::join!(
                conn.run(&state, &statements, &opts, Arc::default()),
                async {
                    while !state.is_running("long") {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    state.cancel("long").await
                }
            );
            assert_eq!(stopped, Ok(true));
            let response = response.expect("a connection");
            assert!(response.errors[0].cancelled, "{:?}", response.errors);
            assert!(started.elapsed() < Duration::from_secs(20));
        }
        // The same session as before: its setting is still there.
        let year = "SELECT TO_CHAR(DATE '2026-02-03') FROM dual";
        let kept = run(&conn, &[year], session()).await;
        assert!(kept.errors.is_empty(), "{:?}", kept.errors);
        assert_eq!(kept.results[0].rows, [[json!("2026")]]);
    }

    #[tokio::test]
    async fn the_session_saves_at_once_unless_a_transaction_was_opened() {
        let Some(conn) = open().await else { return };
        let t = table(&conn, "session").await;
        let insert = format!("INSERT INTO {t} VALUES (4)");
        let saved = run(&conn, &[&insert], session()).await;
        assert!(saved.errors.is_empty() && !saved.in_transaction);
        assert_eq!(count(&conn, &t).await, json!(4));

        let began = run(&conn, &["SET TRANSACTION READ WRITE"], session()).await;
        assert!(began.in_transaction, "{:?}", began.errors);
        let delete = format!("DELETE FROM {t}");
        assert!(run(&conn, &[&delete], session()).await.in_transaction);
        // A mistake undoes itself, and not the transaction.
        let wrong = run(&conn, &["SELECT nope FROM dual"], session()).await;
        assert!(wrong.errors.len() == 1 && wrong.in_transaction);
        assert_eq!(count(&conn, &t).await, json!(4));

        let script = RunOptions {
            transaction: true,
            ..session()
        };
        let refused = run(&conn, &[&insert], script).await;
        assert_eq!(refused.errors[0].code.as_deref(), Some("TransactionOpen"));

        let undone = run(&conn, &["ROLLBACK"], session()).await;
        assert!(undone.errors.is_empty() && !undone.in_transaction);
        assert_eq!(count(&conn, &t).await, json!(4));
    }

    #[tokio::test]
    async fn a_pooled_connection_forgets_what_ran_on_it() {
        let Some(conn) = open().await else { return };
        rows(&conn, "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY'").await;
        for _ in 0..POOL_SIZE {
            let date = rows(&conn, "SELECT TO_CHAR(DATE '2026-02-03') FROM dual").await;
            assert_eq!(date, [[json!("2026-02-03 00:00:00")]]);
        }
    }

    #[tokio::test]
    async fn a_read_only_run_changes_nothing() {
        let Some(conn) = open().await else { return };
        let t = table(&conn, "read").await;
        let read_only = || RunOptions {
            read_only: true,
            ..Default::default()
        };
        for sql in [
            format!("DELETE FROM {t}"),
            format!("BEGIN DELETE FROM {t}; END;"),
            format!("SELECT * FROM {t} FOR UPDATE"),
        ] {
            let refused = run(&conn, &[&sql], read_only()).await;
            assert_eq!(refused.errors[0].code.as_deref(), Some("ReadOnly"), "{sql}");
        }
        // A table changed just now can be read at once.
        let read = format!("SELECT COUNT(*) FROM {t}");
        for i in 0..8 {
            rows(&conn, &format!("ALTER TABLE {t} ADD c{i} INT")).await;
            let response = run(&conn, &[&read, &read], read_only()).await;
            assert!(response.errors.is_empty(), "{:?}", response.errors);
            assert_eq!(response.results[1].rows, [[json!(3)]]);
        }
        // The connection writes again afterwards.
        rows(&conn, &format!("DELETE FROM {t}")).await;
        assert_eq!(count(&conn, &t).await, json!(0));
    }

    #[tokio::test]
    async fn explain_shows_the_plan_and_runs_nothing() {
        let Some(conn) = open().await else { return };
        let t = table(&conn, "plan").await;
        let read_only = RunOptions {
            read_only: true,
            ..Default::default()
        };
        for opts in [RunOptions::default(), session(), read_only] {
            for sql in [
                format!("EXPLAIN DELETE FROM {t}"),
                format!("/* x */ explain/**/DELETE FROM {t};"),
            ] {
                let plan = run(&conn, &[&sql], opts.clone()).await;
                assert!(plan.errors.is_empty(), "{sql}: {:?}", plan.errors);
                assert_eq!(plan.results[0].columns, ["plan"]);
                let lines = &plan.results[0].rows;
                let shown = lines
                    .iter()
                    .any(|line| line[0].as_str().is_some_and(|l| l.contains("DELETE")));
                assert!(shown, "{lines:?}");
                assert_eq!(count(&conn, &t).await, json!(3), "{sql}");
            }
            let unknown = format!("EXPLAIN SELECT nope FROM {t}");
            let failed = run(&conn, &[&unknown], opts).await;
            assert_eq!(failed.errors[0].code.as_deref(), Some("ORA-00904"));
            let nope = unknown.find("nope").map(|at| at + 1);
            assert_eq!(failed.errors[0].position, nope);
        }

        // What the user has not saved yet is still there, and still not saved.
        run(&conn, &["SET TRANSACTION READ WRITE"], session()).await;
        run(
            &conn,
            &[&format!("DELETE FROM {t} WHERE id = 1")],
            session(),
        )
        .await;
        let plan = run(&conn, &[&format!("EXPLAIN SELECT * FROM {t}")], session()).await;
        assert!(plan.errors.is_empty() && plan.in_transaction);
        let left = run(&conn, &[&format!("SELECT COUNT(*) FROM {t}")], session()).await;
        assert_eq!(left.results[0].rows, [[json!(2)]]);
        run(&conn, &["ROLLBACK"], session()).await;
        assert_eq!(count(&conn, &t).await, json!(3));
    }

    #[tokio::test]
    async fn a_unit_with_a_mistake_says_where_it_is() {
        let Some(conn) = open().await else { return };
        let bad = "CREATE OR REPLACE PROCEDURE litedb_bad AS\nBEGIN\n  nope;\nEND";
        let response = run(&conn, &[bad], RunOptions::default()).await;
        let error = &response.errors[0];
        assert_eq!(error.code.as_deref(), Some("ORA-24344"));
        assert!(
            error.message.contains("Line 3") && error.message.contains("PLS-00201"),
            "{}",
            error.message
        );
        assert_eq!(error.position, bad.find("nope").map(|at| at + 1));
        let good = "CREATE OR REPLACE PROCEDURE litedb_bad AS\nBEGIN\n  NULL;\nEND";
        rows(&conn, good).await;
        rows(&conn, "BEGIN litedb_bad; END").await;
        rows(&conn, "DROP PROCEDURE litedb_bad").await;
    }
}
