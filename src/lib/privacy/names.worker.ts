// The name model off the main thread. Messages come from names.ts, which is
// the only thing that talks to it.

import { loadNameModel, namesIn } from './nameModel';
import type { FromNameWorker, ToNameWorker } from './names';

const self_ = self as unknown as { postMessage(message: FromNameWorker): void; onmessage: ((event: MessageEvent<ToNameWorker>) => void) | null };

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

let queue: Promise<void> = Promise.resolve();

async function handle(message: ToNameWorker): Promise<void> {
    if (message.type === 'load') {
        try {
            const { batch } = await loadNameModel((progress) => self_.postMessage({ type: 'progress', progress }));
            self_.postMessage({ type: 'loaded', batch });
        } catch (error) {
            self_.postMessage({ type: 'failed', error: errorText(error) });
        }
        return;
    }
    try {
        self_.postMessage({ type: 'found', id: message.id, spans: await namesIn(message.texts, message.question) });
    } catch (error) {
        self_.postMessage({ type: 'found', id: message.id, error: errorText(error) });
    }
}

// One at a time, in order: the model runs one text at once, and two calls into it would interleave.
self_.onmessage = (event) => {
    queue = queue.then(() => handle(event.data));
};
