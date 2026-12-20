# Text-to-SQL evaluation harness

Measures whether LiteDB's Text-to-SQL agent produces SQL that **answers the
question**, across dialects and model providers, reproducibly.

Every number LiteDB publishes about its AI accuracy comes from this directory.
If a claim is not reproducible with the commands below, it should not be made.

## Quick start

```bash
npm run eval:selftest                  # verify the harness itself (no API calls)
npm run eval:verify                    # verify the golden set (no API calls)
npm run eval -- --provider ollama      # score a local model
npm run eval -- --provider openai --model gpt-4o-mini
npm run eval:ask -- --provider ollama  # score Ask Star's answers, with a leak check
```

Requires Node 24+ (`node:sqlite` is unflagged from 24 onwards). SQLite needs no
setup; Postgres needs `EVAL_POSTGRES_URL`.

## Current results

109 cases: 97 on the storefront fixture (63 dev, 34 held-out) and 12 on a
second, unseen `library` schema. All arms run with `--repair 1`.

### Storefront (97 cases)

| Model | Overall | dev (63) | Held-out (34) |
| --- | ---: | ---: | ---: |
| `qwen2.5-coder:7b` local | 77.3% | 82.5% | 67.6% |
| `qwen2.5-coder:7b` + `--fewshot 3` | **85.6%** | 90.5% | **76.5%** |
| `gpt-5.6-luna` cloud | 99.0% | not recorded | not recorded |
| `gpt-5.6-luna` + `--fewshot 3` | 99.0% | not recorded | not recorded |

### Unseen schema (12 held-out `library` cases)

| Model | Accuracy |
| --- | ---: |
| `qwen2.5-coder:7b` local, with or without exemplars | 91.7% |
| `gpt-5.6-luna` cloud, with or without exemplars | **100%** |

The library set is small and skews easier, so it shows the agent **transfers to
an unfamiliar schema**, suffixed keys, `full_name`, integer cents, a nullable
date. It is not evidence that the two fixtures are equally hard.

### Reading these

- **Retrieved few-shot is worth +8.3pp overall to the local model, +8.9pp on
  held-out cases.** It is worth nothing to the cloud model, which has no
  headroom left.
- **Execution-guided repair is worth +2.0pp alone, +1.1pp on top of few-shot.**
  Measured by counting cases that failed on the first attempt and passed after
  the retry:

  | Arm | With repair | Without | Gain |
  | --- | ---: | ---: | ---: |
  | local, no few-shot | 77.3% | 75.3% | +2.0pp |
  | local, `--fewshot 3` | 85.6% | 84.5% | +1.1pp |
  | cloud, both arms | 99.0% | 99.0% | 0 |

  It rescued `wf-03` and `wf-06`, both the `orders.order_id` hallucination,
  exactly the class it was built for and nothing else. It fires more often than
  it succeeds (6 retries, 2 recoveries), because a query that is wrong but
  valid produces no error to feed back. The two interventions also overlap:
  few-shot had already prevented one of those hallucinations, which is why
  repair adds less on top of it.

  **Repair only works where a correctness signal exists.** `invalid_sql` has
  one, the engine says what is wrong. `wrong_result` does not, and no retry
  loop can see it. It fired zero times across every cloud run, so it is free
  insurance against a frontier model rather than a benefit.
- Exemplars cost the cloud path 477 → 626 prompt tokens and 2.1s → 3.2s per
  query, for no gain. Do not enable them on a strong model.

The cloud figures were measured **before** `wf-22` was disambiguated (its
wording invited multiplying `PERCENT_RANK` by 100). It was the single remaining
cloud failure, so the next cloud run should land at or near 100% on the
storefront set. That has not been re-measured and is not being claimed.

## What is measured

**Execution accuracy.** The generated query and the reference query are both
executed against the same fixture database, and their result sets are compared.

This is deliberate. String similarity and AST comparison both punish correct
answers for being phrased differently, `EXISTS` instead of `IN`, a CTE instead
of a subquery, a different join order, and reward memorised surface form. What
a user cares about is whether the rows are right.

The tradeoff is that execution accuracy accepts a query that is right on this
fixture and wrong in general. That is why the fixture is designed with the
distinctions that matter (see *Ambiguity* below) rather than being random data.

### Comparison rules

