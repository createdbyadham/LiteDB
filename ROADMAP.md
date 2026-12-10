# Roadmap

What is being built, roughly in order. Issues and discussions are where the
order changes: if something here matters to you, say so there.

## Now

- **Approve agent writes in LiteDB.** An agent's write waits in the LiteDB
  window with its row count and the rows it changes, and runs only when you
  click Approve, even when the agent's app runs tools without asking.
- **Undo for every change**, from the audit log: agents' writes, your own
  statements and grid edits, imports, and created or dropped tables.
- **Inline suggestions** in the SQL editor, from a local or hosted model.
- **MySQL and MariaDB**, through the same safety layer, approval and Undo.
- **MCP without Node.** The app is the server: agents start `LiteDB --mcp`,
  so *Add to Claude Desktop* points at a file that is guaranteed to exist, and
  approval is a call inside the app instead of a file handshake.

## Next

- **List the server** in the MCP Registry, Glama, Smithery and
  awesome-mcp-servers, and attach the Claude Desktop extension to releases.
  Both are built (`mcp/server.json`, `npm run mcp:mcpb`).
- **A public leaderboard: the best local model for Text-to-SQL.** The
  benchmark in [`evals/`](./evals) is rerunnable and has a held-out split, and
  `npm run eval:leaderboard` ranks models by GPU memory ("best for 8 GB"). Next:
  score the models people run, rerun when a big open model ships, and let
  Settings → AI provider recommend one.
- **MySQL in the benchmark.** Its cases run on SQLite and Postgres today.

## Later

- sqlite-vec, so vector search works on SQLite (today it needs pgvector).
- Parquet files, opened read-only the way CSV, Excel and JSON files are.

## Good first issues

Small, well-contained, and a tour of one part of the codebase each.
[`docs/architecture.md`](docs/architecture.md) says where things live.

| Idea | Where to start |
| --- | --- |
| [A keyboard shortcut sheet (press `?`) listing every shortcut](https://github.com/createdbyadham/LiteDB/issues/5) | `src/lib/commands.ts`, `src/components/CommandPalette.tsx` |
| [Filter the Audit panel by agent, decision or table](https://github.com/createdbyadham/LiteDB/issues/6) | `src/components/SqlEditor/AuditLogView.tsx` |
| [Export the audit log as CSV](https://github.com/createdbyadham/LiteDB/issues/7) | `src/components/SqlEditor/AuditLogView.tsx`, `src/lib/db/sqlLiteral.ts` (`formatRows`) |
| [Step through several waiting agent requests instead of oldest-first only](https://github.com/createdbyadham/LiteDB/issues/11) | `src/components/AgentApprovalDialog.tsx` |
| [Choose the default row limit for new editor tabs in Settings](https://github.com/createdbyadham/LiteDB/issues/12) | `src/components/SqlEditor/index.tsx`, `src/components/ui/settings-dialog.tsx` |
| [Export as JSON Lines (`.jsonl`)](https://github.com/createdbyadham/LiteDB/issues/8) | `src/components/ExportDialog.tsx`, `src/lib/db/client.ts` |
| [CSV import: choose the text encoding (UTF-16, Latin-1)](https://github.com/createdbyadham/LiteDB/issues/13) | `src/components/ImportDialog.tsx`, `src/lib/db/csv.ts` |
| ["Duplicate" for a saved connection](https://github.com/createdbyadham/LiteDB/issues/9) | `src/components/Connections/ConnectionsView.tsx` |
| [Copy a column's name from the grid header's menu](https://github.com/createdbyadham/LiteDB/issues/14) | `src/components/DataGrid/index.tsx` |
| [Export the schema diagram as Mermaid ER text](https://github.com/createdbyadham/LiteDB/issues/10) | `src/components/SchemaVisualizer/` |
| [Show relative times in History ("5 minutes ago")](https://github.com/createdbyadham/LiteDB/issues/15) | `src/components/SqlEditor/SidePanel.tsx` |
| [Remember the editor/results split position](https://github.com/createdbyadham/LiteDB/issues/16) | `src/components/SqlEditor/index.tsx` |
