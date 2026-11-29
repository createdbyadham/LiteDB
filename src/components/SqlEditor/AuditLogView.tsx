// Reader for the append-only audit log.
//
// Read-only by construction: this component has no way to delete or edit an
// entry, because a log its subject can quietly prune answers a different
// question from the one it exists to answer.
//
// The columns are chosen for the question people actually bring to a log,
// "what changed my data, and did I agree to it?", so provenance, decision and
// outcome sit next to the SQL rather than behind a detail view.

import { useCallback, useEffect, useState } from 'react';
import { Bot, RefreshCw, ShieldX, Undo2, User } from 'lucide-react';
import { agentName } from '@/components/Mascot/narrate';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { AUDIT_RECORDED, auditLogLocation, readAudit, type AuditDecision, type AuditEntry } from '@/lib/auditLog';
import { requestUndo, UNDO_DONE } from '@/lib/undoEvents';
import type { StatementKind } from '@/lib/sqlClassifier';
import { UNDO_TOGETHER } from '@/lib/undoWrite';

const KIND_STYLE: Record<StatementKind, string> = {
    read: 'bg-muted text-muted-foreground',
    session: 'bg-muted text-muted-foreground',
    ddl: 'bg-secondary text-foreground',
    write: 'bg-warning/15 text-warning',
    destructive: 'bg-destructive/15 text-destructive',
    unknown: 'bg-destructive/15 text-destructive',
};

const DECISION_LABEL: Record<AuditDecision, string> = {
    allowed: 'ran without a prompt',
    approved: 'approved',
    blocked: 'blocked by policy',
    declined: 'declined',
    pending: 'awaiting approval',
};

const rows = (n: number) => `${n.toLocaleString()} row${n === 1 ? '' : 's'}`;

/**
 * `sqlite:C:\Users\me\data\shop.db` as `sqlite:shop.db`. Agents log the
 * connection's full id, and a whole path pushed Undo out of the panel.
 */
const shortConnection = (connection: string) => connection.replace(/^(sqlite:).*[\\/]/, '$1');

function formatTimestamp(iso: string): string {
    const parsed = new Date(iso);
    return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleString();
}

/**
 * The time on a card: just the time for today, the date and time otherwise.
 * The panel is narrow, and a full date and time with seconds took a line of
 * its own on every entry. The full timestamp stays in the tooltip.
 */
function shortTimestamp(iso: string): string {
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) return iso;
    const time = parsed.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    if (parsed.toDateString() === new Date().toDateString()) return time;
    return `${parsed.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${time}`;
}