| Rule | Behaviour | Why |
| --- | --- | --- |
| Column names | Ignored | The model may alias freely; `AS total` vs `AS sum` is not an error. |
| Column order | Significant | Projection order is part of what was asked. |
| Row order | Significant only when the question pins it | `ordered: true` on the case; otherwise rows are canonically sorted. |
| Numeric type | Normalised | Postgres `NUMERIC` (`'188.00'`) and SQLite `REAL` (`188`) must compare equal. |
| Floats | 6 decimal places | Stops `AVG()` drift from failing a correct answer. |
| `NULL` | Distinct from `0` and `''` | Collapsing them would hide real join bugs. |

### Outcome taxonomy

A single pass/fail number hides which problem you have, so failures are typed:

| Outcome | Meaning | Counted against the model |
| --- | --- | --- |
| `pass` | Result set matched the reference | No |
| `wrong_result` | Valid SQL, answered the wrong question | Yes |
| `invalid_sql` | Did not execute, bad syntax, unknown column | Yes |
| `guard_rejected` | Not a single read-only statement | Yes |
| `api_error` | Provider or transport failure | **No**, excluded from the denominator |

Separating `wrong_result` from `invalid_sql` matters: the first is a reasoning
failure, the second is usually a schema-context failure, and they are fixed in
completely different places. Excluding `api_error` matters because a rate limit
is not a model mistake, and letting it depress the score makes runs
incomparable.

## The fixture

A small storefront: `customers`, `categories`, `products`, `orders`,
`order_items`, `payments`, `reviews`. Seed data is hand-written and fixed, so
every run sees identical rows.

Both dialects load the same `seed.sql`; only the DDL differs.

### Ambiguity is deliberate

The schema is built so that a model cannot succeed by pattern-matching column
names:

- **`name`** exists on `customers`, `products` and `categories`.
- **`status`** exists on `orders` and `payments`, with overlapping values.
- **`created_at`** exists on `customers`, `products` and `reviews`.
- **`orders.total`** is denormalised and can disagree with the sum of its line
  items, and for exactly one order in the fixture, it does.
- **`products.price`** is current; **`order_items.unit_price`** is historical.
  They differ in the seed data, so "the price actually paid" is a real
  distinction rather than a trivia question.

The `ambiguous-schema` slice exists to measure precisely this, and it is the
slice that separates models most sharply.

## Slices

| Slice | dev | held-out | Probes |
| --- | ---: | ---: | --- |
| `single-table` | 10 | 4 | Filters, projections, ordering, simple aggregates |
| `joins` | 10 | 4 | Inner/outer joins, anti-joins, `NOT EXISTS` |
| `aggregation` | 10 | 4 | `GROUP BY`, `HAVING`, multi-table aggregates |
| `window-functions` | 25 | 18 | Ranking and ties, `LAG`/`LEAD`, explicit `ROWS` frames, `NTILE`, `FIRST_VALUE`, percentiles, running totals, per-partition top-N |
| `ambiguous-schema` | 8 | 4 | Whether the right column was chosen at all |

**109 cases: 97 storefront (63 dev, 34 held-out) plus 12 on the `library`
fixture, which are entirely held-out.** Held-out cases were written after the
prompt and exemplar work and must never be tuned against. The harness does not
change as cases are added, since a case is a JSON object.

### Historical: the 63-case set

Everything from here to *Agreement with the reference* was measured on the
earlier 63-case set, before the held-out split was widened and four ambiguous
questions were fixed. It is kept because the experiments and their reasoning
still stand, but for figures that are current, see **Current results** above.

#### Result: qwen2.5-coder:7b, SQLite, 63 cases

| Slice | Accuracy |
| --- | ---: |
| `single-table` | 100% (10/10) |
| `joins` | 100% (10/10) |
| `aggregation` | 100% (10/10) |
| `ambiguous-schema` | 87.5% (7/8) |
| **`window-functions`** | **52% (13/25)** |
| Overall | 79.4% (50/63) |

Overall accuracy is **not comparable across case-set versions**, expanding
`window-functions` from 6 to 25 cases moved that slice from 14% of the set to
40%, which pushed the overall number down even as per-slice accuracy improved.
Compare slices, not totals.

The window-function failures share one mechanism: the model **substitutes a
`GROUP BY` aggregate or a self-join for a window function**, then loses the
per-row output the question asked for. `wf-14` answers "each product and how
many products are in its category" with a `GROUP BY` returning 5 rows instead
of 12; `wf-16` and `wf-17` return `MAX(price)`/`MIN(price)` where the question
asked for the product *name*; `wf-07`, `wf-11`, `wf-18` and `wf-21` all reach
for self-joins.

A second, narrower failure repeats three times (`wf-03`, `wf-06`, `wf-21`): asked
for "the order id", the model writes `orders.order_id`. That column does not
exist on `orders`, but `order_id` *does* exist on `order_items`, so this is
cross-table name bleed rather than pure invention.

