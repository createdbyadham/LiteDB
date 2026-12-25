import { useEffect, useMemo, useRef, useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { readTextFile, stat } from '@tauri-apps/plugin-fs';
import { AlertTriangle, FileCode2, Loader2, ShieldAlert } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { toast } from '@/hooks/use-toast';
import { emitAppCommand } from '@/lib/commands';
import { mascot } from '@/lib/mascot';
import { evaluateScript, type GateDecision } from '@/lib/sqlPolicy';
import type { StatementKind } from '@/lib/sqlClassifier';
import { DIALECT_NAMES } from '@/lib/sqlDialect';
import { activePolicy, auditableStatements, recordDecision, ReadOnlyConnectionError } from '@/lib/queryGate';
import { dbCancel, newQueryId, type RunError } from '@/lib/db/native';
import { countsRows, statementOutcomes } from '@/lib/db/runWithUndo';
import { refreshConnectionTables, type OpenConnection } from '@/lib/db/connections';
import { fileName } from '@/lib/db/savedConnections';
import {
  describeSqlFile,
  formatBytes,
  lineAt,
  planSqlFile,
  SQL_FILE_EDITOR_MAX_CHARS,
  SQL_FILE_MAX_BYTES,
  type SqlFilePlan,
} from '@/lib/sqlFile';

interface RunSqlFileDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conn: OpenConnection;
  /** Something ran and stayed: the tables and rows on screen are out of date. */
  onRan: () => void;
}

interface Loaded {
  path: string;
  text: string;
  bytes: number;
  decision: GateDecision;
  plan: SqlFilePlan;
}

interface Failure {
  /** Index into the plan's statements, or null when it never got that far. */
  statement: number | null;
  message: string;
  cancelled: boolean;
  /** What stayed in the database, in a sentence. */
  kept: string;
}

const KIND_STYLE: Record<StatementKind, string> = {
  read: 'bg-muted text-muted-foreground',
  session: 'bg-muted text-muted-foreground',
  ddl: 'bg-secondary text-foreground',
  write: 'bg-warning/15 text-warning',
  destructive: 'bg-destructive/15 text-destructive',
  unknown: 'bg-destructive/15 text-destructive',
};

const NO_UNDO = 'Statements from a file run in one go, without saving each step for Undo.';

/** `schema`.`table`, "table" or [table] without its quotes, as the editor's approval asks for it. */
function unquoteName(name: string): string {
  return name
    .split('.')
    .map((part) => part.trim().replace(/^`(.*)`$|^"(.*)"$|^\[(.*)\]$/s, (_, a, b, c) => a ?? b ?? c))
    .join('.');
}

function tablesLine(tables: string[]): string {
  if (tables.length <= 4) return tables.join(', ');
  return `${tables.slice(0, 3).join(', ')} and ${tables.length - 3} more`;
}

