// The SQL editor: CodeMirror 6 with the connection's dialect and schema.
//
// Each query tab keeps its own editor state (text, cursor, undo history), so
// switching tabs is not an edit and Ctrl+Z still works where you left off.

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Compartment, EditorSelection, EditorState, Prec, type Extension } from '@codemirror/state';
import {
  EditorView,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  placeholder as placeholderExt,
  rectangularSelection,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { MSSQL, MySQL, PLSQL, PostgreSQL, SQLDialect, SQLite, sql, type SQLNamespace } from '@codemirror/lang-sql';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type CompletionSource } from '@codemirror/autocomplete';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { diagnosticCount, lintGutter, setDiagnostics } from '@codemirror/lint';
import { tags as t } from '@lezer/highlight';
import type { AiSpan, TextChange } from '@/lib/authorship';
import type { SqlDialect } from '@/lib/schemaTypes';
import { columnOptions, type ColumnCatalog } from '@/lib/sqlComplete';
import { InlineSuggester, type InlinePrompt } from '@/lib/inlineSuggest';
import { addWritten, authorship, changesOf, writtenSpans } from './authorshipField';
import { ghostText, setGhost } from './ghostText';

/** Where inline suggestions come from, and whether they are on. */
export interface InlineSuggestionSource {
  /** Read before each request, so the setting applies at the next pause. */
  enabled(): boolean;
  suggest(prompt: InlinePrompt): Promise<string | null>;
}

export interface SqlCodeEditorHandle {
  focus(): void;
  getValue(): string;
  getSelection(): { from: number; to: number; text: string };
  getCursor(): number;
  /** Replace part of the text. `written` is what a model wrote of it, at its place in the new text. */
  replaceRange(from: number, to: number, text: string, written?: AiSpan[]): void;
  /** Mark text already in the editor as a model's: an accepted suggestion. */
  markWritten(spans: AiSpan[]): void;
  /** The text models wrote, as it stands now: read this rather than the tab, which lags a render. */
  written(): AiSpan[];
  /** Put a red underline (and gutter marker) over part of the text. */
  markError(from: number, to: number, message: string): void;
  clearErrors(): void;
  select(from: number, to: number): void;
}

/** What an edit did, besides leaving `value`. */
export interface EditorEdit {
  /** The ranges it changed, to follow a place in the text through it. */
  changes: TextChange[];
  /** The text models wrote, after it. */
  written: AiSpan[];
}

export interface SqlCodeEditorProps {
  /** Which tab's state to show. Changing it swaps the whole editor state. */
  docKey: string;
  value: string;
  /** What models wrote of `value`, for a tab whose editor state is made from it; edits keep it after that. */
  written?: AiSpan[];
  onChange: (value: string, edit: EditorEdit) => void;
  dialect: SqlDialect;
  schema: SQLNamespace;
  defaultSchema?: string;
  /** Tables and columns for bare column completion; see sqlComplete. */
  catalog?: ColumnCatalog | null;
  placeholder?: string;
  /** Ghost-text suggestions; null turns them off for this editor (a production connection). */
  inlineSuggestions?: InlineSuggestionSource | null;
  /** A suggestion went in with Tab, at `from..to`: SQL a model wrote. */
  onSuggestionAccepted?: (from: number, to: number) => void;
  onRunStatement: () => void;
  onRunAll: () => void;
  onAi: () => void;
  onExplain: () => void;
  /** The cursor moved without the text changing. Called often: keep it cheap. */
  onCursorMove?: () => void;
}

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier], color: 'hsl(var(--sql-keyword))', fontWeight: '500' },
  { tag: [t.string, t.special(t.string), t.character], color: 'hsl(var(--sql-string))' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'hsl(var(--sql-number))' },
  { tag: [t.lineComment, t.blockComment, t.comment], color: 'hsl(var(--sql-comment))', fontStyle: 'italic' },
  { tag: [t.standard(t.name), t.function(t.variableName)], color: 'hsl(var(--sql-function))' },
  { tag: [t.typeName, t.className], color: 'hsl(var(--sql-type))' },
  { tag: [t.special(t.name), t.special(t.variableName)], color: 'hsl(var(--foreground))' },
  { tag: [t.operator, t.punctuation, t.separator, t.paren, t.brace, t.squareBracket], color: 'hsl(var(--muted-foreground))' },
]);

