# Architecture

LiteDB is a Tauri v2 app: a React + TypeScript front end in a webview, and a
Rust back end that owns every database connection. AI agents reach the same
database through the same safety rules over MCP: the app serves them itself
(`LiteDB --mcp`), and the same tools ship as the npm package `litedb-mcp` for
machines without the app. This page is the map; the files it names explain
themselves in their header comments.

## The safety pipeline

The part most worth understanding. Every statement, typed in the editor,
written by Text to SQL, made by a grid edit, or sent by an agent, goes through
the same stages:

```
SQL ─▶ tokenize ─▶ classify ─▶ policy ─▶ impact preview ─▶ approval ─▶ run ─▶ audit ─▶ (undo)
```

| Stage | Where | What it decides |
| --- | --- | --- |
| Tokenize | `src/lib/sqlTokenizer.ts`, with `tsql.ts` and `plsql.ts` | Where strings, comments, identifiers and parentheses begin and end, so a `;` in a string or a column named `delete` cannot fool anything after it. Splits scripts into statements. |
| Classify | `src/lib/sqlClassifier.ts` | Each statement's kind (`read`, `write`, `destructive`, `ddl`, `session`, `unknown`), verb, target table and top-level `WHERE` predicate; flags an `UPDATE`/`DELETE` with no predicate as unbounded. |
| Policy | `src/lib/sqlPolicy.ts` | Allow, confirm or block, from the connection's mode (read-only, guarded, unrestricted, YOLO) and the statement's provenance. AI-written SQL is floored to guarded, so it is never run unattended. |
| Impact preview | `src/lib/impactPreview.ts` | Turns `DELETE FROM t WHERE p` into `SELECT COUNT(*) FROM t WHERE p` for an exact row count, probes the table size for "12 of 4,210", and gets the plan with plain `EXPLAIN` (never `EXPLAIN ANALYZE`, which runs the statement). On SQL Server, which has no `EXPLAIN`, the driver asks for the plan with SHOWPLAN. |
| Approval | `src/components/SqlEditor/ApprovalDialog.tsx`; for agents `src/components/AgentApprovalDialog.tsx` | The person decides with the count in front of them. Unbounded destructive statements need the table name typed out. |
| Run | `src-tauri/src/db/` | Rust runs it: rusqlite for SQLite, sqlx for Postgres and MySQL, tiberius for SQL Server, oracledb for Oracle. Scripts can run in one transaction. |
| Audit | `src/lib/auditLog.ts` | One JSON line per statement in `<app data>/audit/sql-audit.jsonl`: provenance, policy, decision, predicted and actual rows, and the agent or model behind it. |
| Undo | `mcp/src/undoImage.ts`, `src/lib/undoChange.ts` | For every change: pictures of the tables it could touch before and after it, the difference, and the plan that puts back only what is still as the change left it. `mcp/src/undoCapture.ts` decides how it is taken and covers tables too large to picture. The editor runs a writing script a statement at a time so each one is saved first (`src/lib/db/runWithUndo.ts`); the grid and imports pass an `UndoCollector` (`src/lib/db/undoCapture.ts`). |

Two layers do not depend on the classifier being right:

- `assertWritable` in `src/lib/queryGate.ts` refuses writes on a read-only
  connection again at the client, whatever path they took.
- Agents read through connections the engine will not let write (SQLite
  opened read-only, Postgres inside `BEGIN READ ONLY` that is always rolled
  back, one statement at a time). A statement that beats the parser still
  meets `cannot execute UPDATE in a read-only transaction`.

## Agents: MCP

The tools live in `mcp/src/tools/` and register on an MCP server through
`mcp/src/tools/register.ts`, free of Node imports, so two hosts serve them:

- **The app.** An agent's app starts `LiteDB --mcp` (`src-tauri/src/mcp.rs`).
  That process never starts Tauri: it reads `mcp-endpoint.json` from the app's
  data directory, connects to the running window over loopback, proves it read
  the file, and copies JSON-RPC lines both ways. The window hands each line to
  `src/lib/mcp/host.ts`, which runs the tools against the connection on screen
  through `src/lib/mcp/appDatabase.ts` (its own read-only SQLite connections, or
  the Postgres pool), shows approvals in its own dialog, and writes the app's
  audit log. While the app is closed, the bridge answers the handshake from
  `mcp-server.json`, which the app leaves behind, and tells every call to open
  LiteDB.
- **The npm package** (`mcp/src/index.ts`), for machines without the app. It
  opens the database itself, from `LITEDB_SQLITE_PATH` / `LITEDB_DATABASE_URL`
  or the handoff file the app writes (`src/lib/mcpHandoff.ts`, read by
  `mcp/src/config.ts`).

- `mcp/src/tools/query.ts`: `query` runs reads and turns writes into a preview
  with a single-use token (`mcp/src/approvals.ts`); `execute_approved` runs
  exactly the previewed SQL, byte for byte.
- `mcp/src/approvalRequest.ts` + `src/lib/agentApproval.ts`: before an
  approved write runs, the window is asked, with the row count and the rows it
  changes. Served from the app, that is a call (`askInWindow` in
  `src/lib/agentApprovals.ts`); from the npm package, a request file in
  `<app data>/approvals/` that the window answers (`mcp/src/appApproval.ts`).
