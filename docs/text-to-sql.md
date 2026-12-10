# Text to SQL

**Ask AI** (`Ctrl/Cmd+K`) in the SQL editor turns a sentence into SQL against
the database you have open. Choose the provider in Settings → **AI provider**:
OpenAI, Anthropic (Claude), Google Gemini, any OpenAI-compatible endpoint (LM
Studio, vLLM, GitHub Models, Azure), or Ollama running locally, which is the
default.

When there is no model to ask, the dialog says so as it opens, before you type
a question: a hosted provider with no key saved; Ollama, or an
OpenAI-compatible server at an `http://` address (LM Studio, say), that does
not answer within 1.5 seconds; or Ollama without the model you chose, with the
`ollama pull` command that downloads it. **Open Settings** goes straight to the
AI provider tab.

## How the prompt is built

The question is not sent on its own. The prompt is built from your database:

1. **Schema.** On connection, the app reads tables, foreign keys and types.
   That goes into the system prompt, written for the dialect (Postgres or
   SQLite).
2. **Sample values** (on by default, a toggle in Settings): a few distinct
   values from short, enum-like columns, so `"Germany"` can match a stored
   `'DE'`. Emails, keys and columns that look like personal data are skipped.
3. **Retrieved examples (K=3):** worked examples from an unrelated employees
   schema, picked by how close they are to the question. The same default
   `npm run eval` uses.
4. **Compile and repair:** if the generated SQL does not compile, the engine's
   error goes back to the model once. Writes included: it uses `EXPLAIN`, not
   a dry run. See [Write safety](write-safety.md#the-model-checks-its-own-sql-before-you-see-it).

Generated SQL lands in the editor, selected, and runs only when you run it.
Its writes always ask first, even on a connection set to Unrestricted.

## Measured, not asserted

Accuracy is backed by a public, runnable benchmark in [`evals/`](../evals)
rather than asserted. It scores **execution accuracy**: the generated query
and a reference query both run against a seeded fixture database and their
result sets are compared, so any correct formulation counts, not just one
that matches a string.

`qwen2.5-coder:7b`, running locally on a 6 GB laptop GPU, on SQLite:

| | Overall | Held-out |
| --- | ---: | ---: |
| Schema context + execution-guided repair | 77.3% | 67.6% |
| \+ retrieved few-shot exemplars | **85.6%** | **76.5%** |

The held-out split was written after the prompt work and never tuned against.
On a **second schema it never saw** (different naming conventions, integer
cents, nullable dates), the same agent scores 91.7%, so the gains are not an
artifact of one database.

```bash
npm run eval:selftest              # verify the harness itself (no API calls)
npm run eval:verify                # verify the golden set (no API calls)
npm run eval -- --provider ollama  # score a local model
```

There are 109 cases across five slices (`single-table`, `joins`,
`aggregation`, `window-functions`, `ambiguous-schema`), over two fixture
schemas, runnable against SQLite or PostgreSQL with OpenAI, any
OpenAI-compatible endpoint, or Ollama. Failures are typed: a query that
answers the wrong question is reported separately from one that fails to
parse, and provider outages are left out of the score entirely.

The harness executes model-generated SQL, so it treats that SQL as hostile: a
static read-only guard, plus an engine that physically cannot write (a
read-only SQLite connection, `BEGIN READ ONLY` in Postgres).

Six experiments are written up in [`evals/README.md`](../evals/README.md),
including the two that were rejected and the case-design defects a stronger
model exposed, along with the method, the comparison rules and how to add
cases.

## In the editor

- **Explain** describes the statement under the cursor and its plan (plain
  `EXPLAIN`, so nothing runs).
- A failed query offers **Explain** and **Fix with AI**, shown side by side
  before anything changes.
- **Inline suggestions** (off by default) are described in the
  [user guide](guide.md#the-sql-editor).
