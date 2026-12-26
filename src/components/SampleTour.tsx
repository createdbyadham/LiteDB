// The guide on the sample database: connect an agent, ask it to change rows,
// approve the exact rows, undo. Each step ticks itself off from the audit log,
// an agent's handshake with this window and the Undo event, so it follows what
// actually happened rather than clicks on the card.
//
// It lives in the sidebar, under the navigation, so it never covers the
// editor or its results. With the sidebar collapsed it shrinks to the current
// step's marker, which opens the sidebar again.

import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, ChevronDown, ChevronUp, Copy, Minus, Play, RotateCcw, ScrollText, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useSidebar } from '@/contexts/SidebarContext';
import { useFading } from '@/hooks/useFading';
import { toast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';
import { copyText } from '@/lib/clipboard';
import { AUDIT_RECORDED, type AuditEntry } from '@/lib/auditLog';
import { agentsConnected, onAgentActivity, onAgentConnected } from '@/lib/agentActivity';
import { emitAppCommand } from '@/lib/commands';
import { UNDO_DONE } from '@/lib/undoEvents';
import {
  appServerEntry,
  claudeCodeCommand,
  npxServerEntry,
  temporaryInstall,
  temporaryInstallWarning,
  type ServerEntry,
} from '@/lib/mcpAgentConfig';
import type { OpenConnection } from '@/lib/db/connections';
import { openSampleDatabase, SAMPLE_FRENCH_CUSTOMERS, SAMPLE_PROMPT, SAMPLE_SQL } from '@/lib/sampleDatabase';
import { isSampleEntry, restartTour, trackEntry, updateTour, useSampleTour } from '@/lib/sampleTour';
import { mascot } from '@/lib/mascot';

type MarkState = 'done' | 'current' | 'next' | 'skipped';

const STEP_TITLES = ['Connect your agent', 'Ask it to change some rows', 'Put them back'] as const;

/** The step's number in a circle: the current one carries the accent, a done one a check. */
function Marker({ n, state }: { n: number; state: MarkState }) {
  return (
    <span
      className={cn(
        'relative flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[11px] tabular-nums transition-colors duration-200',
        state === 'current' && 'bg-key font-medium text-[#141415]',
        state === 'done' && 'bg-positive/15 text-positive',
        (state === 'next' || state === 'skipped') && 'border border-border bg-card text-muted-foreground',
      )}
    >
      {state === 'done' ? <Check className="h-3 w-3" strokeWidth={2.5} /> : state === 'skipped' ? <Minus className="h-3 w-3" /> : n}
    </span>
  );
}

interface StepProps {
  n: number;
  state: MarkState;
  last?: boolean;
  /** Shown under the title whatever the state, like why a step was skipped. */
  note?: string;
  children?: React.ReactNode;
}

function Step({ n, state, last, note, children }: StepProps) {
  return (
    <li className={cn('relative flex gap-2.5', !last && 'pb-3')}>
      {/* The rail from this step's marker down to the next one. */}
      {!last && <span aria-hidden className="absolute bottom-0 left-[9.5px] top-6 w-px bg-border" />}
      <Marker n={n} state={state} />
      <div className="min-w-0 flex-1 pt-px">
        <p
          className={cn('text-[13px] leading-5', state === 'current' ? 'font-medium text-foreground' : 'text-muted-foreground')}
          aria-current={state === 'current' ? 'step' : undefined}
        >
          {STEP_TITLES[n - 1]}
        </p>
        {note && <p className="text-xs leading-5 text-muted-foreground">{note}</p>}
        {state === 'current' && children && <div className="mt-1.5 space-y-2 text-xs leading-5 text-muted-foreground">{children}</div>}
      </div>
    </li>
  );
}

/** Text to paste somewhere else, copied with one click anywhere on it. */
function CopyLine({ text, label, shell = false }: { text: string; label: string; shell?: boolean }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <button
      type="button"
      title={text}
      aria-label={label}
      onClick={() => {
        copyText(text).then(
          () => setCopied(true),
          () => toast({ title: 'Could not copy', description: 'Select the text and copy it by hand.', variant: 'destructive' }),
        );
      }}
      className="group flex w-full items-start gap-2 rounded-md border bg-background px-2 py-1.5 text-left font-mono text-[11px] leading-4 text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {shell && (
        <span aria-hidden className="select-none text-muted-foreground">
          $
        </span>
      )}
      <span className={cn('min-w-0 flex-1', shell ? 'truncate' : 'break-words')}>{text}</span>
      <span className="mt-px shrink-0 text-muted-foreground transition-colors group-hover:text-foreground">
        {copied ? <Check className="h-3 w-3 text-positive" /> : <Copy className="h-3 w-3" />}
      </span>
      <span className="sr-only" aria-live="polite">
        {copied ? 'Copied' : ''}
      </span>
    </button>
  );
}