/** The running clock: 0s, 12s, 1m 5s. */
function elapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** How long a finished run took, in words. */
function took(ms: number): string {
  if (ms < 1000) return 'under a second';
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} seconds`;
  return elapsed(ms);
}

/**
 * Run SQL file: a .sql file, a dump or a seed script, run on the open
 * database. The gate classifies every statement and decides, as it does for
 * the editor: a read-only connection refuses it, a write asks first, and a
 * statement that destroys data without a bound asks for the table's name to
 * be typed. Then it all runs in one transaction, and the audit log gets every
 * statement, as from the editor.
 *
 * It does not go through the editor, which shows each statement whole: a
 * dump's are thousands of rows long. A file small enough to read can open in
 * a tab instead, to run there with Undo.
 */
export function RunSqlFileDialog({ open, onOpenChange, conn, onRan }: RunSqlFileDialogProps) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [reading, setReading] = useState<string | null>(null);
  const [running, setRunning] = useState<{ queryId: string; startedAt: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [failure, setFailure] = useState<Failure | null>(null);
  const [typed, setTyped] = useState('');
  /** A file whose approval was shown and has not been answered, for a 'declined' entry if it is closed. */
  const unanswered = useRef<Loaded | null>(null);

  const decision = loaded?.decision ?? null;
  const plan = loaded?.plan ?? null;
  const groups = useMemo(() => (plan ? describeSqlFile(plan.statements) : []), [plan]);
  const blocked = decision?.action === 'block';
  const destructive = decision?.kind === 'destructive';
  const reviewing = !!loaded && !failure && !blocked;

  useEffect(() => {
    if (open) return;
    setLoaded(null);
    setReading(null);
    setFailure(null);
    setTyped('');
  }, [open]);

  // Star hops onto the approval and braces for a destructive one, as on the editor's.
  useEffect(() => (open && (reviewing || !!running) ? mascot.perchOn('approval') : undefined), [open, reviewing, running]);
  useEffect(() => (open && reviewing && destructive ? mascot.brace() : undefined), [open, reviewing, destructive]);

  useEffect(() => {
    if (!running) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    // Still running after two seconds: Star waits, as it does for the editor.
    const slow = setTimeout(() => mascot.setWaiting(true), 2000);
    return () => {
      clearInterval(tick);
      clearTimeout(slow);
      mascot.setWaiting(false);
    };
  }, [running]);

  const decline = () => {
    const pending = unanswered.current;
    unanswered.current = null;
    if (!pending) return;
    void recordDecision({
      statements: auditableStatements(pending.plan.statements, 'user', pending.decision.appliedPolicy),
      decision: 'declined',
      outcome: 'not-run',
      provenance: 'user',
      policy: pending.decision.appliedPolicy,
      connection: { label: conn.label, dialect: conn.dialect },
    });
  };

  const close = () => {
    if (running) return;
    if (reviewing) mascot.gesture('shake');
    decline();
    onOpenChange(false);
  };

  const chooseFile = async () => {
    let path: string | null = null;
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: 'SQL', extensions: ['sql'] }, { name: 'All files', extensions: ['*'] }],
      });
      if (typeof picked !== 'string') return;
      // Another file instead of the one on show: that one was turned down.
      decline();
      path = picked;
      setReading(fileName(path));
      setFailure(null);
      setTyped('');
      const size = await stat(path).then((info) => info.size, () => null);
      if (size !== null && size > SQL_FILE_MAX_BYTES) {
        throw new Error(
          `${fileName(path)} is ${formatBytes(size)}, more than the ${formatBytes(SQL_FILE_MAX_BYTES)} LiteDB reads. Run it with the database's own tool, such as psql, mysql or sqlite3, which streams it.`,
        );
      }
      const text = await readTextFile(path);
      // Let "Reading…" paint before the classifier takes the thread.
      await new Promise((resolve) => setTimeout(resolve, 30));
      const gate = evaluateScript(text, activePolicy(), 'user', conn.dataFile, conn.dialect);
      if (gate.statements.length === 0) throw new Error(`${fileName(path)} holds no SQL statements.`);
      const next: Loaded = { path, text, bytes: size ?? text.length, decision: gate, plan: planSqlFile(text, gate.statements, conn.dialect) };
      setLoaded(next);
      if (gate.action === 'block') {
        mascot.gesture('refuse');
        void recordDecision({
          statements: auditableStatements(next.plan.statements, 'user', gate.appliedPolicy),
          decision: 'blocked',
          outcome: 'not-run',
          provenance: 'user',
          policy: gate.appliedPolicy,
          error: gate.reason,
          connection: { label: conn.label, dialect: conn.dialect },
        });
      } else if (gate.action === 'confirm') {
        unanswered.current = next;
      }
    } catch (error) {
      setLoaded(null);
      toast({
        title: path ? 'Could not read the file' : 'Could not open the file picker',
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    } finally {
      setReading(null);
    }
  };

  /** What stayed after a failure at statement `index`, in a sentence. */
  const keptAfter = (index: number, rolledBack: boolean): string => {
    if (!plan || plan.transaction) return 'Nothing from the file was kept.';
    if (index === 0) return 'Nothing ran before it.';
    if (plan.asWritten === 'transactions' && rolledBack) return 'The transaction it had open was rolled back. What the file committed before that stays.';
    return 'The statements before it ran, and stay.';
  };

  const run = async () => {
    if (!loaded || !plan || !decision || blocked) return;
    const answered = decision.action === 'confirm';
    unanswered.current = null;
    mascot.gesture('nod');
    const queryId = newQueryId();
    const startedAt = Date.now();
    setNow(startedAt);
    setRunning({ queryId, startedAt });
    const name = fileName(loaded.path);
    const audit = auditableStatements(plan.statements, 'user', decision.appliedPolicy);
    try {
      const response = await conn.client.execute(
        plan.statements.map((s) => s.sql),
        { queryId, transaction: plan.transaction, continueOnError: false, maxRows: 1 },
      );
      // A file run as written that failed inside a transaction of its own.
      // Postgres and MySQL roll that back before the connection goes back to
      // the pool; SQLite has the one connection, still in it.
      if (response.inTransaction && !plan.transaction) {
        await conn.client.run(['ROLLBACK']).catch(() => undefined);
        response.inTransaction = false;
        response.rolledBack = true;
      }
      const outcomes = statementOutcomes(plan.statements, response);
      void recordDecision({
        statements: audit,
        decision: answered ? 'approved' : 'allowed',
        outcome: response.errors.length === 0 ? 'ok' : 'error',
        provenance: 'user',
        policy: decision.appliedPolicy,
        error: response.errors[0]?.message ?? null,
        durationMs: Date.now() - startedAt,
        connection: { label: conn.label, dialect: conn.dialect },
        perStatement: new Map(
          plan.statements.map((s, i) => [s, { outcome: outcomes[i].outcome, error: outcomes[i].error, actualRows: outcomes[i].rows, estimatedRows: null }]),
        ),
        undo: new Map(audit.map((s) => [s, { link: null, reason: NO_UNDO }])),
      });

      // Even a run rolled back can leave something: MySQL commits DDL as it
      // goes, and a file with transactions of its own commits them.
      if (plan.statements.some((s) => s.kind !== 'read')) {
        await refreshConnectionTables(conn.id).catch(() => undefined);
        onRan();
      }

      if (response.errors.length > 0) {
        const error: RunError = response.errors[0];
        setFailure({
          statement: error.statement,
          message: error.message,
          cancelled: error.cancelled,
          kept: keptAfter(error.statement, response.rolledBack),
        });
        if (error.cancelled) mascot.gesture('rollback');
        else mascot.setMood('error', 1600);
        return;
      }

      const rows = response.results.reduce((n, r) => (countsRows(plan.statements[r.statement]) ? n + r.rowsAffected : n), 0);
      const count = plan.statements.length;
      toast({
        title: `Ran ${name}`,
        description: `${count.toLocaleString()} ${count === 1 ? 'statement' : 'statements'}${rows > 0 ? `, ${rows.toLocaleString()} ${rows === 1 ? 'row' : 'rows'} added or changed` : ''}, in ${took(Date.now() - startedAt)}.`,
      });
      mascot.setMood('happy', 1200);
      onOpenChange(false);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setFailure({ statement: null, message, cancelled: false, kept: 'Nothing ran.' });
      void recordDecision({
        statements: audit,
        decision: answered ? 'approved' : 'allowed',
        outcome: 'error',
        provenance: 'user',
        policy: decision.appliedPolicy,
        error: message,
        connection: { label: conn.label, dialect: conn.dialect },
      });
      if (error instanceof ReadOnlyConnectionError) mascot.gesture('refuse');
      else mascot.setMood('error', 1600);
    } finally {
      setRunning(null);
    }
  };

  const stop = () => {
    if (running) void dbCancel(running.queryId);
  };

  const openInEditor = () => {
    if (!loaded) return;
    // Nothing ran, and nothing was declined: the editor's own approval will ask.
    unanswered.current = null;
    emitAppCommand({ type: 'switchTab', tab: 'query' });
    emitAppCommand({ type: 'newQueryTab', sql: loaded.text });
    onOpenChange(false);
  };

  // The word to type for a statement that destroys data: as the editor's approval has it.
  const written = (decision?.worst?.table || decision?.worst?.verb || 'RUN').trim();
  const confirmPhrase = unquoteName(written);
  const confirmed = !decision?.requireTypedConfirmation || typed.trim() === confirmPhrase || typed.trim() === written;

  const count = plan?.statements.length ?? 0;
  const failedAt = failure?.statement ?? null;
  const failedStatement = failedAt !== null && plan ? plan.statements[failedAt] : null;
  const failedLine =
    failedAt !== null && loaded && plan && plan.offsets[failedAt] >= 0 ? lineAt(loaded.text, plan.offsets[failedAt]) : null;
  const transactionNote = !plan
    ? null
    : plan.asWritten === 'transactions'
      ? 'The file opens and closes transactions of its own, so it runs as written: if a statement fails, what the file committed before it stays.'
      : plan.asWritten === 'commits'
        ? `${
            conn.dialect === 'mssql' ? 'SQL Server refuses some of these statements inside a transaction' : `${DIALECT_NAMES[conn.dialect]} commits at each CREATE, ALTER and DROP`
          }, so the file runs as written, a statement at a time: if one fails, what ran before it stays.`
        : 'Runs in one transaction: if a statement fails, nothing from the file is kept.';
  /** On SQLite's one connection the file could not start; elsewhere it would wait on the editor's locks. */
  const editorBusy = conn.inTransaction;
  const writes = !!plan && plan.statements.some((s) => s.kind !== 'read');

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      {/* Above Star's body (z-60), below its fingertips (z-62): it perches on this edge, as on the editor's approval. */}
      <DialogContent data-mascot-perch="approval" className="z-[61] sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {destructive && reviewing ? <ShieldAlert className="h-4 w-4 text-destructive" /> : <FileCode2 className="h-4 w-4 text-muted-foreground" />}
            {loaded ? `Run ${fileName(loaded.path)}` : 'Run SQL file'}
          </DialogTitle>
          <DialogDescription>
            {loaded
              ? `${formatBytes(loaded.bytes)} · ${count.toLocaleString()} ${count === 1 ? 'statement' : 'statements'} · on ${conn.name}`
              : `Runs a .sql file on ${conn.name}, such as a dump or a seed script. You see what it does before any of it runs.`}
          </DialogDescription>
        </DialogHeader>

        {!loaded ? (
          <button
            type="button"
            disabled={reading !== null}
            onClick={() => void chooseFile()}
            className="flex w-full flex-col items-center gap-2 rounded-xl border border-dashed p-10 text-sm text-muted-foreground hover:bg-muted/40 disabled:hover:bg-transparent"
          >
            {reading ? <Loader2 className="h-6 w-6 animate-spin" /> : <FileCode2 className="h-6 w-6" />}
            {reading ? `Reading ${reading}…` : 'Choose a .sql file'}
          </button>
        ) : (
          <div className="space-y-4">
            {blocked && (
              <p className="flex gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-xs">
                <ShieldAlert className="h-4 w-4 shrink-0 text-destructive" />
                {decision?.reason}
              </p>
            )}

            {failure ? (
              <div className="space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-xs">
                <p className="font-medium text-foreground">
                  {failure.cancelled
                    ? `Stopped at statement ${((failedAt ?? 0) + 1).toLocaleString()} of ${count.toLocaleString()}`
                    : failedAt === null
                      ? 'The file did not run'
                      : `Statement ${(failedAt + 1).toLocaleString()} of ${count.toLocaleString()} failed${failedLine ? `, at line ${failedLine.toLocaleString()}` : ''}`}
                </p>
                {!failure.cancelled && <p className="whitespace-pre-wrap break-words font-mono text-destructive">{failure.message}</p>}
                {failure.kept && <p className="text-muted-foreground">{failure.kept}</p>}
                {failedStatement && !failure.cancelled && (
                  <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/50 px-2 py-1.5 font-mono text-[11px] text-muted-foreground">
                    {failedStatement.sql.length > 600 ? `${failedStatement.sql.slice(0, 600)}…` : failedStatement.sql}
                  </pre>
                )}
              </div>
            ) : (
              !blocked && (
                <>
                  <ul className="space-y-1.5">
                    {groups.map((group) => (
                      <li key={group.label} className="flex items-start gap-2 text-xs">
                        <Badge variant="outline" className={`shrink-0 border-0 font-mono text-[11px] font-normal ${KIND_STYLE[group.kind]}`}>
                          {group.kind}
                        </Badge>
                        <span className="min-w-0 pt-0.5">
                          <span className="text-foreground">{group.label}</span>
                          {group.tables.length > 0 && <span className="text-muted-foreground">: {tablesLine(group.tables)}</span>}
                        </span>
                      </li>
                    ))}
                  </ul>

                  <ul className="space-y-1 text-xs text-muted-foreground">
                    {transactionNote && writes && <li>{transactionNote}</li>}
                    {editorBusy && !running && <li className="text-warning">The SQL editor has a transaction open. Commit or roll it back there first.</li>}
                  </ul>

                  {writes && <p className="text-xs text-warning">Undo will not cover this. {NO_UNDO}</p>}

                  {decision?.requireTypedConfirmation && !running && (
                    <div className="space-y-1.5 rounded-md border border-destructive/30 bg-destructive/5 p-3">
                      <Label htmlFor="sql-file-confirm" className="flex items-center gap-1.5 text-xs">
                        <AlertTriangle className="h-3.5 w-3.5 text-destructive" />
                        Type <code className="font-mono font-semibold">{confirmPhrase}</code> to confirm
                      </Label>
                      <Input
                        id="sql-file-confirm"
                        value={typed}
                        onChange={(event) => setTyped(event.target.value)}
                        autoComplete="off"
                        spellCheck={false}
                        className="h-8 font-mono text-sm"
                      />
                    </div>
                  )}

                  {running && (
                    <p className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Running {count.toLocaleString()} {count === 1 ? 'statement' : 'statements'}… {elapsed(now - running.startedAt)}
                    </p>
                  )}
                </>
              )
            )}
          </div>
        )}

        <DialogFooter className="gap-2 sm:gap-2">
          {loaded && !running && (
            <div className="mr-auto flex gap-2">
              <Button variant="ghost" size="sm" onClick={() => void chooseFile()}>
                Another file
              </Button>
              {loaded.text.length <= SQL_FILE_EDITOR_MAX_CHARS && !blocked && (
                <Button variant="ghost" size="sm" onClick={openInEditor} title="Run it from the editor instead, a statement at a time with Undo">
                  Open in editor
                </Button>
              )}
            </div>
          )}
          {running ? (
            <Button variant="outline" size="sm" onClick={stop}>
              Stop
            </Button>
          ) : (
            <Button variant="outline" size="sm" onClick={close}>
              {failure || blocked ? 'Close' : 'Cancel'}
            </Button>
          )}
          {loaded && !failure && !blocked && (
            <Button size="sm" variant={destructive ? 'destructive' : 'default'} disabled={!confirmed || !!running || editorBusy} onClick={() => void run()}>
              {running && <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />}
              {destructive ? 'Run anyway' : `Run ${count.toLocaleString()} ${count === 1 ? 'statement' : 'statements'}`}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
