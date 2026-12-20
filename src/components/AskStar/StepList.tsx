// The queries behind an answer, each with its rows, so every answer can be
// checked. The rows are the real ones: masking only changes what leaves the
// computer, never what the panel shows.

import { AlertCircle, PencilLine, SquarePen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { OmittedBlob } from '@/lib/db/blob';
import type { AskStep } from '@/lib/askStar/loop';
import type { SqlDialect } from '@/lib/schemaTypes';
import { cn } from '@/lib/utils';
import { MetaLine } from '../SqlEditor/panelParts';
import { SqlCode } from './SqlCode';

const rowsWord = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'row' : 'rows'}`;

function display(value: unknown): { text: string; muted?: boolean } {
    if (value === null || value === undefined) return { text: 'NULL', muted: true };
    if (value instanceof OmittedBlob) return { text: value.toString(), muted: true };
    if (value instanceof Uint8Array) return { text: `${value.length.toLocaleString()} bytes`, muted: true };
    if (typeof value === 'object') {
        try {
            return { text: JSON.stringify(value) };
        } catch {
            return { text: String(value) };
        }
    }
    return { text: String(value) };
}

function Rows({ step }: { step: AskStep }) {
    const columns = step.columns ?? [];
    const rows = step.rows ?? [];
    if (!columns.length || !rows.length) return null;
    return (
        <div className="mt-2 max-h-56 overflow-auto rounded-md border">
            <table className="w-full border-collapse text-[11px] leading-4">
                <thead className="sticky top-0 bg-muted">
                    <tr>
                        {columns.map((c, i) => (
                            <th key={i} className="whitespace-nowrap px-2 py-1 text-left font-medium text-muted-foreground">
                                {c}
                            </th>
                        ))}
                    </tr>
                </thead>
                <tbody className="tabular-nums">
                    {rows.map((row, r) => (
                        <tr key={r} className="border-t">
                            {columns.map((_, c) => {
                                const { text, muted } = display(row[c]);
                                return (
                                    <td key={c} className={cn('max-w-[220px] truncate whitespace-nowrap px-2 py-1', muted && 'italic text-muted-foreground')} title={text.length > 40 ? text : undefined}>
                                        {text}
                                    </td>
                                );
                            })}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

function Status({ step }: { step: AskStep }) {
    if (step.status === 'write') {
        return (
            <span className="flex items-center gap-1 text-key">
                <PencilLine className="h-3 w-3" /> A change, for you to review above
            </span>
        );
    }
    if (step.status === 'error' || step.status === 'refused') {
        return (
            <span className="flex min-w-0 items-center gap-1 text-destructive" title={step.error}>
                <AlertCircle className="h-3 w-3 shrink-0" />
                <span className="truncate">{step.status === 'refused' ? 'Not run' : 'Failed'}: {step.error}</span>
            </span>
        );
    }
    const kept = step.rows?.length ?? 0;
    return <span>{step.truncated ? (step.total !== null && step.total !== undefined ? `${kept} of ${rowsWord(step.total)}` : `First ${rowsWord(kept)}`) : rowsWord(kept)}</span>;
}

function Step({ step, dialect, onOpenSql }: { step: AskStep; dialect?: SqlDialect; onOpenSql: (sql: string) => void }) {
    return (
        <li className="rounded-md border bg-background px-2.5 py-2">
            <SqlCode sql={step.sql} dialect={dialect} lines={3} />
            <div className="mt-1.5 flex items-center gap-2">
                <MetaLine className="min-w-0 flex-1">
                    <Status step={step} />
                    {step.ms !== undefined && step.status === 'ok' ? <span>{step.ms.toLocaleString()} ms</span> : null}
                </MetaLine>
                <Button variant="ghost" size="sm" className="-mr-1 h-6 shrink-0 px-2 text-xs" onClick={() => onOpenSql(step.sql)}>
                    <SquarePen className="mr-1 h-3 w-3" />
                    Open in editor
                </Button>
            </div>
            {step.status === 'ok' && <Rows step={step} />}
        </li>
    );
}

/** "2 queries · 120 rows", for the line under an answer. */
export function StepSummary({ steps }: { steps: AskStep[] }) {
    const ok = steps.filter((s) => s.status === 'ok');
    const rows = ok.reduce((n, s) => n + (s.total ?? s.rows?.length ?? 0), 0);
    const queries = steps.length === 1 ? '1 query' : `${steps.length} queries`;
    return <>{ok.length ? `${queries} · ${rowsWord(rows)}` : queries}</>;
}

/** The queries behind an answer, each with its rows. */
export function Steps({ steps, dialect, onOpenSql }: { steps: AskStep[]; dialect?: SqlDialect; onOpenSql: (sql: string) => void }) {
    return (
        <ol className="space-y-2 duration-200 animate-in fade-in slide-in-from-top-1">
            {steps.map((step, i) => (
                <Step key={i} step={step} dialect={dialect} onOpenSql={onOpenSql} />
            ))}
        </ol>
    );
}
