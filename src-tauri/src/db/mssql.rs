//! SQL Server and Azure SQL: a small pool for the app, a session for the editor,
//! an optional tunnel. The same shape as mysql.rs, with SQL Server's differences:
//!
//! - Statements go as plain batches, not through sp_executesql, so a temp table or
//!   a SET lasts in the editor's session. On the pool, a connection that ran
//!   anything able to leave such a thing behind is closed and not used again.
//! - There is no read-only transaction. An agent's read has to pass a scanner that
//!   knows only SELECT, and runs in a transaction that is always rolled back.
//! - Cancel sends the server an attention on the connection that is running, so
//!   the query stops and the connection lives on (see `run_batch`).
//! - XACT_ABORT is on: an error, or a cancel, rolls the open transaction back.
//! - T-SQL has no EXPLAIN. One at the start of a statement means the plan of the
//!   rest, which the server compiles and does not run (see `explain`).

use super::scan::{Dialect, Kind, Scan, Token};
use super::{
    ssh, too_many_changes, value, Canceller, DbState, OpenInfo, RunError, RunOptions, RunResponse,
    StatementResult,
};
use futures_util::future::BoxFuture;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tiberius::{
    AuthMethod, Client, ColumnData, Config, EncryptionLevel, QueryItem, Row, SqlBrowser,
    StatementScope,
};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, Notify, Semaphore, SemaphorePermit};
use tokio::time::Instant;
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

const POOL_SIZE: usize = 4;
const ACQUIRE_LIMIT: Duration = Duration::from_secs(30);
/// From the first packet to a session that is ready.
const CONNECT_LIMIT: Duration = Duration::from_secs(30);
/// A pooled connection unused for longer than this is closed.
const IDLE_LIMIT: Duration = Duration::from_secs(300);
/// One unused for longer than this is tried out before it gets a statement.
const PING_AFTER: Duration = Duration::from_secs(15);
/// How long the server has to confirm that it stopped a batch.
const STOP_LIMIT: Duration = Duration::from_secs(10);

/// What the app's own SQL is written for, whatever the server's defaults are.
/// ANSI_NULL_DFLT_ON makes a column that says nothing nullable, as every other
/// client does. TEXTSIZE lifts a limit on long text some servers set.
const SESSION_START: &str = "\
SET QUOTED_IDENTIFIER ON; SET ANSI_NULLS ON; SET ANSI_PADDING ON; SET ANSI_WARNINGS ON; \
SET ANSI_NULL_DFLT_ON ON; SET ARITHABORT ON; SET CONCAT_NULL_YIELDS_NULL ON; \
SET NUMERIC_ROUNDABORT OFF; SET IMPLICIT_TRANSACTIONS OFF; SET XACT_ABORT ON; SET NOCOUNT OFF; \
SET TEXTSIZE 2147483647;";

/// Only on the pool: a login's language decides whether '2026-02-03' is read as
/// 3 February or 2 March in a datetime column. The editor keeps the login's.
const POOL_START: &str = " SET DATEFORMAT mdy;";

const ROLLBACK: &str = "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;";

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MsSqlConnectConfig {
    pub host: String,
    pub port: u16,
    /// A named instance. The server's SQL Browser says which port it is on, and
    /// `port` is not used.
    #[serde(default)]
    pub instance: Option<String>,
    #[serde(default)]
    pub database: String,
    /// Empty to sign in as the Windows account LiteDB runs under.
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    /// disable | prefer | require | verify-ca | verify-full, as for Postgres.
    pub ssl_mode: Option<String>,
    /// CA certificate (PEM file) to verify the server against.
    pub ssl_root_cert: Option<String>,
    pub ssh: Option<ssh::SshConfig>,
}

/// How much of the connection is encrypted, and whether the certificate counts.
#[derive(Debug, PartialEq)]
struct Tls {
    level: EncryptionLevel,
    verify: bool,
}

/// SQL Server encrypts the login even with `disable`. The driver checks the host
/// name along with the certificate, so `verify-ca` is as strict as `verify-full`.
fn tls(ssl_mode: Option<&str>) -> Result<Tls, String> {
    let (level, verify) = match ssl_mode.map(str::trim).filter(|m| !m.is_empty()) {
        Some("disable") => (EncryptionLevel::Off, false),
        None | Some("prefer") | Some("allow") => (EncryptionLevel::On, false),
        Some("require") => (EncryptionLevel::Required, false),
        Some("verify-ca") | Some("verify-full") => (EncryptionLevel::Required, true),
        Some(other) => return Err(format!("Unknown SSL mode \"{other}\".")),
    };
    Ok(Tls { level, verify })
}

type SqlClient = Client<Compat<TcpStream>>;

/// With one of SQL Server's own accounts or, without a username, with the Windows
/// account LiteDB runs under.
fn sign_in(username: &str, password: &str) -> Result<AuthMethod, String> {
    if username.trim().is_empty() {
        windows_account()
    } else {
        Ok(AuthMethod::sql_server(username, password))
    }
}

#[cfg(windows)]
fn windows_account() -> Result<AuthMethod, String> {
    Ok(AuthMethod::Integrated)
}

#[cfg(not(windows))]
fn windows_account() -> Result<AuthMethod, String> {
    Err(
        "Signing in with a Windows account works on Windows only. Enter a SQL Server username \
         and password."
            .into(),
    )
}

/// Where to connect and as whom. Built into a driver config for each connection,
/// because Azure answers some logins with another address to go to.
struct Login {
    host: String,
    port: u16,
    instance: Option<String>,
    database: String,
    auth: AuthMethod,
    tls: Tls,
    ca: Option<Vec<u8>>,
    /// Through a tunnel: the name the certificate is for.
    real_host: Option<String>,
}

impl Login {
    fn config(&self, routed: Option<&(String, u16)>) -> Config {
        let mut config = Config::new();
        match (routed, &self.instance) {
            (Some((host, port)), _) => {
                config.host(host);
                config.port(*port);
            }
            (None, Some(instance)) => {
                config.host(&self.host);
                config.instance_name(instance);
            }
            (None, None) => {
                config.host(&self.host);
                config.port(self.port);
            }
        }
        if !self.database.is_empty() {
            config.database(&self.database);
        }
        config.authentication(self.auth.clone());
        config.application_name("LiteDB");
        config.encryption(self.tls.level);
        if !self.tls.verify {
            config.trust_cert();
        } else if let Some(ca) = &self.ca {
            config.trust_cert_ca_bundle(ca.clone());
        }
        if let Some(name) = &self.real_host {
            config.hostname_in_certificate(name);
        }
        // A long query is not an error. Cancel ends it.
        config.command_timeout(None);
        config
    }

    /// The connection, and the port it was made to: only SQL Browser knows where a
    /// named instance is.
    async fn connect(&self) -> Result<(SqlClient, u16), String> {
        let mut routed: Option<(String, u16)> = None;
        for _ in 0..3 {
            let config = self.config(routed.as_ref());
            let tcp = TcpStream::connect_named(&config).await.map_err(|e| {
                match self.instance.as_ref().filter(|_| routed.is_none()) {
                    Some(instance) => no_instance(instance, &self.host, &message(&e)),
                    None => message(&e),
                }
            })?;
            let _ = tcp.set_nodelay(true);
            let port = tcp.peer_addr().map_or(self.port, |addr| addr.port());
            match Client::connect(config, tcp.compat_write()).await {
                Ok(client) => return Ok((client, port)),
                Err(tiberius::error::Error::Routing { host, port }) if self.real_host.is_some() => {
                    return Err(format!(
                        "The server sends connections on to {host}:{port}, which the SSH tunnel \
                         does not lead to. Use that host in the connection."
                    ));
                }
                Err(tiberius::error::Error::Routing { host, port }) => routed = Some((host, port)),
                Err(e) => return Err(message(&e)),
            }
        }
        Err("The server keeps sending the connection on to another address.".into())
    }
}

/// SQL Browser is a service of its own, off by default on many servers, and it is
/// asked over UDP, which firewalls tend to drop without a word.
fn no_instance(instance: &str, host: &str, detail: &str) -> String {
    format!(
        "Could not reach the instance \"{instance}\" on {host}. The SQL Server Browser service, \
         which says what port an instance is on, may be off, or a firewall may block UDP port \
         1434. You can leave the instance empty and enter its port instead. ({detail})"
    )
}

/// The text of an error, without the driver's label in front of it.
fn message(e: &tiberius::error::Error) -> String {
    match e {
        tiberius::error::Error::Server(token) => token.message().to_string(),
        tiberius::error::Error::Io { message, .. } => message.clone(),
        tiberius::error::Error::Protocol(text) | tiberius::error::Error::Conversion(text) => {
            text.to_string()
        }
        other => other.to_string(),
    }
}

struct Idle {
    client: SqlClient,
    since: Instant,
}

