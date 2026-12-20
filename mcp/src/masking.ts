// Personal data, masked before an agent sees it.
//
// What masks a question for Ask Star masks a tool's answer here: the same
// column rules, the same choices per column (Mask from AI in the table
// editor), the same look at every other value, from src/lib/privacy. An agent
// gets `<email_1>` where an address was, writes it back in its next query, and
// the real value is put in on this machine before the query runs.
//
// The stand-ins last as long as the agent's connection, in a MaskSession the
// host keeps. What each call needs is in an AgentMask the host makes for it.
//
// What this is not: a lock. It keeps personal data out of what an agent reads
// and repeats in the ordinary course of its work. An agent that sets out to
// learn a hidden value can still ask about it one condition at a time. Give
// it a database role that cannot read the column if that is the worry.

import { levelBy, masksAnything, type ColumnLevel, type Masking } from '../../src/lib/privacy/columns';
import type { NameFinderState } from '../../src/lib/privacy/names';
import type { Detection, PatternOptions } from '../../src/lib/privacy/detect';
import { resultColumns } from '../../src/lib/privacy/resultColumns';
import { HIDDEN, MaskSession, maskError, maskRows, maskSchemaSamples, maskSql, usesHidden, type MaskContext, type SentCell } from '../../src/lib/privacy/session';
import { isKnownTable, tablesNamed } from '../../src/lib/privacy/tables';
import type { DatabaseSchema } from '../../src/lib/schemaTypes';
import type { StatementClassification } from '../../src/lib/sqlClassifier';
import { splitStatements, tokenize } from '../../src/lib/sqlTokenizer';
import type { Database, QueryResult } from './catalog';
import { summariseVector } from './render';

export { masksAnything, type Masking } from '../../src/lib/privacy/columns';

/** The name finder, from the host: the app runs it in a worker, the npm server in its own process. */
export interface NameFinder {
    find(texts: string[]): Promise<Detection[][]>;
    status(): NameFinderState;
}

/**
 * How long one call may look for names. Most MCP clients give a call 60
 * seconds, and the query and everything else has to fit in that too. A text
 * there was no time for is masked whole, never sent unchecked.
 */
const NAMES_MS = 15_000;
/** Texts checked between looks at the clock. */
const NAMES_BATCH = 32;

/** How long a table's column list is reused for reading queries. */
const COLUMNS_MS = 30_000;
type ColumnCache = Map<string, { at: number; columns: string[] }>;
const columnCaches = new WeakMap<Database, ColumnCache>();

const HIDDEN_USED = `${HIDDEN} stands for a value the person keeps from agents, so it cannot be compared with or written. Leave that column out.`;

export class AgentMask {
    private shownPlaceholders = false;
    private shownHidden = false;
    private unchecked = 0;
    private lookedForNames = false;
    private namesUntil: number | null = null;

    constructor(
        private readonly db: Database,
        private readonly masking: Masking,
        private readonly session: MaskSession,
        private readonly names: NameFinder | null,
        private readonly patterns: PatternOptions = {},
        private readonly now: () => number = Date.now,
    ) {}

    // ---- From the agent ----

    /** SQL an agent wrote, with the real values in place of its placeholders, or why it cannot run. */
    sqlFromAgent(sql: string): { sql: string } | { refused: string } {
        const refused = this.unknownPlaceholders(sql) ?? (usesHidden(sql, this.db.dialect) ? HIDDEN_USED : null);
        return refused ? { refused } : { sql: this.session.unmaskSql(sql, this.db.dialect) };
    }

    /** The same for a value on its own: an id, a text to search for. */
    textFromAgent(text: string): { text: string } | { refused: string } {
        const refused = this.unknownPlaceholders(text);
        return refused ? { refused } : { text: this.session.unmaskText(text) };
    }

    private unknownPlaceholders(text: string): string | null {
        const made = this.session.unknownIn(text);
        if (!made.length) return null;
        return (
            `${made.join(', ')} ${made.length === 1 ? 'is not a placeholder' : 'are not placeholders'} this server has given out. ` +
            'They last until you reconnect. Read the rows again to get one, or filter another way.'
        );
    }