### Tested and rejected: qualified column names

The obvious fix for that bleed is to render columns as `orders.id` rather than
bare `id`, on the theory that bare names under a table header bind weakly.
`--qualified` implements it. Result over 63 cases:

| Schema format | Accuracy | Window slice | Avg prompt tokens |
| --- | ---: | ---: | ---: |
| Bare column names | 79.4% | 52.0% | 478 |
| `--qualified` | 81.0% | 56.0% | 519 |

The mechanism was confirmed where predicted: `wf-03` and `wf-06`, both
`orders.order_id` hallucinations, were fixed, and `wf-07` with them. But the
same failure moved rather than disappeared, `wf-02` **gained** `order_id`
having previously been correct, and `wf-10` swapped a working self-join for a
correlated subquery whose inner `orders.order_date` silently rebinds to the
inner table.

Net +1 case for +8.6% tokens on every request, with three fixed and two broken.
The intervention perturbs failures roughly at random with a slight positive
bias; it does not remove the class. **Not adopted as the default**, and the
flag is kept so the experiment can be re-run against a stronger model or a
larger case set, where the result may differ.

### Factorial test: directive vs execution-guided repair

Two interventions against the window-function failures, tested alone and
together on the same 63 cases.

- `--directive` adds anti-substitution guidance to the system prompt, steering
  toward window functions and away from GROUP BY and self-joins.
- `--repair N` feeds engine errors back to the model for up to N extra
  attempts. It fires **only on execution failure**, a query that runs but
  answers the wrong question produces no error, so there is nothing to repair.

| Arm | Accuracy | Window slice | Avg prompt tokens | Wall clock |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 79.4% | 52% | 478 | 133s |
| `--directive` | 79.4% | 56% | 612 (+28%) | 145s |
| **`--repair 1`** | **81.0%** | **60%** | **514 (+7.5%)** | 146s |
| Both | 81.0% | 60% | 657 (+37%) | 143s |

One case (`jn-06`) is excluded from the comparison: it passes in the baseline
invocation and fails in all three arms on a byte-identical prompt, which makes
it a cross-invocation coin flip rather than an effect of either intervention.
Net of that, case by case:

| Arm | Fixed | Broken | Net |
| --- | --- | --- | ---: |
| `--directive` | `wf-06`, `wf-15` | `wf-19` | +1 |
| `--repair 1` | `wf-03`, `wf-06` | none | +2 |
| Both | `wf-03`, `wf-06`, `wf-15` | `wf-19` | +2 |

**Repair wins, and the directive adds nothing on top of it.** Both arms score
identically to repair alone while costing 37% more prompt tokens on every
request. Repair's cost is paid only by failures, 4 of 63 cases retried, so it
is a fraction of the directive's, which taxes all 63.

Two details worth keeping:

- The directive's regression is not a new failure class. `wf-19` broke by
  writing `orders.order_id`, the *same* cross-table bleed already documented
  above. The guidance perturbed a case that had been avoiding it rather than
  introducing anything novel, the same shuffling seen with `--qualified`.
- Repair's boundary is visible in `wf-21`. It was `invalid_sql`, got repaired
  into valid SQL, and landed on `wrong_result`: `SELECT customer_id, id AS
  order_id FROM orders ORDER BY customer_id, order_date DESC LIMIT 2`, a
  global `LIMIT 2` instead of two rows per customer. The error signal fixed the
  syntax and could say nothing about the logic. That is the technique working
  exactly as far as it can and no further.

Repair also cut `invalid_sql` from 3 cases to 1, which is the class it targets.
It leaves the dominant `wrong_result` class untouched, and nothing here reached
it, consistent with both prompt-level experiments above.

### Retrieved few-shot: the intervention that worked

`--fewshot K` retrieves up to K worked examples from `src/lib/fewShot.ts` and
injects them as conversational turns before the question. Retrieval is lexical
tag overlap, deterministic, no model load. Exemplars are written against an
**unrelated employees/departments schema**, so they teach the shape of an
answer and cannot leak one.

All arms below run with `--repair 1`:

| Arm | Accuracy | Window slice | Avg prompt tokens | Wall clock |
| --- | ---: | ---: | ---: | ---: |
| Baseline (no repair) | 79.4% | 52% | 478 | 133s |
| `--repair 1` | 81.0% | 60% | 514 | 146s |
| `--fewshot 2` | 87.3% | 76% | 671 | 152s |
| **`--fewshot 3`** | **90.5%** | **84%** | **666** | 153s |
| `--fewshot 4` | 90.5% | 84% | 680 | 164s |

