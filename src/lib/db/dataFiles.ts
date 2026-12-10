// CSV, Excel and JSON files that open as read-only databases.
//
// The app reads such a file into an in-memory SQLite copy
// (src-tauri/src/db/datafile.rs) and then treats it as any SQLite connection,
// except that it is always read-only and agents reach it through the app's
// own connection, since there is no database file for them to open.
//
// To edit one, Save as SQLite database writes the copy to a new SQLite file,
// which then opens like any other database.
//
// Free of browser and Tauri imports so the self-test can run it.

import { quoteString } from './sqlLiteral';

/** Kept in step with `format_of` in src-tauri/src/db/datafile.rs. */
export const DATA_FILE_EXTENSIONS = ['csv', 'tsv', 'tab', 'xlsx', 'xlsm', 'xlsb', 'xls', 'ods', 'json', 'jsonl', 'ndjson'];

const KINDS: Record<string, string> = {
    csv: 'CSV',
    tsv: 'TSV',
    tab: 'TSV',
    xlsx: 'Excel',
    xlsm: 'Excel',
    xlsb: 'Excel',
    xls: 'Excel',
    ods: 'OpenDocument',
    json: 'JSON',
    jsonl: 'JSON Lines',
    ndjson: 'JSON Lines',
};

function baseName(path: string): string {
    return path.split(/[\\/]/).pop() ?? '';
}

function extension(path: string): string {
    const name = baseName(path);
    const dot = name.lastIndexOf('.');
    // `.csv` alone is a hidden file with no extension, as Rust's Path reads it.
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** Whether the path opens as a read-only copy rather than as a SQLite database. */
export function isDataFile(path: string): boolean {
    return extension(path) in KINDS;
}

/** What to call the file's format: CSV, Excel, JSON. Null for anything else. */
export function dataFileKind(path: string): string | null {
    return KINDS[extension(path)] ?? null;
}

// --- Save as SQLite database --------------------------------------------------

/** Where the save dialog starts: beside the file, under its name, as .sqlite. */
export function savedCopyPath(source: string): string {
    const name = baseName(source);
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    return `${source.slice(0, source.length - name.length)}${stem}.sqlite`;
}

/**
 * Why a copy cannot be saved under this name, or null when it can. A CSV,
 * Excel or JSON name would open as a read-only copy again, and refusing it
 * also keeps the save off the file the copy was read from.
 */
export function saveCopyRefusal(target: string): string | null {
    if (!isDataFile(target)) return null;
    return `${baseName(target)} is the name of a CSV, Excel or JSON file. Give the new database a name ending in .sqlite or .db.`;
}

/** The statement in `saveCopyStatements` that writes the file; the others unlock and relock the copy. */
export const SAVE_COPY_STATEMENT = 2;

/**
 * What writes a file's copy to `target`: every table, with its columns,
 * declared types and rows, as VACUUM INTO makes it.
 *
 * The app runs these itself, in one call to the engine (SqliteClient.saveCopy),
 * never through the gate, which refuses every one of them on a copy. The
 * copy is query_only (datafile.rs), which VACUUM INTO needs lifted. One call
 * holds the connection throughout, so nothing else runs while it is lifted,
 * and with continueOnError the last statement puts it back even when the
 * VACUUM fails. The new file takes the copy's synchronous setting, OFF, so
 * it goes to FULL for the VACUUM: saved should mean on disk.
 */
export function saveCopyStatements(target: string): string[] {
    return [
        'PRAGMA query_only = OFF',
        'PRAGMA synchronous = FULL',
        `VACUUM INTO ${quoteString(target)}`,
        'PRAGMA synchronous = OFF',
        'PRAGMA query_only = ON',
    ];
}

/** What a save needs from the file system: Tauri's in the app, Node's in the self-test. */
export interface NewFileSystem {
    /** Create the file empty. False, with nothing changed, when something is already there. */
    claim(path: string): Promise<boolean>;
    remove(path: string): Promise<void>;
}

/**
 * Save a file's read-only copy as a new SQLite database at `target`.
 *
 * Only ever as a new file. The save dialog asks before it picks an existing
 * one, but replacing a database in place can pair the new file with the old
 * one's -wal or -journal, or swap it under a connection or an agent that has
 * it open, so an existing file is refused and left as it is. The copy stays
 * open, so choosing another name loses nothing. The name is claimed by
 * creating the file empty first, which VACUUM INTO accepts: a save that then
 * fails removes only the file it made.
 */
export async function saveCopyAs(
    copy: { saveCopy(target: string): Promise<void> },
    target: string,
    files: NewFileSystem,
): Promise<void> {
    const refusal = saveCopyRefusal(target);
    if (refusal) throw new Error(refusal);
    const name = baseName(target);
    if (!(await files.claim(target))) {
        throw new Error(`${name} already exists. LiteDB saves the copy only as a new file, so ${name} was left as it is. Choose a name that is not taken.`);
    }
    try {
        await copy.saveCopy(target);
    } catch (error) {
        await files.remove(target).catch(() => undefined);
        throw error;
    }
}
