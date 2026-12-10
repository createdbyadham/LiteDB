// Who wrote which part of the SQL editor's text: you, or a model.
//
// The gate and the audit log both turn on that question (sqlPolicy.ts:
// provenance is part of the risk), and a tab is often a mix: your query, one
// Text to SQL put under it, your edits to that. So it is answered per
// statement, from the characters each model wrote. The editor keeps those as
// spans that follow every edit, and undo puts them back with the text
// (components/SqlEditor/authorshipField.ts). This file holds the rules, free of
// editor, browser and Tauri imports so the self-test can run them.
//
// The rule for a statement: it is the model's while the model wrote at least
// half of it, or while it still holds at least half of one answer the model
// wrote. Editing generated SQL does not make you its author (someone who
// tweaks one clause has not read the rest), so a tweak, an added clause or a
// cut one leave it the model's, and an accepted inline suggestion makes the
// statement you were typing the model's. Typing over most of it, or pasting
// your own over it, makes it yours. Ties go to the model: `ai` only ever
// tightens the gate. Text you type, paste or drop counts as yours, even a
// copy of the model's: 'user' in sqlPolicy.ts means typed or pasted.

import type { Provenance } from './sqlPolicy';

/** One edit as CodeMirror reports it: `fromA..toA` of the old text became `fromB..toB` of the new. */
export interface TextChange {
    fromA: number;
    toA: number;
    fromB: number;
    toB: number;
}

/** One answer a model put in the editor: a Text to SQL query, a fix, an accepted suggestion. */
export interface AiWriting {
    /** Tells one answer's spans from another's. */
    id: string;
    /** What the model was asked; null for an inline suggestion. */
    prompt: string | null;
    /** The model that wrote it; null for the configured one. */
    model: string | null;
    /** How much it wrote, whitespace not counted. */
    size: number;
}

/** Characters `from..to` of the text are as `writing` wrote them. */
export interface AiSpan {
    from: number;
    to: number;
    writing: AiWriting;
}

/** Who wrote a statement, as the gate and the audit log take it. */
export interface Author {
    provenance: Provenance;
    /** What the model was asked, for a model's statement. */
    prompt: string | null;
    /** The model, for a model's statement; null for the configured one. */
    model: string | null;
}

export const YOU: Author = { provenance: 'user', prompt: null, model: null };

const SPACE = /\s/;

/** Characters of `text` from `from` to `to` that are not whitespace: what counts as written. */
export function nonSpace(text: string, from: number, to: number): number {
    let n = 0;
    for (let i = Math.max(0, from); i < Math.min(to, text.length); i++) if (!SPACE.test(text[i])) n++;
    return n;
}

