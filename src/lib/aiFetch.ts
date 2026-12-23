// AI requests go out from Rust, not from the page: the page's own rules let it
// reach almost nothing. This is `fetch` for the OpenAI SDK, over that. A
// request that asks for a stream gets its reply as it arrives.

import { Channel, invoke } from '@tauri-apps/api/core';

/** A reply passed on by `proxy_stream` (main.rs). How it ended comes the same way, so it cannot overtake the text. */
export type ProxyEvent =
    | { kind: 'head'; status: number; statusText: string; headers: Record<string, string> }
    | { kind: 'text'; text: string }
    | { kind: 'end' }
    | { kind: 'failed'; message: string };

/** What `fetch` rejects with when its signal says stop, which the SDK knows. */
const stopped = () => new DOMException('Stopped', 'AbortError');

/** Statuses a Response may not have a body with. */
const NO_BODY = new Set([204, 205, 304]);

function respond(body: BodyInit | null, head: { status: number; statusText: string; headers: Record<string, string> }): Response {
    return new Response(NO_BODY.has(head.status) ? null : body, { status: head.status, statusText: head.statusText, headers: head.headers });
}

/**
 * A Response whose body fills as events come in. `start` sends the request
 * and is given where to report; `cancel` hangs up. Resolves with the status
 * and headers, as fetch does, before there is any body.
 */
export function streamedResponse(start: (onEvent: (event: ProxyEvent) => void) => Promise<unknown>, cancel: () => void, signal?: AbortSignal | null): Promise<Response> {
    return new Promise((resolve, reject) => {
        const encoder = new TextEncoder();
        let body!: ReadableStreamDefaultController<Uint8Array>;
        let begun = false;
        let over = false;
        // The SDK stops reading at the reply's last line, a moment before the request ends. That is no reason
        // to hang up: when it wants that, it aborts the signal.
        let unread = false;
        const stream = new ReadableStream<Uint8Array>({
            start: (controller) => {
                body = controller;
            },
            cancel: () => {
                unread = true;
            },
        });
        const finish = (end: () => void) => {
            if (over) return;
            over = true;
            signal?.removeEventListener('abort', stop);
            if (!unread) end();
        };
        // Once there is a Response it is too late to reject: its body is what fails.
        const fail = (error: unknown) =>
            finish(() => {
                reject(error);
                body.error(error);
            });
        const stop = () => {
            if (!over) cancel();
            fail(stopped());
        };
        if (signal?.aborted) {
            fail(stopped());
            return;
        }
        signal?.addEventListener('abort', stop, { once: true });
        start((event) => {
            if (over) return;
            if (event.kind === 'head') {
                begun = true;
                resolve(respond(stream, event));
            } else if (event.kind === 'text') {
                if (!unread) body.enqueue(encoder.encode(event.text));
            } else if (event.kind === 'end') {
                finish(() => body.close());
            } else {
                fail(begun ? new Error('The connection broke off partway through the reply. Try again.') : new Error(event.message));
            }
        }).catch(fail);
    });
}

/** Settles as `work` does, or as soon as the signal says stop: the request itself may take a while longer to end. */
function orStopped<T>(work: Promise<T>, signal?: AbortSignal | null): Promise<T> {
    if (!signal) return work;
    return new Promise((resolve, reject) => {
        const stop = () => reject(stopped());
        if (signal.aborted) return stop();
        signal.addEventListener('abort', stop, { once: true });
        work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
}

const asksForStream = (body: string | null): boolean => {
    try {
        return body !== null && (JSON.parse(body) as { stream?: unknown }).stream === true;
    } catch {
        return false;
    }
};

export async function aiFetch(url: string, init: { method?: string; headers: Record<string, string>; body?: unknown; signal?: AbortSignal | null }): Promise<Response> {
    const request = { url, method: init.method ?? 'GET', headers: init.headers, body: init.body ? String(init.body) : null };
    if (asksForStream(request.body)) {
        const id = crypto.randomUUID();
        return streamedResponse(
            (onEvent) => {
                const channel = new Channel<ProxyEvent>();
                channel.onmessage = onEvent;
                return invoke('proxy_stream', { ...request, id, onEvent: channel });
            },
            () => void invoke('proxy_cancel', { id }).catch((error: unknown) => console.warn('Stopping an AI reply failed:', error)),
            init.signal,
        );
    }
    const reply = await orStopped(invoke<{ status: number; statusText: string; headers: Record<string, string>; body: string }>('proxy_request', request), init.signal);
    return respond(reply.body, reply);
}
