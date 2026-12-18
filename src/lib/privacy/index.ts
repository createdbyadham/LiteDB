// Masking, wired to the app: the context a request is masked with (the open
// connection's column choices, the name model, the OS region for phone
// numbers) and what the last request masked.

import { activeConnection } from '../queryGate';
import type { SqlDialect } from '../schemaTypes';
import { columnChoice } from './choices';
import { columnLevel, type ColumnLevel } from './columns';
import { regionOf } from './detect';
import { findNames, nameFinder } from './names';
import { MaskSession, type MaskContext } from './session';

export { MaskSession } from './session';
export { nameFinder, NAME_MODEL } from './names';
export { describeMasked, isLocalEndpoint, maskedLine, maskingApplies, MASKING_MODES, type MaskingMode, type MaskReport } from './policy';
import type { MaskReport } from './policy';

/** The level for a column, checking the user's choice in each table the statement names. */
function levelFor(column: string, tables: string[]): ColumnLevel {
    const id = activeConnection()?.id;
    if (id) {
        for (const table of tables) {
            const choice = columnChoice(id, table, column);
            if (choice) return choice;
        }
    }
    let level: ColumnLevel = 'auto';
    for (const table of tables.length ? tables : [undefined]) {
        if (columnLevel(column, table, undefined) === 'mask') level = 'mask';
    }
    return level;
}

export function maskContext(dialect: SqlDialect, options: { names: boolean }): MaskContext {
    const locale = typeof navigator !== 'undefined' ? navigator.language : undefined;
    return {
        dialect,
        levelOf: levelFor,
        findNames: options.names ? findNames : undefined,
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
    };
}