const theme = EditorView.theme({
  '&': {
    height: '100%',
    fontSize: '13px',
    backgroundColor: 'hsl(var(--background))',
    color: 'hsl(var(--foreground))',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: "ui-monospace, 'Cascadia Mono', SFMono-Regular, Consolas, monospace",
    lineHeight: '1.6',
  },
  '.cm-content': { caretColor: 'hsl(var(--foreground))', padding: '10px 0' },
  '.cm-gutters': {
    backgroundColor: 'hsl(var(--background))',
    color: 'hsl(var(--muted-foreground) / 0.55)',
    border: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 14px' },
  '.cm-activeLine': { backgroundColor: 'hsl(var(--foreground) / 0.035)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'hsl(var(--foreground) / 0.8)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'hsl(var(--foreground))' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'hsl(var(--key) / 0.22) !important',
  },
  '.cm-selectionMatch': { backgroundColor: 'hsl(var(--key) / 0.12)' },
  '.cm-matchingBracket': { backgroundColor: 'hsl(var(--key) / 0.18)', outline: 'none' },
  '.cm-placeholder': { color: 'hsl(var(--muted-foreground) / 0.7)' },
  '.cm-tooltip': {
    backgroundColor: 'hsl(var(--popover))',
    color: 'hsl(var(--popover-foreground))',
    border: '1px solid hsl(var(--border))',
    borderRadius: '6px',
    overflow: 'hidden',
  },
  '.cm-tooltip-autocomplete > ul': { fontFamily: "ui-monospace, 'Cascadia Mono', SFMono-Regular, Consolas, monospace", maxHeight: '18em' },
  '.cm-tooltip-autocomplete > ul > li': { padding: '2px 8px !important' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'hsl(var(--accent))',
    color: 'hsl(var(--accent-foreground))',
  },
  '.cm-completionDetail': { color: 'hsl(var(--muted-foreground))', fontStyle: 'normal', marginLeft: '0.75em' },
  '.cm-panels': { backgroundColor: 'hsl(var(--card))', color: 'hsl(var(--foreground))', borderColor: 'hsl(var(--border))' },
  '.cm-panels input, .cm-panels button': { fontSize: '12px' },
  '.cm-searchMatch': { backgroundColor: 'hsl(var(--key) / 0.25)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'hsl(var(--key) / 0.45)' },
  '.cm-lintRange-error': {
    backgroundImage: 'none',
    textDecoration: 'underline wavy hsl(var(--destructive))',
    textUnderlineOffset: '3px',
  },
  '.cm-diagnostic-error': { borderLeftColor: 'hsl(var(--destructive))' },
});

/**
 * SQLite as lang-sql defines it, except for how completed names are quoted.
 * Its stock dialect quotes any name with a capital letter in backticks, so
 * `Suppliers` went in as `` `Suppliers` ``. SQLite names are case-insensitive,
 * so they go in as written, and a name that does need quoting (a space, say)
 * gets standard double quotes. Backticks still read as quotes when typed.
 */
const SQLiteDialect = SQLDialect.define({ ...SQLite.spec, identifierQuotes: '"`', caseInsensitiveIdentifiers: true });

// Brackets first: what a name that needs quotes is completed with.
const SqlServerDialect = SQLDialect.define({ ...MSSQL.spec, keywords: `${MSSQL.spec.keywords} explain`, identifierQuotes: '["', doubleQuotedStrings: false, caseInsensitiveIdentifiers: true });
// lang-sql's is SQL*Plus's words and takes "a name" for a string.
const OracleDialect = SQLDialect.define({
  ...PLSQL.spec,
  keywords: `${PLSQL.spec.keywords} apply connect_by_root cross explain fetch first flashback following full inner join left listagg matched merge minus model natural next nulls offset only outer over partition percent pivot preceding purge qualify recursive returning right rownum rows sysdate systimestamp ties unbounded unpivot using within dual`,
  builtin: '',
  doubleQuotedStrings: false,
  identifierQuotes: '"',
  caseInsensitiveIdentifiers: true,
});

const LANGUAGES: Record<SqlDialect, SQLDialect> = {
  sqlite: SQLiteDialect,
  postgres: PostgreSQL,
  mysql: MySQL,
  mssql: SqlServerDialect,
  oracle: OracleDialect,
};

/**
 * Bare column names from the tables the statement reads, next to lang-sql's
 * own completions (keywords, tables, and columns after `table.`).
 */
function columnSource(catalog: () => ColumnCatalog | null): CompletionSource {
  return (context) => {
    const current = catalog();
    if (!current || current.tables.length === 0) return null;
    const word = context.matchBefore(/[A-Za-z_][A-Za-z0-9_$]*/);
    if (!word && !context.explicit) return null;
    const from = word ? word.from : context.pos;
    // After `orders.` lang-sql completes the column; inside quotes a name is being spelled out.
    const before = context.state.sliceDoc(Math.max(0, from - 1), from);
    if (before === '.' || before === '"' || before === '`') return null;
    let node = syntaxTree(context.state).resolveInner(context.pos, -1);
    while (node.parent && node.name !== 'Statement') node = node.parent;
    const start = node.name === 'Statement' ? node.from : 0;
    const end = node.name === 'Statement' ? node.to : context.state.doc.length;
    const options = columnOptions(current, context.state.sliceDoc(start, end), from - start);
    if (!options || options.length === 0) return null;
    return {
      from,
      options: options.map((o) => ({
        label: o.label,
        ...(o.display ? { displayLabel: o.display } : {}),
        apply: o.apply,
        detail: o.detail,
        boost: o.boost,
        type: 'property',
      })),
      validFor: /^[A-Za-z0-9_$]*$/,
    };
  };
}

function languageFor(dialect: SqlDialect, schema: SQLNamespace, defaultSchema: string | undefined, catalog: () => ColumnCatalog | null): Extension {
  const lang = LANGUAGES[dialect];
  return [
    sql({ dialect: lang, schema, defaultSchema, upperCaseKeywords: true }),
    lang.language.data.of({ autocomplete: columnSource(catalog) }),
  ];
}

export const SqlCodeEditor = forwardRef<SqlCodeEditorHandle, SqlCodeEditorProps>(function SqlCodeEditor(
  {
    docKey,
    value,
    written,
    onChange,
    dialect,
    schema,
    defaultSchema,
    catalog = null,
    placeholder,
    inlineSuggestions = null,
    onSuggestionAccepted,
    onRunStatement,
    onRunAll,
    onAi,
    onExplain,
    onCursorMove,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const languageRef = useRef(new Compartment());
  const placeholderRef = useRef(new Compartment());
  const states = useRef(new Map<string, EditorState>());
  const currentKey = useRef(docKey);
  /**
   * The text this editor last reported through onChange. React hands it back
   * as `value` a render later, by which time fast typing may have moved on;
   * writing that echo back would drop keystrokes, so only a `value` that
   * differs from what we sent counts as a change from outside.
   */
  const lastEmitted = useRef(value);
  // Read when a tab's state is made, with `value`: what models wrote of it.
  const writtenRef = useRef(written);
  writtenRef.current = written;
  const handlers = useRef({ onChange, onRunStatement, onRunAll, onAi, onExplain, onSuggestionAccepted, onCursorMove });
  handlers.current = { onChange, onRunStatement, onRunAll, onAi, onExplain, onSuggestionAccepted, onCursorMove };
  // Read on each pause, like the catalog, so switching connections needs no reconfigure.
  const inlineRef = useRef(inlineSuggestions);
  inlineRef.current = inlineSuggestions;
  // One per editor, shared by its tabs: the request in flight, cached answers, the pause after a failure.
  const [suggester] = useState(
    () => new InlineSuggester((prompt) => inlineRef.current?.suggest(prompt) ?? Promise.resolve(null)),
  );
  const languageConfig = useRef({ dialect, schema, defaultSchema, placeholder });
  languageConfig.current = { dialect, schema, defaultSchema, placeholder };
  // Read by the column completion source on each request, so new columns need no reconfigure.
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const getCatalog = useRef(() => catalogRef.current).current;

  const createState = (doc: string): EditorState => {
    const config = languageConfig.current;
    return EditorState.create({
      doc,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        syntaxHighlighting(highlight),
        bracketMatching(),
        closeBrackets(),
        // Before autocompletion: Esc clears a suggestion before the popup's own Esc runs.
        ghostText({
          suggester,
          enabled: () => inlineRef.current?.enabled() ?? false,
          dialect: () => languageConfig.current.dialect,
          catalog: getCatalog,
          onAccept: (from, to) => handlers.current.onSuggestionAccepted?.(from, to),
        }),
        autocompletion({ activateOnTyping: true, icons: false }),
        rectangularSelection(),
        crosshairCursor(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        lintGutter(),
        authorship(writtenRef.current ?? []),
        theme,
        languageRef.current.of(languageFor(config.dialect, config.schema, config.defaultSchema, getCatalog)),
        placeholderRef.current.of(placeholderExt(config.placeholder ?? '')),
        // Ahead of the defaults, so Mod-Enter runs instead of inserting a line.
        Prec.highest(
          keymap.of([
            { key: 'Mod-Enter', run: () => (handlers.current.onRunStatement(), true) },
            { key: 'Shift-Mod-Enter', run: () => (handlers.current.onRunAll(), true) },
            { key: 'F5', run: () => (handlers.current.onRunAll(), true) },
            { key: 'Mod-k', run: () => (handlers.current.onAi(), true) },
            { key: 'Mod-Shift-e', run: () => (handlers.current.onExplain(), true) },
          ]),
        ),
        keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...completionKeymap, indentWithTab]),
        EditorView.updateListener.of((update) => {
          // A click or an arrow key: an edit reports through onChange instead.
          if (update.selectionSet && !update.docChanged) handlers.current.onCursorMove?.();
          // Marking an accepted suggestion changes who wrote the text, not the text.
          const now = writtenSpans(update.state);
          if (!update.docChanged && now === writtenSpans(update.startState)) return;
          const text = update.state.doc.toString();
          lastEmitted.current = text;
          handlers.current.onChange(text, { changes: update.docChanged ? changesOf(update.changes) : [], written: now });
          // An edit makes the last error's position meaningless. Cleared on
          // the next tick: dispatching inside an update listener is not allowed.
          // Counted in the state rather than remembered here, since a tab
          // switched back to brings its underline with it.
          if (update.docChanged && diagnosticCount(update.state) > 0) {
            const view = update.view;
            queueMicrotask(() => view.dispatch(setDiagnostics(view.state, [])));
          }
        }),
      ],
    });
  };

  useEffect(() => {
    if (!hostRef.current) return;
    const view = new EditorView({ state: createState(value), parent: hostRef.current });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // The view lives for the component; tab switches swap its state below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Switch tabs: keep the old tab's state, restore or create the new one's.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || docKey === currentKey.current) return;
    states.current.set(currentKey.current, view.state);
    currentKey.current = docKey;
    lastEmitted.current = value;
    const saved = states.current.get(docKey);
    view.setState(saved && saved.doc.toString() === value ? saved : createState(value));
    // Settings may have changed while the tab was away, and a suggestion it showed then is stale.
    view.dispatch({
      effects: [languageRef.current.reconfigure(languageFor(dialect, schema, defaultSchema, getCatalog)), setGhost.of(null)],
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey]);

  // Off for this connection now (tagged production): take down what is showing.
  useEffect(() => {
    if (!inlineSuggestions) viewRef.current?.dispatch({ effects: setGhost.of(null) });
  }, [inlineSuggestions]);

  // Text replaced from outside (Text to SQL, history, a saved script).
  useEffect(() => {
    const view = viewRef.current;
    if (!view || value === lastEmitted.current) return;
    const current = view.state.doc.toString();
    lastEmitted.current = value;
    if (current !== value) {
      view.dispatch({ changes: { from: 0, to: current.length, insert: value }, selection: EditorSelection.cursor(value.length) });
    }
  }, [value]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: languageRef.current.reconfigure(languageFor(dialect, schema, defaultSchema, getCatalog)) });
  }, [dialect, schema, defaultSchema, getCatalog]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: placeholderRef.current.reconfigure(placeholderExt(placeholder ?? '')) });
  }, [placeholder]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => viewRef.current?.focus(),
      getValue: () => viewRef.current?.state.doc.toString() ?? '',
      getSelection: () => {
        const state = viewRef.current?.state;
        if (!state) return { from: 0, to: 0, text: '' };
        const range = state.selection.main;
        return { from: range.from, to: range.to, text: state.sliceDoc(range.from, range.to) };
      },
      getCursor: () => viewRef.current?.state.selection.main.head ?? 0,
      replaceRange: (from, to, text, written = []) => {
        const view = viewRef.current;
        if (!view) return;
        view.dispatch({
          changes: { from, to, insert: text },
          selection: EditorSelection.range(from, from + text.length),
          effects: written.length > 0 ? addWritten.of(written) : [],
        });
        view.focus();
      },
      markWritten: (spans) => viewRef.current?.dispatch({ effects: addWritten.of(spans) }),
      written: () => (viewRef.current ? writtenSpans(viewRef.current.state) : []),
      markError: (from, to, message) => {
        const view = viewRef.current;
        if (!view) return;
        const length = view.state.doc.length;
        const start = Math.max(0, Math.min(from, length));
        const end = Math.max(start, Math.min(to, length));
        view.dispatch(setDiagnostics(view.state, [{ from: start, to: end === start ? Math.min(length, start + 1) : end, severity: 'error', message }]));
      },
      clearErrors: () => {
        const view = viewRef.current;
        if (view) view.dispatch(setDiagnostics(view.state, []));
      },
      select: (from, to) => {
        const view = viewRef.current;
        if (!view) return;
        view.dispatch({ selection: EditorSelection.range(from, to), scrollIntoView: true });
        view.focus();
      },
    }),
    [],
  );

  return <div ref={hostRef} className="h-full min-h-0 overflow-hidden" />;
});
