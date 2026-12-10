// The editor side of lib/authorship.ts: the characters each model wrote, kept
// in the tab's editor state as spans that follow every edit.
//
// Undo matters here. Typing over a model's DELETE takes its characters out of
// the spans; Ctrl+Z puts the DELETE back, and without the spans coming back
// too it would run as yours, unasked in Unrestricted. So an edit that removes
// a model's text leaves an effect in the history that marks it again on undo,
// and redo's own edit removes it again.

import { StateEffect, StateField, type ChangeDesc, type EditorState, type Extension } from '@codemirror/state';
import { invertedEffects } from '@codemirror/commands';
import { mapSpans, removedSpans, type AiSpan, type TextChange } from '@/lib/authorship';

/** An edit's changed ranges, as lib/authorship.ts reads them. */
export function changesOf(changes: ChangeDesc): TextChange[] {
  const out: TextChange[] = [];
  changes.iterChangedRanges((fromA, toA, fromB, toB) => out.push({ fromA, toA, fromB, toB }));
  return out;
}

/** Text a model wrote, at its place once the transaction's own changes are made. */
export const addWritten = StateEffect.define<AiSpan[]>({
  map: (spans, mapping) => {
    const mapped = mapSpans(spans, changesOf(mapping));
    return mapped.length > 0 ? mapped : undefined;
  },
});

const writtenField = StateField.define<AiSpan[]>({
  create: () => [],
  update(spans, tr) {
    let next = tr.docChanged ? mapSpans(spans, changesOf(tr.changes)) : spans;
    for (const effect of tr.effects) {
      if (effect.is(addWritten)) next = [...next, ...effect.value].sort((a, b) => a.from - b.from);
    }
    return next;
  },
});

const restoredByUndo = invertedEffects.of((tr) => {
  if (!tr.docChanged) return [];
  const removed = removedSpans(tr.startState.field(writtenField), changesOf(tr.changes));
  return removed.length > 0 ? [addWritten.of(removed)] : [];
});

/** Spans for one tab's editor state, starting from those saved with the tab. */
export function authorship(initial: readonly AiSpan[]): Extension {
  return [writtenField.init(() => [...initial]), restoredByUndo];
}

/** The text a model wrote, as it stands in `state`. */
export function writtenSpans(state: EditorState): AiSpan[] {
  return state.field(writtenField, false) ?? [];
}
