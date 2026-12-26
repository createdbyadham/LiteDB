# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **The query history shows how long ago each of today's queries ran**, such as "5 minutes ago" or "3 hours ago". Queries from earlier days keep their time of day under their day heading.

## [2.16.0] - 2026-12-26

### Added

- **SQL Server and Oracle.** Choose either in the connection form, or paste the connection string you have: a URL, `Server=...;Database=...`, JDBC, or `user/password@host/service`. Azure SQL, named instances, Windows sign-in, SIDs and SYSDBA are there too, with SSL and SSH tunnels. Nothing else to install: no Oracle client and no ODBC driver. They work as the other databases do: the grid, the SQL editor with plans, the structure editor, import and export, scripts with `GO` or `/`, Text to SQL, Ask Star and masking. A change is counted and shown before it runs, and can be undone, created and dropped tables included. T-SQL and PL/SQL have readers of their own, so a `DELETE` right after a `SELECT` with no `;` between them, or inside a block, is seen for what it is. Tested on SQL Server 2022 and Oracle 26ai.
- **Agents on SQL Server and Oracle**, through `LiteDB --mcp`. The npm package `litedb-mcp` has no driver for them, and says to use the app instead.
- [Least privilege for agents](docs/least-privilege.md) has the accounts to make on both.

### Changed

- **Scripts of many writes are much faster**, both the check before you approve and the run, on all five databases. LiteDB asked the database about each statement one question at a time, more than 3,000 of them for a script of 150 `UPDATE`s. It now asks many at once and reads the tables, keys and triggers once for the whole script instead of before every statement. On Postgres, MySQL, SQL Server and Oracle someone else can change those while your script runs. LiteDB looks again before it commits, and if a table you write to has changed, it rolls the script back and runs it again, so every statement can still be undone. That needs Transaction to be on.
- **The first screen shows each database's own icon**, on the cards to connect and in the list of saved connections, instead of the same server icon for all of them.

### Fixed

- **Undo of a changed key in a table of more than 5,000 rows.** After an `UPDATE` that gave a row another primary key, Undo skipped the row, though LiteDB had saved the change as one it could undo. When several columns were set together, as in `SET (id, v) = (7, 1)`, or an upsert changed the key, it put the old row back and left the new one beside it. Rows are now found under their new key, and what refers to them follows. Where LiteDB cannot work out the new key beforehand, such as a random one, it says before the change runs that it cannot be undone.
- **Undo of a deletion in a table that refers to itself**, such as categories with a parent category, when it has more than 5,000 rows. Deleting a row takes the rows below it along, and the rows below those. LiteDB kept only some of them for Undo and did not say so. It now keeps all of them, and says before the change runs when they go deeper than it follows, which is 100 levels.
- **Undo of a changed key that other rows refer to.** Undo could fail, and where those rows are deleted together with the one they refer to (`ON DELETE CASCADE`), it could delete them. It now puts the old key back, and those rows stay.
- **Undo in a database with more than 10,000 columns in all.** LiteDB read only the first 10,000, and a change to a table after those was not saved for Undo, or not in a way that could be put back, without a word. It now reads all of them, up to 500,000, and says so when there are more.
- On Postgres and MySQL, an agent that listed tables got "unknown size" for the ones in another schema or database. It now gets their row counts.
- When a connection failed, the reason was at the end of the form, below what you could see. It is now right above the buttons.
- Each failed Connect left another copy of the connection in the saved list. Trying again now updates the one that is there.

## [2.15.1] - 2026-12-24

### Added

- **Ask Star answers as it writes.** The words come on screen as the model writes them instead of all at once at the end. A number or a masked value never shows half written, and a change shows once its statement is whole. A number that no query returned is held back, with what comes after it, until Star has looked again. The first answer from a model on your own server may come whole, once, while LiteDB learns whether it writes its reasoning into its answers. Providers that do not stream still answer whole.

### Changed

- **Star watches what you type.** Its eyes follow the letters as they go in, in the SQL editor, Ask Star and every other field, and go back to the cursor when you stop. Before, it did this only in Text to SQL.
- **Ask Star talks in a bubble.** The question before anything goes to a provider, and the box you type in, are now one round bubble with Star sitting on it, instead of a box across the bottom of the panel.
- The button that folds the menu is at the top, beside the logo, instead of at the bottom. With the menu folded, the logo opens it again.

### Fixed

- **A change that was cut off is no longer offered to run.** When a model ran out of room in the middle of a statement, Ask Star showed the half it had with Review and run, and half an `UPDATE` can be one without its `WHERE`. The half is now left out, and the answer says so.
- Star no longer falls asleep while you are typing. It only counted the mouse as a sign of you.
- Stop in Ask Star stops at once. It used to wait for the model to finish its reply, and a model on your computer went on writing it.
- Ask Star no longer scrolls you back down while you read something further up.
- Folding and opening the menu no longer scrambles it on the way. Its icons jumped to the middle and slid back, the sample guide wrapped again at every width, and the whole menu moved up and down. Now everything stays in its place and the words fade. The tables list does the same.

## [2.14.0] - 2026-12-22

### Added

- **Personal data can be masked from agents.** Settings → Agents → Mask personal data from agents, set per connection: names, emails, phone numbers, keys and ID numbers in what an agent reads become placeholders such as `<email_1>`, in rows, sample values, errors, previews and the audit entries it can ask for. The same value is always the same placeholder, so an agent can still tell that two orders belong to one customer. It writes `WHERE email = '<email_1>'`, and LiteDB puts the real value in before it runs. You see the real values in the approval. It is off to start with, and on from the start for a connection tagged production. A column you set to Always mask or Hide in the table view is kept from agents either way, also when a query renames it, wraps it in a function or passes it through a `WITH`. It is not access control: an agent can still test a value with `WHERE`, and a view that gives a hidden column another name needs its own choice. Roles that cannot read a column are covered in [Least privilege for agents](docs/least-privilege.md).
- **`litedb-mcp` masks too**, from 0.4.0. It follows the choice made in LiteDB, and `LITEDB_MASK=on` turns masking on without the app. Names in free text need the optional `@huggingface/transformers` package; without it, column names and patterns still mask. An older `litedb-mcp` refuses a connection that has something to mask, and says which version it needs.
- **Run a change Star suggests.** Ask Star for a change and the statement in its answer has Review and run. It opens the same approval as an agent's write: the exact row count, the rows before and after, and the table's name to type if it deletes everything. It runs in one transaction, is rolled back if it would change more rows than you approved, and is in the audit log with the question that led to it. Once it has run, Undo is under the statement. Star itself still only reads, and never runs a change on its own. Your next question tells Star whether you ran it, undid it, said no, or it failed. On a read-only connection there is nothing to run, only Open in editor.
- **Charts in Star's answers.** When the query behind an answer returns a number for each month, or for each of up to 12 names, the answer has a chart: a line along time, or bars. A result with several numbers shows one at a time, with a switch, and opens on the one it is sorted by. Charts are drawn on your computer from the rows the query returned, so nothing more is sent for them.