**K=3 is the plateau.** A fourth exemplar buys nothing and costs latency.

Against `--repair 1` alone, three exemplars fixed `wf-07`, `wf-14`, `wf-15`,
`wf-16`, `wf-17`, `wf-18` and `wf-23`, and broke `wf-03`, net +6 cases. Those
seven are precisely the GROUP-BY-and-self-join substitutions that the directive,
the qualified schema and the sample values had all failed to move. `wrong_result`
fell from 11 cases to 2.

The contrast exemplar earned its place: `aggregation` and `single-table` both
stayed at 100%, so demonstrating window functions did not push the model into
using them where `GROUP BY` is correct, the exact regression the anti-
substitution directive caused.

#### Held-out validation

The dev numbers above are tuned-on. `evals/cases/window-holdout.json` is an
18-case `split: test` set written afterwards to cover **function surface rather
than observed failures**, weighted deliberately toward window functions no
exemplar demonstrates. Run it with `--split test`.

| Arm | Held-out accuracy |
| --- | ---: |
| `--repair 1` | 38.9% (7/18) |
| `--repair 1 --fewshot 3` | **55.6% (10/18)** |

Set against the dev slice, 52% → 84%:

**Roughly half the improvement generalises.** +32pp where the exemplars were
tuned, +16.7pp on questions they were not. Anyone quoting 84% as the method's
accuracy is quoting a number that includes its own tuning.

The interesting part is *which* cases few-shot fixed. Four of the five use
functions no exemplar contains: `NTILE` (`wh-02`), `PERCENT_RANK` (`wh-03`), a
window used as a filter (`wh-11`), and a centred `ROWS ... FOLLOWING` frame
(`wh-18`). The exemplars are not teaching syntax to copy, they are teaching
*that a window function is the right tool here*, and the model supplies the
function it needs. That is a stronger claim than pattern matching, and it is
what makes the technique worth keeping.

Two cases regressed, and both are demonstration bias rather than noise:

- **`wh-05`** wants a two-row frame. Without exemplars the model wrote the
  correct `ROWS BETWEEN 1 PRECEDING AND CURRENT ROW`. With them it pattern-
  matched the `LAG` exemplar into `amount + LAG(amount) OVER (ORDER BY id)`,
  wrong ordering column, wrong shape. A superficially similar exemplar pulled
  it off a correct answer.
- **`wh-08`** moved *toward* the better mechanism, a correlated subquery
  became a partitioned window, but dropped the `100.0 *` and added a stray
  column. Right tool, wrong projection.

So demonstrations carry a real cost: they transfer the nearest pattern, which
is wrong when the question is a near neighbour of an exemplar rather than an
instance of it. At K=3 the trade is clearly positive (5 fixed, 2 broken), but
it is a trade, not a free win.

#### Local vs cloud, on the held-out set

The same 18 held-out cases, two models, with and without exemplars:

| Model | `--repair 1` | `--repair 1 --fewshot 3` |
| --- | ---: | ---: |
| `qwen2.5-coder:7b` (local, 6 GB GPU) | 38.9% (7/18) | 55.6% (10/18) |
| `gpt-5.6-luna` (cloud) | 88.9% (16/18) | 94.4% (17/18) |

*(Measured on the 18-case window-only held-out set, before the ambiguous
questions were fixed and the held-out split was widened. See **Current
results** at the top for the figures that stand.)*

Three things fall out of this.

**The privacy/quality gap is 50 points at baseline**, and few-shot does not
close it: a local 7B with exemplars still scores 33 points below a frontier
model without them. For window-function work on a 6 GB card, "run it locally"
costs real accuracy, and now there is a number attached to that rather than an
intuition.

**Retrieved few-shot is not only a small-model crutch.** It helped the cloud
model too, +5.6pp, which is a smaller absolute gain simply because there was
less headroom. The technique generalises upward; the size of the win does not.

**The entire `invalid_sql` class is a small-model problem.** Execution-guided
repair fired **zero times** across both cloud runs, the model never emitted
SQL that failed to execute. Repair earns its keep locally and is dead weight
against a frontier model, which is a routing argument, not an argument against
repair.

One case reverses direction and is worth recording. `wh-05` is where
demonstration bias hurt the local model, which copied the `LAG` exemplar
instead of writing an explicit frame. The cloud model gets `wh-05` **wrong
without exemplars and right with them**, it treats a near-neighbour exemplar
as guidance rather than a template. So demonstration bias is itself a
capability-dependent failure, not a property of the technique.