/** `text`, placed at `from`, as one answer a model just wrote. */
export function writtenAt(from: number, text: string, by: { prompt: string | null; model: string | null }): AiSpan {
    const id = `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    return { from, to: from + text.length, writing: { id, prompt: by.prompt, model: by.model, size: nonSpace(text, 0, text.length) } };
}

/**
 * Ranges after an edit. What an edit removed or typed over leaves its range,
 * and what it put in joins none: whoever typed or pasted it, it was not the
 * model (the editor marks text a model inserts itself). A range that text is
 * typed into splits around it. Ranges whose every character went are dropped.
 */
export function mapSpans<T extends { from: number; to: number }>(spans: readonly T[], changes: readonly TextChange[]): T[] {
    const out: T[] = [];
    for (const span of spans) {
        // `pos` is where the untouched rest of the span starts, in the old
        // text; `shift` is how far the changes before it moved the text.
        let pos = span.from;
        let shift = 0;
        let last: T | null = null;
        const keep = (from: number, to: number) => {
            // A deletion inside the span leaves its two sides touching: still one span.
            if (last && last.to === from) last.to = to;
            else out.push((last = { ...span, from, to }));
        };
        for (const change of changes) {
            if (change.fromA >= span.to) break;
            if (change.fromA > pos) keep(pos + shift, change.fromA + shift);
            pos = Math.max(pos, change.toA);
            shift += change.toB - change.fromB - (change.toA - change.fromA);
        }
        if (pos < span.to) keep(pos + shift, span.to + shift);
    }
    return out;
}

/** What an edit removed or typed over of `spans`, at its old place: what undo gives back with the text. */
export function removedSpans(spans: readonly AiSpan[], changes: readonly TextChange[]): AiSpan[] {
    const out: AiSpan[] = [];
    for (const change of changes) {
        for (const span of spans) {
            const from = Math.max(span.from, change.fromA);
            const to = Math.min(span.to, change.toA);
            if (from < to) out.push({ from, to, writing: span.writing });
        }
    }
    return out;
}

/**
 * Where `range` is after an edit: from its first character still there to its
 * last, with whatever was typed in between, or null once every character of
 * it has been deleted or typed over. The SQL editor follows the text an error
 * is about with it, and drops the error once none of that text is left
 * (components/SqlEditor/index.tsx).
 */
export function followRange(range: { from: number; to: number }, changes: readonly TextChange[]): { from: number; to: number } | null {
    const left = mapSpans([{ from: range.from, to: range.to }], changes);
    return left.length > 0 ? { from: left[0].from, to: left[left.length - 1].to } : null;
}

/** Who wrote `text` from `from` to `to`, one statement, by the rule at the top of this file. */
export function authorOf(text: string, spans: readonly AiSpan[], from: number, to: number): Author {
    const total = nonSpace(text, from, to);
    const own = new Map<string, { writing: AiWriting; chars: number }>();
    let written = 0;
    for (const span of spans) {
        const chars = nonSpace(text, Math.max(from, span.from), Math.min(to, span.to));
        if (chars === 0) continue;
        written += chars;
        const entry = own.get(span.writing.id);
        if (entry) entry.chars += chars;
        else own.set(span.writing.id, { writing: span.writing, chars });
    }
    let top: { writing: AiWriting; chars: number } | null = null;
    for (const entry of own.values()) if (!top || entry.chars > top.chars) top = entry;
    if (!top) return YOU;
    const mostly = written * 2 >= total;
    const holdsAnswer = [...own.values()].some((entry) => entry.chars * 2 >= entry.writing.size);
    return mostly || holdsAnswer ? { provenance: 'ai', prompt: top.writing.prompt, model: top.writing.model } : YOU;
}

/** Whether a model wrote any of the statements at `ranges`, which is what the tab's sparkle says. */
export function writtenByAi(text: string, spans: readonly AiSpan[], ranges: readonly { from: number; to: number }[]): boolean {
    return spans.length > 0 && ranges.some((range) => authorOf(text, spans, range.from, range.to).provenance === 'ai');
}

/** A run as a whole, for the gate: the model's if it wrote any statement in it. */
export function runAuthor(authors: readonly Author[]): Author {
    return authors.find((author) => author.provenance === 'ai') ?? YOU;
}

/** Spans read back with a saved tab, kept only where they still fit its text. */
export function storedSpans(value: unknown, length: number): AiSpan[] {
    if (!Array.isArray(value)) return [];
    const nullableText = (v: unknown) => v === null || typeof v === 'string';
    return value
        .filter((s): s is AiSpan => {
            const w = s?.writing;
            return (
                Number.isInteger(s?.from) && Number.isInteger(s?.to) && s.from >= 0 && s.from < s.to && s.to <= length &&
                typeof w?.id === 'string' && nullableText(w.prompt) && nullableText(w.model) && typeof w.size === 'number' && w.size > 0
            );
        })
        .map((s) => ({ from: s.from, to: s.to, writing: { id: s.writing.id, prompt: s.writing.prompt, model: s.writing.model, size: s.writing.size } }))
        .sort((a, b) => a.from - b.from);
}
