// Names, street addresses and other identifiers in free text, found by a small
// model that runs on this machine: Mozilla's smart-pii-redactor v1 (Apache
// 2.0, 15 MB at 4-bit), downloaded once from Hugging Face the first time
// masking needs it.
//
// Chosen over bert-small-pii-detection and OpenRedaction after a test on 49
// made-up cases: with the pattern checks it hid 35 of 40 values and masked one
// of 36 that should have stayed. It knows 8 languages; Arabic script is not
// among them, so names written in Arabic are not caught in free text. Column
// rules still mask a name column in any script.
//
// In the app it runs in a worker (names.worker.ts): a page of rows with notes
// in them is seconds of work, and the window has to keep moving. Where there
// are no workers, under Node, it runs in place. Either way the model is only
// loaded when a name is first looked for.

import type { Detection } from './detect';

export const NAME_MODEL = { id: 'Mozilla/smart-pii-redactor-v1-onnx', megabytes: 15 } as const;

export type NameFinderState =
    | { state: 'idle' }
    | { state: 'loading'; progress?: number }
    | { state: 'ready' }
    | { state: 'failed'; error: string };

export type ToNameWorker = { type: 'load' } | { type: 'find'; id: number; texts: string[]; question: boolean };
export type FromNameWorker =
    | { type: 'progress'; progress: number }
    | { type: 'loaded'; batch: number }
    | { type: 'failed'; error: string }
    | { type: 'found'; id: number; spans: Detection[][] }
    | { type: 'found'; id: number; error: string };

/** Where the model runs: a worker, or this thread. */
interface Runner {
    /** Resolves with how many texts it reads at once. */
    load(onProgress: (percent: number) => void): Promise<number>;
    find(texts: string[], question: boolean): Promise<Detection[][]>;
}

let status: NameFinderState = { state: 'idle' };
const listeners = new Set<() => void>();
const cache = new Map<string, Detection[]>();
const CACHE_LIMIT = 5000;
/** Texts per request: a question asked during a long check waits for one batch, not for all of them. */
let batchSize = 8;

function setStatus(next: NameFinderState) {
    status = next;
    for (const listener of listeners) listener();
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** As much of a Worker as this uses: the eval harness compiles this file without the DOM's types. */
interface WorkerLike {
    postMessage(message: ToNameWorker): void;
    terminate(): void;
    onmessage: ((event: { data: FromNameWorker }) => void) | null;
    onerror: ((event: { message?: string }) => void) | null;
}
const hasWorkers = () => 'Worker' in globalThis;

/** The worker's script never ran, as in a webview without module workers: the model runs on this thread instead. */
let workerBroken = false;

function workerRunner(): Runner {
    const { Worker } = globalThis as unknown as { Worker: new (url: URL, options: { type: 'module'; name: string }) => WorkerLike };
    // Written out whole: Vite finds the worker's file by this exact shape.
    const worker = new Worker(new URL('./names.worker.ts', import.meta.url), { type: 'module', name: 'name-finder' });
    let started = false;
    let loaded = false;
    const waiting = new Map<number, { resolve: (spans: Detection[][]) => void; reject: (error: Error) => void }>();
    let loading: { resolve: (batch: number) => void; reject: (error: Error) => void; onProgress: (percent: number) => void } | null = null;
    let next = 0;
    worker.onmessage = ({ data: m }) => {
        started = true;
        if (m.type === 'progress') loading?.onProgress(m.progress);
        else if (m.type === 'loaded') {
            loaded = true;
            loading?.resolve(m.batch);
        } else if (m.type === 'failed') loading?.reject(new Error(m.error));
        else {
            const call = waiting.get(m.id);
            waiting.delete(m.id);
            if ('spans' in m) call?.resolve(m.spans);
            else call?.reject(new Error(m.error));
        }
    };
    // The script did not load, or it crashed: nothing it still owes will come, and the next load starts a new one.
    worker.onerror = (event) => {
        const error = new Error(event.message || 'The name finder stopped.');
        if (!started) workerBroken = true;
        loading?.reject(error);
        for (const call of waiting.values()) call.reject(error);
        waiting.clear();
        worker.terminate();
        runner = null;
        if (!loaded) return; // load() says what happened, and tries again in place.
        ready = null;
        setStatus({ state: 'failed', error: error.message });
    };
    const post = (message: ToNameWorker) => worker.postMessage(message);
    return {
        load: (onProgress) =>
            new Promise((resolve, reject) => {
                loading = { resolve, reject, onProgress };
                post({ type: 'load' });
            }),
        find: (texts, question) =>
            new Promise((resolve, reject) => {
                const id = next++;
                waiting.set(id, { resolve, reject });
                post({ type: 'find', id, texts, question });
            }),
    };
}

/** Imported here and not at the top: transformers.js is large, and optional where litedb-mcp runs. */
function inPlaceRunner(): Runner {
    const model = import('./nameModel');
    return {
        load: async (onProgress) => (await (await model).loadNameModel(onProgress)).batch,
        find: async (texts, question) => (await model).namesIn(texts, question),
    };
}

let runner: Runner | null = null;
let ready: Promise<Runner | null> | null = null;

function load(): Promise<Runner | null> {
    if (ready) return ready;
    setStatus({ state: 'loading' });
    const start = async (): Promise<Runner> => {
        const r = (runner ??= hasWorkers() && !workerBroken ? workerRunner() : inPlaceRunner());
        batchSize = await r.load((progress) => setStatus({ state: 'loading', progress }));
        return r;
    };
    ready = start()
        .catch((error: unknown) => {
            if (!workerBroken || runner) throw error;
            return start();
        })
        .then(
            (r) => {
                setStatus({ state: 'ready' });
                return r;
            },
            (error: unknown) => {
                setStatus({ state: 'failed', error: errorText(error) });
                // Tried again next time: the computer may be back online.
                ready = null;
                return null;
            },
        );
    return ready;
}

export const nameFinder = {
    status: (): NameFinderState => status,
    subscribe(listener: () => void): () => void {
        listeners.add(listener);
        return () => listeners.delete(listener);
    },
    /** Load the model ahead of the first text, when something was just turned on that will need it. */
    prepare: async (): Promise<void> => void (await load()),
};

/**
 * Spans to mask in each text, in order. `question` is for what a user asks, where
 * a weak guess is enough (QUESTION_SCORE in nameModel.ts). Loads the model on first
 * use; when it cannot load (offline, Hugging Face blocked), every text gets no spans
 * and `nameFinder.status()` says why, so the caller can say names were not checked.
 */
export async function findNames(texts: string[], { question = false }: { question?: boolean } = {}): Promise<Detection[][]> {
    if (!texts.length) return [];
    const finder = await load();
    if (!finder) return texts.map(() => []);
    const key = (text: string) => (question ? `? ${text}` : text);
    // Taken from the cache up front: a long list must not push out its own first answers.
    const found = new Map<string, Detection[]>();
    const missing: string[] = [];
    for (const text of new Set(texts)) {
        const cached = cache.get(key(text));
        if (cached) found.set(text, cached);
        else missing.push(text);
    }
    for (let i = 0; i < missing.length; i += batchSize) {
        const batch = missing.slice(i, i + batchSize);
        const spans = await finder.find(batch, question);
        batch.forEach((text, j) => {
            found.set(text, spans[j]);
            if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
            cache.set(key(text), spans[j]);
        });
    }
    return texts.map((text) => found.get(text) ?? []);
}
