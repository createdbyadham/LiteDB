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
// It runs on the main thread: phase 1 asks it about a question, a few string
// literals and an error message, tens of milliseconds each, cached by value.

import { AutoModelForTokenClassification, AutoTokenizer } from '../transformersEnv';
import type { Detection, SensitiveKind } from './detect';

export const NAME_MODEL = { id: 'Mozilla/smart-pii-redactor-v1-onnx', dtype: 'q4', megabytes: 15 } as const;

/** The labels it masks. It also labels companies, products, places, dates and public names, which it keeps. */
const MASKED: Record<string, SensitiveKind> = {
    PERSON: 'name',
    STREET_ADDRESS: 'address',
    DOB: 'birthdate',
    ID_IN_CONTEXT: 'id',
    SECRET_IN_CONTEXT: 'password',
    USERNAME: 'username',
};

/** It reads at most 256 tokens at a time; this many characters stays well inside that. */
const WINDOW = 600;

export type NameFinderState =
    | { state: 'idle' }
    | { state: 'loading'; progress?: number }
    | { state: 'ready' }
    | { state: 'failed'; error: string };

type Tokenizer = Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>;
type Model = Awaited<ReturnType<typeof AutoModelForTokenClassification.from_pretrained>>;

let status: NameFinderState = { state: 'idle' };
let loading: Promise<{ tokenizer: Tokenizer; model: Model; idToToken: Map<number, string> } | null> | null = null;
const listeners = new Set<() => void>();
const cache = new Map<string, Detection[]>();
const CACHE_LIMIT = 2000;

function setStatus(next: NameFinderState) {
    status = next;
    for (const listener of listeners) listener();
}

export const nameFinder = {
    status: (): NameFinderState => status,
    subscribe(listener: () => void): () => void {
        listeners.add(listener);
        return () => listeners.delete(listener);
    },
};

function load() {
    if (loading) return loading;
    setStatus({ state: 'loading' });
    loading = (async () => {
        try {
            const progress_callback = (p: { status?: string; progress?: number; file?: string }) => {
                if (p.status === 'progress' && typeof p.progress === 'number' && p.file?.endsWith('.onnx')) {
                    setStatus({ state: 'loading', progress: p.progress });
                }
            };
            const tokenizer = await AutoTokenizer.from_pretrained(NAME_MODEL.id, { progress_callback });
            const model = await AutoModelForTokenClassification.from_pretrained(NAME_MODEL.id, { dtype: NAME_MODEL.dtype, progress_callback });
            const vocab = tokenizer.get_vocab() as Map<string, number> | Record<string, number>;
            const entries = vocab instanceof Map ? [...vocab] : Object.entries(vocab);
            const idToToken = new Map(entries.map(([token, id]) => [Number(id), token]));
            setStatus({ state: 'ready' });
            return { tokenizer, model, idToToken };
        } catch (error) {
            setStatus({ state: 'failed', error: error instanceof Error ? error.message : String(error) });
            loading = null;
            return null;
        }
    })();
    return loading;
}

/** Lower-cased, accents removed, with a map back to positions in the original. */
function normalized(text: string): { out: string; map: number[] } {
    let out = '';
    const map: number[] = [];
    for (let i = 0; i < text.length; i++) {
        const plain = text[i].normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
        for (const ch of plain) {
            out += ch;
            map.push(i);
        }
    }
    map.push(text.length);
    return { out, map };
}

/**
 * How sure the model has to be that a word of a question is part of a name.
 * Questions are short and often lower case, and its best guess for "How many
 * orders has Grace Okoro placed?" is a public figure, or nothing. Measured on
 * 20 names in 7 questions each: going by its best guess hid 88 of 140 names,
 * and 31 in lower case; this, with public names counted, hides 136 and 120,
 * and none of the 109 Text to SQL benchmark questions gets a false alarm.
 */
const QUESTION_SCORE = 0.15;

/** The chance a token is part of a person's name, famous or not. */
function nameScore(data: Float32Array, at: number, labels: number, id2label: Record<number, string>): number {
    let max = -Infinity;
    for (let k = 0; k < labels; k++) max = Math.max(max, data[at + k]);
    let sum = 0;
    let name = 0;
    for (let k = 0; k < labels; k++) {
        const p = Math.exp(data[at + k] - max);
        sum += p;
        if (/-(PERSON|PUBLIC_NAME)$/.test(id2label[k] ?? '')) name += p;
    }
    return name / sum;
}