export function AuditLogView() {
    const [entries, setEntries] = useState<AuditEntry[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    /** Undone here, or found already undone. */
    const [undone, setUndone] = useState<Set<string>>(() => new Set());

    const refresh = useCallback(async () => {
        setIsLoading(true);
        try {
            const read = await readAudit();
            setEntries(read);
            // An undo is an entry too, and names the one it undid.
            const ids = new Set(read.flatMap((e) => e.sql.split('/* undo of ')[1]?.split(/[: ]/)[0] ?? []));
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

    return (
        <div className="flex flex-col gap-3 h-full">
            <div className="space-y-1 px-0.5">
                <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-medium">Statement audit</h3>
                    <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 shrink-0 text-muted-foreground"
                        onClick={() => void refresh()}
                        disabled={isLoading}
                        title="Refresh"
                        aria-label="Refresh"
                    >
                        <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                    </Button>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                    Every generated statement, and every change you made by hand, each with
                    Undo where it can be put back. Kept on this machine, never sent anywhere.
                </p>
                <p className="truncate font-mono text-[11px] text-muted-foreground/70" title={auditLogLocation()}>
                    {auditLogLocation()}
                </p>
            </div>

            {entries.length === 0 && !isLoading ? (
                <div className="flex-1 flex items-center justify-center text-xs text-muted-foreground border rounded-md py-12">
                    Nothing recorded yet.
                </div>
            ) : (
                // Radix wraps the content in a display: table div that grows to fit
                // the widest line, which pushed cards past the panel's right edge.
                // Block keeps every card the panel's width (as in the Sidebar).
                <ScrollArea className="flex-1 pr-3 [&_[data-radix-scroll-area-viewport]>div]:!block">
                    <div className="space-y-2">
                        {entries.map((entry) => (
                            <div key={entry.id} className="min-w-0 rounded-md border p-2.5 space-y-2">
                                {/* Who and what on the left, when on the right; nothing wraps mid-label. */}
                                <div className="flex items-center gap-1.5 min-w-0">
                                    {entry.provenance === 'ai' ? (
                                        <Badge
                                            variant="outline"
                                            className="min-w-0 shrink text-[11px] font-normal gap-1 border-0 bg-secondary text-foreground whitespace-nowrap"
                                        >
                                            <Bot className="h-3 w-3 shrink-0" />
                                            <span className="truncate">
                                                {entry.model ?? (entry.client ? agentName(entry.client) : 'model')}
                                            </span>
                                        </Badge>
                                    ) : (
                                        <Badge
                                            variant="outline"
                                            className="shrink-0 text-[11px] font-normal gap-1 border-0 bg-muted text-muted-foreground whitespace-nowrap"
                                        >
                                            <User className="h-3 w-3" />
                                            you
                                        </Badge>
                                    )}
                                    <Badge
                                        variant="outline"
                                        className={`shrink-0 font-mono text-[11px] font-normal border-0 ${KIND_STYLE[entry.kind]}`}
                                    >
                                        {entry.kind}
                                    </Badge>
                                    <span
                                        className="ml-auto shrink-0 whitespace-nowrap text-[11px] tabular-nums text-muted-foreground"
                                        title={formatTimestamp(entry.at)}
                                    >
                                        {shortTimestamp(entry.at)}
                                    </span>
                                </div>

                                <p className="text-[11px] leading-snug text-muted-foreground">
                                    {entry.directLimit
                                        ? `Ran without approval, up to ${rows(entry.directLimit)} allowed`
                                        : DECISION_LABEL[entry.decision].charAt(0).toUpperCase() + DECISION_LABEL[entry.decision].slice(1)}
                                    <span className="text-muted-foreground/60"> · {entry.policy}</span>
                                </p>

                                {entry.prompt && (
                                    <p className="text-[11px] text-muted-foreground break-words">
                                        &ldquo;{entry.prompt}&rdquo;
                                    </p>
                                )}

                                <pre className="text-[11px] leading-relaxed font-mono bg-muted/50 rounded px-2 py-1.5 overflow-x-auto whitespace-pre-wrap break-words">
                                    {entry.sql}
                                </pre>

                                {/* One line: the connection gives way first, the counts and Undo never wrap. */}
                                <div className="flex items-center gap-2 text-[11px] text-muted-foreground [&>*]:shrink-0 [&>span]:whitespace-nowrap">
                                    <span className="min-w-0 !shrink truncate" title={entry.connection}>
                                        {shortConnection(entry.connection)}
                                    </span>
                                    {entry.actualRows != null ? (
                                        <span
                                            className={
                                                entry.estimatedRows != null &&
                                                entry.estimatedRows !== entry.actualRows
                                                    ? 'text-amber-600 dark:text-amber-400'
                                                    : ''
                                            }
                                        >
                                            {entry.actualRows.toLocaleString()} row
                                            {entry.actualRows === 1 ? '' : 's'} changed
                                            {/* Shown only when the two disagree, the case
                                                where the approval dialog was wrong. */}
                                            {entry.estimatedRows != null &&
                                                entry.estimatedRows !== entry.actualRows &&
                                                ` (predicted ${entry.estimatedRows.toLocaleString()})`}
                                        </span>
                                    ) : entry.estimatedRows != null ? (
                                        <span>~{entry.estimatedRows.toLocaleString()} rows predicted</span>
                                    ) : null}
                                    {entry.durationMs !== null && <span>{entry.durationMs} ms</span>}
                                    {entry.outcome === 'error' && (
                                        <span className="min-w-0 !shrink text-destructive flex items-center gap-1" title={entry.error ?? undefined}>
                                            <ShieldX className="h-3 w-3 shrink-0" />
                                            <span className="truncate">{entry.error ?? 'failed'}</span>
                                        </span>
                                    )}
                                    {entry.outcome === 'not-run' && <span>did not run</span>}
                                    {!entry.undo && entry.noUndo && entry.outcome === 'ok' && (
                                        <span className="ml-auto cursor-help text-muted-foreground/70" title={entry.noUndo}>
                                            {entry.noUndo === UNDO_TOGETHER ? 'undone with the last' : "can't undo"}
                                        </span>
                                    )}
                                    {entry.undo && entry.outcome === 'ok' &&
                                        (undone.has(entry.undo) ? (
                                            <span className="ml-auto">undone</span>
                                        ) : (
                                            <Button
                                                variant="outline"
                                                size="sm"
                                                className="ml-auto h-6 gap-1 px-2 text-[11px]"
                                                onClick={() => requestUndo(entry)}
                                            >
                                                <Undo2 className="h-3 w-3" /> Undo
                                            </Button>
                                        ))}
                                </div>
                            </div>
                        ))}
                    </div>
                </ScrollArea>
            )}

        </div>
    );
}
