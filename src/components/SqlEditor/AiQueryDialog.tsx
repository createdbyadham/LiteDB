import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import type { TextToSqlReadiness } from '@/lib/aiReadiness';
import { aiService, describeAIError } from '@/lib/aiService';
import { ToastAction } from '@/components/ui/toast';
import { mascot } from '@/lib/mascot';
import { Loader2, Zap } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { useSafetyPolicy } from '@/hooks/useSafetyPolicy';
import { ContextMeter } from './ContextMeter';
import { NameFinderProgress } from './MaskedNote';
import { maskedLine } from '@/lib/privacy';

interface AiQueryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Receives the generated SQL and the request it came from. The prompt is
   * passed through so the audit log can record what was asked for, not just
   * what was produced, an entry saying the model removed rows from `orders`
   * is far less useful than one that also says the user asked to "clear out
   * the old orders".
   */
  onQueryGenerated: (query: string, prompt: string) => void;
  /**
   * Compiles a generated statement and returns the engine's error, or null if
   * it is valid. Supplying this enables self-correction: SQL that does not
   * compile is sent back to the model once with the real error, before it
   * reaches the editor.
   *
   * It compiles rather than executes, so it checks writes as well as reads,
   * catching an unknown column in an UPDATE is the whole point, and that is
   * exactly what a read-only dry run could never do.
   */
  validate?: (sql: string) => Promise<string | null>;
  /** Text the prompt starts with when the dialog opens: a table dropped on Star. */
  seed?: string;
  /**
   * Where focus goes when the dialog closes. Without it focus falls to the
   * page, and Ctrl+Enter on the SQL just placed in the editor does nothing.
   */
  onClosed?: () => void;
}

/** Roughly where the caret is, so Star can watch the words being typed. */
function caretPoint(textarea: HTMLTextAreaElement): { x: number; y: number } {
  const r = textarea.getBoundingClientRect();
  const before = textarea.value.slice(0, textarea.selectionEnd ?? textarea.value.length);
  const lines = before.split('\n');
  const charWidth = 7; // text-sm Inter, close enough for a glance
  const perLine = Math.max(1, Math.floor((r.width - 24) / charWidth));
  const wrapped = lines.reduce((n, l) => n + Math.max(1, Math.ceil(l.length / perLine)), 0);
  const last = lines[lines.length - 1].length % perLine;
  return {
    x: r.left + 12 + Math.min(r.width - 24, last * charWidth),
    y: Math.min(r.bottom - 10, r.top + 10 + (wrapped - 1) * 20),
  };
}

/** What to do about a missing model, with a command to run, if any, set as code. */
function MissingDetail({ detail, command }: { detail: string; command?: string }) {
  const at = command ? detail.indexOf(command) : -1;
  if (!command || at < 0) return <>{detail}</>;
  return (
    <>
      {detail.slice(0, at)}
      <code className="font-mono text-foreground">{command}</code>
      {detail.slice(at + command.length)}
    </>
  );
}

/**
 * Is there a model to ask? Said above the question as the dialog opens, so a
 * fresh install without Ollama hears what to set up before typing a question,
 * not after. Asked again when the window gets focus back, in case Ollama was
 * just started. Mounted with the dialog's content, so every opening asks
 * afresh and never shows the last one's answer.
 */
function ModelCheck({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [readiness, setReadiness] = useState<TextToSqlReadiness | null>(null);
  useEffect(() => {
    let latest = 0;
    let lacking = false;
    const check = () => {
      const mine = ++latest;
      void aiService.readiness().then(
        (answer) => {
          if (mine !== latest) return;
          lacking = answer.status === 'missing';
          setReadiness(answer);
        },
        () => undefined,
      );
    };
    // Once it is ready, there is nothing more to say.
    const recheck = () => {
      if (lacking) check();
    };
    check();
    window.addEventListener('focus', recheck);
    return () => {
      latest = -1;
      window.removeEventListener('focus', recheck);
    };
  }, []);
  const missing = readiness?.status === 'missing' ? readiness : null;

  // A live region has to be in the page before its text, or the text is not
  // read out. The region mounts with the dialog, and a hosted provider's
  // answer (no key saved) can come within the same frame, so the text is put
  // in a moment later rather than as soon as it is known.
  const spoken = missing ? `${missing.title}. ${missing.detail}` : '';
  const [announced, setAnnounced] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setAnnounced(spoken), 250);
    return () => window.clearTimeout(timer);
  }, [spoken]);

  return (
    <>
      <p role="status" aria-live="polite" className="sr-only">
        {announced}
      </p>
      {missing && (
        <div className="flex items-start justify-between gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
          <div className="space-y-0.5" aria-hidden>
            <p className="font-medium">{missing.title}</p>
            <p className="text-muted-foreground">
              <MissingDetail detail={missing.detail} command={missing.command} />
            </p>
          </div>
          <Button size="sm" variant="outline" className="h-7 shrink-0 text-xs" onClick={onOpenSettings}>
            Open Settings
          </Button>
        </div>
      )}
    </>
  );
}

