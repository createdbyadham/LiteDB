// Reader for the append-only audit log.
//
// Read-only by construction: this component has no way to delete or edit an
// entry, because a log its subject can quietly prune answers a different
// question from the one it exists to answer.
//
// It is laid out for the question people actually bring to a log, "what
// changed my data, and did I agree to it?": a timeline under each day, where
// every entry says who sent it, what kind of statement it was, whether it was
// approved, the SQL, and how many rows it changed, with Undo next to the
// count. An undo is an entry too, and the two point at each other. So is an
// agent's request for approval, logged as it asks; once it is answered, it
// stops saying it did not run.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Bot, Check, RefreshCw, ShieldX, User } from 'lucide-react';
import { AgentIcon } from '@/components/AgentIcon';
import { agentName } from '@/components/Mascot/narrate';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { AUDIT_RECORDED, answeredRequests, auditLogLocation, readAudit, type AuditDecision, type AuditEntry } from '@/lib/auditLog';
import { requestUndo, UNDO_DONE } from '@/lib/undoEvents';
import type { StatementKind } from '@/lib/sqlClassifier';
import { UNDO_TOGETHER } from '@/lib/undoWrite';
import { DayHeading, MetaLine, SqlPreview } from './panelParts';
import { fullTimestamp, groupByDay, timeLabel } from './panelDays';

/** The dot on the timeline carries the kind's color, so nothing else has to. */
const KIND_DOT: Record<StatementKind, string> = {
    read: 'bg-muted-foreground/40',
    session: 'bg-muted-foreground/40',
    ddl: 'bg-foreground/70',
    write: 'bg-warning',
    destructive: 'bg-destructive',
    unknown: 'bg-destructive',
};

const KIND_LABEL: Record<StatementKind, string> = {
    read: 'read',
    session: 'session',
    ddl: 'schema change',
    write: 'write',
    destructive: 'destructive',
    unknown: 'unknown',
};

const DECISION_LABEL: Record<AuditDecision, string> = {
    allowed: 'Ran without a prompt',
    approved: 'Approved',
    blocked: 'Blocked by policy',
    declined: 'Declined',
    pending: 'Asked for approval',
};

const rows = (n: number) => `${n.toLocaleString()} row${n === 1 ? '' : 's'}`;

/**
 * `sqlite:C:\Users\me\data\shop.db` as `sqlite:shop.db`. Agents log the
 * connection's full id, and a whole path pushed Undo out of the panel.
 */
const shortConnection = (connection: string) => connection.replace(/^(sqlite:).*[\\/]/, '$1');

/**
 * An undo's SQL ends in `/* undo of <id>: 13 rows, first of 13 statements *\/`:
 * the id is the entry it put back, and the SQL before it the first statement
 * it ran. Logs from before 2.10 leave out the count.
 */
const UNDO_NOTE = /\s*\/\* undo of ([^\s:,*]+)[^*]*\*\/\s*$/;
const undoOf = (entry: AuditEntry) => UNDO_NOTE.exec(entry.sql)?.[1] ?? null;
const undoStatements = (entry: AuditEntry) => Number(/first of (\d+) statements \*\/\s*$/.exec(entry.sql)?.[1] ?? 0);

/** Under an undo's SQL, when that SQL is one of several or could read as touching fewer rows than it did. */
function undoCaption(entry: AuditEntry): string | null {
    const statements = undoStatements(entry);
    if (statements > 1) return `The first of ${statements.toLocaleString()} statements the undo ran`;
    if ((entry.actualRows ?? 0) > 1 && !/first of/.test(entry.sql)) return 'The first statement the undo ran';
    return null;
}

/** Longer than this, the SQL folds to six lines with Show all under it. */
const LONG_SQL = 320;

