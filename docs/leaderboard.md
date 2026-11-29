# Local models for Text-to-SQL

<!-- Written by `npm run eval:leaderboard -- --render`. Do not edit. -->

Which local model writes the best SQL on the memory you have, scored by
execution accuracy on the [benchmark](../evals/README.md): the 97 storefront
cases and the 12 on a schema the prompts were never tuned on, with the
app's defaults (SQLite, three exemplars, one repair attempt).

No model has been scored for this page yet.

To add one, pull it in Ollama and run `npm run eval:leaderboard -- --model <name>`,
then open a pull request with the file it writes in `evals/leaderboard/`.
