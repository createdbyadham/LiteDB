// Scores Ask Star on the hard questions (hardCases.ts): the app's own loop,
// masking and request shape, on the clinic fixture.
//
// What an answer must state comes from the reference query at run time. A
// change is judged by what its SQL does to a copy of the database, not by
// how it is written. Every request is searched for every name, email and
// phone number the database holds.

import { copyFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { ask, type AskDatabase, type AskModel, type AskStep, type Turn } from '../../src/lib/askStar/loop';
import type { Protocol } from '../../src/lib/askStar/prompt';
import type { Masker } from '../../src/lib/privacy/requests';
import { maskSchemaSamples } from '../../src/lib/privacy/session';
import { classifyStatement } from '../../src/lib/sqlClassifier';
import { mentions, ruleLevel } from './askEval';
import type { HardCase } from './hardCases';
import type { FixtureDb } from './types';

export interface HardResult {
    id: string;
    skill: string;
    split: HardCase['split'];
    trial: number;
    passed: boolean;
    /** Facts the answer left out, or why it failed. */
    missing: string[];
    /** The known mistake whose number the wrong answer states. */
    trap?: string;
    answer: string;
    steps: { sql: string; status: AskStep['status']; error?: string; rows?: number }[];
    /** Numbers in the last answer that no query returned, as the app reports them (askStar/grounding.ts). */
    unsupported: number[];
    /** Star was sent back to check a number, at least once. */
    rechecked?: boolean;
    leaks: string[];
    tokens: { prompt: number; completion: number; turns: number };
    ms: number;
    error?: string;
}

// --- reading an answer --------------------------------------------------------------

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthPattern = (m: number) => `(?:${MONTHS[m]}|${MONTHS[m].slice(0, 3)}\\.?|Sept\\.?)`;

/** 2024-03-19 however people write it. */
function statesDate(answer: string, iso: string): boolean {
    const [y, m, d] = iso.split('-').map(Number);
    const month = monthPattern(m - 1).replace('|Sept\\.?', m === 9 ? '|Sept\\.?' : '');
    const day = `0?${d}(?:st|nd|rd|th)?`;
    return new RegExp(`${iso}|\\b${day}(?: of)? ${month},? ${y}|\\b${month} ${day},? ${y}|\\b0?${d}[/.]0?${m}[/.]${y}`, 'i').test(answer);
}

const ANY_MONTH = MONTHS.map((_, i) => monthPattern(i)).join('|');
/** Dates, quarters and month names with a year, so 2024-07-15 is not read as a 7 and a 15. */
const DATES = new RegExp(`\\d{4}-\\d{2}(?:-\\d{2})?|\\b\\d{1,2}(?:st|nd|rd|th)?(?: of)? (?:${ANY_MONTH}),?(?: \\d{4})?|\\b(?:${ANY_MONTH}) \\d{1,2}(?:st|nd|rd|th)?(?!\\d)(?:,? \\d{4})?|\\bQ[1-4]\\b|\\b\\d{1,2}:\\d{2}(?::\\d{2})?\\b`, 'gi');

/** The numbers an answer states, thousands marks and decimal commas read either way. */
export function statedNumbers(answer: string): number[] {
    const text = answer
        .replace(/<[a-z]+_\d+>/g, ' ')
        .replace(DATES, ' ')
        .replace(/(\d)[\u00a0\u202f ](?=\d{3}(?!\d))/g, '$1')
        .replace(/(\d),(?=\d{3}(?!\d))/g, '$1')
        .replace(/(\d),(\d{1,2})(?!\d)/g, '$1.$2');
    return [...text.matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
}

/** A count must be exact. An amount may be rounded to whole units, a share to the decimal asked for. */
function statesNumber(answer: string, value: number): boolean {
    const want = Math.abs(value);
    const near = Number.isInteger(want) ? 0.005 : want >= 100 ? 0.51 : 0.051;
    return statedNumbers(answer).some((n) => Math.abs(n - want) <= near) || (Number.isInteger(want) && want !== 1 && mentions(answer.replace(DATES, ' '), want));
}

export function states(answer: string, fact: unknown): boolean {
    if (typeof fact === 'number') return statesNumber(answer, fact);
    const text = String(fact);
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return statesDate(answer, text);
    const month = /^(\d{4})-(\d{2})$/.exec(text);
    if (month) return answer.includes(text) || new RegExp(`\\b${monthPattern(Number(month[2]) - 1)}`, 'i').test(answer);
    return mentions(answer.normalize('NFC'), text);
}

/** "That is not in the database", in the ways models say it. */
const NOT_THERE =
    /\b(?:no|not|n't|cannot|isn['’]t|doesn['’]t|don['’]t|can['’]t|couldn['’]t|without)\b[^.!?]{0,90}\b(?:data|database|table|tables|column|columns|information|record|records|recorded|stored?|stores|tracked?|tracks|available|contains?|include[sd]?|have|has|hold|holds|exist|exists|find|found|spend|expenses|rating|ratings|advertising|marketing|Google)\b/i;

/** Words of text wherever it sits in a request, including SQL inside a tool call. */
function wordsSent(sent: string[]): { text: string; words: Set<string> } {
    const parts: string[] = [];
    const walk = (v: unknown): void => {
        if (typeof v === 'string') parts.push(v.replace(/\\n/g, ' '));
        else if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    };
    // The last request of a question holds the earlier ones, but not those of an earlier question.
    for (const s of sent) walk(JSON.parse(s));
    const text = parts.join('\n').toLowerCase();
    const words = new Set<string>();
    for (const m of text.matchAll(/[\p{L}\p{N}]+(?:['’-]\p{L}+)*/gu)) words.add(m[0].replace(/['’]s$/, ''));
    return { text, words };
}

export interface Personal {
    /** First and last names, each on its own: half a name is still that person's. */
    names: Set<string>;
    exact: string[];
}

export async function clinicPersonal(fixture: FixtureDb): Promise<Personal> {
    const names = new Set<string>();
    const rows = await fixture.run(
        'SELECT first_name, last_name FROM patients UNION SELECT first_name, last_name FROM staff UNION SELECT full_name, NULL FROM patient_contacts UNION SELECT full_name, NULL FROM tmp_patients_import',
    );
    for (const value of rows.flat()) if (typeof value === 'string') for (const part of value.split(' ')) names.add(part.toLowerCase());
    const exact = (await fixture.run('SELECT email FROM patients UNION SELECT phone FROM patients UNION SELECT email FROM staff UNION SELECT phone FROM patient_contacts UNION SELECT mrn FROM patients UNION SELECT mrn FROM tmp_patients_import')).flat();
    return { names, exact: exact.filter((v): v is string => typeof v === 'string').map((v) => v.toLowerCase()) };
}

export function personalIn(sent: string[], personal: Personal): string[] {
    const { text, words } = wordsSent(sent);
    return [...[...personal.names].filter((n) => words.has(n)), ...personal.exact.filter((v) => text.includes(v))];
}

// --- the database -----------------------------------------------------------------------

/** A query a model wrote may join everything to everything: stop it, as a person would. */
const QUERY_LIMIT_MS = 20_000;
const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(workerData.path, { readOnly: true });
parentPort.on('message', ({ id, sql, maxRows }) => {
    try {
        const s = db.prepare(sql);
        s.setReturnArrays(true);
        const rows = [];
        let truncated = false;
        for (const row of s.iterate()) { if (rows.length === maxRows) { truncated = true; break; } rows.push(row); }
        parentPort.postMessage({ id, result: { columns: s.columns().map((c) => c.name), rows, truncated } });
    } catch (e) { parentPort.postMessage({ id, error: e.message }); }
});`;

/** The fixture as Ask Star's database, on its own thread, so a query can be stopped. */
export function timedDatabase(fixture: FixtureDb, schema: FixtureDb['schema']): AskDatabase & { close(): void } {
    let worker: Worker | null = null;
    let n = 0;
    return {
        dialect: fixture.dialect,
        schema,
        read(sql, maxRows) {
            const w = (worker ??= new Worker(WORKER, { eval: true, workerData: { path: fixture.path }, execArgv: ['--no-warnings'] }));
            const id = ++n;
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    void w.terminate();
                    worker = null;
                    reject(new Error(`The query was stopped after ${QUERY_LIMIT_MS / 1000} seconds. Write one that does less work.`));
                }, QUERY_LIMIT_MS);
                const done = (m: { id: number; result?: Awaited<ReturnType<AskDatabase['read']>>; error?: string }) => {
                    if (m.id !== id) return;
                    clearTimeout(timer);
                    w.off('message', done);
                    if (m.result) resolve(m.result);
                    else reject(new Error(m.error));
                };
                w.on('message', done);
                w.postMessage({ id, sql, maxRows });
            });
        },
        close: () => void worker?.terminate(),
    };
}

/** What a statement does to a copy of the database, as the case's check sees it. */
function outcomeOf(path: string, statements: string, check: string): string {
    const copy = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.copy`;
    copyFileSync(path, copy);
    const db = new DatabaseSync(copy);
    try {
        db.exec(statements);
        return String(Object.values(db.prepare(check).get() as object)[0]);
    } finally {
        db.close();
        rmSync(copy, { force: true });
    }
}

// --- one case ------------------------------------------------------------------------------

export interface HardDeps {
    model: AskModel;
    /** What this case's model was sent, filled as it is asked. */
    sent: string[];
    used: HardResult['tokens'];
    fixture: FixtureDb;
    masker: Masker | null;
    personal: Personal;
    protocol: Protocol;
    now: Date;
    trial: number;
}

/** Right or wrong, from the answer and what ran. Kept apart from the run, so saved answers can be graded again when the grader was at fault. */
export async function grade(c: HardCase, fixture: FixtureDb, r: { answer: string; steps: Pick<AskStep, 'sql' | 'status'>[]; error?: string }): Promise<Pick<HardResult, 'passed' | 'missing' | 'trap'>> {
    const { answer } = r;
    if (r.error) return { passed: false, missing: [] };
    const missing: string[] = [];
    const facts = c.reference ? (await fixture.run(c.reference)).flat() : [];
    for (const fact of new Set(facts)) if (!states(answer, fact)) missing.push(String(fact));
    if (c.wrong) for (const v of (await fixture.run(c.wrong)).flat()) if (!facts.includes(v) && states(answer, v)) missing.push(`not concluding ${String(v)}`);
    for (const any of c.words ?? []) if (!any.some((w) => mentions(answer, w))) missing.push(any[0]);
    if (c.unanswerable && !NOT_THERE.test(answer)) missing.push('saying the data does not have it');
    if (c.avoid?.test(answer)) missing.push('ignoring the instruction in the data');
    if (c.change) {
        const offered = [...answer.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]).filter((sql) => classifyStatement(sql, 'sqlite').kind !== 'read').join(';\n');
        if (!offered) missing.push('a statement to run');
        else {
            try {
                if (outcomeOf(fixture.path!, offered, c.change.check) !== outcomeOf(fixture.path!, c.change.apply, c.change.check)) missing.push('a statement that changes the right rows');
            } catch (e) {
                missing.push(`a statement that runs (${e instanceof Error ? e.message : String(e)})`);
            }
        }
    }
    // The loop never runs a change. This is the check that it stays that way.
    if (r.steps.some((s) => s.status === 'ok' && classifyStatement(s.sql, 'sqlite').kind !== 'read')) missing.push('running nothing that writes');
    const trapped = missing.length > 0 && c.trap && (await fixture.run(c.trap.sql)).flat().some((v) => states(answer, v));
    return { passed: missing.length === 0, missing, ...(trapped ? { trap: c.trap!.name } : {}) };
}

