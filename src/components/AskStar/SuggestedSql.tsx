// SQL Star wrote for the user: a statement in its answer, with Open in editor
// under it and, when it changes something, Review and run. That one opens the
// approval card, with the rows it changes, and nothing runs before a yes
// there. What became of it stays under the statement.

import type { CSSProperties, ReactNode } from 'react';
import { AlertCircle, Check, Loader2, Lock, Play, SquarePen, Undo2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { isChange, type ChangeState } from '@/lib/askStar/changes';
import type { AuditEntry } from '@/lib/auditLog';
import type { SqlDialect } from '@/lib/schemaTypes';
import { cn } from '@/lib/utils';
import { SqlCode } from './SqlCode';

/** What the panel can do with a change in one answer. */
export interface ChangeControls {
    /** Why no change can run on this connection, or null. */
    readOnly: string | null;
    stateOf: (sql: string) => ChangeState | undefined;
    review: (sql: string) => void;
    /** Takes back one that ran: asks first, in the window's own Undo. */
    undo: (entry: AuditEntry) => void;
}

function Outcome({ state }: { state: ChangeState }): ReactNode {
    switch (state.status) {
        case 'asking':
            return (
                <span className="flex items-center gap-1.5">
                    <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" /> Waiting for your answer
                </span>
            );
        case 'done':
            return (
                <span className="flex items-center gap-1.5 text-foreground" title={state.note}>
                    <Check className="h-3 w-3 text-positive" />
                    {state.rows === null ? 'Ran' : `Ran, ${state.rows.toLocaleString()} ${state.rows === 1 ? 'row' : 'rows'} changed`}
                </span>
            );
        case 'undone':
            return (
                <span className="flex items-center gap-1.5">
                    <Undo2 className="h-3 w-3" /> Undone
                </span>
            );
        case 'declined':
            return 'You said no';
        case 'expired':
            return 'Expired, not run';
        case 'failed':
            return null;
    }
}

export function SuggestedSql({
    sql,
    isSql = true,
    dialect,
    changes,
    onOpenSql,
    className,
    style,
}: {
    sql: string;
    /** False for a block in another language: there is nothing to run. */
    isSql?: boolean;
    dialect?: SqlDialect;
    /** Null while the answer is being written: there is nothing to do with it until it is whole. */
    changes: ChangeControls | null;
    onOpenSql: (sql: string) => void;
    className?: string;
    style?: CSSProperties;
}) {
    const change = isSql && dialect !== undefined && isChange(sql, dialect);
    const state = change ? changes?.stateOf(sql) : undefined;
    const undo = state?.status === 'done' ? state.entry : undefined;
    const offer = change && !changes?.readOnly && state?.status !== 'done' && state?.status !== 'asking';
    return (
        <div className={cn('rounded-md border bg-muted/40', className)} style={style}>
            <SqlCode sql={sql} dialect={dialect} className="px-3 py-2" />
            {state?.status === 'failed' && (
                <p className="flex items-start gap-1.5 border-t px-3 py-2 text-xs leading-5 text-destructive">
                    <AlertCircle className="mt-1 h-3 w-3 shrink-0" />
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{state.message}</span>
                </p>
            )}
            {/* Its room is kept, so the answer does not move when the buttons come. */}
            <div className={cn('flex items-center gap-1 border-t px-1.5 py-1', !changes && 'invisible')}>
                <span className="min-w-0 flex-1 truncate pl-1.5 text-[11px] tabular-nums text-muted-foreground" aria-live="polite">
                    {state ? (
                        <Outcome state={state} />
                    ) : change && changes?.readOnly ? (
                        <span className="flex items-center gap-1.5" title={changes.readOnly}>
                            <Lock className="h-3 w-3" /> Read-only connection
                        </span>
                    ) : null}
                </span>
                {undo && (
                    <Button variant="ghost" size="sm" className="h-6 shrink-0 px-2 text-xs" onClick={() => changes?.undo(undo)}>
                        <Undo2 className="mr-1 h-3 w-3" />
                        Undo
                    </Button>
                )}
                <Button variant="ghost" size="sm" className="h-6 shrink-0 px-2 text-xs" onClick={() => onOpenSql(sql)}>
                    <SquarePen className="mr-1 h-3 w-3" />
                    Open in editor
                </Button>
                {offer && (
                    <Button variant="outline" size="sm" className="h-6 shrink-0 px-2 text-xs" onClick={() => changes?.review(sql)}>
                        <Play className="mr-1 h-3 w-3" />
                        Review and run
                    </Button>
                )}
            </div>
        </div>
    );
}
