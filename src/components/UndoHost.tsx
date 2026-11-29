// Undo, wherever it is asked for: the Audit panel's button and the toast after
// a change, yours, Star's or an agent's. One place looks at what can still be
// put back, asks, and does it.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { agentName } from '@/components/Mascot/narrate';
import { ToastAction } from '@/components/ui/toast';
import { useToast } from '@/hooks/use-toast';
import { AUDIT_RECORDED, type AuditEntry } from '@/lib/auditLog';
import { useActiveConnection } from '@/lib/db/connections';
import { loadUndo, planUndoFor, runUndo } from '@/lib/db/undo';
import { mascot } from '@/lib/mascot';
import { requestUndo, UNDO_DONE, UNDO_REQUESTED } from '@/lib/undoEvents';
import type { UndoPlan, UndoRecord } from '@/lib/undoWrite';

const rows = (n: number) => `${n.toLocaleString()} row${n === 1 ? '' : 's'}`;
const bare = (name: string) => name.replace(/["`]/g, '').replace(/^public\./, '');

/** What Undo will do, in the words of the change it reverses. */
export function undoSummary(record: UndoRecord, plan: UndoPlan): string {
    const left = plan.skipped ? ` ${rows(plan.skipped)} changed after the write and stay as they are.` : '';
    if (record.kind === 'change') {
        const parts = (plan.counts ?? []).flatMap((c) => [
            ...(c.back ? [`puts back ${rows(c.back)} in ${bare(c.table)}`] : []),
            ...(c.reset ? [`sets ${rows(c.reset)} in ${bare(c.table)} back to the values they had`] : []),
            ...(c.out ? [`removes the ${rows(c.out)} it added to ${bare(c.table)}`] : []),
        ]);
        const schema = record.change?.schema?.summary;
        const text = [...(schema ? [schema] : []), ...parts].join(', ');
        const partial = record.change?.partial ? ` ${record.change.partial}` : '';
        return `${text.charAt(0).toUpperCase()}${text.slice(1)}.${left}${partial}`;
    }
    const object = record.object ?? 'table';
    if (record.kind === 'create') {
        const held = object === 'table' && record.expectRows ? ` It still holds the ${rows(record.expectRows)} it had when it was made.` : '';
        return `Drops the ${object} ${record.table} this statement made.${held}`;
    }
    if (record.kind === 'drop') {
        const extras = (record.definition?.length ?? 0) > 1 ? ', with its indexes and triggers' : '';
        const back = object === 'table' ? ` and puts back its ${rows(record.rows.length)}` : '';
        return `Makes the ${object} ${record.table} again${extras}${back}.`;
    }
    const what =
        record.kind === 'delete'
            ? `Puts back ${rows(plan.restore)} deleted from ${record.table}.`
            : record.kind === 'update'
              ? `Sets ${rows(plan.restore)} in ${record.table} back to the values they had.`
              : `Deletes the ${rows(plan.restore)} it added to ${record.table}.`;
    return `${what}${left} Rows changed by cascades or triggers are not undone.`;
}

export function UndoHost() {
    const conn = useActiveConnection();
    const { toast } = useToast();
    const [undoing, setUndoing] = useState<{ entry: AuditEntry; record: UndoRecord; plan: UndoPlan } | null>(null);
    const busy = useRef(false);

    const offer = useCallback(
        async (entry: AuditEntry) => {
            const link = entry.undo;
            if (!link || busy.current) return;
            busy.current = true;
            const done = () => window.dispatchEvent(new CustomEvent(UNDO_DONE, { detail: link }));
            try {
                const record = await loadUndo(link);
                if (!record) {
                    toast({ title: 'Cannot undo', description: 'What was saved for this change is gone.', variant: 'destructive' });
                } else if (record.undoneAt) {
                    done();
                    toast({ title: 'Already undone', description: `Undone ${new Date(record.undoneAt).toLocaleString()}.` });
                } else if (record.rolledBackAt) {
                    done();
                    toast({ title: 'Nothing to undo', description: 'The transaction it ran in was rolled back.' });
                } else if (!conn || conn.id !== record.connectionId) {
                    toast({ title: 'Open that database first', description: `This change was made to ${entry.connection}.` });
                } else if (conn.inTransaction) {
                    toast({ title: 'A transaction is open', description: 'Commit it or roll it back first. Rolling back takes out everything done in it.' });
                } else {
                    const plan = await planUndoFor(conn, record);
                    if (plan.statements.length === 0) {
                        toast({
                            title: 'Nothing to put back',
                            description: plan.reason ?? 'Every row changed after the write, so undoing it would overwrite newer work.',
                        });
                    } else setUndoing({ entry, record, plan });
                }
            } catch (error) {
                toast({ title: 'Cannot undo', description: error instanceof Error ? error.message : String(error), variant: 'destructive' });
            } finally {
                busy.current = false;
            }
        },
        [conn, toast],
    );

    useEffect(() => {
        const asked = (event: Event) => void offer((event as CustomEvent<AuditEntry>).detail);
        window.addEventListener(UNDO_REQUESTED, asked);
        return () => window.removeEventListener(UNDO_REQUESTED, asked);
    }, [offer]);

    // Right after a change that can be undone, whoever made it.
    useEffect(() => {
        const recorded = (event: Event) => {
            const entry = (event as CustomEvent<AuditEntry | undefined>).detail;
            if (!entry?.undo || entry.outcome !== 'ok' || entry.sql.includes('/* undo of ')) return;
            const who = entry.client ? agentName(entry.client) : null;
            const what = entry.actualRows ? `${rows(entry.actualRows)} changed.` : `${entry.verb} ran.`;
            toast({
                title: who ? `${who} changed the database` : 'Done',
                description: what,
                action: (
                    <ToastAction altText="Undo" onClick={() => requestUndo(entry)}>
                        Undo
                    </ToastAction>
                ),
            });
        };
        window.addEventListener(AUDIT_RECORDED, recorded);
        return () => window.removeEventListener(AUDIT_RECORDED, recorded);
    }, [toast]);

    const confirm = async () => {
        const link = undoing?.entry.undo;
        if (!undoing || !conn || !link || busy.current) return;
        const { entry, record } = undoing;
        setUndoing(null);
        busy.current = true;
        try {
            // Looked at again: something may have written while the question was open.
            const plan = await planUndoFor(conn, record);
            if (plan.statements.length === 0 || conn.id !== record.connectionId) throw new Error(plan.reason ?? 'The rows changed while you were asked.');
            await runUndo(conn, link, record, plan, entry.id);
            window.dispatchEvent(new CustomEvent(UNDO_DONE, { detail: link }));
            mascot.gesture('rewind');
            toast({ title: 'Undone', description: undoSummary(record, plan).split('. ')[0] });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            toast({
                title: message.startsWith('It stopped after') ? 'Undo stopped part way' : 'Undo failed, nothing changed',
                description: message,
                variant: 'destructive',
            });
        } finally {
            busy.current = false;
        }
    };

    return (
        <AlertDialog open={undoing !== null} onOpenChange={(open) => !open && setUndoing(null)}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>Undo this change?</AlertDialogTitle>
                    <AlertDialogDescription>{undoing ? undoSummary(undoing.record, undoing.plan) : ''}</AlertDialogDescription>
                </AlertDialogHeader>
                {undoing && (
                    <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/50 px-2 py-1.5 font-mono text-[11px]">
                        {undoing.record.sql}
                    </pre>
                )}
                <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction onClick={() => void confirm()}>Undo</AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}
