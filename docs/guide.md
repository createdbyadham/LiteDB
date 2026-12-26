# User guide

## Connecting

- **SQLite:** *Open file*, drop a file anywhere on the home screen, or *New
  SQLite database* for an empty one. The file is read and written in place
  (rusqlite), so a multi-gigabyte database opens as fast as a small one and
  shares the file with your app or an agent through SQLite's own locking.
  Writes from another program show up in the grid on their own.
- **PostgreSQL:** *Connect to Postgres*, or paste a `postgres://` URL anywhere
  on the home screen to fill the form. Give it a name and a colour, tag it
  production if it is, choose the SSL mode (off to verify-full, with your CA),
  and turn on *Connect through SSH* for a database behind a bastion (a key, a
  password or your SSH agent). *Test* checks it without saving. Every schema
  the role can see is listed, Supabase's `auth` and `storage` included.
- **MySQL and MariaDB:** choose MySQL in the same form, or paste a `mysql://` or
  `mariadb://` URL. SSL and SSH work as for Postgres. MySQL commits CREATE, ALTER,
  DROP and the like by itself, so a script holding one cannot run as all or
  nothing: turn Transaction off for it.
- **SQL Server and Azure SQL:** choose SQL Server in the same form, or paste a
  `mssql://` URL, a `Server=...;Database=...` string or a `jdbc:sqlserver:` one.
  For a named instance, such as `SQLEXPRESS`, fill in *Instance* in place of the
  port. Leave *Username* blank on Windows to sign in as your Windows account.
  Microsoft Entra ID sign-in is not supported yet.
- **Oracle:** choose Oracle, or paste an `oracle://` URL, `user/password@host/service`
  as for SQL*Plus, or a `jdbc:oracle:thin:` string. The database is a service name
  or a SID. No Oracle client is needed. SSL needs a port the server has set up
  for it, and wallets are not supported yet. Like MySQL, Oracle commits CREATE, ALTER and DROP by
  itself, so turn Transaction off for a script with one.
- **CSV, Excel and JSON files:** *Open file* or drop it, as for SQLite. A
  `.csv`, `.tsv`, `.xlsx`, `.xls`, `.ods`, `.json` or `.jsonl` file opens like
  a database: a table per file, sheet or JSON array, with column types read
  from the data. It is a read-only copy of the file as it is at that moment;
  open it again to see later changes. To edit it, choose **Save as SQLite
  database…** in the table editor or the command palette: every table goes to
  a new SQLite file with the same columns and types, and that file opens in its
  own tab, editable. The original file is never changed, and the save never
  replaces a file that already exists.

Saved connections reopen with one click, each with its name and colour.
Passwords and SSH passphrases go to the OS keychain, only if you ask. Several
databases can be open at once, each a tab in the title bar; switching does not
reconnect, and `+` goes back to the list.

### Supabase

Paste the connection string from the project's Connect panel and type the
password (the panel shows `[YOUR-PASSWORD]` in its place). Prefer the Session
pooler string (port 5432) for a desktop app. The direct connection
(`db.<ref>.supabase.co`) is IPv6-only unless the project has the IPv4 add-on.
The Transaction pooler (port 6543) works, but `SET` and temporary tables do not
last between runs, and Cancel can only stop waiting, not stop the server.

### Production