/** A quiet action inside the guide's text. */
function TextLink({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded-sm text-left text-foreground underline decoration-foreground/30 underline-offset-2 transition-colors hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children}
    </button>
  );
}

function FooterAction({ title, disabled, onClick, children }: { title: string; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
    >
      {children}
    </button>
  );
}

export function SampleTour({ conn }: { conn: OpenConnection }) {
  const tour = useSampleTour();
  const { navSidebarCollapsed, toggleNavSidebar } = useSidebar();
  const fading = useFading(navSidebarCollapsed);
  const [entry, setEntry] = useState<ServerEntry>(npxServerEntry);
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void appServerEntry()
      .then((next) => !cancelled && setEntry(next))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const command = claudeCodeCommand(entry);
  const temporary = temporaryInstall(entry.command);

  // Entries the app writes (the editor, and agents through LiteDB --mcp), and
  // entries the npm server writes from its own process.
  useEffect(() => {
    const sample = { id: conn.id, label: conn.label };
    const onRecorded = (event: Event) => {
      const entry = (event as CustomEvent<AuditEntry | undefined>).detail;
      if (isSampleEntry(entry, sample)) trackEntry(entry);
    };
    const onUndo = () => updateTour({ undone: true });
    window.addEventListener(AUDIT_RECORDED, onRecorded);
    window.addEventListener(UNDO_DONE, onUndo);
    const stopActivity = onAgentActivity((entries) => entries.filter((e) => isSampleEntry(e, sample)).forEach(trackEntry));
    // An agent that connects now works on what is open here, which is the
    // sample while this guide shows.
    const stopConnected = onAgentConnected(() => updateTour({ connected: true }));
    return () => {
      window.removeEventListener(AUDIT_RECORDED, onRecorded);
      window.removeEventListener(UNDO_DONE, onUndo);
      stopActivity();
      stopConnected();
    };
  }, [conn.id, conn.label]);

  // An agent that connected before the guide opened, or before Start over,
  // has nothing left to announce. It is still here, working on the sample.
  useEffect(() => {
    if (!tour.connected && agentsConnected() > 0) updateTour({ connected: true });
  }, [tour.connected]);

  const navigate = useNavigate();
  const finished = !!tour.changedBy && tour.undone;
  // Said once, when the last step is done, not each time the card mounts.
  const wasFinished = useRef(finished);
  useEffect(() => {
    if (finished && !wasFinished.current) mascot.say('That is the whole idea: you saw the rows, and you got them back.', 4200);
    wasFinished.current = finished;
  }, [finished]);

  if (tour.dismissed) return null;

  const changed = !!tour.changedBy;
  const connected = tour.connected || tour.changedBy === 'agent';
  const current = !tour.connected && !changed ? 1 : !changed ? 2 : !tour.undone ? 3 : 4;
  const state = (n: number, done: boolean): MarkState => (done ? 'done' : current === n ? 'current' : 'next');
  const states: MarkState[] = [
    connected ? 'done' : tour.changedBy === 'you' ? 'skipped' : state(1, false),
    state(2, changed),
    state(3, tour.undone),
  ];

  const runYourself = () => {
    emitAppCommand({ type: 'switchTab', tab: 'query' });
    emitAppCommand({ type: 'newQueryTab', sql: SAMPLE_SQL });
  };

  const openAudit = () => {
    emitAppCommand({ type: 'switchTab', tab: 'query' });
    emitAppCommand({ type: 'openAudit' });
  };

  const startOver = async () => {
    setResetting(true);
    try {
      await openSampleDatabase({ reset: true });
      restartTour();
      navigate('/database');
    } catch (error) {
      toast({
        title: 'Could not reset the sample',
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    } finally {
      setResetting(false);
    }
  };

  const title = finished ? 'You have seen it all' : 'Try LiteDB in a minute';
  const progress = finished ? 'All 3 steps done' : `Step ${current} of 3: ${STEP_TITLES[current - 1]}`;

  // The collapsed sidebar has room for the current step's marker only.
  if (navSidebarCollapsed && !fading) {
    return (
      <div className="mt-auto flex w-14 shrink-0 animate-fade-in justify-center p-2">
        <Tooltip delayDuration={0}>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={`${title}. ${progress}. Open the guide`}
              onClick={() => {
                updateTour({ collapsed: false });
                toggleNavSidebar();
              }}
              className="flex h-9 w-9 items-center justify-center rounded-md transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Marker n={Math.min(current, 3)} state={finished ? 'done' : 'current'} />
            </button>
          </TooltipTrigger>
          <TooltipContent side="right" className="max-w-56">
            <p className="font-medium">{title}</p>
            <p className="text-xs text-muted-foreground">{progress}</p>
          </TooltipContent>
        </Tooltip>
      </div>
    );
  }

  return (
    // At the sidebar's open width while that slides, or its text would wrap again in every frame.
    <section
      aria-label="Sample database guide"
      className={cn(
        'mt-auto flex min-h-0 w-[239px] shrink flex-col px-2 pb-2',
        fading && 'pointer-events-none opacity-0 transition-opacity duration-100 motion-reduce:transition-none',
      )}
    >
      <div className="flex min-h-0 flex-col rounded-xl border bg-card animate-fade-in">
        <header className="flex h-9 shrink-0 items-center gap-1 pl-3 pr-1.5">
          <p className="min-w-0 flex-1 truncate text-[13px] font-medium">{title}</p>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 text-muted-foreground hover:text-foreground"
            aria-label={tour.collapsed ? 'Show the guide' : 'Fold the guide'}
            aria-expanded={!tour.collapsed}
            onClick={() => updateTour({ collapsed: !tour.collapsed })}
          >
            {tour.collapsed ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 text-muted-foreground hover:text-foreground"
            aria-label="Close the guide"
            onClick={() => updateTour({ dismissed: true })}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </header>

        {tour.collapsed ? (
          <p className="-mt-1 truncate px-3 pb-3 text-xs text-muted-foreground" title={progress}>
            {progress}
          </p>
        ) : (
          <div className="min-h-0 overflow-y-auto px-3 pb-3">
            <ol>
              <Step n={1} state={states[0]} note={states[0] === 'skipped' ? 'You ran the change yourself' : undefined}>
                {/* Before the command, which writes this path into Claude Code's config. */}
                {temporary && <p className="text-warning">{temporaryInstallWarning(temporary)}</p>}
                <p>
                  Run this once in a terminal, then start a new Claude Code session. It works on whatever database is
                  open in LiteDB.
                </p>
                <CopyLine text={command} label="Copy the Claude Code command" shell />
                <p>Then paste this into the new session:</p>
                <CopyLine text={SAMPLE_PROMPT} label="Copy the prompt" />
                <p>
                  <TextLink onClick={() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { tab: 'agents' } }))}>
                    Claude Desktop, Cursor or VS Code instead
                  </TextLink>
                </p>
              </Step>

              <Step n={2} state={states[1]}>
                <p>Paste this into the agent:</p>
                <CopyLine text={SAMPLE_PROMPT} label="Copy the prompt" />
                <p>
                  LiteDB shows you the{' '}
                  <span className="font-mono tabular-nums text-foreground">{SAMPLE_FRENCH_CUSTOMERS} rows</span> it would
                  change, and nothing runs until you click <span className="font-medium text-foreground">Approve</span>.
                </p>
              </Step>

              <Step n={3} state={states[2]} last>
                <p>
                  {tour.changedBy === 'agent' ? 'The agent' : 'You'} changed{' '}
                  <span className="font-mono tabular-nums text-foreground">
                    {tour.rows ? `${tour.rows.toLocaleString('en-US')} ${tour.rows === 1 ? 'row' : 'rows'}` : 'some rows'}
                  </span>
                  . Click{' '}
                  <span className="font-medium text-foreground">Undo</span> on the message that appeared, or in the audit log,
                  which also names who did it.
                </p>
                <Button variant="outline" size="sm" className="h-7 gap-1.5 px-2.5 text-xs" onClick={openAudit}>
                  <ScrollText className="h-3.5 w-3.5 text-muted-foreground" /> Open the audit log
                </Button>
              </Step>
            </ol>

            {finished && (
              <p className="mt-3 text-xs leading-5 text-muted-foreground">
                The same works on your own databases, SQLite, Postgres, MySQL, SQL Server or Oracle. Tag one as production
                and agents can only read it.
              </p>
            )}
          </div>
        )}

        {/* Outside the scrolling part, so it stays in reach on a short window. */}
        {!tour.collapsed && (
          <footer className="flex shrink-0 items-center justify-between gap-1 border-t px-1.5 py-1.5">
            {current <= 2 && (
              <FooterAction title="No agent handy? Run the same change in the SQL editor and see the same preview." onClick={runYourself}>
                <Play className="h-3.5 w-3.5" /> Run it yourself
              </FooterAction>
            )}
            <FooterAction title="Start over with fresh data" disabled={resetting} onClick={() => void startOver()}>
              <RotateCcw className={cn('h-3.5 w-3.5', resetting && 'animate-spin')} /> Start over
            </FooterAction>
          </footer>
        )}
      </div>
    </section>
  );
}