export function AiQueryDialog({
  open,
  onOpenChange,
  onQueryGenerated,
  validate,
  seed = '',
  onClosed,
}: AiQueryDialogProps) {
  const [prompt, setPrompt] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [compact, setCompact] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const generateRef = useRef<HTMLButtonElement>(null);
  const { toast } = useToast();
  // In YOLO the generated SQL runs the moment it arrives, so the button has to
  // say so. "Generate SQL" on a control that also executes it is the kind of
  // small lie that makes the rest of the safety layer harder to believe.
  const { policy } = useSafetyPolicy();
  const runsImmediately = policy === 'yolo';

  // Star hops onto the dialog while it is open.
  useEffect(() => (open ? mascot.perchOn('dialog') : undefined), [open]);

  // A table dropped on Star: start the prompt with it, caret at the end, ready to type the question.
  useEffect(() => {
    if (!open || !seed) return;
    setPrompt(seed);
    const raf = requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(seed.length, seed.length);
    });
    return () => cancelAnimationFrame(raf);
  }, [open, seed]);

  // The Generate button coming alive is something that changed: Star glances at it.
  const canGenerate = open && !isLoading && prompt.trim().length > 0;
  const couldGenerate = useRef(false);
  useEffect(() => {
    if (canGenerate && !couldGenerate.current) mascot.glance(generateRef.current, 650);
    couldGenerate.current = canGenerate;
  }, [canGenerate]);

  // Closing the dialog while a request is out abandons it: its SQL must not
  // land in the editor seconds later, and in YOLO run, after the user walked
  // away from it. Each request remembers which opening of the dialog it
  // belongs to, and closing starts a new one.
  const session = useRef(0);
  const handleOpenChange = (next: boolean) => {
    if (!next) {
      session.current += 1;
      if (isLoading) {
        setIsLoading(false);
        mascot.setMood('idle');
        mascot.say(null);
      }
    }
    onOpenChange(next);
  };

  // This dialog sits above Settings (z-61), so it has to close first or it
  // covers it. The question stays for when it reopens.
  const openAiSettings = () => {
    handleOpenChange(false);
    window.dispatchEvent(new CustomEvent('openSettings', { detail: { tab: 'ai' } }));
  };

  const handleGenerate = async () => {
    if (!prompt.trim() || isLoading) return;

    const mine = session.current;
    const abandoned = () => session.current !== mine;
    setIsLoading(true);
    const tables = aiService.getSchema()?.tables.length ?? 0;
    mascot.setMood('thinking');
    mascot.say(tables ? `Reading ${tables} ${tables === 1 ? 'table' : 'tables'}` : 'Thinking', 60_000);
    try {
      const query = await aiService.generateSqlQuery(prompt, validate, { compact });
      if (abandoned()) return;
      mascot.setMood('happy', 1600);
      mascot.say('Here is your SQL', 1800);
      onQueryGenerated(query, prompt);
      onOpenChange(false);
      setPrompt('');
      // The dialog has closed, so what went as stand-ins is said here.
      const report = aiService.lastMasking();
      const masked = maskedLine(report);
      if (report && masked) {
        toast(
          report.masked > 0
            ? { title: 'Personal data stayed on this computer', description: `${masked} The SQL has the real values.` }
            : { title: 'Sent without every name check', description: masked },
        );
      }
    } catch (error) {
      if (abandoned()) return;
      console.error('Failed to generate query:', error);
      mascot.setMood('error', 1800);
      mascot.say('That did not work', 2200);
      toast({
        variant: "destructive",
        title: "SQL not generated",
        description: describeAIError(error),
        action: (
          <ToastAction altText="Open AI settings" onClick={openAiSettings}>
            AI settings
          </ToastAction>
        ),
      });
    } finally {
      if (!abandoned()) setIsLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {/* Above Star's body (z-60), below its fingertips (z-62): it peeks over this edge. */}
      <DialogContent
        data-mascot-perch="ai"
        className="z-[61] sm:max-w-[480px]"
        onCloseAutoFocus={(event) => {
          // Not when Settings opened from here or from the error toast: focus belongs there.
          if (!onClosed || document.querySelector('[role="dialog"]')) return;
          event.preventDefault();
          onClosed();
        }}
      >
        <DialogHeader>
          <DialogTitle>Text to SQL</DialogTitle>
          <DialogDescription>
            {runsImmediately
              ? "Describe what you want. In YOLO mode the generated SQL runs straight away, you won't see it first."
              : "Describe what you want in plain words, and I'll write the SQL."}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 pt-2">
          <ModelCheck onOpenSettings={openAiSettings} />
          <Textarea
            ref={textareaRef}
            placeholder="e.g. customers who signed up in the last month"
            value={prompt}
            onChange={(e) => {
              setPrompt(e.target.value);
              mascot.lookAt(caretPoint(e.target), 1500);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void handleGenerate();
              }
            }}
            className="min-h-[100px] text-sm resize-none"
          />
          <ContextMeter prompt={prompt} compact={compact} onCompactChange={setCompact} />
          <Button
            ref={generateRef}
            onClick={handleGenerate}
            disabled={isLoading || !prompt.trim()}
            className="w-full"
            variant={runsImmediately ? 'destructive' : 'default'}
          >
            {isLoading ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : runsImmediately ? (
              <Zap className="mr-2 h-4 w-4" />
            ) : null}
            {runsImmediately ? 'Generate and run' : 'Generate SQL'}
          </Button>
          {isLoading && <NameFinderProgress className="-mt-2 justify-center" />}
        </div>
      </DialogContent>
    </Dialog>
  );
}
