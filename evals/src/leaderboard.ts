// The local-model leaderboard: which model writes the best SQL on the memory
// you have.
//
//   npm run eval:leaderboard -- --model qwen2.5-coder:7b   score one, keep the result
//   npm run eval:leaderboard -- --render                   rewrite docs/leaderboard.md
//
// A result is kept only when it can be compared with the others: every case of
// both fixtures, the default settings, no provider failures, and a model
// anyone can pull. Scoring runs the ordinary harness (index.ts), so there is
// one scoring path.

import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunReport } from './types';
import { RESULTS_DIR } from './report';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const ENTRIES_DIR = join(HERE, '..', 'leaderboard');
const PAGE = join(ROOT, 'docs', 'leaderboard.md');

const GIB = 1024 ** 3;
/** Memory tiers, in GB: what people's GPUs and Macs have. */
export const TIERS = [4, 8, 12, 16, 24, 48];
/** Left for the context, the desktop and everything else on the GPU. */
export const HEADROOM_GIB = 1;

interface Score {
    passed: number;
    scored: number;
}

export interface LeaderboardEntry {
    model: string;
    /** Ollama's digest: a tag can be pointed at other weights later. */
    digest: string;
    parameters: string;
    quantization: string;
    /** The weights, in bytes. */
    sizeBytes: number;
    storefront: Score;
    heldOut: Score;
    library: Score;
    secondsPerCase: number;
    harnessVersion: string;
    measuredAt: string;
}

interface OllamaModel {
    name: string;
    digest: string;
    size: number;
    details?: { parent_model?: string; parameter_size?: string; quantization_level?: string };
}

/** Why a model cannot go on the board, or null. */
export function refuseModel(model: OllamaModel): string | null {
    const parent = model.details?.parent_model?.trim();
    return parent
        ? `${model.name} was built on this machine (from ${parent}), so nobody else could pull it and rerun the score.`
        : null;
}

/** Why a run cannot go on the board, or null. */
export function refuseRun(report: RunReport, cases: number): string | null {
    const total = Object.values(report.outcomes).reduce((a, b) => a + b, 0);
    if (total !== cases) return `it ran ${total} of ${cases} cases`;
    if (report.outcomes.api_error > 0) return `${report.outcomes.api_error} case(s) failed in the provider, so they were not scored`;
    return null;
}

/** The smallest tier the weights fit in with room for the context, or null above the largest. */
export function tierOf(sizeBytes: number): number | null {
    return TIERS.find((gb) => sizeBytes <= (gb - HEADROOM_GIB) * GIB) ?? null;
}

const rate = (s: Score) => (s.scored ? s.passed / s.scored : 0);
const pct = (s: Score) => `${(rate(s) * 100).toFixed(1)}%`;

/** Every scored case counts once, whichever fixture it is in. */
export function overall(e: LeaderboardEntry): Score {
    return { passed: e.storefront.passed + e.library.passed, scored: e.storefront.scored + e.library.scored };
}

/** Best first. On a tie, the held-out cases decide, then the smaller model. */
export function rank(entries: LeaderboardEntry[]): LeaderboardEntry[] {
    return [...entries].sort(
        (a, b) =>
            rate(overall(b)) - rate(overall(a)) ||
            rate(b.heldOut) - rate(a.heldOut) ||
            a.sizeBytes - b.sizeBytes,
    );
}

export function renderPage(entries: LeaderboardEntry[]): string {
    const lines = [
        '# Local models for Text-to-SQL',
        '',
        '<!-- Written by `npm run eval:leaderboard -- --render`. Do not edit. -->',
        '',
        'Which local model writes the best SQL on the memory you have, scored by',
        'execution accuracy on the [benchmark](../evals/README.md): the 97 storefront',
        'cases and the 12 on a schema the prompts were never tuned on, with the',
        "app's defaults (SQLite, three exemplars, one repair attempt).",
        '',
    ];
    if (entries.length === 0) {
        lines.push(
            'No model has been scored for this page yet.',
            '',
            'To add one, pull it in Ollama and run `npm run eval:leaderboard -- --model <name>`,',
            'then open a pull request with the file it writes in `evals/leaderboard/`.',
        );
        return `${lines.join('\n')}\n`;
    }
    const ranked = rank(entries);
    lines.push(`A model is listed under the smallest size it fits in with ${HEADROOM_GIB} GB to spare for its`, 'context. Each size also shows the best of the smaller ones.', '');
    const groups: [string, LeaderboardEntry[]][] = TIERS.map((gb) => [
        `Best for ${gb} GB`,
        ranked.filter((e) => {
            const tier = tierOf(e.sizeBytes);
            return tier !== null && tier <= gb;
        }),
    ]);
    groups.push(['Larger than 48 GB', ranked.filter((e) => tierOf(e.sizeBytes) === null)]);
    for (const [title, list] of groups) {
        if (list.length === 0) continue;
        lines.push(
            `## ${title}`,
            '',
            '| Model | Overall | Held-out | Unseen schema | Size | Seconds per question |',
            '| --- | ---: | ---: | ---: | ---: | ---: |',
            ...list.map(
                (e) =>
                    `| \`${e.model}\` (${e.parameters}, ${e.quantization}) | **${pct(overall(e))}** | ${pct(e.heldOut)} | ${pct(e.library)} | ${(e.sizeBytes / GIB).toFixed(1)} GB | ${e.secondsPerCase.toFixed(1)} |`,
            ),
            '',
        );
    }
    lines.push(
        'One run per model, so differences of a case or two are within the noise.',
        'Seconds depend on the machine it ran on and only compare models run on the',
        'same one. Each result, with the digest of the weights, is in',
        '[`evals/leaderboard/`](../evals/leaderboard).',
    );
    return `${lines.join('\n')}\n`;
}

