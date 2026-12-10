// The sample shop: a small SQLite database to try LiteDB on without pointing
// anything at real data.
//
// It lives in the app's own data folder (src-tauri `db_sample_path`) and is
// filled here, through the engine directly rather than the editor, so making
// it leaves nothing in the audit log or the Undo list. The tour in
// SampleTour.tsx walks through the one change it is shaped for: 13 customers
// in France that an agent is asked to move to Germany.

import { dbClose, dbOpenSqlite, dbRun, inTauri } from './db/native';
import { closeConnection, openSqliteFile, type OpenConnection } from './db/connections';
import { sqliteConnectionId } from './connectionId';
import { findSqliteConnection, saveConnection } from './db/savedConnections';
import { SAMPLE_NAME, SAMPLE_TABLE, sampleStatements } from './sampleData';

export { SAMPLE_FRENCH_CUSTOMERS, SAMPLE_NAME, SAMPLE_PROMPT, SAMPLE_SQL } from './sampleData';

const PATH_KEY = 'litedb.samplePath';

/** The sample's path, once it has been made on this machine. */
export function samplePath(): string | null {
    try {
        return localStorage.getItem(PATH_KEY);
    } catch {
        return null;
    }
}

export function isSampleConnection(connection: Pick<OpenConnection, 'detail'> | null | undefined): boolean {
    const path = samplePath();
    return !!connection && !!path && connection.detail.toLowerCase() === path.toLowerCase();
}

/**
 * The table to open a file on when it is the sample: the one the guide's
 * change touches, so its rows are on screen when they change. Opened again
 * from the saved list, the sample goes through the same path as any file.
 */
export function sampleFirstTable(path: string): string | undefined {
    return isSampleConnection({ detail: path }) ? SAMPLE_TABLE : undefined;
}

/**
 * Make the sample if it is not there (or `reset`), fill it, and open it.
 * Saved as "Sample shop", so the list says what it is.
 */
export async function openSampleDatabase(options: { reset?: boolean } = {}): Promise<OpenConnection> {
    if (!inTauri()) throw new Error('The sample database needs the desktop app.');
    const { invoke } = await import('@tauri-apps/api/core');
    // The file cannot be deleted while it is open (Windows holds it).
    const previous = samplePath();
    if (options.reset && previous) await closeConnection(sqliteConnectionId(previous));
    const { path, created } = await invoke<{ path: string; created: boolean }>('db_sample_path', {
        reset: options.reset ?? false,
    });
    if (created) {
        const seedId = `sample-seed:${Date.now()}`;
        await dbOpenSqlite(seedId, path, true);
        try {
            const response = await dbRun(seedId, sampleStatements(), { transaction: true });
            if (response.errors.length) throw new Error(response.errors[0].message);
        } finally {
            await dbClose(seedId).catch(() => undefined);
        }
    }
    try {
        localStorage.setItem(PATH_KEY, path);
    } catch {
        // The tour then just does not show; the database still opens.
    }
    const profile =
        findSqliteConnection(path) ??
        (await saveConnection({ name: SAMPLE_NAME, color: null, production: false, kind: 'sqlite', path }));
    return openSqliteFile(path, { profile, firstTable: SAMPLE_TABLE });
}
