// What of a reply still being written can go on screen.
//
// Not everything the model has sent so far: half a number reads as another
// number, half a stand-in as nonsense, and a query in a ``` block is one Star
// is about to run, not its answer. So whole words, whole statements, and
// nothing that may still turn out to be a query, a wrong number or reasoning.
//
// Pure, so the self-test can cut an answer at every character.

import { withoutThinking } from '../promptBuilder';

/** The start of a stand-in, `<email_1` or `< name`, or of a tag such as `<think`, with its end still to come. */
const OPEN_TAG = /<\/?\s*(?:[a-z]+(?:_\d*\s*)?)?$/i;

/** A query without a fence: `SELECT ...`, `WITH recent AS (...`. */
const BARE_SQL = /^(?:select\b|with\s+(?:recursive\s+)?["`[]?\w+["`\]]?\s*(?:\([^)]*\)\s*)?as\b)/i;

/** `WITH t (a, b, c)`, which is a query if the next word is AS. */
const CTE_COLUMNS = /^with\s+(?:recursive\s+)?\S+\s*\([^)]*\)?\s*$/i;

/** A reply of a few words that starts like one. "With 12 orders, France leads" takes that many to tell apart. */
const maybeSql = (text: string) => BARE_SQL.test(text) || CTE_COLUMNS.test(text) || (/^with\b/i.test(text) && text.trim().split(/\s+/).length < 5);

/** A number that may go on after a space, as `1 170` does. The word after it settles that. */
const OPEN_NUMBER = /(^|\s|```)(?:(?!```)[^\s\d.,<>])*\d{1,3}(?:[ \u00a0\u202f]\d{3})*$/;

/** The mark of a list item whose words are still to come. */
const LONE_MARK = /(^|\n)[ \t]*(?:[-*•]|\d+[.)])$/;

/** Bold and code opened in the last line and not closed yet are closed, so their marks do not show until they are. */
function closeMarks(text: string): string {
    const from = text.lastIndexOf('\n') + 1;
    let line = text.slice(from);
    if (line.split('`').length % 2 === 0) line = line.endsWith('`') ? line.slice(0, -1) : `${line}\``;
    else if (line.split('**').length % 2 === 0) line = /\*\*\s*$/.test(line) ? line.replace(/\*\*\s*$/, '') : `${line.trimEnd()}**`;
    return text.slice(0, from) + line;
}

/** Whether a reply closes its reasoning without having opened it: the start was in the model's prompt template. */
export const closesOnly = (reply: string): boolean => reply.includes('</think>') && !reply.includes('<think>');

/**
 * What a whole reply says about whether its model does that, for the replies
 * after it: null while none has said. Reasoning cut off before its end looks
 * like any other text, so that settles nothing, and nor does a query sent
 * without a word from a model already known to.
 */
export function closesAfter(reply: { text: string; cut?: boolean }, was: boolean | null): boolean | null {
    if (reply.text.includes('</think>')) return closesOnly(reply.text);
    if (reply.cut) return was;
    return reply.text.trim() ? false : (was ?? false);
}

/** A reply that ran out of room, without the ``` block it was in the middle of: half an UPDATE can be one without its WHERE. */
export function withoutHalfBlock(reply: string): string {
    const fences = [...reply.matchAll(/```/g)];
    return fences.length % 2 ? reply.slice(0, fences[fences.length - 1].index) : reply;
}

export interface DraftOptions {
    /** The model closes its reasoning without opening it, or, when null, may: nothing shows until this reply has closed it. */
    closesThinking?: boolean | null;
    /** Whether the first ``` block, once whole, is one to run rather than part of the answer. */
    isQuery: (reply: string) => boolean;
    /** Where the first number starts that no query returned, or -1. It is not shown, nor what comes after it, until Star has looked again. */
    looseNumber?: (text: string) => number;
}

/** The part of `raw` to show, stand-ins still in it; empty while there is nothing to show. */
export function draftOf(raw: string, o: DraftOptions): string {
    // Up to the last space: the word after it may not be whole.
    const words = raw.slice(0, raw.search(/\s\S*$/) + 1);
    if ((o.closesThinking || o.closesThinking === null) && !words.includes('</think>')) return '';
    let text = withoutThinking(words).trimStart();
    // A block goes on screen when it is whole. An odd number of fences: the last one is still open.
    const fences = [...text.matchAll(/```/g)];
    if (fences.length % 2) text = text.slice(0, fences[fences.length - 1].index);
    if (fences.length > 1) {
        // The sentence before a query stays: it is Star saying what it will look at.
        if (o.isQuery(text)) text = text.slice(0, fences[0].index);
    } else if (maybeSql(text)) {
        return '';
    }
    const loose = o.looseNumber?.(text) ?? -1;
    if (loose !== -1) {
        // Up to the word it is in, which may be up against the end of a block.
        const block = text.lastIndexOf('```', loose);
        const after = block === -1 ? 0 : block + 3;
        text = text.slice(0, after) + text.slice(after, loose).replace(/\S+$/, '');
    }
    text = text.trimEnd().replace(OPEN_TAG, '');
    if (loose === -1) text = text.replace(OPEN_NUMBER, '$1');
    text = text.trimEnd().replace(LONE_MARK, '').trimEnd();
    return text.endsWith('```') ? text : closeMarks(text).trimEnd();
}