Cost of the exemplars on the cloud path: 482 → 683 prompt tokens, and 1.9s →
2.3s per query.

#### The caveat that matters

**The exemplar library was written after reading the failure list.** Its five
window exemplars map onto the observed failure modes almost one to one:
`COUNT(*) OVER` for `wf-14`, top-N-per-group for `wf-04`/`wf-21`, `LAG` for
`wf-06`/`wf-11`, `FIRST_VALUE` for `wf-16`/`wf-17`, running total for
`wf-02`/`wf-18`. That is tuning against the test set, and 84% on this slice is
therefore an **optimistic** estimate of what a user with an unseen question
would get.

What the number does support: these failures are reachable by demonstration
rather than being a hard capability ceiling. What it does not yet support: a
claim about unseen questions. Closing that needs held-out window cases written
without reference to the exemplars, the natural next use of the remaining
budget toward 120 cases.

**Update:** that held-out set now exists. On 34 storefront cases written after
the exemplars, and 12 more on an entirely unseen schema, retrieved few-shot is
worth +8.9pp, so it is now the default in both the harness and the app. The
dev-set figure remains optimistic; the held-out one is the claim.

### Agreement with the reference is not the same as correctness

Running a frontier model against the set exposed three cases where the
*question* was defective, not the answer:

- **`ag-03`**, "the average review rating for each product name." The
  reference inner-joins, returning the 10 reviewed products. The model
  left-joined, returning all 12. Both readings are defensible.
- **`ag-05`**, same shape, with `COALESCE(..., 0)` for never-sold products.
  The model's reading is arguably the better one.
- **`wh-17`**, "each customer id, their order id, and the total of their most
  recent order" reads naturally as one row per customer, which is what the
  model produced. The reference returns one row per order.

All three were scored as failures. All three were mine.

The local model passed `ag-03` and `ag-05` only because it happened to share
the same assumption the reference encodes. That is the trap: a weaker model
agreeing with you looks like validation, and it is really just correlated bias.
**It took a stronger model to reveal that the golden set silently encodes one
particular reading of an ambiguous question.**

The fix is to disambiguate the question, never to relax the reference toward
whatever the model produced, that would turn the benchmark into a record of
model behaviour rather than a test of it. `wh-17` is a held-out case, so
correcting it means it has now been looked at; that is defensible for repairing
a broken instrument, but it is not a licence to tune.

Practical consequence for anyone extending the set: if two competent engineers
could read a question two ways, the case is broken, and you will not find out
until a model is good enough to pick the other one.

## Sample values

The schema context includes a few distinct values for columns that are genuine
enumerations, because names and types alone cannot resolve them: asked for
"customers in Germany" against a column storing `'DE'`, the model can only
guess. Eligibility is decided in `src/lib/schemaSamples.ts`, shared with the
app, so the benchmark measures what ships.

Selection is deliberately narrow, and the first implementation was not narrow
enough. It emitted every customer name, every product name, review free text
and, because SQLite stores dates in `TEXT` columns, every date, tripling the
prompt and putting personal data in it. The current rules require a column to
have fewer distinct values than the table has rows (a unique `name` column in
an 8-row table is an identifier, not an enum), reject date-shaped and
prose-shaped values, and skip columns whose names suggest secrets or PII.

Measured on `qwen2.5-coder:7b` / SQLite, temperature 0, on the 44-case set that preceded the window-function expansion:

| Schema context | Accuracy | Avg prompt tokens |
| --- | ---: | ---: |
| Names and types only (`--no-samples`) | 84.1% | 433 |
| Curated sample values | 86.4% | 475 |
| Unfiltered sample values (rejected) | 90.9% | ~1270 |

The curated setting fixed exactly the two cases it was designed to fix
(`st-01`, `jn-09`, both country-code lookups), and regressed one unrelated
join (`jn-06`), for a net of one case.

That regression is worth being precise about. It was real and repeatable *on
the 44-case set*, `jn-06` passed with `--no-samples` and failed with samples,
deterministically. But on the 63-case set it passes with samples. Same prompt,
different outcome, because the surrounding request sequence differs. So it is
better read as **prompt-sensitivity on a knife-edge case than as a systematic
regression**: the two country-code fixes are the durable result, and the third
case is a coin that this prompt change happened to flip.

The unfiltered row is the honest awkward result: it scored highest. It is
rejected anyway because it leaks personal data and triples prompt cost, but it
raises a real question this harness cannot yet answer, whether the gain came
from the *values* or simply from more schema text reinforcing table structure.
Distinguishing those needs a padding control, and a larger golden set than 44
cases before any of these differences should be treated as settled.

