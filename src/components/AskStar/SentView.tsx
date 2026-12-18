// "What Star sent": the request behind an answer, exactly as the model got
// it, with every placeholder marked. Masking asks to be trusted; this is
// where it can be checked.

import { Fragment, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import type { ModelMessage } from '@/lib/askStar/loop';
import { maskedLine, type MaskReport } from '@/lib/privacy/policy';
import { HIDDEN } from '@/lib/privacy/session';
import { cn } from '@/lib/utils';

const MARK = /(<\s*[a-z]+_\d+\s*>|\[hidden\])/gi;

function marked(text: string): ReactNode {
    return text.split(MARK).map((piece, i) =>
        i % 2 === 1 ? (
            <mark key={i} className="rounded-sm bg-key/15 px-0.5 font-medium text-foreground" title={piece === HIDDEN ? 'A hidden column: its value never left' : 'A stand-in: the real value never left'}>
                {piece}
            </mark>
        ) : (
            <Fragment key={i}>{piece}</Fragment>
        ),
    );
}

function Message({ label, text, folded }: { label: string; text: string; folded?: boolean }) {
    const [open, setOpen] = useState(!folded);
    return (
        <div>
            <button
                type="button"
                className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none"
                onClick={() => setOpen((v) => !v)}
                aria-expanded={open}
            >
                <ChevronRight className={cn('h-3 w-3 transition-transform', open && 'rotate-90')} />
                {label}
            </button>
            {open && <pre className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap rounded bg-muted/50 px-2 py-1.5 font-mono text-[11px] leading-4 [overflow-wrap:anywhere]">{marked(text)}</pre>}
        </div>
    );
}

function label(message: ModelMessage): string {
    if (message.role === 'system') return 'Instructions and schema';
    if (message.role === 'user') return message.content.startsWith('Result of that query:') ? 'Result' : 'You';
    if (message.role === 'tool') return 'Result';
    return 'Star';
}

function text(message: ModelMessage): string {
    if (message.role === 'assistant' && message.toolCalls?.length) {
        const calls = message.toolCalls.map((c) => `${c.name}(${c.arguments})`).join('\n');
        return message.content ? `${message.content}\n\n${calls}` : calls;
    }
    return message.content;
}

/** The request behind an answer, message by message, with what was masked in it said first. */
export function SentDetail({ sent, reply, masking }: { sent: ModelMessage[]; reply?: string; masking?: MaskReport | null }) {
    const masked = maskedLine(masking);
    return (
        <div className="space-y-2 rounded-md border px-2.5 py-2 duration-200 animate-in fade-in slide-in-from-top-1">
            <p className="text-[11px] leading-snug text-muted-foreground">
                {masked ? `${masked} ` : ''}
                This is exactly what the model received for this answer, in its last request, which holds every earlier one. Marked values are stand-ins or hidden: the real ones never left this computer.
            </p>
            {sent.map((m, i) => (
                <Message key={i} label={label(m)} text={text(m)} folded={m.role === 'system'} />
            ))}
            {reply !== undefined && <Message label="Star's reply, as written" text={reply} />}
        </div>
    );
}
