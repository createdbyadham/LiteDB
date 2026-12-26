#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

mod db;
mod mcp;

use keyring::Entry;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::redirect;
use serde::Serialize;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;
use tauri::ipc::Channel;
use tauri::menu::{
    AboutMetadata, Menu, MenuItem, SubmenuBuilder, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID,
};
use tauri::{Emitter, Manager, State};
use tokio::sync::Notify;

#[derive(Serialize)]
struct ProxyResponse {
    status: u16,
    #[serde(rename = "statusText")]
    status_text: String,
    headers: HashMap<String, String>,
    body: String,
}

const AWS_IMDS_V4: Ipv4Addr = Ipv4Addr::new(169, 254, 169, 254);
const AZURE_IMDS_V4: Ipv4Addr = Ipv4Addr::new(168, 63, 129, 16);
const ALIYUN_IMDS_V4: Ipv4Addr = Ipv4Addr::new(100, 100, 100, 200);
const AWS_IMDS_V6: Ipv6Addr = Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x254);

fn is_imds_v4(ip: Ipv4Addr) -> bool {
    ip == AWS_IMDS_V4 || ip == AZURE_IMDS_V4 || ip == ALIYUN_IMDS_V4 || ip.is_link_local()
}

fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_imds_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_imds_v4(v4);
            }
            v6 == AWS_IMDS_V6
        }
    }
}

fn is_metadata_domain(host: &str) -> bool {
    let host = host.trim_end_matches('.');
    host == "metadata.google.internal"
        || host == "metadata"
        || host.ends_with(".metadata.google.internal")
}

fn is_loopback(url: &reqwest::Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => {
            ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
        None => false,
    }
}

fn is_lan_http(url: &reqwest::Url) -> bool {
    if is_loopback(url) {
        return true;
    }
    match url.host() {
        Some(url::Host::Domain(d)) => d.to_ascii_lowercase().ends_with(".local"),
        Some(url::Host::Ipv4(ip)) => ip.is_private(),
        Some(url::Host::Ipv6(ip)) => (ip.segments()[0] & 0xfe00) == 0xfc00,
        None => false,
    }
}

// OpenAI-compatible endpoints are user-typed, so this cannot be a fixed
// hostname list. http is limited to this machine / LAN so keys are not sent
// in the clear. Redirects are disabled, an allowed https URL must not be
// able to bounce into IMDS.
fn is_proxy_url_allowed(url: &reqwest::Url) -> Result<(), String> {
    match url.scheme() {
        "http" | "https" => {}
        s => return Err(format!("scheme not allowed: {s}")),
    }
    match url.host() {
        Some(url::Host::Domain(d)) if is_metadata_domain(&d.to_ascii_lowercase()) => {
            return Err(format!("host not allowed: {d}"));
        }
        Some(url::Host::Ipv4(ip)) if is_blocked_ip(IpAddr::V4(ip)) => {
            return Err("host not allowed".into());
        }
        Some(url::Host::Ipv6(ip)) if is_blocked_ip(IpAddr::V6(ip)) => {
            return Err("host not allowed".into());
        }
        Some(_) => {}
        None => return Err("url has no host".into()),
    }
    if url.scheme() == "https" || is_lan_http(url) {
        return Ok(());
    }
    Err("http host not allowed".into())
}

/// An AI request that got an answer. Its body has not been read yet.
struct Answered {
    response: reqwest::Response,
    status: u16,
    status_text: String,
    headers: HashMap<String, String>,
    /// For the log. Host and path only: the query string can carry a key (Gemini's does).
    target: String,
    started: Instant,
}

