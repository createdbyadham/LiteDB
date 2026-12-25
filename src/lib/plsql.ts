// Where the statements of an Oracle script begin and end.
//
// Plain SQL ends at its `;`. A PL/SQL block, and what a CREATE FUNCTION,
// PROCEDURE, PACKAGE, TRIGGER or TYPE BODY makes, is full of them, and ends
// at the END that closes it. Oracle's own tools do not look for that END:
// they wait for a line with only a `/` on it, so such a line ends any
// statement here too. Scripts written for other tools leave the `/` out.
//
// The server takes one statement at a time and refuses text after it, so a
// wrong guess here is an error message, never a second statement run unseen.
//
// Working on tokens alone, with no import from the tokenizer but its type.

import type { SqlToken } from './sqlTokenizer';

/**
 * The function LiteDB brings along in a statement that writes more bytes than
 * one of Oracle's literals holds (db/sqlLiteral.ts): text in, the same as bytes
 * out. It touches no table, so a statement with exactly this in it is judged by
 * the rest of it.
 */
export const BYTES_FUNCTION =
    'WITH FUNCTION litedb_bytes(t CLOB) RETURN BLOB IS b BLOB; i PLS_INTEGER := 1; BEGIN DBMS_LOB.CREATETEMPORARY(b, TRUE); ' +
    'WHILE i <= DBMS_LOB.GETLENGTH(t) LOOP DBMS_LOB.APPEND(b, HEXTORAW(DBMS_LOB.SUBSTR(t, 32000, i))); i := i + 32000; END LOOP; RETURN b; END;';

/** The tokens without those of that function, where it opens a subquery. */
export function withoutBytesFunction(sql: string, tokens: SqlToken[]): SqlToken[] {
    if (!sql.includes(BYTES_FUNCTION)) return tokens;
    const own = new Set<SqlToken>();
    tokens.forEach((token, i) => {
        if (token.value !== 'WITH' || tokens[i - 1]?.value !== '(' || !sql.startsWith(BYTES_FUNCTION, token.start)) return;
        const end = token.start + BYTES_FUNCTION.length;
        for (let j = i; tokens[j] && tokens[j].end <= end; j++) own.add(tokens[j]);
    });
    return tokens.filter((t) => !own.has(t));
}

const word = (t: SqlToken | undefined): string => (t?.kind === 'word' ? t.value : '');
const punct = (t: SqlToken | undefined, value: string): boolean => t?.kind === 'punct' && t.value === value;

const STORED = new Set(['FUNCTION', 'PROCEDURE', 'PACKAGE', 'TRIGGER', 'TYPE', 'LIBRARY']);

/** The word after CREATE [OR REPLACE] [EDITIONABLE] that says what is made, and where it is. */
export function createdAt(tokens: SqlToken[], at = 0): number {
    if (word(tokens[at]) !== 'CREATE') return -1;
    let i = at + 1;
    if (word(tokens[i]) === 'OR' && word(tokens[i + 1]) === 'REPLACE') i += 2;
    if (['AND', 'NO', 'FORCE'].includes(word(tokens[i]))) i++;
    if (['EDITIONABLE', 'NONEDITIONABLE'].includes(word(tokens[i]))) i++;
    return i;
}

/** What kind of block starts at `at`, or null for plain SQL. */
function blockAt(tokens: SqlToken[], at: number): 'anonymous' | 'stored' | 'with' | null {
    const first = word(tokens[at]);
    if (first === 'BEGIN' || first === 'DECLARE') return 'anonymous';
    // <<label>> before a block.
    if (punct(tokens[at], '<') && punct(tokens[at + 1], '<')) return 'anonymous';
    if (first === 'WITH' && ['FUNCTION', 'PROCEDURE'].includes(word(tokens[at + 1]))) return 'with';
    const made = createdAt(tokens, at);
    return made > 0 && STORED.has(word(tokens[made])) ? 'stored' : null;
}

/** Whether a statement is PL/SQL: run as a whole, and nothing LiteDB can read the effect of. */
export const isPlsql = (tokens: SqlToken[]): boolean => blockAt(tokens, 0) !== null;

/** Follows a block from its first token, to tell the `;` that ends it. */
class Block {
    /** BEGIN, IF, LOOP and CASE still open, and the IS of a package, a type's body or a compound trigger. */
    private open: string[] = [];
    /** Local procedures and functions whose body is still to come. */
    private bodies = 0;
    /** Past the AS or IS of what a CREATE makes. */
    private defined = false;
    /** Its body is in another language, or it has none: the next `;` ends it. */
    private short = false;
    private done = false;
    private readonly made: string;
    private readonly body: boolean;