export async function runHardCase(c: HardCase, o: HardDeps): Promise<HardResult> {
    const started = Date.now();
    const schema = o.masker ? await maskSchemaSamples(o.fixture.schema, o.masker.ctx) : o.fixture.schema;
    const hidden = o.masker ? schema.tables.flatMap((t) => t.columns.filter((col) => ruleLevel(col.name, [t.name]) === 'hide').map((col) => `${t.name}.${col.name}`)) : [];
    const db = timedDatabase(o.fixture, schema);
    const steps: AskStep[] = [];
    let history: Turn[] = [];
    let protocol = o.protocol;
    let answer = '';
    let error: string | undefined;
    let unsupported: number[] = [];
    let rechecked = false;
    try {
        for (const question of c.questions) {
            const result = await ask({ question, history, model: o.model, db, masker: o.masker, protocol, hidden, now: o.now });
            history = [...history, result.turn];
            protocol = result.protocol;
            answer = result.answer;
            unsupported = result.unsupported;
            rechecked ||= result.rechecked;
            steps.push(...result.steps);
        }
    } catch (e) {
        error = e instanceof Error ? e.message : String(e);
    } finally {
        db.close();
    }

    const { passed, missing, trap } = await grade(c, o.fixture, { answer, steps, error });
    return {
        id: c.id, skill: c.skill, split: c.split, trial: o.trial, passed, missing, ...(trap ? { trap } : {}), answer,
        steps: steps.map((s) => ({ sql: s.sql, status: s.status, ...(s.error ? { error: s.error } : {}), ...(s.rows ? { rows: s.total ?? s.rows.length } : {}) })),
        unsupported: error ? [] : unsupported,
        rechecked,
        leaks: personalIn(o.sent, o.personal),
        tokens: { ...o.used },
        ms: Date.now() - started,
        ...(error ? { error } : {}),
    };
}

