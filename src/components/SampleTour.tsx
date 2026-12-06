// The guide on the sample database: connect an agent, ask it to change rows,
// approve the exact rows, undo. Each step ticks itself off from the audit log
// and the Undo event, so it follows what actually happened rather than clicks
// on the card.

import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, ChevronDown, ChevronUp, Copy, Play, RotateCcw, ScrollText, Settings2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { toast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';
import { copyText } from '@/lib/clipboard';
import { AUDIT_RECORDED, type AuditEntry } from '@/lib/auditLog';
import { onAgentActivity } from '@/lib/agentActivity';
import { emitAppCommand } from '@/lib/commands';
import { UNDO_DONE } from '@/lib/undoEvents';
import { appServerEntry, claudeCodeCommand, npxServerEntry } from '@/lib/mcpAgentConfig';
import type { OpenConnection } from '@/lib/db/connections';
import { openSampleDatabase, SAMPLE_FRENCH_CUSTOMERS, SAMPLE_PROMPT, SAMPLE_SQL } from '@/lib/sampleDatabase';
import { restartTour, trackEntry, updateTour, useSampleTour } from '@/lib/sampleTour';
import { mascot } from '@/lib/mascot';

interface StepProps {
  n: number;
  done: boolean;
  current: boolean;
  title: string;
  children?: React.ReactNode;
}

function Step({ n, done, current, title, children }: StepProps) {
  return (
    <li className="flex gap-2.5">
      <span
        className={cn(
          'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums',
          done ? 'bg-positive text-white' : current ? 'bg-key text-white' : 'bg-muted text-muted-foreground',
        )}
      >
        {done ? <Check className="h-3 w-3" /> : n}
      </span>
      <div className="min-w-0 flex-1">
        <p className={cn('text-sm leading-5', done ? 'text-muted-foreground line-through decoration-muted-foreground/40' : 'font-medium')}>{title}</p>
        {current && children && <div className="mt-1.5 space-y-2 text-xs text-muted-foreground leading-relaxed">{children}</div>}
      </div>
    </li>
  );
}

function CopyLine({ text, label }: { text: string; label: string }) {
  return (
    <div className="flex items-center gap-1.5 rounded-md border bg-muted/40 py-1 pl-2 pr-1">
      <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground" title={text}>
        {text}
      </code>
      <Button
        variant="ghost"
        size="icon"
        className="h-6 w-6 shrink-0"
        aria-label={label}
        onClick={() => {
          void copyText(text).then(() => toast({ title: 'Copied', description: label }));
        }}
      >
        <Copy className="h-3 w-3" />
      </Button>
    </div>
  );
}

export function SampleTour({ conn }: { conn: OpenConnection }) {
  const tour = useSampleTour();
  const [command, setCommand] = useState(() => claudeCodeCommand(npxServerEntry()));
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void appServerEntry()
      .then((entry) => !cancelled && setCommand(claudeCodeCommand(entry)))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // Entries the app writes (the editor, and agents through LiteDB --mcp), and
  // entries the npm server writes from its own process.
  useEffect(() => {
    const onRecorded = (event: Event) => {
      const entry = (event as CustomEvent<AuditEntry>).detail;
      if (entry?.connection === conn.label) trackEntry(entry);
    };
    const onUndo = () => updateTour({ undone: true });
    window.addEventListener(AUDIT_RECORDED, onRecorded);
    window.addEventListener(UNDO_DONE, onUndo);
    const stop = onAgentActivity((entries) => entries.filter((e) => e.connection === conn.label).forEach(trackEntry));
    return () => {
      window.removeEventListener(AUDIT_RECORDED, onRecorded);
      window.removeEventListener(UNDO_DONE, onUndo);
      stop();
    };
  }, [conn.label]);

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
  const current = !tour.connected && !changed ? 1 : !changed ? 2 : !tour.undone ? 3 : 4;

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

  return (
    <aside
      aria-label="Sample database guide"
      className="fixed bottom-9 left-3 z-40 w-[min(22rem,calc(100vw-1.5rem))] rounded-xl border bg-popover/95 shadow-lg backdrop-blur animate-fade-in"
    >
      <header className="flex items-center gap-2 border-b px-3 py-2">
        <p className="flex-1 text-sm font-semibold">{finished ? 'You have seen it all' : 'Try LiteDB in a minute'}</p>
        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6"
          aria-label={tour.collapsed ? 'Show the guide' : 'Fold the guide'}
          onClick={() => updateTour({ collapsed: !tour.collapsed })}
        >
          {tour.collapsed ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
        </Button>
        <Button variant="ghost" size="icon" className="h-6 w-6" aria-label="Close the guide" onClick={() => updateTour({ dismissed: true })}>
          <X className="h-3.5 w-3.5" />
        </Button>
      </header>

      {!tour.collapsed && (
        <div className="space-y-3 px-3 py-3">
          <ol className="space-y-2.5">
            <Step n={1} done={tour.connected || tour.changedBy === 'agent'} current={current === 1} title="Connect your agent">
              <p>Run this once, then start a new Claude Code session. It follows whatever is open here.</p>
              <CopyLine text={command} label="Claude Code command copied" />
              <button
                type="button"
                className="inline-flex items-center gap-1 text-key hover:underline"
                onClick={() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { tab: 'agents' } }))}
              >
                <Settings2 className="h-3 w-3" /> Claude Desktop, Cursor or VS Code instead
              </button>
            </Step>

            <Step n={2} done={changed} current={current === 2} title="Ask it to change some rows">
              <p>Paste this into the agent:</p>
              <CopyLine text={SAMPLE_PROMPT} label="Prompt copied" />
              <p>
                LiteDB shows you the {SAMPLE_FRENCH_CUSTOMERS} rows it would change, and nothing runs until you click{' '}
                <span className="font-medium text-foreground">Approve</span>.
              </p>
            </Step>

            <Step n={3} done={tour.undone} current={current === 3} title="Put them back">
              <p>
                {tour.changedBy === 'agent' ? 'The agent' : 'You'} changed {SAMPLE_FRENCH_CUSTOMERS} customers. Click{' '}
                <span className="font-medium text-foreground">Undo</span> on the message that appeared, or in the audit log,
                which also names who did it.
              </p>
              <Button variant="outline" size="sm" className="h-7 text-xs" onClick={openAudit}>
                <ScrollText className="mr-1 h-3.5 w-3.5" /> Open the audit log
              </Button>
            </Step>
          </ol>

          {current <= 2 && (
            <p className="border-t pt-2.5 text-xs text-muted-foreground">
              No agent handy?{' '}
              <button type="button" className="inline-flex items-center gap-1 text-key hover:underline" onClick={runYourself}>
                <Play className="h-3 w-3" /> Run the same change yourself
              </button>{' '}
              and see the same preview.
            </p>
          )}

          {finished && (
            <p className="text-xs text-muted-foreground leading-relaxed">
              The same works on your own SQLite, Postgres and MySQL databases. Tag one as production and agents can only
              read it.
            </p>
          )}

          <div className="flex justify-end">
            <Button variant="ghost" size="sm" className="h-7 text-xs" disabled={resetting} onClick={() => void startOver()}>
              <RotateCcw className="mr-1 h-3.5 w-3.5" /> Start over with fresh data
            </Button>
          </div>
        </div>
      )}
    </aside>
  );
}