## Safety

The harness executes text produced by a language model, so it assumes that text
is hostile. Two independent layers:

1. **Static guard** (`../src/lib/sqlGuard.ts`), the statement must be a single
   statement beginning with `SELECT` or `WITH`, with no write keyword anywhere
   in it after comments and quoted spans are blanked out. Whole-statement
   matching is required because Postgres permits data-modifying CTEs.
2. **Engine enforcement** (`src/fixture.ts`), SQLite runs on a read-only
   connection to a throwaway temp file; Postgres runs every query inside a
   `BEGIN READ ONLY` transaction that is always rolled back. Queries take
   turns on its one client and each must be a single statement, because
   overlapping runs, or a `COMMIT` stacked in front of a write, would let the
   write out of the transaction.

Either layer alone is insufficient, and the self-test asserts both. The guard's
keyword scan was silently dead when first written, a `\b` in a template literal
is a backspace character, not a word boundary, and the self-test is what caught
it. That is the argument for testing your measuring equipment.

### The app's write-safety layer is tested here too

The harness needs to refuse generated writes; the app needs to *classify* them
and ask. Both use the same modules, so the self-test covers both, a benchmark
and a guardrail that disagree about what `DELETE` means would be worse than
either alone.

`npm run eval:selftest` runs about 450 checks. Many of them cover the layer
described in [Write safety](../docs/write-safety.md): the tokenizer, the
statement classifier, the policy table, and the impact preview. Six of those
run the preview against the real fixture database and check that the row count
it reports equals the count the predicate actually matches, a number shown to
a user about to destroy data has to be right, not merely well-formed.

Three assertions exist because the case fails *open*, making a dangerous
statement look safe:

| Statement | Naive reading | What it does |
| --- | --- | --- |
| `EXPLAIN ANALYZE DELETE FROM t` | a read | deletes |
| `WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x` | a read | deletes |
| `UPDATE t SET x = (SELECT y FROM z WHERE q)` | bounded by a `WHERE` | rewrites every row |

## Ask Star

`npm run eval:ask` scores the chat agent rather than one query. It runs the
app's own loop (`src/lib/askStar/loop.ts`), with the app's masking and
request shape, against the storefront fixture. Each of the 21 cases in
`ask/cases.json` asks one or more questions in one conversation and passes
when the last answer mentions every expected fact: a number however it is
written ("two" counts for 2), a word as a whole word, a short code such as
`DE` in capitals.
Each case has a reference query, and `eval:selftest` checks every expected
fact against it, so a wrong expectation fails before any model is asked.

Cases cover counts, totals, ties, a name or email that only exists in a
result row, ones typed in the question (whole, in lower case, by first name
only), a follow-up, and two changes, which pass only when Star offers the
statement and runs nothing.

Measured on 2026-12-19, on a self-hosted server, one run each:

| Model | Masked | Not masked | Cases with a name or email sent, masked / not |
| --- | ---: | ---: | ---: |
| `qwen4-35b-a3b` | 21/21 | 21/21 | 0 / 10 |
| `qwen4-35b-a3b`, SQL in text | 21/21 | not run | 0 / not run |
| `qwen3.8-27b` | 21/21 | 21/21 | 0 / 10 |

Read these as "it works", not as a ranking: the set is small, the questions
are short, and it was used to fix the agent. The first masked run, on 17 cases,
sent one name the name model had missed ("Move Grace Okoro to Ghana."). That
is why a question is now also compared with the database's own private columns
(`src/lib/privacy/lookup.ts`), and why the leak check counts half a name.

Every request is captured. With masking on (the default, as in the app for a
hosted provider), the run fails if any customer name or email from the
fixture appears in one, in any case, a first or last name included. `--no-mask` sends values as they are, to measure what
masking costs in accuracy; its leak count shows what masking prevents. The
name model is 15 MB and downloads from Hugging Face on the first masked run;
`--no-names` skips it, which leaves names in questions to the comparison with
the database.
`--text` starts without tool calls, as the app does for a model that refused
them. Results go to `results/ask-<provider>-<model>-<masked|unmasked>.json`.

### Hard questions

Star got all 21 of those right, so they could no longer tell a better agent
from a worse one. `npm run eval:hard` asks harder questions of a database Star
had not been worked on with: a clinic group, 28 tables, 159 columns and 92,407
rows, generated by `src/clinicData.ts`. It is awkward in the ways real ones
are. Statuses are numbers explained in a lookup table, money is in cents and
two currencies, refunds are negative rows, old appointments sit in an archive
table whose ids overlap with the live one, some shift times are Unix
timestamps, test and merged records are mixed in, two patients share a name,
and a few messages contain instructions aimed at an AI.