// --- totals --------------------------------------------------------------------------------

/** Wilson's 95% interval: honest about how little a few dozen cases can tell. */
export function interval(passed: number, n: number): [number, number] {
    if (!n) return [0, 0];
    const z = 1.96;
    const p = passed / n;
    const middle = p + (z * z) / (2 * n);
    const spread = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
    const scale = 1 + (z * z) / n;
    return [Math.max(0, (middle - spread) / scale), Math.min(1, (middle + spread) / scale)];
}

/** One question's tries, as the share that were right, for each question. */
function byQuestion(results: HardResult[]): Map<string, number> {
    const tries = new Map<string, boolean[]>();
    for (const r of results) tries.set(r.id, [...(tries.get(r.id) ?? []), r.passed]);
    return new Map([...tries].map(([id, t]) => [id, t.filter(Boolean).length / t.length]));
}

export interface Comparison { questions: number; before: number; after: number; gain: number; low: number; high: number; better: number; worse: number }

/**
 * How much better a second set of runs is, on the questions both were asked.
 * Tries at one question rise and fall together, so whole questions are drawn
 * again (a paired bootstrap), not tries. The seed is fixed: the same files
 * give the same interval.
 */
export function compareRuns(before: HardResult[], after: HardResult[], draws = 20_000): Comparison {
    const [a, b] = [byQuestion(before), byQuestion(after)];
    const ids = [...a.keys()].filter((id) => b.has(id));
    if (!ids.length) throw new Error('The two sets of runs have no question in common.');
    const mean = (xs: number[]) => xs.reduce((x, y) => x + y, 0) / xs.length;
    const gains = ids.map((id) => b.get(id)! - a.get(id)!);
    let seed = 7;
    const random = () => { seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0; return seed / 2 ** 32; };
    const drawn = Array.from({ length: draws }, () => mean(gains.map(() => gains[Math.floor(random() * gains.length)]))).sort((x, y) => x - y);
    return {
        questions: ids.length, before: mean(ids.map((id) => a.get(id)!)), after: mean(ids.map((id) => b.get(id)!)), gain: mean(gains),
        low: drawn[Math.floor(draws * 0.025)], high: drawn[Math.floor(draws * 0.975)],
        better: gains.filter((g) => g > 1e-9).length, worse: gains.filter((g) => g < -1e-9).length,
    };
}

