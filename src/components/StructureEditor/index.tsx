// The Structure view: a table's columns, indexes and foreign keys, changed in
// place, or a new table made from nothing. The SQL it will run is shown as you
// edit. Save sends it through the same gate as the SQL editor: the approval
// dialog where the connection asks for one, the audit log, and one Undo for
// the whole change.
//
// The SQL itself comes from src/lib/db/structure.ts, which the self-test runs
// against SQLite, Postgres, MySQL and MariaDB.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Database, KeyRound, Loader2, Plus, RotateCcw, Save, Trash2, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ApprovalDialog } from '@/components/SqlEditor/ApprovalDialog';
import { toast } from '@/hooks/use-toast';
import { useSafetyPolicy } from '@/hooks/useSafetyPolicy';
import type { OpenConnection } from '@/lib/db/connections';
import {
  draftOf,
  fkActions,
  hasChanges,
  indexName,
  newColumn,
  newForeignKey,
  newIndex,
  newTableDraft,
  planStructure,
  renameColumnIn,
  StructureError,
  type ColumnDraft,
  type StructureContext,
  type StructurePlan,
  type TableDraft,
  type TableShape,
} from '@/lib/db/structure';
import { UndoCollector, unitUndoRefusal } from '@/lib/db/undoCapture';
import { mascot } from '@/lib/mascot';
import { auditableStatements, policyFor, ReadOnlyConnectionError, recordDecision } from '@/lib/queryGate';
import { classifyStatement, summarizeStatements, type StatementClassification } from '@/lib/sqlClassifier';
import { evaluateStatements, type GateDecision } from '@/lib/sqlPolicy';
import { quoteIdent } from '@/lib/types';
import { cn } from '@/lib/utils';

/** Where the table is once saved: its bare name and schema. */
export interface SavedTable {
  table: string;
  schema?: string;
}

interface StructureEditorProps {
  conn: OpenConnection;
  /** The table's key, or null to make a new one. */
  table: string | null;
  /** A new table goes in this schema, or the connection's default one. */
  schema?: string;
  /** Bumped when anything changed the database. */
  revision: number;
  /** The Data | Structure switch, shown beside the name. */
  modeSwitch?: ReactNode;
  /** Saved: where the table is now, or null once it was dropped. */
  onSaved: (saved: SavedTable | null) => void | Promise<void>;
  /** A new table was given up. */
  onCancel?: () => void;
  /** A file's read-only copy: write it to a new SQLite database to change it there. */
  onSaveCopy?: () => void;
}

