// The way into the sample shop, on the first screen. Beside the words it shows
// the top of the approval the sample leads to: the rows the guide asks an agent
// to change, drawn as AgentApprovalDialog draws them.

import { ArrowRight, Loader2 } from 'lucide-react';
import { AgentIcon } from '@/components/AgentIcon';
import { affectedLine } from '@/lib/impactPreview';
import { SAMPLE_CHANGE, SAMPLE_NAME, SAMPLE_TABLE } from '@/lib/sampleData';

const impact = affectedLine({
  rows: SAMPLE_CHANGE.ids.length,
  tableRows: SAMPLE_CHANGE.tableRows,
  tableRowsCapped: false,
  unbounded: false,
  table: SAMPLE_TABLE,
});

/** Cropped by the card's bottom edge, so it reads as a picture and not a request. */
function ApprovalPreview() {
  return (
    <span aria-hidden className="relative w-[296px] shrink-0">
      <span className="absolute inset-x-0 top-4 block rounded-tl-lg border-l border-t bg-background pl-3 pt-3">
        <span className="flex items-center gap-1.5 whitespace-nowrap text-xs font-medium">
          <AgentIcon client="claude-code" className="h-3.5 w-3.5" />
          Claude Code wants to change {SAMPLE_NAME}
        </span>
        <span className="mt-1 block text-xs text-muted-foreground">{impact?.text}</span>
        <span className="mt-2 block overflow-hidden rounded-tl-md border-l border-t font-mono text-[11px] leading-4">
          <span className="flex bg-muted py-1 font-medium text-muted-foreground">
            <span className="w-16 px-2">id</span>
            <span className="px-2">{SAMPLE_CHANGE.column}</span>
          </span>
          {SAMPLE_CHANGE.ids.slice(0, 6).map((id) => (
            <span key={id} className="flex border-t py-1">
              <span className="w-16 px-2">{id}</span>
              <span className="px-2">
                <span className="text-muted-foreground line-through">{SAMPLE_CHANGE.from}</span>
                <span className="px-1 text-muted-foreground">→</span>
                <span className="font-medium">{SAMPLE_CHANGE.to}</span>
              </span>
            </span>
          ))}
        </span>
      </span>
    </span>
  );
}

export function SampleCard({ opening, onOpen }: { opening: boolean; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      disabled={opening}
      className="group mb-3 flex w-full overflow-hidden rounded-xl border bg-card text-left transition-colors hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="min-w-0 flex-1 p-6">
        <span className="block text-base font-medium">Try it on a sample shop database</span>
        <span className="mt-1 block text-xs text-muted-foreground">
          Point Claude Code, Cursor or any MCP agent at it, approve the exact rows it changes, then undo them.
        </span>
        <span className="mt-5 flex items-center gap-3">
          <span className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-[background-color,transform] duration-150 group-hover:bg-primary/90 group-active:scale-[0.97]">
            Open the sample
            {opening ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowRight className="h-3.5 w-3.5" />}
          </span>
          <span className="whitespace-nowrap text-xs text-muted-foreground">About a minute</span>
        </span>
      </span>
      <ApprovalPreview />
    </button>
  );
}
