# Least privilege for agents

LiteDB reads an agent's SQL before it runs: it classifies each statement, holds
a write until you approve it, and saves what the write changes for Undo. The
database checks every statement too, against the account it runs as, whichever
program sent it. Give an agent an account that can do only what its task needs,
and on a production database, have both.

## Which account the agent uses

`LiteDB --mcp` runs an agent's queries on the connection on screen, signed in
as that connection's user. To give the agent an account of its own, save a
second connection to the same database that signs in with it, and have that
one on screen while the agent works.

LiteDB knows a connection by its host, port and database, not by its user.
Yours and the agent's share one mode, one audit history and Undo, and only one
of them is open at a time: opening one while the other is open switches to the
other. Close yours, then open the agent's. While it is open, what you do in
the window runs as the agent's account too.

`litedb-mcp`, run alongside the app, follows the same connection and signs in
as its user too. For Postgres and MySQL that needs **Let litedb-mcp sign in to
Postgres and MySQL** in Settings → Agents, which writes the password to
`mcp-handoff.json` in plaintext while you are connected
([where, and when it is deleted](connect-an-agent.md)). With the agent's
connection on screen, that is the agent's password, not yours.

Given `LITEDB_DATABASE_URL`, `litedb-mcp` signs in as the user in it instead,
so the window can stay signed in as you. It is read-only unless
`LITEDB_POLICY` says otherwise, and the LiteDB window does not ask before its
writes, even while it is open: the MCP host's own prompt is the only check
([what that leaves](../mcp/README.md#what-it-does-not-do)).

## PostgreSQL

`shop` is the database, and `shop_owner` the role that owns it and its tables,
usually the one your migrations run as. Run these as a superuser, or as a role
that can create roles and is a member of `shop_owner`. Put a long random
password in place of each `change-me`.

### A role that only reads

```sql
CREATE ROLE agent_read LOGIN PASSWORD 'change-me';
GRANT CONNECT ON DATABASE shop TO agent_read;
GRANT USAGE ON SCHEMA public TO agent_read;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO agent_read;
ALTER DEFAULT PRIVILEGES FOR ROLE shop_owner IN SCHEMA public
  GRANT SELECT ON TABLES TO agent_read;
ALTER ROLE agent_read SET statement_timeout = '30s';
ALTER ROLE agent_read SET default_transaction_read_only = on;
```

- `SELECT ON ALL TABLES` covers the tables there now. `ALTER DEFAULT
  PRIVILEGES` covers the ones `shop_owner` makes later, and only those, so name
  the role that makes them. Repeat the schema lines for each schema the agent
  reads.
- Every role may connect to a database until you revoke CONNECT from PUBLIC.
  The grant keeps this one working when you do.
- `statement_timeout` cancels a statement that runs longer than 30 seconds,
  with `canceling statement due to statement timeout`.
- `default_transaction_read_only` makes every transaction read-only unless it
  asks otherwise. LiteDB looks for it when it connects, says the server only
  accepts reads, and opens the database in Read-only, unless you chose a mode
  for that database before.

Both settings apply to sessions that start after you set them, so reconnect in
LiteDB. They are defaults, which a session can change with `SET`, so the grants
are what hold. LiteDB counts an agent's `SET` as a session change: it waits for
approval like a write, and Read-only refuses it.

### A role that writes chosen tables

```sql
CREATE ROLE agent_write LOGIN PASSWORD 'change-me';
GRANT CONNECT ON DATABASE shop TO agent_write;
GRANT USAGE ON SCHEMA public TO agent_write;
GRANT SELECT, INSERT, UPDATE, DELETE ON orders, order_items TO agent_write;
GRANT USAGE ON SEQUENCE orders_id_seq TO agent_write;
ALTER ROLE agent_write SET statement_timeout = '30s';
```

An INSERT into a `serial` column takes the next value of its sequence, which
needs USAGE on it; an identity column needs nothing more. To let the role read
what `agent_read` reads as well, add `GRANT agent_read TO agent_write`.
Settings made with `ALTER ROLE` do not pass to members, so it can still write.

What it does not get matters as much:

- **No TRUNCATE.** Postgres grants it apart from DELETE, and `GRANT ALL`
  includes it, so do not use `GRANT ALL`.
- **No CREATE on the schema**, so it makes no tables. Since Postgres 15 only the
  database owner has it on `public`, but a database upgraded or restored from
  an older version may still give it to every role, until you run
  `REVOKE CREATE ON SCHEMA public FROM PUBLIC`.
- **Not the owner.** The owner of a table, and every member of the owning role,
  can ALTER, DROP and TRUNCATE it whatever was granted. Do not make the agent's
  role the owner, or a member of `shop_owner`.

### Columns it may not read

A table grant covers every column. To keep `email` and `password_hash` out of
reach, take the table grant back and grant the columns the agent needs:

```sql
REVOKE SELECT ON users FROM agent_read;
GRANT SELECT (id, name, country, created_at) ON users TO agent_read;
```

`SELECT id, name FROM users` still runs. `SELECT *`, or any query that names
`email` or `password_hash`, is refused, and so is a column added later until
you grant it. Postgres shows every role the names of all columns, so the agent
can see that `password_hash` exists, but not what it holds. Keep column limits
to tables the agent only reads ([why](#what-litedb-needs-from-a-role-that-writes)).

### Check it

Sign in as each role and try what it should not do:

| As | Statement | Postgres says |
| --- | --- | --- |
| `agent_read` | `DELETE FROM orders WHERE id = 1` | `cannot execute DELETE in a read-only transaction` |
| `agent_read` | `SELECT * FROM users` | `permission denied for table users` |
| `agent_write` | `UPDATE products SET price = 0 WHERE id = 1` | `permission denied for table products` |
| `agent_write` | `TRUNCATE orders` | `permission denied for table orders` |
| `agent_write` | `DROP TABLE orders` | `must be owner of table orders` |
| `agent_write` | `CREATE TABLE notes (id int)` | `permission denied for schema public` |

## MySQL and MariaDB

Run these as an administrator, with `shop` as the database:

```sql
CREATE USER 'agent_read'@'%' IDENTIFIED BY 'change-me';
GRANT SELECT ON shop.* TO 'agent_read'@'%';

CREATE USER 'agent_write'@'%' IDENTIFIED BY 'change-me';
GRANT SELECT, INSERT, UPDATE, DELETE ON shop.orders TO 'agent_write'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE ON shop.order_items TO 'agent_write'@'%';
```

`'%'` lets the account sign in from any host; where you can, name the host
LiteDB connects from instead. `shop.*` covers every table in `shop`, including
tables made later.

Leave out DROP, ALTER, CREATE, INDEX and GRANT OPTION, and do not use
`GRANT ALL`. Without DROP the writer cannot TRUNCATE either: MySQL and MariaDB
ask for DROP to run it. `SHOW GRANTS FOR 'agent_write'@'%'` lists what an
account holds.

### Columns it may not read

A grant on `shop.*` covers every column of every table, and no column can be
taken out of it. Grant SELECT table by table instead, with a column list where
it matters:

```sql
REVOKE SELECT ON shop.* FROM 'agent_read'@'%';
GRANT SELECT ON shop.orders TO 'agent_read'@'%';
GRANT SELECT ON shop.order_items TO 'agent_read'@'%';
GRANT SELECT ON shop.products TO 'agent_read'@'%';
GRANT SELECT (id, name, country, created_at) ON shop.users TO 'agent_read'@'%';
```

MySQL and MariaDB also leave `email` and `password_hash` out of what the
account can list. A table made later is out of reach too, until you grant it.
As on Postgres, keep column limits to tables the agent only reads.

### A time limit

MySQL has no statement time limit per account. `max_execution_time`, in
milliseconds, stops a SELECT that runs longer, for every account on the server,
and does not stop UPDATE or DELETE. Set it if nothing else on the server needs
longer reads:

```sql
SET PERSIST max_execution_time = 30000;
```

MariaDB has no `max_execution_time`. Its `max_statement_time`, in seconds,
stops writes as well as reads, and can be set for one account with
`MAX_STATEMENT_TIME` in `ALTER USER`. As on Postgres, a session can change
either with `SET`.

### Check it

Each of these is refused with `... command denied to user ...`:

| As | Statement | Error |
| --- | --- | --- |
| `agent_read` | `DELETE FROM orders WHERE id = 1` | `DELETE command denied` |
| `agent_read` | `SELECT * FROM users` | `SELECT command denied` |
| `agent_write` | `UPDATE products SET price = 0 WHERE id = 1` | `UPDATE command denied` |
| `agent_write` | `TRUNCATE orders` | `DROP command denied` |
| `agent_write` | `ALTER TABLE orders ADD COLUMN note text` | `ALTER command denied` |

## SQL Server

Run these as an administrator, with `shop` as the database:

```sql
USE shop;

CREATE LOGIN agent_read WITH PASSWORD = 'Change-me-1';
CREATE USER agent_read FOR LOGIN agent_read;
GRANT SELECT ON SCHEMA::dbo TO agent_read;

CREATE LOGIN agent_write WITH PASSWORD = 'Change-me-1';
CREATE USER agent_write FOR LOGIN agent_write;
GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.orders TO agent_write;
GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.order_items TO agent_write;
```

`SCHEMA::dbo` covers every table in `dbo`, including tables made later. Keep
both accounts out of the fixed roles, `db_owner` and `db_datawriter` most of
all. TRUNCATE needs ALTER on the table, so the writer cannot do that either.

SQL Server has no read-only session, so LiteDB alone checks that an agent's
read is a plain `SELECT`. An account that can only read is the server's own
answer to that.

### Columns it may not read

A column can be denied on top of the grant, and the denial wins:

```sql
DENY SELECT ON dbo.users (email, password_hash) TO agent_read;
```

`SELECT id, name FROM users` still runs, and `SELECT *` is refused. As on
Postgres, keep column limits to tables the agent only reads.

### Check it

| As | Statement | SQL Server says |
| --- | --- | --- |
| `agent_read` | `DELETE FROM orders WHERE id = 1` | `The DELETE permission was denied on the object 'orders'` |
| `agent_read` | `SELECT * FROM users` | `The SELECT permission was denied on the column 'email'` |
| `agent_write` | `UPDATE products SET price = 0 WHERE id = 1` | `The SELECT permission was denied on the object 'products'` |
| `agent_write` | `TRUNCATE TABLE orders` | `Cannot find the object "orders" because it does not exist or you do not have permissions` |
| `agent_write` | `CREATE TABLE notes (id int)` | `CREATE TABLE permission denied in database 'shop'` |

## Oracle

A user in Oracle is also a schema. Run these as an administrator, with `shop`
as the user that owns the tables:

```sql
CREATE USER agent_read IDENTIFIED BY "Change-me-1";
GRANT CREATE SESSION TO agent_read;
GRANT READ ON shop.orders TO agent_read;
GRANT READ ON shop.order_items TO agent_read;
GRANT READ ON shop.products TO agent_read;

CREATE USER agent_write IDENTIFIED BY "Change-me-1";
GRANT CREATE SESSION TO agent_write;
GRANT SELECT, INSERT, UPDATE, DELETE ON shop.orders TO agent_write;
GRANT SELECT, INSERT, UPDATE, DELETE ON shop.order_items TO agent_write;
```

READ is SELECT without the right to lock rows. The agent writes `shop.orders`,
with the schema, since its own schema is empty. Do not grant the roles `DBA`,
`RESOURCE` or `DB_DEVELOPER_ROLE`, or any privilege with `ANY` in its name.

### Columns it may not read

Oracle has no SELECT or READ for single columns. Give the agent a view instead
of the table:

```sql
CREATE VIEW shop.users_public AS SELECT id, name, country, created_at FROM shop.users;
GRANT READ ON shop.users_public TO agent_read;
```

### Check it

| As | Statement | Oracle says |
| --- | --- | --- |
| `agent_read` | `DELETE FROM shop.orders WHERE id = 1` | `missing DELETE privilege` or `insufficient privileges` |
| `agent_read` | `SELECT * FROM shop.users` | `table or view ... does not exist` |
| `agent_write` | `UPDATE shop.products SET price = 0 WHERE id = 1` | `table or view ... does not exist` |
| `agent_write` | `TRUNCATE TABLE shop.orders` | `insufficient privileges` |
| `agent_write` | `CREATE TABLE notes (id INT)` | `insufficient privileges` |

## SQLite

SQLite has no accounts. Whoever can open the file can change anything in it,
so the limits are LiteDB's and the file system's.

- **An agent that only reads:** set the connection to **Read-only** in the
  status bar. The agent's tools then reach the file only through connections
  SQLite opened read-only. `litedb-mcp` given `LITEDB_SQLITE_PATH` is
  read-only unless `LITEDB_POLICY` says otherwise.
- **An agent that writes:** let it work on a copy, opened in LiteDB in place
  of the original. `VACUUM INTO` writes a consistent copy to a new file, even
  while another program has the database open:

  ```sql
  VACUUM INTO '/path/to/shop-agent.db';
  ```

- **File permissions:** take away write permission (`chmod a-w shop.db` on
  macOS and Linux, `attrib +R shop.db` on Windows) and SQLite refuses every
  write with `attempt to write a readonly database`. LiteDB opens such a file
  read-only and says so. Your own account can make it writable again, and so
  can an agent that runs shell commands as you.

## The account and LiteDB together

They stop different mistakes.

- **LiteDB** reads each statement before it runs, shows how many rows a write
  changes and which ones, waits for **Approve**, and saves what it changes for
  Undo. It checks only what is sent through it, and two settings let writes run
  without it asking:
  [small changes](connect-an-agent.md#letting-an-agent-work-on-its-own), and
  *Ask in LiteDB* turned off.
- **The account** is checked by the database on every statement sent as it,
  whatever sent it. Inside what it may do, it cannot tell a careful UPDATE from
  a careless one, shows you nothing, and keeps nothing to undo.

The same goes for columns. [Masking](mcp.md#personal-data) changes what an
agent is shown, and a column grant decides what it can read. Use a grant for a
column it must never see, and masking for the ones it has to work with.

On a production database, have both. The production tag belongs to a saved
connection, so tag the agent's connection too: it then opens in Read-only, for
you and for the agent, and small changes without asking stay off. Sign it in
as a role that only reads, and when the agent has to write there, as one that
writes only the tables its task needs.

### What LiteDB needs from a role that writes

To show you the rows a write changes and keep them for
[Undo](write-safety.md#undo), LiteDB reads, as the account the write runs as,
every table the write could change: the ones it names, and the ones their
foreign keys cascade to or their triggers write. So give a role that writes
SELECT on every column of those tables. With less:

- **A table it can read only in part** makes the write fail, with `permission
  denied` on Postgres. On MySQL and MariaDB it fails with `SELECT command
  denied` when the role holds a privilege on the whole table, such as INSERT
  or DELETE. When the role holds only column privileges there, Undo saves only
  the columns it can read and puts rows back without the others, and nothing
  says so. A column denied on SQL Server is left out the same way.
- **A table it cannot read at all** lets the write run without Undo, and
  LiteDB says why. But MySQL and MariaDB do not show a role a table it holds
  no privilege on, so a cascade into one is left out of Undo, and nothing says
  so.
- **Triggers.** On MySQL and MariaDB a role sees what a table's triggers do
  only with the TRIGGER privilege on that table, which also lets it drop them.
  Without it, Undo leaves out what they write to other tables, and nothing says
  so. On Postgres every role sees them. On SQL Server and Oracle an account
  sees that a trigger is there, but not its code, and LiteDB says that Undo
  leaves out what it writes elsewhere. On SQL Server,
  `GRANT VIEW DEFINITION ON dbo.orders TO agent_write` lets it read the code,
  and it still needs SELECT on the table the trigger writes to.

Undo runs as the account the window is signed in as, so that account needs
INSERT, UPDATE and DELETE on each table the change reached. On Postgres, Undo
also switches a table's triggers off while its rows go back, which only the
table's owner may do, and the same on SQL Server, which takes ALTER on the
table. Undo such a change signed in as the owner: the audit
history follows the database, not the account, so the change is there.
