// What Star is doing while it works on a question: the asterisk at work, a
// line that says what it is doing, the seconds so far, and each query as it
// runs and comes back. Where the loop knows what is happening (masking the
// question, running a query, writing) the line says so. While it waits on the
// model's first word, the line passes the time in Star's own words.

import { useEffect, useState } from 'react';
import { AlertCircle, PencilLine, Check } from 'lucide-react';
import type { AskProgress, AskStep } from '@/lib/askStar/loop';
import type { SqlDialect } from '@/lib/schemaTypes';
import { cn } from '@/lib/utils';
import { NameFinderProgress } from '../SqlEditor/MaskedNote';
import { SqlCode } from './SqlCode';
import { StarGlyph } from './StarGlyph';

/** Before it has run anything: planning. Star is the asterisk from SELECT *. */
const PLANNING = ['Reading the schema', 'Selecting *', 'Squinting at the columns', 'Counting on six arms', 'Planning a query', 'Following the keys', 'Thinking it through'];
/** After a query: reading what came back. It may still run another, so nothing here promises an answer. */
const READING = ['Reading the rows', 'Checking the numbers', 'Adding it up', 'Joining the dots', 'Looking at what came back', 'Double-checking'];
const TURN_MS = 2600;

const rowsWord = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'row' : 'rows'}`;

/** Ticks once a second, and every `every` ms for the line; both restart when `key` changes. */
function useClock(startedAt: number, key: string): { seconds: number; turn: number } {
    const [now, setNow] = useState(Date.now);
    const [since, setSince] = useState(Date.now);
    useEffect(() => setSince(Date.now()), [key]);
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 250);
        return () => clearInterval(timer);
    }, []);
    return { seconds: Math.floor((now - startedAt) / 1000), turn: Math.floor((now - since) / TURN_MS) };
}

/** A different order for each question, the same on every render of it. */
function pick(words: string[], seed: string, turn: number): string {
    let h = 0;
    for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) | 0;
    return words[(Math.abs(h) + turn) % words.length];
}

function label(progress: AskProgress | undefined, seed: string, turn: number): string {
    if (progress?.phase === 'thinking' && progress.checking) return 'Checking the answer against the rows';
    if (!progress || progress.phase === 'thinking') {
        const after = progress?.queries ?? 0;
        // Each round starts on a different line from the last.
        return after ? pick(READING, seed, turn + after * 2) : pick(PLANNING, seed, turn);
    }
    if (progress.phase === 'masking') return 'Masking personal values';
    if (progress.phase === 'writing') return progress.checking ? 'Writing it again' : 'Writing';
    return progress.queries === 1 ? 'Running a query' : `Running query ${progress.queries}`;
}

function Done({ step, dialect }: { step: AskStep; dialect?: SqlDialect }) {
    const icon =
        step.status === 'ok' ? <Check className="h-3 w-3 text-muted-foreground" />
        : step.status === 'write' ? <PencilLine className="h-3 w-3 text-key" />
        : <AlertCircle className="h-3 w-3 text-destructive" />;
    const result =
        step.status === 'ok' ? rowsWord(step.total ?? step.rows?.length ?? 0)
        : step.status === 'write' ? 'for you to review'
        : 'failed';
    return (
        <li className="flex items-center gap-2 duration-300 animate-in fade-in slide-in-from-bottom-1">
            <span className="flex w-3 shrink-0 justify-center">{icon}</span>
            <SqlCode sql={step.sql} dialect={dialect} lines={1} className="min-w-0 flex-1 text-[11px] opacity-80" />
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{result}</span>
        </li>
    );
}

function Running({ sql, dialect }: { sql: string; dialect?: SqlDialect }) {
    return (
        <li className="flex items-center gap-2 duration-300 animate-in fade-in slide-in-from-bottom-1">
            <span className="flex w-3 shrink-0 justify-center">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-key" />
            </span>
            <span className="relative min-w-0 flex-1 overflow-hidden">
                <SqlCode sql={sql} dialect={dialect} lines={1} className="text-[11px]" />
                {/* A light running along the query while the database works on it. */}
                <span className="pointer-events-none absolute inset-y-0 left-0 w-1/3 animate-scan bg-gradient-to-r from-transparent via-background/70 to-transparent motion-reduce:hidden" />
            </span>
        </li>
    );
}

export function Thinking({ id, startedAt, progress, steps, dialect }: { id: string; startedAt: number; progress?: AskProgress; steps: AskStep[]; dialect?: SqlDialect }) {
    const phaseKey = `${progress?.phase ?? 'start'}:${progress && 'queries' in progress ? progress.queries : 0}`;
    const { seconds, turn } = useClock(startedAt, phaseKey);
    const querying = progress?.phase === 'querying';
    const line = label(progress, id, turn);
    // Star's last remark before a query stays up while it reads the result: a query on a
    // local database is over before the remark could be read.
    const [note, setNote] = useState('');
    const latest = querying ? progress.note.trim() : '';
    useEffect(() => {
        if (latest) setNote(latest);
    }, [latest]);
    // The query running now is in the trail until its step arrives.
    const running = querying && steps.length < progress.queries ? progress.sql : null;

    return (
        <div className="space-y-2" aria-live="polite" aria-busy>
            <div className="flex items-center gap-2">
                <StarGlyph size={16} working className={cn('transition-colors duration-500', querying ? 'text-key' : 'text-foreground')} />
                {/* Two spans: the line slides in when it changes, and the light passes over it all the while. */}
                <span key={line} className="min-w-0 flex-1 truncate text-[13px] duration-300 animate-in fade-in slide-in-from-bottom-1">
                    <span className="bg-[linear-gradient(90deg,hsl(var(--muted-foreground))_0%,hsl(var(--muted-foreground))_40%,hsl(var(--foreground))_50%,hsl(var(--muted-foreground))_60%,hsl(var(--muted-foreground))_100%)] bg-[length:200%_100%] bg-clip-text text-transparent animate-shimmer motion-reduce:animate-none motion-reduce:bg-none motion-reduce:text-muted-foreground">
                        {line}
                    </span>
                </span>
                {seconds >= 1 && <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{seconds}s</span>}
            </div>
            {note && progress?.phase !== 'writing' && <p className="pl-[23px] text-xs italic leading-5 text-muted-foreground [overflow-wrap:anywhere]">{note}</p>}
            {(steps.length > 0 || running) && (
                <ol className="space-y-1 pl-[23px]">
                    {steps.map((step, i) => (
                        <Done key={i} step={step} dialect={dialect} />
                    ))}
                    {running && <Running key={`run${steps.length}`} sql={running} dialect={dialect} />}
                </ol>
            )}
            <NameFinderProgress className="pl-[23px]" />
        </div>
    );
}