export function AuditLogView() {
    const [entries, setEntries] = useState<AuditEntry[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    /** Undo links undone here, or found already undone. */
    const [undone, setUndone] = useState<Set<string>>(() => new Set());
    const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

    const refresh = useCallback(async () => {
        setIsLoading(true);
        try {
            const read = await readAudit();
            setEntries(read);
            const ids = new Set(read.flatMap((e) => undoOf(e) ?? []));
            const done = read.flatMap((e) => (e.undo && ids.has(e.id) ? [e.undo] : []));
            setUndone((s) => new Set([...s, ...done]));
        } finally {
            setIsLoading(false);
        }
    }, []);

    useEffect(() => {
        void refresh();
        // What runs while the panel is open shows up in it.
        const recorded = () => void refresh();
        window.addEventListener(AUDIT_RECORDED, recorded);
        return () => window.removeEventListener(AUDIT_RECORDED, recorded);
    }, [refresh]);

    useEffect(() => {
        const done = (event: Event) => setUndone((s) => new Set(s).add((event as CustomEvent<string>).detail));
        window.addEventListener(UNDO_DONE, done);
        return () => window.removeEventListener(UNDO_DONE, done);
    }, []);

    // Each entry by id, and when each one was undone, so the pair can name each other.
    const { byId, undoneAt } = useMemo(() => {
        const byId = new Map(entries.map((e) => [e.id, e]));
        const undoneAt = new Map<string, string>();
        for (const e of entries) {
            const original = undoOf(e);
            if (original && !undoneAt.has(original)) undoneAt.set(original, e.at);
        }
        return { byId, undoneAt };
    }, [entries]);

    // An agent's requests that were approved or declined since. The answer is
    // an entry of its own, so the request stops saying it did not run.
    const answered = useMemo(() => answeredRequests(entries), [entries]);

    const days = useMemo(() => groupByDay(entries), [entries]);

    return (
        <>
            <div className="min-h-0 flex-1 overflow-y-auto pb-2">
                {entries.length === 0 && !isLoading && (
                    <p className="px-6 py-10 text-center text-xs leading-5 text-muted-foreground">
                        Every statement an agent or Ask AI writes, and every change you make by hand, shows up here, with
                        Undo where it can be put back.
                    </p>
                )}

                {days.map((day) => (
                    <section key={day.label}>
                        <DayHeading>{day.label}</DayHeading>
                        <ol className="px-3">
                            {day.entries.map((entry, index) => {
                                const last = index === day.entries.length - 1;
                                const who =
                                    entry.provenance === 'ai'
                                        ? entry.model ?? (entry.client ? agentName(entry.client) : 'AI')
                                        : 'You';
                                const originalId = undoOf(entry);
                                const original = originalId ? byId.get(originalId) : undefined;
                                const sql = entry.sql.replace(UNDO_NOTE, '');
                                const caption = originalId ? undoCaption(entry) : null;
                                const long = sql.length > LONG_SQL || sql.split('\n').length > 6;
                                const open = expanded.has(entry.id);
                                const wasUndoneAt = undoneAt.get(entry.id);
                                const isUndone = !!wasUndoneAt || (!!entry.undo && undone.has(entry.undo));
                                const mismatch =
                                    entry.actualRows != null && entry.estimatedRows != null && entry.estimatedRows !== entry.actualRows;

                                return (
                                    <li key={entry.id} className={cn('relative pl-5', last ? 'pb-2' : 'pb-5')}>
                                        {!last && <span aria-hidden className="absolute -bottom-0.5 left-[3.5px] top-[18px] w-px bg-border" />}
                                        <span aria-hidden className={cn('absolute left-0 top-1.5 h-2 w-2 rounded-full', KIND_DOT[entry.kind])} />

                                        {/* Who and what, and when. */}
                                        <div className="flex min-w-0 items-center gap-1.5 text-xs leading-5">
                                            {entry.provenance === 'ai' ? (
                                                entry.client ? (
                                                    <AgentIcon client={entry.client} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                                ) : (
                                                    <Bot className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                                )
                                            ) : (
                                                <User className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                            )}
                                            <span className="min-w-0 truncate font-medium" title={entry.client ?? entry.model ?? undefined}>
                                                {who}
                                            </span>
                                            <span className="shrink-0 text-muted-foreground">{KIND_LABEL[entry.kind]}</span>
                                            <span className="ml-auto shrink-0 text-[11px] tabular-nums text-muted-foreground" title={fullTimestamp(entry.at)}>
                                                {timeLabel(entry.at)}
                                            </span>
                                        </div>

                                        {/* Whether it was asked about, under which policy, where. */}
                                        <MetaLine>
                                            <span>
                                                {originalId
                                                    ? original
                                                        ? `Undo of the ${timeLabel(original.at)} change`
                                                        : 'Undo of an earlier change'
                                                    : entry.directLimit
                                                      ? `Ran without approval, up to ${rows(entry.directLimit)} allowed`
                                                      : DECISION_LABEL[entry.decision]}
                                            </span>
                                            <span>{entry.policy}</span>
                                            <span title={entry.connection}>{shortConnection(entry.connection)}</span>
                                        </MetaLine>

                                        {entry.prompt && (
                                            <p className="mt-1.5 line-clamp-2 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
                                                &ldquo;{entry.prompt}&rdquo;
                                            </p>
                                        )}

                                        <div className="mt-2 rounded-md bg-muted/50 px-2.5 py-2">
                                            <SqlPreview sql={sql} className={cn(long && !open && 'line-clamp-6')} />
                                            {caption && <p className="mt-1 text-[11px] leading-4 text-muted-foreground">{caption}</p>}
                                            {long && (
                                                <button
                                                    type="button"
                                                    onClick={() =>
                                                        setExpanded((s) => {
                                                            const next = new Set(s);
                                                            if (open) next.delete(entry.id);
                                                            else next.add(entry.id);
                                                            return next;
                                                        })
                                                    }
                                                    className="mt-1 rounded-sm text-[11px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                                >
                                                    {open ? 'Show less' : 'Show all'}
                                                </button>
                                            )}
                                        </div>

                                        {/* The count that matters, then Undo; the count never wraps. */}
                                        <div className="mt-2 flex min-h-7 items-center gap-2 text-[11px] tabular-nums text-muted-foreground">
                                            {entry.actualRows != null ? (
                                                <span className={cn('shrink-0', mismatch && 'text-warning')}>
                                                    <span className={cn('font-mono text-xs', !mismatch && 'text-foreground')}>
                                                        {entry.actualRows.toLocaleString()}
                                                    </span>{' '}
                                                    {entry.actualRows === 1 ? 'row' : 'rows'}
                                                    {entry.kind === 'read' ? '' : ' changed'}
                                                    {/* Only when the two disagree: the approval dialog was wrong. */}
                                                    {mismatch && `, ${entry.estimatedRows!.toLocaleString()} predicted`}
                                                </span>
                                            ) : entry.estimatedRows != null ? (
                                                <span className="shrink-0">~{rows(entry.estimatedRows)} predicted</span>
                                            ) : null}
                                            {entry.durationMs !== null && <span className="shrink-0">{entry.durationMs} ms</span>}
                                            {entry.outcome === 'error' && (
                                                <span className="flex min-w-0 items-center gap-1 text-destructive" title={entry.error ?? undefined}>
                                                    <ShieldX className="h-3 w-3 shrink-0" />
                                                    <span className="truncate">{entry.error ?? 'Failed'}</span>
                                                </span>
                                            )}
                                            {entry.outcome === 'not-run' && !answered.has(entry.id) && <span className="shrink-0">Did not run</span>}

                                            {entry.outcome === 'ok' &&
                                                (isUndone ? (
                                                    <span
                                                        className="ml-auto flex shrink-0 items-center gap-1"
                                                        title={wasUndoneAt ? fullTimestamp(wasUndoneAt) : undefined}
                                                    >
                                                        <Check className="h-3 w-3" /> Undone{wasUndoneAt && ` ${timeLabel(wasUndoneAt)}`}
                                                    </span>
                                                ) : entry.undo ? (
                                                    <Button
                                                        variant="outline"
                                                        size="sm"
                                                        className="ml-auto h-7 shrink-0 px-2.5 text-xs"
                                                        onClick={() => requestUndo(entry)}
                                                    >
                                                        Undo
                                                    </Button>
                                                ) : entry.noUndo ? (
                                                    <span className="ml-auto shrink-0 cursor-help" title={entry.noUndo}>
                                                        {entry.noUndo === UNDO_TOGETHER ? 'Undone with the last' : "Can't undo"}
                                                    </span>
                                                ) : null)}
                                        </div>
                                    </li>
                                );
                            })}
                        </ol>
                    </section>
                ))}
            </div>

            <div className="flex h-10 shrink-0 items-center gap-2 border-t pl-3 pr-2 text-[11px] text-muted-foreground">
                <span className="min-w-0 truncate" title={auditLogLocation()}>
                    Kept on this machine, never sent anywhere
                </span>
                <Button
                    variant="ghost"
                    size="icon"
                    className="ml-auto h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
                    onClick={() => void refresh()}
                    disabled={isLoading}
                    title="Refresh"
                    aria-label="Refresh the audit log"
                >
                    <RefreshCw className={cn('h-3.5 w-3.5', isLoading && 'animate-spin')} />
                </Button>
            </div>
        </>
    );
}
