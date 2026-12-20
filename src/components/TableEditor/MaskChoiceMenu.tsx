import { EyeOff } from 'lucide-react';
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { describeMasked } from '@/lib/privacy';
import { setColumnChoice, useColumnChoice } from '@/lib/privacy/choices';
import { COLUMN_CHOICES, columnKind, type ColumnChoice } from '@/lib/privacy/columns';

const CHOSEN: Record<ColumnChoice, string> = { mask: 'Always', hide: 'Hidden', show: 'Never' };

const CHOICE_NOTE: Record<ColumnChoice, string> = {
  mask: 'Star and agents get a stand-in for every value here.',
  hide: 'Star and agents see that the column exists, never its values.',
  show: 'Star and agents get the values as they are.',
};

/** What Automatic does with a column, from its name. */
function automatic(kind: ReturnType<typeof columnKind>): string {
  if (kind === 'password') return 'Automatic hides every value here: the name says it holds secrets. Star never sees them, not even as stand-ins.';
  if (kind) return `Automatic masks every value here: the name says it holds ${describeMasked({ [kind]: 1 })}.`;
  return 'Automatic masks a value from here only when it looks personal.';
}

/**
 * Whether a column's values are masked before Star or an agent gets them: by
 * what the column is called and what a value looks like (the default), always,
 * hidden altogether, or never. Saved per connection.
 */
export function MaskChoiceMenu({ connectionId, table, column }: { connectionId: string; table: string; column: string }) {
  const choice = useColumnChoice(connectionId, table, column);
  const kind = columnKind(column, table);
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <EyeOff className="mr-2 h-3.5 w-3.5" /> Mask from AI
        {choice && <span className="ml-auto pl-3 text-xs text-muted-foreground">{CHOSEN[choice]}</span>}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-64">
        <DropdownMenuRadioGroup
          value={choice ?? 'auto'}
          onValueChange={(value) => setColumnChoice(connectionId, table, column, COLUMN_CHOICES.find((c) => c === value) ?? null)}
        >
          <DropdownMenuRadioItem value="auto">Automatic</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="mask">Always mask</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="hide">Hide</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="show">Never mask</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <p className="px-2 py-1.5 text-[11px] leading-snug text-muted-foreground">
          {choice ? CHOICE_NOTE[choice] : `${automatic(kind)} Agents get the same where Settings → Agents masks for them.`}
        </p>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
