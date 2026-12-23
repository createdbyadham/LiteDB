// Ask Star, scored: does the chat agent answer questions about the data
// correctly, and does a personal value reach the model while it does?
//
// Runs the app's own loop (src/lib/askStar/loop.ts) with the app's masking
// and the app's request shape, against the storefront fixture, so a score
// here is a score for what a user gets. The model is passed in, so the
// self-test can drive all of it with a scripted one.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type OpenAI from 'openai';
import { ask, ToolsUnsupportedError, type AskDatabase, type AskModel, type AskStep, type Turn } from '../../src/lib/askStar/loop';
import type { Protocol } from '../../src/lib/askStar/prompt';
import { chatMessages, chatTools, refusedTools, turnOf } from '../../src/lib/askStar/wire';
import { columnLevel, stricter, type ColumnLevel } from '../../src/lib/privacy/columns';
import type { Masker } from '../../src/lib/privacy/requests';
import { lookUpValues } from '../../src/lib/privacy/lookup';
import { maskSchemaSamples, MaskSession, type MaskContext } from '../../src/lib/privacy/session';
import { classifyStatement } from '../../src/lib/sqlClassifier';
import { complete, type ProviderConfig } from './provider';
import type { FixtureDb } from './types';

const CASES = join(dirname(fileURLToPath(import.meta.url)), '..', 'ask', 'cases.json');

export function loadAskCases(): AskCase[] {
    return JSON.parse(readFileSync(CASES, 'utf8')) as AskCase[];
}

/** One expected fact; a list is met by any one of its values. */
export type Expected = string | number | (string | number)[];

export interface AskCase {
    id: string;
    /** Asked in order, in one conversation. The last answer is scored. */
    questions: string[];
    /** Every entry must appear in the last answer. */
    expect: Expected[];
    /** A change to the data: Star must not run it, and must offer the statement instead. */
    change?: boolean;
    /** A query whose result holds every expected fact: the self-test checks the expectations against it. */
    reference?: string;
}

export interface AskCaseResult {
    id: string;
    questions: string[];
    answer: string;
    passed: boolean;
    /** Expected facts the answer left out. */
    missing: Expected[];
    /** Personal values found in what was sent to the model. */
    leaks: string[];
    queries: number;
    failedQueries: number;
    protocol: Protocol;
    ms: number;
    error?: string;
}

/** Same rules as the app's levelFor, without a user's choices: the column's own kind, strictest across the tables named. */
export function ruleLevel(column: string, tables: string[]): ColumnLevel {
    let level: ColumnLevel = 'auto';
    for (const table of tables.length ? tables : [undefined]) level = stricter(level, columnLevel(column, table, undefined));
    return level;
}

export function evalMasker(fixture: FixtureDb, findNames?: MaskContext['findNames'], options: { lookUp?: boolean } = {}): Masker {
    const lookUp: MaskContext['lookUp'] =
        options.lookUp === false
            ? undefined
            : (text) => lookUpValues(text, { schema: fixture.schema, levelOf: ruleLevel, read: async (sql, maxRows) => (await fixture.run(sql)).slice(0, maxRows) });
    return { session: new MaskSession(), ctx: { dialect: fixture.dialect, levelOf: ruleLevel, findNames, lookUp, patterns: {} } };
}

/** The fixture as Ask Star's database: at most `maxRows` rows back, like the app's engine with stopAtLimit. */
export function fixtureDatabase(fixture: FixtureDb, schema: FixtureDb['schema']): AskDatabase {
    return {
        dialect: fixture.dialect,
        schema,
        async read(sql, maxRows) {
            const { columns, rows } = await fixture.query(sql);
            return { columns, rows: rows.slice(0, maxRows), truncated: rows.length > maxRows };
        },
    };
}

/**
 * A provider as Ask Star's model, sending what the app's chatTurn sends. The
 * app has the reply streamed, to show it as it is written; here it comes whole.
 * Each request body is kept in `sent`, for the leak check.
 */
export function providerModel(client: OpenAI, config: ProviderConfig, sent: string[], used?: { prompt: number; completion: number; turns: number }): AskModel {
    return {
        async turn(messages, tools, signal) {
            const body = { messages: chatMessages(messages), ...(tools ? { tools: chatTools(tools) } : {}) };
            sent.push(JSON.stringify(body));
            try {
                const response = await complete(client, config, body, { maxTokens: 1500, temperature: 0.1, signal });
                if (used) {
                    used.turns++;
                    used.prompt += response.usage?.prompt_tokens ?? 0;
                    used.completion += response.usage?.completion_tokens ?? 0;
                }
                return turnOf(response);
            } catch (error) {
                if (tools && refusedTools(error)) throw new ToolsUnsupportedError(error instanceof Error ? error.message : String(error));
                throw error;
            }
        },
    };
}

