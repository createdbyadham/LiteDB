import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { Navigate } from 'react-router-dom';
import TableEditor from '@/components/TableEditor';
import StructureEditor, { type SavedTable } from '@/components/StructureEditor';
import SqlEditor from '@/components/SqlEditor';
import { SampleTour } from '@/components/SampleTour';
import { isSampleConnection } from '@/lib/sampleDatabase';
import SchemaVisualizer, { type SchemaExportFormat, type SchemaVisualizerRef } from '@/components/SchemaVisualizer';
import AppLayout from '@/components/AppLayout';
import StatusBar from '@/components/StatusBar';
import { Sidebar, SidebarItem } from '@/components/Sidebar';
import { useSidebar } from '@/contexts/SidebarContext';
import type { ColumnFilter, ColumnInfo, ForeignKeyInfo, RowData, TablePage, TableQuery } from '@/lib/types';
import { tauriService } from '@/lib/tauri';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Box, ChevronDown, Download, Eye, FileCode2, FileSpreadsheet, Layers, MessagesSquare, Plus, RefreshCw, Server, Table2, TableOfContents, Upload } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { toast } from '@/hooks/use-toast';
import { ExportDialog } from '@/components/ExportDialog';
import { ImportDialog } from '@/components/ImportDialog';
import { RunSqlFileDialog } from '@/components/RunSqlFileDialog';
import { AskStarDock } from '@/components/AskStar/AskStarPanel';
import { Star } from '@/components/Mascot/Star';
import { mascot, useMascot } from '@/lib/mascot';
import { SemanticSearch, VectorInspector, SimilarRowsModal, MockDataGenerator } from '@/components/VectorAdmin';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  getOpenConnection,
  openSqliteFile,
  refreshConnectionTables,
  saveFileCopy,
  schemasWithTables,
  setSchemaFilter,
  useActiveConnection,
  visibleTables,
  type OpenConnection,
} from '@/lib/db/connections';
import { sqliteConnectionId } from '@/lib/connectionId';
import { fileName } from '@/lib/db/savedConnections';
import { PgClient } from '@/lib/db/pgClient';
import { auditGridWrite } from '@/lib/db/audit';
import { UndoCollector } from '@/lib/db/undoCapture';
import { ReadOnlyConnectionError } from '@/lib/queryGate';
import { useAppCommand } from '@/lib/commands';

const DEFAULT_QUERY: TableQuery = { limit: 100, offset: 0, search: '', sortColumn: null, sortDirection: 'asc', filters: [] };

type Tab = 'browse' | 'schema' | 'query' | 'vectors' | 'mock';
/** The table editor shows a table's rows, or its columns, indexes and keys. */
type Mode = 'data' | 'structure';

/** What each open connection was showing, so switching back restores it. */
const remembered = new Map<string, { table: string; tab: Tab; query: TableQuery; mode: Mode; ask: boolean }>();

function ModeSwitch({ mode, onChange }: { mode: Mode; onChange: (mode: Mode) => void }) {
  return (
    <Tabs value={mode} onValueChange={(value) => onChange(value as Mode)}>
      <TabsList className="h-7 p-0.5">
        <TabsTrigger value="data" className="h-6 px-2.5 text-xs">
          Data
        </TabsTrigger>
        <TabsTrigger value="structure" className="h-6 px-2.5 text-xs">
          Structure
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );
}

const EMPTY_PAGE: TablePage = { columns: [], rows: [], total: 0 };

const DatabaseView = () => {
  const conn = useActiveConnection();
  if (!conn) return <Navigate to="/" replace />;
  return <Workspace key={conn.id} conn={conn} />;
};

function reportError(title: string, error: unknown) {
  if (error instanceof ReadOnlyConnectionError) mascot.gesture('refuse');
  toast({
    title: error instanceof ReadOnlyConnectionError ? 'Read-only connection' : title,
    description: error instanceof Error ? error.message : String(error),
    variant: 'destructive',
  });
}

