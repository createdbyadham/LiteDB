// The SQL editor's tabs, kept per connection and across restarts, so a query
// you were writing is still there when you come back to the database.

import { storedSpans, writtenAt, type AiSpan } from './authorship';
import type { Provenance } from './sqlPolicy';

export interface EditorTab {
    id: string;
    title: string;
    sql: string;
    /** 'ai' while a statement in the box is still a model's (lib/authorship.ts): the tab's sparkle. */
    provenance: Provenance;
    /** The text models wrote, with what each was asked, for the gate and the audit log. */
    ai?: AiSpan[];
    /** Renamed by the user; otherwise the title follows the SQL. */
    named?: boolean;
}

/** A tab as saved before the editor kept spans: marked 'ai' as a whole, with one prompt and model. */
export interface SavedTab extends EditorTab {
    aiPrompt?: string | null;
    aiModel?: string | null;
}

/**
 * A saved tab with its spans checked against its text. One from before the
 * editor kept spans, marked 'ai', is taken as the model's from end to end,
 * as it was then. A tab left with no span holds nothing a model wrote, so it
 * has no sparkle either.
 */
export function restoredTab(tab: SavedTab): EditorTab {
    const { aiPrompt, aiModel, ...rest } = tab;
    const ai =
        tab.ai !== undefined
            ? storedSpans(tab.ai, tab.sql.length)
            : tab.provenance === 'ai' && tab.sql.trim()
              ? [writtenAt(0, tab.sql, { prompt: aiPrompt ?? null, model: aiModel ?? null })]
              : [];
    return { ...rest, ai, provenance: ai.length > 0 ? tab.provenance : 'user' };
}

export interface EditorTabsState {
    tabs: EditorTab[];
    activeId: string;
}

const PREFIX = 'editorTabs:';

function newTabId(): string {
    return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function newTab(index: number, sql = ''): EditorTab {
    return { id: newTabId(), title: `Query ${index}`, sql, provenance: 'user', ai: [] };
}

export function loadTabs(connectionId: string): EditorTabsState {
    try {
        const raw = localStorage.getItem(PREFIX + connectionId);
        if (raw) {
            const parsed = JSON.parse(raw) as { tabs: SavedTab[]; activeId: string };
            if (Array.isArray(parsed.tabs) && parsed.tabs.length > 0) {
                const activeId = parsed.tabs.some((t) => t.id === parsed.activeId) ? parsed.activeId : parsed.tabs[0].id;
                return { tabs: parsed.tabs.map(restoredTab), activeId };
            }
        }
    } catch {
        // Fall through to a fresh tab.
    }
    const first = newTab(1);
    return { tabs: [first], activeId: first.id };
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** Debounced: the editor calls this on every keystroke. */
export function saveTabs(connectionId: string, state: EditorTabsState): void {
    clearTimeout(timers.get(connectionId));
    timers.set(
        connectionId,
        setTimeout(() => {
            try {
                localStorage.setItem(PREFIX + connectionId, JSON.stringify(state));
            } catch (error) {
                console.error('Failed to save editor tabs:', error);
            }
        }, 400),
    );
}

/** A title from the SQL's first meaningful line, for tabs nobody named. */
export function titleFromSql(sql: string, fallback: string): string {
    const line = sql
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith('--'));
    if (!line) return fallback;
    return line.length > 28 ? `${line.slice(0, 28)}…` : line;
}
