// Star's answer as text: paragraphs, lists, **bold**, `code`, and a ```sql
// block for a change Star suggests, with Open in editor under it. A small
// reader of the markdown models write, built from React elements: nothing
// in an answer is ever put on the page as HTML.

import { Fragment, type CSSProperties, type ReactNode } from 'react';
import { SquarePen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { SqlDialect } from '@/lib/schemaTypes';
import { cn } from '@/lib/utils';
import { SqlCode } from './SqlCode';

type Block = { type: 'code'; text: string } | { type: 'list'; ordered: boolean; items: string[] } | { type: 'para'; text: string };

const LIST_ITEM = /^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/;

function blocks(text: string): Block[] {
    const out: Block[] = [];
    const parts = text.split(/```[^\n]*\n?/);
    parts.forEach((part, i) => {
        if (i % 2 === 1) {
            if (part.trim()) out.push({ type: 'code', text: part.trim() });
            return;
        }
        for (const chunk of part.split(/\n\s*\n/)) {
            const lines = chunk.split('\n').filter((l) => l.trim());
            if (!lines.length) continue;
            let para: string[] = [];
            const flush = () => {
                if (para.length) out.push({ type: 'para', text: para.join('\n') });
                para = [];
            };
            for (const line of lines) {
                const item = LIST_ITEM.exec(line);
                const last = out[out.length - 1];
                if (item) {
                    flush();
                    const ordered = item[1] !== undefined;
                    if (last?.type === 'list' && last.ordered === ordered && !para.length) last.items.push(item[2]);
                    else out.push({ type: 'list', ordered, items: [item[2]] });
                } else {
                    para.push(line);
                }
            }
            flush();
        }
    });
    return out;
}

/** **bold** and `code` inside a line. */
function inline(text: string): ReactNode {
    const pieces = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
    return pieces.map((piece, i) => {
        if (/^\*\*[^*]+\*\*$/.test(piece)) return <strong key={i} className="font-semibold">{piece.slice(2, -2)}</strong>;
        if (/^`[^`]+`$/.test(piece)) return <code key={i} className="rounded bg-muted px-1 py-px font-mono text-[12px]">{piece.slice(1, -1)}</code>;
        return <Fragment key={i}>{piece}</Fragment>;
    });
}

/**
 * A new answer comes in a block at a time, each a moment after the last, as
 * it would if it were being written; one read again later is just there.
 */
export function AnswerText({ text, onOpenSql, dialect, fresh }: { text: string; onOpenSql: (sql: string) => void; dialect?: SqlDialect; fresh?: boolean }) {
    const enter = (i: number): { className?: string; style?: CSSProperties } =>
        fresh ? { className: 'duration-500 animate-in fade-in slide-in-from-bottom-1 fill-mode-both', style: { animationDelay: `${i * 90}ms` } } : {};
    return (
        <div className="space-y-2 text-sm leading-6 text-foreground [overflow-wrap:anywhere]">
            {blocks(text).map((block, i) => {
                const { className, style } = enter(i);
                if (block.type === 'code') {
                    return (
                        <div key={i} className={cn('rounded-md border bg-muted/40', className)} style={style}>
                            <SqlCode sql={block.text} dialect={dialect} className="px-3 py-2" />
                            <div className="flex justify-end border-t px-1.5 py-1">
                                <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => onOpenSql(block.text)}>
                                    <SquarePen className="mr-1 h-3 w-3" />
                                    Open in editor
                                </Button>
                            </div>
                        </div>
                    );
                }
                if (block.type === 'list') {
                    const List = block.ordered ? 'ol' : 'ul';
                    return (
                        <List key={i} className={cn(block.ordered ? 'list-decimal space-y-0.5 pl-5' : 'list-disc space-y-0.5 pl-5', className)} style={style}>
                            {block.items.map((item, j) => (
                                <li key={j}>{inline(item)}</li>
                            ))}
                        </List>
                    );
                }
                return (
                    <p key={i} className={cn('whitespace-pre-wrap', className)} style={style}>
                        {inline(block.text)}
                    </p>
                );
            })}
        </div>
    );
}