/**
 * While Ask Star is open the side bars step aside: the app menu shrinks to its
 * icons and the tables list folds to its rail, about the width the chat takes,
 * so the table keeps its width beside it. Closing Ask Star, or leaving the
 * database, opens again the ones it folded; one that was folded already stays so.
 *
 * The panel calls tuck as it starts to slide, in the same frame, so the three
 * move together and not after the frame that first draws the panel.
 */
function useTuckedSidebars() {
  const { navSidebarCollapsed, contentSidebarCollapsed, setNavSidebarCollapsed, setContentSidebarCollapsed } = useSidebar();
  const now = useRef({ nav: navSidebarCollapsed, content: contentSidebarCollapsed });
  now.current = { nav: navSidebarCollapsed, content: contentSidebarCollapsed };
  const folded = useRef<{ nav: boolean; content: boolean } | null>(null);
  const tuck = useCallback(
    (on: boolean) => {
      if (on) {
        if (folded.current) return;
        folded.current = { nav: !now.current.nav, content: !now.current.content };
        if (folded.current.nav) setNavSidebarCollapsed(true);
        if (folded.current.content) setContentSidebarCollapsed(true);
      } else if (folded.current) {
        if (folded.current.nav) setNavSidebarCollapsed(false);
        if (folded.current.content) setContentSidebarCollapsed(false);
        folded.current = null;
      }
    },
    [setNavSidebarCollapsed, setContentSidebarCollapsed],
  );
  useEffect(() => () => tuck(false), [tuck]);
  return tuck;
}

