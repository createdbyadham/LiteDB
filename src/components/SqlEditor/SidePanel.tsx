// The SQL editor's right panel: History, Saved and the audit log. All three
// share one row style, the SQL first and its details quietly under it, so the
// tabs read as one panel.

import { useEffect, useMemo, useState } from 'react';
import { Search, Trash2, X } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { clearHistory, listHistory, onHistoryChanged, type HistoryEntry } from '@/lib/queryHistory';
import { AuditLogView } from './AuditLogView';
import { DayHeading, MetaLine, SqlPreview } from './panelParts';
import { fullTimestamp, groupByDay, relativeTime } from './panelDays';

export interface SavedScript {
  name: string;
  sql: string;
}

type PanelTab = 'history' | 'saved' | 'audit';

interface SidePanelProps {
  tab: PanelTab;
  onTabChange: (tab: PanelTab) => void;
  onClose: () => void;
  connectionId: string;
  onOpen: (sql: string) => void;
  savedScripts: SavedScript[];
  onDeleteScript: (name: string) => void;
}

const queries = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'query' : 'queries'}`;

function SearchField({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder: string }) {
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={placeholder} className="h-8 pl-8 text-xs" />
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="px-6 py-10 text-center text-xs leading-5 text-muted-foreground">{children}</p>;
}

export function SidePanel({ tab, onTabChange, onClose, connectionId, onOpen, savedScripts, onDeleteScript }: SidePanelProps) {
  const [history, setHistory] = useState<HistoryEntry[]>(() => listHistory());
  const [query, setQuery] = useState('');
  const [allConnections, setAllConnections] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => onHistoryChanged(() => setHistory(listHistory())), []);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return history.filter((h) => (allConnections || h.connectionId === connectionId) && (!q || h.sql.toLowerCase().includes(q)));
  }, [history, query, allConnections, connectionId]);

  // Clear takes what the scope shows, whatever the search narrows it to.
  const clearable = useMemo(
    () => history.filter((h) => allConnections || h.connectionId === connectionId).length,
    [history, allConnections, connectionId],
  );

  const scripts = useMemo(() => {
    const q = query.trim().toLowerCase();
    return savedScripts.filter((s) => !q || s.name.toLowerCase().includes(q) || s.sql.toLowerCase().includes(q));
  }, [savedScripts, query]);

  return (
    <aside className="flex h-full w-[340px] shrink-0 flex-col border-l bg-background">
      <Tabs value={tab} onValueChange={(v) => onTabChange(v as PanelTab)} className="flex h-full min-h-0 flex-col">
        <div className="flex h-10 shrink-0 items-center gap-2 border-b px-2">
          <TabsList className="h-7">
            <TabsTrigger value="history" className="h-6 text-xs">History</TabsTrigger>
            <TabsTrigger value="saved" className="h-6 text-xs">Saved</TabsTrigger>
            <TabsTrigger value="audit" className="h-6 text-xs">Audit</TabsTrigger>
          </TabsList>
          <Button variant="ghost" size="icon" className="ml-auto h-7 w-7 text-muted-foreground hover:text-foreground" onClick={onClose} aria-label="Close panel">
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>

        <TabsContent value="history" className="m-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden">
          <div className="shrink-0 space-y-2 border-b p-3">
            <SearchField value={query} onChange={setQuery} placeholder="Search history" />
            <div className="flex items-center justify-between gap-2">
              <div role="radiogroup" aria-label="Whose history" className="flex rounded-md bg-muted p-0.5 text-xs">
                {[
                  { all: false, label: 'This connection' },
                  { all: true, label: 'All connections' },
                ].map((option) => (
                  <button
                    key={option.label}
                    type="button"
                    role="radio"
                    aria-checked={allConnections === option.all}
                    onClick={() => setAllConnections(option.all)}
                    className={cn(
                      'h-6 rounded px-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      allConnections === option.all ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              {clearable > 0 && (
                <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground" onClick={() => setConfirmClear(true)}>
                  Clear
                </Button>
              )}
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto pb-2">
            {visible.length === 0 ? (
              <Empty>{query.trim() ? `Nothing in history matches “${query.trim()}”.` : 'Queries you run appear here.'}</Empty>
            ) : (
              groupByDay(visible).map((day) => (
                <section key={day.label}>
                  <DayHeading>{day.label}</DayHeading>
                  <ul>
                    {day.entries.map((entry) => (
                      <li key={entry.id}>
                        <button
                          type="button"
                          onClick={() => onOpen(entry.sql)}
                          title="Open in the editor"
                          className="block w-full px-3 py-2 text-left transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none"
                        >
                          <SqlPreview sql={entry.sql} lines={3} />
                          <MetaLine className="mt-1">
                            {!entry.ok && (
                              <span className="text-destructive" title={entry.error}>
                                Failed
                              </span>
                            )}
                            <span title={fullTimestamp(entry.at)}>{relativeTime(entry.at)}</span>
                            {entry.rows !== null && <span>{entry.rows.toLocaleString()} {entry.rows === 1 ? 'row' : 'rows'}</span>}
                            <span>{entry.durationMs} ms</span>
                            {allConnections && <span>{entry.connectionName}</span>}
                          </MetaLine>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              ))
            )}
          </div>
        </TabsContent>

        <TabsContent value="saved" className="m-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden">
          <div className="shrink-0 border-b p-3">
            <SearchField value={query} onChange={setQuery} placeholder="Search saved scripts" />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto py-1">
            {scripts.length === 0 ? (
              <Empty>{query.trim() ? `No saved script matches “${query.trim()}”.` : 'Save a script from the toolbar to keep it here.'}</Empty>
            ) : (
              <ul>
                {scripts.map((script) => (
                  <li key={script.name} className="group relative">
                    <button
                      type="button"
                      onClick={() => onOpen(script.sql)}
                      title="Open in the editor"
                      className="block w-full py-2 pl-3 pr-11 text-left transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none"
                    >
                      <p className="truncate text-[13px] font-medium leading-5">{script.name}</p>
                      <SqlPreview sql={script.sql} lines={2} muted />
                    </button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="absolute right-2 top-2 h-7 w-7 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
                      onClick={() => onDeleteScript(script.name)}
                      aria-label={`Delete ${script.name}`}
                      title="Delete"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </TabsContent>

        <TabsContent value="audit" className="m-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden">
          <AuditLogView />
        </TabsContent>
      </Tabs>

      <AlertDialog open={confirmClear} onOpenChange={setConfirmClear}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{allConnections ? 'Clear all query history?' : 'Clear the history of this connection?'}</AlertDialogTitle>
            <AlertDialogDescription>
              Takes {queries(clearable)} off this list. The audit log keeps its own record of every change.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => clearHistory(allConnections ? undefined : connectionId)}>Clear</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  );
}
