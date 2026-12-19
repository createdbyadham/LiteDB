#!/usr/bin/env node
// Ask Star on hard questions, over a 28 table clinic database.
//
//   npm run eval:hard -- --provider openai-compatible --model <name>
//   ... --split open | sealed | all   --trials 3   --jobs 3   --no-mask   --text
//   ... --regrade <tag>   grade saved answers again, without asking a model
//   ... --compare <tag,tag> <tag,tag>   before and after, from saved answers
//
// The sealed half prints totals only, and its answers go to a file named
// -sealed, not to be read while Star is being worked on.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findNames, nameFinder } from '../../src/lib/privacy/names';
import type { Protocol } from '../../src/lib/askStar/prompt';
import { evalMasker, providerModel } from './askEval';
import { createSqliteFixture } from './fixture';
import { HARD_CASES } from './hardCases';
import { clinicPersonal, compareRuns, grade, interval, runHardCase, summarizeHard, type HardResult } from './hardEval';
import { createClient, resolveProvider } from './provider';
import { RESULTS_DIR } from './report';
import { CLINIC_TODAY } from './clinicData';

const argv = process.argv.slice(2);
const has = (flag: string) => argv.includes(flag);
const value = (flag: string) => { const i = argv.indexOf(flag); return i === -1 ? undefined : argv[i + 1]; };
const KNOWN = ['--provider', '--model', '--split', '--trials', '--jobs', '--case', '--tag', '--no-mask', '--no-names', '--text', '--regrade', '--compare'];

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

function report(title: string, results: HardResult[]): void {
    const s = summarizeHard(results);
    // Tries at one question are not questions of their own, so the interval counts questions.
    const [low, high] = interval(s.accuracy * s.cases, s.cases);
    process.stdout.write(
        `${title}: ${s.passed}/${s.runs} (${pct(s.accuracy)}, 95% ${pct(low)} to ${pct(high)}), right every time: ${s.steady}/${s.cases}\n` +
        `  ${s.queries.toFixed(1)} queries, ${Math.round(s.promptTokens)} + ${Math.round(s.completionTokens)} tokens, ${(s.medianMs / 1000).toFixed(1)}s median, ${(s.slowMs / 1000).toFixed(1)}s at the 95th percentile\n` +
        `  personal data sent in ${s.leakedRuns} run(s), ${s.leakedValues} value(s); sent back to check a number in ${s.recheckedRuns}, still unexplained in ${s.unsupportedRuns}; errors ${s.errors}\n`,
    );
}

/** Grades a run's saved answers with the grader as it is now, and says which verdicts changed (sealed: how many). */
async function regrade(tag: string): Promise<void> {
    const fixture = await createSqliteFixture({ name: 'clinic' });
    try {
        for (const half of ['open', 'sealed'] as const) {
            const file = join(RESULTS_DIR, `${tag}-${half}.json`);
            if (!existsSync(file)) continue;
            const run = JSON.parse(readFileSync(file, 'utf8')) as { results: HardResult[] };
            const changed: string[] = [];
            const results: HardResult[] = [];
            for (const { trap: _, ...r } of run.results) {
                const verdict = await grade(HARD_CASES.find((c) => c.id === r.id)!, fixture, r);
                if (verdict.passed !== r.passed) changed.push(`${r.id} trial ${r.trial}: ${r.passed ? 'pass' : 'FAIL'} -> ${verdict.passed ? 'pass' : `FAIL, missing ${JSON.stringify(verdict.missing)}`}`);
                results.push({ ...r, ...verdict });
            }
            report(half === 'open' ? 'Open' : 'Sealed', results);
            process.stdout.write(half === 'open' ? changed.map((c) => `  ${c}\n`).join('') : `  ${changed.length} verdict(s) changed\n`);
            writeFileSync(file, `${JSON.stringify({ ...run, regradedAt: new Date().toISOString(), summary: summarizeHard(results), results }, null, 2)}\n`);
        }
    } finally {
        await fixture.close();
    }
}

