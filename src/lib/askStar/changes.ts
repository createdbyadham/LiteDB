// The changes Star writes: which of its statements are one, where they sit in
// an answer, and what the model is told once the user has decided. Star never
// runs one. The user does, with Review and run (runChange.ts).
//
// Pure, so the self-test reads the same code the panel does.

import type { AuditEntry } from '../auditLog';
import { maskError, maskSql } from '../privacy/session';
import type { Masker } from '../privacy/requests';
import type { SqlDialect } from '../schemaTypes';
import { classifyScript } from '../sqlClassifier';
import { FILE_COPY_EDIT_HINT, type SafetyPolicy } from '../sqlPolicy';

/** What became of a change the user chose to review. */
export type ChangeState =
    /** Being measured, or on screen waiting for an answer. */
    | { status: 'asking' }
    /** The user closed the card, or left it until it expired. */
    | { status: 'declined' | 'expired' }
    /**
     * `rows`: null where rows are not what it changes, such as a new table.
     * `entry`: its line in the audit log, when Undo can put it back.
     */
    | { status: 'done'; rows: number | null; note?: string; entry?: AuditEntry }
    /** It ran, and the user took it back with Undo. */
    | { status: 'undone' }
    /** Nothing changed: refused before it ran, or rolled back. */
    | { status: 'failed'; message: string };

/** One change the user decided on since the last question. */
export interface ChangeNews {
    /** With the real values. */
    sql: string;
    state: ChangeState;
}

/** Why a change cannot run on this connection at all, or null when it can. */
export function whyReadOnly(dataFile: boolean, policy: SafetyPolicy): string | null {
    if (dataFile) return `This is a read-only copy of a file. ${FILE_COPY_EDIT_HINT}`;
    return policy === 'read-only' ? 'This connection is read-only. Switch its mode in the status bar to run a change.' : null;
}

/** Two copies of one statement are the same change, whatever follows them. */
export const changeKey = (sql: string): string => sql.trim().replace(/[\s;]+$/, '');

/**
 * A script that changes data or tables, every statement of it understood.
 * Half a statement, another language or a lone SET is not one to offer to run.
 */
export function isChange(sql: string, dialect: SqlDialect): boolean {
    const { statements } = classifyScript(sql, dialect);
    return statements.some((s) => s.kind !== 'read' && s.kind !== 'session') && statements.every((s) => s.kind !== 'unknown');
}

/**
 * A script without the BEGIN and COMMIT a model wraps it in. An approved
 * script already runs whole or not at all, and a transaction inside one fails.
 */
export function withoutOwnTransaction(sql: string, dialect: SqlDialect): string {
    const { statements } = classifyScript(sql, dialect);
    const first = statements[0]?.verb;
    const last = statements[statements.length - 1]?.verb;
    if (statements.length < 3 || !(first === 'BEGIN' || first === 'START') || !(last === 'COMMIT' || last === 'END')) return sql;
    return statements
        .slice(1, -1)
        .map((s) => s.sql)
        .join(';\n');
}

/** A block opens at the start of a line, or anywhere with its language right after the ticks. One never closed runs to the end. */
const FENCE = /(?:^[ \t]*```[ \t]*([\w+-]*)|```([\w+-]+))[^\n`]*\n([\s\S]*?)(?:```|(?![\s\S]))/gm;
const SQL_FENCE = /^(?:sql|postgres(?:ql)?|pgsql|plpgsql|mysql|mariadb|sqlite3?)?$/i;

export interface AnswerCode {
    text: string;
    /** Marked as SQL, or not marked at all. */
    sql: boolean;
    /** Where the block is in the answer, fences and all. */
    start: number;
    end: number;
}

/** The ``` blocks of an answer, in order. */
export function codeBlocks(answer: string): AnswerCode[] {
    return [...answer.matchAll(FENCE)]
        .map((m) => ({ text: m[3].trim(), sql: SQL_FENCE.test(m[1] ?? m[2]), start: m.index, end: m.index + m[0].length }))
        .filter((b) => b.text);
}

/** Changes Star tried to run as queries and did not write in its answer: shown under it, once each. */
export function leftOut(answer: string, tried: string[]): string[] {
    const shown = new Set(codeBlocks(answer).map((b) => changeKey(b.text)));
    const out: string[] = [];
    for (const sql of tried) {
        const key = changeKey(sql);
        if (shown.has(key)) continue;
        shown.add(key);
        out.push(sql);
    }
    return out;
}

const ran = (rows: number | null) => (rows === null ? '' : rows === 1 ? ' 1 row changed.' : ` ${rows} rows changed.`);

/** Verbs that change a table or its definition whole: the engine counts no rows for them. */
const COUNTS_NO_ROWS = new Set(['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'COMMENT', 'GRANT', 'REVOKE']);

/** Whether "3 rows changed" says anything about a script that ran. */
export const countsRows = (sql: string, dialect: SqlDialect): boolean =>
    classifyScript(sql, dialect).statements.some((s) => (s.kind === 'write' || s.kind === 'destructive') && !COUNTS_NO_ROWS.has(s.verb));

/** What the user did with Star's changes since its last answer, as the model reads it: masked like everything else. */
export async function changeNewsText(news: ChangeNews[], masker: Masker | null): Promise<string | null> {
    const parts: string[] = [];
    for (const { sql, state } of news) {
        let what: string;
        if (state.status === 'done') what = `The user reviewed this change and ran it.${ran(state.rows)}${state.entry ? ' It can be undone: the Undo button is under it.' : ''}`;
        else if (state.status === 'undone') what = 'The user ran this change and then took it back with Undo: what it changed was put back.';
        else if (state.status === 'failed') {
            const error = masker ? await maskError(state.message, masker.session, masker.ctx, sql) : state.message;
            what = `The user tried to run this change. It failed and nothing changed: ${error}`;
        } else if (state.status === 'declined') what = 'The user reviewed this change and chose not to run it.';
        else continue;
        parts.push(`${what}\n\`\`\`sql\n${masker ? await maskSql(sql, masker.session, masker.ctx) : sql}\n\`\`\``);
    }
    return parts.length ? `<since_your_last_answer>\n${parts.join('\n')}\n</since_your_last_answer>` : null;
}
