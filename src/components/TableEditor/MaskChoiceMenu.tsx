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
import { columnKind } from '@/lib/privacy/columns';

/**
 * Whether a column's values are masked before an AI request: by what the
 * column is called and what a value looks like (the default), always, or
 * never. Saved per connection.
 */
export function MaskChoiceMenu({ connectionId, table, column }: { connectionId: string; table: string; column: string }) {
  const choice = useColumnChoice(connectionId, table, column);
  const kind = columnKind(column, table);
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <EyeOff className="mr-2 h-3.5 w-3.5" /> Mask from AI
        {choice && <span className="ml-auto pl-3 text-xs text-muted-foreground">{choice === 'mask' ? 'Always' : 'Never'}</span>}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-64">
        <DropdownMenuRadioGroup
          value={choice ?? 'auto'}
          onValueChange={(value) => setColumnChoice(connectionId, table, column, value === 'mask' || value === 'show' ? value : null)}
        >
          <DropdownMenuRadioItem value="auto">Automatic</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="mask">Always mask</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="show">Never mask</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <p className="px-2 py-1.5 text-[11px] leading-snug text-muted-foreground">
          {kind
            ? `Automatic masks every value here: the name says it holds ${describeMasked({ [kind]: 1 })}.`
            : 'Automatic masks a value from here only when it looks personal.'}
        </p>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