- `mcp/src/directWrites.ts`: which writes the `write` tool may run in one call
  when the app allows it for a connection (`src/lib/agentDirectWrites.ts`):
  counted first, and held to the limit while they run by the `maxChanges`
  run option in `src-tauri/src/db/`.
- `mcp/src/undoCapture.ts`: saves what an approved write touches, for Undo. The app uses the same capture for your own changes.
- `mcp/src/masking.ts`: what an agent may see of a value, with the placeholders
  it has been given and their way back into SQL. The rules are the app's own
  (`src/lib/privacy/`); the choices come from `src/lib/agentMasking.ts` in the
  app and through the handoff or `LITEDB_MASK` in the npm package.
- `mcp/src/audit.ts`: writes to the same audit log, with the host's name.

Shared code stays host-neutral: everything in `src/lib/` that the npm server
imports is free of browser and Tauri imports, everything in `mcp/src/` that the
app imports is free of Node, and the self-tests run the shared parts in Node.

## The desktop app

- **Rust** (`src-tauri/src/`): `main.rs` (window, the HTTP proxy AI providers
  go through, keychain access), and `db/`: `mod.rs` (the `db_*` commands and
  the SQLite file allowlist), `sqlite.rs`, `datafile.rs` (CSV, Excel and JSON
  files read into a read-only in-memory SQLite copy), `postgres.rs` (a small pool plus one
  session for the editor, so `SET` and transactions carry over), `mysql.rs`,
  `mssql.rs` and `oracle.rs` in the same shape, `scan.rs` (the check of their own
  the last two make before a read), `tls.rs`, `ssh.rs`
  (tunnels, host keys checked against `known_hosts`), `value.rs` (how cells
  cross into JSON).
- **Connections** (`src/lib/db/`): `native.ts` wraps the commands;
  `client.ts` and a client for each engine (`sqliteClient.ts`, `pgClient.ts`,
  `mysqlClient.ts`, `mssqlClient.ts`, `oracleClient.ts`) build the SQL for the grid,
  imports and exports; `connections.ts` is the store of open connections;
  `savedConnections.ts` keeps profiles in localStorage and secrets in the OS
  keychain.
- **Editor** (`src/components/SqlEditor/`): CodeMirror 6 in
  `SqlCodeEditor.tsx`; column completion in `src/lib/sqlComplete.ts`; inline
  suggestions in `ghostText.ts` and `src/lib/inlineSuggest.ts`.
- **Text to SQL** (`src/lib/aiService.ts`, `src/lib/promptBuilder.ts`):
  schema context, few-shot examples, and a repair loop that compiles the SQL
  against the live database before you see it. Measured by `evals/`.

- **Ask Star** (`src/lib/askStar/`, `src/components/AskStar/`): `loop.ts` asks
  the model, runs its read-only queries and checks the numbers in the answer;
  `chart.ts` decides whether the rows make a chart; `changes.ts` and
  `runChange.ts` take a change you chose to run through the same
  `reviewAndRun` as an agent's write.
- **Masking** (`src/lib/privacy/`): which columns and values are personal
  (`columns.ts`, `detect.ts`, `names.ts` with its worker), where a result's
  columns come from (`resultColumns.ts`), and the stand-ins (`session.ts`).

The Text-to-SQL and write-safety modules are free of browser, Tauri and
network imports, so the eval harness and the npm server run the code the app
ships rather than a copy of it:

```
src/lib/
  ├── promptBuilder.ts    # the prompt, including retrieved few-shot exemplars
  ├── fewShot.ts          # exemplar bank and lexical retrieval
  ├── schemaSamples.ts    # sample values for enumerated columns, with guards
  ├── sqlTokenizer.ts     # strings, comments, identifiers, paren depth
  ├── sqlClassifier.ts    # read / write / destructive / ddl / session / unknown
  ├── sqlPolicy.ts        # policy + provenance -> allow / confirm / block
  ├── sqlGuard.ts         # read-only guard, shared with the harness
  ├── sqlValidator.ts     # compiles generated SQL without running it
  ├── impactPreview.ts    # exact row counts and EXPLAIN
  ├── auditLog.ts         # append-only JSONL
  ├── undoWrite.ts        # undo records and the plans that restore them
  ├── queryGate.ts        # per-connection policy, the audit write path
  ├── mcpHandoff.ts       # mcp-handoff.json for litedb-mcp; Postgres and MySQL password only when shared in Settings
  ├── mcpAgentConfig.ts   # copy-paste snippets (Claude Code, Cursor, OpenCode, VS Code)
  └── claudeDesktopMcp.ts # Settings → Agents "Add to Claude Desktop"
```

## Tests

| Command | Covers |
| --- | --- |
| `npm run test:unit` | Pure helpers: URLs, CSV, literals, completion, approvals, undo plans, the editor's statement-at-a-time run. |
| `npm run mcp:selftest` | The MCP server end to end against a real SQLite file: policies, previews, tokens, in-window approval, undo of rows, tables, indexes and views. |
| `npm run eval:selftest` | The Text-to-SQL eval harness itself, without calling a model. |
| `cd src-tauri && cargo test` | The Rust SQLite engine. |

CI runs all of them, plus `cargo fmt --check`, `cargo clippy -D warnings`,
`npm run lint` and `npm run typecheck`.