const TYPES: Record<OpenConnection['dialect'], string[]> = {
  sqlite: ['INTEGER', 'TEXT', 'REAL', 'NUMERIC', 'BLOB', 'BOOLEAN', 'DATE', 'DATETIME'],
  postgres: ['text', 'varchar(255)', 'integer', 'bigint', 'smallint', 'numeric(10,2)', 'real', 'double precision', 'boolean', 'date', 'timestamp', 'timestamptz', 'uuid', 'jsonb', 'bytea'],
  mysql: ['varchar(255)', 'text', 'int', 'bigint', 'tinyint(1)', 'decimal(10,2)', 'double', 'boolean', 'date', 'datetime', 'timestamp', 'json', 'blob', 'char(36)'],
  mssql: ['nvarchar(255)', 'nvarchar(max)', 'varchar(255)', 'int', 'bigint', 'smallint', 'tinyint', 'bit', 'decimal(10,2)', 'money', 'float', 'date', 'datetime2', 'datetimeoffset', 'time', 'uniqueidentifier', 'varbinary(max)', 'xml'],
  oracle: ['VARCHAR2(255)', 'NVARCHAR2(255)', 'CLOB', 'NUMBER', 'NUMBER(10,2)', 'NUMBER(19)', 'BINARY_DOUBLE', 'DATE', 'TIMESTAMP', 'TIMESTAMP WITH TIME ZONE', 'CHAR(1)', 'RAW(16)', 'BLOB'],
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface Pending {
  decision: GateDecision;
  plan: StructurePlan;
  target: SavedTable | null;
  checking: boolean;
  noUndo: string | null;
}

interface IndexForm {
  columns: string[];
  unique: boolean;
  name: string;
}

interface KeyForm {
  column: string;
  refTable: string;
  refColumn: string;
  onDelete: string;
  onUpdate: string;
}

export default function StructureEditor({ conn, table, schema, revision, modeSwitch, onSaved, onCancel, onSaveCopy }: StructureEditorProps) {
  const client = conn.client;
  const dialect = conn.dialect;
  const info = table === null ? undefined : conn.tables.find((t) => t.name === table);

  const [shape, setShape] = useState<TableShape | null>(null);
  const [context, setContext] = useState<StructureContext | null>(null);
  const [draft, setDraft] = useState<TableDraft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Something else changed the table while there were edits here. */
  const [stale, setStale] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [saving, setSaving] = useState(false);
  const [indexForm, setIndexForm] = useState<IndexForm | null>(null);
  const [keyForm, setKeyForm] = useState<KeyForm | null>(null);
  const [refColumns, setRefColumns] = useState<Record<string, { name: string; pk: number }[]>>({});
  const checkGen = useRef(0);

  const { policy } = useSafetyPolicy();
  const readOnlyReason = conn.dataFile
    ? 'This is a read-only copy of a file. Save it as a SQLite database to change its tables.'
    : info?.type === 'view'
      ? 'A view has no structure of its own. Change it with CREATE OR REPLACE VIEW in the SQL editor.'
      : policy === 'read-only'
        ? 'This connection is read-only. Switch it out of read-only mode to change the table.'
        : null;
  const off = readOnlyReason !== null || saving;

  const load = useCallback(async () => {
    try {
      if (table === null) {
        setContext(await client.structureContext(null, schema));
        setShape(null);
        setDraft((d) => d ?? newTableDraft(dialect));
      } else {
        const loaded = await client.structureOf(table);
        setShape(loaded.shape);
        setContext(loaded.context);
        setDraft(draftOf(loaded.shape));
      }
      setStale(false);
      setLoadError(null);
    } catch (error) {
      setLoadError(message(error));
    }
  }, [client, table, schema, dialect]);

  const dirty = draft !== null && (table === null || (shape !== null && hasChanges(shape, draft, dialect)));
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const loaded = useRef(false);
  useEffect(() => {
    if (!loaded.current) {
      loaded.current = true;
      void load();
      return;
    }
    if (table === null) return;
    // Edits here were made against the table as it was: keep them, but do not save them over the change.
    if (dirtyRef.current) setStale(true);
    else void load();
  }, [revision, load, table]);

  const planned = useMemo((): { plan: StructurePlan | null; error: string | null } => {
    if (!draft || !context) return { plan: null, error: null };
    try {
      return { plan: planStructure(context, shape, draft), error: null };
    } catch (error) {
      return { plan: null, error: error instanceof StructureError ? error.message : message(error) };
    }
  }, [context, shape, draft]);

  const liveColumns = useMemo(() => (draft?.columns ?? []).filter((c) => !c.dropped && c.name.trim()).map((c) => c.name.trim()), [draft]);
  const otherTables = useMemo(() => conn.tables.filter((t) => t.type !== 'view').map((t) => t.name), [conn.tables]);

  // The columns of the table a new foreign key points at.
  const refTable = keyForm?.refTable ?? '';
  useEffect(() => {
    if (!refTable || refColumns[refTable]) return;
    let live = true;
    void client
      .getColumns(refTable)
      .then((columns) => {
        if (!live) return;
        setRefColumns((r) => ({ ...r, [refTable]: columns.map((c) => ({ name: c.name, pk: c.pk })) }));
        const pk = columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk)[0];
        setKeyForm((f) => (f && f.refTable === refTable && !f.refColumn ? { ...f, refColumn: pk?.name ?? '' } : f));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [client, refTable, refColumns]);

  // --- editing the draft ------------------------------------------------------

  const edit = (change: (d: TableDraft) => TableDraft) => setDraft((d) => (d ? change(d) : d));

  const updateColumn = (id: string, patch: Partial<ColumnDraft>) =>
    edit((d) => {
      const column = d.columns.find((c) => c.id === id);
      let next = { ...d, columns: d.columns.map((c) => (c.id === id ? { ...c, ...patch } : c)) };
      if (column && patch.name !== undefined && column.name !== patch.name) next = renameColumnIn(next, column.name, patch.name);
      return next;
    });

  const removeColumn = (column: ColumnDraft) =>
    edit((d) => {
      if (column.original !== null) return { ...d, columns: d.columns.map((c) => (c.id === column.id ? { ...c, dropped: !c.dropped } : c)) };
      return {
        ...d,
        columns: d.columns.filter((c) => c.id !== column.id),
        indexes: d.indexes
          .map((i) => (i.existing ? i : { ...i, columns: i.columns.filter((n) => n !== column.name) }))
          .filter((i) => i.existing || i.columns.length > 0),
        foreignKeys: d.foreignKeys.filter((k) => k.existing || !k.columns.includes(column.name)),
      };
    });

  const addColumn = () => edit((d) => ({ ...d, columns: [...d.columns, newColumn(dialect)] }));

  const addIndex = () => {
    if (!indexForm || indexForm.columns.length === 0 || !draft) return;
    const name = indexForm.name.trim() || indexName(draft.name.trim() || 'table', indexForm.columns, indexForm.unique);
    edit((d) => ({ ...d, indexes: [...d.indexes, { ...newIndex(d.name, indexForm.columns, indexForm.unique), name }] }));
    setIndexForm(null);
  };

  const addKey = () => {
    if (!keyForm || !keyForm.column || !keyForm.refTable || !keyForm.refColumn) return;
    const key = {
      ...newForeignKey(),
      columns: [keyForm.column],
      refTable: keyForm.refTable,
      refColumns: [keyForm.refColumn],
      onDelete: keyForm.onDelete,
      onUpdate: keyForm.onUpdate,
    };
    edit((d) => ({ ...d, foreignKeys: [...d.foreignKeys, key] }));
    setKeyForm(null);
  };

  const discard = () => {
    if (shape) setDraft(draftOf(shape));
    setIndexForm(null);
    setKeyForm(null);
  };

  // --- saving -----------------------------------------------------------------

  const connection = { label: conn.label, dialect };

  /**
   * Classified one statement at a time: a trigger's body holds semicolons, so
   * the script splitter would cut a rebuilt table's triggers apart.
   */
  const classify = (plan: StructurePlan): StatementClassification[] =>
    plan.statements.map((sql) => {
      const statement = classifyStatement(sql, dialect);
      if (sql !== plan.replacing) return statement;
      return { ...statement, kind: 'ddl', unbounded: false, reason: 'replaces the table with the copy made above, rows and all' };
    });

  const apply = async (decision: GateDecision, plan: StructurePlan, target: SavedTable | null, how: 'approved' | 'allowed') => {
    setSaving(true);
    const undo = new UndoCollector(conn);
    const statements = auditableStatements(decision.statements, 'user', decision.appliedPolicy);
    const started = performance.now();
    const base = { statements, decision: how, provenance: 'user' as const, policy: decision.appliedPolicy, connection };
    try {
      await client.applyStructure(plan.statements, undo);
      void recordDecision({ ...base, outcome: 'ok', durationMs: Math.round(performance.now() - started), undo: undo.notesFor(statements) });
      if (plan.checkForeignKeys && target) {
        const broken = await client.query(`PRAGMA foreign_key_check(${quoteIdent(target.table)})`).catch(() => null);
        const count = broken?.rows.length ?? 0;
        if (count > 0) {
          toast({
            title: 'Some rows break the new foreign key',
            description: `${count.toLocaleString()} ${count === 1 ? 'row points' : 'rows point'} at a row that is not there. SQLite keeps them as they are: fix them, or undo the change.`,
            variant: 'destructive',
          });
        }
      }
      // With an Undo record, the Undo toast says it is done.
      if (!undo.noteFor(plan.statements[plan.statements.length - 1])?.link) {
        toast({ title: target ? (table === null ? 'Table created' : 'Table saved') : 'Table dropped', description: target?.table ?? table ?? undefined });
      }
      const renamed = table !== null && target !== null && target.table !== shape?.name;
      if (target && table !== null && !renamed) await load();
      await onSaved(target);
    } catch (error) {
      const text = message(error);
      void recordDecision({ ...base, outcome: 'error', error: text, durationMs: Math.round(performance.now() - started) });
      if (error instanceof ReadOnlyConnectionError) mascot.gesture('refuse');
      toast({ title: target === null ? 'Table not dropped' : 'Table not changed', description: text, variant: 'destructive' });
    } finally {
      setSaving(false);
    }
  };

  const submit = async (plan: StructurePlan, target: SavedTable | null) => {
    if (plan.statements.length === 0) return;
    const statements = classify(plan);
    const decision = evaluateStatements(summarizeStatements(statements), policyFor(conn.id), 'user', conn.dataFile);
    if (decision.action === 'block') {
      mascot.gesture('refuse');
      toast({ title: 'Blocked by connection policy', description: decision.reason, variant: 'destructive' });
      void recordDecision({
        statements: auditableStatements(decision.statements, 'user', decision.appliedPolicy),
        decision: 'blocked',
        outcome: 'not-run',
        provenance: 'user',
        policy: decision.appliedPolicy,
        error: decision.reason,
        connection,
      });
      return;
    }
    if (decision.action === 'allow') {
      await apply(decision, plan, target, 'allowed');
      return;
    }
    const gen = ++checkGen.current;
    setPending({ decision, plan, target, checking: true, noUndo: null });
    const noUndo = await unitUndoRefusal(conn, statements).catch(() => null);
    if (gen === checkGen.current) setPending((p) => p && { ...p, checking: false, noUndo });
  };

  const save = () => {
    if (!planned.plan || !draft) return;
    void submit(planned.plan, { table: draft.name.trim(), schema: table === null ? schema : info?.schema });
  };

  const dropTable = () => {
    if (table === null) return;
    void submit({ statements: [`DROP TABLE ${client.qualified(table)}`], notes: [], checkForeignKeys: false }, null);
  };

  const approve = async () => {
    const p = pending;
    if (!p) return;
    checkGen.current += 1;
    setPending(null);
    await apply(p.decision, p.plan, p.target, 'approved');
  };

  const decline = () => {
    const p = pending;
    checkGen.current += 1;
    setPending(null);
    if (!p) return;
    void recordDecision({
      statements: auditableStatements(p.decision.statements, 'user', p.decision.appliedPolicy),
      decision: 'declined',
      outcome: 'not-run',
      provenance: 'user',
      policy: p.decision.appliedPolicy,
      connection,
    });
  };

  // --- view -------------------------------------------------------------------

  if (loadError) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="max-w-md space-y-3 text-center">
          <p className="text-sm font-medium">Could not read the structure of {table}</p>
          <p className="whitespace-pre-wrap text-xs text-muted-foreground">{loadError}</p>
          <Button size="sm" variant="outline" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      </div>
    );
  }

  if (!draft || !context) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  const isNew = table === null;
  const plan = planned.plan;
  const canSave = !off && !stale && dirty && plan !== null && plan.statements.length > 0;
  const columnGrid = 'grid grid-cols-[minmax(140px,1.3fr)_minmax(130px,1fr)_48px_minmax(120px,1fr)_96px_32px] items-center gap-2';

  return (
    <div className="flex h-full flex-col animate-fade-in">
      <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b bg-background px-4">
        <div className="flex min-w-0 items-center gap-2">
          <Database strokeWidth={1.5} className="h-4 w-4 shrink-0 text-muted-foreground" />
          <h1 className="truncate text-sm font-medium">{isNew ? 'New table' : table}</h1>
          {readOnlyReason && <span className="shrink-0 text-xs text-muted-foreground">read-only</span>}
          {modeSwitch}
        </div>
        <div className="flex items-center gap-2">
          {!isNew && readOnlyReason === null && (
            <Button variant="outline" size="sm" className="h-8 text-xs text-destructive hover:text-destructive" onClick={dropTable} disabled={off}>
              <Trash2 className="mr-1.5 h-3.5 w-3.5" /> Drop table
            </Button>
          )}
          {isNew ? (
            <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={onCancel} disabled={saving}>
              Cancel
            </Button>
          ) : (
            dirty && (
              <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={discard} disabled={saving}>
                Discard
              </Button>
            )
          )}
          {readOnlyReason === null && (
            <Button size="sm" className="h-8 text-xs" onClick={save} disabled={!canSave}>
              {saving && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              {isNew ? 'Create table' : 'Save'}
            </Button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-auto">
        <div className="mx-auto max-w-5xl space-y-6 p-4">
          {readOnlyReason &&
            (conn.dataFile && onSaveCopy ? (
              <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                <span>{readOnlyReason}</span>
                <Button size="sm" variant="outline" className="h-7 shrink-0 text-xs text-foreground" onClick={onSaveCopy}>
                  <Save className="mr-1.5 h-3.5 w-3.5" /> Save as SQLite database…
                </Button>
              </div>
            ) : (
              <p className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">{readOnlyReason}</p>
            ))}
          {stale && (
            <div className="flex items-center justify-between gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
              <span>The table changed since you started editing. Reload it to go on; the edits here are discarded.</span>
              <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => void load()}>
                Reload
              </Button>
            </div>
          )}

          <section className="space-y-1.5">
            <Label htmlFor="structure-table-name" className="text-xs">
              Table name
            </Label>
            <div className="flex items-center gap-2">
              <Input
                id="structure-table-name"
                value={draft.name}
                onChange={(e) => edit((d) => ({ ...d, name: e.target.value }))}
                disabled={off}
                autoFocus={isNew}
                spellCheck={false}
                className="h-8 max-w-sm font-mono text-xs"
              />
              {dialect !== 'sqlite' && (isNew ? schema : info?.schema) && (
                <span className="text-xs text-muted-foreground">
                  in {dialect === 'mysql' ? 'database' : 'schema'} {isNew ? schema : info?.schema}
                </span>
              )}
            </div>
          </section>

          <section className="rounded-md border">
            <div className="flex items-center justify-between px-3 py-2">
              <h2 className="text-xs font-semibold">Columns</h2>
              {readOnlyReason === null && (
                <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={addColumn} disabled={off}>
                  <Plus className="mr-1 h-3.5 w-3.5" /> Add column
                </Button>
              )}
            </div>
            <div className={cn(columnGrid, 'border-t bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground')}>
              <span>Name</span>
              <span>Type</span>
              <span className="text-center">NULL</span>
              <span>Default</span>
              <span>Key</span>
              <span />
            </div>
            {draft.columns.map((column) => {
              const existing = column.original !== null;
              // What the database fills in keeps its type; computed columns keep everything but the name.
              const fixedType = existing && column.generated;
              const fixedRest = existing && column.generated && (column.computed || dialect !== 'sqlite');
              const keys = draft.columns.filter((c) => !c.dropped && c.primaryKey).length;
              return (
                <div key={column.id} className={cn(columnGrid, 'border-t px-3 py-1.5', column.dropped && 'bg-destructive/5')}>
                  <Input
                    value={column.name}
                    onChange={(e) => updateColumn(column.id, { name: e.target.value })}
                    disabled={off || column.dropped}
                    spellCheck={false}
                    placeholder="name"
                    aria-label="Column name"
                    className={cn('h-7 font-mono text-xs', column.dropped && 'line-through')}
                  />
                  <Input
                    value={column.type}
                    onChange={(e) => updateColumn(column.id, { type: e.target.value })}
                    disabled={off || column.dropped || fixedType}
                    list={`structure-types-${dialect}`}
                    spellCheck={false}
                    aria-label={`Type of ${column.name || 'the new column'}`}
                    className="h-7 font-mono text-xs"
                  />
                  <div className="flex justify-center">
                    <Checkbox
                      checked={column.nullable && !column.primaryKey}
                      onCheckedChange={(value) => updateColumn(column.id, { nullable: value === true })}
                      disabled={off || column.dropped || fixedRest || column.primaryKey}
                      aria-label={`${column.name || 'The new column'} allows NULL`}
                    />
                  </div>
                  <Input
                    value={column.defaultValue}
                    onChange={(e) => updateColumn(column.id, { defaultValue: e.target.value })}
                    disabled={off || column.dropped || fixedRest}
                    placeholder={column.computed ? 'computed' : 'none'}
                    title="SQL, as it would follow DEFAULT: 'text' in quotes, 0, CURRENT_TIMESTAMP"
                    spellCheck={false}
                    aria-label={`Default of ${column.name || 'the new column'}`}
                    className="h-7 font-mono text-xs"
                  />
                  <div className="flex min-w-0 items-center gap-1.5 text-[11px]">
                    {isNew ? (
                      <>
                        <Checkbox
                          checked={column.primaryKey}
                          onCheckedChange={(value) => updateColumn(column.id, { primaryKey: value === true, autoIncrement: value === true ? column.autoIncrement : false })}
                          disabled={off}
                          aria-label={`${column.name || 'The new column'} is the primary key`}
                        />
                        {column.primaryKey && keys === 1 && (
                          <label className="flex items-center gap-1 text-muted-foreground" title="The database numbers new rows itself">
                            <Checkbox
                              checked={column.autoIncrement === true}
                              onCheckedChange={(value) => updateColumn(column.id, { autoIncrement: value === true })}
                              disabled={off}
                            />
                            auto
                          </label>
                        )}
                      </>
                    ) : (
                      <>
                        {column.primaryKey && <KeyRound className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-label="Primary key" />}
                        {column.computed ? (
                          <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                            computed
                          </Badge>
                        ) : (
                          column.generated && (
                            <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                              auto
                            </Badge>
                          )
                        )}
                        {!existing && (
                          <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal">
                            new
                          </Badge>
                        )}
                      </>
                    )}
                  </div>
                  {readOnlyReason === null ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 w-7 p-0"
                      onClick={() => removeColumn(column)}
                      disabled={off}
                      title={!existing ? 'Remove' : column.dropped ? 'Keep the column' : 'Drop the column'}
                      aria-label={!existing ? 'Remove' : column.dropped ? 'Keep the column' : 'Drop the column'}
                    >
                      {!existing ? <X className="h-3.5 w-3.5" /> : column.dropped ? <RotateCcw className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
                    </Button>
                  ) : (
                    <span />
                  )}
                </div>
              );
            })}
            <datalist id={`structure-types-${dialect}`}>
              {TYPES[dialect].map((type) => (
                <option key={type} value={type} />
              ))}
            </datalist>
          </section>

          <section className="rounded-md border">
            <div className="flex items-center justify-between px-3 py-2">
              <h2 className="text-xs font-semibold">Indexes</h2>
              {readOnlyReason === null && !indexForm && (
                <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setIndexForm({ columns: [], unique: false, name: '' })} disabled={off || liveColumns.length === 0}>
                  <Plus className="mr-1 h-3.5 w-3.5" /> Add index
                </Button>
              )}
            </div>
            {draft.indexes.length === 0 && !indexForm && <p className="border-t px-3 py-2 text-xs text-muted-foreground">No indexes.</p>}
            {draft.indexes.map((index) => {
              const droppable = index.origin !== 'primary' && !(dialect === 'sqlite' && index.origin === 'unique');
              return (
                <div key={index.id} className={cn('flex items-center gap-2 border-t px-3 py-1.5 text-xs', index.dropped && 'bg-destructive/5')}>
                  <span className={cn('font-mono', index.dropped && 'text-muted-foreground line-through')}>{index.name}</span>
                  <span className="truncate font-mono text-muted-foreground">({index.columns.join(', ')})</span>
                  {index.origin === 'primary' ? (
                    <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                      primary key
                    </Badge>
                  ) : (
                    index.unique && (
                      <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                        unique
                      </Badge>
                    )
                  )}
                  {!index.existing && (
                    <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal">
                      new
                    </Badge>
                  )}
                  <span className="flex-1" />
                  {readOnlyReason === null && (!index.existing || droppable) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 w-7 p-0"
                      disabled={off}
                      onClick={() =>
                        edit((d) => ({
                          ...d,
                          indexes: index.existing ? d.indexes.map((i) => (i.id === index.id ? { ...i, dropped: !i.dropped } : i)) : d.indexes.filter((i) => i.id !== index.id),
                        }))
                      }
                      title={!index.existing ? 'Remove' : index.dropped ? 'Keep the index' : 'Drop the index'}
                      aria-label={!index.existing ? 'Remove' : index.dropped ? 'Keep the index' : 'Drop the index'}
                    >
                      {!index.existing ? <X className="h-3.5 w-3.5" /> : index.dropped ? <RotateCcw className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
                    </Button>
                  )}
                </div>
              );
            })}
            {indexForm && (
              <div className="space-y-2 border-t bg-muted/20 px-3 py-2.5">
                <p className="text-[11px] text-muted-foreground">Columns, in order:</p>
                <div className="flex flex-wrap gap-1">
                  {liveColumns.map((name) => {
                    const at = indexForm.columns.indexOf(name);
                    return (
                      <button
                        key={name}
                        type="button"
                        onClick={() => setIndexForm({ ...indexForm, columns: at >= 0 ? indexForm.columns.filter((c) => c !== name) : [...indexForm.columns, name] })}
                        className={cn('rounded border px-2 py-0.5 font-mono text-[11px]', at >= 0 ? 'border-primary bg-primary text-primary-foreground' : 'hover:bg-muted')}
                      >
                        {at >= 0 ? `${at + 1}. ` : ''}
                        {name}
                      </button>
                    );
                  })}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    value={indexForm.name}
                    onChange={(e) => setIndexForm({ ...indexForm, name: e.target.value })}
                    placeholder={indexName(draft.name.trim() || 'table', indexForm.columns, indexForm.unique)}
                    spellCheck={false}
                    aria-label="Index name"
                    className="h-7 max-w-xs font-mono text-xs"
                  />
                  <label className="flex items-center gap-1.5 text-xs">
                    <Checkbox checked={indexForm.unique} onCheckedChange={(value) => setIndexForm({ ...indexForm, unique: value === true })} />
                    Unique
                  </label>
                  <Button size="sm" className="h-7 text-xs" onClick={addIndex} disabled={indexForm.columns.length === 0}>
                    Add
                  </Button>
                  <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setIndexForm(null)}>
                    Cancel
                  </Button>
                </div>
              </div>
            )}
          </section>

          <section className="rounded-md border">
            <div className="flex items-center justify-between px-3 py-2">
              <h2 className="text-xs font-semibold">Foreign keys</h2>
              {readOnlyReason === null && !keyForm && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => setKeyForm({ column: liveColumns[0] ?? '', refTable: '', refColumn: '', onDelete: 'NO ACTION', onUpdate: 'NO ACTION' })}
                  disabled={off || liveColumns.length === 0 || otherTables.length === 0}
                >
                  <Plus className="mr-1 h-3.5 w-3.5" /> Add foreign key
                </Button>
              )}
            </div>
            {draft.foreignKeys.length === 0 && !keyForm && <p className="border-t px-3 py-2 text-xs text-muted-foreground">No foreign keys.</p>}
            {draft.foreignKeys.map((key) => (
              <div key={key.id} className={cn('flex items-center gap-2 border-t px-3 py-1.5 text-xs', key.dropped && 'bg-destructive/5')}>
                <span className={cn('truncate font-mono', key.dropped && 'text-muted-foreground line-through')}>
                  {key.columns.join(', ')} → {key.refTable} ({key.refColumns.join(', ')})
                </span>
                {key.onDelete !== 'NO ACTION' && <span className="shrink-0 text-[11px] text-muted-foreground">ON DELETE {key.onDelete}</span>}
                {key.onUpdate !== 'NO ACTION' && <span className="shrink-0 text-[11px] text-muted-foreground">ON UPDATE {key.onUpdate}</span>}
                {!key.existing && (
                  <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal">
                    new
                  </Badge>
                )}
                <span className="flex-1" />
                {readOnlyReason === null && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 w-7 p-0"
                    disabled={off}
                    onClick={() =>
                      edit((d) => ({
                        ...d,
                        foreignKeys: key.existing ? d.foreignKeys.map((k) => (k.id === key.id ? { ...k, dropped: !k.dropped } : k)) : d.foreignKeys.filter((k) => k.id !== key.id),
                      }))
                    }
                    title={!key.existing ? 'Remove' : key.dropped ? 'Keep the foreign key' : 'Drop the foreign key'}
                    aria-label={!key.existing ? 'Remove' : key.dropped ? 'Keep the foreign key' : 'Drop the foreign key'}
                  >
                    {!key.existing ? <X className="h-3.5 w-3.5" /> : key.dropped ? <RotateCcw className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
                  </Button>
                )}
              </div>
            ))}
            {keyForm && (
              <div className="flex flex-wrap items-center gap-2 border-t bg-muted/20 px-3 py-2.5 text-xs">
                <Select value={keyForm.column || undefined} onValueChange={(column) => setKeyForm({ ...keyForm, column })}>
                  <SelectTrigger className="h-7 w-40 font-mono text-xs" aria-label="Column">
                    <SelectValue placeholder="Column" />
                  </SelectTrigger>
                  <SelectContent>
                    {liveColumns.map((name) => (
                      <SelectItem key={name} value={name} className="font-mono text-xs">
                        {name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <span className="text-muted-foreground">points at</span>
                <Select value={keyForm.refTable || undefined} onValueChange={(name) => setKeyForm({ ...keyForm, refTable: name, refColumn: '' })}>
                  <SelectTrigger className="h-7 w-44 font-mono text-xs" aria-label="Table it points at">
                    <SelectValue placeholder="Table" />
                  </SelectTrigger>
                  <SelectContent>
                    {otherTables.map((name) => (
                      <SelectItem key={name} value={name} className="font-mono text-xs">
                        {name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={keyForm.refColumn || undefined} onValueChange={(refColumn) => setKeyForm({ ...keyForm, refColumn })} disabled={!keyForm.refTable}>
                  <SelectTrigger className="h-7 w-40 font-mono text-xs" aria-label="Column it points at">
                    <SelectValue placeholder="Column" />
                  </SelectTrigger>
                  <SelectContent>
                    {(refColumns[keyForm.refTable] ?? []).map((c) => (
                      <SelectItem key={c.name} value={c.name} className="font-mono text-xs">
                        {c.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={keyForm.onDelete} onValueChange={(onDelete) => setKeyForm({ ...keyForm, onDelete })}>
                  <SelectTrigger className="h-7 w-44 text-xs" aria-label="On delete">
                    <span className="truncate">On delete: {keyForm.onDelete.toLowerCase()}</span>
                  </SelectTrigger>
                  <SelectContent>
                    {fkActions(dialect, 'delete').map((action) => (
                      <SelectItem key={action} value={action} className="text-xs">
                        {action}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {/* Oracle does nothing on an update, so there is nothing to choose. */}
                {fkActions(dialect, 'update').length > 1 && (
                  <Select value={keyForm.onUpdate} onValueChange={(onUpdate) => setKeyForm({ ...keyForm, onUpdate })}>
                    <SelectTrigger className="h-7 w-44 text-xs" aria-label="On update">
                      <span className="truncate">On update: {keyForm.onUpdate.toLowerCase()}</span>
                    </SelectTrigger>
                    <SelectContent>
                      {fkActions(dialect, 'update').map((action) => (
                        <SelectItem key={action} value={action} className="text-xs">
                          {action}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                <Button size="sm" className="h-7 text-xs" onClick={addKey} disabled={!keyForm.column || !keyForm.refTable || !keyForm.refColumn}>
                  Add
                </Button>
                <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setKeyForm(null)}>
                  Cancel
                </Button>
              </div>
            )}
          </section>

          {readOnlyReason === null && (
            <section className="space-y-2">
              <h2 className="text-xs font-semibold">SQL</h2>
              {planned.error ? (
                <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">{planned.error}</p>
              ) : plan && plan.statements.length > 0 ? (
                <>
                  <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-md border bg-muted/40 px-3 py-2 font-mono text-[11px]">
                    {plan.statements.map((s) => `${s};`).join('\n\n')}
                  </pre>
                  {plan.notes.length > 0 && (
                    <ul className="space-y-1 text-xs text-muted-foreground">
                      {plan.notes.map((note) => (
                        <li key={note}>{note}</li>
                      ))}
                    </ul>
                  )}
                </>
              ) : (
                <p className="text-xs text-muted-foreground">No changes yet. Edit the table above and the SQL appears here.</p>
              )}
            </section>
          )}
        </div>
      </div>

      <ApprovalDialog
        open={pending !== null}
        decision={pending?.decision ?? null}
        previews={[]}
        isPreviewing={pending?.checking ?? false}
        noUndo={pending?.noUndo}
        notes={pending?.plan.notes}
        isRunning={saving}
        onCancel={decline}
        onApprove={() => void approve()}
      />
    </div>
  );
}
