// Where the text caret is on screen, so Star can watch the letters go in.

export interface CaretPoint {
    x: number;
    y: number;
}

/**
 * A key that changes the text: a character, a deletion, a new line or a
 * suggestion taken with Tab. Not a shortcut, though Ctrl+Alt is AltGr on
 * Windows, which types characters. An input method's keys say nothing here
 * ("Process"); what they put in arrives as an input event.
 */
export function typesText(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>): boolean {
    if (event.key === 'Backspace' || event.key === 'Delete') return true;
    const shortcut = event.metaKey || (event.ctrlKey && !event.altKey);
    return !shortcut && (event.key.length === 1 || event.key === 'Enter' || event.key === 'Tab');
}

const TEXT_INPUTS = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number']);

/** What decides where a letter lands in a field, copied to the stand-in that is measured. */
const TEXT_STYLE = [
    'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
    'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
    'font-family', 'font-size', 'font-style', 'font-weight', 'font-stretch', 'font-variant', 'font-feature-settings',
    'line-height', 'letter-spacing', 'word-spacing', 'text-indent', 'text-transform', 'text-align', 'tab-size', 'direction',
];

/** Past this much text, laying it out on every key costs more than a glance is worth. */
const MEASURED = 20_000;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/**
 * A field does not say where its caret is. Its text goes into a hidden copy
 * with the same type and width, and the caret's place in that is measured. All
 * of the text: what comes after the caret decides where a line breaks, and
 * where one that is centred or on the right starts.
 */
function inField(field: HTMLInputElement | HTMLTextAreaElement): CaretPoint {
    const box = field.getBoundingClientRect();
    const middle = box.top + box.height / 2;
    const multiline = field instanceof HTMLTextAreaElement;
    // An email or number input keeps its selection to itself: the end, then.
    const { value } = field;
    const at = field.selectionEnd ?? value.length;
    if (value.length > MEASURED) return { x: box.left + box.width / 2, y: middle };

    const copy = document.createElement('div');
    const style = getComputedStyle(field);
    for (const name of TEXT_STYLE) copy.style.setProperty(name, style.getPropertyValue(name));
    // Without a text area's scrollbar, which takes its room from the text. An input has none, and Chromium leaves its padding out of clientWidth.
    const width = multiline ? field.clientWidth + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth) : field.offsetWidth;
    Object.assign(copy.style, {
        position: 'fixed',
        left: '0',
        top: '0',
        width: `${width}px`,
        boxSizing: 'border-box',
        borderStyle: 'solid',
        visibility: 'hidden',
        pointerEvents: 'none',
        whiteSpace: multiline ? 'pre-wrap' : 'pre',
        overflowWrap: multiline ? 'break-word' : 'normal',
    });
    // A character of no width at the end, so an empty last line is a line.
    const text = document.createTextNode(`${field.type === 'password' ? '•'.repeat(value.length) : value}\u200b`);
    copy.append(text);
    document.body.append(copy);
    const range = document.createRange();
    range.setStart(text, at);
    range.collapse(true);
    const from = copy.getBoundingClientRect();
    const caret = range.getClientRects()[0] ?? range.getBoundingClientRect();
    copy.remove();

    return {
        x: clamp(box.left + caret.left - from.left - field.scrollLeft, box.left, box.right),
        y: multiline ? clamp(box.top + caret.top - from.top + caret.height / 2 - field.scrollTop, box.top, box.bottom) : middle,
    };
}

/** In the SQL editor the caret is the document's selection. */
function inEditable(editable: HTMLElement): CaretPoint | null {
    const selection = document.getSelection();
    const node = selection?.focusNode;
    if (!selection || !node || !editable.contains(node)) return null;
    const range = document.createRange();
    range.setStart(node, selection.focusOffset);
    range.collapse(true);
    const caret = range.getClientRects()[0];
    if (caret) return { x: caret.left, y: caret.top + caret.height / 2 };
    // An empty line has nothing to measure: the start of the line itself.
    const child = node instanceof Element ? node.childNodes[selection.focusOffset] : null;
    const line = child instanceof Element && child.tagName !== 'BR' ? child : node instanceof Element ? node : node.parentElement;
    if (!line) return null;
    const box = line.getBoundingClientRect();
    return { x: box.left + parseFloat(getComputedStyle(line).paddingLeft), y: box.top + Math.min(box.height, 24) / 2 };
}

/** The caret's place on screen when `element` is something being typed in, else null. */
export function caretPoint(element: Element | null): CaretPoint | null {
    if (element instanceof HTMLTextAreaElement) return element.readOnly ? null : inField(element);
    if (element instanceof HTMLInputElement) return element.readOnly || !TEXT_INPUTS.has(element.type) ? null : inField(element);
    return element instanceof HTMLElement && element.isContentEditable ? inEditable(element) : null;
}