function Workspace({ conn }: { conn: OpenConnection }) {
  const memory = remembered.get(conn.id);
  const client = conn.client;
  // A CSV, workbook or JSON file opens on its first table, as a spreadsheet
  // opens on its first sheet, and the sample on the table its guide changes.
  const [selectedTable, setSelectedTable] = useState<string>(
    memory?.table ?? conn.firstTable ?? '',
  );
  const [activeTab, setActiveTab] = useState<Tab>(memory?.tab ?? 'browse');
  const [tableQuery, setTableQuery] = useState<TableQuery>(memory?.query ?? DEFAULT_QUERY);
  const [mode, setMode] = useState<Mode>(memory?.mode ?? 'data');
  /** The Ask Star panel is open beside the editors, and how often it was asked to take focus. */
  const [askOpen, setAskOpen] = useState(memory?.ask ?? false);
  const [askFocus, setAskFocus] = useState(0);
  const openAsk = useCallback(() => {
    setAskOpen(true);
    setAskFocus((n) => n + 1);
  }, []);
  const tuckSidebars = useTuckedSidebars();
  /** A new table is being made in the structure editor, in this schema. */
  const [creating, setCreating] = useState<{ schema?: string } | null>(null);
  const [tableColumns, setTableColumns] = useState<ColumnInfo[]>([]);
  const [foreignKeys, setForeignKeys] = useState<ForeignKeyInfo[]>([]);
  const [tableData, setTableData] = useState<TablePage>(EMPTY_PAGE);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  /**
   * Whether the open table's rows can be edited, as its editor last said, for
   * the header's line on how. Kept while the next table loads, so the line
   * does not blink with every switch.
   */
  const [rowsEditable, setRowsEditable] = useState(false);
  /** Bumped whenever something writes, to reload the visible rows. */
  const [dataVersion, setDataVersion] = useState(0);
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const [importTarget, setImportTarget] = useState<{ table?: string } | null>(null);
  const [sqlFileOpen, setSqlFileOpen] = useState(false);
  const [insertRequest, setInsertRequest] = useState(0);
  /**
   * Star was clicked, or a table dropped on it: show the SQL editor and open
   * Text to SQL there, starting the prompt with the table when there is one.
   */
  const [aiRequest, setAiRequest] = useState<{ seed?: string } | null>(null);
  const clearAiRequest = useCallback(() => setAiRequest(null), []);
  const askStar = useCallback(() => {
    setActiveTab('query');
    setAiRequest({});
  }, []);
  const askStarAbout = useCallback((table: string) => {
    setActiveTab('query');
    setAiRequest({ seed: `Using the ${table} table, ` });
  }, []);
  const { prefs: starPrefs } = useMascot();
  const { contentSidebarCollapsed: sidebarCollapsed, toggleContentSidebar } = useSidebar();

  const tables = useMemo(() => visibleTables(conn), [conn]);
  const schemas = useMemo(() => schemasWithTables(conn), [conn]);
  const pg = client instanceof PgClient ? client : null;
  const hasPgVector = conn.hasPgVector;

  useEffect(() => {
    remembered.set(conn.id, { table: selectedTable, tab: activeTab, query: tableQuery, mode, ask: askOpen });
  }, [conn.id, selectedTable, activeTab, tableQuery, mode, askOpen]);

  // The remembered table may have been dropped since.
  useEffect(() => {
    if (selectedTable && conn.tables.length > 0 && !conn.tables.some((t) => t.name === selectedTable)) {
      setSelectedTable('');
    }
  }, [conn.tables, selectedTable]);

  // No spinner on a refresh after a write: swapping the grid for one would
  // unmount it, and an open edit, the scroll position and the selection with it.
  useEffect(() => {
    if (!selectedTable) return;
    let mounted = true;
    void (async () => {
      try {
        const [columns, keys, data] = await Promise.all([
          client.getColumns(selectedTable),
          client.getForeignKeys(selectedTable),
          client.queryTable(selectedTable, tableQuery),
        ]);
        // A delete or a narrower filter can leave the page past the end.
        if (data.rows.length === 0 && data.total > 0 && tableQuery.offset > 0) {
          const lastOffset = Math.floor((data.total - 1) / tableQuery.limit) * tableQuery.limit;
          if (mounted) setTableQuery((q) => ({ ...q, offset: lastOffset }));
          return;
        }
        if (!mounted) return;
        setTableColumns(columns);
        setForeignKeys(keys);
        setTableData(data);
        setLoadError(null);
      } catch (error) {
        if (!mounted) return;
        setLoadError(error instanceof Error ? error.message : String(error));
      } finally {
        if (mounted) setLoading(false);
      }
    })();
    return () => {
      mounted = false;
    };
  }, [client, selectedTable, dataVersion, tableQuery]);

  const refreshAfterWrite = useCallback(async () => {
    await refreshConnectionTables(conn.id).catch(() => undefined);
    setDataVersion((v) => v + 1);
  }, [conn.id]);

  // Another program (an agent through MCP, the user's own app) wrote the file.
  useEffect(() => {
    const onChange = (event: Event) => {
      if ((event as CustomEvent<{ id: string }>).detail?.id !== conn.id) return;
      void refreshAfterWrite();
    };
    window.addEventListener('dbExternalChange', onChange);
    return () => window.removeEventListener('dbExternalChange', onChange);
  }, [conn.id, refreshAfterWrite]);

  const handleRefresh = async () => {
    await refreshAfterWrite();
    toast({ title: 'Refreshed', description: `${conn.name} reloaded.` });
  };

  const selectedRef = useRef(selectedTable);
  selectedRef.current = selectedTable;
  const selectTable = useCallback((tableName: string, filters: ColumnFilter[] = []) => {
    setActiveTab('browse');
    setCreating(null);
    // Following a foreign key is about rows.
    if (filters.length > 0) setMode('data');
    if (selectedRef.current !== tableName) {
      // A different table shows a spinner until its first page arrives; the
      // same table with a new filter keeps the grid on screen.
      setTableColumns([]);
      setForeignKeys([]);
      setTableData(EMPTY_PAGE);
      setLoading(true);
    }
    setSelectedTable(tableName);
    setTableQuery({ ...DEFAULT_QUERY, filters });
  }, []);

  useAppCommand((command) => {
    switch (command.type) {
      case 'openTable':
        selectTable(command.table);
        break;
      case 'switchTab':
        if (command.tab !== 'vectors' || hasPgVector) setActiveTab(command.tab);
        break;
      case 'refresh':
        void handleRefresh();
        break;
      case 'export':
        setExportDialogOpen(true);
        break;
      case 'importCsv':
        setImportTarget({ table: command.table ?? (activeTab === 'browse' ? selectedTable || undefined : undefined) });
        break;
      case 'runSqlFile':
        if (!conn.dataFile) setSqlFileOpen(true);
        break;
      case 'insertRow':
        if (selectedTable) {
          setActiveTab('browse');
          setCreating(null);
          setMode('data');
          setInsertRequest((n) => n + 1);
        }
        break;
      case 'newTable':
        startNewTable();
        break;
      case 'saveAsSqlite':
        void saveAsSqlite();
        break;
      case 'askStar':
        openAsk();
        break;
      case 'aiGenerate':
        askStar();
        break;
    }
  });

  // Every write path re-reads the page afterwards rather than trusting the
  // dialog's copy: only the edited columns were written, and an agent may have
  // changed others meanwhile.
  const handleUpdateRow = async (oldRow: RowData, newRow: RowData): Promise<boolean> => {
    try {
      const undo = new UndoCollector(conn);
      const sql = await client.updateRow(selectedTable, oldRow, newRow, undo);
      if (sql) auditGridWrite(conn, [sql], { ok: true, rows: 1 }, undo);
      setDataVersion((v) => v + 1);
      return true;
    } catch (error) {
      reportError('Row not updated', error);
      // Show what is there now: someone else's value, or the row gone.
      setDataVersion((v) => v + 1);
      return false;
    }
  };

  const handleInsertRow = async (values: RowData): Promise<boolean> => {
    try {
      const undo = new UndoCollector(conn);
      const sql = await client.insertRow(selectedTable, values, undo);
      auditGridWrite(conn, [sql], { ok: true, rows: 1 }, undo);
      setDataVersion((v) => v + 1);
      toast({ title: 'Row inserted', description: `Added to ${selectedTable}.` });
      return true;
    } catch (error) {
      reportError('Row not inserted', error);
      return false;
    }
  };

  const handleDeleteRows = async (rows: RowData[]): Promise<boolean> => {
    try {
      const undo = new UndoCollector(conn);
      const statements = await client.deleteRows(selectedTable, rows, undo);
      auditGridWrite(conn, statements, { ok: true, rows: rows.length }, undo);
      setDataVersion((v) => v + 1);
      return true;
    } catch (error) {
      reportError('Rows not deleted', error);
      return false;
    }
  };

  /** Set while a save runs, so a second click waits for it rather than starting another. */
  const savingCopy = useRef(false);
  /**
   * Save as SQLite database: the file's read-only copy written to a new
   * database, which then opens in its own tab on the table this one shows,
   * editable. The file itself is not touched.
   */
  const saveAsSqlite = async () => {
    if (!conn.dataFile || savingCopy.current) return;
    savingCopy.current = true;
    try {
      const target = await tauriService.saveCopyDialog(conn.detail);
      if (!target) return;
      const name = fileName(target);
      // A large workbook takes a moment. The next message replaces this one.
      const progress = toast({ title: 'Saving as a SQLite database', description: `Writing every table in ${conn.name} to ${name}.`, duration: Infinity });
      try {
        await saveFileCopy(conn.id, target, tauriService.newFiles);
      } catch (error) {
        progress.dismiss();
        reportError('Not saved', error);
        return;
      }
      const id = sqliteConnectionId(target);
      const fresh = !getOpenConnection(id);
      if (fresh) remembered.set(id, { table: selectedTable, tab: activeTab, query: tableQuery, mode, ask: askOpen });
      try {
        const saved = await openSqliteFile(target);
        toast({ title: 'Saved as a SQLite database', description: `${saved.name} is open and can be edited. ${conn.name} was not changed.` });
      } catch (error) {
        if (fresh) remembered.delete(id);
        const reason = (error instanceof Error ? error.message : String(error)).replace(/[.\s]+$/, '');
        toast({ title: 'Saved, but not opened', description: `${name} was saved, then did not open: ${reason}. Try opening it with Open file.`, variant: 'destructive' });
      }
    } finally {
      savingCopy.current = false;
    }
  };
  /** Offered where the screen says the file is a read-only copy. */
  const onSaveCopy = conn.dataFile ? () => void saveAsSqlite() : undefined;

  /** A new table goes in the schema the sidebar shows, or the default one. */
  const startNewTable = () => {
    if (conn.dataFile) return;
    setActiveTab('browse');
    setCreating({ schema: conn.dialect !== 'sqlite' && conn.schemaFilter !== 'all' ? conn.schemaFilter : undefined });
  };

  // The structure editor saved: show the table under the name it has now.
  const handleStructureSaved = async (saved: SavedTable | null) => {
    await refreshAfterWrite();
    setCreating(null);
    if (!saved) {
      setSelectedTable('');
      setMode('data');
      return;
    }
    // Oracle's too: the editor writes `orders` as ORDERS.
    const fold = (name: string) => (conn.dialect === 'postgres' ? name : name.toLowerCase());
    const fresh = getOpenConnection(conn.id)?.tables ?? [];
    const found = fresh.find((t) => fold(t.table ?? t.name) === fold(saved.table) && (saved.schema === undefined || t.schema === saved.schema));
    if (found) {
      setSelectedTable(found.name);
      setMode('structure');
    }
  };

  const schemaVisualizerRef = useRef<SchemaVisualizerRef>(null);
  const handleSchemaExport = async (format: SchemaExportFormat) => {
    if (!schemaVisualizerRef.current) return;
    try {
      const output = await schemaVisualizerRef.current.exportSchema(format);
      if (!output) {
        toast({ title: 'Error', description: 'Failed to generate schema diagram', variant: 'destructive' });
        return;
      }
      const result = await tauriService.exportDatabase(output, format);
      if (result.success) toast({ title: 'Exported', description: `Schema saved as ${format === 'mmd' ? 'Mermaid' : format.toUpperCase()}` });
      else if (result.error !== 'Export cancelled') toast({ title: 'Error', description: result.error || 'Failed to export schema', variant: 'destructive' });
    } catch (error) {
      reportError('Export failed', error);
    }
  };

  const getTableColumns = useCallback((name: string) => client.getColumns(name), [client]);
  const getForeignKeys = useCallback((name: string) => client.getForeignKeys(name), [client]);
  const getIndexes = useCallback((name: string) => client.getIndexes(name), [client]);
  const getColumnsForSearch = useCallback(
    async (name: string) => (await client.getColumns(name)).map((c) => ({ name: c.name, pk: c.pk, type: c.type })),
    [client],
  );

  // Vector inspection
  const [vectorInspectorOpen, setVectorInspectorOpen] = useState(false);
  const [inspectedVector, setInspectedVector] = useState<{ value: unknown; columnName: string; rowId?: string | number; tableName?: string } | null>(null);
  const [similarRowsModalOpen, setSimilarRowsModalOpen] = useState(false);
  const [similarRowsSourceRow, setSimilarRowsSourceRow] = useState<RowData | null>(null);
  const handleInspectVector = (value: unknown, columnName: string, rowId?: string | number, tableName?: string) => {
    setInspectedVector({ value, columnName, rowId, tableName });
    setVectorInspectorOpen(true);
  };
  const primaryKeyColumn = useMemo(() => tableColumns.find((c) => c.pk === 1)?.name || 'id', [tableColumns]);

  const sidebarItems: SidebarItem[] = useMemo(
    () =>
      tables.map((table) => ({
        id: table.name,
        label: table.name,
        icon: table.type === 'view' ? <Eye /> : <TableOfContents />,
        tooltip: table.type === 'view' ? `${table.name} (view, read-only)` : table.name,
        // Dragging a table onto Star asks about it; only offered while Star is shown.
        dragTable: starPrefs.visible ? table.name : undefined,
        onClick: () => selectTable(table.name),
      })),
    [tables, selectTable, starPrefs.visible],
  );

  const sidebarStats = (
    <div className="flex items-center gap-1.5 text-muted-foreground text-xs">
      <Table2 className="w-3.5 h-3.5" />
      <span>
        {tables.length} {tables.length === 1 ? 'table' : 'tables'}
        {conn.dialect !== 'sqlite' && conn.schemaFilter === 'all' && schemas.length > 1 ? ` in ${schemas.length} ${conn.dialect === 'mysql' ? 'databases' : 'schemas'}` : ''}
      </span>
    </div>
  );

  const schemaPicker = conn.dialect !== 'sqlite' && schemas.length > 1 && (
    <Select value={conn.schemaFilter} onValueChange={(value) => setSchemaFilter(conn.id, value)}>
      <SelectTrigger className="h-8 text-xs" aria-label="Schema">
        <Layers className="mr-1.5 h-3.5 w-3.5 text-muted-foreground" />
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">All {conn.dialect === 'mysql' ? 'databases' : 'schemas'}</SelectItem>
        {schemas.map((schema) => (
          <SelectItem key={schema} value={schema}>
            {schema}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  const newTableButton = !conn.dataFile && (
    <Button variant="outline" size="sm" className="h-8 w-full text-xs" onClick={startNewTable}>
      <Plus className="mr-1.5 h-3.5 w-3.5" /> New table
    </Button>
  );
  const sidebarToolbar =
    schemaPicker || newTableButton ? (
      <div className="space-y-2">
        {schemaPicker}
        {newTableButton}
      </div>
    ) : undefined;

  const modeSwitch = <ModeSwitch mode={mode} onChange={setMode} />;

  const title: Record<Tab, string> = {
    browse: 'Table editor',
    schema: 'Schema',
    query: 'SQL editor',
    vectors: 'Vector search',
    mock: 'Mock data generator',
  };
  // How to edit a cell, beside the title while a table's rows are on screen
  // and editable. Up here, not in the table's footer, where Star sits.
  const editHint = activeTab === 'browse' && mode === 'data' && !creating && !!selectedTable && !loadError && rowsEditable;

  return (
    <AppLayout
      activeTab={activeTab}
      onTabChange={(tab) => setActiveTab(tab as Tab)}
      isConnected
      connectionType={conn.dialect}
      databaseName={conn.name}
      hasPgVector={hasPgVector}
      // The guide, while the sample shop is the database on screen.
      sidebarPanel={isSampleConnection(conn) ? <SampleTour conn={conn} /> : undefined}
    >
      <div className="flex flex-col h-full overflow-hidden">
        <header className="h-12 border-b bg-background flex items-center justify-between px-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <h1 className="shrink-0 text-sm font-semibold">{title[activeTab]}</h1>
            {conn.dialect !== 'sqlite' && (
              <Badge variant="outline" className="text-xs font-normal max-w-[320px] truncate" title={conn.detail}>
                <Server className="w-3 h-3 mr-1 shrink-0" />
                <span className="truncate">{conn.detail}</span>
              </Badge>
            )}
            {hasPgVector && activeTab !== 'vectors' && (
              <Badge variant="secondary" className="text-xs font-normal">
                <Box className="w-3 h-3 mr-1" />
                pgvector
              </Badge>
            )}
            {editHint && (
              <span className="hidden min-w-0 truncate text-xs text-muted-foreground/70 md:block">
                Double-click a cell to edit · Enter saves · Esc cancels
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant={askOpen ? 'secondary' : 'ghost'}
              size="sm"
              onClick={() => (askOpen ? setAskOpen(false) : openAsk())}
              className="h-8"
              aria-pressed={askOpen}
              title="Ask questions about the data, answered in words"
            >
              <MessagesSquare className="w-4 h-4 mr-1.5" />
              Ask Star
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void handleRefresh()} className="h-8" title="Refresh" aria-label="Refresh">
              <RefreshCw className="w-4 h-4" />
            </Button>
            {/* A CSV or Excel file's copy takes no rows. */}
            {!conn.dataFile && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="sm" className="h-8">
                    <Upload className="w-4 h-4 mr-1.5" />
                    Import
                    <ChevronDown className="w-3.5 h-3.5 ml-1 opacity-60" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                  <DropdownMenuItem onClick={() => setImportTarget({ table: activeTab === 'browse' ? selectedTable || undefined : undefined })}>
                    <FileSpreadsheet className="w-4 h-4 mr-2" />
                    CSV file…
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setSqlFileOpen(true)}>
                    <FileCode2 className="w-4 h-4 mr-2" />
                    Run SQL file…
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <Button variant="outline" size="sm" onClick={() => setExportDialogOpen(true)} className="h-8">
              <Download className="w-4 h-4 mr-1.5" />
              Export
            </Button>
          </div>
        </header>

        <div className="flex-1 flex overflow-hidden">
          {activeTab === 'browse' && (
            <Sidebar
              title="Tables"
              collapsed={sidebarCollapsed}
              onToggleCollapse={toggleContentSidebar}
              items={sidebarItems}
              selectedId={creating ? '' : selectedTable}
              stats={sidebarStats}
              toolbar={sidebarToolbar}
              searchPlaceholder="Search tables"
              className="animate-fade-in"
            />
          )}

          <div className="flex-1 overflow-hidden">
            {activeTab === 'browse' &&
              (creating ? (
                <StructureEditor
                  key="new"
                  conn={conn}
                  table={null}
                  schema={creating.schema}
                  revision={dataVersion}
                  onSaved={handleStructureSaved}
                  onCancel={() => setCreating(null)}
                />
              ) : selectedTable && mode === 'structure' ? (
                <StructureEditor
                  key={selectedTable}
                  conn={conn}
                  table={selectedTable}
                  revision={dataVersion}
                  modeSwitch={modeSwitch}
                  onSaved={handleStructureSaved}
                  onSaveCopy={onSaveCopy}
                />
              ) : selectedTable ? (
                loading ? (
                  <div className="flex items-center justify-center h-full">
                    <div className="animate-spin h-8 w-8 border-2 border-primary border-t-transparent rounded-full" />
                  </div>
                ) : loadError ? (
                  <div className="flex items-center justify-center h-full p-6">
                    <div className="max-w-md text-center space-y-3">
                      <p className="text-sm font-medium">Could not load {selectedTable}</p>
                      <p className="text-xs text-muted-foreground whitespace-pre-wrap">{loadError}</p>
                      <Button size="sm" variant="outline" onClick={() => setDataVersion((v) => v + 1)}>
                        Try again
                      </Button>
                    </div>
                  </div>
                ) : (
                  <TableEditor
                    key={selectedTable}
                    conn={conn}
                    tableName={selectedTable}
                    page={tableData}
                    columnInfo={tableColumns}
                    foreignKeys={foreignKeys}
                    query={tableQuery}
                    onQueryChange={setTableQuery}
                    onUpdateRow={handleUpdateRow}
                    onInsertRow={handleInsertRow}
                    onDeleteRows={handleDeleteRows}
                    onNavigate={selectTable}
                    onImport={() => setImportTarget({ table: selectedTable })}
                    onSaveCopy={onSaveCopy}
                    insertRequest={insertRequest}
                    modeSwitch={modeSwitch}
                    onEditableChange={setRowsEditable}
                    vectorColumns={pg ? conn.vectorColumns : []}
                    onInspectVector={pg && hasPgVector ? handleInspectVector : undefined}
                    onFindSimilar={
                      pg && hasPgVector
                        ? (row) => {
                            setSimilarRowsSourceRow(row);
                            setSimilarRowsModalOpen(true);
                          }
                        : undefined
                    }
                  />
                )
              ) : (
                <div className="flex items-center justify-center h-full text-muted-foreground animate-fade-in">
                  <div className="text-center space-y-2">
                    <Table2 className="w-12 h-12 mx-auto text-muted-foreground/50" />
                    <p>{tables.length ? 'Select a table to view its data' : 'This database has no tables yet'}</p>
                    {!tables.length && !conn.dataFile && (
                      <>
                        <p className="text-xs">Make one here, write it in the SQL editor, or import a CSV.</p>
                        <Button size="sm" variant="outline" className="mt-2 h-8 text-xs" onClick={startNewTable}>
                          <Plus className="mr-1.5 h-3.5 w-3.5" /> New table
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              ))}

            {activeTab === 'schema' && (
              <SchemaVisualizer
                ref={schemaVisualizerRef}
                tables={tables}
                revision={dataVersion}
                getTableColumns={getTableColumns}
                getForeignKeys={getForeignKeys}
                getIndexes={getIndexes}
                isPostgres={conn.dialect === 'postgres'}
                onEditTable={(tableName) => selectTable(tableName)}
              />
            )}

            {/* Kept mounted: results, undo history and a running query survive a tab switch. */}
            <div className={activeTab === 'query' ? 'h-full' : 'hidden'}>
              <SqlEditor
                conn={conn}
                active={activeTab === 'query'}
                refreshTables={refreshAfterWrite}
                requestAiDialog={aiRequest}
                onAiDialogRequested={clearAiRequest}
              />
            </div>

            {activeTab === 'vectors' && pg && hasPgVector && (
              <SemanticSearch
                vectorColumns={conn.vectorColumns}
                findSimilarByRowId={(...args) => pg.findSimilarByRowId(...args)}
                findSimilarByVector={(...args) => pg.findSimilarByVector(...args)}
                getTableColumns={getColumnsForSearch}
                onInspectVector={handleInspectVector}
              />
            )}

            {activeTab === 'mock' && pg && hasPgVector && (
              <MockDataGenerator
                vectorColumns={conn.vectorColumns}
                getTableColumns={getColumnsForSearch}
                insertRow={async (table, values) => {
                  try {
                    const undo = new UndoCollector(conn);
                    const sql = await client.insertRow(table, values, undo);
                    auditGridWrite(conn, [sql], { ok: true, rows: 1 }, undo);
                    return true;
                  } catch (error) {
                    reportError('Row not inserted', error);
                    return false;
                  }
                }}
                onInsertComplete={() => void refreshAfterWrite()}
              />
            )}
          </div>

          <AskStarDock open={askOpen} conn={conn} onClose={() => setAskOpen(false)} focusRequest={askFocus} onSlide={tuckSidebars} />
        </div>

        <StatusBar conn={conn} tableCount={tables.length} onSaveCopy={onSaveCopy} />
      </div>

      {/* Star peeks over the status bar; clicking it opens Text to SQL. Hidden from Settings → Star. */}
      {starPrefs.visible && <Star onActivate={askStar} onAsk={askStarAbout} />}

      <ExportDialog
        open={exportDialogOpen}
        onOpenChange={setExportDialogOpen}
        conn={conn}
        mode={activeTab === 'schema' ? 'schema' : 'data'}
        initialTable={selectedTable}
        onExportSchema={handleSchemaExport}
      />

      <ImportDialog
        open={importTarget !== null}
        onOpenChange={(open) => !open && setImportTarget(null)}
        conn={conn}
        initialTable={importTarget?.table}
        onImported={(table) => {
          void refreshAfterWrite();
          selectTable(table);
        }}
      />

      {!conn.dataFile && <RunSqlFileDialog open={sqlFileOpen} onOpenChange={setSqlFileOpen} conn={conn} onRan={() => void refreshAfterWrite()} />}

      {pg && hasPgVector && (
        <VectorInspector
          isOpen={vectorInspectorOpen}
          onClose={() => setVectorInspectorOpen(false)}
          vectorValue={inspectedVector?.value}
          columnName={inspectedVector?.columnName || ''}
          rowId={inspectedVector?.rowId}
          tableName={inspectedVector?.tableName}
        />
      )}

      {pg && hasPgVector && (
        <SimilarRowsModal
          isOpen={similarRowsModalOpen}
          onClose={() => setSimilarRowsModalOpen(false)}
          sourceRow={similarRowsSourceRow}
          tableName={selectedTable}
          primaryKeyColumn={primaryKeyColumn}
          vectorColumns={conn.vectorColumns}
          findSimilarByRowId={(...args) => pg.findSimilarByRowId(...args)}
          onInspectVector={handleInspectVector}
        />
      )}
    </AppLayout>
  );
}

export default DatabaseView;
