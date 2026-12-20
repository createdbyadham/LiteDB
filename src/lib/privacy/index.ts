// Masking, wired to the app: the context a request is masked with (the open
// connection's column choices, the name model, the OS region for phone
// numbers) and what the last request masked.

import { activeConnection } from '../queryGate';
import type { DatabaseSchema, SqlDialect } from '../schemaTypes';
import { columnChoices } from './choices';
import { levelBy, type ColumnLevel } from './columns';
import { regionOf } from './detect';
import { lookUpValues, wordsInSchema, type LookupReader } from './lookup';
import { findNames, nameFinder } from './names';
import { MaskSession, type MaskContext } from './session';
import { isKnownTable, tablesNamed } from './tables';

export { MaskSession } from './session';
export { nameFinder, NAME_MODEL } from './names';
export { checkedInFull, describeMasked, isLocalEndpoint, maskedLine, maskingApplies, MASKING_MODES, type MaskingMode, type MaskReport } from './policy';
import type { MaskReport } from './policy';

/** The level for a column, by the user's choice and then the rules, in each table the statement names. */
export function levelFor(column: string, tables: string[], schema?: DatabaseSchema | null): ColumnLevel {
    const id = activeConnection()?.id;
    const keys = [...new Set(tables.flatMap((t) => tablesNamed(t, schema)))];
    return levelBy({ auto: true, columns: id ? columnChoices(id) : {} }, column, keys, (table) => !schema || isKnownTable(table, schema));
}

/**
 * Runs the local check of a question on the open connection. Set by
 * db/connections.ts, which imports the AI service and so cannot be imported here.
 */
let readOpenDatabase: LookupReader | null = null;

export function setLookupReader(read: LookupReader | null): void {
    readOpenDatabase = read;
}

export function maskContext(dialect: SqlDialect, options: { names: boolean; schema?: DatabaseSchema | null }): MaskContext {
    const locale = typeof navigator !== 'undefined' ? navigator.language : undefined;
    const { schema } = options;
    const read = readOpenDatabase;
    const levelOf = (column: string, tables: string[]) => levelFor(column, tables, schema);
    return {
        dialect,
        levelOf,
        findNames: options.names ? findNames : undefined,
        schemaWords: schema ? wordsInSchema(schema) : undefined,
        lookUp: schema && read ? (text) => lookUpValues(text, { schema, levelOf, read }) : undefined,
        patterns: { defaultCountry: regionOf(locale) },
    };
}

export function reportFor(session: MaskSession, namesWanted: boolean): MaskReport {
    const status = nameFinder.status();
    return {
        masked: session.size,
        counts: session.counts(),
        namesChecked: !namesWanted || status.state === 'ready',
        nameError: namesWanted && status.state === 'failed' ? status.error : undefined,
        valuesChecked: session.valuesChecked,
    };
}