### Changed

- The model that finds names in free text runs in the background, so the window no longer stutters while it reads.
- **An approval says who a row is and how many an `INSERT` adds.** An `UPDATE` showed the row's key and the columns it sets, so "id 5" was all there was to go by. It now shows the row's name too, or its title or email. An `INSERT` said its rows could not be counted, right above the rows. It now says "Adds 3 rows to orders", and an agent is told the number as well.

### Fixed

- **A column set to Hide or Always mask could still reach the AI provider in two ways.** If Star's query gave it another name inside a `WITH` or a subquery, only values that look personal, such as an email address, were masked in the result. And a database error can quote a value, as `invalid input syntax for type integer: "..."` does, which was checked only for what it looked like. Columns are now followed through both, and a value an error quotes from a table is left out.
- **The approval could not show the rows of an `INSERT` on MySQL 8.** It said "The rows could not be shown" with a syntax error in their place. MariaDB was not affected, except by `ON DUPLICATE KEY UPDATE`, which failed the same way on both.
- **Everyday words in a question were taken for people's names.** The model that looks for names saw one in "undo that", "delete them" and "same for germany", so the AI provider got "<name_1> that" and Star could not tell what was meant. Words like these now stay as they are. A name in your database is still always masked, and so are names LiteDB does not know, also when they are made of everyday words, such as Rose Carter.
- **A wrong total could pass Star's check of its own numbers.** Digits inside a date or a code counted as numbers to add up, so with 90 orders and a date in February, "92 orders in total" passed. They no longer do.
- **The result of a check was masked as if it were the value.** `COUNT(email)`, `email LIKE '%@acme.com'` and a `CASE` that only looks at an email came back to Star as a stand-in. They now come back as they are. A hidden column stays hidden in a comparison or a `CASE` too.
- The line under Star's answer, with its queries and what was sent, no longer breaks in the middle of its labels.
- An approved write with `RETURNING` was logged as changing no rows.
- A number inside a subquery of an `INSERT`, such as the 1 in `(SELECT email FROM customers WHERE id = 1)`, was masked as if it were the email.

## [2.13.2] - 2026-12-19

### Fixed

- **Some MySQL and MariaDB `ENUM` and `SET` columns could not be edited.** LiteDB looked for words such as "int" in the whole type, and MySQL lists the allowed values there, so `enum('print','web')` passed for a whole number and every value was refused. The values are now left out when LiteDB works out what a column holds. Such a column is no longer lined up to the right like a number, offered to Ask Star as an amount or a date, or taken for a whole-number key by Undo.
- **Some Postgres enum, array and range columns could not be edited either.** An enum type whose name has such a word in it, like `maintenance_status`, was taken for a number too. So were `integer[]` and `int8range`, which refused `{1,2,3}` and `[1,5)`. LiteDB now goes by the type's whole name, and arrays and ranges are edited as the text Postgres shows.

## [2.13.1] - 2026-12-19

### Fixed

- **JSON on MariaDB, and other text with a binary collation, opened as a byte count.** MariaDB keeps every JSON column as text with a `_bin` collation, and any `VARCHAR`, `CHAR`, `TEXT`, `ENUM` or `SET` column on MySQL or MariaDB can have one. The server marks such text as binary, and LiteDB took it for a file: the table view and the SQL editor showed its size in place of the text, and it could not be edited. It is now read as the text it is, in the SQL editor and for agents and Ask Star too, and it can be searched, edited, exported and undone like any other text. MariaDB's `UUID` and `INET6` columns had the same problem and now show their values. `BLOB`, `BINARY` and `VARBINARY` columns still hold bytes, even when those bytes would read as text. As text, these columns are also masked before an AI request like any other: until now Star was told only that a value was binary and how long it was.
- **An edit on MySQL could overwrite someone else's change of case.** If a cell went from `ann` to `Ann` while you were editing it, LiteDB compared the two by the column's collation, saw no difference and saved over it. It now says the value has changed, as it does for any other change.

## [2.13.0] - 2026-12-19

### Added

- **Ask Star about your data.** Ask Star in the database view's header, or Ask Star about the data in the command palette, opens a chat beside your tables, and the side bars fold while it is open so the table keeps its room. Ask in plain words and Star runs read-only queries, up to 8 for a question and 50 rows each, then answers in words. While it works, Star says what it is doing, with each query as it runs and its row count as it comes back. Each answer shows the queries it ran and their rows, with Open in editor on every one, so you can check it. LiteDB checks too: every number in an answer is compared with the rows the queries returned, a number in none of them sends Star back to look again, and if it is still there a line under the answer says so. The empty panel suggests questions made from your own tables. Star never changes data: asked to, it writes the statement for you to review and open in the editor, and the audit log records it as blocked. Values are masked before they leave your computer, as in the other AI features: a name or email in a row reaches the provider as a stand-in such as `<name_1>`, and the answer you read has the real value back. What Star sent shows the last request exactly as the provider received it. With a hosted provider, Star asks once per connection before it sends any data, and it is off on a connection tagged production. A follow-up question keeps the conversation, which stays in memory and is gone when the connection closes. A model without tool calling, common on Ollama, still works: Star asks it for SQL in its replies instead.
- **Personal data is masked before an AI request leaves your computer.** Names, emails, phone numbers, card numbers, IBANs, IP addresses, keys, passwords, ID numbers and medical record numbers in your question, your SQL, its error and its query plan go to the provider as stand-ins such as `<email_1>`, and the answer gets the real values back: Text to SQL writes `WHERE email = 'sara@example.com'` without the model ever seeing the address. It covers Text to SQL, Explain, Fix with AI, Explain query and inline suggestions. Emails, cards, IBANs and keys are found by checks that validate them, and phone numbers by your region's numbering plan. A value compared with a column called `email`, `phone` or `first_name` is masked by what the column holds. A 15 MB model that runs on your computer finds names and addresses in free text. It downloads from Hugging Face the first time a request needs it and can be turned off. A question to Ask Star or Text to SQL is also compared with the private columns of the tables in the side bar before it leaves, so a customer you name is masked even in lower case or by first name alone, and the query gets the spelling your database uses. The model is told which table the person is in, and whether several people share the name, without being told the name. That check runs on your connection, reads only, and stops after 3 seconds; when it could not finish, the line under the answer says so. A sample value that looks personal is no longer sent. Settings → AI provider → Mask personal data chooses when masking applies: with hosted providers (the default), with every provider, or never. A provider on localhost, such as Ollama, counts as your computer. A column's menu in the table view sets it to always be masked, hidden or never masked. A hidden column is never sent at all, not even as a stand-in, and a column that holds passwords, hashes, tokens or keys is hidden unless you choose otherwise. A line under each answer says what was masked. Masking finds most personal data, not all of it: names in scripts other than Latin and postcodes are often missed.

