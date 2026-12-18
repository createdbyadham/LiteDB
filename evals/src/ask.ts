#!/usr/bin/env node
// Ask Star eval: scores the chat agent's answers on the storefront fixture,
// and checks that no customer name or email reaches the model.
//
//   npm run eval:ask -- --provider ollama --model qwen2.5:7b
//   npm run eval:ask -- --provider openai --model gpt-4o-mini
//   npm run eval:ask -- --provider openai --no-mask       (values sent as they are)
//
// Masking is on by default, as it is in the app for a hosted provider, and
// that includes the name model: 15 MB, downloaded from Hugging Face the first
// time. --no-names leaves it out; a name typed in a question then reaches the
// model, and the leak check says so.
//
// A case passes when the last answer mentions every expected fact. A run with
// masking on fails (exit 1) if any request held a personal value.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nameFinder, findNames } from '../../src/lib/privacy/names';
import type { Protocol } from '../../src/lib/askStar/prompt';
import { evalMasker, loadAskCases, personalValues, providerModel, runAskCase, summarizeAsk, type AskCaseResult } from './askEval';
import { createSqliteFixture } from './fixture';
import { createClient, resolveProvider } from './provider';
import { RESULTS_DIR } from './report';

interface Args {
    provider: string;
    model?: string;
    mask: boolean;
    names: boolean;
    protocol: Protocol;
    only?: string;
    limit?: number;
    tag?: string;
}

function parseArgs(argv: string[]): Args {
    const args: Args = { provider: process.env.EVAL_PROVIDER || 'ollama', mask: true, names: true, protocol: 'tools' };
    for (let i = 0; i < argv.length; i++) {
        const flag = argv[i];
        const value = argv[i + 1];
        switch (flag) {
            case '--provider': args.provider = value; i++; break;
            case '--model': args.model = value; i++; break;
            case '--no-mask': args.mask = false; break;
            case '--no-names': args.names = false; break;
            // Start without tool calls, as the app does for a model that refused them.
            case '--text': args.protocol = 'text'; break;
            case '--case': args.only = value; i++; break;
            case '--limit': args.limit = Number(value); i++; break;
            case '--tag': args.tag = value; i++; break;
            default: throw new Error(`Unknown argument: ${flag}`);
        }
    }
    return args;
}

function loadDotEnv(): void {
    for (const file of ['.env', 'evals/.env']) {
        try {
            process.loadEnvFile(file);
        } catch {
            // Absent; environment variables still apply.
        }
    }
}

function line(r: AskCaseResult): string {
    const mark = r.passed ? 'pass' : 'FAIL';
    const queries = `${r.queries} quer${r.queries === 1 ? 'y' : 'ies'}${r.failedQueries ? ` (${r.failedQueries} failed)` : ''}`;
    const detail = r.error ? `  ${r.error}` : r.missing.length ? `  missing ${JSON.stringify(r.missing)}` : '';
    const leaks = r.leaks.length ? `  LEAKED ${r.leaks.join(', ')}` : '';
    return `${mark}  ${r.id.padEnd(24)} ${queries.padEnd(22)} ${(r.ms / 1000).toFixed(1).padStart(5)}s${detail}${leaks}`;
}

async function main(): Promise<void> {
    loadDotEnv();
    const args = parseArgs(process.argv.slice(2));
    const config = resolveProvider(args.provider, args.model);
    const client = createClient(config);

    let cases = loadAskCases();
    if (args.only) cases = cases.filter((c) => c.id === args.only);
    if (args.limit !== undefined) cases = cases.slice(0, args.limit);
    if (!cases.length) throw new Error('No cases matched.');

    const fixture = await createSqliteFixture();
    try {
        const personal = await personalValues(fixture);
        const sent: string[] = [];
        const model = providerModel(client, config, sent);
        const masker = () => (args.mask ? evalMasker(fixture.dialect, args.names ? findNames : undefined) : null);
        // The prompt says today's date; frozen so runs compare.
        const now = new Date(process.env.EVAL_DATE || '2024-09-01T00:00:00Z');

        process.stdout.write(
            `Ask Star: ${cases.length} case(s), ${config.provider} ${config.model}, ` +
            `${args.mask ? `masked${args.names ? '' : ', no name model'}` : 'not masked'}\n\n`,
        );
        const results: AskCaseResult[] = [];
        let protocol = args.protocol;
        for (const evalCase of cases) {
            const result = await runAskCase(evalCase, { model, sent, fixture, masker, personal, protocol, now });
            // Once a model refuses tool calls, later cases start without them, as in the app.
            protocol = result.protocol;
            results.push(result);
            process.stdout.write(`${line(result)}\n`);
        }

        const summary = summarizeAsk(results);
        const names = nameFinder.status();
        process.stdout.write(
            `\n${summary.passed}/${summary.cases} answered correctly (${(summary.accuracy * 100).toFixed(1)}%), ` +
            `${summary.meanQueries.toFixed(1)} queries and ${(summary.meanMs / 1000).toFixed(1)}s per case, ` +
            `${protocol === 'tools' ? 'tool calls' : 'SQL in text'}.\n`,
        );
        if (args.mask) {
            process.stdout.write(
                summary.leakedCases
                    ? `A personal value reached the model in ${summary.leakedCases} case(s).\n`
                    : `No name or email reached the model.\n`,
            );
        } else {
            process.stdout.write(`Not masked: names or emails were sent in ${summary.leakedCases} case(s).\n`);
        }
        if (args.mask && args.names && names.state === 'failed') {
            process.stdout.write(`The name model did not load (${names.error}), so names in free text were not looked for.\n`);
        }

        const tag = (args.tag || `ask-${config.provider}-${config.model}-${args.mask ? 'masked' : 'unmasked'}`).replace(/[^a-zA-Z0-9._-]/g, '_');
        mkdirSync(RESULTS_DIR, { recursive: true });
        const path = join(RESULTS_DIR, `${tag}.json`);
        writeFileSync(
            path,
            `${JSON.stringify({ provider: config.provider, model: config.model, masked: args.mask, names: args.mask && args.names, protocol, ranAt: new Date().toISOString(), summary, results }, null, 2)}\n`,
        );
        process.stdout.write(`\nWrote ${path}\n`);
        if (args.mask && summary.leakedCases) process.exitCode = 1;
    } finally {
        await fixture.close();
    }
}

main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
});
