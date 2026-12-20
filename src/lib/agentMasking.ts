// What agents see of personal data on each connection.
//
// A column hidden or masked by hand (Mask from AI in the table view) is that
// for agents too, always. The rest, masking by what columns are called and
// what values look like, is a switch per connection in Settings → Agents. It
// starts off, because an agent that runs here often needs the real values,
// and on where the connection is tagged production.
//
// What it does is in mcp/src/masking.ts; this only remembers the switch.

import { columnChoices } from './privacy/choices';
import type { Masking } from './privacy/columns';

const STORAGE_KEY = 'agentMasking';
export const AGENT_MASKING_CHANGED = 'agentMaskingChanged';

function read(): Record<string, boolean> {
    try {
        const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
    } catch {
        return {};
    }
}

/** Whether personal data is masked for agents on this connection: as chosen, or else on production only. */
export function masksForAgents(connectionId: string, production = false): boolean {
    const chosen = read()[connectionId];
    return typeof chosen === 'boolean' ? chosen : production;
}

export function setMasksForAgents(connectionId: string, on: boolean): void {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...read(), [connectionId]: on }));
    } catch (error) {
        console.error('Failed to save the agent masking setting:', error);
    }
    window.dispatchEvent(new CustomEvent(AGENT_MASKING_CHANGED, { detail: { connectionId } }));
}

/** "Find names in free text" in the AI settings, which covers agents too. On unless turned off. */
export function looksForNames(): boolean {
    try {
        return (JSON.parse(localStorage.getItem('aiSettings') ?? 'null') as { maskNames?: boolean } | null)?.maskNames !== false;
    } catch {
        return true;
    }
}

/** Everything the agents' tools need to know to mask on this connection. */
export function agentMaskingFor(connectionId: string, production = false): Masking {
    return { auto: masksForAgents(connectionId, production), names: looksForNames(), columns: columnChoices(connectionId) };
}
