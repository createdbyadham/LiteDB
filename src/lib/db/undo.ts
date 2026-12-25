// Undo in the Audit panel: read the saved rows, check what is still as the
// write left it, and put back what can be put back. The file format and the
// plan are in src/lib/undoWrite.ts; what gets saved, src/lib/db/undoCapture.ts.

import { DIALECT_NAMES } from '@/lib/sqlDialect';
import {
    currentStateQueries,
    existsAnswer,
    parseUndo,
    planChangeFrom,
    planSchemaUndo,
    planUndo,
    redoRecord,
    schemaStateQueries,
    serializeUndo,
    undoSteps,
    type UndoPlan,
    type UndoRecord,
} from '@/lib/undoWrite';
import { auditGridWrite } from './audit';
import { saveUndoRecord } from './undoCapture';
import { refreshConnectionTables, type OpenConnection } from './connections';

/** Undo links are relative to the audit log's folder. */
const AUDIT_DIR = 'audit';

function inTauri(): boolean {
    return '__TAURI_INTERNALS__' in globalThis;
}

export async function loadUndo(link: string): Promise<UndoRecord | null> {
    if (!inTauri()) return null;
    const fs = await import('@tauri-apps/plugin-fs');
    try {
        return parseUndo(await fs.readTextFile(`${AUDIT_DIR}/${link}`, { baseDir: fs.BaseDirectory.AppLocalData }));
    } catch {
        return null;
    }
}

/** What undoing would do, against the database as it is now. */
export async function planUndoFor(conn: OpenConnection, record: UndoRecord): Promise<UndoPlan> {
    if (record.kind === 'change') {
        return planChangeFrom(record, (sql) => conn.client.query(sql));
    }
    if (record.kind === 'create' || record.kind === 'drop') {
        const queries = schemaStateQueries(record);
        const exists = existsAnswer((await conn.client.query(queries.exists)).rows[0]?.[0]);
        const rows = exists && queries.rows ? Number((await conn.client.query(queries.rows)).rows[0]?.[0] ?? 0) : null;
        return planSchemaUndo(record, { exists, rows });
    }
    const current: unknown[][] = [];
    for (const sql of currentStateQueries(record)) {
        current.push(...(await conn.client.query(sql)).rows);
    }
    return planUndo(record, current);
}

/**
 * Run the plan in one transaction (see `undoSteps` for MySQL and Oracle), through the connection's safety mode, log
 * it, and mark the file so the same write cannot be undone twice.
 */
export async function runUndo(
    conn: OpenConnection,
    link: string,
    record: UndoRecord,
    plan: UndoPlan,
    entryId: string,
): Promise<void> {
    const { steps, cleanup } = undoSteps(record, plan);
    const always = record.kind === 'change';
    // A connection whose foreign keys were off already is left that way.
    const restore = always && cleanup && Number((await conn.client.query('PRAGMA foreign_keys')).rows[0]?.[0]) === 1 ? cleanup : null;
    try {
        for (const [i, step] of steps.entries()) {
            const response = await conn.client.execute(step.statements, { transaction: step.transaction });
            if (response.errors.length === 0) continue;
            // Only a table this undo has just made is taken away again.
            if (!always && cleanup && i > 0) await conn.client.execute([cleanup], {}).catch(() => undefined);
            const message = response.errors[0].message;
            throw new Error((record.dialect === 'mysql' || record.dialect === 'oracle') && always && i > 0 && (record.dialect === 'oracle' || !step.transaction) ? `It stopped after ${i} of ${steps.length} steps, because ${DIALECT_NAMES[record.dialect]} commits each one: ${message}` : message);
        }
    } finally {
        if (restore) await conn.client.execute([restore], {}).catch(() => undefined);
        for (const sql of plan.after ?? []) await conn.client.execute([sql], {}).catch(() => undefined);
    }
    const schema = record.kind === 'create' || record.kind === 'drop' || !!record.change?.schema;
    // The undo is a change too: undoing it does the change again.
    // The log keeps the first of its statements, and says how many there were:
    // an UPDATE per row shown alone reads as if it changed one row.
    const data = plan.statements.filter((s) => !/^(PRAGMA|ALTER TABLE .* DISABLE TRIGGER |ALTER TABLE .* AS IDENTITY$|DROP TRIGGER)/.test(s));
    const own = data[0] ?? plan.statements[0];
    const note = [...(schema ? [] : [`${plan.restore} rows`]), ...(data.length > 1 ? [`first of ${data.length} statements`] : [])];
    const sql = `${own} /* undo of ${entryId}${note.length ? `: ${note.join(', ')}` : ''} */`;
    const redo = redoRecord(record, plan, crypto.randomUUID(), sql);
    const redoLink = redo ? await saveUndoRecord(redo).catch(() => null) : null;
    auditGridWrite(conn, [sql], { ok: true, rows: schema ? undefined : plan.restore }, {
        notesFor: (statements) => new Map(statements.map((s) => [s, { link: redoLink, reason: redoLink ? null : "Run the change itself again to redo it." }])),
    });
    // A table made or dropped changes the sidebar too.
    if (schema) await refreshConnectionTables(conn.id).catch(() => undefined);
    // The table on screen reloads, as it does after any write the grid did not make.
    window.dispatchEvent(new CustomEvent('dbExternalChange', { detail: { id: conn.id } }));
    const fs = await import('@tauri-apps/plugin-fs');
    await fs.writeTextFile(`${AUDIT_DIR}/${link}`, serializeUndo({ ...record, undoneAt: new Date().toISOString() }), {
        baseDir: fs.BaseDirectory.AppLocalData,
    });
}
