import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SQLNamespace } from '@codemirror/lang-sql';
import {
  Lightbulb,
  ListChecks,
  PanelRight,
  Play,
  Plus,
  Save,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { toast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';
import { mascot } from '@/lib/mascot';
import { aiService, describeAIError } from '@/lib/aiService';
import type { MaskReport } from '@/lib/privacy';
import { tauriService } from '@/lib/tauri';
import { csvRow, rowsToJson } from '@/lib/exportFormat';
import { buildXlsx } from '@/lib/xlsx';
import { evaluateScript, type GateDecision } from '@/lib/sqlPolicy';
import { previewImpact, readMsSqlPlan, type ImpactEstimate, type PreviewRunner } from '@/lib/impactPreview';
import { activePolicy, auditableStatements, isYolo, recordDecision, ReadOnlyConnectionError } from '@/lib/queryGate';
import { canValidate, validateScript } from '@/lib/sqlValidator';
import { classifyStatement, losesData, type StatementClassification } from '@/lib/sqlClassifier';
import { UndoCollector, undoRefusal } from '@/lib/db/undoCapture';
import { runScriptWithUndo, UNDO_MAX_STATEMENTS, countsRows, statementOutcomes, type StatementOutcome } from '@/lib/db/runWithUndo';
import { countedRows } from '../../../mcp/src/directWrites';
import type { AuditDecision, AuditOutcome } from '@/lib/auditLog';
import { authorOf, followRange, runAuthor, writtenAt, writtenByAi, YOU, type Author, type TextChange } from '@/lib/authorship';
import { placeAfterStatement, statementAt, statementRanges, type StatementRange } from '@/lib/sqlCursor';
import { completionName } from '@/lib/types';
import type { ColumnCatalog } from '@/lib/sqlComplete';
import { loadTabs, newTab, saveTabs, titleFromSql, type EditorTab, type EditorTabsState } from '@/lib/editorTabs';
import { addHistory } from '@/lib/queryHistory';
import { shortcutLabel, useAppCommand } from '@/lib/commands';
import { dbCancel, newQueryId, type RunError, type StatementResult } from '@/lib/db/native';
import { setInTransaction, visibleTables, type OpenConnection } from '@/lib/db/connections';
import { PgClient } from '@/lib/db/pgClient';
import { SchemaClient } from '@/lib/db/schemaClient';
import { MySqlClient } from '@/lib/db/mysqlClient';
import { useSafetyPolicy } from '@/hooks/useSafetyPolicy';
import { useInlineSuggestionsSetting } from '@/hooks/useInlineSuggestionsSetting';
import { ApprovalDialog } from './ApprovalDialog';
import { SqlCodeEditor, type InlineSuggestionSource, type SqlCodeEditorHandle } from './SqlCodeEditor';
import { AiQueryDialog } from './AiQueryDialog';
import { ResultPanel, type RunOutcome } from './ResultPanel';
import { ExplainPanel, type ExplainState } from './ExplainPanel';
import { FixDialog, type FixState } from './FixDialog';
import { SidePanel, type SavedScript } from './SidePanel';
import { useNarrowerThan, useTabStrip } from './useTabStrip';

interface SqlEditorProps {
  conn: OpenConnection;
  refreshTables?: () => Promise<void> | void;
  /**
   * Text to SQL asked for from elsewhere (Star, the palette): opens the AI bar
   * once, starting the prompt with `seed` when a table was dropped on Star.
   */
  requestAiDialog?: { seed?: string } | null;
  onAiDialogRequested?: () => void;
  /** False while the editor is kept but hidden (another view of the database is showing). */
  active?: boolean;
}

/**
 * Who wrote each statement of the script being run, and the script. Read
 * from the editor when the run starts, not from the tab, because YOLO runs a
 * generated script in the same tick it arrives, before React has flushed it
 * into the tab.
 */
interface ScriptOrigin {
  /** One per statement the gate found, in order; see lib/authorship.ts. */
  authors: Author[];
  /** The script as written, so a failure can be explained or fixed. */
  script: string;
}

/** Inline suggestions through the app's AI settings, where they are off until turned on. */
const INLINE_SUGGESTIONS: InlineSuggestionSource = {
  enabled: () => aiService.inlineSuggestionsEnabled(),
  suggest: (prompt) => aiService.suggestInline(prompt),
};

/**
 * What each audit entry of a run shares: the statements worth an entry,
 * each judged by who wrote it (a model's read is logged, yours is not), and
 * that author with the model named.
 */
function auditBase(decision: GateDecision, origin: ScriptOrigin) {
  const authors = new Map(
    decision.statements.map((s, i) => {
      const author = origin.authors[i] ?? YOU;
      return [s, author.provenance === 'ai' ? { ...author, model: author.model ?? aiService.activeModelName() } : author] as const;
    }),
  );
  return {
    statements: decision.statements.filter((s) => auditableStatements([s], authors.get(s)?.provenance ?? 'ai', decision.appliedPolicy).length > 0),
    authors,
    provenance: runAuthor(origin.authors).provenance,
    policy: decision.appliedPolicy,
  };
}

/** The last run that failed: what ran, what the database said, and where it sits in the editor. */
interface Failure {
  sql: string;
  error: string;
  range: StatementRange | null;
  /** The tab it ran from. A fix goes into the editor, so help is offered only there. */
  tabId: string;
}

const ROW_LIMITS = [100, 500, 1000, 5000, 10000];
/** Rows that make Star say "whoa", when the result was not already cut off at the row limit. */
const HUGE_RESULT = 5000;
/**
 * Star says "whoa" at most this often; a big result in between gets the
 * usual cheer. With the default limit, any query matching more than 1,000
 * rows is cut off, so without this it would be a habit rather than a moment.
 * Shared by every editor tab.
 */
const WHOA_EVERY = 10 * 60_000;
let lastWhoa = -Infinity;
const LIMIT_KEY = 'editorRowLimit';
const SCRIPTS_KEY = 'savedScripts';
const EDITOR_FRACTION_KEY = 'editorSplitFraction';
const MIN_EDITOR_FRACTION = 0.15;
const MAX_EDITOR_FRACTION = 0.85;

function readEditorFraction(): number {
  try {
    const fraction = Number(localStorage.getItem(EDITOR_FRACTION_KEY));
    if (fraction >= MIN_EDITOR_FRACTION && fraction <= MAX_EDITOR_FRACTION) return fraction;
  } catch {
    // The editor still works when storage is unavailable.
  }
  return 0.5;
}

function readLimit(): number | null {
  try {
    const raw = localStorage.getItem(LIMIT_KEY);
    if (raw === 'none') return null;
    const n = Number(raw);
    return ROW_LIMITS.includes(n) ? n : 1000;
  } catch {
    return 1000;
  }
}

function readScripts(): SavedScript[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SCRIPTS_KEY) || '[]');
    return Array.isArray(parsed) ? (parsed as SavedScript[]) : [];
  } catch {
    return [];
  }
}

