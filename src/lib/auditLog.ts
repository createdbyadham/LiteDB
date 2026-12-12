// Append-only record of every statement the gate let through.
//
// The point of an audit log in a database client is to answer "what did the
// model actually run against my data, and did I say yes to it?", after the
// fact, when something looks wrong and memory is not evidence. So entries are
// written when the statement runs, never rewritten, and the module exposes no
// way to edit or delete one.
//
// Two honest limits, stated because a safety feature that overclaims is worse
// than none:
//
//   * Append-only is a property of this API, not of the file. The file sits in
//     the user's own app-data directory and the user can edit it. This is a
//     record for its owner, not tamper-evident storage for a third party.
//   * Entries hold the SQL verbatim, which means literal values, the email in
//     a WHERE clause, the value in a SET. That is the whole point (a redacted
//     log cannot tell you what ran) and it is why the file never leaves the
//     machine and is never attached to a diagnostics bundle.
//
// The Tauri filesystem plugin is imported dynamically so this module stays
// importable outside the desktop shell: in `npm run dev` in a plain browser,
// and in the eval harness, which asserts against the serialisation.

import type { SqlDialect } from './schemaTypes';
import type { StatementKind } from './sqlClassifier';
import type { Provenance, SafetyPolicy } from './sqlPolicy';

/** What the gate concluded, and what the user did about it. */
export type AuditDecision =
    /** Policy allowed it outright; no prompt was shown. */
    | 'allowed'
    /** The user was shown the impact and approved. */
    | 'approved'
    /** Policy refused it. It never ran. */
    | 'blocked'
    /** The user was asked and said no. It never ran. */
    | 'declined'
    /**
     * Approval was offered and the answer has not come back yet.
     *
     * Written by the MCP server, where the two halves of an approval are two
     * separate tool calls and an unknown amount of time apart. Recording the
     * request when it is made means a write the agent proposed and never came
     * back for still leaves a trace; the matching `approved` or `declined`
     * entry is written when, if, the answer comes, and `answeredRequests`
     * pairs the two.
     */
    | 'pending';

export type AuditOutcome = 'ok' | 'error' | 'not-run';

export interface AuditEntry {
    id: string;
    /** ISO 8601, UTC. */
    at: string;
    provenance: Provenance;
    /** Human-readable connection label, e.g. "sqlite:shop.db". */
    connection: string;
    dialect: SqlDialect;
    sql: string;
    kind: StatementKind;
    verb: string;
    table: string | null;
    /** The policy in force when the decision was made, after the AI floor. */
    policy: SafetyPolicy;
    decision: AuditDecision;
    outcome: AuditOutcome;
    error: string | null;
    /** What the impact preview predicted, for comparison against reality. */
    estimatedRows: number | null;
    /**
     * What the engine reported actually changed.
     *
     * Kept alongside the prediction rather than replacing it: the two
     * disagreeing is the interesting case, and a log holding only the estimate
     * cannot tell you the approval dialog was wrong.
     */
    actualRows: number | null;
    durationMs: number | null;
    /** Model that produced the SQL. Null for user-authored statements. */
    model: string | null;
    /** The natural-language request. Null for user-authored statements. */
    prompt: string | null;
    /**
     * The MCP host that sent it, as it names itself (`claude-ai`, `cursor-vscode`),
     * for entries that arrived over MCP. Absent from entries the app writes and
     * from logs written before the field existed.
     */
    client?: string | null;
    /**
     * The rows this write changed, saved before it ran, for Undo: a path
     * relative to the audit log's folder (`undo/<id>.json`). See undoWrite.ts.
     * Absent when the write could not be saved that way.
     */
    undo?: string | null;
    /**
     * Why this change cannot be undone, in a sentence (more rows than a copy
     * is kept of, an ALTER, a table without a key). Absent when it can be, when
     * it changed nothing, and in entries written before the field existed.
     */
    noUndo?: string | null;
    /**
     * An agent's write that ran without approval, because it changed no more
     * than this many rows and the connection allows that (Settings → Agents).
     */
    directLimit?: number | null;
}

const LOG_DIR = 'audit';
const LOG_PATH = 'audit/sql-audit.jsonl';

export function newAuditId(): string {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return uuid;
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The entry Undo writes for putting a change back, marked in its SQL by runUndo. */
export function isUndoEntry(entry: AuditEntry): boolean {
    return entry.sql.includes('/* undo of ');
}

/**
 * One entry, one line. Newlines inside the SQL are escaped by JSON.stringify,
 * so a line is always a whole record and a truncated write can only ever cost
 * the last one.
 */
export function serializeEntry(entry: AuditEntry): string {
    return `${JSON.stringify(entry)}\n`;
}

/**
 * Parse a log back into entries, skipping lines that do not parse.
 *
 * Tolerating damage matters more than rejecting it: a half-written final line
 * after a crash must not make the preceding history unreadable.
 */
export function parseLog(contents: string): AuditEntry[] {
    const entries: AuditEntry[] = [];
    for (const line of contents.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
            const parsed: unknown = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object' && 'sql' in parsed && 'at' in parsed) {
                entries.push(parsed as AuditEntry);
            }
        } catch {
            // Damaged line; keep the rest.
        }
    }
    return entries;
}

/**
 * Somewhere to put entries other than the two places this module knows about.
 *
 * The desktop app writes through Tauri and `npm run dev` falls back to
 * localStorage; the MCP server has neither, and a log that silently no-ops
 * there would be worse than no log at all, it is the only safeguard left
 * once a statement has been approved. So the host may supply its own sink,
 * and everything else about the log, the format, the parser, the append
 * ordering, stays shared.
 */