function readEntries(): LeaderboardEntry[] {
    try {
        return readdirSync(ENTRIES_DIR)
            .filter((f) => f.endsWith('.json'))
            .map((f) => JSON.parse(readFileSync(join(ENTRIES_DIR, f), 'utf8')) as LeaderboardEntry);
    } catch {
        return [];
    }
}

const heldOutOf = (report: RunReport, heldOut: Set<string>): Score => {
    const cases = report.results.filter((r) => heldOut.has(r.id) && r.outcome !== 'api_error');
    return { passed: cases.filter((r) => r.outcome === 'pass').length, scored: cases.length };
};

function runFixture(model: string, fixture: 'storefront' | 'library'): RunReport {
    const tag = `leaderboard-${fixture}`;
    // Straight to Node, with no shell in between: the model's name is an argument, never shell text.
    const tsx = join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const run = spawnSync(
        process.execPath,
        [tsx, join(HERE, 'index.ts'), '--provider', 'ollama', '--model', model, '--fixture', fixture, '--concurrency', '1', '--tag', tag],
        { cwd: ROOT, stdio: 'inherit' },
    );
    if (run.status !== 0) throw new Error(`The ${fixture} run failed.`);
    return JSON.parse(readFileSync(join(RESULTS_DIR, `${tag}.json`), 'utf8')) as RunReport;
}

async function score(model: string): Promise<void> {
    const host = process.env.OLLAMA_HOST_URL || 'http://127.0.0.1:11434';
    const { models } = (await (await fetch(`${host}/api/tags`)).json()) as { models: OllamaModel[] };
    const found = models.find((m) => m.name === model || m.name === `${model}:latest`);
    if (!found) throw new Error(`Ollama does not have ${model}. Pull it first: ollama pull ${model}`);
    const refused = refuseModel(found);
    if (refused) throw new Error(refused);

    const { loadCases } = await import('./loadCases');
    const { applicableCases } = await import('./runner');
    const count = (name: string) => applicableCases(loadCases(), 'sqlite').filter((c) => (c.fixture ?? 'storefront') === name).length;

    const heldOut = new Set(loadCases().filter((c) => c.split === 'test').map((c) => c.id));
    const storefront = runFixture(found.name, 'storefront');
    const library = runFixture(found.name, 'library');
    for (const [report, name] of [[storefront, 'storefront'], [library, 'library']] as const) {
        const why = refuseRun(report, count(name));
        if (why) throw new Error(`The ${name} run is not kept: ${why}.`);
    }
    const entry: LeaderboardEntry = {
        model: found.name,
        digest: found.digest,
        parameters: found.details?.parameter_size ?? '?',
        quantization: found.details?.quantization_level ?? '?',
        sizeBytes: found.size,
        storefront: { passed: storefront.passed, scored: storefront.scored },
        heldOut: heldOutOf(storefront, heldOut),
        library: { passed: library.passed, scored: library.scored },
        secondsPerCase: (storefront.meta.durationMs + library.meta.durationMs) / 1000 / (storefront.scored + library.scored),
        harnessVersion: storefront.meta.harnessVersion,
        measuredAt: new Date().toISOString(),
    };
    mkdirSync(ENTRIES_DIR, { recursive: true });
    const file = join(ENTRIES_DIR, `${found.name.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`);
    writeFileSync(file, `${JSON.stringify(entry, null, 2)}\n`);
    writeFileSync(PAGE, renderPage(readEntries()));
    process.stdout.write(`\n  ${found.name}: ${pct(overall(entry))} overall\n  wrote ${file}\n  wrote ${PAGE}\n`);
}

async function main(): Promise<void> {
    const argv = process.argv.slice(2);
    const at = argv.indexOf('--model');
    if (at !== -1 && argv[at + 1]) return score(argv[at + 1]);
    if (argv.includes('--render')) {
        writeFileSync(PAGE, renderPage(readEntries()));
        process.stdout.write(`  wrote ${PAGE}\n`);
        return;
    }
    throw new Error('Use --model <ollama model> to score one, or --render to rewrite the page.');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((error: unknown) => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    });
}
