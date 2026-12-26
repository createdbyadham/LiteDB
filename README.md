# LiteDB

A desktop database client for SQLite, PostgreSQL, MySQL, SQL Server and Oracle
that lets AI agents in without letting them loose. When Claude Code, Cursor or any MCP agent wants to
change your data, LiteDB shows you the statement, the exact row count and the
rows it changes, and nothing runs until you click **Approve**. An agent's
change, or your own, can be undone from the audit log.

It is also an everyday client: a real SQL editor with Text to SQL, inline
editing, saved connections, SSH tunnels and production tags.

To try it in about a minute, click **Try it on a sample shop database** on the
first screen. A guide takes you from connecting Claude Code to Undo.

<sub>Not the LiteDB embedded database for .NET, which is
[litedb-org/LiteDB](https://github.com/litedb-org/LiteDB).</sub>

<div align="center">

[![Download for macOS](https://img.shields.io/badge/macOS-Download-111111?style=for-the-badge&logo=apple)](https://github.com/createdbyadham/LiteDB/releases/tag/v2.15.1)
[![Download for Windows](https://img.shields.io/badge/Windows-Download-0078D4?style=for-the-badge&logo=windows)](https://github.com/createdbyadham/LiteDB/releases/tag/v2.15.1)
[![Download for Linux](https://img.shields.io/badge/Linux-Download-E95420?style=for-the-badge&logo=linux&logoColor=white)](https://github.com/createdbyadham/LiteDB/releases/tag/v2.15.1)

</div>

![Claude Code asks to change 13 customers; LiteDB shows the rows and waits for Approve, the audit log names the agent, and Undo puts the rows back](./docs/assets/demo.gif)

Claude Code asks to move 13 customers from FR to DE. LiteDB shows exactly which
rows and waits; after Approve, the audit log names the agent, and one click puts
the rows back. ([Video version](./docs/assets/demo.mp4).)

If this would make you trust an agent with your database, a ⭐ helps others find it.

## Install

- **macOS:** `brew install --cask createdbyadham/tap/litedb`, or download the
  [Apple silicon](https://github.com/createdbyadham/LiteDB/releases/download/v2.15.1/LiteDB_2.15.1_aarch64.dmg)
  or [Intel](https://github.com/createdbyadham/LiteDB/releases/download/v2.15.1/LiteDB_2.15.1_x64.dmg)
  .dmg. Signed and notarized by Apple.
- **Windows:** Scoop (below), `winget install AdhamEhab.LiteDB` once its winget
  listing is approved, or download the
  [installer](https://github.com/createdbyadham/LiteDB/releases/download/v2.15.1/LiteDB_2.15.1_x64-setup.exe).
  The installer is not code-signed yet, so SmartScreen may warn: choose
  **More info**, then **Run anyway**.
- **Linux:** [AppImage](https://github.com/createdbyadham/LiteDB/releases/download/v2.15.1/LiteDB_2.15.1_amd64.AppImage),
  [.deb](https://github.com/createdbyadham/LiteDB/releases/download/v2.15.1/LiteDB_2.15.1_amd64.deb)
  or [.rpm](https://github.com/createdbyadham/LiteDB/releases/download/v2.15.1/LiteDB-2.15.1-1.x86_64.rpm).

```powershell
scoop bucket add litedb https://github.com/createdbyadham/scoop-bucket
scoop install litedb/litedb
```

No account and no telemetry: [Privacy](PRIVACY.md) lists every request the app
makes and everything it keeps.

## Connect Claude Code in 30 seconds

1. Open a database in LiteDB: drop a SQLite file on the window, or paste a
   connection string for any other database.
2. Add LiteDB as an MCP server, then start a new Claude Code session:

   ```bash
   # macOS
   claude mcp add litedb --scope user -- /Applications/LiteDB.app/Contents/MacOS/LiteDB --mcp
   ```

   ```powershell
   # Windows, default install
   claude mcp add litedb --scope user -- "$env:LOCALAPPDATA\LiteDB\LiteDB.exe" --mcp
   ```

   Settings → **Agents** in LiteDB copies the exact command for your install,
   adds LiteDB to Claude Desktop in one click, and has snippets for Cursor,
   VS Code and OpenCode.
3. Ask Claude to *"delete the shipped orders"*. LiteDB shows the rows it would
   delete and waits. Click **Approve**, then **Undo** in the Audit tab to put
   them back.

More hosts, and what the agent can and cannot do: [Connect an agent](docs/connect-an-agent.md).

Without the app, the same tools run as [`litedb-mcp`](mcp/README.md) on npm,
listed in the [MCP Registry](https://registry.modelcontextprotocol.io/?q=io.github.createdbyadham/litedb)
and on [Glama](https://glama.ai/mcp/servers/createdbyadham/LiteDB).

[![LiteDB desktop MCP server](https://glama.ai/mcp/servers/createdbyadham/LiteDB/badges/score.svg)](https://glama.ai/mcp/servers/createdbyadham/LiteDB)

## What it does

**With agents**

- **Approve in the app.** An agent's write waits in the LiteDB window with the
  exact row count and the rows it changes, even when the agent's app runs tools
  without asking.
- **Undo, whoever made the change.** Agents, Text to SQL, the editor, grid
  edits, imports and new tables: what a change touches is saved before it runs,
  and Undo puts it back without overwriting anything changed since.
  [What Undo covers](docs/write-safety.md#undo).
- **Personal data masked from agents**, per connection: an agent reads
  `<email_1>`, can use it in its SQL, and you see the real value when you
  approve. [What it covers](docs/mcp.md#personal-data).
- **Audit log** of every statement a model writes and every change you make by
  hand, with who or what wrote it and who approved it.
- **Production tag**: the connection starts read-only for you and for agents,
  with a red title bar.
- **Built-in MCP server**: `LiteDB --mcp`, no Node needed. Agents follow the
  connection on screen and work through the app's own connection.
  [MCP server](docs/mcp.md), and [where your password is kept](docs/connect-an-agent.md).

**Every day**

- **SQLite** opened in place, so multi-gigabyte files open instantly, and
  **PostgreSQL** with every schema, SSL modes and SSH tunnels. Supabase works
  with its session pooler string.
- **MySQL, MariaDB, SQL Server, Azure SQL and Oracle**, with the same approval,
  Undo, SSL modes and SSH tunnels. Nothing else to install: no Oracle client, no
  ODBC driver.
- **SQL editor** with autocomplete for the columns of the tables in your query,
  run the statement under the cursor, tabs that survive a restart, history and
  saved scripts.
- **Text to SQL** (`Ctrl/Cmd+K`), **Explain** and **Fix with AI**, with OpenAI,
  Anthropic, Gemini, any OpenAI-compatible endpoint, or Ollama on your machine.
- **Ask Star** about your data in plain words. Star runs read-only queries,
  shows every one with its rows, and answers, with a chart where one helps. Ask
  for a change and you review the rows before you run it, with Undo after.
  Names, emails and other personal
  values are swapped for stand-ins on your computer before a model sees them.
  That catches most personal data, not all of it, and Star is off on a
  connection tagged production.
- **Table editor**: edit cells, insert and duplicate rows, filter, follow
  foreign keys, edit JSON, copy rows as CSV, JSON, INSERT or Markdown.
- **CSV, Excel and JSON files** open like a database, read-only, and save as a
  SQLite database to edit. CSV also imports into a table.
- **Schema diagram** with auto-layout, exported as PNG or SVG.
- **pgvector semantic search** with local embedding models.

The full tour: [User guide](docs/guide.md).

## Measured, not asserted

The Text-to-SQL agent ships with a public benchmark: 109 cases scored by
execution accuracy, with a held-out split written after the prompt work and
never tuned against. `qwen2.5-coder:7b`, running locally on a 6 GB laptop GPU,
on SQLite:

| | Overall | Held-out |
| --- | ---: | ---: |
| Schema context + execution-guided repair | 77.3% | 67.6% |
| \+ retrieved few-shot exemplars | **85.6%** | **76.5%** |

On a second schema it never saw, it scores 91.7%. Every number reruns with
`npm run eval -- --provider ollama`; the method and all six experiments,
including the two that were rejected, are in [`evals/README.md`](evals/README.md).

85.6% is good for a 7B model on reads, which are the easy case. That is why
generated SQL never runs unattended: see [Write safety](docs/write-safety.md).

**Ask Star** has its own: 48 hard questions over a clinic database of 28 tables
and 92,000 rows, each asked three times. Half were sealed, their answers unread
while Star was being improved. On that half, right answers out of 72:

| | Before | After |
| --- | ---: | ---: |
| `qwen4-35b-a3b` | 62 (86.1%) | **69 (95.8%)** |
| `qwen3.8-27b` | 63 (87.5%) | **69 (95.8%)** |

No patient or staff name, email, phone number or record number was in any of
the 1,078 requests sent for the two halves. Most of the misses were wrong
answers stated as plainly as the right ones, which is why every answer shows
its queries. 24 questions is a small set: the [method, the intervals and what
they do not show](evals/README.md#hard-questions) are written down too.

## Compared honestly

LiteDB is a desktop client for SQLite, Postgres, MySQL, SQL Server and Oracle
with an agent and a write-safety layer. It is not a replacement for a general DBA workbench.
Checked in December 2026. If a mark in another column is wrong or out of date,
please open an issue.

| | LiteDB | Tabularis | TablePlus | Beekeeper Studio | DBeaver |
| --- | :---: | :---: | :---: | :---: | :---: |
| SQLite + PostgreSQL | ✓ | ✓ | ✓ | ✓ | ✓ |
| MySQL / MariaDB | ✓ | ✓ | ✓ | ✓ | ✓ |
| SQL Server | ✓ | plugins | ✓ | ✓ | ✓ |
| Oracle | ✓ | plugins | ✓ | paid | ✓ |
| Databases beyond these | ✗ | plugins | ✓ | ✓ | ✓ |
| SSH tunnel / jump host | ✓ | ✓ | ✓ | ✓ | ✓ |
| ERD | ✓ | ✓ | ✓ | paid | ✓ |
| SQL notebooks | ✗ | ✓ | ✗ | ✗ | ✗ |
| Text to SQL (local or cloud) | ✓ | ✓ | ✓ | paid | ✓ |
| Write safety (classify, approve, audit) | ✓ | ✓ | partial | read-only mode | partial |
| MCP server for agents | ✓ | ✓ | macOS only | ✗ | PRO 26.3 |
| An agent's write waits for Approve | ✓ | ✓ | macOS only | ✗ | unclear |
| Approval shows the row count and the rows it changes | ✓ | plan only | ✗ | ✗ | ✗ |
| Write held to the approved row count as it runs | ✓ | ✗ | ✗ | ✗ | ✗ |
| Undo a change after it ran, from the audit log | ✓ | ✗ | ✗ | ✗ | ✗ |
| pgvector semantic search in the app | ✓ | ✗ | ✗ | ✗ | ✗ |
| JDBC / every obscure driver | ✗ | ✗ | ✗ | ✗ | ✓ |
| Native polish / years of query UX | ✗ | ✗ | ✓ | ✗ | ✗ |
| Free and open source | ✓ | ✓ | ✗ | Community edition | Community edition |

The loss that matters in practice is **five dialects**. If you need another
one, use those tools. Use this one when a model is allowed near the
database, when production should be hard to change by accident, or when
pgvector is the point.

**Tabularis** is the closest: an open-source Tauri client whose MCP server
also classifies an agent's SQL, has a read-only mode, and holds writes for
approval with the SQL and its query plan. It has more drivers through
plugins, and SQL notebooks, and its editor can preview a sample of the rows a
PostgreSQL write would hit. What LiteDB adds is an approval with the exact
count and the rows a write changes, a write held to that count as it runs,
and Undo after it ran.
**TablePlus** on macOS has a built-in MCP server. Its tokens can be
read-only, an Activity window logs each request, and by default an agent's
write waits on a sheet that shows its SQL.
**DBeaver PRO** (Lite, Enterprise and Ultimate) runs a local MCP server from
26.3, turned on per connection. Its docs do not say whether an outside
agent's write waits for a person.

## Docs

- [User guide](docs/guide.md): connecting, the table editor, the SQL editor,
  files, the schema diagram, vector search
- [Write safety](docs/write-safety.md): how statements are classified, the
  four modes, approval, the audit log and Undo
- [Connect an agent](docs/connect-an-agent.md) and the [MCP server](docs/mcp.md)
- [Least privilege for agents](docs/least-privilege.md): database accounts
  that only read or write chosen tables, column and time limits, and SQLite
  files
- [Text to SQL](docs/text-to-sql.md) and its [benchmark](evals/README.md)
- [Privacy](PRIVACY.md): every request the app makes, and what it keeps on your
  machine
- [Architecture](docs/architecture.md), [Contributing](CONTRIBUTING.md),
  [Roadmap](ROADMAP.md), [Changelog](CHANGELOG.md)

## Build from source

Node.js 22.5 or later, and Rust stable:

```bash
git clone https://github.com/createdbyadham/LiteDB
cd LiteDB
npm install
npm run tauri dev
```

[CONTRIBUTING.md](CONTRIBUTING.md) lists the tests and how to open a pull
request. Issues labelled
[good first issue](https://github.com/createdbyadham/LiteDB/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)
are small and each a tour of one part of the code.

## License

MIT. See [LICENSE](LICENSE).