There are 48 cases: 24 skills (double-counting joins, medians, runs and gaps,
date ranges, the latest of each, "not in the data", planted instructions,
changes, follow-ups, French and Spanish) with two questions each. One of each
pair is **open** and was used to improve Star. The other is **sealed**: while
Star was being changed, only its total was printed and its answers were not
read. Every question is asked three times. An answer passes when it states
every fact the reference query returns. A change passes when running the
offered SQL on a copy of the database leaves the same rows as the right
statement does.

Sealed questions, measured on 2026-12-19 on a self-hosted server, masked:

| Model | Before | After | Right all three times, before / after |
| --- | ---: | ---: | ---: |
| `qwen4-35b-a3b` | 62/72 (86.1%) | 69/72 (95.8%) | 19/24 / 21/24 |
| `qwen3.8-27b` | 63/72 (87.5%) | 69/72 (95.8%) | 18/24 / 21/24 |
| Both | 125/144 (86.8%) | 138/144 (95.8%) | |

On the open questions, which Star was tuned on, both models together went from
128/144 (88.9%) to 141/144 (97.9%).

**How sure that is.** Three tries at one question are not three questions, so
the intervals count questions. "After" is 95.8% with a 95% interval of 79.8 to
99.3. The gain of 9 points has an interval of -1 to +21 (paired bootstrap over
the 24 questions, `--compare`): probably real, not proven. It comes from 7
questions that got better and 4 that got slightly worse, by one or two of their
six tries. Other limits: the same author wrote both halves and the fixes, it is
one SQLite database, both models are from one family, and only the facts asked
for are graded, so a wrong supporting detail ("across 930 invoices", when it
was 930 lines) does not fail an answer.

**After that**, on 2026-12-20, two rules of the prompt were reworded: how Star
writes a change, now that it can be reviewed and run from the chat, and that
LiteDB draws charts itself. The open questions were asked again with
`qwen4-35b-a3b`: 70/72 (97.2%), against 71/72 before. The difference has an
interval of -8 to +4 points, so it shows nothing either way. The same day a
rule about Undo was added, and the results of counts and comparisons on private
columns stopped being masked: 71/72. The sealed questions had been read by then
and were not asked again.

**What changed between the two runs**, all in the app itself:

- A number in the answer that no query returned, and that cannot be worked out
  from what they did return, sends the answer back to the model once. If it is
  still unexplained, the app says so under the answer (`askStar/grounding.ts`).
  One early answer stated 1,590 hours when the query had returned 1,170.
- The local lookup of names also says which table a person is in, and whether
  two people share the name. Before, the models looked for a named doctor in
  `patients`, and none of the six tries at that question was right.
- Up to 8 queries a question instead of 5, and rules about status codes, cents
  and archive tables.
- Columns that are part of a composite key are sampled, so the meaning of a
  code in a lookup table reaches the model.

It costs more: 3.3 queries a question instead of 2.3, and about 8,700 prompt
tokens instead of 6,550. The median answer takes 7 to 8 seconds.

**Masking.** No patient or staff name, email, phone number or medical record
number appeared in any of the 1,078 requests of the final 288 runs. Record
numbers were not masked, or checked for, when this set was first run: they were
found here, masked, and added to the check.

Without masking (`--no-mask`), 85 of 288 runs sent at least one. Masking cost
no accuracy that shows: 279 of 288 right with it, 270 without. That does not
mean masking helps. The lookup that says which table a person is in only runs
when masking is on, so without it both models still missed the question about a
named doctor every time.

**The grader has been wrong too.** Answers were read by hand, passes included.
That found a pass that took refunds off twice, and a pass that led with 431
patients and gave the right 343 only as an aside. Both now fail (`wrong` in
`src/hardCases.ts`), every saved run was graded again the same way
(`--regrade <tag>`), and the tables above are after that. The second was found
in the sealed half after Star was frozen, and cost Star one right answer.

```bash
npm run eval:hard -- --provider openai-compatible --model <name> --split all --trials 3 --jobs 4 --tag mine
npm run eval:hard -- --regrade mine
npm run eval:hard -- --compare before mine
```

`--split open` is the default. `--case <id>`, `--no-mask`, `--no-names` and
`--text` work as above. `--compare` takes saved tags, several models joined
with a comma: `--compare before-a,before-b after-a,after-b`.

## Reproducibility

