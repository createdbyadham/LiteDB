// What Ask Star tells the model, and how it reads what comes back.
//
// Two ways to run a query. Models with tool calling get a `run_query` tool;
// the rest (the default Ollama llama3 has none) write the query in a ```sql
// block, as Text to SQL already reads them. Both share one system prompt.
//
// Pure: shared with the self-test and the eval harness.

import { dialectLines, quoteCharFor, serializeSchema, withoutThinking } from '../promptBuilder';
import type { SentCell } from '../privacy/session';
import type { DatabaseSchema } from '../schemaTypes';

/** Queries Star may run for one question. */
export const MAX_QUERIES = 8;
/** Rows of each result the model sees. */
export const MAX_ROWS = 50;
/** Characters of a result the model sees, rows included; past it rows are cut. */
const RESULT_CHARS = 12_000;

export type Protocol = 'tools' | 'text';

/** A tool the model can call, in the shape chat completion APIs take. */
export interface ToolSpec {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
}

export const RUN_QUERY: ToolSpec = {
    name: 'run_query',
    description:
        `Run one read-only SQL query (SELECT, or WITH ... SELECT) on the user's database. ` +
        `Returns at most ${MAX_ROWS} rows, and the total row count when there are more.`,
    parameters: {
        type: 'object',
        properties: { sql: { type: 'string', description: "One SELECT statement in the database's dialect." } },
        required: ['sql'],
        additionalProperties: false,
    },
};

/**
 * The tools Star has. One for now: a query covers looking up a table's
 * values or its row count, and small models choose more reliably among few.
 */
export const TOOLS: ToolSpec[] = [RUN_QUERY];

export interface PromptOptions {
    protocol: Protocol;
    /** Values leave as stand-ins. */
    masked: boolean;
    /** Where the names in the question were found, and which are only part of a value (MaskSession.namesNote). */
    parts?: string | null;
    /** `table.column` whose values never leave, for the model to know not to ask. */
    hidden: string[];
    now: Date;
}

export function systemPrompt(schema: DatabaseSchema | null, o: PromptOptions): string {
    const rules = [
        'Run a query whenever the answer depends on the data. Never guess a number or a value.',
        'Only read queries run: SELECT, or WITH ... SELECT. You cannot change data yourself. When the user asks for a change, write the statement in your answer in a ```sql block and say they can review and run it there. Statements in one block run together, all of them or none.',
        'What became of your earlier changes comes with the next message. One that can be undone has an Undo button under its statement in this chat: when the user asks to undo it, tell them to press that, and write no statement for it. When it has none, write the statement that reverses it.',
        `One statement per query, and at most ${MAX_QUERIES} queries per question.`,
        `A query returns at most ${MAX_ROWS} rows, with the total count when there are more. Let the database do the work: COUNT, SUM, GROUP BY and WHERE rather than reading rows to count them yourself.`,
        'The user sees each query you ran and its rows under your answer, so never repeat the SQL in the answer.',
        'LiteDB draws a chart under your answer when your last query returned a date or a name and a number on each row, at least three rows. When the user asks for a chart, run a query like that and answer as usual.',
        'Answer briefly, in plain words: a sentence or two with the numbers you found, then a short list only when it helps.',
        'A row may stand for something that did not happen or no longer counts. Look at status, void, deleted, test and archive columns and tables, and at what their codes mean, before counting a row as what the user asked about.',
        'Know what a column holds before you add it up: amounts may be in cents or in more than one currency, and a refund may already be negative.',
        'When a query is intricate, such as a streak, the latest row per group or several joins, check what it says about one case against the rows of that case before you answer.',
        'When a search finds nothing, look where else it could be, such as another table that holds people or an archive, before saying it is not there.',
        'Use only the tables and columns in the schema. When a query fails, read the error and try a corrected one.',
    ];
    const reply =
        o.protocol === 'text'
            ? `
  <how_to_reply>
    To run a query, reply with only the query in a \`\`\`sql block and nothing else. The result comes back in the next message.
    When you have the answer, reply in plain words, with no \`\`\`sql block unless it is a change for the user to review.
  </how_to_reply>`
            : '';
    const masking = o.masked
        ? `
  <privacy>
    Personal values in this conversation are replaced with placeholders such as <email_1> or <name_2>, before you see them. Each placeholder always stands for the same real value.
    To filter on one, put it in quotes exactly as written: WHERE email = '<email_1>'. In your answer, write the placeholder as it is: the user sees the real value in its place.
    Never guess what a placeholder hides, and never make one up.${o.parts ? `\n    ${o.parts}` : ''}${o.hidden.length ? `\n    These columns are hidden: their values come back as [hidden], and filtering on them tells you nothing: ${o.hidden.join(', ')}.` : ''}
  </privacy>`
        : '';
    const context = schema
        ? `
  <database>
${dialectLines(schema.dialect).replace(/^/gm, '  ')}
    <quote_char>${quoteCharFor(schema.dialect)}</quote_char>
    <schema>
${serializeSchema(schema)}
    </schema>
  </database>`
        : '';
    return `<system_instructions>
  <role>You are Star, the assistant in LiteDB, a database app. You answer questions about the user's database by running read-only SQL queries, then answering in plain words.</role>
  <rules>
${rules.map((r) => `    <rule>${r}</rule>`).join('\n')}
  </rules>${reply}${masking}
  <current_date>${o.now.toISOString().slice(0, 10)}</current_date>${context}
</system_instructions>`;
}

