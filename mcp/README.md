# litedb-mcp

An MCP server that lets Claude Desktop, Claude Code or any MCP client work
against a local SQLite, PostgreSQL or MySQL database, through LiteDB's write-safety
layer rather than around it.

Part of [LiteDB desktop](https://github.com/createdbyadham/LiteDB), a free
desktop database client. When this server follows the database open in the
app, an agent's write waits in the LiteDB window with the rows shown, and Undo
in the app puts changes back.
[Download the app](https://github.com/createdbyadham/LiteDB/releases/latest).
Not related to the LiteDB embedded database for .NET.

The difference from pointing a model at a raw connection string is one
sentence: **by default, a write never runs on the first call.** `query`
classifies the SQL, measures what it would do, and hands back a preview and a
single-use token.
Running it is a separate, separately-named tool call. That is the call your MCP
client asks you to approve, attached to a result that already told you
`2 rows of 4 in orders`.

```
> query({ sql: "DELETE FROM orders WHERE status = 'shipped'" })

APPROVAL REQUIRED: nothing has run.

Generated SQL contains a write: removes rows in orders matching the WHERE clause.

  1. DELETE FROM orders WHERE status = 'shipped'
     write · table: orders, removes rows in orders matching the WHERE clause
     affects: 2 rows of 4 in orders
     plan: SEARCH orders USING COVERING INDEX orders_status_idx (status=?)

Policy in force: guarded · assessed as: write

To run exactly the statements above, call execute_approved with:
  token: f34b1f04-1aae-4260-9bc3-bd8612f3e645
```

## Install

**Using the LiteDB app? You do not need this package.** The app serves these
same tools itself: point your agent at `LiteDB --mcp` (Settings → **Agents**
copies the command for your install), with no Node involved. This package is
for machines without the app, CI, a server, and keeps working alongside it.

If LiteDB is running, the server follows whatever you have open. Disconnecting
or quitting deletes the handoff. For Postgres and MySQL, turn on **Let
litedb-mcp sign in to Postgres and MySQL** in Settings → Agents first (see
below). A crash or a killed process can leave that file until the next time
the LiteDB window opens, which deletes it on startup. In the app:
Settings → **Agents**, or the status-bar **MCP** chip. Step-by-step for each
host: [Connect an agent](https://github.com/createdbyadham/LiteDB/blob/main/docs/connect-an-agent.md).
Requires **Node.js 22.5+** with `npx` on the PATH that Claude, Cursor, or
VS Code uses. LiteDB does not install Node.

Windows:

```json
{
  "mcpServers": {
    "litedb": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "litedb-mcp"]
    }
  }
}
```

macOS / Linux: `"command": "npx", "args": ["-y", "litedb-mcp"]`.

```bash
claude mcp add litedb --scope user -- npx -y litedb-mcp
```

Switch database in the app, or flip the status-bar policy, and the next tool
call follows. No paths, no restart. YOLO in the app maps down to `guarded`.

That file is `claude_desktop_config.json` for Claude Desktop; for Claude Code
it is `.mcp.json` in the project, or `claude mcp add`. MCP servers load at
startup, so add it, then start a fresh session.

Without the app, a CI box, a machine that has never launched LiteDB, set the
target as environment variables. Env wins when both are present:

```json
{
  "mcpServers": {
    "litedb": {
      "command": "npx",
      "args": ["-y", "litedb-mcp"],
      "env": {
        "LITEDB_SQLITE_PATH": "/absolute/path/to/your.db"
      }
    }
  }
}
```

For PostgreSQL or MySQL (`mysql://` or `mariadb://`), swap the env block:

```json
"env": {
  "LITEDB_DATABASE_URL": "postgres://user:pass@localhost:5432/mydb",
  "LITEDB_POLICY": "guarded"
}
```

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| *(none)* | the app's currently open database | `mcp-handoff.json` beside the `audit` folder. Removed on disconnect and when the app quits. A crash can leave it until the next time the window opens. |
| `LITEDB_SQLITE_PATH` | unset | Path to a SQLite file. Mutually exclusive with the next. Wins over the app. |
| `LITEDB_DATABASE_URL` | unset | `postgres://…`, `mysql://…` or `mariadb://…` connection string. Wins over the app. |
| `LITEDB_POLICY` | app dropdown, or `read-only` for env | `read-only`, `guarded`, or `unrestricted`. |
| `LITEDB_MASK` | the app's setting, or `off` for env | `on` masks personal data: see [below](#masking-personal-data). |
| `LITEDB_MAX_ROWS` | `200` | Cap on rows returned by one tool call. |
| `LITEDB_AUDIT_PATH` | the desktop app's log | Where statements are recorded. |
| `LITEDB_EMBEDDING_MODEL` | `minilm` | `minilm` (384d), `bge-base` (768d), `bge-large` (1024d). |
| `LITEDB_EMBEDDING_CACHE` | `<app data>/models` | Where the embedding model is downloaded to. |

**MySQL and MariaDB** work from `LITEDB_DATABASE_URL`, and a MySQL connection
open in the app is followed like a Postgres one, encrypted and verified as the
app's SSL setting says. In a URL, `ssl-mode` (`DISABLED`, `PREFERRED`,
`REQUIRED`, `VERIFY_CA` or `VERIFY_IDENTITY`) and `ssl-ca` work as they do in
the app. A URL without `ssl-mode` goes to mysql2 as it stands, which means
plain TCP unless it carries mysql2's own `ssl` option.

**SQL Server and Oracle** are served by the app only: this package has no driver
for them. Point the agent at `LiteDB --mcp`.

**Following the app.** Connect in LiteDB and the agent uses that database. The
status-bar dropdown is the policy. SQLite is the file on disk, not the
editor's unsaved buffer, save first if you have been editing. An in-memory
database cannot be shared; save it to a file. Disconnecting or quitting
deletes the handoff file, so this is the *open* connection, not the last one.
A crash or a killed process can leave it until the next time the window opens.

**The env default is `read-only`,** which is the opposite of the desktop app's
`guarded` default and deliberately so. The app's first job is editing tables
and there is a person in front of it; a server started from env alone is a
model and the session may be unattended. Opt into writes explicitly, or use
the app's dropdown.

**`yolo` is not available over MCP.** In the app it is a real mode, behind a
confirmation, with a banner in the status bar and someone at the keyboard.
If the app is in YOLO, the handoff maps that down to `guarded`. Setting
`LITEDB_POLICY=yolo` refuses to start and says why.

**The Postgres and MySQL password.** Sharing a connection means sharing the
credential. `LiteDB --mcp` does not: its queries run on the app's own
connection, so it never hands the password to the agent. This package is
separate, so it needs the password. The app leaves it out of
`mcp-handoff.json` unless you turn on **Let litedb-mcp sign in to Postgres
and MySQL** in Settings → Agents; until then this server says so instead of
following the connection. On, the app writes the password in plaintext while
a Postgres or MySQL connection is on screen, so `litedb-mcp`, started on its
own, can follow that connection instead of a URL pasted into the host config.
Same exposure as putting it in `claude_desktop_config.json`, in a less
screenshot-prone place, and out of a file you might sync between machines. The
file is in the app's local data folder, beside the `audit` folder:

- Windows: `%LOCALAPPDATA%\com.adhamehab.litedb\mcp-handoff.json`
- macOS: `~/Library/Application Support/com.adhamehab.litedb/mcp-handoff.json`
- Linux: `~/.local/share/com.adhamehab.litedb/mcp-handoff.json` (`$XDG_DATA_HOME/com.adhamehab.litedb/mcp-handoff.json` when that variable is set)

Disconnecting, or quitting the app, deletes the file. A crash or a killed
process can leave it until the next time the LiteDB window opens, which
deletes it on startup. The cleaner version would read the password back out
of the OS keychain where LiteDB already put it, but that needs a native
module and would cost the package its "22 MB, no native deps" property.

## Tools

| Tool | What it does |
| --- | --- |
| `list_tables` | Tables, column counts, row counts, primary keys. |
| `describe_table` | Columns, types, keys, foreign keys, indexes, and the values a low-cardinality column actually holds. |
| `query` | Runs reads. **Previews** writes and returns a token. Refuses what the policy forbids. |
| `execute_approved` | Runs a previewed statement. Takes only the token. |
| `write` | Runs a small, bounded write in one call where the app allows it for the connection (Settings → Agents); otherwise previews it like `query`, with the reason. |
| `list_vector_columns` | pgvector columns and their dimensions. |
| `semantic_search` | Nearest-neighbour search, with the query text embedded on your machine. |
| `audit_log` | What has been proposed, approved and run, including from the desktop app. |

Plus a `litedb://schema` resource: the whole schema as one document, for when
you want the picture rather than one table.

### Why `describe_table` returns values, not just names

Because [the eval harness in this repo](https://github.com/createdbyadham/LiteDB/tree/main/evals)
measured what it is worth.
Asked for "customers in Germany" against a column storing `'DE'`, a model with
only column names and types has to guess. Sample values for low-cardinality
columns are several points of execution accuracy on their own. They are drawn
through the same read-only connection every other tool uses, under the same
eligibility rules the desktop app applies.

### Why `semantic_search` is a tool at all

A similarity query needs a query *vector*, and a model writing SQL cannot
produce one. Asking it to would mean shipping your search text to an embedding
API. Here it is embedded by MiniLM or BGE running in this process, so
"find rows about billing errors" never leaves the machine.

Text search needs one extra package, which is **not** installed by default:

```bash
npm install @huggingface/transformers@4
```

It is an optional peer dependency because it pulls in the ONNX runtime and
sharp, around 490 MB, against 20 MB for the server itself. Charging that to
someone who only wants `list_tables` would be the wrong default. Without it,
`semantic_search` still works by `row_id`; text search returns the install
command rather than failing obscurely. On Linux x64 the ONNX runtime's install
script also downloads its CUDA libraries (a 236 MB package from NuGet), which
text search never uses; set `ONNXRUNTIME_NODE_INSTALL=skip` to leave them out.

The first text search downloads the model (~23 MB for the default) and takes
about 25 seconds. After that it is cached in `LITEDB_EMBEDDING_CACHE`.

## How the safety layer actually holds

Three independent mechanisms, in the order they engage.

**1. Classification.** Every statement goes through the same tokenizer and
classifier the desktop app uses, string literals, comments, quoted
identifiers, dollar-quoting and paren depth all handled, and comes out as
`read`, `write`, `destructive`, `ddl`, `session` or `unknown`. An `unknown`
statement is gated *as destructive*: the classifier failing to recognise
something is exactly when it is least safe to assume it is harmless.

**2. The policy floor.** Provenance is part of the risk. A `DELETE` you typed
and a `DELETE` a model wrote are the same SQL and not the same event. Over
MCP the caller is a model by construction, so generated SQL is held to the
`guarded` floor no matter how permissively the server was started, which is
why `unrestricted` still previews. Started on its own, nothing makes a write
run on the first call. When it follows the LiteDB app, it honors Settings →
Agents → **Let agents make small changes without asking** for that connection:
an `INSERT` of listed rows, or an `UPDATE` or `DELETE` with a `WHERE`, runs in
one call when it changes no more rows than the limit set there. That is never
available on a connection tagged production.

**3. The engine.** Parsing can be beaten. So reads do not rely on it alone:
SQLite gets a connection opened read-only, and PostgreSQL runs every read
inside `BEGIN READ ONLY` that is always rolled back. MySQL does the same with
the session read-only as well, though its read-only does not cover files the
server writes, so `SELECT ... INTO` is held by the classifier. A statement that
slips past the classifier meets an engine that refuses it:

```
ERROR:  cannot execute UPDATE in a read-only transaction
```

The impact preview runs there too, and it never uses `EXPLAIN ANALYZE`,
which in PostgreSQL executes the statement it claims to be explaining.

### Approval in the LiteDB window

While the desktop app is open (the server is following its handoff),
`execute_approved` does not run on the agent's say-so. It writes the request to
`approvals/` in the app's data folder, the statement, the exact row count and
a sample of the rows it deletes, changes or adds, and waits for the person at
the window. Approve runs exactly what was previewed; Decline returns
`DECLINED in LiteDB, nothing ran` and spends the token. With no answer within
50 seconds (`LITEDB_APPROVAL_WAIT_MS`), the call returns `WAITING FOR APPROVAL
IN LITEDB` and keeps the token, and the agent calls again. That keeps each call
under the 60-second request timeout most clients use.

An app that does not show requests (older versions, or Settings → Agents
turned off) does not ask for them, and the server leaves the asking to the MCP
client, as before.

### Undo

Around an approved write the server looks at the tables it could touch, before
and after, and saves the difference to `undo/<id>.json` beside the audit log,
up to 5,000 rows. **Undo** in the app puts it back, cascades, triggers and whole
scripts included, and leaves alone any row that changed again since. What it
does not cover, the approval says beforehand and the audit entry afterwards.
[The whole list](https://github.com/createdbyadham/litedb/blob/main/docs/write-safety.md#undo).

### Masking personal data

With `LITEDB_MASK=on`, names, emails, phone numbers, keys and ID numbers reach
the agent as placeholders such as `<email_1>`, in rows, sample values, errors
and previews. The same value is always the same placeholder for as long as the
server runs. The agent writes `WHERE email = '<email_1>'`, and the server puts
the real value in before it runs the statement.

When it follows the LiteDB app, the app decides: Settings → Agents → **Mask
personal data from agents** for that connection, on from the start where it is
tagged production, and every column set to **Always mask** or **Hide** there.
`LITEDB_MASK=on` adds to that and never takes away. The app will not hand a
connection with something to mask to a version before 0.4.0, which would pass
the values on.

Columns are recognised by their names and values by their shape. Names in free
text are found by a 15 MB model that runs in this process and needs
`npm install @huggingface/transformers@4`, the same optional package as
`semantic_search`. Without it, answers with text in them say that names were not
looked for.

It is not access control. An agent can test a value with `WHERE`, and the audit
log holds the real SQL. For a column it must not read, use an
[account that cannot](https://github.com/createdbyadham/LiteDB/blob/main/docs/least-privilege.md#columns-it-may-not-read).

### What it does not do

Without the app, LiteDB cannot make your MCP client ask you. A client that has
allowlisted `execute_approved` has turned its prompt off, and this server has
no way to know. What it guarantees then is narrower and still worth having: the
write was classified, its impact was measured and reported before anything ran,
what runs is byte-for-byte what was previewed, and all of it is in the audit
log either way.

The window's approval is not a sandbox. The request and the answer are files in
your own profile; an agent that can run shell commands as you could write the
answer itself, or skip LiteDB and open the database directly. It stops an agent
that works through LiteDB's tools, including clients that run them without
asking.

The database account holds either way, for every statement sent as it. Give
the agent one that can do only what its task needs:
[Least privilege for agents](https://github.com/createdbyadham/LiteDB/blob/main/docs/least-privilege.md).

The audit log is append-only as a property of the API, not of the file. It
sits in your own app-data directory and you can edit it. It is a record for
its owner, not tamper-evident storage for a third party. It holds SQL
verbatim, which means literal values, that is the point, and it is why the
file never leaves the machine.

## The audit log is shared with the desktop app

By default this server appends to the same file LiteDB writes:

- Windows, `%LOCALAPPDATA%\com.adhamehab.litedb\audit\sql-audit.jsonl`
- macOS, `~/Library/Application Support/com.adhamehab.litedb/audit/sql-audit.jsonl`
- Linux, `~/.local/share/com.adhamehab.litedb/audit/sql-audit.jsonl`

So a statement an agent ran over MCP shows up in the app's audit view next to
the ones you ran yourself. A proposal is logged when it is made, not only when
it is approved, a write an agent suggested and never came back for still
leaves a trace:

```
2026-09-11T08:27:22.396Z · ai · pending/not-run · ~3 rows predicted
    DROP TABLE customers
2026-09-11T08:27:22.390Z · ai · approved/ok · 2 rows
    DELETE FROM orders WHERE status = 'shipped'
```

Point `LITEDB_AUDIT_PATH` somewhere else if you would rather keep them apart.

## Development

```bash
npm run mcp:selftest   # no model, no API key, no network
npm run mcp:mcpb       # the Claude Desktop extension
npm run typecheck:mcp
npm run mcp:build      # bundles to mcp/dist/index.js
```

The self-test asserts outcomes rather than calls, after a `query` that
previews a `DELETE`, it reopens the database on its own connection and checks
the rows are still there. Every piece of the guarantee can degrade silently,
leaving a server that still answers questions correctly and guards nothing.

## Licence

MIT, same as LiteDB.