    /** Each statement as the agent wrote it, for repeating back: the real ones have values in them it never saw. */
    async asWritten(sent: string, statements: StatementClassification[]): Promise<string[]> {
        const written = splitStatements(sent, this.db.dialect).filter((s) => s.sql.trim());
        if (written.length === statements.length) return written.map((s) => s.sql);
        return Promise.all(statements.map((s) => this.statement(s.sql)));
    }

    // ---- To the agent ----

    /** The rows of a result that will be shown, as the agent may see them. */
    async rows(sql: string, result: QueryResult, maxRows: number): Promise<SentCell[][]> {
        const { ctx, schema } = await this.context(sql);
        const columns = resultColumns(sql, this.db.dialect, result.columns, ctx.levelOf, schema);
        // An embedding is shown as its length: nobody looks for a name in 384 numbers.
        const shown = result.rows.slice(0, maxRows).map((row) => row.map((v) => (typeof v === 'string' ? (summariseVector(v) ?? v) : v)));
        const rows = await maskRows(shown, columns, this.session, ctx, (v) => (v instanceof Date ? v.toISOString() : json(v)));
        for (const row of rows) {
            for (const cell of row) {
                if (cell === HIDDEN) this.shownHidden = true;
                else if (typeof cell === 'string' && /<[a-z]+_\d+>/.test(cell)) this.shownPlaceholders = true;
            }
        }
        return rows;
    }

    /** A database's error, or a query plan, about `sql`. */
    async message(text: string, sql: string): Promise<string> {
        const { ctx } = await this.context(sql);
        const masked = await maskError(text, this.session, ctx, sql);
        if (masked.includes(HIDDEN)) this.shownHidden = true;
        if (masked !== text) this.shownPlaceholders = true;
        return masked;
    }

    /** A statement somebody else wrote, from the audit log. */
    async statement(sql: string): Promise<string> {
        const { ctx } = await this.context(sql);
        const masked = await maskSql(sql, this.session, ctx);
        if (masked !== sql) this.shownPlaceholders = true;
        return masked;
    }

    /** A table's sample values, without the columns that hold personal ones. */
    async samples(schema: DatabaseSchema): Promise<DatabaseSchema> {
        const { ctx } = await this.context('');
        return maskSchemaSamples(schema, { ...ctx, levelOf: (column, tables) => levelBy(this.masking, column, tables) });
    }

    /** What an agent will get for a column, for the schema: null when its values are as they are. */
    columnNote(table: string, column: string): string | null {
        const level = levelBy(this.masking, column, [table]);
        if (level === 'hide') return `private: values come back as ${HIDDEN}`;
        return level === 'mask' ? 'private: values come back as placeholders' : null;
    }

    /** What to say under an answer about what was masked in it. Null when nothing was. */
    note(): string | null {
        const lines: string[] = [];
        if (this.shownPlaceholders) {
            lines.push(
                'Personal values are placeholders here, such as <email_1>. The same placeholder is always the same value. ' +
                    'Where a value belongs in SQL, write its placeholder exactly as it is, inside quotes, and LiteDB puts the real value in.',
            );
        }
        if (this.shownHidden) lines.push(`${HIDDEN} is a value the person keeps from agents.`);
        if (lines.length) lines.push('When the person needs the real values, give them a query to run in LiteDB, where they see them: one without placeholders.');
        if (this.unchecked) {
            const [were, them] = this.unchecked === 1 ? ['One text was', 'it'] : [`${this.unchecked} texts were`, 'them'];
            lines.push(
                this.names?.status().state === 'loading'
                    ? `${were} replaced whole: the model that looks for names in ${them} is still being loaded. Ask again in a moment.`
                    : `${were} replaced whole: there was no time to look for names in ${them}. Ask for fewer rows or columns to see more.`,
            );
        }
        const status = this.lookedForNames ? this.names?.status() : undefined;
        if (status?.state === 'failed') lines.push(`Names in free text were not looked for, the model that finds them did not load: ${status.error}`);
        return lines.length ? lines.join('\n') : null;
    }