/// Send an AI request, to an address it may go to.
async fn send_ai_request(
    url: &str,
    method: &str,
    headers: HashMap<String, String>,
    body: Option<String>,
) -> Result<Answered, String> {
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("invalid url: {e}"))?;
    let target = format!(
        "{} {}://{}{}",
        method,
        parsed.scheme(),
        parsed.host_str().unwrap_or(""),
        parsed.path()
    );
    if let Err(e) = is_proxy_url_allowed(&parsed) {
        log::error!("AI request {target} refused: {e}");
        return Err(e);
    }
    let started = Instant::now();

    let client = reqwest::Client::builder()
        .redirect(redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;

    let mut header_map = HeaderMap::new();
    for (key, value) in headers {
        if let (Ok(k), Ok(v)) = (
            HeaderName::from_bytes(key.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            header_map.insert(k, v);
        }
    }

    let mut request_builder = client
        .request(method.parse().unwrap_or(reqwest::Method::GET), parsed)
        .headers(header_map);

    if let Some(b) = body {
        request_builder = request_builder.body(b);
    }

    let response = request_builder.send().await.map_err(|e| {
        log::error!("AI request {target} failed: {e}");
        e.to_string()
    })?;

    let status = response.status().as_u16();
    let status_text = response
        .status()
        .canonical_reason()
        .unwrap_or("")
        .to_string();

    let mut response_headers = HashMap::new();
    for (key, value) in response.headers() {
        if let Ok(v) = value.to_str() {
            response_headers.insert(key.to_string(), v.to_string());
        }
    }

    Ok(Answered {
        response,
        status,
        status_text,
        headers: response_headers,
        target,
        started,
    })
}

/// How an AI request ended. `body` is what the provider said, which is only
/// logged when it refused: provider error bodies say what went wrong
/// ("invalid x-api-key", "model not found") and never echo the key.
/// Truncated: some are HTML.
fn log_ai_answer(target: &str, status: u16, status_text: &str, started: Instant, body: &str) {
    let elapsed = started.elapsed().as_millis();
    if (200..300).contains(&status) {
        log::info!("AI request {target} -> {status} in {elapsed} ms");
    } else {
        let detail: String = body.chars().take(500).collect();
        log::error!("AI request {target} -> {status} {status_text} in {elapsed} ms: {detail}");
    }
}

#[tauri::command]
async fn proxy_request(
    url: String,
    method: String,
    headers: HashMap<String, String>,
    body: Option<String>,
) -> Result<ProxyResponse, String> {
    let Answered {
        response,
        status,
        status_text,
        headers,
        target,
        started,
    } = send_ai_request(&url, &method, headers, body).await?;

    let body = response.text().await.map_err(|e| {
        log::error!("AI request {target} returned {status} but the body could not be read: {e}");
        e.to_string()
    })?;
    log_ai_answer(&target, status, &status_text, started, &body);

    Ok(ProxyResponse {
        status,
        status_text,
        headers,
        body,
    })
}

/// A reply passed on as it arrives. How it ended is an event too, not what the
/// command returns: that can reach the webview before the last of the text.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum ProxyEvent {
    #[serde(rename_all = "camelCase")]
    Head {
        status: u16,
        status_text: String,
        headers: HashMap<String, String>,
    },
    Text {
        text: String,
    },
    End,
    Failed {
        message: String,
    },
}

/// The replies being passed on, so one can be stopped.
#[derive(Default)]
struct ProxyStreams(Mutex<HashMap<String, Arc<Notify>>>);