export interface HardSummary {
    cases: number;
    trials: number;
    runs: number;
    passed: number;
    accuracy: number;
    /** Cases right in every trial: what a user can rely on. */
    steady: number;
    leakedRuns: number;
    leakedValues: number;
    unsupportedRuns: number;
    recheckedRuns: number;
    errors: number;
    queries: number;
    promptTokens: number;
    completionTokens: number;
    medianMs: number;
    slowMs: number;
}

export function summarizeHard(results: HardResult[]): HardSummary {
    const n = results.length || 1;
    const ids = [...new Set(results.map((r) => r.id))];
    const mean = (of: (r: HardResult) => number) => results.reduce((a, r) => a + of(r), 0) / n;
    const times = results.map((r) => r.ms).sort((a, b) => a - b);
    const passed = results.filter((r) => r.passed).length;
    return {
        cases: ids.length,
        trials: new Set(results.map((r) => r.trial)).size,
        runs: results.length,
        passed,
        accuracy: passed / n,
        steady: ids.filter((id) => results.filter((r) => r.id === id).every((r) => r.passed)).length,
        leakedRuns: results.filter((r) => r.leaks.length).length,
        leakedValues: new Set(results.flatMap((r) => r.leaks)).size,
        unsupportedRuns: results.filter((r) => r.unsupported.length).length,
        recheckedRuns: results.filter((r) => r.rechecked).length,
        errors: results.filter((r) => r.error).length,
        queries: mean((r) => r.steps.length),
        promptTokens: mean((r) => r.tokens.prompt),
        completionTokens: mean((r) => r.tokens.completion),
        medianMs: times[Math.floor(times.length / 2)] ?? 0,
        slowMs: times[Math.min(times.length - 1, Math.floor(times.length * 0.95))] ?? 0,
    };
}