pub struct MsConn {
    login: Login,
    permits: Semaphore,
    idle: std::sync::Mutex<Vec<Idle>>,
    session: Mutex<Option<SqlClient>>,
    tunnel: Option<ssh::SshTunnel>,
}

impl MsConn {
    pub async fn open(
        config: MsSqlConnectConfig,
        known_hosts: PathBuf,
    ) -> Result<(Self, OpenInfo), String> {
        let mut notices = Vec::new();
        let tls = tls(config.ssl_mode.as_deref())?;
        let auth = sign_in(&config.username, &config.password)?;
        let ca = match config.ssl_root_cert.as_deref().map(str::trim) {
            Some(path) if tls.verify && !path.is_empty() => Some(
                std::fs::read(path)
                    .map_err(|e| format!("Could not read the CA certificate {path}: {e}"))?,
            ),
            _ => None,
        };

        // SERVER\INSTANCE in the host field is how SQL Server's own tools write it.
        let (real_host, typed_instance) = match config.host.trim().split_once('\\') {
            Some((host, instance)) => (host.trim().to_string(), Some(instance.to_string())),
            None => (config.host.trim().to_string(), None),
        };
        let instance = config
            .instance
            .clone()
            .or(typed_instance)
            .map(|i| i.trim().to_string())
            .filter(|i| !i.is_empty());

        let tunnel = match &config.ssh {
            Some(ssh_config) if !ssh_config.host.trim().is_empty() => {
                if let Some(instance) = &instance {
                    return Err(format!(
                        "SQL Server Browser cannot be asked where \"{instance}\" is through an SSH \
                         tunnel, because it answers over UDP. Leave the instance empty and enter \
                         its port instead."
                    ));
                }
                let tunnel =
                    ssh::SshTunnel::open(ssh_config, &real_host, config.port, known_hosts).await?;
                notices.extend(tunnel.notices.iter().cloned());
                Some(tunnel)
            }
            _ => None,
        };
        let (host, port) = match &tunnel {
            Some(t) => ("127.0.0.1".to_string(), t.local_port),
            None => (real_host.clone(), config.port),
        };

        let conn = Self {
            login: Login {
                host: host.clone(),
                port,
                instance,
                database: config.database.trim().to_string(),
                auth,
                tls,
                ca,
                real_host: tunnel.as_ref().map(|_| real_host),
            },
            permits: Semaphore::new(POOL_SIZE),
            idle: std::sync::Mutex::new(Vec::new()),
            session: Mutex::new(None),
            tunnel,
        };

        let (mut client, port) = conn.connect(true).await?;
        let about = first_row(
            &mut client,
            "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)), \
             CAST(SERVERPROPERTY('EngineEdition') AS int), \
             CAST(DATABASEPROPERTYEX(DB_NAME(), 'Updateability') AS nvarchar(60))",
        )
        .await
        .unwrap_or_default();
        let product = about.first().and_then(Value::as_str).unwrap_or_default();
        let edition = about.get(1).and_then(Value::as_i64).unwrap_or_default();
        let read_only = about.get(2).and_then(Value::as_str) == Some("READ_ONLY");
        if read_only {
            notices
                .push("The database only accepts reads (a replica, or set to READ_ONLY).".into());
        }

        let info = OpenInfo {
            engine: "mssql".into(),
            server_version: server_version(product, edition),
            read_only,
            agent_host: Some(host),
            agent_port: Some(port),
            notices,
            ..Default::default()
        };
        conn.release(client);
        Ok((conn, info))
    }

    pub async fn close(&self) {
        if let Some(client) = self.session.lock().await.take() {
            let _ = client.close().await;
        }
        self.permits.close();
        if let Ok(mut idle) = self.idle.lock() {
            idle.clear();
        }
        if let Some(tunnel) = &self.tunnel {
            tunnel.shutdown();
        }
    }

    async fn connect(&self, pooled: bool) -> Result<(SqlClient, u16), String> {
        let start = if pooled {
            format!("{SESSION_START}{POOL_START}")
        } else {
            SESSION_START.to_string()
        };
        let ready = async {
            let (mut client, port) = self.login.connect().await?;
            quiet(&mut client, &start).await.map_err(|e| message(&e))?;
            Ok::<_, String>((client, port))
        };
        tokio::time::timeout(CONNECT_LIMIT, ready)
            .await
            .map_err(|_| "The server did not answer in time.".to_string())?
    }

    /// A connection from the pool, or a new one. It goes back with `release`, or is
    /// closed by dropping it, before the permit is given up.
    async fn acquire(&self) -> Result<(SemaphorePermit<'_>, SqlClient), String> {
        let permit = tokio::time::timeout(ACQUIRE_LIMIT, self.permits.acquire())
            .await
            .map_err(|_| "Every connection is busy. Cancel a query or try again.".to_string())?
            .map_err(|_| "That connection is closed. Open it again.".to_string())?;
        while let Some(idle) = self.take_idle() {
            let mut client = idle.client;
            if idle.since.elapsed() < PING_AFTER || ping(&mut client).await {
                return Ok((permit, client));
            }
        }
        let (client, _) = self.connect(true).await?;
        Ok((permit, client))
    }

    fn take_idle(&self) -> Option<Idle> {
        let mut idle = self.idle.lock().ok()?;
        idle.retain(|i| i.since.elapsed() < IDLE_LIMIT);
        idle.pop()
    }

    fn release(&self, client: SqlClient) {
        if self.permits.is_closed() {
            return;
        }
        if let Ok(mut idle) = self.idle.lock() {
            idle.push(Idle {
                client,
                since: Instant::now(),
            });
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
            let notify = Arc::new(Notify::new());
            state.register(
                &opts.query_id,
                Canceller::MsSql {
                    notify: Arc::clone(&notify),
                    cancelled: Arc::clone(&cancelled),
                },
            );
            let ctx = RunCtx {
                notify: &notify,
                cancelled: &cancelled,
            };
            if opts.session && !opts.read_only {
                self.run_in_session(statements, opts, &ctx).await
            } else {
                self.run_in_pool(statements, opts, &ctx).await
            }
        })
    }

    async fn run_in_session(
        &self,
        statements: &[String],
        opts: &RunOptions,
        ctx: &RunCtx<'_>,
    ) -> Result<RunResponse, String> {
        let mut guard = self.session.lock().await;
        let mut client = match guard.take() {
            Some(client) => client,
            None => match ctx.unless_cancelled(self.connect(false)).await {
                Some(connected) => connected?.0,
                None => return Ok(cancelled_response()),
            },
        };
        let was_open = client.in_transaction();
        let ran = run_statements(&mut client, statements, opts, ctx).await;
        let mut response = ran.response;
        // What the server said when the last batch ended. Asking it again would
        // reset @@ROWCOUNT, which the next statement may want to read.
        let is_open = !ran.broken && client.in_transaction();
        response.in_transaction = is_open;
        if was_open && !is_open && !response.errors.is_empty() {
            response.rolled_back = true;
        }
        // A connection that broke is dropped here, and the next run gets a new one.
        if !ran.broken {
            *guard = Some(client);
        }
        Ok(response)
    }

    async fn run_in_pool(
        &self,
        statements: &[String],
        opts: &RunOptions,
        ctx: &RunCtx<'_>,
    ) -> Result<RunResponse, String> {
        let Some(acquired) = ctx.unless_cancelled(self.acquire()).await else {
            return Ok(cancelled_response());
        };
        let (permit, mut client) = acquired?;
        let ran = if opts.read_only {
            run_read_only(&mut client, statements, opts, ctx).await
        } else {
            run_statements(&mut client, statements, opts, ctx).await
        };
        let mut response = ran.response;
        // After an error, or a cancel, what the connection was left with is not known.
        let mut reusable = !ran.broken
            && response.errors.is_empty()
            && statements
                .iter()
                .all(|sql| explained(sql).is_some() || leaves_nothing_behind(sql));
        if !ran.broken && client.in_transaction() {
            // Nobody else can see this connection to end what it began.
            let _ = quiet(&mut client, ROLLBACK).await;
            response.rolled_back = true;
            reusable = false;
        }
        if reusable {
            self.release(client);
        } else {
            drop(client);
        }
        drop(permit);
        Ok(response)
    }
}

/// "16.0.4335.5", with " Azure" after it for Azure SQL, whose own number says
/// nothing: it stays at 12 whatever the features are.
fn server_version(product: &str, engine_edition: i64) -> String {
    match engine_edition {
        5 | 8 => format!("{product} Azure"),
        _ => product.to_string(),
    }
}

struct RunCtx<'a> {
    notify: &'a Notify,
    cancelled: &'a AtomicBool,
}

impl RunCtx<'_> {
    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    /// Waits for a connection, unless the run is cancelled first.
    async fn unless_cancelled<T>(&self, wait: impl std::future::Future<Output = T>) -> Option<T> {
        tokio::select! {
            biased;
            _ = self.notify.notified() => None,
            done = wait => Some(done),
        }
    }
}

