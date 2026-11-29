// Changes made by hand in the grid, edits, inserts, deletes, imports, go in
// the audit log next to the editor's statements, so "every hand-made change"
// in the README is true of the table editor as well. Each can be undone from
// there: pass the UndoCollector the write was captured with.

import { recordDecision } from '@/lib/queryGate';
import { policyFor } from '@/lib/queryGate';
import { classifyStatement } from '@/lib/sqlClassifier';
import type { OpenConnection } from './connections';
import type { UndoNote } from '@/lib/undoWrite';
import type { StatementClassification } from '@/lib/sqlClassifier';

export function auditGridWrite(
    conn: OpenConnection,
    statements: string[],
    outcome: { ok: true; rows?: number } | { ok: false; error: string },
    undo?: { notesFor(statements: StatementClassification[]): Map<StatementClassification, UndoNote> },
): void {
    if (statements.length === 0) return;
    const classified = statements.map((sql) => classifyStatement(sql, conn.dialect));
    void recordDecision({
        statements: classified,
        decision: 'allowed',
        outcome: outcome.ok ? 'ok' : 'error',
        provenance: 'user',
        policy: policyFor(conn.id),
        error: outcome.ok ? null : outcome.error,
        actualRows: outcome.ok ? (outcome.rows ?? null) : null,
        connection: { label: conn.label, dialect: conn.dialect },
        undo: undo?.notesFor(classified),
    });
}
