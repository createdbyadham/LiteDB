// Is every number in an answer one the database gave? Models copy numbers
// well and now and then do not: asked for hours of shifts, one read 1170 and
// answered 1,590. Nothing about such an answer looks wrong, so it is checked
// here, in code, against the rows the queries returned.
//
// A number counts as supported when a result holds it, as it is or rounded
// or in another unit (cents as euros, seconds as hours), or when it follows
// from a few numbers by one step anyone would do in their head: a sum, a
// difference, a share, a change in percent. What is left is either worked out
// some other way or made up, and the loop asks the model to look again.
//
// Pure: shared with the self-test and the eval harness.

const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec';
/** Dates, times, quarters: 2024-07-15 is a day, not a 7 and a 15. */
const DATES = new RegExp(
    `\\d{4}-\\d{2}(?:-\\d{2})?(?:[T ]\\d{2}:\\d{2}(?::\\d{2})?)?|\\b\\d{1,2}(?:st|nd|rd|th)?(?: of)? (?:${MONTHS})\\b\\.?,?(?: \\d{4})?|` +
        `\\b(?:${MONTHS})\\b\\.? \\d{1,2}(?:st|nd|rd|th)?(?![\\d,.]*\\d)(?:,? \\d{4})?|\\bQ[1-4]\\b|\\b\\d{1,2}:\\d{2}(?::\\d{2})?\\b`,
    'gi',
);

/** Spaces of the same length, so that what follows keeps its place. */
const blank = (found: string) => found.replace(/[^\n]/g, ' ');

/** Stands where a number had a thousands mark. */
const MARK = '\ue000';
const MARKS = /\ue000/g;

/** The numbers a text states, and where each one starts. */
function numbersIn(text: string): { value: number; at: number }[] {
    const clean = text
        .replace(/<[a-z]+_\d+>/g, blank)
        .replace(DATES, blank)
        // The marker of a numbered list.
        .replace(/^\s*\d{1,2}[.)]\s/gm, blank)
        // 1 170, but not the year and the count in "in 2024 120 orders".
        .replace(/(?<![\d.,])\d{1,3}(?:[\u00a0\u202f ]\d{3})+(?!\d)/g, (n) => n.replace(/\D/g, MARK))
        .replace(/(\d),(?=\d{3}(?!\d))/g, `$1${MARK}`)
        .replace(/(\d),(\d{1,2})(?!\d)/g, '$1.$2');
    return [...clean.matchAll(/(?<![\p{L}\p{N}_.\ue000-])\d[\d\ue000]*(?:\.\d+)?(?![\p{N}_\ue000]|\p{L}{2})/gu)].map((m) => ({ value: Number(m[0].replace(MARKS, '')), at: m.index }));
}

/** The numbers a text states. Thousands marks and decimal commas are read either way; 2024, P-168 and <name_2> are not numbers. */
export const statedNumbers = (text: string): number[] => numbersIn(text).map((n) => n.value);

export interface Evidence {
    /** Rows as the query returned them. */
    rows: unknown[][];
    /** Rows in all, when more than were kept. */
    total?: number | null;
    sql?: string;
}

/** Results this small are read as a whole, so a sum or a share of two of their numbers is fair. */
const FEW = 14;
/** Cents, per cent, minutes, hours, days, thousands. */
const UNITS = [100, 60, 3600, 86_400, 1000];

const decimalsOf = (n: number) => String(n).split('.')[1]?.length ?? 0;

/** `numbers`: cells that are one. `text`: numbers a text states. `digits`: any others in it, as in 2026-02 or SKU-92, good for nothing but being repeated. */
function inResult(e: Evidence): { numbers: number[]; text: number[]; digits: number[] } {
    const out: number[] = [];
    const text: number[] = [];
    const digits: number[] = [];
    for (const v of e.rows.flat()) {
        if (typeof v === 'number') out.push(Math.abs(v));
        else if (typeof v === 'bigint') out.push(Math.abs(Number(v)));
        else if (typeof v === 'string') {
            const whole = Number(v);
            // Postgres and MySQL send a decimal as text.
            if (v.trim() && Number.isFinite(whole)) out.push(Math.abs(whole));
            else {
                text.push(...statedNumbers(v));
                digits.push(...(v.match(/\d+/g) ?? []).map(Number));
            }
        }
    }
    return { numbers: out, text, digits };
}

/** Sums down the columns of a result that is all there. */
function columnSums(e: Evidence): number[] {
    if (e.rows.length < 2 || (e.total ?? e.rows.length) > e.rows.length) return [];
    return e.rows[0].flatMap((_, i) => {
        const column = e.rows.map((r) => (typeof r[i] === 'string' && r[i] !== '' ? Number(r[i]) : r[i]));
        return column.every((v) => v === null || (typeof v === 'number' && Number.isFinite(v))) ? [Math.abs(column.reduce<number>((a, v) => a + Number(v ?? 0), 0))] : [];
    });
}

