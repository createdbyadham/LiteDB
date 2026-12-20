// A chart for an answer, when a query behind it returned something a chart
// says better than a table: a number for each month, or for each of a few
// countries. Worked out here from the rows, so a chart costs nothing, sends
// nothing, and cannot show a number the query did not return.
//
// One measure at a time. Orders and revenue on one axis would make a picture
// of nothing, and a result says neither what a number is nor its unit, so a
// result with several gets a switch between them.
//
// Pure, for the self-test.

import { statedNumbers } from './grounding';
import type { AskStep } from './loop';

export interface ChartPoint {
    label: string;
    /** Where it sits along a line: milliseconds, or its place in the order. */
    at: number;
    /** One per measure, in their order. */
    values: number[];
}

export interface Chart {
    /** A line along time, or a bar for each of a few things. */
    kind: 'line' | 'bar';
    /** What the points are: `month`, `country`. */
    by: string;
    measures: string[];
    /** The measure to open on. */
    first: number;
    points: ChartPoint[];
}

/** Two points make a difference, not a shape, and the answer has said it. */
const MIN_POINTS = 3;
/** Past this a list of bars is longer than the answer, and the table reads better. */
const MAX_BARS = 12;
const MAX_MEASURES = 4;

/** Numbers that name a thing or a place in a list instead of measuring anything. */
const NAMES_A_THING = /(^|_)(id|ids|uuid|key|code|zip|zipcode|postcode|postal|phone|lat|latitude|lng|lon|longitude|rank|rn|row_num|row_number|position)$/i;

/** A number here stands for something written elsewhere: bars named 1, 3 and 4 say nothing. */
const CODE = /(^|_)(cd|code|no|nr|status|state|type|kind|class|category|level|flag)$/i;
/** Text that says more about the thing on the row, not what the row is. */
const DETAIL = /(^|_)(e?mail|phone|mobile|url|link|sku|username|login|slug|address|currency|unit)$/i;

const YEAR = /^(y|yr|year)$/i;
const MONTH = /^(m|mon|month)$/i;
/** A part of the calendar or the clock that comes as a bare number. */
const CLOCK = /(^|_)(year|yr|quarter|month|mon|week|weekday|dow|day|hour|minute)(_of_[a-z]+)?$/i;
/** `orders_per_day` and `avg_hour` measure something, whatever they end in. */
const WORKED_OUT = /(^|_)(per|avg|average|mean|median|sum|total|count|num|number|min|max)_/i;

const isClock = (name: string) => CLOCK.test(name) && !WORKED_OUT.test(name);
const measures = (name: string) => !NAMES_A_THING.test(name) && !isClock(name);

function toNumber(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'bigint') return Number(value);
    // Postgres and MySQL decimals come as text. A leading zero is a code.
    if (typeof value === 'string' && /^-?(0|[1-9]\d*)(\.\d+)?$/.test(value)) return Number(value);
    return null;
}