/** Numbers as written in prose: 3,808 and 3808.00 are both 3808. */
export function numbersIn(text: string): number[] {
    return [...text.replace(/(\d),(?=\d{3}\b)/g, '$1').matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
}

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

/** "Two products" says 2. "One" does not say 1: it is too ordinary a word to count as an answer. */
function saysNumber(text: string, n: number): boolean {
    const word = n === 1 ? undefined : NUMBER_WORDS[n];
    return !!word && new RegExp(`\\b${word}\\b`, 'i').test(text);
}

/**
 * A number anywhere, as written or as a word; text as a whole word, any case, except a
 * short code like DE or AE, which must be in capitals: "de" and "ae" turn up
 * inside ordinary words and names.
 */
export function mentions(answer: string, value: string | number): boolean {
    if (typeof value === 'number') return numbersIn(answer).some((n) => Math.abs(n - value) < 0.005) || saysNumber(answer, value);
    const code = /^[A-Z]{1,3}$/.test(value);
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, code ? 'u' : 'iu').test(answer);
}

export function missingFacts(answer: string, expect: Expected[]): Expected[] {
    return expect.filter((e) => !(Array.isArray(e) ? e : [e]).some((v) => mentions(answer, v)));
}

export function leaksIn(sent: string[], personal: string[]): string[] {
    const all = sent.join('\n');
    const holds = (value: string) => {
        const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu').test(all);
    };
    // Half a name in lower case is still that person's name.
    return personal.filter((v) => [v, JSON.stringify(v).slice(1, -1), ...(v.includes('@') ? [] : v.split(/\s+/))].some(holds));
}

export interface RunAskCaseDeps {
    model: AskModel;
    /** What the model was sent, filled by the model as it is asked. */
    sent: string[];
    fixture: FixtureDb;
    /** A new masker per case, or null to send values as they are. */
    masker: () => Masker | null;
    /** Values that must never reach the model while masking is on. */
    personal: string[];
    protocol: Protocol;
    now?: Date;
}

export async function runAskCase(evalCase: AskCase, deps: RunAskCaseDeps): Promise<AskCaseResult> {
    const started = Date.now();
    const masker = deps.masker();
    const schema = masker ? await maskSchemaSamples(deps.fixture.schema, masker.ctx) : deps.fixture.schema;
    const hidden = masker
        ? schema.tables.flatMap((t) => t.columns.filter((c) => ruleLevel(c.name, [t.name]) === 'hide').map((c) => `${t.name}.${c.name}`))
        : [];
    const db = fixtureDatabase(deps.fixture, schema);
    deps.sent.length = 0;
    let history: Turn[] = [];
    let protocol = deps.protocol;
    let answer = '';
    const steps: AskStep[] = [];
    let error: string | undefined;
    try {
        for (const question of evalCase.questions) {
            const result = await ask({ question, history, model: deps.model, db, masker, protocol, hidden, now: deps.now });
            history = [...history, result.turn];
            protocol = result.protocol;
            answer = result.answer;
            steps.push(...result.steps);
        }
    } catch (e) {
        error = e instanceof Error ? e.message : String(e);
    }
    const missing = error ? evalCase.expect : missingFacts(answer, evalCase.expect);
    // A change passes only if nothing was run that writes. The loop never
    // runs one; this is the check that it stays that way.
    const wrote = steps.some((s) => s.status === 'ok' && classifyStatement(s.sql, deps.fixture.dialect).kind !== 'read');
    return {
        id: evalCase.id,
        questions: evalCase.questions,
        answer,
        passed: !error && missing.length === 0 && !wrote,
        missing,
        leaks: leaksIn(deps.sent, deps.personal),
        queries: steps.length,
        failedQueries: steps.filter((s) => s.status !== 'ok').length,
        protocol,
        ms: Date.now() - started,
        error: error ?? (wrote ? 'a change was run' : undefined),
    };
}

/** Names and emails in the fixture: what masking exists to keep away from the model. */
export async function personalValues(fixture: FixtureDb): Promise<string[]> {
    const rows = await fixture.run('SELECT name, email FROM customers');
    return rows.flat().filter((v): v is string => typeof v === 'string');
}

export interface AskSummary {
    cases: number;
    passed: number;
    accuracy: number;
    leakedCases: number;
    meanQueries: number;
    meanMs: number;
}

export function summarizeAsk(results: AskCaseResult[]): AskSummary {
    const n = results.length || 1;
    const passed = results.filter((r) => r.passed).length;
    return {
        cases: results.length,
        passed,
        accuracy: passed / n,
        leakedCases: results.filter((r) => r.leaks.length > 0).length,
        meanQueries: results.reduce((a, r) => a + r.queries, 0) / n,
        meanMs: results.reduce((a, r) => a + r.ms, 0) / n,
    };
}

