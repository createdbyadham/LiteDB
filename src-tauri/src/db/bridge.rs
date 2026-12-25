//! The SQL Server and Oracle drivers on a local port, for the TypeScript
//! self-tests (`npm run test:servers`). Without it those run on drivers for Node
//! that answer as these do; with it, what the app does to a database is tested
//! through the code that does it:
//!
//! ```text
//! LITEDB_DRIVERS_PORT=7431 cargo test serve_the_typescript_tests -- --ignored
//! LITEDB_DRIVERS_PORT=7431 EVAL_MSSQL_URL=... npm run test:servers
//! ```
//!
//! A line of JSON each way. The first opens a connection, with the config the app
//! sends; every other one is a run, answered as `db_run` answers it.

use super::{mssql::MsConn, oracle::OraConn, DbState, RunOptions, RunResponse};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;

enum Conn {
    MsSql(Box<MsConn>),
    Oracle(Box<OraConn>),
}

#[derive(Deserialize)]
struct Hello {
    engine: String,
    config: Value,
}

#[derive(Deserialize)]
struct Request {
    id: u64,
    statements: Vec<String>,
    #[serde(default)]
    options: RunOptions,
}

impl Conn {
    async fn open(line: &str) -> Result<Self, String> {
        let hello: Hello = serde_json::from_str(line).map_err(|e| e.to_string())?;
        if hello.engine == "mssql" {
            let config = serde_json::from_value(hello.config).map_err(|e| e.to_string())?;
            let (conn, _) = MsConn::open(config, PathBuf::new()).await?;
            Ok(Self::MsSql(Box::new(conn)))
        } else {
            let config = serde_json::from_value(hello.config).map_err(|e| e.to_string())?;
            let (conn, _) = OraConn::open(config, PathBuf::new()).await?;
            Ok(Self::Oracle(Box::new(conn)))
        }
    }

    async fn run(&self, request: &Request) -> Result<RunResponse, String> {
        let state = DbState::default();
        let Request {
            statements,
            options,
            ..
        } = request;
        match self {
            Self::MsSql(conn) => conn.run(&state, statements, options, Arc::default()).await,
            Self::Oracle(conn) => conn.run(&state, statements, options, Arc::default()).await,
        }
    }
}

/// What went well under `ok`, and what did not under `error`.
fn answer<T: serde::Serialize>(id: u64, outcome: Result<T, String>) -> String {
    let mut line = match outcome {
        Ok(value) => json!({ "id": id, "ok": value }),
        Err(error) => json!({ "id": id, "error": error }),
    }
    .to_string();
    line.push('\n');
    line
}

async fn serve(stream: TcpStream) {
    let (read, mut write) = stream.into_split();
    let mut lines = BufReader::new(read).lines();
    let Ok(Some(hello)) = lines.next_line().await else {
        return;
    };
    let opened = Conn::open(&hello).await;
    let conn = match opened {
        Ok(conn) => Arc::new(conn),
        Err(error) => {
            let _ = write
                .write_all(answer::<()>(0, Err(error)).as_bytes())
                .await;
            return;
        }
    };
    let _ = write.write_all(answer(0, Ok(())).as_bytes()).await;
    let write = Arc::new(Mutex::new(write));
    // Several at once, as the app does it, so the pool is used as a pool.
    while let Ok(Some(line)) = lines.next_line().await {
        let conn = Arc::clone(&conn);
        let write = Arc::clone(&write);
        tokio::spawn(async move {
            let line = match serde_json::from_str::<Request>(&line) {
                Ok(request) => answer(request.id, conn.run(&request).await),
                Err(error) => answer::<()>(0, Err(error.to_string())),
            };
            let _ = write.lock().await.write_all(line.as_bytes()).await;
        });
    }
    match conn.as_ref() {
        Conn::MsSql(conn) => conn.close().await,
        Conn::Oracle(conn) => conn.close().await,
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "serves npm run test:servers until it is stopped"]
async fn serve_the_typescript_tests() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let port = std::env::var("LITEDB_DRIVERS_PORT").expect("LITEDB_DRIVERS_PORT is the port");
    let listener = TcpListener::bind(format!("127.0.0.1:{port}"))
        .await
        .expect("the port is free");
    loop {
        let (stream, _) = listener.accept().await.expect("a connection");
        tokio::spawn(serve(stream));
    }
}