### Fixed

- **A MySQL 8 database could open as if it had no tables.** Where table names are case-sensitive, as they are by default on Linux and so in Docker, MySQL 8 sends the names in its catalog as binary text, and the app could not read them. The Table Editor, the schema diagram and the AI features found nothing, `SHOW TABLES` in the SQL editor showed byte counts in place of names, and a change to a table could not be undone. MariaDB was not affected.
- **Text to SQL wrote tables of other schemas in a way the server refuses.** With All schemas chosen in the side bar, the model was given `"crm.clients"`, which means one table with a dot in its name. It now gets `"crm"."clients"`.
- **The table toolbar no longer overlaps itself in a narrow window.** At the size LiteDB opens in, the search box covered the Structure tab and the table's name was gone. The search box now gives up its width first, then button labels turn into icons, and the name stays.
- The icons of a collapsed side bar have names for screen readers.
- **Text to SQL knows the values of a table of codes.** A column that is one part of a key of several, such as `domain` in `PRIMARY KEY (domain, code)`, was left out of the sample values as if it never repeated, so the model had to guess them.

## [2.12.0] - 2026-12-18

### Added

- **Run a .sql file on the open database.** Import → Run SQL file… in the table editor, or Run SQL file… in the command palette, takes a dump or a seed script, such as one written for `psql -f`, and says what it does before any of it runs: "Creates 40 tables", "Adds rows to 40 tables in 98 statements". The connection's safety mode decides as it does for the editor. Read-only refuses the file, a write asks first, and a statement that destroys data asks you to type the table's name. The file then runs in one transaction, so if a statement fails nothing from it is kept, and the dialog names the statement, its line and the database's error. Stop ends a long run the same way. A file that opens and closes transactions of its own runs as written, and so does a MySQL file with a CREATE, ALTER or DROP, since MySQL commits at those; the dialog says so before you run it. Every statement goes in the audit log. Undo does not cover a file, and a file of up to 200 KB can open in an editor tab instead, to run there with Undo. Files up to 50 MB are read; larger ones are for psql, mysql or sqlite3.

### Changed

- **LiteDB says what went wrong when it cannot start, and still offers updates.** A failure while the app loaded used to leave a blank window, as 2.10.0 to 2.11.1 did with a hosted AI provider. The window now shows the error, with Reload, Check for updates and a title bar to move or close it. The same screen covers an error after the app has started. Star climbs onto it and reacts to the crack, unless Star is turned off in Settings. The check for a new version runs before the rest of the app loads, so a release that fails to start can still be replaced by the next one.

## [2.11.2] - 2026-12-18

### Fixed