impl ProxyStreams {
    fn open(&self) -> MutexGuard<'_, HashMap<String, Arc<Notify>>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Take the whole characters off the front of `bytes`. One the network cut in
/// two stays behind, for the rest of it to join.
fn take_text(bytes: &mut Vec<u8>) -> String {
    let whole = match std::str::from_utf8(bytes) {
        // Without a length, the error is that the text ends inside a character.
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        _ => bytes.len(),
    };
    let rest = bytes.split_off(whole);
    let text = String::from_utf8_lossy(bytes).into_owned();
    *bytes = rest;
    text
}

/// Pass an answer on, piece by piece. `emit` is false once nobody is listening.
async fn pass_on(answered: Answered, emit: &(dyn Fn(ProxyEvent) -> bool + Send + Sync)) {
    let Answered {
        mut response,
        status,
        status_text,
        headers,
        target,
        started,
    } = answered;
    let ok = (200..300).contains(&status);
    let head = ProxyEvent::Head {
        status,
        status_text: status_text.clone(),
        headers,
    };
    if !emit(head) {
        return;
    }

    let mut waiting = Vec::new();
    let mut refusal = String::new();
    loop {
        let last = match response.chunk().await {
            Ok(Some(chunk)) => {
                waiting.extend_from_slice(&chunk);
                false
            }
            Ok(None) => true,
            Err(e) => {
                log::error!("AI request {target} returned {status} but the reply broke off: {e}");
                emit(ProxyEvent::Failed {
                    message: e.to_string(),
                });
                return;
            }
        };
        let text = if last {
            String::from_utf8_lossy(&waiting).into_owned()
        } else {
            take_text(&mut waiting)
        };
        if !ok {
            refusal.push_str(&text);
        }
        if !text.is_empty() && !emit(ProxyEvent::Text { text }) {
            return;
        }
        if last {
            break;
        }
    }
    log_ai_answer(&target, status, &status_text, started, &refusal);
    emit(ProxyEvent::End);
}

/// `proxy_request`, with the reply passed on as it arrives.
#[tauri::command]
async fn proxy_stream(
    streams: State<'_, ProxyStreams>,
    id: String,
    url: String,
    method: String,
    headers: HashMap<String, String>,
    body: Option<String>,
    on_event: Channel<ProxyEvent>,
) -> Result<(), String> {
    let stop = streams.open().entry(id.clone()).or_default().clone();
    let emit = move |event| on_event.send(event).is_ok();
    let reply = async {
        match send_ai_request(&url, &method, headers, body).await {
            Ok(answered) => pass_on(answered, &emit).await,
            Err(message) => {
                emit(ProxyEvent::Failed { message });
            }
        }
    };
    // Stopped, the request is dropped and its connection closes with it, which
    // is what makes a model on this computer stop writing.
    tokio::select! {
        _ = reply => {}
        _ = stop.notified() => log::info!("AI request stopped"),
    }
    streams.open().remove(&id);
    Ok(())
}

/// Stop a reply being passed on. This can run before `proxy_stream` has got
/// going: then the word is left for it, and it stops as soon as it starts.
#[tauri::command]
fn proxy_cancel(streams: State<'_, ProxyStreams>, id: String) {
    streams.open().entry(id).or_default().notify_one();
}

#[tauri::command]
fn store_secret(service: String, account: String, secret: String) -> Result<(), String> {
    let entry = Entry::new(&service, &account).map_err(|e| e.to_string())?;
    entry.set_password(&secret).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_secret(service: String, account: String) -> Result<Option<String>, String> {
    let entry = Entry::new(&service, &account).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(secret) => Ok(Some(secret)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn delete_secret(service: String, account: String) -> Result<(), String> {
    let entry = Entry::new(&service, &account).map_err(|e| e.to_string())?;
    match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Must match `HANDOFF_FILENAME` in src/lib/mcpHandoff.ts, a test holds them together.
const MCP_HANDOFF_FILENAME: &str = "mcp-handoff.json";

fn clear_mcp_handoff(app: &tauri::AppHandle) {
    if let Ok(dir) = app.path().app_local_data_dir() {
        let _ = std::fs::remove_file(dir.join(MCP_HANDOFF_FILENAME));
    }
}

/// The menu item that opens Settings.
const SETTINGS_MENU_ID: &str = "settings";
/// What it sends the window. Must match `MENU_SETTINGS_EVENT` in
/// src/lib/commands.ts, a test holds them together.
const MENU_SETTINGS_EVENT: &str = "menu:settings";

/// The macOS menu bar: Tauri's default one, plus Settings… and Show All.
/// Keystrokes like Cmd+C and Cmd+V reach the webview through the Edit menu's
/// items, so copy and paste stop working without it.
///
/// Built from calls that exist everywhere, so clippy on Linux checks it, but
/// set only on macOS: Windows and Linux have no menu bar, the window draws
/// its own title bar.
fn app_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let package = app.package_info();
    let bundle = &app.config().bundle;
    let about = AboutMetadata {
        name: Some(package.name.clone()),
        version: Some(package.version.to_string()),
        copyright: bundle.copyright.clone(),
        authors: bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };
    let settings = MenuItem::with_id(
        app,
        SETTINGS_MENU_ID,
        "Settings…",
        true,
        Some("CmdOrCtrl+,"),
    )?;
    let app_submenu = SubmenuBuilder::new(app, package.name.as_str())
        .about(Some(about))
        .separator()
        .item(&settings)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let file = SubmenuBuilder::new(app, "File").close_window().build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let view = SubmenuBuilder::new(app, "View").fullscreen().build()?;
    // With these ids macOS lists the open windows in one and puts its menu
    // search field in the other.
    let window_menu = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "Window")
        .minimize()
        .maximize()
        .separator()
        .close_window()
        .build()?;
    let help = SubmenuBuilder::with_id(app, HELP_SUBMENU_ID, "Help").build()?;
    Menu::with_items(
        app,
        &[&app_submenu, &file, &edit, &view, &window_menu, &help],
    )
}

/// The updater plugin turns on rustls' ring backend; reqwest and sqlx turn on
/// aws-lc-rs. With both compiled in, rustls cannot pick a default and panics
/// wherever a caller relies on one, such as the verifier sqlx builds for
/// Postgres "Verify CA". Choose aws-lc-rs once, before any TLS starts.
fn install_crypto_provider() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}

fn main() {
    let context = tauri::generate_context!();

    // Started by an MCP host as its server: a bridge to the running app, with
    // no window and no Tauri.
    if mcp::requested() {
        if let Some(dir) = mcp::data_dir(&context.config().identifier) {
            mcp::run_bridge(dir);
        }
        return;
    }

    install_crypto_provider();

    let builder = tauri::Builder::default()
        .plugin(
            // The default is Trace for every crate, which fills the file with
            // HTTP and TLS internals (and sqlx's statement log) and buries the
            // app's own lines. Info for LiteDB, warnings only from libraries.
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .level_for("hyper", log::LevelFilter::Warn)
                .level_for("hyper_util", log::LevelFilter::Warn)
                .level_for("h2", log::LevelFilter::Warn)
                .level_for("reqwest", log::LevelFilter::Warn)
                .level_for("rustls", log::LevelFilter::Warn)
                .level_for("tungstenite", log::LevelFilter::Warn)
                .level_for("sqlx", log::LevelFilter::Warn)
                // It writes down every error the server sends, and those can
                // quote the values in a row.
                .level_for("tiberius", log::LevelFilter::Off)
                .build(),
        )
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(db::DbState::default())
        .manage(mcp::McpState::default())
        .manage(ProxyStreams::default())
        .setup(|app| {
            // A crash or a killed process never reaches the window and exit
            // events below, which would leave the last connection, Postgres
            // password included, advertised to agents indefinitely. Start
            // clean; connecting writes it again.
            clear_mcp_handoff(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            db::db_open_sqlite,
            db::db_sample_path,
            db::db_open_file,
            db::db_open_postgres,
            db::db_open_mysql,
            db::db_open_mssql,
            db::db_open_oracle,
            db::db_close,
            db::db_run,
            db::db_cancel,
            db::db_data_version,
            mcp::mcp_listen,
            mcp::mcp_send,
            mcp::mcp_close,
            mcp::mcp_command,
            proxy_request,
            proxy_stream,
            proxy_cancel,
            store_secret,
            get_secret,
            delete_secret
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                clear_mcp_handoff(window.app_handle());
                mcp::clear_endpoint(window.app_handle());
            }
        });

    // cfg! rather than #[cfg], so the menu is compiled, and linted, everywhere.
    let builder = if cfg!(target_os = "macos") {
        builder.menu(app_menu).on_menu_event(|app, event| {
            if event.id() == SETTINGS_MENU_ID {
                let _ = app.emit(MENU_SETTINGS_EVENT, ());
            }
        })
    } else {
        builder
    };

    builder
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| {
            // Second delete after every window is gone, in case a plugin-fs
            // write that was already in flight completed after Destroyed.
            if let tauri::RunEvent::Exit = event {
                clear_mcp_handoff(app);
                mcp::clear_endpoint(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> reqwest::Url {
        reqwest::Url::parse(s).unwrap()
    }

    #[test]
    fn proxy_allows_openai_and_compatible_https() {
        assert!(is_proxy_url_allowed(&url("https://api.openai.com/v1/models")).is_ok());
        assert!(is_proxy_url_allowed(&url("https://api.groq.com/openai/v1/models")).is_ok());
        assert!(is_proxy_url_allowed(&url("https://models.github.ai/inference")).is_ok());
    }

    #[test]
    fn proxy_allows_local_http() {
        assert!(is_proxy_url_allowed(&url("http://localhost:11434/v1")).is_ok());
        assert!(is_proxy_url_allowed(&url("http://127.0.0.1:1234/v1")).is_ok());
        assert!(is_proxy_url_allowed(&url("http://[::1]:11434/v1")).is_ok());
        assert!(is_proxy_url_allowed(&url("http://192.168.1.10:8080/v1")).is_ok());
        assert!(is_proxy_url_allowed(&url("http://lmstudio.local:1234/v1")).is_ok());
    }

    #[test]
    fn proxy_blocks_cleartext_public_and_metadata() {
        assert!(is_proxy_url_allowed(&url("http://api.openai.com/v1")).is_err());
        assert!(is_proxy_url_allowed(&url("https://169.254.169.254/latest")).is_err());
        assert!(is_proxy_url_allowed(&url("http://169.254.169.254/latest")).is_err());
        assert!(is_proxy_url_allowed(&url("https://[::ffff:169.254.169.254]/latest")).is_err());
        assert!(is_proxy_url_allowed(&url("https://metadata.google.internal/")).is_err());
        assert!(is_proxy_url_allowed(&url("ftp://localhost/x")).is_err());
    }

    #[test]
    fn a_character_cut_in_two_waits_for_the_rest() {
        let mut bytes = "caf\u{e9} ".as_bytes().to_vec();
        bytes.truncate(4);
        assert_eq!(take_text(&mut bytes), "caf");
        assert_eq!(bytes, [0xc3]);
        bytes.push(0xa9);
        assert_eq!(take_text(&mut bytes), "\u{e9}");
        assert!(bytes.is_empty());
        // Not text at all: passed on as well as it can be, rather than held forever.
        let mut broken = vec![b'a', 0xff, b'b'];
        assert_eq!(take_text(&mut broken), "a\u{fffd}b");
        assert!(broken.is_empty());
    }

    /// A server that answers one request with `parts`, waiting before each
    /// after the first until the test has seen the one before.
    fn serve(
        head: &'static str,
        parts: Vec<&'static [u8]>,
    ) -> (String, std::sync::mpsc::Sender<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1/chat", listener.local_addr().unwrap());
        let (seen, wait) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let _ = socket.read(&mut request);
            let _ = socket.write_all(head.as_bytes());
            for (i, part) in parts.iter().enumerate() {
                if i > 0 && wait.recv().is_err() {
                    return;
                }
                let _ = socket.write_all(part);
                let _ = socket.flush();
            }
        });
        (url, seen)
    }

    async fn passed_on(url: &str, seen: std::sync::mpsc::Sender<()>) -> Vec<ProxyEvent> {
        let events = Mutex::new(Vec::new());
        let answered = send_ai_request(url, "GET", HashMap::new(), None)
            .await
            .unwrap();
        pass_on(answered, &|event| {
            // The server sends the next part only now, so a reply held back
            // until it was whole would never get here.
            if matches!(event, ProxyEvent::Text { .. }) {
                let _ = seen.send(());
            }
            events.lock().unwrap().push(event);
            true
        })
        .await;
        events.into_inner().unwrap()
    }

    #[tokio::test]
    async fn a_reply_is_passed_on_as_it_arrives() {
        super::install_crypto_provider();
        let (url, seen) = serve(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
            vec![b"data: one\n\n", b"data: two\n\n"],
        );
        let events = passed_on(&url, seen).await;
        assert!(
            matches!(&events[0], ProxyEvent::Head { status: 200, headers, .. } if headers["content-type"] == "text/event-stream")
        );
        let text = |t: &str| ProxyEvent::Text { text: t.into() };
        assert_eq!(
            events[1..],
            [
                text("data: one\n\n"),
                text("data: two\n\n"),
                ProxyEvent::End
            ]
        );
    }

    #[tokio::test]
    async fn a_reply_that_breaks_off_is_a_failure_and_not_an_end() {
        super::install_crypto_provider();
        let (url, seen) = serve(
            "HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\n",
            vec![b"data: half"],
        );
        let events = passed_on(&url, seen).await;
        assert!(matches!(events.last(), Some(ProxyEvent::Failed { .. })));
    }

    #[tokio::test]
    async fn a_stream_goes_only_where_a_request_may() {
        let refused = send_ai_request("http://169.254.169.254/latest", "GET", HashMap::new(), None);
        assert!(refused.await.is_err());
    }

    #[test]
    #[allow(deprecated)] // sqlx still calls it
    fn tls_verifiers_have_a_crypto_provider() {
        // What sqlx does for "Verify CA": a verifier built without naming a
        // provider. It panics when the default was never installed.
        super::install_crypto_provider();
        let roots = std::sync::Arc::new(rustls::RootCertStore::empty());
        let built = rustls::client::WebPkiServerVerifier::builder(roots).build();
        assert!(
            built.is_err(),
            "no roots, so building fails, but without a panic"
        );
    }

    #[test]
    fn secrets_go_to_a_store_that_keeps_them() {
        // Without a store feature for this OS, keyring falls back to its mock,
        // which keeps a secret only inside the Entry that set it. Every command
        // opens a new Entry, so nothing saved would ever be read back.
        let persistence = keyring::default::default_credential_builder().persistence();
        assert!(
            matches!(
                persistence,
                keyring::credential::CredentialPersistence::UntilDelete
            ),
            "keyring has no lasting store for this OS; enable one in Cargo.toml"
        );
    }

    /// Deletes the test entry even when an assertion fails.
    struct DeleteSecretOnDrop(String, String);

    impl Drop for DeleteSecretOnDrop {
        fn drop(&mut self) {
            let _ = delete_secret(self.0.clone(), self.1.clone());
        }
    }

    #[test]
    fn secrets_round_trip_through_the_os_store() {
        // A service name of its own, so the app's entries are never touched.
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let service = format!("LiteDB test {}-{nanos}", std::process::id());
        let account = "round-trip";
        let secret = "made-up value, not a credential";

        if let Err(e) = store_secret(service.clone(), account.into(), secret.into()) {
            // Windows and macOS always have a store. Linux needs a Secret
            // Service (GNOME Keyring, KWallet), and CI runners have none.
            if cfg!(any(target_os = "windows", target_os = "macos")) {
                panic!("could not store a secret: {e}");
            }
            eprintln!("skipped: no Secret Service to store in ({e})");
            return;
        }
        let _cleanup = DeleteSecretOnDrop(service.clone(), account.into());

        // Each command opens its own Entry, so this reads from the store
        // itself, as the app does after a restart.
        let read = get_secret(service.clone(), account.into()).unwrap();
        assert_eq!(read.as_deref(), Some(secret));
        delete_secret(service.clone(), account.into()).unwrap();
        assert_eq!(get_secret(service.clone(), account.into()).unwrap(), None);
        // Deleting again, as removing a connection with no password does.
        delete_secret(service, account.into()).unwrap();
    }

    #[test]
    fn menu_settings_event_matches_the_app() {
        let ts = include_str!("../../src/lib/commands.ts");
        let expected = format!("MENU_SETTINGS_EVENT = '{MENU_SETTINGS_EVENT}'");
        assert!(
            ts.contains(&expected),
            "src/lib/commands.ts no longer declares {expected}; Settings… in the macOS menu would do nothing"
        );
    }

    #[test]
    fn handoff_filename_matches_the_app() {
        let ts = include_str!("../../src/lib/mcpHandoff.ts");
        let expected = format!("HANDOFF_FILENAME = '{MCP_HANDOFF_FILENAME}'");
        assert!(
            ts.contains(&expected),
            "src/lib/mcpHandoff.ts no longer declares {expected}; quitting would leave the handoff behind"
        );
    }
}
