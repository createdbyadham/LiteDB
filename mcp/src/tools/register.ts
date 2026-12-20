// The tools and the schema resource, registered on an MCP server.
//
// Shared by both hosts: the npm server (index.ts), which speaks stdio, and
// the desktop app, which serves the same tools to `LiteDB --mcp` over its own
// connection. Keep this file free of Node imports: everything host-specific
// arrives through the session.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { auditLogLocation, readAudit } from '../../../src/lib/auditLog';
import { pluralRows } from '../render';
import { executeApprovedInput, runApproved, runQuery, type ToolContext, type ToolResult } from './query';
import { describeTable, listTables, renderSchema } from './schema';
import { listVectorColumns, semanticSearch, type DistanceMetric } from './vector';

/** What a host provides: a context per call, built from whatever it follows. */
export interface ToolSession {
    run<T>(work: (ctx: ToolContext) => Promise<T>): Promise<T>;
    context(): Promise<ToolContext>;
}

/** Shape an MCP host expects back from a tool. */
function toContent(result: ToolResult) {
    return {
        content: [{ type: 'text' as const, text: result.text }],
        isError: result.isError ?? false,
    };
}

/**
 * Run a tool in a context of its own. A thrown error becomes a tool result
 * rather than a protocol error, and with masking on it is masked like
 * everything else, and what was masked is explained at the end.
 */
async function call(session: ToolSession, work: (ctx: ToolContext) => Promise<ToolResult>) {
    try {
        return toContent(
            await session.run(async (ctx) => {
                const { mask } = ctx;
                if (!mask) return work(ctx);
                const result = await work(ctx).catch(async (error: unknown): Promise<ToolResult> => {
                    const message = error instanceof Error ? error.message : String(error);
                    return { text: await mask.message(message, ''), isError: true };
                });
                const note = mask.note();
                return note ? { ...result, text: `${result.text}\n\n${note}` } : result;
            }),
        );
    } catch (error) {
        return toContent({
            text: error instanceof Error ? error.message : String(error),
            isError: true,
        });
    }
}

/**
 * The log of the database on screen. Entries about other databases stay out:
 * their SQL holds their data, under other choices about what is private.
 */
async function readLog(ctx: ToolContext, limit: number): Promise<ToolResult> {
    const { connectionId, label } = ctx.config;
    const all = await readAudit(Infinity);
    const entries = all.filter((e) => e.connection === connectionId || e.connection === label).slice(0, limit);
    if (entries.length === 0) {
        return { text: `Nothing logged yet for this database. The log lives at ${auditLogLocation()}.` };
    }
    const lines: string[] = [];
    for (const e of entries) {
        let rows = '';
        if (e.actualRows !== null) rows = ` · ${pluralRows(e.actualRows)}`;
        else if (e.estimatedRows !== null) rows = ` · ~${pluralRows(e.estimatedRows)} predicted`;
        const sql = ctx.mask ? await ctx.mask.statement(e.sql) : e.sql;
        const error = e.error && ctx.mask ? await ctx.mask.message(e.error, e.sql) : e.error;
        lines.push(
            `${e.at} · ${e.provenance} · ${e.decision}/${e.outcome}${rows}` + `\n    ${sql}` + (error ? `\n    error: ${error}` : ''),
        );
    }
    return { text: [`${entries.length} entry/entries:`, '', ...lines].join('\n') };
}

/** Where the database comes from, as the model should understand it. */
const SOURCE = {
    npm:
        'Talks to the database currently open in the LiteDB desktop app, or to ' +
        'LITEDB_SQLITE_PATH / LITEDB_DATABASE_URL if those are set. Switch ' +
        'database or policy in the app and the next tool call follows, no restart. ' +
        'Quitting the app clears the handoff.',
    app:
        'Talks to the database currently open in the LiteDB window. Switch ' +
        'database or policy in the app and the next tool call follows, no restart.',
};

/** The server's instructions to the model, for the host serving the tools. */
export function serverInstructions(host: 'npm' | 'app'): string {
    return [
        SOURCE[host],
        'If the app is in YOLO, this server maps that down to guarded. ' +
            'SQLite is the file on disk, not unsaved editor state, save first.',
        'Start with list_tables and describe_table, describe_table reports the ' +
            'values a low-cardinality column actually holds, which is usually the ' +
            'difference between a query that runs and one that is right.',
        'Writes are previewed; running them is a separate execute_approved call. ' +
            'Where the person has allowed it for a connection, the write tool runs a small ' +
            'bounded write in one call instead, and returns anything else as a preview.',
    ].join(' ');
}

export const SERVER_INSTRUCTIONS = serverInstructions('npm');

