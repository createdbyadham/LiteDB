import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Search, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useFading } from '@/hooks/useFading';
import { pressTable } from '@/lib/tableDrag';
import { useState, useMemo } from 'react';

export interface SidebarItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  extra?: React.ReactNode; // Extra info on the right (e.g. column count)
  onClick: () => void;
  tooltip?: string;
  /** A table name: the item can be dragged onto Star to ask about that table. */
  dragTable?: string;
}

interface SidebarProps {
  title: string;
  collapsed: boolean;
  onToggleCollapse: () => void;
  items: SidebarItem[];
  selectedId: string | null;
  stats?: React.ReactNode;
  /** Controls above the search box, such as a schema picker. */
  toolbar?: React.ReactNode;
  searchPlaceholder?: string;
  className?: string;
}

export function Sidebar({
  title,
  collapsed,
  onToggleCollapse,
  items,
  selectedId,
  stats,
  toolbar,
  searchPlaceholder = "Search",
  className
}: SidebarProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const fading = useFading(collapsed);

  const filteredItems = useMemo(() => {
    return items.filter(item =>
      item.label.toLowerCase().includes(searchQuery.toLowerCase())
    );
  }, [items, searchQuery]);

  return (
    <aside
      className={cn(
        "h-full bg-background border-r flex flex-col shrink-0 overflow-hidden",
        "transition-[width] duration-300 ease-in-out motion-reduce:transition-none",
        collapsed ? "w-12" : "w-60",
        className
      )}
    >
      {/* Sidebar Header */}
      <div className="relative flex shrink-0 items-center py-3 pr-2.5 border-b">
        <span
          aria-hidden={collapsed}
          className={cn(
            "absolute left-3 whitespace-nowrap text-xs font-medium text-muted-foreground transition-opacity motion-reduce:transition-none",
            collapsed ? "opacity-0 duration-100" : "opacity-100 duration-150 delay-75"
          )}
        >
          {title}
        </span>
        <Tooltip delayDuration={0}>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="relative ml-auto h-7 w-7 shrink-0 text-muted-foreground"
              onClick={onToggleCollapse}
              aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            >
              <ChevronRight className={cn(
                "h-4 w-4 transition-transform duration-200",
                !collapsed && "rotate-180"
              )} />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">
            {collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          </TooltipContent>
        </Tooltip>
      </div>

      {/* At its open width throughout, so nothing in it wraps or is cut again while the bar slides. */}
      {(!collapsed || fading) && (
        <div
          className={cn(
            "flex min-h-0 w-[239px] flex-1 flex-col",
            collapsed ? "pointer-events-none opacity-0 transition-opacity duration-100 motion-reduce:transition-none" : "animate-fade-in"
          )}
        >
          {/* Stats */}
          {stats && (
            <div className="p-3 border-b">
               {stats}
            </div>
          )}

          {toolbar && <div className="px-3 pt-3">{toolbar}</div>}

          {/* Search */}
          <div className="p-3 border-b">
            <div className="relative">
              <Search strokeWidth={1.5} className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder={searchPlaceholder}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-8 h-9"
              />
            </div>
          </div>

          {/* Items List */}
          <ScrollArea className="flex-1 [&_[data-radix-scroll-area-viewport]>div]:!block">
            <div className="p-2">
              {filteredItems.length > 0 ? (
                filteredItems.map((item) => (
                  <button
                    key={item.id}
                    onClick={item.onClick}
                    onPointerDown={item.dragTable ? (e) => pressTable(e, item.dragTable!) : undefined}
                    title={item.dragTable ? 'Drag onto Star to ask about this table' : undefined}
                    className={cn(
                      "w-full text-left h-9 px-3 rounded-md text-sm transition-colors",
                      "hover:bg-muted/50 flex items-center justify-between gap-3 group",
                      selectedId === item.id && "bg-muted"
                    )}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      {item.icon && <span className="text-muted-foreground shrink-0 [&>svg]:w-4 [&>svg]:h-4">{item.icon}</span>}
                      <span className="truncate">{item.label}</span>
                    </div>
                    {item.extra ? (
                       item.extra
                    ) : (
                      <ChevronRight className={cn(
                        "w-4 h-4 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity shrink-0",
                        selectedId === item.id && "opacity-100"
                      )} />
                    )}
                  </button>
                ))
              ) : (
                <div className="text-center text-muted-foreground text-sm py-8">
                  {searchQuery ? 'No items found' : 'No items'}
                </div>
              )}
            </div>
          </ScrollArea>
        </div>
      )}

      {/* Collapsed state - show icons */}
      {collapsed && !fading && (
        <ScrollArea className="w-[47px] flex-1 animate-fade-in">
          <div className="p-1.5 space-y-1">
            {filteredItems.map((item) => (
              <Tooltip key={item.id} delayDuration={0}>
                <TooltipTrigger asChild>
                  <button
                    onClick={item.onClick}
                    aria-label={item.label}
                    className={cn(
                      "w-full flex items-center justify-center p-2 rounded-md transition-colors",
                      "hover:bg-muted/50",
                      selectedId === item.id && "bg-muted"
                    )}
                  >
                    <span className={cn(
                      "flex items-center justify-center [&>svg]:w-4 [&>svg]:h-4",
                      selectedId === item.id ? "text-foreground" : "text-muted-foreground"
                    )}>
                      {item.icon}
                    </span>
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right">
                  {item.tooltip || item.label}
                </TooltipContent>
              </Tooltip>
            ))}
          </div>
        </ScrollArea>
      )}
    </aside>
  );
}
