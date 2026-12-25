// The kinds a statement can be, and what is known of one once it is classified.
// Apart from sqlClassifier.ts so that the readers for SQL Server and Oracle
// (classifyTsql.ts, classifyOracle.ts) can share them with it.

import type { SqlDialect } from './schemaTypes';

export type StatementKind =
    /** Returns rows, changes nothing. */
    | 'read'
    /** Changes rows, bounded by a predicate. */
    | 'write'
    /** Unbounded row change, or removal of a schema object. */
    | 'destructive'
    /** Creates or alters a schema object without destroying data. */
    | 'ddl'
    /** Changes engine or session state: transactions, SET, PRAGMA writes. */
    | 'session'
    /** Unrecognised. Gated as if destructive, see `effectiveKind`. */
    | 'unknown';

/**
 * Ordering used to reduce a multi-statement script to a single risk level, and
 * to compare a statement against a policy ceiling. Not a claim that DDL is
 * always safer than a write, it is the order in which the gate escalates.
 */
export const KIND_SEVERITY: Record<StatementKind, number> = {
    read: 0,
    session: 1,
    ddl: 2,
    write: 3,
    destructive: 4,
    unknown: 5,
};

/**
 * What a statement is gated *as*. An unrecognised statement is treated as
 * destructive rather than waved through: the classifier not recognising
 * something is precisely when it is least safe to assume it is harmless.
 */
export function effectiveKind(kind: StatementKind): Exclude<StatementKind, 'unknown'> {
    return kind === 'unknown' ? 'destructive' : kind;
}

export interface StatementClassification {
    /** The statement as written, trimmed, without its terminating semicolon. */
    sql: string;
    kind: StatementKind;
    /** Leading keyword, uppercased. Empty when the statement has no keyword. */
    verb: string;
    /** Write target, schema-qualified as written. Null when not identifiable. */
    table: string | null;
    /**
     * True for an UPDATE, DELETE or TRUNCATE with no predicate of its own,
     * the case the spec calls out for hard interception.
     */
    unbounded: boolean;
    /** The top-level WHERE predicate, verbatim. Feeds the row-count preview. */
    predicate: string | null;
    /** Plain-language justification, shown to the user in the approval dialog. */
    reason: string;
    /** The dialect it was read as, for whatever reads its tokens again. */
    dialect?: SqlDialect;
}

/** The worst of several, by kind and then by whether anything bounds it. */
export function worstOf(statements: StatementClassification[]): StatementClassification | null {
    let worst: StatementClassification | null = null;
    for (const s of statements) {
        const by = worst ? KIND_SEVERITY[s.kind] - KIND_SEVERITY[worst.kind] : 1;
        if (by > 0 || (by === 0 && s.unbounded && !worst?.unbounded)) worst = s;
    }
    return worst;
}

/** "a", "a and b", "a, b and c". */
export function listOf(items: string[]): string {
    return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}