export function registerTools(server: McpServer, session: ToolSession): void {
    // ------------------------------------------------------------- schema ---

    server.registerTool(
        'list_tables',
        {
            title: 'List tables',
            description:
                'Every table in the database, with its column count, approximate row ' +
                'count and primary key. The place to start.',
            inputSchema: {},
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async () => call(session, listTables),
    );

    server.registerTool(
        'describe_table',
        {
            title: 'Describe a table',
            description:
                'Columns and types for one table, with primary keys, NOT NULL, defaults, ' +
                'foreign keys, indexes, and, for low-cardinality text columns, the ' +
                'distinct values they actually contain. Read this before writing SQL ' +
                'against a table you have not seen.',
            inputSchema: {
                table: z.string().describe('Table name. Case-insensitive.'),
                include_sample_values: z
                    .boolean()
                    .optional()
                    .describe(
                        'Include a few distinct values for enumerated columns (default ' +
                            'true). These are real values from the table.',
                    ),
            },
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async ({ table, include_sample_values }) =>
            call(session, (ctx) => describeTable(ctx, table, include_sample_values ?? true)),
    );

    // -------------------------------------------------------------- query ---

    server.registerTool(
        'query',
        {
            title: 'Run SQL',
            description:
                'Run SQL against the database. A read executes and returns rows. ' +
                'Anything that would change the database does NOT execute: it comes back ' +
                'classified, with the number of rows it would affect and the query plan, ' +
                'plus a single-use token for execute_approved. A statement the policy ' +
                'forbids is refused and says why.',
            inputSchema: {
                sql: z.string().describe('One or more SQL statements, separated by semicolons.'),
            },
            // True, and load-bearing: this tool cannot modify anything. The
            // write half is execute_approved, annotated accordingly.
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async ({ sql }) => call(session, (ctx) => runQuery(ctx, sql)),
    );

    server.registerTool(
        'execute_approved',
        {
            title: 'Execute an approved statement',
            description:
                'Second step, after query. Runs the statements a previous `query` call ' +
                'previewed. Takes only the token, the SQL is held server-side, so what ' +
                'runs is exactly what was previewed. Single-use, and expires five minutes ' +
                'after the preview. Confirm the row count with the person you are working ' +
                'for before calling this. While LiteDB is open, the request appears in its ' +
                'window and nothing runs until they approve it there: a call can come back ' +
                'WAITING, and then you call again with the same token once they have answered.',
            inputSchema: executeApprovedInput,
            annotations: {
                readOnlyHint: false,
                destructiveHint: true,
                idempotentHint: false,
                openWorldHint: false,
            },
        },
        async ({ token }) => call(session, (ctx) => runApproved(ctx, token)),
    );

    // A separate tool rather than a mode of `query`, so `query` stays what
    // its annotation promises: it never writes.
    server.registerTool(
        'write',
        {
            title: 'Write in one call',
            description:
                'Run a write in one call, where the person has allowed that for this ' +
                'connection in LiteDB (Settings → Agents): an INSERT of listed rows, or an ' +
                'UPDATE or DELETE with a WHERE clause, that changes no more rows than the ' +
                'limit they set. The limit is checked before it runs and enforced while it ' +
                'runs. Anything else, or any write when it is not allowed, comes back as a ' +
                'preview with a token for execute_approved, exactly as from query, with the ' +
                'reason it did not run.',
            inputSchema: {
                sql: z.string().describe('One or more SQL statements, separated by semicolons.'),
            },
            annotations: {
                readOnlyHint: false,
                destructiveHint: true,
                idempotentHint: false,
                openWorldHint: false,
            },
        },
        async ({ sql }) => call(session, (ctx) => runQuery(ctx, sql, { direct: true })),
    );

    // ------------------------------------------------------------ vectors ---

    server.registerTool(
        'list_vector_columns',
        {
            title: 'List pgvector columns',
            description:
                'Vector columns in the database and their dimensions. PostgreSQL with ' +
                'the pgvector extension only.',
            inputSchema: {},
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async () => call(session, listVectorColumns),
    );

    server.registerTool(
        'semantic_search',
        {
            title: 'Semantic search',
            description:
                'Nearest-neighbour search over a pgvector column. Give `text` to search ' +
                'by meaning, it is embedded by a model running on this machine, so the ' +
                'text never leaves it, or `row_id` to find rows similar to an existing ' +
                'one. The first text search downloads the embedding model (~23 MB for the ' +
                'default) and may take a minute.',
            inputSchema: {
                table: z.string().describe('Table holding the vector column.'),
                column: z.string().describe('The vector column to search.'),
                text: z
                    .string()
                    .optional()
                    .describe('Text to search for. Embedded locally. Not with row_id.'),
                row_id: z
                    .string()
                    .optional()
                    .describe('Primary key of a row to find neighbours of.'),
                limit: z.number().int().min(1).max(100).optional().describe('Default 10.'),
                metric: z
                    .enum(['<=>', '<->', '<#>'])
                    .optional()
                    .describe('Distance operator: cosine (default), L2, or inner product.'),
            },
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async ({ table, column, text, row_id, limit, metric }) =>
            call(session, (ctx) =>
                semanticSearch(ctx, {
                    table,
                    column,
                    text,
                    rowId: row_id,
                    limit: limit ?? 10,
                    metric: (metric as DistanceMetric) ?? '<=>',
                }),
            ),
    );

    // -------------------------------------------------------------- audit ---

    server.registerTool(
        'audit_log',
        {
            title: 'Read the audit log',
            description:
                'The most recent statements recorded against this database, newest first, ' +
                'from this server and from the LiteDB desktop app, which share the ' +
                'file. Shows what was proposed, what was approved, and what ran.',
            inputSchema: {
                limit: z.number().int().min(1).max(200).optional().describe('Default 20.'),
            },
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async ({ limit }) => call(session, (ctx) => readLog(ctx, limit ?? 20)),
    );

    // ----------------------------------------------------------- resource ---

    server.registerResource(
        'schema',
        'litedb://schema',
        {
            title: 'Database schema',
            description:
                'Every table and column in the database, as one document. Cheaper than ' +
                'calling describe_table for each table when you need the whole picture.',
            mimeType: 'text/plain',
        },
        async (uri) => {
            try {
                const text = await session.run((ctx) => renderSchema(ctx));
                return {
                    contents: [{ uri: uri.href, mimeType: 'text/plain', text }],
                };
            } catch (error) {
                return {
                    contents: [
                        {
                            uri: uri.href,
                            mimeType: 'text/plain',
                            text: error instanceof Error ? error.message : String(error),
                        },
                    ],
                };
            }
        },
    );
}