export interface AuditSink {
    append(line: string): Promise<void>;
    /** Whole log, as written. Empty string when nothing has been logged. */
    read(): Promise<string>;
    /** Human-readable location, for the settings dialog and the MCP banner. */
    location(): string;
}

let sink: AuditSink | null = null;

/** Install a host-provided sink. Pass null to fall back to the built-ins. */
export function setAuditSink(next: AuditSink | null): void {
    sink = next;
}

/**
 * True inside the Tauri shell, where a real file is available.
 *
 * Probes `globalThis` rather than `window`, identical in a browser, and it
 * keeps this module compiling under a Node tsconfig that has no DOM types,
 * which is what lets the MCP server share the format.
 */
function inTauri(): boolean {
    return '__TAURI_INTERNALS__' in globalThis;
}

/**
 * Fallback sink for `npm run dev` in a browser, where there is no filesystem.
 * Bounded, because localStorage is not a log store, it is a way to keep the
 * feature visibly working outside the shell.
 */
const MEMORY_LIMIT = 500;
const MEMORY_KEY = 'sqlAuditLog';

function appendToLocalStorage(entry: AuditEntry): void {
    try {
        const existing = parseLog(localStorage.getItem(MEMORY_KEY) ?? '');
        existing.push(entry);
        const kept = existing.slice(-MEMORY_LIMIT);
        localStorage.setItem(MEMORY_KEY, kept.map(serializeEntry).join(''));
    } catch {
        // A full or unavailable localStorage must not fail the query.
    }
}

// Appends are chained rather than issued concurrently: two overlapping
// appends to the same file can interleave mid-line and corrupt both records.
/** Sent in the app's window after an entry is written, with the entry as its detail. */
export const AUDIT_RECORDED = 'auditRecorded';

let writeChain: Promise<void> = Promise.resolve();

/**
 * Record an entry. Never throws.
 *
 * A failure to log is reported to the console and swallowed. The alternative,
 * failing the user's query because the log was unwritable, trades a small
 * loss of record-keeping for a large loss of function, which is the wrong way
 * round.
 */
export function recordAudit(entry: AuditEntry): Promise<void> {
    writeChain = writeChain.then(async () => {
        try {
            if (sink) {
                await sink.append(serializeEntry(entry));
                return;
            }
            if (!inTauri()) {
                appendToLocalStorage(entry);
                return;
            }
            const { BaseDirectory, mkdir, writeTextFile } = await import('@tauri-apps/plugin-fs');
            await mkdir(LOG_DIR, { baseDir: BaseDirectory.AppLocalData, recursive: true });
            await writeTextFile(LOG_PATH, serializeEntry(entry), {
                baseDir: BaseDirectory.AppLocalData,
                append: true,
            });
        } catch (error) {
            console.error('Failed to write audit entry:', error);
        } finally {
            // The server shares this file and has no window.
            (globalThis as { dispatchEvent?: (event: Event) => boolean }).dispatchEvent?.(new CustomEvent(AUDIT_RECORDED, { detail: entry }));
        }
    });
    return writeChain;
}

/**
 * Read the most recent entries, newest first.
 *
 * Reads the whole file and keeps the tail. At roughly 300 bytes a line that is
 * a megabyte for every 3,000 statements, which is not worth streaming for;
 * revisit if that stops being true.
 */
export async function readAudit(limit = 200): Promise<AuditEntry[]> {
    try {
        let contents = '';
        if (sink) {
            contents = await sink.read();
        } else if (inTauri()) {
            const { BaseDirectory, exists, readTextFile } = await import('@tauri-apps/plugin-fs');
            const present = await exists(LOG_PATH, { baseDir: BaseDirectory.AppLocalData });
            if (!present) return [];
            contents = await readTextFile(LOG_PATH, { baseDir: BaseDirectory.AppLocalData });
        } else {
            contents = localStorage.getItem(MEMORY_KEY) ?? '';
        }
        return parseLog(contents).slice(-limit).reverse();
    } catch (error) {
        console.error('Failed to read audit log:', error);
        return [];
    }
}

/** What ties an agent's request for approval to its answer. */
type Asked = Pick<AuditEntry, 'id' | 'provenance' | 'connection' | 'client' | 'sql' | 'decision'>;

/**
 * Which of an agent's requests for approval were answered, by id.
 *
 * The request is logged as `pending` when the agent asks, and the answer,
 * `approved` or `declined`, as an entry of its own when it comes. Nothing in
 * the log ties the two, so an answer goes to the last unanswered request
 * before it for the same SQL, on the same connection, from the same agent:
 * an agent that asked twice most likely ran the second token. A request
 * nobody answered is left out: leaving a trace of those is why requests are
 * logged at all.
 *
 * `entries` newest first, as readAudit returns them.
 */
export function answeredRequests(entries: Asked[]): Set<string> {
    const key = (e: Asked) => JSON.stringify([e.provenance, e.connection, e.client ?? null, e.sql]);
    const waiting = new Map<string, Asked[]>();
    const answered = new Set<string>();
    for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry.decision === 'pending') {
            const same = key(entry);
            waiting.set(same, [...(waiting.get(same) ?? []), entry]);
        } else if (entry.decision === 'approved' || entry.decision === 'declined') {
            const request = waiting.get(key(entry))?.pop();
            if (request) answered.add(request.id);
        }
    }
    return answered;
}

/** Where the log lives, for the settings dialog to show the user. */
export function auditLogLocation(): string {
    if (sink) return sink.location();
    return inTauri() ? `<app data>/${LOG_PATH}` : 'browser localStorage (development only)';
}