const cellText = (v: SentCell) => (v === null ? 'NULL' : String(v).replace(/\s+/g, ' ').replace(/\|/g, '\\|'));

/** A result as the model reads it: a line saying how many rows, then the rows, a ` | ` between values. */
export function resultText(columns: string[], rows: SentCell[][], total: number | null, truncated: boolean): string {
    if (!columns.length) return 'The query ran and returned no columns.';
    const lines = [columns.join(' | ')];
    let size = lines[0].length;
    let shown = 0;
    for (const row of rows) {
        const line = row.map(cellText).join(' | ');
        if (size + line.length > RESULT_CHARS) break;
        lines.push(line);
        size += line.length + 1;
        shown++;
    }
    const all = truncated ? total : rows.length;
    let head: string;
    if (!rows.length) head = 'No rows.';
    else if (shown === all) head = `${all} ${all === 1 ? 'row' : 'rows'}.`;
    else if (all !== null) head = `${all} rows in all; the first ${shown} are shown.`;
    else head = `The first ${shown} rows are shown; there are more.`;
    return `${head}\n${lines.join('\n')}`;
}

/** What a reply without tool calls asks for: a query to run, or the answer. */
export type TextReply = { type: 'query'; sql: string; preface: string } | { type: 'answer'; text: string };

/** A bare query, without a fence: small models skip the fence now and then. Never a sentence that starts with "With". */
const BARE_QUERY = /^(select|with)\b[\s\S]*\bfrom\b/i;

export function readTextReply(raw: string): TextReply {
    const text = withoutThinking(raw).trim();
    const fence = /```[ \t]*(?:sql|postgres(?:ql)?|mysql|sqlite)?[ \t]*\n?([\s\S]*?)```/i.exec(text);
    if (fence) {
        const sql = fence[1].trim().replace(/;\s*$/, '');
        if (sql) return { type: 'query', sql, preface: text.replace(fence[0], '').trim() };
    }
    if (!fence && BARE_QUERY.test(text) && !/[.!?]$/.test(text.replace(/;\s*$/, ''))) {
        return { type: 'query', sql: text.replace(/;\s*$/, ''), preface: '' };
    }
    return { type: 'answer', text };
}

export const isJson = (text: string): boolean => {
    try {
        JSON.parse(text);
        return true;
    } catch {
        return false;
    }
};

/** The `sql` argument of a run_query call, from its JSON or, failing that, the raw text. */
export function sqlArgument(args: string): string {
    try {
        const parsed: unknown = JSON.parse(args);
        if (parsed && typeof parsed === 'object' && typeof (parsed as { sql?: unknown }).sql === 'string') return (parsed as { sql: string }).sql.trim();
        if (typeof parsed === 'string') return parsed.trim();
    } catch {
        // Some models send the query itself.
    }
    return args.trim();
}

/** Every row the statement returns, counted. A newline before the `)`: a trailing comment must not swallow it. */
export function countSql(statement: string): string {
    return `SELECT COUNT(*) FROM (\n${statement}\n) AS litedb_rows`;
}