- **LiteDB opened to a blank window when OpenAI, Claude or Gemini was the AI provider.** Since 2.10.0, choosing one of them in Settings → AI provider stopped the app while it started, before it drew anything and before it could offer an update. An OpenAI compatible provider with no endpoint did the same. If your LiteDB opens blank, download 2.11.2 from the [release page](https://github.com/createdbyadham/LiteDB/releases/tag/v2.11.2) and install it over the old version: your connections, settings and API keys are kept. A provider with no API key now says so when an AI feature needs one.

## [2.11.1] - 2026-12-13

### Fixed

- **The SQL editor forgot where you left its divider.** The split between the query and its results went back to half and half each time the app started. It now stays where you put it. Thanks to awais-ur-rehman ([#17](https://github.com/createdbyadham/LiteDB/pull/17)).

## [2.11.0] - 2026-12-12

### Added

- **Save a CSV, Excel or JSON file as a SQLite database to edit it.** These files open as a read-only copy. Save as SQLite database… in the table editor, the status bar's safety menu or the command palette writes every table, with the same columns and types, to a new SQLite file and opens that in its own tab, ready to edit. The original file is never changed, and the save never replaces a file that already exists.
- **`litedb-mcp` follows a MySQL or MariaDB connection open in the app.** It used to follow SQLite and Postgres only. The app writes the host, port, database, user and SSL mode to `mcp-handoff.json` (the SSH tunnel's local end when there is one), and the npm server encrypts and checks the certificate the way the app does. The password stays out unless you turn on **Let litedb-mcp sign in to Postgres and MySQL** in Settings → Agents, which used to be the Postgres switch. If you had turned that on, it still covers Postgres only: turn it on again to include MySQL and MariaDB. The connection's safety mode, approvals in the app's window, small writes without approval, the production tag and Undo apply as they do for Postgres. A `mysql://` URL in `LITEDB_DATABASE_URL` now takes `ssl-mode` and `ssl-ca` too. This needs litedb-mcp 0.3.0.
- **Ctrl+, opens Settings (⌘, on macOS).** It works from anywhere in the app, the SQL editor included, and the command palette and the gear button show it. On macOS the LiteDB menu has Settings… too.
- **macOS warns before an agent's config gets a path that will disappear.** When LiteDB runs from Downloads or straight from the disk image, macOS runs it from a temporary path, so an agent's config would point at a path that later disappears. Settings → Agents and the sample guide now say so before you connect an agent: move LiteDB to Applications, open it from there, and connect again.
- **A guide to giving an agent a database account that can do only what its task needs.** [Least privilege for agents](https://github.com/createdbyadham/LiteDB/blob/main/docs/least-privilege.md) has the statements for a Postgres role that only reads and one that writes chosen tables, MySQL and MariaDB users with table and column grants, a statement time limit, and what to do on SQLite, which has no accounts. It says what LiteDB needs from a role that writes so Undo keeps working, and why a production connection should have both: LiteDB checks what is sent through it, and the database checks every statement the account sends. Every statement on the page was run against Postgres 17 and MySQL 8.4.

### Changed

- **The first screen says what LiteDB is for.** With nothing saved yet, it says that no change runs until you approve it. The sample database's card is redrawn: it shows the approval the sample leads to, with the rows an agent would change, and names Cursor and other MCP agents besides Claude Code. A Connect your agent card opens the Agents tab in Settings.
- **Approvals and the audit log show the agent's own logo.** Claude Code, Claude, Cursor, VS Code, Windsurf, Zed, Cline, Gemini CLI and OpenCode show theirs in place of a robot, and on a destructive statement in place of the red shield. Any other agent keeps the robot.
- **Text to SQL says what it needs before you type a question.** On a fresh install it failed only after you had asked, and pointed to a Settings tab that does not exist. It now checks for a saved key, or for a running Ollama with its model, as it opens, says what is missing, and links to the AI provider tab.
- **Approval cards drop a table size they do not know.** On a table of more than 200 rows a card could say "Affects 1,204 of 200+ rows". It now says "Affects 1,204 rows".
- **The update prompt is shorter.** It says which version is ready to install, and no longer shows the release notes as raw text.

### Fixed

- **A trigger with a body could not be created from the SQL editor.** The editor split a script at every semicolon, so a trigger's BEGIN ... END body reached the database cut off at its first statement and failed. SQLite triggers, MySQL and MariaDB triggers, procedures, functions and events, and Postgres BEGIN ATOMIC routines now run as one statement, from the editor and through `litedb-mcp`, and Run with the cursor anywhere in the body runs the whole trigger. BEGIN, END and COMMIT of a transaction still run on their own. The approval says what is created and when its body runs.
- **The AI sparkle stayed on SQL you had rewritten, and an old error stayed after you replaced the script.** A query tab kept its "Written by AI" sparkle until you emptied it, and the audit log put every statement run from it down to the model, even the ones you typed. Who wrote what is now kept statement by statement. A statement stays the model's while most of it is the model's text, so a small tweak keeps it generated, and generated writes still ask first. Typing or pasting your own SQL over it makes it yours: the sparkle goes and the audit log names you. Undo brings the model's text back as the model's. The error under the results now goes once the SQL it was about has been deleted or typed over, and stays while you fix a typo in it. Explain and Fix with AI are offered only in the tab the failure came from.
- **Semantic search could not download a model in the app.** Hugging Face now sends model files from a new download host, which the app's content security policy did not allow, so the first download of a model failed. Hugging Face's download hosts are allowed now. Models you had already downloaded were not affected.
- **Star went off the top of small windows.** On a dialog close to the top of the window, Star rose past the top edge. It now sinks lower behind the dialog's edge, still holding on by its fingertips, never hangs off a side, and follows along when the window is resized. When an agent's statement is refused or declined, Star now says what did not run and why ("Claude's DELETE on orders didn't run. You declined it", or "The connection is read-only"). It used to say "Stopped Claude: DELETE on orders isn't allowed here", even for a statement you had declined.
- **A MySQL event that drops a table or deletes every row could ask only for a schema change.** CREATE EVENT was approved as a change to the event, whatever its body did, and so was an ALTER EVENT whose new body deletes every row. The body after DO runs on the schedule with nobody asked again, so it now counts: an event that drops a table or deletes every row is destructive and asks for the table's name to be typed. An event whose body only reads is still a schema change.
- **The window could open past the edge of a small screen.** On a 1366x768 laptop its bottom ran off the screen. It now opens centered and fits the screen, and can be made as small as 640x520.
- **A long approval hid its Approve and Decline buttons in a short window.** Dialogs now stay inside the window and scroll.
- **The sample guide could get stuck on "Connect your agent".** It did not recognize an agent's changes, or an agent that had connected before the guide opened. It now ticks that step off when the agent connects, follows the change through to Undo, and gives you the prompt to paste from the start. Its last step says how many rows your change really touched. It used to say 13 customers whatever had run.
- **An approval could open with the wrong time left.** The countdown started from the last time a card was on screen, so a new request could show a wrong time for its first second.
- **The Undo button sat against the text of its message.** There is now a gap between them.
- **The audit log said an answered request "Did not run".** A request you approved or declined now reads "Asked for approval". One that nobody answered still says it did not run.
- **The macOS app had no icon.** Its icon file was damaged, so the app and the .dmg had none that macOS could read.
- **Screen readers could miss what Star says.** Star's lines are now read out, with a dialog open too, and Star no longer covers the hint on editing cells.
- **A Postgres eval run could score a right answer as invalid SQL.** The eval harness ran several cases at once on one Postgres connection, so a failing query could abort the transaction another case was in. Queries now take turns. The Postgres checks also run in CI now: the unit, eval and Rust tests against Postgres 17 with pgvector, and the golden set on both dialects.

### Security

The npm server has the same approval fixes in litedb-mcp 0.3.0, so update it too if you use it.

- **On Postgres, a backslash could hide a statement from approval.** `SELECT set_config('standard_conforming_strings', 'off', false)` ran as a read with no approval. With that setting off, Postgres reads `\'` inside a string as a quote, so text LiteDB took for one SELECT could end its string early and run a DELETE after it. `set_config()` now asks first, as SET does. Text that would hide a worse statement with the setting off needs the table's name typed. The app also has Postgres refuse a string that holds more than one statement before running it, and `litedb-mcp` sends every statement that way, which also covers servers where the setting is already off. Windows paths and other strings with backslashes read as before.
- **Text with a `$` in it could hide a statement from approval.** LiteDB read `$x$` as a Postgres quote on every database, so on SQLite a DELETE between two of them ran as part of a read that needed no approval. Each database's own rules now decide where a string, a comment or a name ends. That also closes smaller gaps of the same kind: names with letters beyond ASCII, a Postgres `E'...'` string carried onto the next line, and a MySQL comment started by `--` and an invisible control character, which could make a DELETE of every row look as if it had a WHERE.
- **Semantic search moved to @huggingface/transformers 4.3.2, and `npm audit` is clean.** It replaces @xenova/transformers 2 and with it the protobufjs, onnx, sharp and node-tar advisories. Every model still loads the same 8-bit weights. The newer ONNX runtime computes a few vectors slightly differently, at a cosine similarity of 0.993 or more to the old ones in our checks, so stored vectors still match their text. The app serves the ONNX runtime itself, so nothing is fetched from a CDN. For semantic search in `litedb-mcp`, install `@huggingface/transformers@4` in place of `@xenova/transformers`. On Linux, `ONNXRUNTIME_NODE_INSTALL=skip` leaves out a 236 MB CUDA download it never uses.
- **A SQLite setting written as `PRAGMA name(value)` ran as a read.** `PRAGMA foreign_keys(0)` or `PRAGMA query_only(0)` changes a setting just as `PRAGMA foreign_keys = 0` does, but LiteDB counted it as a read, so it ran without asking in Guarded and got through Read-only, and so did a setting under `EXPLAIN`. Both now count as setting changes: they ask first in Guarded and are refused in Read-only. Pragmas that report on a table or an index, such as `PRAGMA table_info(orders)`, are still reads. A pragma with no value now counts as a read only when it is one known to just report something: `PRAGMA optimize`, `incremental_vacuum` and `wal_checkpoint` change the file, and they and any pragma LiteDB does not know now ask first.

## [2.10.0] - 2026-12-07

### Added

- **Try it with a sample database.** The first screen offers a small shop database (customers, products, orders) made in LiteDB's own data folder, so you can try an agent on something other than your own data. A guide in the sidebar walks through it: connect Claude Code, ask it to move the 13 customers in France to Germany, approve the exact rows, then Undo. Each step ticks itself off as it happens. Without an agent, the guide runs the same change in the SQL editor. "Start over" makes a fresh copy.

### Changed

- **History, Saved and the audit log read as one panel.** In all three the SQL leads each row and its details sit quietly under it, grouped by day, and SQL no longer breaks in the middle of a word. The audit log is a timeline: who sent each statement, whether it was approved, and how many rows it changed, next to Undo. An undo names the change it put back ("Undo of the 9:20 PM change") instead of an internal id, and the change it undid says when ("Undone 9:21 PM"). Its SQL is marked as the first of the statements it ran, so an undo of 13 rows no longer reads as `WHERE "id" = 1` alone. History has a This connection / All connections switch, and Clear asks first.
- **The Windows installers have LiteDB's own artwork.** In place of the NSIS and WiX defaults, the setup wizard and the .msi show the LiteDB mark, and Star leaning over the edge of a table, holding on by its fingertips.

### Fixed

- **Query tabs that did not fit hid the one you were on.** The tab strip was cut off against Run, and the active tab and the new tab button could sit out of sight with nothing to show they were there. Tabs now shrink before they scroll, the new tab button stays in view, the active tab is kept in view, an edge with more tabs behind it fades, and a mouse wheel scrolls the strip. On a narrow window, Run all, Ask AI, Explain and Transaction show their icons only.

### Security

- **The Postgres password is no longer written to disk for agents by default.** The app used to put it in plain text in `mcp-handoff.json` whenever a Postgres connection was open, for the separate npm server `litedb-mcp`. `LiteDB --mcp` never needed it. Now the file leaves the password out, and `litedb-mcp` says how to get it: use `LiteDB --mcp`, turn on **Let litedb-mcp sign in to Postgres** in Settings → Agents, or give it a `LITEDB_DATABASE_URL`.
- **Dependency updates for security alerts.** mysql2 3.26 (an auth downgrade could send a MySQL password in plain text), cross-spawn 7.1 through the MCP SDK (command injection on Windows), zod 4, openai 7 and React Router 7.

## [2.9.0] - 2026-12-05

### Added

- **Create and edit tables in the Table Editor.** Use New table or open the Structure tab on an existing table. Edit columns, indexes and foreign keys on SQLite, PostgreSQL, MySQL and MariaDB. The editor previews the SQL, respects the connection's approval policy and offers one Undo for supported changes.

### Fixed

- **A grid edit could overwrite someone else's change.** Saving a cell wrote your value whatever the cell held by then, so a value another person or an agent wrote after you opened the row was lost. The save now goes through only while each edited cell still holds what you saw. Otherwise nothing is saved, and the grid shows their value. Other columns were already left alone.
- **An approved write could change more rows than it showed.** The approval counts the rows before you click Approve, but rows added or changed in between were written too. A write whose rows were counted exactly (an UPDATE or DELETE with a WHERE, an INSERT of listed rows) is now held to that count, in the SQL editor and for agents: if it would change more, it is rolled back and asks again. Nothing is locked while the dialog waits.
- **Descriptions named only SQLite and PostgreSQL** in the package managers, the bug report form and CONTRIBUTING. They now include MySQL and MariaDB.

## [2.8.0] - 2026-11-29

### Security

- **A write after `WITH` ran without asking.** `WITH x AS (SELECT 1) DELETE FROM t` was taken for a read on SQLite and Postgres. The editor ran it without approval, on a read-only or production connection too, and so did Text to SQL's output in the modes that run reads. It is now gated by the write it contains, and every writing CTE is looked at, not only the first. Agents' reads were and are also refused by the engine's read-only connection or transaction.
- **Explain ran the rest of the selection.** With several statements selected, *Explain* put EXPLAIN in front of the first and the database ran the others, without approval. It now takes one statement, and Explain, the row-count preview and the check of generated SQL all run read-only.
- **SQL is read by its own engine's rules.** A Postgres `E'\''` string, a nested comment or an array bracket could hide the statements after it. `SELECT ... INTO`, which makes a table in Postgres, now asks.

### Added

- **MySQL and MariaDB.** Paste a `mysql://` or `mariadb://` URL or fill the form, with SSL modes and SSH tunnels. Browse and edit, the SQL editor, import and export, the schema diagram, Text to SQL, agents with approval, the audit log and Undo.
  - Reads by agents run with the session read-only as well as in a READ ONLY transaction, because MySQL commits DDL on its own.
  - `#` comments, `--` that needs a space, backslash escapes and `/*! */` comments are read as MySQL reads them. Where the server's `sql_mode` could change the meaning, the worst reading counts. `SELECT ... INTO OUTFILE`, MariaDB's `ANALYZE` of a statement and anything in a `/*! */` comment ask first.
  - A script in Transaction mode that holds a statement MySQL commits by itself (CREATE, ALTER, DROP and the like) is refused before anything runs, since it could not be rolled back.
  - Undo of `DROP TABLE` rebuilds the table, its rows and its triggers.
  - The `litedb-mcp` package follows the app on SQLite and Postgres only. For MySQL use `LiteDB --mcp`, or give the package a URL.
- **A Claude Desktop extension**, built with `npm run mcp:mcpb`, and the MCP Registry listing's manifest.
- **A leaderboard of local models for Text-to-SQL** (`npm run eval:leaderboard`), by GPU memory. No model has been scored for it yet.
- **Undo for every change, not only an agent's.** Statements you run in the SQL editor (typed or written by Text to SQL), edits, inserts and deletes in the grid, CSV imports and new tables are now saved before they run, and **Undo** in the Audit tab puts them back, as it already did for agents.
  - A script is saved a statement at a time, just before each one runs, so a later statement's undo sees the rows as the earlier ones left them. In Transaction mode, a script that fails keeps nothing.
  - A change that cannot be undone says why: hover **can't undo** on its audit entry (more than 5,000 rows, a GRANT, and so on).
  - Table names written quoted or with their schema, as the grid writes them, are found for undo; before, such an agent write was not saved.
- **Homebrew, Scoop and winget.** `brew install --cask createdbyadham/tap/litedb` and `scoop bucket add litedb https://github.com/createdbyadham/scoop-bucket` from LiteDB's own tap and bucket, and a winget manifest. The workflow installs the Homebrew and Scoop packages on a fresh runner before publishing them; winget's is checked by its reviewers.

### Changed

- **The README** is shorter: what LiteDB is, how to install it, connecting Claude Code, and the comparison. The detail moved to [docs/](docs): the user guide, write safety, the MCP server and Text to SQL.

### Fixed

- **Undo, rebuilt, for every change.** It used to save the rows a statement named, and refused upserts, `WITH`, `ALTER`, agents' scripts, agents' Postgres INSERTs and more. It also failed or left the database wrong after a DELETE from a table with a generated column, an UPDATE of a key, or a write that fired a trigger. LiteDB now compares what the change touched before and after, so cascades, triggers, schema changes and scripts are undone too, whether you, Star or an agent ran them. An Undo button is on the message after each change, the approval dialog says beforehand when Undo will not cover something, and an undo of rows can be undone. [What Undo covers](docs/write-safety.md#undo).
- **Part of a failed script could not be undone.** With Transaction off, a statement that ran before another one failed was logged as failed too, and offered no Undo though its change stayed. Each statement now has its own outcome, row count and Undo.
- **Importing into a new table** on Postgres could not be undone. Undo on its CREATE TABLE entry now drops the table with the rows.
- **Approval dialog:** a valid CREATE or BEGIN no longer shows a syntax error on Postgres, and a statement with no table name to type asks for RUN instead of nothing, which left *Run anyway* enabled.
- **After a CREATE or DROP**, the editor no longer says "No rows changed, nothing matched".
- **The Audit tab** shows what runs while it is open, and a long error no longer pushes its entries out of view.
- **Undo of an INSERT checks the rows first.** On SQLite it deleted every row in the new rowid range, edited since or not. It now keeps the rows and leaves one that changed. An import of more than 5,000 rows still goes by range.
- **Two identical statements in one script** each have their own Undo. Before, they shared one.
- **Direct writes** (agents' small writes without approval) no longer include MySQL's `ON DUPLICATE KEY UPDATE`, which can change rows it does not list.
- **The Scoop manifest** was written for an Electron-style installer. It now matches LiteDB's.

## [2.7.0] - 2026-11-17

### Added

- **Open CSV, Excel and JSON files.** *Open file*, the command palette or a drop on the home screen now takes `.csv`, `.tsv`, `.xlsx`, `.xlsm`, `.xlsb`, `.xls`, `.ods`, `.json`, `.jsonl` and `.ndjson` as well as SQLite databases. The file is read into a copy in memory and opens like any SQLite database: browse and filter it in the grid, query it in the SQL editor, ask Text to SQL about it, draw its schema and export it. A CSV becomes one table named after the file; each worksheet becomes a table named after its sheet; a JSON array of objects becomes a table with a column per key, and an object holding such arrays becomes a table per array.
  - Columns are typed from the data: INTEGER, REAL, BOOLEAN for a file's own true and false values, TEXT otherwise. Zip codes and other numbers with a leading zero stay text, Excel dates become ISO 8601 text, formulas give their last calculated value, and nested JSON is kept as JSON text. Empty cells are NULL.
  - The delimiter is guessed (comma, semicolon, tab or pipe). In a semicolon-separated file, as Excel writes where the comma is the decimal separator, `2,50` is the number 2.5. Text that is not UTF-8 is read as UTF-16 when it has a byte-order mark, otherwise as Windows-1252, and LiteDB says so.
  - A file opens on its first table, in the file's own order: the first sheet of a workbook, the first array of a JSON file.
  - It is a read-only copy, and the file on disk is never written: the safety mode stays read-only and SQLite itself refuses writes. Open the file again to pick up changes made to it since. To edit the data, import the CSV into a SQLite database as before.
  - Agents connected over MCP can read it too, through the app's connection. Their writes are refused.
  - Files are saved to the connection list like SQLite files, with their own icon. Text files up to 1 GB and workbooks up to 256 MB open; larger ones are refused with a reason rather than running the app out of memory.

### Fixed

- **Text to SQL with Qwen and other local models.** Requests from Text to SQL, *Explain* and *Fix* sent the instructions and the schema as separate system messages, which Qwen, Mistral and Gemma chat templates refuse with `400 System message must be at the beginning`. Every request now goes out with one system message, first.
- **AI settings from a failed Text to SQL.** The toast's *AI settings* button opened Settings underneath the Text to SQL dialog. The dialog now closes first, and keeps the question for when it reopens.
- **Reasoning models in Text to SQL, Fix and Explain.** A `<think>` block in the reply went into the editor with the SQL, or into the explanation. It is now left out, and a reply that ran out of tokens while reasoning says so instead of placing an empty statement.
- **Replies that are not SQL.** When the model answered in a sentence ("I cannot answer that, there is no orders table") or sent back nothing, the sentence or a lone `;` went into the editor. Text to SQL and Fix now show the model's words in the error instead. SQL wrapped in a sentence with a code block is taken from the block.
- **Closing Text to SQL while it works** abandons the request. Before, its SQL still landed in the editor seconds later, and in YOLO mode ran.
- **Readable AI errors.** A failed request said `401 Invalid API key provided.`, or showed a gateway's whole HTML error page. It now says what happened in a sentence (the key was refused, the model was not found, the provider is limiting requests or had a problem), with the server's own message when it has one. The connection test in Settings uses the same wording.
- **Fix with AI** no longer leaves a double `;` after the corrected statement.
- **Ctrl+K** opens Text to SQL from anywhere on the SQL editor page, not only from inside the editor, and after Text to SQL places a query the editor has focus again, so Ctrl+Enter runs it.

## [2.6.2] - 2026-11-12

### Changed

- The macOS app is signed with a Developer ID and notarized by Apple, so it opens without the "app is damaged" warning or the `xattr` workaround.

## [2.6.1] - 2026-11-12

### Fixed

- Claude (Anthropic) requests no longer fail with "401 CORS requests must set 'anthropic-dangerous-direct-browser-access' header". The localhost Origin header meant for Ollama is now sent only to local providers.
- Without Ollama running, AI errors say Ollama could not be reached and point to OpenAI, Claude or Gemini, with a button to AI settings, instead of a bare "Connection error." Settings → AI says the same when Ollama is chosen.
- The log file records each AI request's host, status and the provider's error message, and no longer fills with HTTP and TLS trace output.

## [2.6.0] - 2026-11-10

### Added

- **Claude and Gemini** as providers in Settings → AI: paste an Anthropic or Google AI Studio key and pick a model, no endpoint to type. Keys go to the OS keychain like the others. Defaults: Claude Sonnet 5.5 (Haiku 5.5 for inline suggestions) and Gemini 2.5 Flash.

### Fixed

- Audit panel cards stay inside the panel. A long statement or prompt used to push every card past its right edge; it now wraps.
- The page size picker in the table editor shows its whole label, "100 per page", instead of "100 per...".
- The typed confirmation for a write with nothing limiting it asks for the table name without its quotes. For a statement written with `` `Employees` ``, typing `Employees` never matched, so **Run anyway** stayed disabled. The quoted form is still accepted.

## [2.5.0] - 2026-11-09

### Added

- **LiteDB is its own MCP server.** Agents start `LiteDB --mcp`, which connects to the running window: no Node, no npm package, nothing else on the agent's PATH. The tools are the same, they run on the connection on screen (so a Postgres password stays in the app and an SSH tunnel is the app's), approvals are the app's own dialog, and every call lands in the same audit log. While LiteDB is closed the agent still sees its tools and each call says to open it; once the window is up, the next call goes through. Settings → Agents and *Add to Claude Desktop* now write this install's path. The npm package `litedb-mcp` stays, for machines without the app.
- **Let agents make small changes without asking**, per connection (Settings → Agents), for an agent that works with nobody watching. Its `write` tool then runs an INSERT of listed rows, or an UPDATE or DELETE with a WHERE clause, in one call when it changes no more rows than the limit you set. The rows are counted before it runs, and the write is rolled back if it changes more while it runs. Each one is in the audit log, marked as run without approval, and Undo still works. Schema changes, writes with no WHERE clause, DROP, TRUNCATE, upserts and anything over the limit still wait for approval, and `query` still never writes. Off by default, never on a connection tagged production, and named in the status bar while it is on.
- **Approve agent writes in LiteDB.** With the app open, an agent's `execute_approved` puts the write in front of you in LiteDB: the statement, the exact row count, and the rows it deletes, changes (old → new) or adds. Nothing runs until you click Approve there, even when the agent's app runs tools without asking. Decline, and the agent is told nothing ran. A write with nothing limiting it asks for the table name typed out, the window flashes for attention, and every answer goes in the audit log. Settings → Agents turns it off. Through the npm package it needs litedb-mcp 0.1.7; older versions leave the asking to the agent's app.
- **Undo for agent writes.** Before an approved UPDATE or DELETE from an agent runs, the rows it touches (up to 5,000, keyed by primary key or SQLite's rowid) are saved next to the audit log, and **Undo** in the Audit panel puts them back; a SQLite INSERT's new rows can be removed the same way. Rows that changed again after the write are left alone, so undo never overwrites newer work, and the undo itself is logged. Not covered: scripts of several statements, upserts, Postgres INSERTs, Postgres tables without a primary key, and rows changed by cascades or triggers.
- The Audit panel names the agent that sent a statement (Claude Code, Cursor) instead of "model".
- **Inline suggestions** in the SQL editor, off by default (Settings → AI). After a pause in typing, the model's suggestion shows as grey text after the cursor: `Tab` accepts it, `Esc` dismisses it, and typing its next characters keeps the rest. Ollama is asked fill-in-the-middle, which FIM-trained models such as qwen2.5-coder complete best; other providers, and models that refuse it, are asked through chat. Suggestions can have a smaller model of their own. Each pause sends the statement you are writing, your table names and the columns of the tables it reads to the provider. They never appear while the column popup is open or on a connection tagged production, and accepting one marks the tab as written by AI, so its writes still ask first in Unrestricted and the audit log names the model.
- **A real SQL editor.** Syntax highlighting, autocomplete for tables and for the columns of the tables in your query, without typing `table.` first (a name two tables share comes in as `o.id`), and errors underlined where the database points. `Ctrl/Cmd+Enter` runs the statement under the cursor or the selection; `Shift+Ctrl/Cmd+Enter` or `F5` runs the whole tab. Tabs keep their text across restarts, every run is kept in History, and **Cancel** stops a query that runs too long. Results stop at a row limit you choose, 1,000 by default.
- **AI in the editor.** **Ask AI** (`Ctrl/Cmd+K`) opens Text to SQL, and the SQL it writes goes in after the statement you are on. **Explain** describes the statement under the cursor and its plan without running it. A failed query offers **Explain** and **Fix with AI**.
- **Transactions in the editor.** With **Transaction** on, a script runs all or nothing. A `BEGIN` you type stays open until you end it; the editor says so and offers Commit and Roll back.
- **Saved connections**, as many as you like, each with a name and a colour. SQLite files you open are remembered too. Passwords and SSH secrets stay in the OS keychain.
- **Production tag.** A connection tagged production opens read-only, for you and for agents, under a red title bar. Leaving read-only asks first.
- **Several connections open at once**, each a tab in the title bar.
- **PostgreSQL:** every schema, with a schema picker in the sidebar; paste a `postgres://` URL to fill in the form; SSL modes Off, Prefer, Require, Verify CA and Verify full, with your own CA certificate; and **SSH tunnels** with a key, a password or your SSH agent, the host key checked against `known_hosts`.
- **Editing in the grid.** Double-click a cell to edit it, set NULL, duplicate a row, or insert one with defaults filled in. Filter by any column, open the row a foreign key points at or the rows that point at this one, read and edit JSON in a viewer, and copy rows as TSV, CSV, JSON, INSERT statements or Markdown. Pages hold 50 to 1,000 rows, and the grid draws only what is on screen.
- **CSV import** into a new table, with column types guessed from the data, or into an existing one.
- **Command palette** (`Ctrl/Cmd+P`) for tables, connections and commands.
- **Light theme**, or follow the system.
- Export as SQL INSERT statements, for one table or all of them.

### Changed

- **SQLite runs natively, on the file itself.** LiteDB used to load a copy into the webview with sql.js and write the whole copy back when you saved. Now each change is written when it happens, there is no Save step, and a large file no longer has to fit in memory. A change another program makes, such as an agent through the MCP server, appears on its own within a couple of seconds.
- PostgreSQL connections are held by the app's Rust side: a small pool for browsing, plus one session for the editor, so `SET`, temporary tables and open transactions carry over from one run to the next.
- The home screen lists your connections instead of asking for a file.
- The SQL editor replaces the Batch Operations tab.
- Grid edits and CSV imports obey the connection's safety mode and are written to the audit log.
- Agents see every PostgreSQL schema (and so does litedb-mcp 0.1.7); a table outside the search path is named `schema.table`. The handoff the MCP server follows carries the SSL mode, CA certificate and production tag, and a connection behind SSH goes through the app's tunnel while it is open.

### Removed

- sql.js and what it needed: Save, the guarded write and its lock, and reloading the whole file when another program changed it. SQLite's own locking now handles a second writer, waiting up to five seconds for it.
- The limit of three saved PostgreSQL connections.
- Leftovers from the Lovable / GPT Engineer template: the GPT Engineer script, the `rsms.me` stylesheet and the social-image tags in `index.html`, a second toaster (Sonner) that nothing used, unused shadcn components and hooks, `@tailwindcss/typography`, and template Tailwind settings.

### Security

- The webview CSP no longer allows `cdn.gpteng.co` or `rsms.me`, and `connect-src` is no longer `*`. Model downloads go to Hugging Face. The ONNX runtime is served with the app.
- The TLS stack behind AI provider requests and update checks is patched: rustls 0.23.46, rustls-webpki 0.103.16 and aws-lc-sys 0.47. `tar`, which unpacks macOS updates, is 0.4.46.
- Tauri is 2.12. Since 2.11.1, a remote page whose address starts with one of the app's scheme names is no longer mistaken for the app on Windows, so it cannot call the app's commands. The updater plugin is 2.14.1, which unpacks Windows updates with `zip` 9.
- PostgreSQL connections, SSL included, run on sqlx 0.8 and rustls 0.23. sqlx 0.7 held them on rustls 0.21, which no longer gets security fixes.

### Fixed

- Release assets are published on `v<version>`, the tag the README and changelog link to.
- After an update installs on macOS or Linux, the app restarts into the new version. The restart used to fail without a word, and the old version kept running until you quit it.
- On PostgreSQL, a query that returns no rows names its columns in one round trip to the server instead of three, which shows on a remote database.
- Saved passwords, SSH secrets and AI provider keys are now kept in the OS keychain: Windows Credential Manager, the macOS Keychain, or on Linux a Secret Service such as GNOME Keyring or KWallet. Since 2.2.0 they had been held in memory only and never read back, so AI keys were gone after a restart and a saved connection asked for its password every time.

## [2.4.0] - 2026-11-07

### Added

- **Star**, the Text to SQL mascot. It peeks over the status bar, opens Text to SQL when clicked, and reacts to a clean run or a failed one. Colour (White, Graphite), eyes (Cutout, Glossy, Lines, None) and mouth are chosen in Settings and kept on this device.
- The Text to SQL dialog shows how full the model window is, split into instructions, schema, sample values, examples, the question and the reply. Ollama's window is read from the server; other models use a known size, or no limit when the size is unknown. Compact drops the samples and examples so a small window still fits the schema.

## [2.3.0] - 2026-11-05

### Added

- **Every row is reachable.** The table grid pages, searches and sorts in SQL instead of over the first 1,000 rows. The header shows the real row count, and search matches `%` and `_` literally.
- **Excel export** writes a real `.xlsx` (one sheet per table, bold frozen header, numbers as numbers), for SQLite and now PostgreSQL. It used to write JSON into a `.xlsx` file.
- Tables without a primary key can be edited and deleted row by row (SQLite `rowid`, PostgreSQL `ctid`).
- SQLite views are listed in the sidebar, read-only. PostgreSQL views are read-only too.

### Changed

- New look: neutral graphite surfaces, an amber key mark for primary and foreign keys, sentence-case labels, and calmer dialogs, toasts, settings and safety-policy menu.
- The edit dialog checks values when you save, so you can type `-3.5` or clear a required field to retype it. BLOB columns are shown as their size and left untouched.

### Fixed

- **Edits and deletes on tables with a composite primary key used only the first key column**, so editing one row of a table keyed by `(EmployeeID, TerritoryID)` rewrote every row with that `EmployeeID`. They now use the whole key.
- Tables and columns whose names contain spaces, dashes or quotes (such as `Order Details`) failed to load. PostgreSQL tables with capital letters failed to load their columns.
- CSV and JSON exports stopped at 1,000 rows per table. CSV escaping is now RFC 4180, and BLOBs export as base64.
- SVG schema export wrote a `data:` URL instead of SVG. PNG export had a white background; it is now transparent at 2x.
- Deleting rows in SQLite broke on key values containing `'`.
- Pressing Delete while typing in the search box or the SQL editor offered to delete the ticked rows.
- An edit to a row someone else had already changed or deleted reported success.
- PostgreSQL two-column foreign keys appeared as four relations, index columns showed as `{a,b}`, and same-named tables in other schemas leaked their indexes.
- PostgreSQL `bigint` values above 2^53 were rounded, so an edit or delete could miss the row.
- User tables named like `sqlite1data` were hidden as if they were system tables.
- The schema sidebar overflowed its right edge and its counts did not line up.

## [2.2.2] - 2026-09-23

### Changed

- Settings → Agents, and the MCP docs, now say the copied config needs Node.js 22.5+ with `npx` on the PATH that Claude, Cursor, or VS Code uses. LiteDB does not install Node.

## [2.2.1] - 2026-09-23

### Fixed

- The window close button did nothing. Closing now has permission to destroy the window after the quit handler runs.

## [2.2.0] - 2026-09-14

### Changed

- **"Use SSL" is now "Require SSL", and the app obeys it.** Ticked requires an encrypted connection; unticked connects without encryption, the same as the MCP server. Previously the app ignored the box and tried TLS anyway, so a saved connection to a host that insists on TLS (Neon, RDS, most managed Postgres) worked unticked and will now fail until you tick it. The error says so.
- SQLite files are saved through a guarded write: LiteDB will not save over a database another program has open or has changed since you loaded it, and shows the state in the status bar instead of in a toast that disappears.

### Fixed

- A WAL-mode SQLite file could lose the app's edit, or be corrupted, when the MCP server had written to it earlier in the session.
- The table view reloads when an agent writes, without closing an open row edit or losing your scroll position.
- Settings logs: distinguish empty log files from read/clipboard failures with specific error details, and fall back to the browser clipboard API if the native clipboard plugin fails.

## [2.1.0] - 2025-09-08

### Added

- **PostgreSQL support**, connect, browse, and edit PostgreSQL databases alongside SQLite via the Connection Manager
- **Vector search & semantic search**, pgvector-powered similarity search with local embedding models (`all-MiniLM-L6-v2`, `bge-base-en-v1.5`, `bge-large-en-v1.5`) via Transformers.js; search by row ID or natural language text with cosine, L2, and inner product distance metrics
- **AI text-to-SQL agent**, context-aware RAG pipeline that introspects schema and injects it into LLM prompts; supports Ollama (local/privacy-first), OpenAI, GitHub, and Azure providers with driver-specific SQL validation
- **Schema visualization**, interactive ERD with drag-and-drop tables, auto-layout, foreign key relationship lines, and PNG/SVG export
- **Autosave & export**, automatic change persistence and query result export to CSV, Excel, and JSON
- **Batch operations & SQL scripting**, execute multiple statements with transaction support; save and reuse SQL scripts
- **Dual database switcher**, toggle between SQLite and PostgreSQL connections in the UI

### Changed

- Download badge and release links updated to v2.1.0

[2.16.0]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.16.0
[2.15.1]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.15.1
[2.14.0]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.14.0
[2.13.2]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.13.2
[2.13.1]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.13.1
[2.13.0]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.13.0
[2.12.0]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.12.0
[2.11.2]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.11.2
[2.11.1]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.11.1
[2.11.0]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.11.0
[2.10.0]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.10.0
[2.9.0]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.9.0
[2.8.0]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.8.0
[2.7.0]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.7.0
[2.6.2]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.6.2
[2.6.1]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.6.1
[2.6.0]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.6.0
[2.5.0]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.5.0
[2.4.0]: https://github.com/createdbyadham/LiteDB/releases/tag/v2.4.0
[2.3.0]: https://github.com/createdbyadham/LiteDB/releases/tag/app-v2.3.0
[2.2.2]: https://github.com/createdbyadham/LiteDB/releases/tag/app-v2.2.2
[2.2.1]: https://github.com/createdbyadham/LiteDB/releases/tag/app-v2.2.1
[2.2.0]: https://github.com/createdbyadham/LiteDB/releases/tag/app-v2.2.0
[2.1.0]: https://github.com/createdbyadham/LiteDB/releases/tag/app-v2.1.0