/** Saved runs before and after a change, several models pooled. */
function compare(before: string, after: string): void {
    for (const half of ['open', 'sealed'] as const) {
        const load = (tags: string) => tags.split(',').flatMap((tag) => (JSON.parse(readFileSync(join(RESULTS_DIR, `${tag}-${half}.json`), 'utf8')) as { results: HardResult[] }).results);
        const c = compareRuns(load(before), load(after));
        process.stdout.write(
            `${half === 'open' ? 'Open' : 'Sealed'}: ${pct(c.before)} to ${pct(c.after)}, ${(c.gain * 100).toFixed(1)} points (95% ${(c.low * 100).toFixed(1)} to ${(c.high * 100).toFixed(1)}) over ${c.questions} questions, ${c.better} better, ${c.worse} worse\n`,
        );
    }
}

async function main(): Promise<void> {
    for (const a of argv) if (a.startsWith('--') && !KNOWN.includes(a)) throw new Error(`Unknown argument: ${a}`);
    const again = value('--regrade');
    if (again) return regrade(again);
    if (has('--compare')) {
        const [before, after] = argv.slice(argv.indexOf('--compare') + 1);
        if (!before || !after) throw new Error('--compare needs two tags, or two lists of tags: --compare before after');
        return compare(before, after);
    }
    for (const file of ['.env', 'evals/.env']) { try { process.loadEnvFile(file); } catch { /* absent */ } }
    const config = resolveProvider(value('--provider') ?? process.env.EVAL_PROVIDER ?? 'ollama', value('--model'));
    const client = createClient(config);
    const split = value('--split') ?? 'open';
    const trials = Number(value('--trials') ?? 1);
    const masked = !has('--no-mask');
    const only = value('--case');
    const cases = HARD_CASES.filter((c) => (only ? c.id === only : split === 'all' || c.split === split));
    if (!cases.length) throw new Error('No cases matched.');

    const fixture = await createSqliteFixture({ name: 'clinic' });
    try {
        const personal = await clinicPersonal(fixture);
        const now = new Date(`${CLINIC_TODAY}T00:00:00Z`);
        const work = Array.from({ length: trials }, (_, t) => cases.map((c) => ({ c, trial: t + 1 }))).flat();
        const results: HardResult[] = [];
        process.stdout.write(`Hard questions: ${cases.length} case(s) x ${trials}, ${config.provider} ${config.model}, ${masked ? 'masked' : 'not masked'}\n\n`);
        const worker = async () => {
            for (let next = work.shift(); next; next = work.shift()) {
                const sent: string[] = [];
                const used = { prompt: 0, completion: 0, turns: 0 };
                const r = await runHardCase(next.c, {
                    model: providerModel(client, config, sent, used), sent, used, fixture, personal, now, trial: next.trial,
                    masker: masked ? evalMasker(fixture, has('--no-names') ? undefined : findNames) : null,
                    protocol: (has('--text') ? 'text' : 'tools') as Protocol,
                });
                results.push(r);
                if (r.split === 'sealed') continue;
                const why = r.error ?? (r.missing.length ? `missing ${JSON.stringify(r.missing)}${r.trap ? ` (${r.trap})` : ''}` : '');
                process.stdout.write(`${r.passed ? 'pass' : 'FAIL'}  ${r.id.padEnd(26)} ${String(r.steps.length).padStart(2)} queries ${(r.ms / 1000).toFixed(1).padStart(5)}s  ${why}${masked && r.leaks.length ? `  LEAKED ${r.leaks.slice(0, 6).join(', ')}` : ''}\n`);
            }
        };
        await Promise.all(Array.from({ length: Number(value('--jobs') ?? 1) }, worker));
        process.stdout.write('\n');
        mkdirSync(RESULTS_DIR, { recursive: true });
        const tag = (value('--tag') ?? `hard-${config.model}-${masked ? 'masked' : 'unmasked'}`).replace(/[^a-zA-Z0-9._-]/g, '_');
        for (const half of ['open', 'sealed'] as const) {
            const own = results.filter((r) => r.split === half).sort((a, b) => a.id.localeCompare(b.id) || a.trial - b.trial);
            if (!own.length) continue;
            report(half === 'open' ? 'Open' : 'Sealed', own);
            writeFileSync(join(RESULTS_DIR, `${tag}-${half}.json`), `${JSON.stringify({ model: config.model, masked, ranAt: new Date().toISOString(), summary: summarizeHard(own), results: own }, null, 2)}\n`);
        }
        if (masked && !has('--no-names') && nameFinder.status().state === 'failed') process.stdout.write('The name model did not load, so names in free text were not looked for.\n');
        if (masked && results.some((r) => r.leaks.length)) process.exitCode = 1;
    } finally {
        await fixture.close();
    }
}

main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
});