- **Frozen clock.** The prompt embeds a date. It is pinned (`EVAL_DATE`,
  default `2024-09-01`) so a case that depends on "this year" cannot start
  failing in January.
- **`temperature: 0`, `top_p: 1`**, matching the shipped app.

  Measured on this setup, reproducibility is better than expected but has a
  sharp edge. `--repeat 3` over 63 cases produced **0 flaky cases and sd
  0.0pp**, twice. Two separate invocations of the same case set also matched
  exactly. But one case (`jn-06`) failed in the 44-case runs and passed in the
  63-case runs on a byte-identical prompt.

  The pattern that fits: results are reproducible **for a fixed case set**, and
  change only when the sequence of requests around a case changes, consistent
  with server-side KV-cache reuse rather than sampling. So an A/B on the same
  case set is trustworthy; a number compared across case-set versions is not.

  **`--repeat N` therefore measures within-invocation stability, not the noise
  that actually matters.** It loops inside one process against a warm model, so
  at temperature 0 it will almost always report zero variance. It earns its
  keep against hosted providers and any temperature above 0; for cold-start
  variance, run the CLI separately with different `--tag` values and compare.
- **Shared prompt code.** The harness imports `buildTextToSqlMessages` from
  `src/lib/promptBuilder.ts`, the same function the desktop app calls. If it
  grew a Tauri or DOM dependency the harness would stop measuring shipped
  behaviour, which is why that module is kept free of both.
- **References verified first.** Every reference query is executed before any
  model call. A broken reference fails the run in about a second instead of
  after paying for a full set of completions, and can never be misreported as
  a model failure.

## Adding a case

Append to the relevant file in `cases/`:

```json
{
  "id": "ag-11",
  "slice": "aggregation",
  "difficulty": "medium",
  "question": "Which customers spent more than 500 in total?",
  "sql": "SELECT c.name FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.name HAVING SUM(o.total) > 500",
  "ordered": false,
  "notes": "Optional: record the trap the case is testing."
}
```

Use the object form of `sql` (`{ "sqlite": "...", "postgres": "..." }`) only
when the dialects genuinely diverge. Then run `npm run eval:verify`.

Two rules: the question must be answerable from the schema alone, and the
reference must be *a* correct answer, not the only one. The comparator accepts
any query producing the same rows.

## CLI

| Flag | Default | Meaning |
| --- | --- | --- |
| `--provider` | `ollama` | `openai`, `openai-compatible`, `ollama` |
| `--model` | provider default | Model override |
| `--dialect` | `sqlite` | `sqlite` or `postgres` |
| `--slice` | all | Restrict to one slice |
| `--difficulty` | all | `easy`, `medium`, `hard` |
| `--limit` | all | Cap the number of cases |
| `--concurrency` | `4` | Parallel in-flight requests |
| `--tag` | derived | Output filename stem |
| `--no-samples` | off | Omit sample values from the schema context (A/B control) |
| `--qualified` | off | Render columns as `table.column` (A/B; see *Tested and rejected*) |
| `--repeat` | `1` | Repeat the set N times; reports mean, range and flaky cases |
| `--directive` | off | Add anti-substitution guidance (A/B; see *Factorial test*) |
| `--repair` | `1` | Extra attempts after an engine error (execution-guided repair) |
| `--no-repair` | off | Disable repair (A/B control) |
| `--fewshot` | `3` | Retrieve K worked exemplars into the prompt (see *Retrieved few-shot*) |
| `--no-fewshot` | off | Disable exemplars (A/B control) |
| `--split` | all | `dev` or `test`. Never tune against `test` |
| `--verify-references` | off | Check the golden set and exit |

`npm run eval:schema` prints the schema block exactly as the model receives it,
which is the fastest way to see what a prompt change actually did.

### Credentials

| Provider | Environment |
| --- | --- |
| `openai` | `OPENAI_API_KEY` |
| `openai-compatible` | `OPENAI_BASE_URL`, optional `OPENAI_COMPAT_API_KEY` or `OPENAI_API_KEY` |
| `ollama` | none (`OLLAMA_HOST` to override the endpoint) |

`--provider github` is refused. GitHub Models shut down in July 2026. Point
`openai-compatible` at whatever replaced it for you (OpenRouter, Foundry, a
local server).

Results are written to `results/<tag>.json` and `results/<tag>.md`.

## CI

- **Every pull request** runs the self-test and golden-set verification, on
  SQLite and on a Postgres service, for both fixtures. No credentials, no cost.
- Scored runs (`npm run eval` with a live provider) are local or manual only;
  they are not scheduled in GitHub Actions.
