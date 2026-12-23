// Star's answer as text: paragraphs, lists, **bold**, `code`, and a ```sql
// block for a change Star suggests, which the user can review and run. A small
// reader of the markdown models write, built from React elements: nothing
// in an answer is ever put on the page as HTML.

import { Fragment, useMemo, type CSSProperties, type ReactNode } from 'react';
import { codeBlocks, type AnswerCode } from '@/lib/askStar/changes';
import type { Chart } from '@/lib/askStar/chart';
import type { SqlDialect } from '@/lib/schemaTypes';
import { cn } from '@/lib/utils';
import { AnswerChart } from './AnswerChart';
import { SuggestedSql, type ChangeControls } from './SuggestedSql';

type Block = ({ type: 'code' } & AnswerCode) | { type: 'list'; ordered: boolean; items: string[] } | { type: 'para'; text: string };

const LIST_ITEM = /^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/;

function blocks(text: string): Block[] {
    const out: Block[] = [];
    let at = 0;
    const pieces: (string | AnswerCode)[] = [];
    for (const code of codeBlocks(text)) {
        pieces.push(text.slice(at, code.start), code);
        at = code.end;
    }
    for (const part of [...pieces, text.slice(at)]) {
        if (typeof part !== 'string') {
            out.push({ type: 'code', ...part });
            continue;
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
    }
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
 * An answer that arrives whole comes in a block at a time, each a moment after
 * the last. One that was on screen while it was written stays as it is, and
 * only the chart and the changes under it come in. One read again later is
 * just there.
 */
export function AnswerText({
    text,
    chart,
    proposed,
    changes,
    onOpenSql,
    dialect,
    fresh,
    written,
}: {
    text: string;
    /** What its queries found, drawn, when that says it better. */
    chart?: Chart | null;
    /** Changes Star left out of its words, shown after them. */
    proposed: string[];
    /** Null while it is being written. */
    changes: ChangeControls | null;
    onOpenSql: (sql: string) => void;
    dialect?: SqlDialect;
    fresh?: boolean;
    /** Its words were on screen as they were written. */
    written?: boolean;
}) {
    const enter = (i: number): { className?: string; style?: CSSProperties } =>
        fresh ? { className: 'duration-500 animate-in fade-in slide-in-from-bottom-1 fill-mode-both', style: { animationDelay: `${i * 90}ms` } } : {};
    const said = useMemo(() => blocks(text), [text]);
    const after = written ? 0 : said.length;
    return (
        <div className="space-y-2 text-sm leading-6 text-foreground [overflow-wrap:anywhere]">
            {said.map((block, i) => {
                const { className, style } = written ? {} : enter(i);
                if (block.type === 'code') {
                    return <SuggestedSql key={i} sql={block.text} isSql={block.sql} dialect={dialect} changes={changes} onOpenSql={onOpenSql} className={className} style={style} />;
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
            {chart && <AnswerChart chart={chart} fresh={fresh} {...enter(after)} />}
            {proposed.map((sql, i) => (
                <SuggestedSql key={`p${i}`} sql={sql} dialect={dialect} changes={changes} onOpenSql={onOpenSql} {...enter(after + 1 + i)} />
            ))}
        </div>
    );
}