const months = new Intl.DateTimeFormat('en', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const days = new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const times = new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
const monthName = new Intl.DateTimeFormat('en', { month: 'short', timeZone: 'UTC' });

interface Axis {
    labels: string[];
    at: number[];
}

/** Values that are all dates, or all the same part of one, as places along a line. Null when they are not. */
function timeAxis(name: string, values: unknown[]): Axis | null {
    const text = values.map((v) => (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'string' ? String(v).trim() : ''));
    const all = (pattern: RegExp) => text.every((t) => pattern.test(t));
    const order = (labels = text): Axis => ({ labels, at: text.map(Number) });

    // strftime('%Y-%W') looks like a month and is a week.
    if (/week/i.test(name) && all(/^\d{4}-W?\d{2}$/)) {
        return { labels: text, at: text.map((t) => Number(t.slice(0, 4)) * 53 + Number(t.slice(-2))) };
    }
    if (all(/^\d{4}-(0[1-9]|1[0-2])$/)) {
        const at = text.map((t) => Date.UTC(Number(t.slice(0, 4)), Number(t.slice(5)) - 1, 1));
        return { labels: at.map((t) => months.format(t)), at };
    }
    if (all(/^\d{4}-?Q[1-4]$/i)) {
        return { labels: text.map((t) => `Q${t.slice(-1)} ${t.slice(0, 4)}`), at: text.map((t) => Number(t.slice(0, 4)) * 4 + Number(t.slice(-1))) };
    }
    if (all(/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?(Z|[+-]\d{2}(:?\d{2})?)?$/)) {
        // Shown as written: an offset is the same on every row of a result, and moving it would change the day.
        const at = text.map((t) => Date.parse(`${t.slice(0, 10)}T${/[ T](\d{2}:\d{2}(?::\d{2})?)/.exec(t)?.[1] ?? '00:00'}Z`));
        if (at.some(Number.isNaN)) return null;
        const midnight = at.every((t) => t % 86_400_000 === 0);
        const format = !midnight ? times : at.every((t) => new Date(t).getUTCDate() === 1) ? months : days;
        return { labels: at.map((t) => format.format(t)), at };
    }
    if (!isClock(name) || !all(/^\d{1,4}$/)) return null;
    if (/year|yr/i.test(name)) return all(/^(1[89]|20|21)\d{2}$/) ? order() : null;
    if (/mon/i.test(name)) return all(/^(0?[1-9]|1[0-2])$/) ? order(text.map((t) => monthName.format(Date.UTC(2000, Number(t) - 1, 1)))) : null;
    return all(/^\d{1,2}$/) ? order(text.map((t) => String(Number(t)))) : null;
}

const distinct = (values: (string | number)[]) => new Set(values).size === values.length;

/** Sorted, either way: what the query was asked to rank by. */
function ranked(values: number[]): boolean {
    const steps = values.slice(1).map((v, i) => v - values[i]);
    return steps.some((d) => d !== 0) && (steps.every((d) => d <= 0) || steps.every((d) => d >= 0));
}

/** The chart a result makes, or null when a table says it better. */
export function chartOf(columns: string[], rows: unknown[][], sql: string): Chart | null {
    if (rows.length < MIN_POINTS || columns.length < 2) return null;
    const column = (i: number) => rows.map((r) => r[i]);

    // What each row is: a year and a month side by side, a date, or a name.
    let by = '';
    let axis: Axis | null = null;
    let used: number[] = [];
    const year = columns.findIndex((c) => YEAR.test(c));
    const month = columns.findIndex((c) => MONTH.test(c));
    if (year >= 0 && month >= 0) {
        axis = timeAxis('month', rows.map((r) => `${String(r[year])}-${String(r[month]).padStart(2, '0')}`));
        if (axis) [by, used] = ['month', [year, month]];
    }
    for (let i = 0; i < columns.length && !axis; i++) {
        axis = timeAxis(columns[i], column(i));
        if (axis) [by, used] = [columns[i], [i]];
    }
    const rest = columns.map((_, i) => i).filter((i) => !used.includes(i));
    const grouped = /\bgroup\s+by\b/i.test(sql);
    const numeric = (i: number) => column(i).every((v) => toNumber(v) !== null);
    const measured = rest.filter((i) => measures(columns[i]) && numeric(i) && !CODE.test(columns[i]));
    const named = rest.filter((i) => measures(columns[i]) && !numeric(i));
    // Grouped by a number that means what it says, such as a rating: that column names the rows.
    if (!axis && !named.length && grouped && measured[0] === 0) {
        named.push(0);
        measured.shift();
    }
    if (!measured.length || measured.length > MAX_MEASURES) return null;

    const line = axis !== null && named.length === 0 && distinct(axis.at);
    if (!line) {
        // A name for each row: one column that tells them apart, or a first and a last name.
        const words = named.filter((i) => column(i).every((v) => v === null || typeof v === 'number' || typeof v === 'bigint' || (typeof v === 'string' && v.length <= 80)));
        if (words.length !== named.length || !words.length || rows.length > MAX_BARS) return null;
        const first = words.find((i) => /^(first|given)_?name$/i.test(columns[i]));
        const last = words.find((i) => /^(last|family)_?name$|^surname$/i.test(columns[i]));
        const text = (i: number) => column(i).map((v) => (v === null ? 'NULL' : String(v) || '(empty)'));
        if (first !== undefined && last !== undefined) {
            axis = { labels: text(first).map((f, r) => `${f} ${text(last)[r]}`), at: [] };
            by = 'name';
        } else {
            // "For each site, who did the most": the number is the person's, not the site's, and one label cannot say so.
            if (words.slice(1).some((i) => !DETAIL.test(columns[i]) && distinct(text(i)))) return null;
            axis = { labels: text(words[0]), at: [] };
            by = columns[words[0]];
        }
        if (!distinct(axis.labels)) return null;
    }
    const { labels, at } = axis as Axis;

    const numbers = measured.map((i) => column(i).map((v) => toNumber(v) as number));
    const telling = numbers.map((values) => new Set(values).size > 1);
    if (!telling.some(Boolean)) return null;
    const sorted = numbers.findIndex((values, i) => telling[i] && ranked(values));
    // Rows that were only listed, a name and a price, are a list. Counted, ranked or along time, they are a picture.
    if (!line && sorted < 0 && !grouped) return null;

    const points = labels.map((label, r) => ({ label, at: line ? at[r] : r, values: numbers.map((values) => values[r]) }));
    if (line) points.sort((a, b) => a.at - b.at);
    return {
        kind: line ? 'line' : 'bar',
        by,
        measures: measured.map((i) => columns[i]),
        first: !line && sorted >= 0 ? sorted : telling.indexOf(true),
        points,
    };
}

/** Whether the answer uses a label as a word of its own. One of a few digits is in any answer with a number. */
function says(answer: string, label: string): boolean {
    if (!/\p{L}{2}/u.test(label)) return false;
    for (let at = answer.indexOf(label); at >= 0; at = answer.indexOf(label, at + 1)) {
        const part = /[\p{L}\p{N}]/u;
        if (!part.test(answer[at - 1] ?? '') && !part.test(answer[at + label.length] ?? '')) return true;
    }
    return false;
}

/**
 * The chart for an answer: from the last query, or from an earlier one the
 * answer is plainly about. A query Star ran to find its way, such as one that
 * counts each status, is not what was asked for.
 */
export function chartFor(steps: AskStep[], answer: string): Chart | null {
    const ran = steps.filter((s) => s.status === 'ok');
    const lower = answer.toLowerCase();
    const stated = new Set(statedNumbers(answer));
    for (let i = ran.length - 1; i >= 0; i--) {
        const step = ran[i];
        if (step.truncated) continue;
        const chart = chartOf(step.columns ?? [], step.rows ?? [], step.sql);
        if (!chart) continue;
        if (i === ran.length - 1) return chart;
        const told = chart.points.filter((p) => says(lower, p.label.toLowerCase()) || p.values.some((v) => Math.abs(v) >= 10 && stated.has(Math.abs(v))));
        if (told.length >= 2) return chart;
    }
    return null;
}

/** `total_revenue` as "Total revenue". An expression stays as it is. */
export function titleOf(column: string): string {
    if (!/^[\w ]+$/.test(column)) return column;
    const words = column.replace(/_+/g, ' ').trim();
    return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Where every value is far from zero, a line from zero would be flat. */
const FAR_FROM_ZERO = 0.6;

/** The axis of a line: from zero, unless that would hide how it moves. 9, 9, 8, 8 drawn from 8 is a cliff, and it is one order. */
export function lineTicks(values: number[]): number[] {
    const low = Math.min(...values);
    const high = Math.max(...values);
    const whole = values.every(Number.isInteger);
    const fromZero = low < high * FAR_FROM_ZERO || (whole && high - low < 5);
    return ticksFor(fromZero ? Math.min(0, low) : low, fromZero ? Math.max(0, high) : high, whole);
}

/**
 * Round steps that cover `min` to `max` most closely, two to four of them:
 * what a chart this small has room for. `whole`: what is counted comes in
 * ones, so there is no 8.5 of it.
 */
export function ticksFor(min: number, max: number, whole = false): number[] {
    if (min === max) return min === 0 ? [0, 1] : ticksFor(Math.min(0, min), Math.max(0, max), whole);
    const span = max - min;
    const power = 10 ** Math.floor(Math.log10(span));
    let best: { step: number; from: number; to: number } | null = null;
    for (const m of [0.1, 0.2, 0.25, 0.5, 1, 2, 2.5, 5, 10]) {
        const step = m * power;
        if (whole && !Number.isInteger(Number(step.toPrecision(12)))) continue;
        const from = Math.floor(min / step + 1e-9);
        const to = Math.max(Math.ceil(max / step - 1e-9), from + 1);
        if (to - from < 2 || to - from > 4) continue;
        if (!best || (to - from) * step <= (best.to - best.from) * best.step * (1 + 1e-9)) best = { step, from, to };
    }
    if (!best) return [min, max];
    const { step, from, to } = best;
    return Array.from({ length: to - from + 1 }, (_, i) => Number(((from + i) * step).toPrecision(12)));
}
