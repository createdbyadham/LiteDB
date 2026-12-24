// Ask Star: a chat beside the editors that answers questions about the open
// database in words, with the queries it ran and their rows under each
// answer. It only reads: a change it writes waits under the answer until the
// user reviews it and runs it. Before a hosted provider sees anything from a
// connection it asks once, it is off on a connection tagged production, and
// with masking on personal values leave as stand-ins (src/lib/askStar).

import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { AlertCircle, ArrowRight, ArrowUp, ChevronRight, EyeOff, Laptop, MessageSquarePlus, RotateCcw, ShieldAlert, Square, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { aiService } from '@/lib/aiService';
import type { TextToSqlReadiness } from '@/lib/aiReadiness';
import { changeKey, leftOut, whyReadOnly } from '@/lib/askStar/changes';
import { chartFor } from '@/lib/askStar/chart';
import { askQuestion, clearChat, reviewChange, stopChat, useChat, type ChatEntry } from '@/lib/askStar/chat';
import { giveConsent, useConsent } from '@/lib/askStar/consent';
import { MAX_ROWS } from '@/lib/askStar/prompt';
import { suggestQuestions } from '@/lib/askStar/suggestions';
import { emitAppCommand } from '@/lib/commands';
import { visibleTables, type OpenConnection } from '@/lib/db/connections';
import { mascot, useMascot } from '@/lib/mascot';
import { policyFor } from '@/lib/queryGate';
import { requestUndo } from '@/lib/undoEvents';
import { cn } from '@/lib/utils';
import { MaskedNote } from '../SqlEditor/MaskedNote';
import { checkedInFull } from '@/lib/privacy/policy';
import { AnswerText } from './AnswerText';
import { SentDetail } from './SentView';
import { StarGlyph } from './StarGlyph';
import { StepSummary, Steps } from './StepList';
import type { ChangeControls } from './SuggestedSql';
import { Thinking } from './Thinking';

/** The provider as Settings has it now, read again whenever Settings saves. */
function useProvider() {
    const read = () => ({ key: aiService.providerKey(), name: aiService.providerName(), local: aiService.providerIsLocal(), masked: aiService.maskingOn() });
    const [provider, setProvider] = useState(read);
    const [readiness, setReadiness] = useState<TextToSqlReadiness | null>(null);
    useEffect(() => {
        let live = true;
        const check = () => {
            setProvider(read());
            void aiService.readiness().then(
                (r) => live && setReadiness(r),
                () => live && setReadiness(null),
            );
        };
        check();
        window.addEventListener('aiSettingsChanged', check);
        return () => {
            live = false;
            window.removeEventListener('aiSettingsChanged', check);
        };
    }, []);
    return { ...provider, missing: readiness?.status === 'missing' ? readiness : null };
}

/** Why changes cannot run on this connection, as its mode is now. */
function useReadOnly(conn: OpenConnection): string | null {
    const read = useCallback(() => whyReadOnly(conn.dataFile, policyFor(conn.id)), [conn.dataFile, conn.id]);
    const [why, setWhy] = useState(read);
    useEffect(() => {
        const check = () => setWhy(read());
        check();
        window.addEventListener('sqlPolicyChanged', check);
        return () => window.removeEventListener('sqlPolicyChanged', check);
    }, [read]);
    return why;
}

function PrivacyChip({ masked, local, name }: { masked: boolean; local: boolean; name: string }) {
    if (masked) {
        return (
            <span className="flex items-center gap-1 text-[11px] text-muted-foreground" title={`Personal values go to ${name} as stand-ins. Settings, AI provider, Mask personal data.`}>
                <EyeOff className="h-3 w-3" /> Masked
            </span>
        );
    }
    if (local) {
        return (
            <span className="flex items-center gap-1 text-[11px] text-muted-foreground" title={`${name} runs on this computer: nothing leaves it.`}>
                <Laptop className="h-3 w-3" /> On this computer
            </span>
        );
    }
    return (
        <span className="flex items-center gap-1 text-[11px] text-key" title={`Masking is off in Settings: values go to ${name} as they are.`}>
            <ShieldAlert className="h-3 w-3" /> Not masked
        </span>
    );
}

/** A small switch in the line under an answer, opening what it names below. */
function Toggle({ open, onClick, title, children }: { open: boolean; onClick: () => void; title?: string; children: ReactNode }) {
    return (
        <button
            type="button"
            className={cn(
                'flex items-center gap-1 whitespace-nowrap rounded text-xs transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                open ? 'text-foreground' : 'text-muted-foreground',
            )}
            onClick={onClick}
            aria-expanded={open}
            title={title}
        >
            <ChevronRight className={cn('h-3.5 w-3.5 transition-transform', open && 'rotate-90')} />
            {children}
        </button>
    );
}

/** An answer counts as new for the moment after it arrives: it comes in a block at a time then, not when the panel opens again. */
const FRESH_MS = 1500;

const NONE: string[] = [];

/** Memoized: while an answer is written the panel draws every frame, and the ones before it have not changed. */
const Entry = memo(function Entry({ entry, conn, readOnly, onOpenSql, onRetry }: { entry: ChatEntry; conn: OpenConnection; readOnly: string | null; onOpenSql: (sql: string) => void; onRetry?: () => void }) {
    const { dialect } = conn;
    const [open, setOpen] = useState<'steps' | 'sent' | null>(null);
    const running = entry.status === 'running';
    const { progress } = entry;
    // The answer so far, or the one being checked. What was written before a stop or a failure stays too.
    const draft = progress?.phase === 'writing' || (running && progress?.phase === 'thinking') ? (progress.text ?? '') : '';
    const text = entry.answer ?? draft;
    const toggle = (what: 'steps' | 'sent') => setOpen((v) => (v === what ? null : what));
    const masked = entry.masking?.masked ?? 0;
    const took = entry.endedAt ? Math.max(1, Math.round((entry.endedAt - entry.startedAt) / 1000)) : null;
    const proposed = useMemo(() => (running ? NONE : leftOut(text, entry.steps.filter((s) => s.status === 'write').map((s) => s.sql))), [running, text, entry.steps]);
    const chart = useMemo(() => (entry.status === 'done' ? chartFor(entry.steps, entry.answer ?? '') : null), [entry.status, entry.steps, entry.answer]);
    const changes: ChangeControls = {
        readOnly,
        stateOf: (sql) => entry.changes?.[changeKey(sql)],
        review: (sql) => void reviewChange(conn, entry.id, sql),
        undo: requestUndo,
    };
    const fresh = entry.endedAt !== undefined && Date.now() - entry.endedAt < FRESH_MS;
    return (
        <section className="space-y-2.5">
            <div className="ml-auto w-fit max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-muted px-3 py-1.5 text-sm leading-6 [overflow-wrap:anywhere]">{entry.question}</div>
            {/* Above the line that says what Star is doing, so the words stay where they are when that line goes. */}
            {(text || proposed.length > 0) && (
                <div className={cn('transition-opacity duration-300', progress?.phase === 'thinking' && running && 'opacity-50')}>
                    <AnswerText
                        text={text}
                        chart={chart}
                        proposed={proposed}
                        changes={running ? null : changes}
                        onOpenSql={onOpenSql}
                        dialect={dialect}
                        fresh={fresh}
                        written={entry.answer === undefined || entry.written}
                    />
                </div>
            )}
            {running && <Thinking id={entry.id} startedAt={entry.startedAt} progress={progress} steps={entry.steps} dialect={dialect} />}
            {entry.status === 'failed' && (
                <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-xs leading-5 text-destructive">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <p className="min-w-0 flex-1 [overflow-wrap:anywhere]">{entry.error}</p>
                    {onRetry && (
                        <Button variant="ghost" size="sm" className="-my-1 -mr-1 h-6 shrink-0 px-2 text-xs text-foreground" onClick={onRetry}>
                            <RotateCcw className="mr-1 h-3 w-3" />
                            Try again
                        </Button>
                    )}
                </div>
            )}
            {entry.status === 'stopped' && <p className="text-xs text-muted-foreground">Stopped.</p>}
            {!running && (entry.steps.length > 0 || entry.sent) && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    {entry.steps.length > 0 && (
                        <Toggle open={open === 'steps'} onClick={() => toggle('steps')}>
                            <StepSummary steps={entry.steps} />
                        </Toggle>
                    )}
                    {entry.sent && (
                        <Toggle open={open === 'sent'} onClick={() => toggle('sent')} title="The request exactly as the model received it">
                            What Star sent
                            {masked > 0 && (
                                <span className="flex items-center gap-1 text-muted-foreground">
                                    · <EyeOff className="h-3 w-3" /> {masked} masked
                                </span>
                            )}
                        </Toggle>
                    )}
                    {took !== null && <span className="ml-auto text-[11px] tabular-nums text-muted-foreground" title="How long the answer took">{took}s</span>}
                </div>
            )}
            {open === 'steps' && <Steps steps={entry.steps} dialect={dialect} onOpenSql={onOpenSql} />}
            {open === 'sent' && entry.sent && <SentDetail sent={entry.sent} reply={entry.reply} masking={entry.masking} />}
            {entry.status === 'done' && entry.unsupported && entry.unsupported.length > 0 && <UnsupportedNote numbers={entry.unsupported} />}
            {/* Said where it shows: names that were not looked for are a gap in the masking, not a detail. */}
            {entry.status === 'done' && entry.masking && !checkedInFull(entry.masking) && <MaskedNote report={{ ...entry.masking, masked: 0 }} />}
        </section>
    );
});