/** BEGIN, COMMIT and friends in the script: the user is managing the transaction. */
function managesTransaction(statements: string[]): boolean {
  return statements.some((s) => /^\s*(BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|END|SAVEPOINT|RELEASE)\b/i.test(s));
}

/** Rows as objects keyed by column, with repeated names kept apart. */
function resultObjects(result: StatementResult): { columns: string[]; rows: Record<string, unknown>[] } {
  const seen = new Map<string, number>();
  const columns = result.columns.map((c) => {
    const n = seen.get(c) ?? 0;
    seen.set(c, n + 1);
    return n === 0 ? c : `${c}_${n + 1}`;
  });
  return {
    columns,
    rows: result.rows.map((row) => Object.fromEntries(columns.map((c, i) => [c, row[i]]))),
  };
}

function ToolbarButton({ label, shortcut, onClick, disabled, children, variant = 'ghost', iconOnly = false }: {
  label: string;
  shortcut?: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
  variant?: 'ghost' | 'default' | 'outline' | 'destructive';
  /** No visible text, so the tooltip's label is its name for screen readers. */
  iconOnly?: boolean;
}) {
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <Button variant={variant} size="sm" className="h-7 gap-1.5 px-2 text-xs" onClick={onClick} disabled={disabled} aria-label={iconOnly ? label : undefined}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="text-xs">
        {label}
        {shortcut && <span className="ml-2 text-muted-foreground">{shortcutLabel(shortcut)}</span>}
      </TooltipContent>
    </Tooltip>
  );
}