    constructor(
        private readonly tokens: SqlToken[],
        private readonly from: number,
        private readonly kind: 'anonymous' | 'stored' | 'with',
    ) {
        const at = createdAt(tokens, from);
        this.made = kind === 'stored' ? word(tokens[at]) : '';
        this.body = word(tokens[at + 1]) === 'BODY';
        this.defined = kind !== 'stored';
    }

    /** Whether the `;` at `i` ends the statement. */
    endsAt(i: number): boolean {
        if (this.open.length > 0) return false;
        if (this.kind === 'with') {
            // WITH FUNCTION f ... END; SELECT ...: the query after the functions ends it.
            return this.short || (this.bodies === 0 && this.tokens.slice(this.from, i).some((t) => word(t) === 'SELECT' && t.depth === 0));
        }
        // A type or library is made in one go; CALL and an external body too.
        if (this.short || (this.kind === 'stored' && (!this.defined || this.made === 'LIBRARY' || (this.made === 'TYPE' && !this.body)))) return true;
        return this.done && this.bodies === 0;
    }

    read(i: number): void {
        const { tokens } = this;
        const t = tokens[i];
        if (t.kind !== 'word' || t.depth !== 0) return;
        const before = tokens[i - 1];
        if (punct(before, '.')) return;
        const w = t.value;
        const next = word(tokens[i + 1]);
        if (!this.defined) {
            if (w === 'CALL' && this.made === 'TRIGGER') this.short = true;
            if (w === 'COMPOUND' && next === 'TRIGGER') {
                this.defined = true;
                this.open.push('COMPOUND');
                return;
            }
            // A trigger has no IS: its DECLARE or BEGIN is where the body starts.
            const starts = this.made === 'TRIGGER' ? w === 'DECLARE' || w === 'BEGIN' : w === 'IS' || w === 'AS';
            if (!starts) return;
            this.defined = true;
            if (['LANGUAGE', 'EXTERNAL', 'MLE'].includes(next)) this.short = true;
            if (this.made === 'PACKAGE' || (this.made === 'TYPE' && this.body)) this.open.push('PACKAGE');
            if (w !== 'BEGIN') return;
        }
        switch (w) {
            case 'BEGIN':
                // A package's own BEGIN shares the package's END.
                if (this.open.length === 1 && this.open[0] === 'PACKAGE' && this.bodies === 0) return;
                this.open.push('BEGIN');
                return;
            case 'IF':
            case 'LOOP':
            case 'CASE':
                if (word(before) !== 'END') this.open.push(w);
                return;
            case 'END': {
                const closed = this.open.pop();
                if (closed === 'BEGIN' && !this.open.some((o) => o === 'BEGIN')) {
                    if (this.bodies > 0) this.bodies--;
                    else if (this.open.length === 0) this.done = true;
                } else if (this.open.length === 0) this.done = true;
                return;
            }
            case 'PROCEDURE':
            case 'FUNCTION': {
                // A local one with a body: IS or AS comes before the `;` that would end a mere declaration.
                if (this.open.some((o) => o !== 'PACKAGE' && o !== 'COMPOUND')) return;
                for (let j = i + 1; j < tokens.length; j++) {
                    if (tokens[j].depth !== 0) continue;
                    if (punct(tokens[j], ';')) return;
                    if (['IS', 'AS'].includes(word(tokens[j]))) {
                        if (!['LANGUAGE', 'EXTERNAL', 'MLE'].includes(word(tokens[j + 1]))) this.bodies++;
                        return;
                    }
                }
            }
        }
    }
}

/** The statements of a script, as token indexes `[from, to)`. */
export function oracleStatements(script: string, tokens: SqlToken[]): { from: number; to: number }[] {
    const out: { from: number; to: number }[] = [];
    let from = 0;
    let block: Block | null = null;
    const slashAlone = (i: number): boolean => {
        if (!punct(tokens[i], '/')) return false;
        const t = tokens[i];
        const lineStart = script.lastIndexOf('\n', t.start - 1) + 1;
        const lineEnd = script.indexOf('\n', t.end);
        return !script.slice(lineStart, t.start).trim() && !script.slice(t.end, lineEnd === -1 ? undefined : lineEnd).trim();
    };
    const flush = (to: number, next: number) => {
        // A PL/SQL block's last `;` goes too: the driver puts it back.
        while (to > from && punct(tokens[to - 1], ';')) to--;
        if (to > from) out.push({ from, to });
        from = next;
    };
    for (let i = 0; i < tokens.length; i++) {
        if (slashAlone(i)) {
            flush(i, i + 1);
            continue;
        }
        if (i === from) {
            const kind = blockAt(tokens, i);
            block = kind ? new Block(tokens, i, kind) : null;
        }
        if (punct(tokens[i], ';') && tokens[i].depth === 0 && (!block || block.endsAt(i))) {
            flush(i, i + 1);
            continue;
        }
        block?.read(i);
    }
    flush(tokens.length, tokens.length);
    return out;
}
