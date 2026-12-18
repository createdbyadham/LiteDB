import { useSyncExternalStore } from 'react';
import { EyeOff, Loader2 } from 'lucide-react';
import { maskedLine, nameFinder, NAME_MODEL, type MaskReport } from '@/lib/privacy';
import { cn } from '@/lib/utils';

/** The line under an answer saying what went to the model as stand-ins. */
export function MaskedNote({ report, className }: { report: MaskReport | null | undefined; className?: string }) {
  const line = maskedLine(report);
  if (!line) return null;
  return (
    <p className={cn('flex items-start gap-1.5 text-[11px] leading-snug text-muted-foreground', className)} title={report?.nameError}>
      <EyeOff className="mt-px h-3 w-3 shrink-0" />
      {line}
    </p>
  );
}

/** Shown while the name model downloads for the first time, so a slow first answer has a reason. */
export function NameFinderProgress({ className }: { className?: string }) {
  const status = useSyncExternalStore(nameFinder.subscribe, nameFinder.status);
  if (status.state !== 'loading') return null;
  const progress = typeof status.progress === 'number' ? ` ${Math.round(status.progress)}%` : '';
  return (
    <p className={cn('flex items-center gap-1.5 text-[11px] text-muted-foreground', className)} aria-live="polite">
      <Loader2 className="h-3 w-3 animate-spin" />
      Getting the name finder ready{progress} ({NAME_MODEL.megabytes} MB, once)
    </p>
  );
}
