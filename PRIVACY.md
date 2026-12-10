# Privacy

No account, no analytics and no crash reports. LiteDB desktop and litedb-mcp
send no usage data or identifiers. This page lists every request the app makes
and everything it keeps on your machine. If you find one that is missing,
please [open an issue](https://github.com/createdbyadham/LiteDB/issues).

## What the app connects to

- **GitHub, when the app starts.** It downloads a small file that names the
  latest version, to offer an update. The request carries no app version, ID or
  usage data, and GitHub sees your IP address and the time. An update
  downloads only when you choose to install it, and its signature is checked
  first. There is no setting to turn the check off yet.
- **Your databases, when you connect.** Directly, or through your SSH host when
  the connection uses a tunnel. When it connects, LiteDB also reads the schema
  and a few small samples to be ready for Text to SQL. Those stay between the
  app and your database.
- **Your AI provider, when you use an AI feature.** Only the provider you
  choose in Settings → AI, and only when you use one of the features below.
  The default is Ollama on your own machine, so out of the box nothing leaves
  it.
- **Hugging Face, once per model.** When you load an embedding model for
  semantic search, or an agent's semantic search needs one. These are public
  model files. Your text is turned into vectors on your machine.

## What each AI feature sends

To the provider you chose, and only when you use the feature. With a hosted
provider, its own terms apply to what it receives.

- **Text to SQL.** Your question, and the schema of the tables in the sidebar:
  names, types and keys. Also up to 12 values from text columns with 20 or
  fewer distinct values, unless you turn **Sample values** off in Settings → AI
  or pick **Compact** in the dialog. Primary keys are never sampled, nor are
  columns whose names suggest a secret or personal data, such as password,
  token, email, phone, address or birth date. That is judged by the name alone.
  If the SQL it gets back does not compile, one more request adds that SQL and
  the database's error.
- **Explain this error, and Fix it.** The query that failed, as written, values
  included. The database's error message, which can quote a value. The schema,
  with sample values as above.
- **Explain query.** The statement and its plan from `EXPLAIN`, never
  `EXPLAIN ANALYZE`. The schema, without sample values.
- **Inline suggestions.** Off unless you turn them on, and never on a
  production connection. The statement around the cursor, and the names and
  types of the columns in the tables it uses. No sample values.
- **Test and Browse in Settings → AI.** Your API key, with a one-word test
  message or a request for the list of models.

## Agents

An agent reaches the database through `LiteDB --mcp`, which talks to the
agent's app over its standard input and output, and to the LiteDB window over
127.0.0.1 only. Nothing on that path leaves your machine.

What the agent reads is another matter: table lists, sample values and query
results go to the agent's own model provider, under that provider's terms.
litedb-mcp from npm works the same way. It connects to the database it is
given, and to Hugging Face once per model when an agent's semantic search needs
one.

## What stays on your machine

In the app's data folder, unless the line says otherwise:

| | The data folder |
| --- | --- |
| Windows | `%LOCALAPPDATA%\com.adhamehab.litedb` |
| macOS | `~/Library/Application Support/com.adhamehab.litedb` |
| Linux | `~/.local/share/com.adhamehab.litedb` |

- **Passwords and keys.** Database passwords, SSH secrets and AI keys you
  choose to save go to the operating system's keychain: Credential Manager on
  Windows, Keychain on macOS, Secret Service on Linux.
- **Connections, history and settings.** Saved connections without their
  passwords, query history, saved scripts, open editor tabs and settings, in
  the app's own storage.
- **Opened files.** `sqlite-files.json`: the paths of the last 200 SQLite, CSV,
  Excel and JSON files you opened, so saved connections can open them again.
- **SSH host keys.** `known_hosts`: the keys of the SSH servers you connected
  through, so a changed key is refused.
- **The audit log.** `audit/sql-audit.jsonl`: the SQL of every statement a
  model writes and every change you make by hand, values included, the
  question you asked Text to SQL, who or what wrote it, and who approved it. In
  YOLO mode, your own reads too.
- **Undo data.** `audit/undo`: a copy of the rows each change touched, taken
  before it ran, up to 5,000 rows a change. LiteDB keeps it, and has no setting
  to clear it yet.
- **The agent handoff.** `mcp-handoff.json`, while a connection is open: what
  litedb-mcp needs to follow it, such as host, port, database and user. It
  holds the Postgres or MySQL password only if you turn on **Let litedb-mcp
  sign in to Postgres and MySQL** in Settings → Agents. It is deleted when you
  disconnect or close the app, or after a crash, when the app next starts.
- **Pending approvals.** `approvals`: an agent's waiting write and your answer,
  removed once it is answered.
- **Other files.** `samples/shop.db`, the sample database, once you open it.
  The embedding models you load for semantic search, in the app's web cache.
  `mcp-endpoint.json`, the local port and secret `LiteDB --mcp` uses to reach
  the window, removed when the app quits, and `mcp-server.json`, the tool list
  agents see while the app is closed.
- **The log.** `LiteDB.log`, in the `logs` folder inside the data folder, or in
  `~/Library/Logs/com.adhamehab.litedb` on macOS. It starts over at 40 KB. It
  records AI requests by host and path, never what was sent or the key, and
  leaves your machine only if you copy or export it.