const SqlEditor = ({ conn, refreshTables, requestAiDialog = null, onAiDialogRequested, active = true }: SqlEditorProps) => {
  const client = conn.client;
  const dialect = conn.dialect;
  const editorRef = useRef<SqlCodeEditorHandle>(null);
  const resultsRef = useRef<HTMLDivElement>(null);

  // --- tabs ---------------------------------------------------------------------
  const [tabsState, setTabsState] = useState<EditorTabsState>(() => loadTabs(conn.id));
  const activeTab = tabsState.tabs.find((t) => t.id === tabsState.activeId) ?? tabsState.tabs[0];
  const [renaming, setRenaming] = useState<string | null>(null);
  const tabStrip = useTabStrip(activeTab.id, active, tabsState.tabs.length);
  // Below this the toolbar keeps icons only (and their tooltips), so the tabs keep room.
  const toolbarRow = useNarrowerThan<HTMLDivElement>(960);
  const compact = toolbarRow.narrow;

  const updateTabs = useCallback(
    (update: (state: EditorTabsState) => EditorTabsState) => {
      setTabsState((current) => {
        const next = update(current);
        saveTabs(conn.id, next);
        return next;
      });
    },
    [conn.id],
  );

  const patchActiveTab = useCallback(
    (changes: Partial<EditorTab>) =>
      updateTabs((s) => ({ ...s, tabs: s.tabs.map((t) => (t.id === s.activeId ? { ...t, ...changes } : t)) })),
    [updateTabs],
  );

  const addTab = useCallback(
    (sql = '') =>
      updateTabs((s) => {
        const tab = newTab(s.tabs.length + 1, sql);
        return { tabs: [...s.tabs, tab], activeId: tab.id };
      }),
    [updateTabs],
  );

  const closeTab = (id: string) => {
    if (errorAt.current?.tabId === id) dropStaleError();
    updateTabs((s) => {
      if (s.tabs.length === 1) {
        const fresh = newTab(1);
        return { tabs: [fresh], activeId: fresh.id };
      }
      const index = s.tabs.findIndex((t) => t.id === id);
      const tabs = s.tabs.filter((t) => t.id !== id);
      const activeId = s.activeId === id ? tabs[Math.max(0, index - 1)].id : s.activeId;
      return { tabs, activeId };
    });
  };

  // --- run state ----------------------------------------------------------------
  const [running, setRunning] = useState<{ queryId: string; startedAt: number } | null>(null);
  const [outcome, setOutcome] = useState<RunOutcome | null>(null);
  const [useTransaction, setUseTransaction] = useState(true);
  const [rowLimit, setRowLimit] = useState<number | null>(readLimit);
  const [pendingDecision, setPendingDecision] = useState<GateDecision | null>(null);
  const [pendingOrigin, setPendingOrigin] = useState<ScriptOrigin | null>(null);
  const [pendingRanges, setPendingRanges] = useState<StatementRange[] | null>(null);
  const [previews, setPreviews] = useState<ImpactEstimate[]>([]);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [noUndo, setNoUndo] = useState<string | null>(null);
  const previewGen = useRef(0);
  const lastRanges = useRef<StatementRange[] | null>(null);

  // --- AI state -------------------------------------------------------------------
  const [aiOpen, setAiOpen] = useState(false);
  const [aiSeed, setAiSeed] = useState<string | undefined>(undefined);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [explanation, setExplanation] = useState<string | null>(null);
  const [explanationMasking, setExplanationMasking] = useState<MaskReport | null>(null);
  const [explaining, setExplaining] = useState(false);
  const [fixState, setFixState] = useState<FixState | null>(null);
  const [explainState, setExplainState] = useState<ExplainState | null>(null);
  const [panel, setPanel] = useState<'history' | 'saved' | 'audit' | null>(null);
  const [savedScripts, setSavedScripts] = useState<SavedScript[]>(readScripts);
  const [saveOpen, setSaveOpen] = useState(false);
  const [scriptName, setScriptName] = useState('');
  const { policy } = useSafetyPolicy();
  // Suggestions are always off on production; say so when the user expects them.
  const inlineSuggestionsOn = useInlineSuggestionsSetting();

  // The error on screen belongs to the last run, not to a tab: the results
  // show it whichever tab is in front (only the underline lives in a tab's
  // editor state), so it can outlive the SQL it is about. This is that SQL:
  // the statement that failed, or all of a run that was refused or never
  // started, in the tab it ran from, followed through edits. The error stays
  // while any character of it is left, and goes once every one has been
  // deleted or typed over, or its tab is closed. Fixing a typo in the failed
  // statement keeps the message beside it, while pasting a new script over
  // the old one or clearing the tab takes it away. Going at the first edit
  // would hide the message just as you act on it, and waiting for the next
  // run leaves it describing SQL you can no longer see.
  const errorAt = useRef<{ tabId: string; from: number; to: number } | null>(null);

  /** Note what an error on screen is about: statement `index` of the run at `ranges`, or with null, all of it. */
  const noteError = (ranges: StatementRange[] | null, index: number | null) => {
    const range = !ranges?.length ? null : index === null ? { from: ranges[0].from, to: ranges[ranges.length - 1].to } : ranges[index];
    errorAt.current = range ? { tabId: activeTab.id, from: range.from, to: range.to } : null;
  };

  /**
   * The text an error was about is gone: so is the run's outcome, which
   * would describe SQL no longer there, and what was offered for it.
   */
  const dropStaleError = () => {
    errorAt.current = null;
    setOutcome((o) => (o && o.errors.length > 0 ? null : o));
    setFailure(null);
    setExplanation(null);
  };

  /** An edit to the active tab: the error's text moves with it, or is gone. */
  const followError = (changes: TextChange[]) => {
    const at = errorAt.current;
    if (!at || at.tabId !== activeTab.id) return;
    const left = followRange(at, changes);
    if (left) errorAt.current = { ...at, ...left };
    else dropStaleError();
  };

  const [editorFraction, setEditorFraction] = useState(readEditorFraction);
  const splitRef = useRef<HTMLDivElement>(null);

  // The toolbar advertises Ctrl/Cmd+K for the whole page, so it has to work
  // with the focus on a toolbar button or the results too, not only in the
  // editor (which handles it itself and marks the event handled).
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (event.key !== 'k' && event.key !== 'K') return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      event.preventDefault();
      setAiOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);

  useEffect(() => {
    if (!requestAiDialog) return;
    setAiSeed(requestAiDialog.seed);
    setAiOpen(true);
    onAiDialogRequested?.();
  }, [requestAiDialog, onAiDialogRequested]);

  // --- schema for autocomplete ---------------------------------------------------
  const [columnsByTable, setColumnsByTable] = useState<Map<string, { name: string; type: string }[]>>(new Map());
  useEffect(() => {
    let cancelled = false;
    void client
      .getAllColumns()
      .then((columns) => {
        if (!cancelled) setColumnsByTable(columns);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, conn.tables]);

  // Servers with schemas, or MySQL's databases.
  const pg = client instanceof PgClient || client instanceof MySqlClient || client instanceof SchemaClient ? client : null;
  const defaultSchemaName = pg?.defaultSchema ?? '';
  const schema: SQLNamespace = useMemo(() => {
    // lang-sql inserts a completion object as its label, unquoted, so a column
    // that needs quotes (Postgres `createdAt`, SQLite `Unit Price`) says so.
    const completion = (c: { name: string; type: string }) => {
      const apply = completionName(c.name, dialect);
      return { label: written(c.name), type: 'property', detail: c.type, ...(apply !== written(c.name) ? { apply } : {}) };
    };
    // Found by what is typed before the dot, which in Oracle is small letters for a name kept in capitals.
    const written = (name: string) => {
      const plain = dialect === 'oracle' ? completionName(name, dialect) : name;
      return plain.startsWith('"') ? name : plain;
    };
    if (!pg) {
      const ns: Record<string, ReturnType<typeof completion>[]> = {};
      for (const table of conn.tables) ns[table.name] = (columnsByTable.get(table.name) ?? []).map(completion);
      return ns;
    }
    // Schema → table → columns, so `auth.` completes auth's tables.
    const ns: Record<string, Record<string, ReturnType<typeof completion>[]>> = {};
    for (const table of conn.tables) {
      const schemaName = written(table.schema ?? defaultSchemaName);
      ns[schemaName] ??= {};
      ns[schemaName][written(table.table ?? table.name)] = (columnsByTable.get(table.name) ?? []).map(completion);
    }
    return ns;
  }, [conn.tables, columnsByTable, pg, dialect, defaultSchemaName]);

  // The same tables and columns, for column names without `table.` first.
  const catalog: ColumnCatalog = useMemo(
    () => ({
      dialect,
      defaultSchema: pg ? pg.defaultSchema : null,
      tables: conn.tables.map((table) => ({
        schema: pg ? (table.schema ?? defaultSchemaName) : null,
        table: table.table ?? table.name,
        columns: columnsByTable.get(table.name) ?? [],
      })),
    }),
    [conn.tables, columnsByTable, pg, dialect, defaultSchemaName],
  );

  // --- helpers ----------------------------------------------------------------------

  /** Reads for the impact preview and the validator. Never raises a toast. */
  // Read-only whatever the text says: this runs before anyone has approved it.
  const previewRunner: PreviewRunner = useCallback(async (sql) => (await client.query(sql, { readOnly: true })).rows, [client]);

  /**
   * Compile generated SQL against the live database and report the first
   * error, so the model can fix it before it reaches the editor. Compiled
   * with EXPLAIN, never run.
   */
  const validateGeneratedSql = useCallback(
    async (sql: string): Promise<string | null> => {
      try {
        const failed = await validateScript(sql, dialect, async (q) => client.query(q, { readOnly: true }));
        return failed ? failed.error : null;
      } catch (error) {
        console.error('SQL validation failed:', error);
        return null;
      }
    },
    [client, dialect],
  );

  const markError = (error: RunError, ranges: StatementRange[] | null) => {
    const range = ranges?.[error.statement];
    if (!range) return;
    if (error.position) {
      const doc = editorRef.current?.getValue() ?? '';
      const from = range.from + error.position - 1;
      let to = from;
      while (to < doc.length && /[\w."]/.test(doc[to])) to++;
      editorRef.current?.markError(from, Math.max(to, from + 1), error.message);
    } else {
      editorRef.current?.markError(range.from, range.to, error.message);
    }
  };

  // --- running ---------------------------------------------------------------------

  const executeScript = async (
    classified: StatementClassification[],
    writes: boolean[],
    ranges: StatementRange[] | null,
    undo?: UndoCollector,
    maxChanges?: (number | null)[],
  ): Promise<{ success: boolean; errors: string[]; failedStatement: number | null; outcomes: StatementOutcome[] }> => {
    const statements = classified.map((s) => s.sql);
    // A CREATE or a BEGIN changes no rows, so a count of them would only say 0.
    const counted = classified.map(countsRows);
    const queryId = newQueryId();
    const startedAt = Date.now();
    setRunning({ queryId, startedAt });
    setOutcome(null);
    errorAt.current = null;
    setExplanation(null);
    editorRef.current?.clearErrors();
    const transaction = useTransaction && statements.length > 1 && !managesTransaction(statements);
    // Still running after two seconds: Star waits, tapping, watching for the results.
    const slow = setTimeout(() => mascot.setWaiting(true, resultsRef.current), 2000);
    try {
      // A script that writes runs a statement at a time, each saved for Undo
      // just before it runs. A very long one runs in one go, unsaved.
      const stepwise = undo !== undefined && writes.some(Boolean) && statements.length <= UNDO_MAX_STATEMENTS;
      if (undo && !stepwise && writes.some(Boolean)) {
        const reason = `A script of more than ${UNDO_MAX_STATEMENTS} statements runs in one go, without saving each step for Undo.`;
        classified.forEach((s, i) => writes[i] && undo.refuse(s.sql, reason));
      }
      const response = stepwise
        ? await runScriptWithUndo(
            client,
            classified,
            writes,
            {
              transaction,
              base: { session: true, queryId, maxRows: rowLimit ?? undefined },
              stopAtLimit: rowLimit !== null,
              inTransaction: conn.inTransaction,
              maxChanges,
            },
            undo,
          )
        : await client.execute(statements, {
            session: true,
            queryId,
            transaction,
            continueOnError: !transaction,
            maxRows: rowLimit ?? undefined,
            stopAtLimit: statements.length === 1 && rowLimit !== null,
          });
      // Star has held its breath since the transaction opened: COMMIT lets it
      // out, ROLLBACK is a relieved sag.
      if (conn.inTransaction && !response.inTransaction) {
        const rolledBack = response.rolledBack || statements.some((s) => /^\s*(rollback|abort)\b/i.test(s));
        mascot.gesture(rolledBack ? 'rollback' : 'commit');
      }
      setInTransaction(conn.id, response.inTransaction);
      const result: RunOutcome = {
        statements,
        results: response.results,
        errors: response.errors,
        elapsedMs: response.elapsedMs,
        rolledBack: response.rolledBack,
        limit: rowLimit,
        writes: counted,
      };
      setOutcome(result);
      const rowsAffected = response.results.reduce((n, r) => (counted[r.statement] ? n + r.rowsAffected : n), 0);
      const success = response.errors.length === 0;
      const lastSet = [...response.results].reverse().find((r) => r.returnsRows);
      addHistory({
        connectionId: conn.id,
        connectionName: conn.name,
        sql: statements.join(';\n'),
        durationMs: response.elapsedMs,
        ok: success,
        rows: lastSet ? lastSet.rows.length : counted.some(Boolean) ? rowsAffected : null,
        error: response.errors[0]?.message,
      });
      if (!success) {
        markError(response.errors[0], ranges);
        noteError(ranges, response.errors[0].statement);
      }
      // Star winces at a failed run. At a clean one it cheers, unless the
      // rows say otherwise: a shrug when a query found nothing, and now and
      // then a "whoa" when it found more than the editor will show.
      mascot.setWaiting(false);
      const huge = !!lastSet && (lastSet.truncated || lastSet.rows.length >= HUGE_RESULT);
      if (!success) mascot.setMood('error', 1600);
      else if (lastSet && lastSet.rows.length === 0) mascot.gesture('shrug');
      else if (huge && Date.now() - lastWhoa >= WHOA_EVERY) {
        lastWhoa = Date.now();
        mascot.gesture('whoa');
      } else mascot.setMood('happy', 1200);
      if (success && writes.some(Boolean)) {
        toast({
          title: counted.some(Boolean) && rowsAffected === 0 ? 'No rows changed' : 'Done',
          description: !counted.some(Boolean) ? (statements.length === 1 ? 'The statement ran.' : 'The script ran.') : rowsAffected === 0 ? 'The statement ran, but nothing matched.' : `${rowsAffected.toLocaleString()} ${rowsAffected === 1 ? 'row' : 'rows'} changed.`,
        });
      }
      return {
        success,
        errors: response.errors.map((e) => e.message),
        outcomes: statementOutcomes(classified, response),
        failedStatement: success ? null : response.errors[0].statement,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setOutcome({
        statements,
        results: [],
        errors: [{ statement: 0, message, code: null, cancelled: false, position: null }],
        elapsedMs: Date.now() - startedAt,
        rolledBack: false,
        limit: rowLimit,
        writes,
      });
      noteError(ranges, null);
      if (error instanceof ReadOnlyConnectionError) {
        // A refusal, not a failure: Star gives you a look rather than a wince.
        mascot.gesture('refuse');
        toast({ title: 'Read-only connection', description: message, variant: 'destructive' });
      } else {
        mascot.setMood('error', 1600);
      }
      return {
        success: false,
        errors: [message],
        failedStatement: 0,
        outcomes: classified.map(() => ({ outcome: 'error', error: message, rows: null })),
      };
    } finally {
      clearTimeout(slow);
      mascot.setWaiting(false);
      setRunning(null);
    }
  };

  /** Run a script the gate has cleared, and record what happened. */
  const runApproved = async (
    decision: GateDecision,
    auditDecision: AuditDecision,
    origin: ScriptOrigin,
    impact: ImpactEstimate[],
    ranges: StatementRange[] | null,
  ) => {
    const started = performance.now();
    const writes = decision.statements.map((s) => s.kind !== 'read');
    const undo = new UndoCollector(conn, { session: true, inTransaction: conn.inTransaction });
    // What the dialog counted is what may change: more, and the data changed since.
    const approvedRows = impact.length > 0 ? decision.statements.map((s) => (s.kind === 'read' ? null : countedRows([s], impact))) : undefined;
    const result = await executeScript(decision.statements, writes, ranges, undo, approvedRows);
    const outcomeKind: AuditOutcome = result.success ? 'ok' : 'error';

    if (result.success) {
      setFailure(null);
    } else if (!result.errors[0]?.startsWith('Cancelled')) {
      const index = result.failedStatement ?? 0;
      const range = ranges?.[index] ?? null;
      setFailure({ sql: range?.sql ?? decision.statements[index]?.sql ?? origin.script, error: result.errors[0] ?? '', range, tabId: activeTab.id });
      mascot.say('Click me to explain or fix it', 2800);
    }

    // Anything that changed the database invalidates what the rest of the app shows.
    const stuck = result.outcomes.some((o, i) => writes[i] && o.outcome === 'ok');
    if (stuck && refreshTables) await Promise.resolve(refreshTables());

    void recordDecision({
      ...auditBase(decision, origin),
      decision: auditDecision,
      outcome: outcomeKind,
      error: result.errors.join('; ') || null,
      estimatedRows: impact.reduce<number | null>((total, p) => (p.exactRows === null ? total : (total ?? 0) + p.exactRows), null),
      perStatement: new Map(
        decision.statements.map((s, i) => [
          s,
          {
            outcome: result.outcomes[i].outcome,
            error: result.outcomes[i].error,
            actualRows: result.outcomes[i].rows,
            // Not for a DROP or CREATE: it has no row count to compare with.
            estimatedRows: countsRows(s) ? (impact.find((p) => p.statement === s)?.exactRows ?? null) : null,
          },
        ]),
      ),
      durationMs: Math.round(performance.now() - started),
      undo: undo.notesFor(decision.statements),
    });
  };

  /**
   * The one entry point to execution: every run from this editor goes through
   * the gate, so the policy cannot be bypassed by a path added later.
   * `baseOffset` is where `script` starts in the editor, or null for SQL
   * that is not in it (Commit, Roll back), which is yours.
   */
  const runScript = async (script: string, baseOffset: number | null) => {
    const gen = ++previewGen.current;
    setPreviews([]);
    if (!script.trim()) {
      toast({ title: 'Nothing to run', description: 'Write a statement first.' });
      return;
    }
    const ranges =
      baseOffset === null
        ? null
        : statementRanges(script, dialect).map((r) => ({ from: r.from + baseOffset, to: r.to + baseOffset, sql: r.sql }));
    const editor = editorRef.current;
    const text = editor?.getValue() ?? '';
    const written = editor?.written() ?? [];
    const authors = (ranges ?? []).map((r) => authorOf(text, written, r.from, r.to));
    const decision = evaluateScript(script, activePolicy(), runAuthor(authors).provenance, conn.dataFile, dialect);
    if (decision.statements.length === 0) {
      toast({ title: 'Nothing to run', description: 'No SQL statements found.' });
      return;
    }
    // The gate and the editor split a script alike. Should they ever not,
    // each statement goes down as the run's: the model's if it wrote any.
    const origin: ScriptOrigin = {
      script,
      authors: authors.length === decision.statements.length ? authors : decision.statements.map(() => runAuthor(authors)),
    };
    lastRanges.current = ranges;

    if (decision.action === 'block') {
      // A refusal by policy is not an error to fix, so Star offers nothing.
      setFailure(null);
      setExplanation(null);
      setOutcome({
        statements: decision.statements.map((s) => s.sql),
        results: [],
        errors: [{ statement: 0, message: decision.reason, code: null, cancelled: false, position: null }],
        elapsedMs: 0,
        rolledBack: false,
        limit: rowLimit,
        writes: decision.statements.map((s) => s.kind !== 'read'),
      });
      noteError(ranges, null);
      toast({ title: 'Blocked by connection policy', description: decision.reason, variant: 'destructive' });
      mascot.gesture('refuse');
      void recordDecision({
        ...auditBase(decision, origin),
        decision: 'blocked',
        outcome: 'not-run',
        error: decision.reason,
      });
      return;
    }

    if (decision.action === 'allow') {
      await runApproved(decision, 'allowed', origin, [], ranges);
      return;
    }

    // Open the dialog first and fill the numbers in as they arrive: the
    // preview issues real queries, and a dialog that waits on them reads as
    // a frozen app.
    setPendingDecision(decision);
    setPendingOrigin(origin);
    setPendingRanges(ranges);
    setIsPreviewing(true);
    setNoUndo(null);
    try {
      const [next, refusal] = await Promise.all([previewImpact(decision.statements, dialect, previewRunner), undoRefusal(conn, decision.statements).catch(() => null)]);
      if (gen !== previewGen.current) return;
      setPreviews(next);
      setNoUndo(refusal);
    } catch (error) {
      console.error('Impact preview failed:', error);
    } finally {
      if (gen === previewGen.current) setIsPreviewing(false);
    }
  };

  /**
   * Tab took an inline suggestion at `from..to`: SQL a model wrote, so the
   * statement it went into is the model's while it holds most of it, and the
   * gate treats it as generated, as it does Text to SQL's: writes ask first
   * even in Unrestricted.
   */
  const acceptSuggestion = (from: number, to: number) => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.markWritten([writtenAt(from, editor.getValue().slice(from, to), { prompt: null, model: aiService.inlineModelName() })]);
  };

  /** Mod-Enter: the selection, or the statement under the cursor. */
  const runStatement = () => {
    const editor = editorRef.current;
    if (!editor || running) return;
    const selection = editor.getSelection();
    if (selection.text.trim()) {
      void runScript(selection.text, selection.from);
      return;
    }
    const doc = editor.getValue();
    const range = statementAt(doc, editor.getCursor(), dialect);
    if (!range) {
      toast({ title: 'Nothing to run', description: 'Write a statement first.' });
      return;
    }
    editor.select(range.from, range.to);
    void runScript(range.sql, range.from);
  };

  /** Shift-Mod-Enter or F5: every statement in the tab. */
  const runAll = () => {
    const editor = editorRef.current;
    if (!editor || running) return;
    void runScript(editor.getValue(), 0);
  };

  const cancel = async () => {
    if (!running) return;
    try {
      await dbCancel(running.queryId);
    } catch (error) {
      console.error('Cancel failed:', error);
    }
  };

  const handleApprove = async () => {
    const decision = pendingDecision;
    const origin = pendingOrigin;
    const impact = previews;
    const ranges = pendingRanges;
    if (!decision || !origin) return;
    previewGen.current += 1;
    setPendingDecision(null);
    setPendingOrigin(null);
    setPendingRanges(null);
    setPreviews([]);
    setIsPreviewing(false);
    await runApproved(decision, 'approved', origin, impact, ranges);
  };

  const handleDecline = () => {
    const decision = pendingDecision;
    const origin = pendingOrigin;
    previewGen.current += 1;
    setPendingDecision(null);
    setPendingOrigin(null);
    setPendingRanges(null);
    setPreviews([]);
    setIsPreviewing(false);
    if (!decision || !origin) return;
    void recordDecision({
      ...auditBase(decision, origin),
      decision: 'declined',
      outcome: 'not-run',
    });
  };

  // --- AI: Text to SQL, explain, fix ------------------------------------------------

  /**
   * Text to SQL wrote `query`. An empty tab takes it whole; otherwise it goes in
   * after the statement the cursor is in, so nothing already there is split or
   * replaced. It is left selected, so Run takes exactly it.
   */
  const placeGenerated = (query: string, prompt: string) => {
    const editor = editorRef.current;
    if (!editor) return;
    const place = placeAfterStatement(editor.getValue(), editor.getSelection().to, query, dialect);
    const from = place.start;
    // The model is named now, not when the SQL runs: by then the settings may name another.
    editor.replaceRange(place.from, place.to, place.insert, [writtenAt(from, query, { prompt, model: aiService.activeModelName() || null })]);
    editor.select(from, from + query.length);
    setFailure(null);
    setExplanation(null);
    if (isYolo()) {
      // Nobody is reviewing this, so Star rattles.
      mascot.gesture('rattle');
      mascot.say('Running it now, no review', 1800);
      void runScript(query, from);
    }
  };

  /** Ask the model why the last run failed; the answer shows under the error. */
  const explainFailure = async (f: Failure) => {
    setExplaining(true);
    setExplanation(null);
    mascot.setMood('thinking');
    mascot.say('Reading the error', 60_000);
    try {
      const text = await aiService.explainError(f.sql, f.error);
      setExplanation(text);
      setExplanationMasking(aiService.lastMasking());
      mascot.setMood('idle');
      mascot.say(null);
      requestAnimationFrame(() => mascot.glance(resultsRef.current, 1200));
    } catch (error) {
      mascot.setMood('error', 1600);
      mascot.say(null);
      toast({
        variant: 'destructive',
        title: 'Could not explain the error',
        description: describeAIError(error),
      });
    } finally {
      setExplaining(false);
    }
  };

  /** Apply a fix: into the failing statement's place, marked as the model's. */
  const applyFix = (f: Failure, fixed: string) => {
    const editor = editorRef.current;
    if (!editor) return;
    const doc = editor.getValue();
    const range = f.range && doc.slice(f.range.from, f.range.to) === f.range.sql ? f.range : null;
    // A statement's range stops before its `;`, which stays in the editor;
    // the model ends its fix with one too, and two read as an empty statement.
    const keepsSemicolon = !!range && /^\s*;/.test(doc.slice(range.to));
    if (keepsSemicolon) fixed = fixed.replace(/;\s*$/, '');
    const from = range ? range.from : 0;
    const written = writtenAt(from, fixed, { prompt: `Fix this error: ${f.error}`, model: aiService.activeModelName() || null });
    editor.replaceRange(from, range ? range.to : doc.length, fixed, [written]);
    setFailure(null);
    setExplanation(null);
    setFixState(null);
    if (isYolo()) {
      mascot.gesture('rattle');
      mascot.say('Fixed. Running it now, no review', 2000);
      void runScript(fixed, from);
    } else {
      mascot.setMood('happy', 1400);
      mascot.say('Fixed. Look it over, then run it', 2600);
    }
  };

  /**
   * Ask for a corrected query. Shown side by side first; nothing in the
   * editor changes until Apply. In YOLO the fix goes straight in and runs,
   * as all generated SQL does there.
   */
  const fixFailure = async (f: Failure) => {
    setFixState({ original: f.sql, error: f.error, fixed: null, loading: true, failure: null });
    mascot.setMood('thinking');
    mascot.say('Fixing it', 60_000);
    try {
      const fixed = await aiService.fixQuery(f.sql, f.error, validateGeneratedSql);
      mascot.say(null);
      if (isYolo()) {
        applyFix(f, fixed);
        return;
      }
      setFixState({ original: f.sql, error: f.error, fixed, loading: false, failure: null, masking: aiService.lastMasking() });
      mascot.setMood('happy', 1200);
    } catch (error) {
      mascot.setMood('error', 1600);
      mascot.say(null);
      setFixState({
        original: f.sql,
        error: f.error,
        fixed: null,
        loading: false,
        failure: describeAIError(error),
      });
    }
  };

  // The results stay on screen in every tab, but a fix is written into the
  // editor, so the failure is acted on only from the tab it ran in.
  const helpFor = failure?.tabId === activeTab.id ? failure : null;

  // Star offers to explain or fix while a failure is on screen and nothing is running.
  const helpers = useRef({ explainFailure, fixFailure });
  helpers.current = { explainFailure, fixFailure };
  useEffect(() => {
    if (!helpFor || explaining || fixState?.loading) {
      mascot.offerHelp(null);
      return;
    }
    mascot.offerHelp({
      explain: () => void helpers.current.explainFailure(helpFor),
      fix: () => void helpers.current.fixFailure(helpFor),
    });
  }, [helpFor, explaining, fixState?.loading]);
  useEffect(() => () => mascot.offerHelp(null), []);

  // Star sweats while the statement under the cursor (the one Mod+Enter would
  // run) would lose data: an UPDATE or DELETE with no WHERE, a TRUNCATE, a
  // dropped table or column. It wipes its brow once that changes. Checked a
  // moment after typing stops or the cursor settles, so a WHERE on its way
  // does not count. Not in Read-only, where none of it would run, and not
  // while the editor is hidden behind another view.
  const sweat = useRef({ policy, active, timer: undefined as ReturnType<typeof setTimeout> | undefined });
  sweat.current.policy = policy;
  sweat.current.active = active;
  const recheckSweat = useCallback(() => {
    clearTimeout(sweat.current.timer);
    sweat.current.timer = setTimeout(() => {
      const editor = editorRef.current;
      const { policy: mode, active: shown } = sweat.current;
      const statement = editor && shown && mode !== 'read-only' ? statementAt(editor.getValue(), editor.getCursor(), dialect) : null;
      mascot.setSweating(!!statement?.sql.trim() && losesData(classifyStatement(statement.sql, dialect)));
    }, 600);
  }, [dialect]);
  useEffect(() => {
    if (active) {
      recheckSweat();
    } else {
      clearTimeout(sweat.current.timer);
      mascot.setSweating(false);
    }
  }, [activeTab.sql, policy, active, recheckSweat]);
  useEffect(() => {
    const state = sweat.current;
    return () => {
      clearTimeout(state.timer);
      mascot.setSweating(false);
    };
  }, []);

  // Results arriving are something that changed: Star glances at them.
  useEffect(() => {
    if (!outcome) return;
    const raf = requestAnimationFrame(() => mascot.glance(resultsRef.current, 1000));
    return () => cancelAnimationFrame(raf);
  }, [outcome]);

  /** Mod-Shift-E: what the selection or the statement under the cursor does, and its plan. */
  const explainQuery = async () => {
    const editor = editorRef.current;
    if (!editor) return;
    const selection = editor.getSelection();
    const sql = selection.text.trim() || statementAt(editor.getValue(), editor.getCursor(), dialect)?.sql || '';
    if (!sql) {
      toast({ title: 'Nothing to explain', description: 'Put the cursor in a statement, or select one.' });
      return;
    }
    // EXPLAIN in front of two statements explains the first and runs the second.
    if (statementRanges(sql, dialect).length > 1) {
      toast({ title: 'Select one statement', description: 'Explain takes one statement at a time.' });
      return;
    }
    setPanel(null);
    setExplainState({ sql, plan: null, text: null, error: null, loading: true });
    let plan: string | null = null;
    // Plain EXPLAIN describes a statement without running it. Never ANALYZE.
    const statement = classifyStatement(sql, dialect);
    if (canValidate(statement, dialect)) {
      try {
        const body = sql.replace(/;\s*$/, '');
        const result = await client.query(dialect === 'sqlite' ? `EXPLAIN QUERY PLAN ${body}` : `EXPLAIN ${body}`, { readOnly: true });
        plan =
          dialect === 'postgres' || dialect === 'oracle'
            ? result.rows.map((r) => String(r[0] ?? '')).join('\n')
            : dialect === 'mssql'
              ? readMsSqlPlan(result.rows).text
              : dialect === 'mysql'
                ? result.rows.map((r) => result.columns.map((c, i) => `${c}: ${r[i] ?? 'NULL'}`).join(', ')).join('\n')
                : result.rows.map((r) => String(r[r.length - 1] ?? '')).join('\n');
      } catch {
        plan = null;
      }
    }
    setExplainState({ sql, plan, text: null, error: null, loading: true });
    try {
      const text = await aiService.explainQuery(sql, plan);
      setExplainState({ sql, plan, text, error: null, loading: false, masking: aiService.lastMasking() });
    } catch (error) {
      setExplainState({
        sql,
        plan,
        text: null,
        error: describeAIError(error),
        loading: false,
      });
    }
  };

  // --- other actions ------------------------------------------------------------------

  const exportResult = async (result: StatementResult, format: 'csv' | 'json' | 'xlsx') => {
    try {
      const { columns, rows } = resultObjects(result);
      let data: string | Uint8Array;
      if (format === 'csv') data = [csvRow(columns), ...rows.map((r) => csvRow(columns.map((c) => r[c])))].join('\n') + '\n';
      else if (format === 'json') data = JSON.stringify(rowsToJson(rows), null, 2);
      else data = buildXlsx([{ name: 'Query result', columns, rows }]);
      const saved = await tauriService.exportDatabase(data, format);
      if (saved.success) toast({ title: 'Exported', description: saved.filePath });
      else if (saved.error !== 'Export cancelled') toast({ title: 'Export failed', description: saved.error, variant: 'destructive' });
    } catch (error) {
      toast({ title: 'Export failed', description: error instanceof Error ? error.message : String(error), variant: 'destructive' });
    }
  };

  const openSql = (sql: string) => {
    if (!activeTab.sql.trim()) {
      // History and saved scripts keep the SQL, not who wrote it, so what opens from them counts as yours.
      patchActiveTab({ sql, provenance: 'user', ai: [] });
    } else {
      addTab(sql);
    }
  };

  const saveScript = () => {
    const name = scriptName.trim();
    if (!name) return;
    const next = [...savedScripts.filter((s) => s.name !== name), { name, sql: activeTab.sql }];
    setSavedScripts(next);
    try {
      localStorage.setItem(SCRIPTS_KEY, JSON.stringify(next));
    } catch {
      // Ignore: the list still shows for this session.
    }
    patchActiveTab({ title: name, named: true });
    setSaveOpen(false);
    toast({ title: 'Saved', description: `"${name}" is in Saved scripts.` });
  };

  const deleteScript = (name: string) => {
    const next = savedScripts.filter((s) => s.name !== name);
    setSavedScripts(next);
    try {
      localStorage.setItem(SCRIPTS_KEY, JSON.stringify(next));
    } catch {
      // Ignore.
    }
  };

  useAppCommand((command) => {
    if (command.type === 'runQuery') runStatement();
    if (command.type === 'newQueryTab') addTab(command.sql);
    if (command.type === 'openAudit') setPanel('audit');
  });

  const startSplitDrag = (event: React.MouseEvent) => {
    event.preventDefault();
    const container = splitRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.height <= 0) return;
    let draggedFraction: number | undefined;
    const onMove = (e: MouseEvent) => {
      const fraction = (e.clientY - rect.top) / rect.height;
      draggedFraction = Math.min(MAX_EDITOR_FRACTION, Math.max(MIN_EDITOR_FRACTION, fraction));
      setEditorFraction(draggedFraction);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      if (draggedFraction !== undefined) {
        try {
          localStorage.setItem(EDITOR_FRACTION_KEY, String(draggedFraction));
        } catch {
          // Keep the resized layout for this session even if it cannot be saved.
        }
      }
    };
    document.body.style.cursor = 'row-resize';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const tabTitle = (tab: EditorTab) => (tab.named ? tab.title : titleFromSql(tab.sql, tab.title));
  const tablesForPlaceholder = visibleTables(conn).slice(0, 1)[0]?.name;

  return (
    <div className="flex h-full flex-col animate-fade-in">
      <ApprovalDialog
        open={pendingDecision !== null}
        decision={pendingDecision}
        previews={previews}
        isPreviewing={isPreviewing}
        noUndo={noUndo}
        isRunning={running !== null}
        onApprove={() => void handleApprove()}
        onCancel={handleDecline}
      />

      {/* Tabs and toolbar. Tabs shrink first, then scroll; New query tab stays in sight after them. */}
      <div ref={toolbarRow.ref} className="flex h-10 shrink-0 items-center gap-2 border-b px-2">
        <div className="flex min-w-0 flex-1 items-center gap-0.5">
          <div
            ref={tabStrip.ref}
            style={tabStrip.style}
            onWheel={tabStrip.onWheel}
            className="flex min-w-0 items-center gap-0.5 overflow-x-auto no-scrollbar"
          >
            {tabsState.tabs.map((tab) => {
              const selected = tab.id === activeTab.id;
              return (
                <div
                  key={tab.id}
                  data-tab-id={tab.id}
                  className={cn(
                    'group flex h-7 min-w-[96px] max-w-[200px] items-center gap-1 rounded-md pl-2.5 pr-1 text-xs transition-colors',
                    renaming === tab.id ? 'shrink-0' : 'shrink',
                    selected ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground',
                  )}
                >
                  {renaming === tab.id ? (
                    <input
                      autoFocus
                      defaultValue={tabTitle(tab)}
                      onBlur={(e) => {
                        const title = e.target.value.trim();
                        if (title) updateTabs((s) => ({ ...s, tabs: s.tabs.map((t) => (t.id === tab.id ? { ...t, title, named: true } : t)) }));
                        setRenaming(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        if (e.key === 'Escape') setRenaming(null);
                      }}
                      className="w-28 bg-transparent outline-none"
                    />
                  ) : (
                    <button
                      type="button"
                      className="min-w-0 flex-1 truncate text-left"
                      onClick={() => updateTabs((s) => ({ ...s, activeId: tab.id }))}
                      onDoubleClick={() => setRenaming(tab.id)}
                      title={`${tabTitle(tab)} · double-click to rename`}
                    >
                      {tab.provenance === 'ai' && <Sparkles className="mr-1 inline h-3 w-3 text-key" aria-label="Written by AI" />}
                      {tabTitle(tab)}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => closeTab(tab.id)}
                    className={cn('shrink-0 rounded p-0.5 hover:bg-background', selected ? 'opacity-70' : 'opacity-0 group-hover:opacity-70')}
                    aria-label={`Close ${tabTitle(tab)}`}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>
          <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" onClick={() => addTab()} aria-label="New query tab" title="New query tab">
            <Plus className="h-3.5 w-3.5" />
          </Button>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {running ? (
            <ToolbarButton label="Cancel the running query" onClick={() => void cancel()} variant="outline">
              <Square className="h-3 w-3" /> Cancel
            </ToolbarButton>
          ) : (
            <>
              <ToolbarButton label="Run the selection, or the statement under the cursor" shortcut="Mod+Enter" onClick={runStatement} variant="default" disabled={pendingDecision !== null}>
                <Play className="h-3 w-3" /> Run
              </ToolbarButton>
              <ToolbarButton label="Run every statement in this tab" shortcut="Shift+Mod+Enter" onClick={runAll} disabled={pendingDecision !== null} iconOnly={compact}>
                <ListChecks className="h-3.5 w-3.5" /> {!compact && 'Run all'}
              </ToolbarButton>
            </>
          )}
          <div className="mx-1 h-4 w-px bg-border" />
          <ToolbarButton label={policy === 'yolo' ? 'Ask AI (YOLO: runs what it writes)' : 'Ask AI to write SQL'} shortcut="Mod+K" onClick={() => setAiOpen(true)} iconOnly={compact}>
            <Sparkles className={cn('h-3.5 w-3.5', policy === 'yolo' ? 'text-destructive' : 'text-key')} /> {!compact && 'Ask AI'}
          </ToolbarButton>
          <ToolbarButton label="Explain the selection or the statement under the cursor" shortcut="Mod+Shift+E" onClick={() => void explainQuery()} iconOnly={compact}>
            <Lightbulb className="h-3.5 w-3.5" /> {!compact && 'Explain'}
          </ToolbarButton>
          <div className="mx-1 h-4 w-px bg-border" />
          <Select
            value={rowLimit === null ? 'none' : String(rowLimit)}
            onValueChange={(v) => {
              const next = v === 'none' ? null : Number(v);
              setRowLimit(next);
              try {
                localStorage.setItem(LIMIT_KEY, v);
              } catch {
                // Ignore.
              }
            }}
          >
            <SelectTrigger className="h-7 w-[112px] text-xs" title="Rows kept per result. The rest are not fetched.">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ROW_LIMITS.map((n) => (
                <SelectItem key={n} value={String(n)}>
                  {n.toLocaleString()} rows
                </SelectItem>
              ))}
              <SelectItem value="none">No limit</SelectItem>
            </SelectContent>
          </Select>
          <label className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground" title="Run all statements in one transaction: all or nothing">
            <Switch checked={useTransaction} onCheckedChange={setUseTransaction} className="scale-75" />
            <span className={compact ? 'sr-only' : undefined}>Transaction</span>
          </label>
          <ToolbarButton label="Save this script" iconOnly onClick={() => {
            setScriptName(activeTab.title.startsWith('Query ') ? '' : activeTab.title);
            setSaveOpen(true);
          }} disabled={!activeTab.sql.trim()}>
            <Save className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton label="History, saved scripts and the audit log" iconOnly onClick={() => setPanel((p) => (p ? null : 'history'))}>
            <PanelRight className="h-3.5 w-3.5" />
          </ToolbarButton>
        </div>
      </div>

      {conn.inTransaction && (
        <div className="flex items-center gap-3 border-b bg-warning/10 px-3 py-1.5 text-xs">
          <span className="font-medium text-warning">Transaction open</span>
          <span className="text-muted-foreground">Changes are not visible to anyone else until you commit.</span>
          <div className="ml-auto flex gap-1.5">
            <Button size="sm" variant="outline" className="h-6 text-xs" onClick={() => void runScript('COMMIT', null)}>
              Commit
            </Button>
            <Button size="sm" variant="outline" className="h-6 text-xs" onClick={() => void runScript('ROLLBACK', null)}>
              Roll back
            </Button>
          </div>
        </div>
      )}

      <AiQueryDialog
        open={aiOpen}
        onOpenChange={(open) => {
          setAiOpen(open);
          if (!open) setAiSeed(undefined);
        }}
        seed={aiSeed}
        validate={validateGeneratedSql}
        onClosed={() => editorRef.current?.focus()}
        onQueryGenerated={placeGenerated}
      />

      <div className="flex min-h-0 flex-1">
        <div ref={splitRef} className="flex min-w-0 flex-1 flex-col">
          <div style={{ height: `${editorFraction * 100}%` }} className="relative min-h-0">
            <SqlCodeEditor
              ref={editorRef}
              docKey={activeTab.id}
              value={activeTab.sql}
              written={activeTab.ai}
              onChange={(sql, edit) => {
                // The sparkle follows who wrote the text now: it stays while
                // a statement is still the model's by the rule in
                // lib/authorship.ts, and goes once you have typed over it.
                const ai = edit.written.length > 0 && writtenByAi(sql, edit.written, statementRanges(sql, dialect));
                patchActiveTab({ sql, ai: edit.written, provenance: ai ? 'ai' : 'user' });
                if (edit.changes.length === 0) return;
                // Fixing would overwrite these edits, so the offer goes once the failed tab's text changes.
                if (failure?.tabId === activeTab.id) setFailure(null);
                followError(edit.changes);
              }}
              dialect={dialect}
              schema={schema}
              defaultSchema={(dialect === 'oracle' ? completionName(defaultSchemaName, dialect) : defaultSchemaName) || undefined}
              catalog={catalog}
              placeholder={
                tablesForPlaceholder
                  ? `SELECT * FROM ${tablesForPlaceholder} LIMIT 10;   ${shortcutLabel('Mod+Enter')} runs the statement under the cursor · ${shortcutLabel('Mod+K')} asks AI`
                  : `Write SQL here. ${shortcutLabel('Mod+Enter')} runs the statement under the cursor · ${shortcutLabel('Mod+K')} asks AI`
              }
              inlineSuggestions={conn.production ? null : INLINE_SUGGESTIONS}
              onSuggestionAccepted={acceptSuggestion}
              onRunStatement={runStatement}
              onRunAll={runAll}
              onAi={() => setAiOpen(true)}
              onExplain={() => void explainQuery()}
              onCursorMove={recheckSweat}
            />
            {conn.production && inlineSuggestionsOn && (
              <p className="pointer-events-none absolute bottom-2 right-4 select-none rounded bg-background/90 px-1.5 text-[11px] text-muted-foreground">
                Inline suggestions are off on production connections
              </p>
            )}
          </div>
          <div
            onMouseDown={startSplitDrag}
            className="h-1.5 shrink-0 cursor-row-resize border-y bg-muted/40 hover:bg-key/30"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize editor and results"
          />
          <div ref={resultsRef} className="min-h-0 flex-1">
            <ResultPanel
              outcome={outcome}
              running={running}
              onCancel={() => void cancel()}
              onFix={() => helpFor && void fixFailure(helpFor)}
              onExplainError={() => helpFor && void explainFailure(helpFor)}
              explanation={explanation}
              explanationMasking={explanationMasking}
              explaining={explaining}
              onExport={(result, format) => void exportResult(result, format)}
              dialect={dialect}
              offerHelp={helpFor !== null}
            />
          </div>
        </div>
        {explainState && <ExplainPanel state={explainState} onClose={() => setExplainState(null)} />}
        {panel && (
          <SidePanel
            tab={panel}
            onTabChange={setPanel}
            onClose={() => setPanel(null)}
            connectionId={conn.id}
            onOpen={openSql}
            savedScripts={savedScripts}
            onDeleteScript={deleteScript}
          />
        )}
      </div>

      <FixDialog
        state={fixState}
        onApply={(fixed) => helpFor && applyFix(helpFor, fixed)}
        onClose={() => setFixState(null)}
      />

      <Dialog open={saveOpen} onOpenChange={setSaveOpen}>
        <DialogContent className="sm:max-w-sm">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              saveScript();
            }}
            className="grid gap-4"
          >
            <DialogHeader>
              <DialogTitle>Save script</DialogTitle>
            </DialogHeader>
            <Input autoFocus value={scriptName} onChange={(e) => setScriptName(e.target.value)} placeholder="Name" />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setSaveOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={!scriptName.trim()}>
                Save
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default SqlEditor;
