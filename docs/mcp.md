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
follows the window, for SQLite, Postgres and MySQL (not SQL Server and Oracle,
which only `LiteDB --mcp` serves), through `mcp-handoff.json`. For Postgres and MySQL that needs **Let litedb-mcp sign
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
server writes, so `SELECT ... INTO` is held by the classifier. Oracle reads in a
read-only transaction. SQL Server has none, so there the app's driver checks
again, apart from the classifier, that a statement is a plain `SELECT`, and rolls
its transaction back whatever it did. A statement that beats the parser still meets
`cannot execute UPDATE in a read-only transaction`. Below all of it, the
database checks every statement, writes included, against the account it runs
as: [Least privilege for agents](least-privilege.md).

Semantic search embeds your query text with MiniLM or BGE **in the server
process**, so searching a pgvector column by meaning sends nothing to an
embedding API. And the server writes to the same audit log the desktop app
reads: run something over MCP, open LiteDB, and it is there in the Audit tab
next to your own statements.

## Personal data

An agent reads rows, and its host sends them to a model. **Mask personal data
from agents** in Settings → Agents, set per connection, changes what it reads:

```
> query({ sql: "SELECT id, name, email, plan FROM customers LIMIT 2" })

id  name      email      plan
--  --------  ---------  ----
1   <name_1>  <email_1>  free
2   <name_2>  <email_2>  pro
```

The same value is always the same placeholder while the agent is connected, so
it can match, count and group. It writes `WHERE email = '<email_1>'` and LiteDB
puts the real value in before the statement runs. Your approval shows the real
values. Rows, sample values, errors, previews and audit entries all go through
the same masking. Counts, comparisons and other checks on a masked column come
back as they are, so an agent can tell you that every email matches its name
without seeing either. When you need the values themselves, it gives you the
query to run in LiteDB.

- **Off to start with, on for production.** A connection tagged production has
  it on from the start. Both can be changed.
- **Your choices always apply.** A column set to **Always mask** or **Hide** in
  the table view is kept from agents even with the switch off. A hidden one
  reads `[hidden]`, also when a query renames it, wraps it in a function or
  passes it through a `WITH`.
- **What decides.** What a column is called, what a value looks like (emails,
  cards, IBANs and keys are checked, phone numbers by numbering plan), and a
  15 MB model on your computer for names in free text, unless you turn that off
  in Settings → AI provider. It misses some names and now and then masks an
  order number.

**It is not access control.** An agent can still ask
`WHERE email LIKE 'a%'` and learn from how many rows come back, and a view that
gives a hidden column another name needs its own choice. To keep a column out of
reach, give the agent an account that cannot read it:
[Least privilege for agents](least-privilege.md#columns-it-may-not-read).

In `litedb-mcp`, masking needs 0.4.0 or later. It follows the app's setting, and
`LITEDB_MASK=on` turns it on without the app. An older version refuses a
connection that has something to mask.

## Claude Desktop extension

`npm run mcp:mcpb` builds `mcp/dist-mcpb/litedb.mcpb`, the `litedb-mcp` package
with everything it needs in one file, to install from Claude Desktop's
Settings → Extensions. It follows the LiteDB window, or uses the SQLite file or
URL given in its settings. Every GitHub release has it attached as
`litedb.mcpb`.