/** Under an answer with a number no query returned, after Star has looked again: worked out in its head, or wrong. */
function UnsupportedNote({ numbers }: { numbers: number[] }) {
    const shown = numbers.slice(0, 4).map((n) => n.toLocaleString(undefined, { maximumFractionDigits: 6 }));
    const rest = numbers.length - shown.length;
    return (
        <p className="flex items-start gap-1.5 text-[11px] leading-snug text-muted-foreground">
            <AlertCircle className="mt-px h-3 w-3 shrink-0 text-key" />
            <span>
                No query returned <span className="tabular-nums text-foreground">{shown.join(', ')}</span>
                {rest > 0 && ` and ${rest} more`}, so check {numbers.length === 1 ? 'it' : 'them'} before you rely on {numbers.length === 1 ? 'it' : 'them'}.
            </span>
        </p>
    );
}

function Suggestions({ conn, onPick, disabled }: { conn: OpenConnection; onPick: (question: string) => void; disabled: boolean }) {
    const schema = aiService.getSchema();
    const questions = useMemo(() => suggestQuestions(schema, visibleTables(conn).filter((t) => t.type !== 'view').map((t) => t.name)), [conn, schema]);
    return (
        <div className="px-1 pt-4">
            <StarGlyph size={22} className="text-foreground" />
            <p className="mt-3 text-sm font-medium">Ask about the data in {conn.name}</p>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
                Star runs read-only queries and answers in words, with the queries and their rows under each answer so you can check it. Ask for a change and it writes the statement for you to review and run.
            </p>
            {questions.length > 0 && (
                <div className="mt-5 space-y-1.5">
                    <p className="text-[11px] text-muted-foreground">Try</p>
                    {questions.map((q) => (
                        <button
                            key={q}
                            type="button"
                            className="group flex w-full items-center gap-2 rounded-md border px-2.5 py-2 text-left text-xs leading-5 transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                            onClick={() => onPick(q)}
                            disabled={disabled}
                        >
                            <span className="min-w-0 flex-1">{q}</span>
                            <ArrowRight className="h-3.5 w-3.5 shrink-0 -translate-x-1 text-muted-foreground opacity-0 transition-all group-hover:translate-x-0 group-hover:opacity-100 group-focus-visible:translate-x-0 group-focus-visible:opacity-100" />
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}

function AskStarPanel({ conn, onClose, focusRequest, settled }: { conn: OpenConnection; onClose: () => void; focusRequest: number; settled: boolean }) {
    const chat = useChat(conn.id);
    const provider = useProvider();
    const consented = useConsent(conn.id, provider.key);
    const { prefs } = useMascot();
    const [draft, setDraft] = useState('');
    const input = useRef<HTMLTextAreaElement>(null);
    const scroller = useRef<HTMLDivElement>(null);

    const readOnly = useReadOnly(conn);
    const blocked = conn.production;
    const needsConsent = !provider.local && !consented;
    const ready = !blocked && !provider.missing && !needsConsent;

    // Star hops onto the panel once it has slid in, and off again as it starts to close.
    useEffect(() => (prefs.visible && settled ? mascot.perchOn('chat') : undefined), [prefs.visible, settled]);

    // Without scrolling: while the panel slides in, its box is narrower than the panel, and
    // the browser would scroll the box to bring the field into view.
    useEffect(() => {
        if (ready) input.current?.focus({ preventScroll: true });
    }, [ready, focusRequest]);

    // Follow the newest answer as it grows, unless you scrolled up to read something. A question you ask is followed again.
    const last = chat.entries[chat.entries.length - 1];
    const follow = useRef({ on: true, top: 0 });
    const onScroll = () => {
        const el = scroller.current;
        if (!el) return;
        const below = el.scrollHeight - el.scrollTop - el.clientHeight;
        // Up first: a slow scroll is still near the bottom when the next words come.
        if (el.scrollTop < follow.current.top && below > 1) follow.current.on = false;
        else if (below < 24) follow.current.on = true;
        follow.current.top = el.scrollTop;
    };
    useEffect(() => {
        follow.current.on = true;
    }, [conn.id, chat.entries.length]);
    useEffect(() => {
        const el = scroller.current;
        if (el && follow.current.on) el.scrollTop = el.scrollHeight;
    }, [conn.id, chat.entries.length, last?.status, last?.steps.length, last?.progress]);

    const resize = () => {
        const el = input.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
    };

    const send = useCallback(
        (question: string) => {
            const q = question.trim();
            if (!q || chat.busy || !ready) return;
            setDraft('');
            requestAnimationFrame(resize);
            void askQuestion(conn, q);
        },
        [chat.busy, conn, ready],
    );

    const onSubmit = (event: FormEvent) => {
        event.preventDefault();
        send(draft);
    };
    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            send(draft);
        }
    };
    const openSql = useCallback((sql: string) => {
        emitAppCommand({ type: 'switchTab', tab: 'query' });
        emitAppCommand({ type: 'newQueryTab', sql });
    }, []);

    return (
        <aside className="flex h-full w-[380px] shrink-0 flex-col border-l bg-background" aria-label="Ask Star">
            <header className="flex h-10 shrink-0 items-center gap-2.5 border-b pl-3 pr-1.5">
                <h2 className="flex items-center gap-1.5 text-sm font-medium">
                    <StarGlyph size={13} working={chat.busy} className="text-foreground" />
                    Ask Star
                </h2>
                {!blocked && <PrivacyChip masked={provider.masked} local={provider.local} name={provider.name} />}
                <div className="ml-auto flex items-center">
                    <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-muted-foreground hover:text-foreground"
                        onClick={() => clearChat(conn.id)}
                        disabled={!chat.entries.length}
                        title="New chat"
                        aria-label="New chat"
                    >
                        <MessageSquarePlus className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="h-7 w-7 text-muted-foreground hover:text-foreground" onClick={onClose} title="Close" aria-label="Close Ask Star">
                        <X className="h-3.5 w-3.5" />
                    </Button>
                </div>
            </header>

            {/* Room at the bottom for Star, who sits on the bubble below and would cover the last line. */}
            <div ref={scroller} onScroll={onScroll} className={cn('min-h-0 flex-1 overflow-y-auto px-3 pt-4', prefs.visible ? 'pb-14' : 'pb-4')}>
                {chat.entries.length ? (
                    <div className="space-y-7">
                        {chat.entries.map((entry, i) => (
                            <Entry
                                key={entry.id}
                                entry={entry}
                                conn={conn}
                                readOnly={readOnly}
                                onOpenSql={openSql}
                                onRetry={i === chat.entries.length - 1 && !chat.busy && ready ? () => send(entry.question) : undefined}
                            />
                        ))}
                    </div>
                ) : (
                    !blocked && <Suggestions conn={conn} onPick={send} disabled={!ready} />
                )}
            </div>

            {/* Answers fade out just above the bubble, instead of being cut off beside its round corners. */}
            <footer className="relative shrink-0 px-3 pb-3 before:pointer-events-none before:absolute before:inset-x-3 before:bottom-full before:h-4 before:bg-gradient-to-t before:from-background before:to-transparent before:content-['']">
                {/* One bubble whatever it holds, with Star on its edge: the same element throughout, so Star stays on it as it grows or shrinks. */}
                <div data-mascot-perch="chat" className={cn('rounded-[20px] border bg-card', ready ? 'focus-within:ring-1 focus-within:ring-ring' : 'p-4')}>
                    {blocked ? (
                        <p className="text-xs leading-5 text-muted-foreground">
                            Ask Star is off on a connection tagged production. Its answers need rows of data, and production is where data matters most. Change the tag in the connection's settings.
                        </p>
                    ) : provider.missing ? (
                        <div className="space-y-2">
                            <p className="text-sm font-medium">{provider.missing.title.replace('Text to SQL', 'Ask Star')}</p>
                            <p className="text-xs leading-5 text-muted-foreground">{provider.missing.detail}</p>
                            <Button size="sm" variant="outline" className="!mt-3 h-8 rounded-full px-4 text-xs" onClick={() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { tab: 'ai' } }))}>
                                Open Settings
                            </Button>
                        </div>
                    ) : needsConsent ? (
                        <div className="space-y-2">
                            <p className="text-sm font-medium [text-wrap:balance]">Send data from {conn.name} to {provider.name}?</p>
                            <p className="text-xs leading-5 text-muted-foreground">
                                To answer, Star sends {provider.name} this database's schema and up to {MAX_ROWS} rows from each query it runs.{' '}
                                {provider.masked
                                    ? 'Personal values are masked first, on this computer.'
                                    : 'Masking is off in Settings, so values go as they are.'}{' '}
                                You're asked once for this connection.
                            </p>
                            <Button size="sm" className="!mt-3 h-8 rounded-full px-4 text-xs" onClick={() => giveConsent(conn.id, provider.key)}>
                                Allow for this connection
                            </Button>
                        </div>
                    ) : (
                        <form onSubmit={onSubmit} className="flex items-end gap-1.5 py-1.5 pl-4 pr-1.5">
                            <textarea
                                ref={input}
                                rows={1}
                                value={draft}
                                onChange={(e) => {
                                    setDraft(e.target.value);
                                    resize();
                                }}
                                onKeyDown={onKeyDown}
                                placeholder="Ask about your data"
                                aria-label="Ask Star a question"
                                className="max-h-32 min-h-[28px] flex-1 resize-none bg-transparent py-1 text-sm leading-5 outline-none placeholder:text-muted-foreground"
                            />
                            {chat.busy ? (
                                <Button type="button" variant="ghost" size="icon" className="h-7 w-7 shrink-0 rounded-full" onClick={() => stopChat(conn.id)} title="Stop" aria-label="Stop">
                                    <Square className="h-3 w-3 fill-current" />
                                </Button>
                            ) : (
                                <Button type="submit" size="icon" className="h-7 w-7 shrink-0 rounded-full" disabled={!draft.trim()} title="Ask" aria-label="Ask">
                                    <ArrowUp className="h-3.5 w-3.5" />
                                </Button>
                            )}
                        </form>
                    )}
                </div>
                {ready && <p className="mt-1.5 px-4 text-[11px] text-muted-foreground">Star only reads · up to {MAX_ROWS} rows per query</p>}
            </footer>
        </aside>
    );
}

const reducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/**
 * Ask Star beside the editors. It slides in from the right while the side
 * bars fold (onSlide, in the same frame), so the table keeps about the width
 * it had, and slides out again when closed, staying mounted until it is gone.
 * With reduced motion it is simply there or not.
 */
export function AskStarDock({
    open,
    conn,
    onClose,
    focusRequest,
    onSlide,
}: {
    open: boolean;
    conn: OpenConnection;
    onClose: () => void;
    focusRequest: number;
    /** Called as the panel starts to slide in (true) or out (false). */
    onSlide?: (wide: boolean) => void;
}) {
    const [still] = useState(reducedMotion);
    const slide = useRef(onSlide);
    slide.current = onSlide;
    const [mounted, setMounted] = useState(open);
    const [wide, setWide] = useState(open && still);
    const [settled, setSettled] = useState(open && still);

    useEffect(() => {
        if (open) {
            setMounted(true);
            if (still) {
                setWide(true);
                setSettled(true);
                slide.current?.(true);
                return;
            }
            // Two frames: the panel is drawn at no width first, so its width has somewhere to
            // move from and the slow frame that first draws it is over before anything moves.
            let inner = 0;
            const outer = requestAnimationFrame(() => {
                inner = requestAnimationFrame(() => {
                    setWide(true);
                    slide.current?.(true);
                });
            });
            return () => {
                cancelAnimationFrame(outer);
                cancelAnimationFrame(inner);
            };
        }
        setSettled(false);
        setWide(false);
        slide.current?.(false);
        if (still) setMounted(false);
    }, [open, still]);

    if (!mounted) return null;
    return (
        <div
            className={cn(
                'h-full shrink-0 overflow-hidden transition-[width,opacity] duration-300 ease-in-out motion-reduce:transition-none',
                wide ? 'w-[380px] opacity-100' : 'w-0 opacity-0',
            )}
            onTransitionEnd={(e) => {
                if (e.target !== e.currentTarget || e.propertyName !== 'width') return;
                if (open) setSettled(true);
                else setMounted(false);
            }}
        >
            <AskStarPanel conn={conn} onClose={onClose} focusRequest={focusRequest} settled={settled} />
        </div>
    );
}
