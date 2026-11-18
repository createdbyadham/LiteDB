# Write safety

The [benchmark](text-to-sql.md) measures how often the model is right. This
layer decides what happens when it isn't.

Every statement, typed or generated, passes through one gate before it
reaches the database, and read-only mode is enforced in the services rather
than in the query box, so it covers the table editor's inline edits too.
[Architecture](architecture.md#the-safety-pipeline) shows where each stage lives.

## Statements are classified by what they do

Not by their leading keyword:

| Kind | Meaning |
| --- | --- |
| `read` | returns rows, changes nothing |
| `session` | transaction control, `SET`, `PRAGMA` writes |
| `ddl` | creates or alters a schema object without destroying data |
| `write` | changes rows, bounded by a predicate |
| `destructive` | unbounded row change, or removal of an object |
| `unknown` | unrecognised, **gated as destructive** |

Three cases drive most of the implementation, because all three fail *open*:
each makes a dangerous statement look safe.

- **`EXPLAIN ANALYZE DELETE FROM t` deletes.** In Postgres, `ANALYZE` executes
  the statement it claims to be explaining. Treating every `EXPLAIN` as a read
  is a data-loss bug.
- **`WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x` deletes**, while
  leading with a harmless-looking `WITH`.
- **`UPDATE t SET x = (SELECT y FROM z WHERE q)` has no `WHERE` of its own.**
  The only `WHERE` belongs to the subquery, so it rewrites every row. A
  substring search for `where` calls this bounded; it is not.

Each is covered by an assertion in `npm run eval:selftest`, alongside a
tokenizer that knows the difference between a `;` and a `;` inside a string
literal, and between the keyword `DELETE` and a column named `"delete"`.

## Four modes, remembered per connection

| Mode | Reads | Your writes | Generated writes |
| --- | --- | --- | --- |
| **Read-only** | run | refused | refused |
| **Guarded** *(default)* | run | ask first | ask first |
| **Unrestricted** | run | run | **still ask** |
| **YOLO** | run | run | run, unreviewed |

The `unrestricted` row is the interesting one. It is a promise you make about
your own typing, and it does not extend to SQL a model wrote: that is floored
at `guarded`, whatever the connection is set to. A `DELETE` you typed and a
`DELETE` a model inferred from a sentence are the same SQL and not the same
event, and the benchmark is the reason: 85.6% is a good score for a 7B model
on *read-only* queries, which is the easy case.

**YOLO** is the deliberate escape hatch, and the only mode that waives that
floor. In it the model executes its own SQL the moment it writes it: no
editor, no Execute click, no row count, nothing refused. It exists because the
alternative to an escape hatch is people working around the tool, and because
on a scratch database the prompts are pure friction. It is opt-in per
connection behind a one-time confirmation, and shown in red for as long as it
is on. It is also the one mode where the audit log stops being a convenience
and becomes the only record that anything happened, which is why, in YOLO,
the log records your reads too.

Provenance is sticky. Editing generated SQL does not make you its author
(someone who tweaks one clause has not read the rest), and `ai` only ever
tightens the gate. Accepting an inline suggestion makes a tab `ai` too.
Clearing the editor resets it.

A connection tagged **production** opens read-only, for you and for any agent
following the app, and turns the title bar red while it is on screen. Leaving
read-only asks first.

> **Deviation from the original plan, stated plainly:** this was specified as
> "read-only by default". Read-only by default would make the table editor,
> the app's primary function, appear broken on first launch, and a safety
> default users switch off within a minute protects nobody. `guarded` keeps
> reads instant, makes every mutation an explicit act, and leaves read-only as
> a real mode one click away in the status bar for the case it is meant for:
> pointing the app at production.

## Approval shows impact, not a shrug

"Are you sure?" is a question nobody can answer well. The dialog answers a
better one: how many rows, out of how many.

- **Bounded writes get an exact count.** The predicate that limits the write is
  the same predicate that counts what it will hit, so `DELETE FROM t WHERE p`
  is previewed with `SELECT COUNT(*) FROM t WHERE p`. That is a measurement,
  not an estimate, and the self-test checks it against a real database.
- **The total it is measured against is probed, not counted.** `12 of 200+ rows`
  means the table holds at least 200. The probe stops there, because a plain
  `COUNT(*)` on a large table is a full scan and the dialog would sit waiting
  on it. A capped total is never promoted to an exact one: an unbounded
  `DELETE` reports "affects every row", not a number the probe never reached.
- **Everything else gets the planner's estimate**, via `EXPLAIN`, never
  `EXPLAIN ANALYZE`, for the reason above.
- **Typed confirmation is rationed** to statements that destroy data with no
  predicate bounding them. Requiring it for every write would train the habit
  of typing the word without reading the sentence above it.

## The model checks its own SQL before you see it

A generated statement is compiled against the live database before it reaches
the editor. If it does not compile, the engine's own error goes back to the
model, which gets one attempt to fix it.

The important word is **compiled**, not executed. `EXPLAIN <statement>` parses
and resolves names without performing the statement, so this checks writes as
well as reads:

| Generated SQL | Caught as |
| --- | --- |
| `UPDATE orders SET nonexistent_col = 1 WHERE id = 1` | `no such column: nonexistent_col` |
| `SELECT nope FROM orders` | `no such column: nope` |
| `SELEC * FROM orders` | `near "SELEC": syntax error` |

An earlier version dry-*ran* the query instead, which meant the read-only guard
had to refuse anything but a `SELECT`, so the failure people actually hit went
uncaught: the model writes an `UPDATE`, it looks plausible in the box, and the
missing column only surfaces after you press Execute.

The rule that keeps this safe is that the checker never emits `EXPLAIN
ANALYZE`, which would execute the statement it claims to be checking. The
self-test asserts it, and demonstrates the property directly: on a physically
read-only connection, `EXPLAIN DROP TABLE orders` compiles cleanly and the
table is still there afterwards.

## Audit log

Every generated statement and every hand-made change is appended to
`<app data>/audit/sql-audit.jsonl`, one JSON object per line, readable in the
editor's **Audit** tab. Entries record the SQL, the natural-language prompt it
came from, the model or agent that wrote it, the policy in force, whether it
was allowed, approved, blocked or declined, and what actually happened.

Two limits, stated because a safety feature that overclaims is worse than none.
Append-only is a property of the API, not of the file: the file is yours, and
you can edit it. And entries hold SQL verbatim, including literal values, which
is why it never leaves the machine and is never attached to a diagnostics
bundle.

## Undo

Every change can be undone from the audit log, whoever made it: an agent, Text
to SQL, a statement you typed, an edit, insert or delete in the grid, an
import, or a new table. Just before a change runs, LiteDB saves what it is
about to change next to the log, and **Undo** on the entry puts it back.

| Change | What is saved | What Undo does |
| --- | --- | --- |
| `UPDATE`, `DELETE`, Postgres `TRUNCATE` | The rows it touches (up to 5,000), by primary key or SQLite's rowid. For an UPDATE, also the values it writes. | Puts the old rows and values back. |
| `INSERT` | SQLite: the new rows' rowids. Postgres: the new rows, returned by the statement. | Deletes the rows it added. |
| `CREATE TABLE`, `CREATE INDEX`, `CREATE VIEW` | The name. | Drops it. A table only while it holds the rows it had just after it was made. |
| `DROP INDEX`, `DROP VIEW` | The definition. | Makes it again. |
| `DROP TABLE` on SQLite | The definition, its indexes and triggers, and its rows (up to 5,000). | Makes it again with its rows. The triggers are made after the rows are back, so they do not fire on them. |
| An import | The rows it added. | Deletes them. Undo on the import's `CREATE TABLE` entry then drops the empty table. |

In a script, each statement is saved just before it runs, because the rows the
second statement changes are the rows as the first one left them. A script in
Transaction mode that fails keeps nothing, since nothing it did stayed.

Undo never overwrites newer work. A deleted row whose key has been reused, an
updated or inserted row someone has changed since, a created table that has
gained rows, or a dropped name that is in use again, is left alone. The dialog
says how much it will put back before you confirm, and the undo is itself an
entry in the log, run through the connection's safety mode.

What it does not cover. The audit entry says which applies: hover **can't undo**.

- A change of more than 5,000 rows, or a dropped SQLite table that held more.
- `ALTER TABLE`, `GRANT` and `REVOKE`, `CREATE OR REPLACE`, and objects other
  than tables, views and indexes.
- `DROP TABLE` on Postgres, which does not give back a table's full
  definition. Export the table first if you may need it.
- A Postgres table without a primary key, an INSERT into a SQLite `WITHOUT
  ROWID` table, a Postgres INSERT fed by a SELECT, upserts and `REPLACE`.
- A write inside `WITH`, and anything with `CASCADE`.
- Rows changed by cascades and triggers: only the table the statement named is
  put back.
- An editor script of more than 200 statements, which runs in one go.
- An agent's script of several statements, and an agent's Postgres INSERT,
  which run exactly as approved and so are not rewritten to return their rows.