async function spansIn(text: string, loaded: NonNullable<Awaited<ReturnType<typeof load>>>, question: boolean): Promise<Detection[]> {
    const { tokenizer, model, idToToken } = loaded;
    const enc = tokenizer(text);
    const ids = Array.from(enc.input_ids.data as ArrayLike<number | bigint>, Number);
    const { logits } = (await model(enc)) as { logits: { dims: number[]; data: Float32Array } };
    const [, seq, labels] = logits.dims;
    const id2label = (model.config as unknown as { id2label: Record<number, string> }).id2label;
    const { out, map } = normalized(text);
    let cursor = 0;
    const placed = ids.map((id, i) => {
        let best = 0;
        for (let k = 1; k < labels; k++) if (logits.data[i * labels + k] > logits.data[i * labels + best]) best = k;
        let label = id2label[best] ?? 'O';
        // Inside a name every token is I-: the model splits one name between several B- labels when unsure.
        if (question && !(label.slice(2) in MASKED && label.slice(2) !== 'PERSON') && nameScore(logits.data, i * labels, labels, id2label) >= QUESTION_SCORE) label = 'I-PERSON';
        const token = idToToken.get(id) ?? '';
        if (i === 0 || i === seq - 1 || /^<\/?s>$|^<pad>$|^<unk>$/.test(token)) return { label: 'O', start: -1, end: -1 };
        const clean = token.replace(/^▁/, '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
        const at = clean ? out.indexOf(clean, cursor) : -1;
        if (at < 0) return { label: 'O', start: -1, end: -1 };
        cursor = at + clean.length;
        return { label, start: map[at], end: map[at + clean.length - 1] + 1 };
    });
    const spans: Detection[] = [];
    let open: (Detection & { type: string }) | null = null;
    for (const p of placed) {
        const m = /^([BIES])-(.+)$/.exec(p.label);
        if (!m || p.start < 0) {
            if (open) spans.push(open);
            open = null;
            continue;
        }
        const [, tag, type] = m;
        if (open && open.type === type && (tag === 'I' || tag === 'E')) open.end = Math.max(open.end, p.end);
        else {
            if (open) spans.push(open);
            open = { type, kind: MASKED[type] ?? 'value', start: p.start, end: p.end };
        }
    }
    if (open) spans.push(open);
    return spans
        .filter((s) => (s as Detection & { type: string }).type in MASKED)
        .map(({ start, end, kind }) => ({ start, end, kind }));
}

/** Split long text at spaces so each piece fits the model's window. */
function windows(text: string): { offset: number; text: string }[] {
    if (text.length <= WINDOW) return [{ offset: 0, text }];
    const out: { offset: number; text: string }[] = [];
    let at = 0;
    while (at < text.length) {
        let end = Math.min(text.length, at + WINDOW);
        if (end < text.length) {
            const space = text.lastIndexOf(' ', end);
            if (space > at + WINDOW / 2) end = space;
        }
        out.push({ offset: at, text: text.slice(at, end) });
        at = end;
    }
    return out;
}

/**
 * Spans to mask in each text, in order. `question` is for what a user asks, where
 * a weak guess is enough (QUESTION_SCORE). Loads the model on first use; when it
 * cannot load (offline, Hugging Face blocked), every text gets no spans and
 * `nameFinder.status()` says why, so the caller can say names were not checked.
 */
export async function findNames(texts: string[], { question = false }: { question?: boolean } = {}): Promise<Detection[][]> {
    if (!texts.length) return [];
    const loaded = await load();
    if (!loaded) return texts.map(() => []);
    const results: Detection[][] = [];
    for (const text of texts) {
        const key = question ? `? ${text}` : text;
        const cached = cache.get(key);
        if (cached) {
            results.push(cached);
            continue;
        }
        const spans: Detection[] = [];
        for (const w of windows(text)) {
            for (const s of await spansIn(w.text, loaded, question)) spans.push({ ...s, start: s.start + w.offset, end: s.end + w.offset });
        }
        if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
        cache.set(key, spans);
        results.push(spans);
    }
    return results;
}
