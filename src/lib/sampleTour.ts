// Progress through the sample database tour: connect an agent, let it change
// rows, approve, undo. Kept in localStorage so it survives a restart, and
// small enough to reset from the card.

import { useSyncExternalStore } from 'react';
import { isUndoEntry, type AuditEntry } from './auditLog';

export interface TourState {
    /** An agent was connected while the guide was showing, or sent anything at all to the sample. */
    connected: boolean;
    /** A write changed rows in the sample: who sent it. The latest one, until one is undone. */
    changedBy: 'agent' | 'you' | null;
    /** How many rows it changed. 0 in progress saved before this was kept. */
    rows: number;
    /** That change was undone. */
    undone: boolean;
    dismissed: boolean;
    collapsed: boolean;
}

const KEY = 'litedb.sampleTour';
const EMPTY: TourState = { connected: false, changedBy: null, rows: 0, undone: false, dismissed: false, collapsed: false };

const listeners = new Set<() => void>();
let state: TourState = load();

function load(): TourState {
    try {
        const raw = localStorage.getItem(KEY);
        return raw ? { ...EMPTY, ...(JSON.parse(raw) as Partial<TourState>) } : EMPTY;
    } catch {
        return EMPTY;
    }
}

function save(next: TourState): void {
    state = next;
    try {
        localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
        // Progress is then kept for this session only.
    }
    listeners.forEach((fn) => fn());
}

export function updateTour(patch: Partial<TourState>): void {
    const next = { ...state, ...patch };
    if (JSON.stringify(next) !== JSON.stringify(state)) save(next);
}

/** Back to the first step, shown again. */
export function restartTour(): void {
    save(EMPTY);
}

export function sampleTour(): TourState {
    return state;
}

export function useSampleTour(): TourState {
    return useSyncExternalStore(
        (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
        sampleTour,
        sampleTour,
    );
}

/**
 * An audit entry about the sample database. The app's own entries name it by
 * its label (`sqlite:shop.db`); an agent's, from LiteDB --mcp or litedb-mcp,
 * by the connection's full id, path and all. Every listener in the guide asks
 * here, so neither kind is missed.
 */
export function isSampleEntry(entry: AuditEntry | undefined, conn: { id: string; label: string }): entry is AuditEntry {
    return !!entry && (entry.connection === conn.id || entry.connection === conn.label);
}

/** An entry an agent sent over MCP, rather than Text to SQL or the editor. */
export function fromAgent(entry: AuditEntry): boolean {
    return entry.provenance === 'ai' && (!!entry.client || !entry.model);
}

/** A write that ran and changed rows. */
export function changedRows(entry: AuditEntry): boolean {
    return (
        entry.kind !== 'read' &&
        (entry.decision === 'approved' || entry.decision === 'allowed') &&
        entry.outcome === 'ok' &&
        (entry.actualRows ?? 0) > 0
    );
}

/** Advance the tour for one audit entry on the sample database. */
export function trackEntry(entry: AuditEntry): void {
    const patch: Partial<TourState> = {};
    const agent = fromAgent(entry);
    if (agent) patch.connected = true;
    // The latest change is the one the Undo message on screen is about.
    if (changedRows(entry) && !isUndoEntry(entry) && !(state.changedBy && state.undone)) {
        patch.changedBy = agent ? 'agent' : 'you';
        patch.rows = entry.actualRows ?? 0;
        patch.undone = false;
    }
    if (Object.keys(patch).length) updateTour(patch);
}
