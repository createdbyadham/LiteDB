// React binding for "Mask personal data from agents", for the connection on
// screen. See src/lib/agentMasking.ts.

import { useCallback, useSyncExternalStore } from 'react';
import { AGENT_MASKING_CHANGED, masksForAgents, setMasksForAgents } from '@/lib/agentMasking';
import type { ActiveConnection } from '@/lib/queryGate';

function subscribe(listener: () => void): () => void {
    window.addEventListener(AGENT_MASKING_CHANGED, listener);
    return () => window.removeEventListener(AGENT_MASKING_CHANGED, listener);
}

export function useAgentMasking(connection: ActiveConnection | null): [on: boolean, set: (on: boolean) => void] {
    const id = connection?.id ?? null;
    const production = connection?.production ?? false;
    const on = useSyncExternalStore(subscribe, () => (id ? masksForAgents(id, production) : false));
    const set = useCallback((next: boolean) => {
        if (id) setMasksForAgents(id, next);
    }, [id]);
    return [on, set];
}
