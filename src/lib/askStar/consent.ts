// Before a hosted provider sees anything from a connection, LiteDB asks once:
// Ask Star sends the schema and rows of query results, which Text to SQL
// never did. Asked per connection and per provider, kept on this device.
// A provider on this computer needs no asking: nothing leaves.

import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'askStarConsent';
const EVENT = 'askStarConsentChanged';

type Store = Record<string, string[]>;

function read(): Store {
    try {
        const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
        return parsed && typeof parsed === 'object' ? (parsed as Store) : {};
    } catch {
        return {};
    }
}

export function hasConsent(connectionId: string, providerKey: string): boolean {
    const given = read()[connectionId];
    return Array.isArray(given) && given.includes(providerKey);
}

export function giveConsent(connectionId: string, providerKey: string): void {
    const store = read();
    store[connectionId] = [...new Set([...(store[connectionId] ?? []), providerKey])];
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    } catch (error) {
        console.error('Failed to save the Ask Star consent:', error);
    }
    window.dispatchEvent(new CustomEvent(EVENT));
}

function subscribe(listener: () => void): () => void {
    window.addEventListener(EVENT, listener);
    return () => window.removeEventListener(EVENT, listener);
}

export function useConsent(connectionId: string, providerKey: string): boolean {
    return useSyncExternalStore(subscribe, () => hasConsent(connectionId, providerKey));
}
