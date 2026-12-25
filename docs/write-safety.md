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
| `session` | transaction control, `SET`, a query that calls `set_config()`, `PRAGMA` writes, and any `PRAGMA` not known to only read |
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

Provenance follows the text, statement by statement. A statement is `ai`
while a model wrote at least half of it, or while it still holds at least half
of one answer a model gave. Editing generated SQL does not make you its author
(someone who tweaks one clause has not read the rest), and accepting an inline
suggestion makes the statement you were typing `ai`. Typing or pasting your
own SQL over most of it makes it yours, and Undo brings the model's text back
as the model's. A run with any `ai` statement in it is gated as generated, so
`ai` only ever tightens the gate, and the audit log names each statement's own
author.

A connection tagged **production** starts read-only, for you and for any agent
following the app, and turns the title bar red while it is on screen. Leaving
read-only asks first. The database can hold the same line on its own, when the
agent signs in as a role that can only read:
[Least privilege for agents](least-privilege.md).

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
  on it. A count that reaches the probe stands alone, `1,204 rows`: "1,204 of
  200+" would only say the probe stopped first. A capped total is never
  promoted to an exact one: an unbounded `DELETE` reports "affects every row",
  not a number the probe never reached.
- **Everything else gets the planner's estimate**, via `EXPLAIN`, never
  `EXPLAIN ANALYZE`, for the reason above.
- **What you approve is what runs.** When the rows were counted exactly, the
  write is held to that count as it runs. If the data changed in between and
  it would change more rows, it is rolled back, nothing changed, and it asks
  again with the new count. Fewer rows go through: a row someone else already
  deleted is not one more change. Nothing is locked while the dialog waits.
  Inside a transaction you opened yourself, the count is reported and the
  commit is yours.
- **Typed confirmation is rationed** to statements that destroy data with no
  predicate bounding them. Requiring it for every write would train the habit
  of typing the word without reading the sentence above it.

A change Star writes in the chat gets the same card from **Review and run**,
in every mode: the statement is a model's, and nobody has read it yet.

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

Every change goes through the same Undo, whoever made it: a statement you
typed, Star's Text to SQL, a change Star suggested in the chat, an agent over
MCP, an edit, insert or delete in the
grid, an import, or a new table. **Undo** is on the message right after the
change and on its entry in the Audit tab.

It works by comparison. LiteDB looks at every table the change could touch
just before it and just after it, and keeps the difference. It follows the
foreign keys that cascade and the tables that triggers name, so an upsert, a
write inside `WITH`, a script, a cascade and a trigger's side effects are
undone together. For a change of rows both looks run inside the write's own
transaction (on Postgres at `REPEATABLE READ` when that transaction is
LiteDB's own), so someone else's commit in between is not taken for yours. If
Postgres refuses because someone changed the same row, the write is tried
again. Every value is saved as the SQL the database itself writes for it, so a
microsecond, an array or a 30-digit decimal comes back exactly.

| Change | What Undo does |
| --- | --- |
| `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `MERGE`, upserts, `REPLACE`, `WITH` | Puts every table it touched back, cascades and triggers included. |
| A script an agent runs | One Undo, on its last change, for all of it. |
| `CREATE` of a table, index, view, trigger, function, procedure, sequence, type or schema | Drops it. A table only while it holds exactly the rows it had. |
| `DROP` of those, with `CASCADE` or not | Makes it again with its rows, constraints, indexes and triggers, and what `CASCADE` took along. |
| `ALTER TABLE`, `CREATE OR REPLACE`, renames | Reverses it, and puts back the values of a dropped or converted column. |
| An import | Takes its rows out again. |
| An undo of rows | Does the change again. |

Undo never overwrites newer work. A row changed since is left alone, a key used
again is left alone, and an inserted row that newer rows depend on is not
deleted from under them. A schema change is undone only if what it changed is
still as it left it. The dialog says what will be put back before you confirm.
A change inside a transaction you have open can be undone once you commit it;
if you roll it back there is nothing left to undo, and it says so.

What it does not cover. The approval dialog says so **before** you run it, and
the audit entry says why under **can't undo**:

- A change of more than 5,000 rows, or a drop or conversion of a table or
  column in a table that holds more. A few rows of a table of any size are
  fine when the statement says which ones: a `WHERE` on that table, listed
  keys, or new auto-increment keys. A trigger that writes to a table of more
  than 5,000 rows, and a `DO` or `CALL` in a database that has one, are not.
- `GRANT`, `REVOKE`, `COMMENT`, row security policies, roles, databases,
  extensions and domains, a new value in a Postgres enum, moving a table to
  another schema, a changed generated or identity column, partitioned tables
  that are dropped, virtual tables, temporary objects, and `PRAGMA`. A table
  dropped and made again on Postgres does not get its permissions back.
- On MySQL and SQL Server, another database than the open one. MySQL and Oracle
  commit each `CREATE`, `ALTER` and `DROP` by themselves, so undoing one takes
  several steps, and a failure part way is reported as such.
- On SQL Server and Oracle, what a trigger writes when the account may not read
  its code. The dialog names the trigger.
- What a function writes when a `SELECT` calls it, or through dynamic SQL in a
  trigger, since the tables are not named where LiteDB can see them. Triggers
  are switched off while rows go back on SQLite, Postgres (which takes owning
  the table) and SQL Server (which takes ALTER on it). On MySQL and Oracle they
  run, so a log a trigger writes gains entries.
- An editor script of more than 200 statements, which runs in one go.
- For a write LiteDB brackets with two looks outside its own transaction (DDL,
  and a transaction you opened yourself), another program's change to the same
  table at that moment is taken for part of it. The dialog lists the rows.

A table too large to look at whole, where the statement does not say which rows
it writes, falls back to saving the rows it names; the dialog then says that
cascades and triggers are not covered.