/// What came of a run, and whether the connection can still be used.
#[derive(Default)]
struct Ran {
    response: RunResponse,
    broken: bool,
}

/// What came of one string of SQL.
#[derive(Default)]
struct Outcome {
    results: Vec<StatementResult>,
    failure: Option<RunError>,
    /// Rows changed by the batch's own statements, OUTPUT or not.
    changed: u64,
    broken: bool,
}

async fn quiet(client: &mut SqlClient, sql: &str) -> Result<(), tiberius::error::Error> {
    client
        .batch(sql.to_string())
        .await?
        .into_results()
        .await
        .map(|_| ())
}

async fn ping(client: &mut SqlClient) -> bool {
    matches!(
        tokio::time::timeout(Duration::from_secs(5), quiet(client, "SELECT 1")).await,
        Ok(Ok(()))
    )
}

async fn first_row(
    client: &mut SqlClient,
    sql: &str,
) -> Result<Vec<Value>, tiberius::error::Error> {
    let rows = client
        .batch(sql.to_string())
        .await?
        .into_first_result()
        .await?;
    Ok(rows
        .first()
        .map(|row| row_values(row, false))
        .unwrap_or_default())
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

/// `sql` is the text the line number in the error counts in, empty for the app's own.
fn run_error(statement: usize, sql: &str, e: &tiberius::error::Error) -> RunError {
    let (code, position) = match e {
        tiberius::error::Error::Server(token) => {
            // Inside a procedure the line is the procedure's, not this text's,
            // unless this text is what defines it.
            let ours = !sql.is_empty() && (token.procedure().is_empty() || defines_module(sql));
            let position = ours.then(|| line_start(sql, token.line())).flatten();
            (Some(token.code().to_string()), position)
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

/// The 1-based character offset at which a 1-based line starts.
fn line_start(sql: &str, line: u32) -> Option<usize> {
    let before = usize::try_from(line).ok()?.checked_sub(1)?;
    if before == 0 {
        return Some(1);
    }
    let (at, _) = sql.match_indices('\n').nth(before - 1)?;
    Some(sql[..=at].chars().count() + 1)
}

/// Runs one string of SQL, which may hold several statements, and collects what
/// each of them gives.
///
/// The server says how a statement ended with a token after it: how many rows, and
/// whether it ran in the batch itself or in a procedure or trigger. That token is
/// where a result is closed, so a statement without rows is told from an empty
/// result, and a trigger's own changes are not taken for the statement's.
///
/// Stopping is an attention: the driver sends it on the connection that is running,
/// the server ends the batch and confirms it, and the connection can be used again.
/// Only if no confirmation comes is the connection given up.
async fn run_batch(
    client: &mut SqlClient,
    index: usize,
    sql: &str,
    max: usize,
    stop_at_limit: bool,
    full_blobs: bool,
    ctx: &RunCtx<'_>,
) -> Outcome {
    let started = Instant::now();
    let elapsed = || started.elapsed().as_millis() as u64;
    let mut out = Outcome::default();
    let mut current: Option<StatementResult> = None;
    // Counts from inside a procedure, until it is known whether it was one.
    let mut inner: Vec<StatementResult> = Vec::new();
    let counted = |rows: u64| StatementResult {
        rows_affected: rows,
        elapsed_ms: elapsed(),
        ..StatementResult::new(index)
    };

    let attention = client.attention();
    let mut error: Option<tiberius::error::Error> = None;
    let mut cancelling = false;
    let mut stopping = false;
    let mut finished = false;

    let stream = client.batch(sql.to_string()).await;
    match stream {
        Err(e) => error = Some(e),
        Ok(mut stream) => {
            let cancel = ctx.notify.notified();
            tokio::pin!(cancel);
            let give_up = tokio::time::sleep(STOP_LIMIT);
            tokio::pin!(give_up);
            loop {
                let item = tokio::select! {
                    biased;
                    _ = &mut cancel, if !cancelling => {
                        cancelling = true;
                        attention.request();
                        give_up.as_mut().reset(Instant::now() + STOP_LIMIT);
                        continue;
                    }
                    _ = &mut give_up, if cancelling || stopping => {
                        out.broken = true;
                        break;
                    }
                    item = stream.next() => item,
                };
                match item {
                    None => break,
                    Some(Err(e)) => {
                        error = Some(e);
                        break;
                    }
                    Some(Ok(QueryItem::Metadata(meta))) => {
                        out.results.extend(current.take());
                        current = Some(StatementResult {
                            returns_rows: true,
                            columns: meta.columns().iter().map(|c| c.name().into()).collect(),
                            column_types: meta
                                .columns()
                                .iter()
                                .map(|c| c.type_name().into())
                                .collect(),
                            ..StatementResult::new(index)
                        });
                    }
                    Some(Ok(QueryItem::Row(row))) => {
                        let Some(open) = current.as_mut() else {
                            continue;
                        };
                        if cancelling {
                            continue;
                        }
                        if open.rows.len() >= max {
                            open.truncated = true;
                            if stop_at_limit && !stopping {
                                stopping = true;
                                attention.request();
                                give_up.as_mut().reset(Instant::now() + STOP_LIMIT);
                            }
                            continue;
                        }
                        open.rows.push(row_values(&row, full_blobs));
                    }
                    Some(Ok(QueryItem::Done(end))) => {
                        if end.is_attention() {
                            continue;
                        }
                        let rows = end.rows().filter(|_| !end.is_select());
                        match (end.scope(), current.take()) {
                            (scope, Some(mut result)) => {
                                // Rows and a count together: an OUTPUT clause.
                                result.rows_affected = rows.unwrap_or(0);
                                result.elapsed_ms = elapsed();
                                if scope == StatementScope::Batch {
                                    out.changed += result.rows_affected;
                                }
                                out.results.push(result);
                            }
                            (StatementScope::Procedure, None) => {
                                inner.extend(rows.map(counted));
                            }
                            (StatementScope::ProcedureEnd, None) => {
                                out.results.append(&mut inner);
                            }
                            (StatementScope::Batch, None) => {
                                if let Some(rows) = rows {
                                    out.changed += rows;
                                    out.results.push(counted(rows));
                                }
                            }
                        }
                        if end.scope() == StatementScope::Batch {
                            // What is still held back came from a trigger.
                            inner.clear();
                        }
                        // A statement that was stopped ends too, and says so.
                        finished = !end.has_more() && !end.is_error();
                    }
                }
            }
        }
    }

    if let Some(mut partial) = current.take() {
        partial.elapsed_ms = elapsed();
        out.results.push(partial);
    }
    if let Some(e) = &error {
        // After an error from the server the rest of the answer was read, unless it is
        // one that ends the connection. After any other, where the next answer would
        // start is not known.
        out.broken |= match e {
            tiberius::error::Error::Server(token) => token.class() >= 20,
            _ => true,
        };
    }
    out.failure = if cancelling && !(finished && error.is_none()) {
        Some(cancelled_error(index))
    } else if let Some(e) = &error {
        Some(run_error(index, sql, e))
    } else if out.broken {
        Some(refusal(
            index,
            "NoAnswer",
            "The server did not stop the query in time.",
        ))
    } else {
        None
    };
    // A statement that says nothing about itself, such as CREATE TABLE, still ran.
    if out.results.is_empty() && out.failure.is_none() {
        out.results.push(counted(0));
    }
    out
}

/// The plan of the text after EXPLAIN, as one row in a column named `plan`.
///
/// With SHOWPLAN_XML on, the server compiles what it gets and runs nothing. If it
/// cannot be turned on, the text is not sent: `EXPLAIN DELETE FROM t` is a call of a
/// procedure named EXPLAIN to the server, which fails, and then a DELETE, which runs.
/// If it cannot be turned off again the connection is given up, because every later
/// statement on it would silently do nothing.
///
/// It runs on the connection it was asked on, the editor's too, where the plan may
/// need the session's temp tables. An error in the text would roll an open
/// transaction back, so XACT_ABORT is off meanwhile.
async fn explain(client: &mut SqlClient, index: usize, sql: &str, ctx: &RunCtx<'_>) -> Outcome {
    let guarded = client.in_transaction() && aborts(client).await;
    let before = if guarded {
        quiet(client, "SET XACT_ABORT OFF").await
    } else {
        Ok(())
    };
    let on = match before {
        Ok(()) => quiet(client, "SET SHOWPLAN_XML ON").await,
        Err(e) => Err(e),
    };
    if let Err(e) = on {
        return Outcome {
            failure: Some(run_error(index, "", &e)),
            broken: true,
            ..Default::default()
        };
    }

    let mut out = run_batch(client, index, sql, usize::MAX, false, false, ctx).await;
    let mut after = vec!["SET SHOWPLAN_XML OFF"];
    if guarded {
        after.push("SET XACT_ABORT ON");
    }
    for sql in after {
        if out.broken {
            break;
        }
        if let Err(e) = quiet(client, sql).await {
            out.broken = true;
            out.failure.get_or_insert(run_error(index, "", &e));
        }
    }

    let elapsed_ms = out.results.last().map_or(0, |r| r.elapsed_ms);
    let rows: Vec<Vec<Value>> = out.results.drain(..).flat_map(|r| r.rows).collect();
    if out.failure.is_none() {
        out.results.push(StatementResult {
            columns: vec!["plan".into()],
            column_types: vec!["xml".into()],
            rows,
            returns_rows: true,
            elapsed_ms,
            ..StatementResult::new(index)
        });
    }
    out.changed = 0;
    out
}

/// Whether XACT_ABORT is on. If the server does not say, it is taken to be: turning
/// it on is what every session here starts with.
async fn aborts(client: &mut SqlClient) -> bool {
    first_row(client, "SELECT @@OPTIONS & 16384")
        .await
        .ok()
        .and_then(|row| row.first().and_then(Value::as_i64))
        != Some(0)
}

/// A run that changes nothing.
///
/// Every statement has to pass `read_only_problem` before any of them runs, and
/// each then runs in a transaction of its own that is rolled back.
async fn run_read_only(
    client: &mut SqlClient,
    statements: &[String],
    opts: &RunOptions,
    ctx: &RunCtx<'_>,
) -> Ran {
    let mut ran = Ran::default();
    let plans: Vec<Option<String>> = statements.iter().map(|sql| explained(sql)).collect();
    for (index, sql) in statements.iter().enumerate() {
        if plans[index].is_some() {
            continue;
        }
        if let Some(problem) = read_only_problem(sql) {
            ran.response
                .errors
                .push(refusal(index, "ReadOnly", &problem));
            return ran;
        }
    }
    let max = opts.max_rows.unwrap_or(usize::MAX);
    for (index, sql) in statements.iter().enumerate() {
        if ctx.is_cancelled() {
            ran.response.errors.push(cancelled_error(index));
            break;
        }
        let out = if let Some(text) = &plans[index] {
            explain(client, index, text, ctx).await
        } else {
            if let Err(e) = quiet(client, "BEGIN TRANSACTION").await {
                ran.broken = true;
                ran.response.errors.push(run_error(index, "", &e));
                break;
            }
            let stop = opts.stop_at_limit && statements.len() == 1;
            let sql = closed(sql);
            let mut out = run_batch(client, index, &sql, max, stop, opts.full_blobs, ctx).await;
            if !out.broken && quiet(client, ROLLBACK).await.is_err() {
                out.broken = true;
            }
            out
        };
        ran.response.results.extend(out.results);
        if out.broken {
            ran.broken = true;
        }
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

async fn run_statements(
    client: &mut SqlClient,
    statements: &[String],
    opts: &RunOptions,
    ctx: &RunCtx<'_>,
) -> Ran {
    let mut ran = Ran::default();
    let stop_on_error = opts.transaction || !opts.continue_on_error;
    let max = opts.max_rows.unwrap_or(usize::MAX);
    let single = statements.len() == 1;
    let last = statements.len().saturating_sub(1);
    let plans: Vec<Option<String>> = statements.iter().map(|sql| explained(sql)).collect();

    if opts.transaction {
        if let Some(error) = transaction_problem(client, statements, &plans, opts) {
            ran.response.errors.push(error);
            return ran;
        }
        if let Err(e) = quiet(client, "BEGIN TRANSACTION").await {
            ran.broken = !matches!(e, tiberius::error::Error::Server(_));
            ran.response.errors.push(run_error(0, "", &e));
            return ran;
        }
    }

    let mut changed = 0u64;
    for (index, sql) in statements.iter().enumerate() {
        if ctx.is_cancelled() {
            ran.response.errors.push(cancelled_error(index));
            break;
        }
        let mut out = match &plans[index] {
            Some(text) => explain(client, index, text, ctx).await,
            None => {
                let sql = closed(sql);
                let wants_stop = opts.stop_at_limit && single;
                if wants_stop && client.in_transaction() {
                    run_in_open_transaction(client, index, &sql, max, opts.full_blobs, ctx).await
                } else {
                    run_batch(client, index, &sql, max, wants_stop, opts.full_blobs, ctx).await
                }
            }
        };
        changed += out.changed;
        // A procedure can end the transaction from the inside. What follows would
        // then be saved statement by statement.
        if opts.transaction && !out.broken && out.failure.is_none() && !client.in_transaction() {
            out.failure = Some(refusal(
                index,
                "ImplicitCommit",
                "This statement ended the transaction the script ran in. What came before it may \
                 be saved, and what comes after it did not run.",
            ));
        }
        ran.response.results.append(&mut out.results);
        let failed = out.failure.is_some();
        ran.response.errors.extend(out.failure);
        if out.broken {
            ran.broken = true;
            break;
        }
        if failed && (stop_on_error || ctx.is_cancelled()) {
            break;
        }
    }

    if opts.transaction {
        if let (true, Some(limit)) = (ran.response.errors.is_empty(), opts.max_changes) {
            if changed > limit {
                ran.response
                    .errors
                    .push(too_many_changes(last, changed, limit));
            }
        }
        finish(client, &mut ran, last).await;
    }
    ran
}

/// Ends the run's own transaction: saved if nothing went wrong, otherwise undone.
async fn finish(client: &mut SqlClient, ran: &mut Ran, last: usize) {
    if ran.broken {
        // The server undoes it when the connection goes.
        ran.response.rolled_back = true;
        return;
    }
    if ran.response.errors.is_empty() {
        let open = first_row(client, "SELECT @@TRANCOUNT").await;
        let open = open
            .ok()
            .and_then(|row| row.first().and_then(Value::as_i64));
        if open == Some(1) {
            match quiet(client, "COMMIT TRANSACTION").await {
                Ok(()) => return,
                Err(e) if matches!(e, tiberius::error::Error::Server(_)) => {
                    ran.response.errors.push(run_error(last, "", &e));
                }
                Err(e) => {
                    let mut error = run_error(last, "", &e);
                    error.message = format!(
                        "The connection was lost while the changes were being saved, so they may \
                         or may not be. {}",
                        error.message
                    );
                    ran.response.errors.push(error);
                    ran.broken = true;
                    return;
                }
            }
        } else {
            ran.response.errors.push(refusal(
                last,
                "ImplicitCommit",
                "The script did not leave its transaction as it was given it, so nothing was \
                 saved.",
            ));
        }
    }
    ran.response.rolled_back = true;
    if quiet(client, ROLLBACK).await.is_err() {
        ran.broken = true;
    }
}

/// Stopping a query rolls the open transaction back while XACT_ABORT is on, and a
/// long result is no reason to lose the user's work. So a plain read has it off for
/// as long as it runs, and anything else runs to its end. So does a read of what the
/// last statement did, which asking about XACT_ABORT would reset.
async fn run_in_open_transaction(
    client: &mut SqlClient,
    index: usize,
    sql: &str,
    max: usize,
    full_blobs: bool,
    ctx: &RunCtx<'_>,
) -> Outcome {
    if read_only_problem(sql).is_some() || asks_about_the_last(sql) {
        return run_batch(client, index, sql, max, false, full_blobs, ctx).await;
    }
    if !aborts(client).await {
        return run_batch(client, index, sql, max, true, full_blobs, ctx).await;
    }
    if quiet(client, "SET XACT_ABORT OFF").await.is_err() {
        return run_batch(client, index, sql, max, false, full_blobs, ctx).await;
    }
    let mut out = run_batch(client, index, sql, max, true, full_blobs, ctx).await;
    if !out.broken && quiet(client, "SET XACT_ABORT ON").await.is_err() {
        out.broken = true;
    }
    out
}

/// Why a script cannot run as all or nothing, before any of it has.
fn transaction_problem(
    client: &SqlClient,
    statements: &[String],
    plans: &[Option<String>],
    opts: &RunOptions,
) -> Option<RunError> {
    if client.in_transaction() {
        return Some(refusal(
            0,
            "TransactionOpen",
            "A transaction is already open in this session, and undoing the script would undo it \
             too. Nothing ran. Commit it or roll it back first, or run with Transaction off.",
        ));
    }
    for (index, sql) in statements.iter().enumerate() {
        if plans[index].is_some() {
            continue;
        }
        if ends_transaction(sql) {
            return Some(refusal(
                index,
                "ImplicitCommit",
                "This statement begins or ends a transaction itself, so the script cannot run as \
                 all or nothing. Nothing ran. Take it out, or run with Transaction off.",
            ));
        }
        if opts.max_changes.is_some() && hides_changes(sql) {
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

// --- Reading T-SQL ----------------------------------------------------------

fn scan(sql: &str) -> Scan<'_> {
    Scan::new(Dialect::TSql, sql)
}

fn tokens(sql: &str) -> Vec<Token<'_>> {
    scan(sql).all_or_none()
}

fn first_token(sql: &str) -> Option<Token<'_>> {
    scan(sql).first()
}

/// The text with a semicolon at its end, which MERGE has to have and nothing minds.
/// On a line of its own, because the last line may end in a comment.
fn closed(sql: &str) -> String {
    match scan(sql).last() {
        Some(Ok(token)) if token.kind == Kind::Semicolon => sql.to_string(),
        Some(Err(_)) => sql.to_string(),
        _ => format!("{sql}\n;"),
    }
}

/// The text after a leading EXPLAIN. Blanks take the word's place, so that the lines
/// in the server's errors are the ones the user sees.
fn explained(sql: &str) -> Option<String> {
    let first = first_token(sql).filter(|t| t.kind == Kind::Word && t.is("EXPLAIN"))?;
    let end = first.end();
    let blanks = " ".repeat(first.text.len());
    Some(closed(&format!(
        "{}{blanks}{}",
        &sql[..first.start],
        &sql[end..]
    )))
}

/// Words that do something other than read, or could start a statement that does.
/// T-SQL needs nothing between two statements, so one anywhere in the text counts.
/// All of them are reserved: as a name they have to be in brackets.
const NOT_READING: &[&str] = &[
    "ADD",
    "ALTER",
    "BACKUP",
    "BEGIN",
    "BULK",
    "CHECKPOINT",
    "COMMIT",
    "CREATE",
    "DBCC",
    "DEALLOCATE",
    "DECLARE",
    "DELETE",
    "DENY",
    "DROP",
    "DUMP",
    "EXEC",
    "EXECUTE",
    "GOTO",
    "GRANT",
    "IF",
    "INSERT",
    "INTO",
    "KILL",
    "LOAD",
    "OPEN",
    "OPENDATASOURCE",
    "OPENQUERY",
    "OPENROWSET",
    "PRINT",
    "RAISERROR",
    "RECONFIGURE",
    "RESTORE",
    "RETURN",
    "REVERT",
    "REVOKE",
    "ROLLBACK",
    "SAVE",
    "SET",
    "SETUSER",
    "SHUTDOWN",
    "TRIGGER",
    "TRUNCATE",
    "UPDATE",
    "UPDATETEXT",
    "USE",
    "WAITFOR",
    "WHILE",
    "WRITETEXT",
];

/// Why a text cannot run for an agent that may only read, or `None` when it can.
fn read_only_problem(sql: &str) -> Option<String> {
    const ONE: &str = "This run is read-only and takes one statement at a time.";
    let all = match scan(sql).collect::<Result<Vec<_>, _>>() {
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
    if all.iter().any(|t| t.kind == Kind::Semicolon) {
        return Some(ONE.into());
    }
    let mut depth = 0i32;
    let mut selects = 0;
    for (at, token) in all.iter().enumerate() {
        match token.text {
            "(" => depth += 1,
            ")" => depth -= 1,
            _ => {}
        }
        let next = all.get(at + 1);
        let word = NOT_READING.iter().find(|word| token.is(word));
        if let Some(word) = word {
            return Some(format!("This run is read-only and cannot use {word}."));
        }
        // INNER MERGE JOIN and OPTION (MERGE UNION) are ways to read.
        if token.is("MERGE") && !next.is_some_and(|n| n.is_any(&["JOIN", "UNION"])) {
            return Some("This run is read-only and cannot use MERGE.".into());
        }
        // A sequence keeps the number it gave out, rolled back or not.
        if token.is("NEXT") && next.is_some_and(|n| n.is("VALUE")) {
            return Some("This run is read-only and cannot use NEXT VALUE FOR.".into());
        }
        if token.is("SELECT") && depth == 0 {
            let joined = at > 0 && all[at - 1].is_any(&["UNION", "ALL", "EXCEPT", "INTERSECT"]);
            if !joined {
                selects += 1;
            }
            if selects > 1 {
                return Some(ONE.into());
            }
        }
    }
    None
}

/// Whether the text reads what the statement before it left behind.
fn asks_about_the_last(sql: &str) -> bool {
    tokens(sql)
        .iter()
        .any(|t| t.is_any(&["@@ROWCOUNT", "@@ERROR", "ROWCOUNT_BIG"]))
}

/// Whether the text is one that makes a procedure, function or trigger, whose body
/// may say anything without doing it now.
fn defines_module(sql: &str) -> bool {
    let all = tokens(sql);
    let mut words = all.iter().skip_while(|t| t.kind == Kind::Semicolon);
    if !words.next().is_some_and(|t| t.is_any(&["CREATE", "ALTER"])) {
        return false;
    }
    let what = words.find(|t| !t.is_any(&["OR", "ALTER"]));
    what.is_some_and(|t| t.is_any(&["PROC", "PROCEDURE", "FUNCTION", "TRIGGER"]))
}

/// Whether the text ends or splits a transaction it did not open.
fn ends_transaction(sql: &str) -> bool {
    if defines_module(sql) {
        return false;
    }
    let all = tokens(sql);
    let tran = |t: Option<&Token>| t.is_some_and(|t| t.is_any(&["TRAN", "TRANSACTION"]));
    all.iter().enumerate().any(|(at, token)| {
        let next = all.get(at + 1);
        token.is_any(&["COMMIT", "ROLLBACK"])
            || (token.is("SAVE") && tran(next))
            || (token.is("BEGIN")
                && (tran(next)
                    || (next.is_some_and(|n| n.is("DISTRIBUTED")) && tran(all.get(at + 2)))))
    })
}

/// Statements whose row counts the server reports, or that change no rows.
const COUNTED: &[&str] = &[
    "ALTER", "BEGIN", "CREATE", "DECLARE", "DELETE", "DENY", "DROP", "GRANT", "IF", "INSERT",
    "MERGE", "PRINT", "REVOKE", "SELECT", "SET", "UPDATE", "WHILE", "WITH",
];

/// Whether the text could change rows without a count of them: in a procedure, with
/// NOCOUNT on, or with TRUNCATE, which gives none.
fn hides_changes(sql: &str) -> bool {
    if defines_module(sql) {
        return false;
    }
    // A name at the start is a call of that procedure.
    let counted = first_token(sql).is_none_or(|t| t.kind == Kind::Word && t.is_any(COUNTED));
    !counted
        || tokens(sql)
            .iter()
            .any(|t| t.is_any(&["NOCOUNT", "EXEC", "EXECUTE", "TRUNCATE"]))
}

/// Whether a pooled connection is as it was after this text: a plain read or write,
/// with no setting, temp table, open transaction or other database left over. When
/// in doubt it is not, which costs a new connection and nothing else.
fn leaves_nothing_behind(sql: &str) -> bool {
    const PLAIN: &[&str] = &["SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "MERGE"];
    const LEAVES: &[&str] = &[
        "ALTER",
        "BEGIN",
        "COMMIT",
        "CREATE",
        "DBCC",
        "DECLARE",
        "DROP",
        "EXEC",
        "EXECUTE",
        "OPEN",
        "REVERT",
        "ROLLBACK",
        "SAVE",
        "SETUSER",
        // UPDATE STATISTICS has no SET, which the count below relies on.
        "STATISTICS",
        "USE",
    ];
    // Empty too where a string or comment does not end.
    let all = tokens(sql);
    if !all
        .first()
        .is_some_and(|t| t.kind == Kind::Word && t.is_any(PLAIN))
    {
        return false;
    }
    if all
        .iter()
        .any(|t| t.is_any(LEAVES) || (t.kind == Kind::Word && t.text.starts_with('#')))
    {
        return false;
    }
    // One SET belongs to each UPDATE. Another is a statement of its own.
    let count = |word: &str| all.iter().filter(|t| t.is(word)).count();
    count("SET") <= count("UPDATE")
}

// --- Values -----------------------------------------------------------------

fn row_values(row: &Row, full_blobs: bool) -> Vec<Value> {
    row.cells()
        .map(|(_, data)| cell_value(data, full_blobs))
        .collect()
}

/// A cell as JSON. Dates and times are text in the form SQL Server itself reads back,
/// with as much of the fraction as is not zero.
fn cell_value(data: &ColumnData<'_>, full_blobs: bool) -> Value {
    let value = match data {
        ColumnData::U8(v) => v.map(|v| value::int_value(v.into())),
        ColumnData::I16(v) => v.map(|v| value::int_value(v.into())),
        ColumnData::I32(v) => v.map(|v| value::int_value(v.into())),
        ColumnData::I64(v) => v.map(value::int_value),
        ColumnData::F32(v) => v.map(value::float32_value),
        ColumnData::F64(v) => v.map(value::float_value),
        ColumnData::Bit(v) => v.map(Value::Bool),
        ColumnData::String(v) => v.as_ref().map(|v| Value::String(v.to_string())),
        ColumnData::Guid(v) => v.map(|v| Value::String(v.to_string().to_uppercase())),
        ColumnData::Binary(v) => v.as_ref().map(|v| value::blob_value(v, full_blobs)),
        ColumnData::Numeric(v) => v.map(|v| decimal_value(v.value(), v.scale())),
        ColumnData::Xml(v) => v.as_ref().map(|v| Value::String(v.to_string())),
        ColumnData::DateTime(v) => v.map(|v| {
            // Days since 1900, and three hundredths of a second since midnight.
            let fragments = u64::from(v.seconds_fragments());
            let millis = (fragments * 1000 + 150) / 300;
            let day = i64::from(v.days()) - 25_567;
            Value::String(format!(
                "{} {}",
                value::date_text(day),
                value::time_text(millis, 3)
            ))
        }),
        ColumnData::SmallDateTime(v) => v.map(|v| {
            let day = i64::from(v.days()) - 25_567;
            let seconds = u64::from(v.seconds_fragments()) * 60;
            Value::String(format!(
                "{} {}",
                value::date_text(day),
                value::time_text(seconds, 0)
            ))
        }),
        ColumnData::Date(v) => v.map(|v| Value::String(value::date_text(since_1970(v.days())))),
        ColumnData::Time(v) => {
            v.map(|v| Value::String(value::time_text(v.increments(), v.scale())))
        }
        ColumnData::DateTime2(v) => v.map(|v| {
            let time = v.time();
            Value::String(format!(
                "{} {}",
                value::date_text(since_1970(v.date().days())),
                value::time_text(time.increments(), time.scale())
            ))
        }),
        ColumnData::DateTimeOffset(v) => v.map(|v| {
            // The server sends UTC, and the offset the value was written with.
            let time = v.datetime2().time();
            let per_minute = 60 * 10i64.pow(time.scale().into());
            let day = 24 * 60 * per_minute;
            let offset = i64::from(v.offset());
            let local = time.increments() as i64 + offset * per_minute;
            let date = since_1970(v.datetime2().date().days()) + local.div_euclid(day);
            Value::String(format!(
                "{} {} {}",
                value::date_text(date),
                value::time_text(local.rem_euclid(day) as u64, time.scale()),
                value::offset_text(offset)
            ))
        }),
    };
    value.unwrap_or(Value::Null)
}

/// Days since 0001-01-01, as `date` counts, to days since 1970-01-01.
fn since_1970(days: u32) -> i64 {
    i64::from(days) - 719_162
}

/// A whole number as one, where JSON can hold it. Everything else as the digits the
/// database has, because a double would round them.
fn decimal_value(unscaled: i128, scale: u8) -> Value {
    if scale == 0 {
        if let Ok(whole) = i64::try_from(unscaled) {
            return value::int_value(whole);
        }
    }
    let scale = usize::from(scale);
    let mut digits = unscaled.unsigned_abs().to_string();
    if digits.len() <= scale {
        digits = format!("{digits:0>width$}", width = scale + 1);
    }
    if scale > 0 {
        digits.insert(digits.len() - scale, '.');
    }
    if unscaled < 0 {
        digits.insert(0, '-');
    }
    Value::String(digits)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_read_is_one_select_and_nothing_else() {
        for sql in [
            "SELECT 1",
            "select * from [update] where [drop] = 'delete';",
            ";WITH a AS (SELECT 1 x) SELECT * FROM a UNION ALL SELECT 2",
            "SELECT a, (SELECT MAX(b) FROM u) FROM t WITH (NOLOCK) -- update",
            "SELECT * FROM a INNER MERGE JOIN b ON a.i = b.i OPTION (MERGE JOIN)",
            "SELECT a FROM t ORDER BY a OFFSET 5 ROWS FETCH NEXT 10 ROWS ONLY",
            "SELECT CASE WHEN a = 1 THEN 2 ELSE 3 END, IIF(a > 1, 1, 0) FROM t",
        ] {
            assert_eq!(read_only_problem(sql), None, "{sql}");
        }
        for sql in [
            "",
            ";",
            "-- nothing",
            "DELETE FROM t",
            "EXEC sp_who",
            "sp_who",
            "[sp_who]",
            "(SELECT 1)",
            "SELECT 1; SELECT 2",
            "SELECT 1 SELECT 2",
            "SELECT 1 DROP TABLE t",
            "SELECT 1/**/COMMIT/**/DROP TABLE t",
            "SELECT 1\u{a0}EXEC\u{a0}sp_who",
            "SELECT 1delete FROM t",
            "SELECT 0x1Fdelete FROM t",
            "SELECT $1delete FROM t",
            "SELECT \u{a3}1delete FROM t",
            "SELECT 1e5delete FROM t",
            "SELECT * INTO u FROM t",
            "WITH a AS (SELECT * FROM t) DELETE FROM a",
            "SELECT 1 MERGE t USING u ON 1 = 1 WHEN MATCHED THEN DELETE;",
            "SELECT NEXT VALUE FOR s",
            "SELECT * FROM OPENROWSET('a', 'b', 'c')",
            "SELECT 1 SET NOCOUNT ON",
            "SELECT 1 WAITFOR DELAY '01:00'",
            "SELECT 'a",
            "SELECT 1 /* /* */ DROP TABLE t",
        ] {
            assert!(read_only_problem(sql).is_some(), "{sql}");
        }
    }

    #[test]
    fn explain_is_the_first_word_whatever_is_around_it() {
        assert_eq!(
            explained("EXPLAIN SELECT 1").as_deref(),
            Some("        SELECT 1\n;")
        );
        assert_eq!(
            explained("/* x */ explain/**/DELETE FROM t;").as_deref(),
            Some("/* x */        /**/DELETE FROM t;")
        );
        assert!(explained("--a\r;Explain\n[p]").is_some());
        // It counts even if what follows does not hold together.
        assert!(explained("EXPLAIN SELECT 'a").is_some());
        for sql in ["SELECT 1", "[EXPLAIN] 1", "EXPLAINED", "@explain", ""] {
            assert_eq!(explained(sql), None, "{sql}");
        }
    }

    #[test]
    fn a_statement_ends_with_a_semicolon_on_its_own_line() {
        assert_eq!(closed("SELECT 1 -- a"), "SELECT 1 -- a\n;");
        assert_eq!(closed("SELECT 1; -- a"), "SELECT 1; -- a");
        assert_eq!(closed("SELECT 'a;'"), "SELECT 'a;'\n;");
    }

    #[test]
    fn transactions_and_uncounted_changes_are_recognised() {
        for sql in [
            "COMMIT",
            "SELECT 1 ROLLBACK",
            "SAVE TRAN a",
            "BEGIN TRANSACTION",
            "begin/**/distributed tran",
        ] {
            assert!(ends_transaction(sql), "{sql}");
        }
        for sql in [
            "BEGIN SELECT 1 END",
            "SELECT 'commit'",
            "CREATE OR ALTER PROC p AS BEGIN TRAN; COMMIT",
            "CREATE TRIGGER g ON t AFTER INSERT AS ROLLBACK",
        ] {
            assert!(!ends_transaction(sql), "{sql}");
        }
        for sql in [
            "EXEC p",
            "p",
            "[dbo].[p]",
            "TRUNCATE TABLE t",
            "SET NOCOUNT ON DELETE FROM t",
            "INSERT INTO t EXEC p",
        ] {
            assert!(hides_changes(sql), "{sql}");
        }
        for sql in [
            "DELETE FROM t",
            ";WITH a AS (SELECT 1 x) UPDATE a SET x = 2",
        ] {
            assert!(!hides_changes(sql), "{sql}");
        }
    }

    #[test]
    fn a_connection_goes_back_to_the_pool_only_as_it_was() {
        for sql in [
            "SELECT 1",
            "UPDATE t SET a = 1",
            "MERGE t USING u ON 1 = 1 WHEN MATCHED THEN UPDATE SET a = 1;",
            "INSERT INTO t VALUES (1); DELETE FROM t",
        ] {
            assert!(leaves_nothing_behind(sql), "{sql}");
        }
        for sql in [
            "USE tempdb",
            "SELECT 1 USE tempdb",
            "SET DATEFIRST 1",
            "SELECT 1 SET DATEFIRST 1",
            "UPDATE t SET a = 1 SET DATEFIRST 1",
            "UPDATE STATISTICS t SET DATEFIRST 1",
            "SELECT 1 a INTO #t",
            "p",
            "SELECT 'a",
            "",
        ] {
            assert!(!leaves_nothing_behind(sql), "{sql}");
        }
    }

    #[test]
    fn ssl_modes_say_how_much_is_encrypted_and_checked() {
        let mode = |mode| tls(mode).unwrap();
        assert_eq!(mode(Some("disable")).level, EncryptionLevel::Off);
        assert_eq!(mode(None).level, EncryptionLevel::On);
        assert!(!mode(Some("require")).verify);
        for strict in ["verify-ca", "verify-full"] {
            assert_eq!(mode(Some(strict)).level, EncryptionLevel::Required);
            assert!(mode(Some(strict)).verify);
        }
        assert!(tls(Some("maybe")).unwrap_err().contains("maybe"));
    }

    #[test]
    fn versions_keep_the_number_first() {
        assert_eq!(server_version("16.0.4335.5", 3), "16.0.4335.5");
        assert_eq!(server_version("12.0.2000.8", 5), "12.0.2000.8 Azure");
        assert_eq!(server_version("12.0.2000.8", 8), "12.0.2000.8 Azure");
    }

    #[test]
    fn no_username_means_the_windows_account() {
        assert!(matches!(
            sign_in("sa", "x").unwrap(),
            AuthMethod::SqlServer(_)
        ));
        #[cfg(windows)]
        assert!(matches!(sign_in(" ", "").unwrap(), AuthMethod::Integrated));
        #[cfg(not(windows))]
        assert!(sign_in(" ", "")
            .unwrap_err()
            .contains("works on Windows only"));
    }

    #[test]
    fn a_line_in_an_error_becomes_a_character_offset() {
        assert_eq!(line_start("a\nb", 1), Some(1));
        assert_eq!(line_start("\u{e9}\u{1f600}\nb\nc", 2), Some(4));
        assert_eq!(line_start("a\nb", 3), None);
        assert_eq!(line_start("a", 0), None);
    }

    #[test]
    fn numbers_and_dates_keep_every_digit() {
        assert_eq!(decimal_value(42, 0), json!(42));
        assert_eq!(decimal_value(1 << 60, 0), json!("1152921504606846976"));
        assert_eq!(
            decimal_value(i128::from(i64::MAX) + 1, 0),
            json!("9223372036854775808")
        );
        assert_eq!(decimal_value(1250, 2), json!("12.50"));
        assert_eq!(decimal_value(-5, 3), json!("-0.005"));
        assert_eq!(decimal_value(0, 2), json!("0.00"));

        assert_eq!(value::date_text(since_1970(0)), "0001-01-01");
        assert_eq!(value::date_text(since_1970(3_652_058)), "9999-12-31");
    }

    fn config(value: Value) -> MsSqlConnectConfig {
        serde_json::from_value(value).expect("a config as the app sends it")
    }

    #[tokio::test]
    async fn an_instance_needs_sql_browser() {
        let through = config(json!({
            "host": "db.internal", "port": 1433, "instance": "SALES", "username": "sa",
            "ssh": { "host": "bastion.invalid", "username": "me", "auth": "agent" }
        }));
        let error = MsConn::open(through, PathBuf::new()).await.err();
        let error = error.expect("refused before the tunnel is opened");
        assert!(error.contains("SALES") && error.contains("port"), "{error}");

        // Nothing answers on UDP 1434 here, and typing it as SERVER\INSTANCE is the same.
        let missing = config(json!({
            "host": "127.0.0.1\\NOSUCHONE", "port": 1433, "username": "sa", "password": "x"
        }));
        let error = MsConn::open(missing, PathBuf::new()).await.err();
        let error = error.expect("there is no such instance");
        assert!(
            error.contains("NOSUCHONE") && error.contains("SQL Server Browser"),
            "{error}"
        );
    }

    // --- Against a server ---

    fn live() -> Option<MsSqlConnectConfig> {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let Some(url) = std::env::var("EVAL_MSSQL_URL")
            .ok()
            .and_then(|url| url::Url::parse(&url).ok())
        else {
            eprintln!("skipped: set EVAL_MSSQL_URL to run against SQL Server");
            return None;
        };
        Some(config(json!({
            "host": url.host_str().unwrap_or("localhost"),
            "port": url.port().unwrap_or(1433),
            "database": url.path().trim_start_matches('/'),
            "username": url.username(),
            "password": crate::db::test_password(&url),
        })))
    }

    async fn open() -> Option<MsConn> {
        let config = live()?;
        let (conn, info) = MsConn::open(config, PathBuf::new()).await.expect("connect");
        assert_eq!(info.engine, "mssql");
        assert!(info.server_version.contains('.'), "{}", info.server_version);
        assert!(!info.read_only);
        Some(conn)
    }

    async fn run(conn: &MsConn, sql: &[&str], opts: RunOptions) -> RunResponse {
        let state = DbState::default();
        let statements: Vec<String> = sql.iter().map(|s| s.to_string()).collect();
        conn.run(&state, &statements, &opts, Arc::default())
            .await
            .expect("a connection")
    }

    /// A run that has to work, on the pool.
    async fn rows(conn: &MsConn, sql: &str) -> Vec<Vec<Value>> {
        let mut response = run(conn, &[sql], RunOptions::default()).await;
        assert!(response.errors.is_empty(), "{sql}: {:?}", response.errors);
        response.results.pop().map(|r| r.rows).unwrap_or_default()
    }

    /// A table of its own for each test, because they run at the same time.
    async fn table(conn: &MsConn, name: &str) -> String {
        let name = format!("tempdb.dbo.litedb_{name}");
        rows(
            conn,
            &format!(
                "DROP TABLE IF EXISTS {name}; CREATE TABLE {name} (id int PRIMARY KEY, name \
                 nvarchar(50)); INSERT INTO {name} VALUES (1, N'one'), (2, N'two'), (3, N'three')"
            ),
        )
        .await;
        name
    }

    async fn count(conn: &MsConn, table: &str) -> Value {
        rows(conn, &format!("SELECT COUNT(*) FROM {table}")).await[0][0].clone()
    }

    fn session() -> RunOptions {
        RunOptions {
            session: true,
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn values_arrive_as_the_database_has_them() {
        let Some(conn) = open().await else { return };
        let sql = "SELECT CAST(255 AS tinyint) a, CAST(-3 AS smallint) b, 42 c, \
             CAST(9007199254740993 AS bigint) d, CAST(1 AS bit) e, CAST(12.50 AS decimal(9,2)) f, \
             CAST(7 AS numeric(20,0)) g, CAST(922337203685477.5807 AS money) h, \
             CAST(0.1 AS real) i, CAST(0.1 AS float) j, \
             CAST('2026-02-03' AS date) k, CAST('2026-02-03 04:05:06.997' AS datetime) l, \
             CAST('2026-02-03 04:05:06.1234567' AS datetime2) m, \
             CAST('2026-02-03 23:30:00 -02:00' AS datetimeoffset) n, \
             CAST('04:05:06.5' AS time) o, CAST('2026-02-03 04:05' AS smalldatetime) p, \
             CAST('6f9619ff-8b86-d011-b42d-00c04fc964ff' AS uniqueidentifier) q, \
             CAST(0x6869 AS varbinary(10)) r, CAST('<a>1</a>' AS xml) s, \
             N'\u{e9}\u{1f600}' t, CAST('x' AS char(3)) u, CAST(NULL AS int) v, \
             CAST(5 AS sql_variant) w, REPLICATE(CAST('a' AS varchar(max)), 9000) x";
        let response = run(&conn, &[sql], RunOptions::default()).await;
        assert!(response.errors.is_empty(), "{:?}", response.errors);
        let result = &response.results[0];
        assert!(result.returns_rows && result.rows_affected == 0);
        let blob = json!({ "$blob": "aGk=", "size": 2 });
        assert_eq!(
            result.rows[0],
            vec![
                json!(255),
                json!(-3),
                json!(42),
                json!("9007199254740993"),
                json!(true),
                json!("12.50"),
                json!(7),
                json!("922337203685477.5807"),
                json!(0.1),
                json!(0.1),
                json!("2026-02-03"),
                json!("2026-02-03 04:05:06.997"),
                json!("2026-02-03 04:05:06.1234567"),
                json!("2026-02-03 23:30:00 -02:00"),
                json!("04:05:06.5"),
                json!("2026-02-03 04:05:00"),
                json!("6F9619FF-8B86-D011-B42D-00C04FC964FF"),
                blob,
                json!("<a>1</a>"),
                json!("\u{e9}\u{1f600}"),
                json!("x  "),
                Value::Null,
                json!(5),
                json!("a".repeat(9000)),
            ]
        );
        let types: Vec<&str> = result.column_types.iter().map(String::as_str).collect();
        assert_eq!(
            &types[..6],
            ["tinyint", "smallint", "int", "bigint", "bit", "decimal"]
        );
        assert_eq!(&types[10..13], ["date", "datetime", "datetime2"]);
    }

    #[tokio::test]
    async fn each_statement_reports_its_own_result() {
        let Some(conn) = open().await else { return };
        let t = table(&conn, "results").await;
        let sql = format!(
            "UPDATE {t} SET name = N'x' WHERE id < 3; SELECT id FROM {t} WHERE id > 9; \
             DELETE FROM {t} OUTPUT deleted.id WHERE id = 3"
        );
        let response = run(&conn, &[&sql], RunOptions::default()).await;
        assert!(response.errors.is_empty(), "{:?}", response.errors);
        let seen: Vec<_> = response
            .results
            .iter()
            .map(|r| (r.returns_rows, r.rows.len(), r.rows_affected))
            .collect();
        assert_eq!(seen, [(false, 0, 2), (true, 0, 0), (true, 1, 1)]);

        let failed = run(
            &conn,
            &["SELECT 1\nSELECT nope FROM sys.objects"],
            RunOptions::default(),
        )
        .await;
        let error = &failed.errors[0];
        assert_eq!(error.code.as_deref(), Some("207"));
        assert_eq!(error.position, Some(10));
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
        let insert = format!("INSERT INTO {t} VALUES (4, N'four')");
        let again = format!("INSERT INTO {t} VALUES (1, N'again')");
        let failed = run(&conn, &[&insert, &again], all(None)).await;
        assert!(failed.rolled_back);
        assert_eq!(failed.errors[0].statement, 1);
        assert_eq!(failed.errors[0].code.as_deref(), Some("2627"));
        assert_eq!(count(&conn, &t).await, json!(3));

        let refused = run(&conn, &[&insert, "COMMIT"], all(None)).await;
        assert_eq!(refused.errors[0].code.as_deref(), Some("ImplicitCommit"));
        assert_eq!(count(&conn, &t).await, json!(3));

        let delete = format!("DELETE FROM {t}");
        let many = run(&conn, &[&delete], all(Some(2))).await;
        assert!(many.rolled_back);
        assert_eq!(many.errors[0].code.as_deref(), Some("TooManyChanges"));
        assert_eq!(count(&conn, &t).await, json!(3));

        let saved = run(&conn, &[&insert], all(Some(1))).await;
        assert!(saved.errors.is_empty() && !saved.rolled_back);
        assert_eq!(count(&conn, &t).await, json!(4));
    }

    #[tokio::test]
    async fn a_long_result_is_cut_and_the_connection_lives_on() {
        let Some(conn) = open().await else { return };
        let endless = "SELECT a.object_id FROM sys.all_objects a CROSS JOIN sys.all_objects b \
                       CROSS JOIN sys.all_objects c";
        for opts in [RunOptions::default(), session()] {
            let opts = RunOptions {
                max_rows: Some(10),
                stop_at_limit: true,
                ..opts
            };
            let started = Instant::now();
            let cut = run(&conn, &[endless], opts).await;
            assert!(cut.errors.is_empty(), "{:?}", cut.errors);
            assert_eq!(cut.results[0].rows.len(), 10);
            assert!(cut.results[0].truncated);
            assert!(started.elapsed() < Duration::from_secs(20));
        }
        assert_eq!(rows(&conn, "SELECT 1").await, [[json!(1)]]);
        // Not in the way of a transaction the user has open.
        let began = run(&conn, &["BEGIN TRANSACTION"], session()).await;
        assert!(began.in_transaction);
        let cut = run(
            &conn,
            &[endless],
            RunOptions {
                max_rows: Some(10),
                stop_at_limit: true,
                ..session()
            },
        )
        .await;
        assert!(cut.results[0].truncated && cut.in_transaction);
        let ended = run(&conn, &["ROLLBACK"], session()).await;
        assert!(ended.errors.is_empty() && !ended.in_transaction);
    }

    #[tokio::test]
    async fn cancel_stops_the_query_and_keeps_the_session() {
        let Some(conn) = open().await else { return };
        run(&conn, &["CREATE TABLE #kept (id int)"], session()).await;
        let state = DbState::default();
        for sql in [
            "WAITFOR DELAY '00:01:00'",
            "SELECT a.object_id FROM sys.all_objects a CROSS JOIN sys.all_objects b \
             CROSS JOIN sys.all_objects c",
        ] {
            let opts = RunOptions {
                query_id: Some("long".into()),
                max_rows: Some(10),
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
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    state.cancel("long").await
                }
            );
            assert_eq!(stopped, Ok(true));
            let response = response.expect("a connection");
            assert!(response.errors[0].cancelled, "{:?}", response.errors);
            assert!(started.elapsed() < Duration::from_secs(20));
        }
        // The same session as before: its temp table is still there.
        let kept = run(&conn, &["SELECT COUNT(*) FROM #kept"], session()).await;
        assert!(kept.errors.is_empty(), "{:?}", kept.errors);
    }

    #[tokio::test]
    async fn the_session_keeps_what_the_user_opened() {
        let Some(conn) = open().await else { return };
        let t = table(&conn, "session").await;
        let began = run(&conn, &["BEGIN TRANSACTION"], session()).await;
        assert!(began.in_transaction);
        let delete = format!("DELETE FROM {t}");
        assert!(run(&conn, &[&delete], session()).await.in_transaction);
        // What the last statement did is still there to ask for.
        let asked = run(&conn, &["SELECT @@ROWCOUNT"], session()).await;
        assert_eq!(asked.results[0].rows, [[json!(3)]]);

        let script = RunOptions {
            transaction: true,
            ..session()
        };
        let refused = run(&conn, &["SELECT 1"], script).await;
        assert_eq!(refused.errors[0].code.as_deref(), Some("TransactionOpen"));
        assert!(refused.in_transaction);

        let undone = run(&conn, &["ROLLBACK"], session()).await;
        assert!(undone.errors.is_empty() && !undone.in_transaction);
        assert_eq!(count(&conn, &t).await, json!(3));
    }

    #[tokio::test]
    async fn a_pooled_connection_forgets_what_ran_on_it() {
        let Some(conn) = open().await else { return };
        let before = rows(&conn, "SELECT DB_NAME(), @@DATEFIRST").await;
        for sql in [
            "USE tempdb",
            "SET DATEFIRST 3",
            "SELECT 1 a INTO #left",
            "BEGIN TRANSACTION",
        ] {
            run(&conn, &[sql], RunOptions::default()).await;
        }
        for _ in 0..POOL_SIZE {
            let after = "SELECT DB_NAME(), @@DATEFIRST, @@TRANCOUNT, OBJECT_ID('tempdb..#left')";
            let after = rows(&conn, after).await;
            assert_eq!(after[0][..2], before[0][..]);
            assert_eq!(after[0][2..], [json!(0), Value::Null]);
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
            format!("SELECT 1 DELETE FROM {t}"),
            format!("SELECT 1 COMMIT DELETE FROM {t}"),
            format!("WITH a AS (SELECT * FROM {t}) DELETE FROM a"),
        ] {
            let refused = run(&conn, &[&sql], read_only()).await;
            assert_eq!(refused.errors[0].code.as_deref(), Some("ReadOnly"), "{sql}");
        }
        let read = format!("SELECT COUNT(*) FROM {t}");
        let response = run(&conn, &[&read, "SELECT @@TRANCOUNT"], read_only()).await;
        assert!(response.errors.is_empty(), "{:?}", response.errors);
        assert_eq!(response.results[0].rows, [[json!(3)]]);
        assert_eq!(response.results[1].rows, [[json!(1)]]);
        assert_eq!(rows(&conn, "SELECT @@TRANCOUNT").await, [[json!(0)]]);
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
                format!("/* x */ explain/**/DELETE FROM {t}"),
                format!("EXPLAIN SELECT * FROM {t} DELETE FROM {t}"),
            ] {
                let plan = run(&conn, &[&sql], opts.clone()).await;
                assert!(plan.errors.is_empty(), "{sql}: {:?}", plan.errors);
                assert_eq!(plan.results.len(), 1, "{sql}");
                assert_eq!(plan.results[0].columns, ["plan"]);
                let xml = plan.results[0].rows[0][0].as_str().unwrap_or_default();
                assert!(xml.starts_with("<ShowPlanXML"), "{xml:.60}");
                assert_eq!(count(&conn, &t).await, json!(3), "{sql}");
            }
            let unknown = format!("EXPLAIN\nSELECT nope FROM {t}");
            let unknown = run(&conn, &[&unknown], opts.clone()).await;
            assert_eq!(unknown.errors[0].code.as_deref(), Some("207"));
            assert_eq!(unknown.errors[0].position, Some(9));
            // And the next statement runs again.
            let next = run(&conn, &["SELECT 1"], opts).await;
            assert_eq!(next.results[0].rows, [[json!(1)]]);
        }

        // A mistake in it does not cost the user the transaction they have open.
        run(&conn, &["BEGIN TRANSACTION"], session()).await;
        let unknown = format!("EXPLAIN SELECT nope FROM {t}");
        let unknown = run(&conn, &[&unknown], session()).await;
        assert!(unknown.errors.len() == 1 && unknown.in_transaction);
        run(&conn, &["ROLLBACK"], session()).await;
    }
}