/** The numbers in an answer that nothing accounts for, in order, and where each one starts. */
export type NumberCheck = (answer: string) => { value: number; at: number }[];

/**
 * The check for one question's answers. `given` is what else the model was
 * told: the question, and earlier questions and answers. Made once, as an
 * answer is checked at every word while it is written.
 */
export function numberCheck(evidence: Evidence[], given: string[]): NumberCheck {
    const known = [...given.flatMap(statedNumbers)];
    /** Right as they are, and nothing is worked out from them. */
    const repeated: number[] = [];
    const derived: number[] = [];
    const pairs = (list: number[]) => {
        const few = [...new Set(list)];
        if (few.length > FEW) return;
        for (const a of few) {
            for (const b of few) {
                if (a === b) continue;
                derived.push(a + b, Math.abs(a - b));
                if (b) derived.push(a / b, (100 * a) / b, (100 * Math.abs(a - b)) / b);
            }
        }
    };
    const singles: number[] = [];
    for (const e of evidence) {
        const { numbers: own, text, digits } = inResult(e);
        const sums = columnSums(e);
        repeated.push(...digits);
        known.push(...own, ...text, ...sums, e.rows.length, e.total ?? 0, ...statedNumbers(e.sql ?? ''));
        pairs([...own, ...sums]);
        // One row each from several queries: what was billed, and what was paid.
        if (e.rows.length === 1) singles.push(...own);
    }
    pairs(singles);

    const supported = (n: number) => {
        if (decimalsOf(n) === 0 && (n <= 1 || n === 100 || (n >= 1900 && n <= 2100))) return true;
        const near = 0.5 * 10 ** -decimalsOf(n) + 1e-9;
        const is = (k: number) => Math.abs(k - n) <= near;
        // In another unit a whole number has to come out whole, or every 60 seconds would support something.
        const converted = (k: number) => UNITS.some((u) => [k / u, u === 100 || u === 1000 ? k * u : NaN].some((x) => Math.abs(x - n) <= (decimalsOf(n) ? near : 0.005)));
        if (repeated.some(is) || known.some((k) => is(k) || converted(k)) || derived.some((k) => is(k) || converted(k))) return true;
        // "About 1,500" for 1,497.
        const zeros = /^(\d+?)(0+)$/.exec(String(n));
        return !!zeros && known.some((k) => Math.round(k / 10 ** zeros[2].length) * 10 ** zeros[2].length === n);
    };
    const seen = new Map<number, boolean>();
    /** Whole lines with nothing wrong in them. The next answer is mostly this one and a word more, so they are read once. */
    let good = '';
    return (answer) => {
        const from = answer.startsWith(good) ? good.length : 0;
        const rest = answer.slice(from);
        const loose = numbersIn(rest.replace(/```[\s\S]*?```/g, blank)).filter(({ value }) => {
            let ok = seen.get(value);
            if (ok === undefined) seen.set(value, (ok = supported(value)));
            return !ok;
        });
        const lines = rest.slice(0, rest.lastIndexOf('\n') + 1);
        // Not in the middle of a block, whose numbers do not count.
        if (!loose.length && lines.split('```').length % 2) good = answer.slice(0, from) + lines;
        return loose.map(({ value, at }) => ({ value, at: at + from }));
    };
}

/** Each of them once. */
export const unsupportedNumbers = (answer: string, evidence: Evidence[], given: string[]): number[] => [...new Set(numberCheck(evidence, given)(answer).map((n) => n.value))];

/** What the model is told, once, when its answer holds a number no result does. `canQuery` is false when it has used up its queries. */
export function checkAgain(numbers: number[], canQuery: boolean): string {
    const one = numbers.length === 1;
    const list = numbers.slice(0, 8).map((n) => n.toLocaleString('en-US', { maximumFractionDigits: 6 })).join(', ');
    return [
        `Before this goes to the user: ${one ? `the number ${list} is` : `the numbers ${list} are`} not in any query result.`,
        `Read the results again. If you copied ${one ? 'it' : 'one'} wrong, correct it.`,
        canQuery ? `If you worked ${one ? 'it' : 'one'} out yourself, run a query that computes it.` : `If you worked ${one ? 'it' : 'one'} out yourself, check the arithmetic, or leave it out.`,
        'Then write the whole answer again, as if for the first time: the user has not seen this one and does not see this message.',
    ].join(' ');
}