    // ---- How ----

    private async context(sql: string): Promise<{ ctx: MaskContext; schema: DatabaseSchema }> {
        const schema = await this.schemaFor(sql);
        const levelOf = (column: string, tables: string[]): ColumnLevel =>
            levelBy(this.masking, column, [...new Set(tables.flatMap((t) => tablesNamed(t, schema)))], (t) => isKnownTable(t, schema));
        const find = this.masking.auto && this.masking.names && this.names ? (texts: string[]) => this.namesIn(texts) : undefined;
        return { ctx: { dialect: this.db.dialect, levelOf, findNames: find, patterns: this.masking.auto ? this.patterns : null }, schema };
    }

    /** The tables a statement may read, with their columns: what it takes to tell which column a result is from. */
    private async schemaFor(sql: string): Promise<DatabaseSchema> {
        const schema: DatabaseSchema = { dialect: this.db.dialect, tables: [] };
        const named = new Set(tokenize(sql, this.db.dialect).filter((t) => t.kind === 'word' || t.kind === 'ident').map((t) => t.value.toLowerCase()));
        if (!named.size) return schema;
        let cache = columnCaches.get(this.db);
        if (!cache) columnCaches.set(this.db, (cache = new Map()));
        const tables = await this.db.tableNames();
        if (this.db.defaultSchema) schema.defaultSchema = this.db.defaultSchema;
        for (const table of tables) {
            if (!named.has(table.slice(table.lastIndexOf('.') + 1).toLowerCase()) && !named.has(table.toLowerCase())) continue;
            let known = cache.get(table);
            if (!known || this.now() - known.at > COLUMNS_MS) {
                known = { at: this.now(), columns: (await this.db.columns(table)).map((c) => c.name) };
                cache.set(table, known);
            }
            schema.tables.push({ name: table, columns: known.columns.map((name) => ({ name, type: '' })) });
        }
        return schema;
    }

    /** Names in each text, for as long as there is time. After that a text is one span from end to end. */
    private async namesIn(texts: string[]): Promise<Detection[][]> {
        if (!texts.length || !this.names) return texts.map(() => []);
        this.lookedForNames = true;
        this.namesUntil ??= this.now() + NAMES_MS;
        const out: Detection[][] = [];
        for (let i = 0; i < texts.length; i += NAMES_BATCH) {
            const batch = texts.slice(i, i + NAMES_BATCH);
            const left = this.namesUntil - this.now();
            const found = left > 0 ? await within(this.names.find(batch), left) : null;
            if (found) out.push(...found);
            else {
                this.unchecked += batch.length;
                out.push(...batch.map((text): Detection[] => [{ start: 0, end: text.length, kind: 'value' }]));
            }
        }
        return out;
    }
}

/** One agent's placeholders, per connection: they last as long as it stays connected. */
export class AgentMasks {
    private readonly sessions = new Map<string, MaskSession>();

    constructor(
        private readonly names: NameFinder | null,
        private readonly patterns: PatternOptions = {},
    ) {}

    /** The mask for one call, or undefined when values go as they are. */
    for(db: Database, connectionId: string, masking: Masking | null | undefined): AgentMask | undefined {
        let session = this.sessions.get(connectionId);
        // Turned off while the agent holds placeholders: it may still write one.
        if (!(masking && masksAnything(masking)) && !session?.size) return undefined;
        if (!session) this.sessions.set(connectionId, (session = new MaskSession()));
        return new AgentMask(db, masking ?? { auto: false, names: false, columns: {} }, session, this.names, this.patterns);
    }
}

/** A promise's value, or null when it takes longer than `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
    });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function json(value: unknown): string {
    try {
        return JSON.stringify(value) ?? String(value);
    } catch {
        return String(value);
    }
}