A connection tagged production opens read-only, for you and for any agent
following the app, and turns the title bar red while it is on screen. Leaving
read-only asks first. The modes are described in
[Write safety](write-safety.md#four-modes-remembered-per-connection).

## Browsing and editing

- Pick a table in the sidebar. In Postgres, the picker above it chooses the
  schema. `Ctrl/Cmd+P` jumps to any table, connection or action, and
  `Ctrl/Cmd+,` opens Settings.
- Search, sort, and **Filter** by any column. A foreign-key value has an arrow
  that opens the row it points at; right-click a row for *Referenced by*.
- Double-click a cell to edit it (`Enter` saves, `Esc` cancels), or right-click
  for the whole row, *Set to NULL*, *Duplicate* and *Delete*. JSON opens in a
  viewer you can edit.
- **Insert row** fills in defaults and generated keys for you. **Import** loads
  a CSV into a new table with inferred column types, or into an existing one
  with columns matched by name, in one transaction.
- Copy cells with `Ctrl/Cmd+C`, or ticked rows as TSV, CSV, JSON, INSERT
  statements or Markdown. **Export** saves a table or a result as CSV, Excel,
  JSON or INSERT statements.

Edits in the grid follow the connection's safety mode: in read-only they are
refused. A row is named by its whole primary key, composite or not. A
table without one is named by its rowid in SQLite and the row's physical
address in Postgres, SQL Server and Oracle; in MySQL it is edited in the SQL
editor. Saving writes only the cells you
changed, and only while they still hold what you saw: if someone else changed
one since, nothing is saved and the grid shows their value. Every change goes in the audit log, and **Undo** there puts it back
([what Undo covers](write-safety.md#undo)).

## The SQL editor

1. Write SQL. Autocomplete offers the columns of the tables your query reads,
   before you type `table.`; a name two of them share comes qualified, as
   `o.id`.
2. `Ctrl/Cmd+Enter` runs the statement under the cursor, or the selection.
   `Shift+Ctrl/Cmd+Enter` or `F5` runs every statement in the tab.
   - Reads run immediately. Anything that changes the database opens an
     approval dialog first, showing how many rows each statement will affect
     (see [Write safety](write-safety.md)). Switch the connection to
     **Unrestricted** in the status bar to skip the prompt for statements you
     typed yourself.
   - With **Transaction** on, a script runs all or nothing. A `BEGIN` you type
     yourself stays open until you commit; the editor shows it and offers
     *Commit* and *Roll back*.
   - Results stop at the row limit in the toolbar (1,000 by default).
     **Cancel** stops a query that runs too long. Errors underline the
     statement (and, in Postgres, the exact spot).
3. **Ask AI** (`Ctrl/Cmd+K`) opens [Text to SQL](text-to-sql.md): describe what
   you want, and the SQL goes in after the statement you are on, selected,
   ready to run. **Explain** describes the statement under the cursor and its
   plan (plain `EXPLAIN`, so nothing runs). A failed query offers **Explain**
   and **Fix with AI**.
4. **Inline suggestions** (Settings → AI provider, off by default): pause
   while typing and the model's continuation appears in grey after the cursor.
   `Tab` accepts it, `Esc` dismisses it, and typing its next characters keeps
   the rest. They wait while the column popup is open.
   - Each pause sends the statement you are writing, your table names and the
     columns of the tables it reads to the provider, capped to a few hundred
     tokens. A connection tagged production never sends anything.
   - On Ollama the request is fill-in-the-middle, with the text after the
     cursor sent separately. A FIM-trained model such as `qwen2.5-coder:1.5b`
     completes best and fastest; set it as the model for suggestions to keep a
     larger model for Text to SQL. Models that refuse fill-in-the-middle, and
     the other providers, are asked through chat.
   - Accepting a suggestion marks the statement you were typing as AI-written,
     as Text to SQL output is, so its writes ask first even in
     **Unrestricted**.
5. Tabs keep their text across restarts. The panel on the right has
   **History**, **Saved** scripts and the **Audit** log, where every change
   has its **Undo**.

## Ask Star

**Ask Star** in the header opens a chat beside your tables. Ask in plain words.
Star runs read-only queries, up to 8 for a question and 50 rows each, and
answers. Open the queries under an answer to see each one with its rows, and
check it.

- **Charts.** A number for each month, or for each of up to 12 names, also
  comes as a chart. With several numbers, choose which one to see. It is drawn
  on your computer from the rows the query returned.
- **Changes.** Ask for a change and Star writes the statement. **Review and
  run** shows how many rows it changes and which, and runs it when you agree.
  **Undo** is then under the statement, and the change is in the audit log,
  like any other. Star never runs one on its own, and a read-only connection
  has no such button.
- **What leaves your computer.** With a hosted provider, Star asks once for
  each connection before it sends data. Names, emails, phone numbers, keys and
  ID numbers go as stand-ins such as `<email_1>`, and the answer you read has
  the real values. **What Star sent** shows the last request as the provider
  got it. That catches most personal data, not all of it: names in scripts
  other than Latin and postcodes are often missed. A column's menu in the
  table view sets it to **Always mask**, **Hide** or **Never mask**.
- Star is off on a connection tagged production. The conversation stays in
  memory and is gone when the connection closes.

## Schema diagram

**Schema** draws the database as an entity relationship diagram:
tables you can drag and zoom, with lines from each foreign key to the key it
references, and markers for primary keys, foreign keys and unique columns.
**Auto-layout** arranges the tables to keep lines from crossing, and the
diagram exports as PNG or SVG for documentation.

## Vector search

On Postgres with the pgvector extension, **Vector search** finds rows by
meaning:

- **By row:** rows similar to one you pick.
- **By text:** type a sentence and it is embedded with a local model
  (`all-MiniLM-L6-v2`, `bge-base-en-v1.5` or `bge-large-en-v1.5`, run in the
  app with Transformers.js), so nothing is sent to an embedding API.
- **Distance:** cosine (`<=>`), L2 (`<->`) or inner product (`<#>`), with a
  bar per result showing how close it is.
