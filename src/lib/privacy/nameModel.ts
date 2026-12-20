// The name model itself: loading it, and the spans it finds in a text. Run by
// names.worker.ts in the app, so a page of notes never freezes the window, and
// directly by the eval harness and litedb-mcp, where there is no window. Reach
// it through names.ts, which holds the cache and says how loading goes.

import { AutoModelForTokenClassification, AutoTokenizer } from '../transformersEnv';
import type { Detection, SensitiveKind } from './detect';

export const NAME_MODEL_ID = 'Mozilla/smart-pii-redactor-v1-onnx';
const DTYPE = 'q4';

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

type Tokenizer = Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>;
type Model = Awaited<ReturnType<typeof AutoModelForTokenClassification.from_pretrained>>;

interface Loaded {
    tokenizer: Tokenizer;
    model: Model;
    idToToken: Map<number, string>;
    /**
     * Texts it reads at once. Measured on 26-token notes, per text: on the GPU 3 ms
     * in batches of 32 and 44 ms alone, on the CPU 73 ms in batches of 8 and 147 alone.
     */
    batch: number;
}

let loading: Promise<Loaded> | null = null;

/** A real graphics card to run on. A software one is slower than the CPU. */
async function hasGpu(): Promise<boolean> {
    const gpu = (globalThis as { navigator?: { gpu?: { requestAdapter(): Promise<GpuAdapter | null> } } }).navigator?.gpu;
    if (!gpu) return false;
    try {
        const adapter = await gpu.requestAdapter();
        return !!adapter && !(adapter.isFallbackAdapter ?? adapter.info?.isFallbackAdapter);
    } catch {
        return false;
    }
}
interface GpuAdapter {
    isFallbackAdapter?: boolean;
    info?: { isFallbackAdapter?: boolean };
}

/** Load the model, from the cache after the first time. `onProgress` gets the percentage of the download. */
export function loadNameModel(onProgress?: (percent: number) => void): Promise<{ batch: number }> {
    loading ??= load(onProgress).catch((error: unknown) => {
        // The next request tries again: the computer may be back online.
        loading = null;
        throw error;
    });
    return loading;
}

async function load(onProgress?: (percent: number) => void): Promise<Loaded> {
    const progress_callback = (p: { status?: string; progress?: number; file?: string }) => {
        if (p.status === 'progress' && typeof p.progress === 'number' && p.file?.endsWith('.onnx')) onProgress?.(p.progress);
    };
    const tokenizer = await AutoTokenizer.from_pretrained(NAME_MODEL_ID, { progress_callback });
    const vocab = tokenizer.get_vocab() as Map<string, number> | Record<string, number>;
    const entries = vocab instanceof Map ? [...vocab] : Object.entries(vocab);
    const idToToken = new Map(entries.map(([token, id]) => [Number(id), token]));
    if (await hasGpu()) {
        try {
            const model = await AutoModelForTokenClassification.from_pretrained(NAME_MODEL_ID, { dtype: DTYPE, device: 'webgpu', progress_callback });
            const loaded = { tokenizer, model, idToToken, batch: 32 };
            if (await worksOn(loaded)) return loaded;
            console.warn('The name finder gives wrong answers on this graphics card, so it runs on the CPU.');
            await model.dispose();
        } catch (error) {
            console.warn('The name finder could not use the graphics card, so it runs on the CPU:', error);
        }
    }
    const model = await AutoModelForTokenClassification.from_pretrained(NAME_MODEL_ID, { dtype: DTYPE, progress_callback });
    return { tokenizer, model, idToToken, batch: 8 };
}

/**
 * Whether the model finds what it should here, alone and beside a longer text. A driver
 * that gets the arithmetic wrong would not fail: names would leave unmasked, and nothing
 * would say so.
 */
async function worksOn(loaded: Loaded): Promise<boolean> {
    const texts = ['Called Sara Haddad about the refund', 'The blue lamp is out of stock until the next delivery, so the order waits in the warehouse with the other two'];
    const [name, none] = await spansIn(texts, loaded, false);
    return name.some((s) => s.kind === 'name' && s.start === 7 && s.end === 18) && !none.length;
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

/** Spans in each text, read together. Each fits the model's window. */
async function spansIn(texts: string[], loaded: Loaded, question: boolean): Promise<Detection[][]> {
    const { tokenizer, model } = loaded;
    const enc = tokenizer(texts, { padding: true });
    const ids = Array.from(enc.input_ids.data as ArrayLike<number | bigint>, Number);
    const { logits } = (await model(enc)) as { logits: { dims: number[]; data: Float32Array } };
    const [, seq, labels] = logits.dims;
    return texts.map((text, row) => readSpans(text, ids.slice(row * seq, (row + 1) * seq), logits.data.subarray(row * seq * labels, (row + 1) * seq * labels), labels, loaded, question));
}

/** The spans one text's scores say. `data` holds `labels` scores for each of `ids`. */
function readSpans(text: string, ids: number[], data: Float32Array, labels: number, { model, idToToken }: Loaded, question: boolean): Detection[] {
    const id2label = (model.config as unknown as { id2label: Record<number, string> }).id2label;
    const { out, map } = normalized(text);
    let cursor = 0;
    const placed = ids.map((id, i) => {
        let best = 0;
        for (let k = 1; k < labels; k++) if (data[i * labels + k] > data[i * labels + best]) best = k;
        let label = id2label[best] ?? 'O';
        // Inside a name every token is I-: the model splits one name between several B- labels when unsure.
        if (question && !(label.slice(2) in MASKED && label.slice(2) !== 'PERSON') && nameScore(data, i * labels, labels, id2label) >= QUESTION_SCORE) label = 'I-PERSON';
        const token = idToToken.get(id) ?? '';
        // What the tokenizer puts around a text, and after a short one in a batch.
        if (i === 0 || /^<\/?s>$|^<pad>$|^<unk>$/.test(token)) return { label: 'O', start: -1, end: -1 };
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

/** Spans to mask in each text, in order. Loads the model when it is not loaded yet. */
export async function namesIn(texts: string[], question: boolean): Promise<Detection[][]> {
    await loadNameModel();
    const loaded = await (loading as Promise<Loaded>);
    const found: Detection[][] = texts.map(() => []);
    // Texts of about one length together: a batch is as wide as its longest.
    const pieces = texts.flatMap((text, of) => windows(text).map((w) => ({ ...w, of }))).sort((a, b) => a.text.length - b.text.length);
    for (let i = 0; i < pieces.length; i += loaded.batch) {
        const batch = pieces.slice(i, i + loaded.batch);
        const spans = await spansIn(batch.map((p) => p.text), loaded, question);
        batch.forEach((p, j) => found[p.of].push(...spans[j].map((s) => ({ ...s, start: s.start + p.offset, end: s.end + p.offset }))));
    }
    return found.map((spans) => spans.sort((a, b) => a.start - b.start));
}
