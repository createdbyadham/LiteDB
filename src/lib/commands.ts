// Actions the command palette (and keyboard shortcuts) send to whichever view
// can carry them out. A window event, so the palette does not need to know
// which components are mounted.

import { useEffect, useRef } from 'react';
import type { ServerEngine } from './db/serverUrls';

export type AppCommand =
    | { type: 'openTable'; table: string }
    | { type: 'switchTab'; tab: 'browse' | 'schema' | 'query' | 'vectors' }
    | { type: 'newQueryTab'; sql?: string }
    | { type: 'openAudit' }
    | { type: 'runQuery' }
    | { type: 'aiGenerate' }
    | { type: 'askStar' }
    | { type: 'importCsv'; table?: string }
    /** A .sql file, a dump or a seed script, run on the open database. */
    | { type: 'runSqlFile' }
    | { type: 'export' }
    | { type: 'insertRow' }
    | { type: 'newTable' }
    /** A CSV, Excel or JSON file's read-only copy, written to a new SQLite database. */
    | { type: 'saveAsSqlite' }
    | { type: 'refresh' }
    | { type: 'newServer'; engine: ServerEngine }
    | { type: 'openFile' }
    | { type: 'connectSaved'; id: string };

const EVENT = 'appCommand';

export function emitAppCommand(command: AppCommand): void {
    window.dispatchEvent(new CustomEvent<AppCommand>(EVENT, { detail: command }));
}

/** Handle commands while mounted. The handler may change between renders. */
export function useAppCommand(handler: (command: AppCommand) => void): void {
    const ref = useRef(handler);
    ref.current = handler;
    useEffect(() => {
        const listener = (event: Event) => ref.current((event as CustomEvent<AppCommand>).detail);
        window.addEventListener(EVENT, listener);
        return () => window.removeEventListener(EVENT, listener);
    }, []);
}

export function openCommandPalette(): void {
    window.dispatchEvent(new CustomEvent('openCommandPalette'));
}

/**
 * A command for a view that is not mounted yet: the palette navigates there,
 * and the view picks this up on mount.
 */
let pending: AppCommand | null = null;

export function setPendingCommand(command: AppCommand): void {
    pending = command;
}

export function takePendingCommand(): AppCommand | null {
    const command = pending;
    pending = null;
    return command;
}

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/** `Mod` is ⌘ on macOS and Ctrl elsewhere. */
export function shortcutLabel(keys: string): string {
    return keys
        .split('+')
        .map((k) => (k === 'Mod' ? (isMac ? '⌘' : 'Ctrl') : k === 'Shift' ? (isMac ? '⇧' : 'Shift') : k === 'Alt' ? (isMac ? '⌥' : 'Alt') : k))
        .join(isMac ? '' : '+');
}

/** Settings, from anywhere in the app. The macOS menu's Settings… has the same keys. */
export const SETTINGS_SHORTCUT = 'Mod+,';

/**
 * What the macOS menu's Settings… sends the window. Must match
 * `MENU_SETTINGS_EVENT` in src-tauri/src/main.rs, a test holds them together.
 */
export const MENU_SETTINGS_EVENT = 'menu:settings';

/** A character outside printable ASCII, space to tilde: a letter of another script. */
const OTHER_SCRIPT = /[^ -~]/;

/**
 * Ctrl+, or ⌘,. Either modifier counts, as for the palette's Ctrl/Cmd+P.
 * Alt is left out: Ctrl+Alt is AltGr on Windows, which types characters.
 *
 * On a layout that puts another letter on the comma key (б in Russian, ת in
 * Hebrew), that key still counts, as it does for shortcuts in most apps.
 */
export function isSettingsShortcut(event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey'>): boolean {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return false;
    return event.key === ',' || (event.code === 'Comma' && OTHER_SCRIPT.test(event.key));
}
