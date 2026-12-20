// The user's choice per column, Mask, Hide or Show, saved per connection under
// the same id the safety mode uses. No entry means the column rules decide.

import { useSyncExternalStore } from 'react';
import { COLUMN_CHOICES, type ColumnChoice } from './columns';

const STORAGE_KEY = 'columnPrivacy';
export const COLUMN_CHOICES_CHANGED = 'columnPrivacyChanged';

type Store = Record<string, Record<string, ColumnChoice>>;

let cached: Store | null = null;

function read(): Store {
    if (cached) return cached;
    try {
        const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
        cached = parsed && typeof parsed === 'object' ? (parsed as Store) : {};
    } catch {
        cached = {};
    }
    return cached;
}

// Case folded: a statement names `Customers.Email` as customers.email unless it quotes it.
const key = (table: string, column: string) => `${table}.${column}`.toLowerCase();

export function columnChoice(connectionId: string, table: string, column: string): ColumnChoice | undefined {
    const choice = read()[connectionId]?.[key(table, column)];
    return choice && COLUMN_CHOICES.includes(choice) ? choice : undefined;
}

/** Every choice on a connection, by `table.column` in lower case: as MaskRules wants them. */
export function columnChoices(connectionId: string): Record<string, ColumnChoice> {
    return read()[connectionId] ?? {};
}

export function setColumnChoice(connectionId: string, table: string, column: string, choice: ColumnChoice | null): void {
    const store = { ...read() };
    const forConnection = { ...(store[connectionId] ?? {}) };
    if (choice) forConnection[key(table, column)] = choice;
    else delete forConnection[key(table, column)];
    if (Object.keys(forConnection).length) store[connectionId] = forConnection;
    else delete store[connectionId];
    cached = store;
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    } catch (error) {
        console.error('Failed to save the column privacy choice:', error);
    }
    window.dispatchEvent(new CustomEvent(COLUMN_CHOICES_CHANGED));
}

function subscribe(listener: () => void): () => void {
    window.addEventListener(COLUMN_CHOICES_CHANGED, listener);
    return () => window.removeEventListener(COLUMN_CHOICES_CHANGED, listener);
}

export function useColumnChoice(connectionId: string, table: string, column: string): ColumnChoice | undefined {
    return useSyncExternalStore(subscribe, () => columnChoice(connectionId, table, column));
}
