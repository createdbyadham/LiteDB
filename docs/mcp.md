# MCP server

The same [write-safety layer](write-safety.md), exposed over the Model Context
Protocol, so an agent can drive a local database through the guardrails
instead of around them. That is the reason to point an agent at LiteDB rather
than at a raw Postgres MCP server.

Setting it up, host by host: [Connect an agent](connect-an-agent.md).

## LiteDB is the server

The agent's app starts `LiteDB --mcp`, which connects to the running window,
so there is nothing else to install: no Node, no package. The agent follows
whatever you have open, with no database path or connection string in the
config and no restart when you switch databases. Its queries run on the app's own connection, so
`LiteDB --mcp` never hands a database password to the agent. While LiteDB is
closed, the agent still sees its tools, and every call says to open LiteDB.

The status-bar policy is the agent's policy. Set the connection read-only in
the UI and the next tool call is read-only. YOLO is the one exception: it maps
down to guarded, because YOLO means a human is watching this window, which is
exactly what isn't true over MCP.

Without the app (in CI, or on a machine that has never run LiteDB), the same
tools ship as [`litedb-mcp`](../mcp/README.md) on npm (Node 22.5+): set
`LITEDB_SQLITE_PATH` or `LITEDB_DATABASE_URL`. Run alongside the app, it
follows the window, for SQLite, Postgres and MySQL, through
`mcp-handoff.json`. For Postgres and MySQL that needs **Let litedb-mcp sign
in to Postgres and MySQL** in Settings → Agents, which puts the password in
that file in plaintext while you are connected;
[Connect an agent](connect-an-agent.md) says where that file is and when it
is deleted.

## Tools

Eight tools: `list_tables`, `describe_table`, `query`, `execute_approved`,
`write`, `list_vector_columns`, `semantic_search` and `audit_log`, plus a
`litedb://schema` resource.

**A write never runs on the first `query`.** That call classifies the
statement, measures its impact, and returns a preview plus a single-use token.
Running it is a second tool, `execute_approved`, which runs exactly the
previewed SQL, byte for byte. Provenance over MCP is a model by definition, so
even `unrestricted` previews; `LITEDB_POLICY=yolo` is refused at startup.

**With LiteDB open, you approve the write in LiteDB.** `execute_approved` puts
the statement in front of you in the app, with the exact row count and the rows
it deletes, changes or adds, and waits. Nothing runs until you click Approve
there, even when the agent's host runs tools without asking (Cursor with
auto-run chains both tools without a click). Decline, and the agent is told
nothing ran. Settings → Agents turns this off, leaving the host's own prompt as
the only check. What it does not stop is in
[`mcp/README.md`](../mcp/README.md#what-it-does-not-do).

**Approved writes can be undone.** What a write changes, in every table, is saved
as it runs, and Undo in the Audit tab puts them back, as for any other change:
see [Undo](write-safety.md#undo).

Underneath the classifier, the engine enforces the same boundary on its own:
SQLite opened read-only, Postgres reads inside a `BEGIN READ ONLY` that is
always rolled back, and MySQL the same with the session read-only too, since it
commits DDL outside any transaction. MySQL's read-only does not cover files the
server writes, so `SELECT ... INTO` is held by the classifier. A statement that beats the parser still meets
`cannot execute UPDATE in a read-only transaction`. Below all of it, the
database checks every statement, writes included, against the account it runs
as: [Least privilege for agents](least-privilege.md).

Semantic search embeds your query text with MiniLM or BGE **in the server
process**, so searching a pgvector column by meaning sends nothing to an
embedding API. And the server writes to the same audit log the desktop app
reads: run something over MCP, open LiteDB, and it is there in the Audit tab
next to your own statements.

## Claude Desktop extension

`npm run mcp:mcpb` builds `mcp/dist-mcpb/litedb.mcpb`, the `litedb-mcp` package
with everything it needs in one file, to install from Claude Desktop's
Settings → Extensions. It follows the LiteDB window, or uses the SQLite file or
URL given in its settings. Every GitHub release has it attached as
`litedb.mcpb`.
