// Self-test for the app's pure database helpers: connection URLs, CSV, SQL
// literals and copy formats, cell parsing, the statement under the cursor,
// inline suggestions, and the SSL settings handed to the MCP server.
//
//   npm run test:unit
//
// No database and no network: these are the parts that decide what text is
// sent, and they are cheap to pin down.

import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatPostgresUrl, looksLikePostgresUrl, parsePostgresUrl } from './pgUrl';
import { postgresConnectionId } from '../connectionId';
import { pgSupabaseDirectHint } from '../pgSslHint';
import { detectDelimiter, headerNames, inferColumnType, parseCsv, sqlTypeFor } from './csv';
import {
    DATA_FILE_EXTENSIONS,
    SAVE_COPY_STATEMENT,
    dataFileKind,
    isDataFile,
    saveCopyAs,
    saveCopyRefusal,
    saveCopyStatements,
    savedCopyPath,
    type NewFileSystem,
} from './dataFiles';
import { evaluateScript } from '../sqlPolicy';
import { recordDecision, setDefaultPolicy, setReadOnlyLock } from '../queryGate';
import { canValidate } from '../sqlValidator';
import { cellText, formatRows, sqlLiteral } from './sqlLiteral';
import { refusedEditMessage } from './client';
import { SAMPLE_FRENCH_CUSTOMERS, SAMPLE_SQL, sampleStatements } from '../sampleData';
import { PG_ROW_LOCATOR_EXPR, parsePgRowAddress, pgLocatorWhere } from './pgClient';
import { OmittedBlob } from './blob';
import { asJsonDocument, parseCellText, typeFamily } from './cellParse';
import { placeAfterStatement, statementAt, statementRanges } from '../sqlCursor';
import { restoredTab, titleFromSql } from '../editorTabs';
import { EditorState, Transaction, type StateCommand, type TransactionSpec } from '@codemirror/state';
import { history, redo, undo } from '@codemirror/commands';
import {
    authorOf,
    followRange,
    mapSpans,
    nonSpace,
    removedSpans,
    runAuthor,
    storedSpans,
    writtenAt,
    writtenByAi,
    YOU,
    type AiSpan,
    type AiWriting,
    type Author,
} from '../authorship';
import { addWritten, authorship, changesOf, writtenSpans } from '../../components/SqlEditor/authorshipField';
import { setSharePassword, sharePasswordEnabled, sharePasswordFor, sharesPostgresFromEarlierChoice } from '../agentApprovals';
import { parseLog, setAuditSink } from '../auditLog';
import { mysqlTarget, postgresTarget, serverHandoff } from '../mcpHandoff';
import { isSettingsShortcut } from '../commands';
import { typesText } from '../caret';
import { completionName } from '../types';
import { schemaToMermaid } from '../schemaMermaid';
import { columnOptions, tablesIn, type ColumnCatalog } from '../sqlComplete';
import { classifyStatement } from '../sqlClassifier';
import { splitStatements } from '../sqlTokenizer';
import { affectedLine, type ImpactCounts } from '../impactPreview';
import { answeredRequests } from '../auditLog';
import {
    currentStateQueries,
    decodeValue,
    encodeValue,
    existsAnswer,
    parseUndo,
    planSchemaUndo,
    planUndo,
    schemaStateQueries,
    type UndoRecord,
} from '../undoWrite';
import { nameParts, withReturning } from '../../../mcp/src/undoCapture';
import { runScriptWithUndo, statementOutcomes } from './runWithUndo';
import { structureChecks } from './structureChecks';
import { sampleGuideChecks } from './sampleGuideChecks';
import { scriptCallChecks } from './scriptCallChecks';
import { largeUndoChecks } from './largeUndoChecks';
import { scriptServerChecks } from './scriptServerChecks';
import { openMySqlForTests, openPostgresForTests } from './serverTestDriver';
import { defaultExpression, editDefinition, readDefinition } from './structure';
import type { RunError, RunOptions, RunResponse, StatementResult } from './native';
import type { UndoCollector } from './undoCapture';
import {
    buildDiffQuery,
    columnIndex,
    formatCell,
    parseDecision,
    parseRequest,
    requestToken,
    serializeRequest,
    calledBy,
    shapeDiff,
    type ApprovalRequest,
} from '../agentApproval';
import {
    InlineSuggester,
    buildInlinePrompt,
    cleanSuggestion,
    inlineContext,
    reconcile,
    schemaComment,
    spentOnThinking,
    typeThrough,
    type InlinePrompt,
} from '../inlineSuggest';
import type { AuditEntry } from '../auditLog';
import { narrate } from '../../components/Mascot/narrate';
import { perchAt } from '../../components/Mascot/motion';
import { textToSqlReadiness, type ProviderSetup } from '../aiReadiness';
import { describeSqlFile, formatBytes, lineAt, planSqlFile } from '../sqlFile';
import type { DatabaseSchema, SqlDialect } from '../schemaTypes';
import { findPatterns, mayHoldNames, mergeDetections, regionOf, widenToWords, type Detection } from '../privacy/detect';
import { columnKind, columnLevel, levelAcross, levelBy, type ColumnChoice, type ColumnLevel } from '../privacy/columns';
import { resultColumns } from '../privacy/resultColumns';
import { tablesNamed } from '../privacy/tables';
import { serializeSchema } from '../promptBuilder';
import { lookUpValues, lookupSql, personSql, withoutEveryday, wordsInSchema, type LookupReader } from '../privacy/lookup';
import { MaskSession, maskError, maskProse, maskQuestion, maskSchemaSamples, maskSql, type MaskContext } from '../privacy/session';
import { describeMasked, isLocalEndpoint, maskedLine, maskingApplies } from '../privacy/policy';
import {
    explainErrorMessages,
    explainQueryMessages,
    fixQueryMessages,
    inlinePrompt,
    repairMessages,
    textToSqlMessages,
    unmaskProseReply,
    unmaskSqlReply,
    unmaskSuggestion,
    type Masker,
} from '../privacy/requests';
import { askStarChecks } from '../askStar/selftest';
import { asTheAppReads } from './mysqlAppRows';
import { dialectChecks } from './dialectChecks';
import { mysqlTextChecks } from './mysqlTextChecks';
import { pgTypeChecks } from './pgTypeChecks';
import { privacyServerChecks } from './privacyServerChecks';

let failures = 0;
// Until the last check has run: Node exits 0 when a promise never settles, which would skip the rest in silence.
process.exitCode = 1;

function check(name: string, condition: boolean, detail = ''): void {
    if (condition) {
        process.stdout.write(`  ok   ${name}\n`);
    } else {
        failures++;
        process.stdout.write(`  FAIL ${name}${detail ? `, ${detail}` : ''}\n`);
    }
}

function equal(name: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    check(name, a === e, `got ${a}, expected ${e}`);
}

function threw(fn: () => unknown): boolean {
    try {
        fn();
        return false;
    } catch {
        return true;
    }
}

process.stdout.write('connection URLs\n');
equal(
    'a Neon-style URL fills every field',
    parsePostgresUrl('postgresql://alex:AbC123@ep-cool-name.eu-central-1.aws.neon.tech/neondb?sslmode=require'),
    { host: 'ep-cool-name.eu-central-1.aws.neon.tech', port: 5432, database: 'neondb', username: 'alex', password: 'AbC123', sslMode: 'require' },
);
equal('the port is read when given', parsePostgresUrl('postgres://u:p@db:6543/app')?.port, 6543);
equal('an unencoded @ in the password does not move the host', parsePostgresUrl('postgres://u:p@ss@host:5432/db')?.host, 'host');
equal('...and the password keeps it', parsePostgresUrl('postgres://u:p@ss@host:5432/db')?.password, 'p@ss');
equal('percent-encoded passwords are decoded', parsePostgresUrl('postgres://u:p%2Fw%3Fd@h/db')?.password, 'p/w?d');
equal('a raw % that is not an escape is kept', parsePostgresUrl('postgres://u:100%@h/db')?.password, '100%');
equal('IPv6 hosts in brackets', parsePostgresUrl('postgres://u@[::1]:5433/db')?.host, '::1');
equal('psql wrappers and quotes are stripped', parsePostgresUrl("psql 'postgresql://u:p@h/db'")?.database, 'db');
equal('JDBC URLs read user and password from the query', parsePostgresUrl('jdbc:postgresql://h:5432/db?user=bob&password=x')?.username, 'bob');
equal('no-verify means encrypt without verifying', parsePostgresUrl('postgres://u@h/db?sslmode=no-verify')?.sslMode, 'require');
equal('ssl=true means require', parsePostgresUrl('postgres://u@h/db?ssl=true')?.sslMode, 'require');
equal('a failover host list connects to the first', parsePostgresUrl('postgres://u@a:5432,b:5432/db')?.host, 'a');
check('anything else is not a URL', parsePostgresUrl('host=localhost dbname=x') === null && !looksLikePostgresUrl('mysql://x'));
check(
    'the URL written back leaves the password out',
    formatPostgresUrl({ host: 'h', port: 5432, database: 'd b', username: 'u', password: 'secret', sslMode: 'require' }) ===
        'postgresql://u@h:5432/d%20b?sslmode=require',
);

process.stdout.write('\nPostgres connection identity\n');
{
    // Supabase puts the project in the username. These refs are the 20-character ids it issues.
    const refA = 'a'.repeat(20);
    const refB = 'b'.repeat(20);
    const sessionHost = 'aws-0-eu-central-1.pooler.supabase.com';
    const transactionHost = 'aws-1-eu-central-1.pooler.supabase.com';
    const directHost = `db.${refA}.supabase.co`;
    const canonical = `postgres:${directHost}:5432/postgres`;

    const session = postgresConnectionId(sessionHost, 5432, 'postgres', `postgres.${refA}`);
    const transaction = postgresConnectionId(transactionHost, 6543, 'postgres', `postgres.${refA}`);
    const direct = postgresConnectionId(directHost, 5432, 'postgres', 'postgres');
    const other = postgresConnectionId(sessionHost, 5432, 'postgres', `postgres.${refB}`);

    check(
        'two Supabase projects on one pooler get different ids',
        session !== other && other === `postgres:db.${refB}.supabase.co:5432/postgres`,
        `${session} vs ${other}`,
    );
    check(
        'direct host, session pooler and transaction pooler share one id',
        direct === session && session === transaction && direct === canonical,
        `direct ${direct}, session ${session}, transaction ${transaction}`,
    );
    equal('the dedicated pooler on the direct host shares that id', postgresConnectionId(directHost, '6543', 'postgres', 'postgres'), canonical);
    equal(
        'the direct host is matched ignoring case',
        postgresConnectionId(`DB.${refA.toUpperCase()}.SUPABASE.CO`, 5432, 'postgres', 'postgres'),
        canonical,
    );
    equal(
        'the pooler host is matched ignoring case',
        postgresConnectionId(sessionHost.toUpperCase(), '6543', 'postgres', `Postgres.${refA.toUpperCase()}`),
        canonical,
    );
    equal(
        "a pooler host with no project ref keeps today's id",
        postgresConnectionId(sessionHost, 6543, 'postgres', 'postgres'),
        `postgres:${sessionHost}:6543/postgres`,
    );
    equal(
        "a dotted user that is not a ref keeps today's id on the pooler",
        postgresConnectionId(sessionHost, 5432, 'postgres', 'john.doe'),
        `postgres:${sessionHost}:5432/postgres`,
    );
    equal(
        "a direct host on another port keeps today's id",
        postgresConnectionId(directHost, 5433, 'postgres', 'postgres'),
        `postgres:${directHost}:5433/postgres`,
    );
    equal("a normal host keeps today's id", postgresConnectionId('db.internal', 5433, 'shop', 'someone'), 'postgres:db.internal:5433/shop');
    equal(
        "a dotted username on a normal host keeps today's id",
        postgresConnectionId('db.example.com', 5432, 'shop', 'john.doe'),
        'postgres:db.example.com:5432/shop',
    );
    equal('the role is not part of the id', postgresConnectionId(sessionHost, 6543, 'postgres', `service_role.${refA}`), canonical);
}

// Supabase prints a stand-in instead of the password, and its direct host is IPv6-only.
process.stdout.write('\nSupabase placeholders and direct host\n');
const supabaseDirect = 'db.abcdefghijklmnopqrst.supabase.co';
const ipv6Hint =
    "Supabase's direct connection (db.<ref>.supabase.co) is IPv6-only unless the project has the IPv4 add-on, and this network can't reach it. In Supabase, open Connect and copy the Session pooler string instead (port 5432).";
equal(
    'a Supabase direct URL drops [YOUR-PASSWORD]',
    parsePostgresUrl(`postgresql://postgres:[YOUR-PASSWORD]@${supabaseDirect}:5432/postgres`),
    {
        host: supabaseDirect,
        port: 5432,
        database: 'postgres',
        username: 'postgres',
        password: '',
        passwordPlaceholder: true,
    },
);
equal(
    'a Supabase pooler URL drops [YOUR-PASSWORD]',
    parsePostgresUrl('postgresql://postgres.abcdefghijklmnopqrst:[YOUR-PASSWORD]@aws-0-eu-central-1.pooler.supabase.com:6543/postgres'),
    {
        host: 'aws-0-eu-central-1.pooler.supabase.com',
        port: 6543,
        database: 'postgres',
        username: 'postgres.abcdefghijklmnopqrst',
        password: '',
        passwordPlaceholder: true,
    },
);
for (const placeholder of [
    '[your-password]',
    '[YOUR_PASSWORD]',
    '[PASSWORD]',
    '<password>',
    'YOUR-PASSWORD',
    'YOUR PASSWORD',
    '[ YOUR-PASSWORD ]',
    '%5BYOUR-PASSWORD%5D',
    '%3Cpassword%3E',
]) {
    const parsed = parsePostgresUrl(`postgresql://postgres:${placeholder}@h/db`);
    equal(`placeholder ${placeholder} is not a password`, parsed?.password, '');
    check(`placeholder ${placeholder} is flagged`, parsed?.passwordPlaceholder === true);
}
{
    const kept = parsePostgresUrl(`postgresql://postgres:sec[ret]@${supabaseDirect}:5432/postgres`);
    equal('a real password with brackets is kept', kept?.password, 'sec[ret]');
    check('and it is not a placeholder', kept?.passwordPlaceholder !== true);
}
equal('a password that only contains the placeholder text is kept', parsePostgresUrl('postgres://u:x[YOUR-PASSWORD]y@h/db')?.password, 'x[YOUR-PASSWORD]y');
equal('my[password] is kept', parsePostgresUrl('postgres://u:my[password]@h/db')?.password, 'my[password]');
equal('the word password on its own is kept', parsePostgresUrl('postgres://u:password@h/db')?.password, 'password');
{
    const fromQuery = parsePostgresUrl(`postgresql://postgres@${supabaseDirect}:5432/postgres?password=%5BYOUR-PASSWORD%5D`);
    equal('a placeholder in the query string is dropped', fromQuery?.password, '');
    check('and that one is flagged too', fromQuery?.passwordPlaceholder === true);
}
for (const message of [
    'A socket operation was attempted to an unreachable network. (os error 10051)',
    'os error 10065',
    'No such host is known',
    'failed to lookup address information',
    'Network is unreachable',
    'No route to host',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'connection timed out',
    'pool timed out while waiting for an open connection',
    'error communicating with database: A socket operation was attempted to an unreachable network. (os error 10051)',
]) {
    equal(`IPv6 hint for: ${message}`, pgSupabaseDirectHint(supabaseDirect, message), ipv6Hint);
}
equal('the pooler host gets no IPv6 hint', pgSupabaseDirectHint('aws-0-eu-central-1.pooler.supabase.com', 'Network is unreachable'), null);
equal('another host gets no IPv6 hint', pgSupabaseDirectHint('localhost', 'os error 10051'), null);
equal(
    'an authentication error gets no IPv6 hint',
    pgSupabaseDirectHint(supabaseDirect, 'error returned from database: password authentication failed for user "postgres"'),
    null,
);
equal(
    'connection refused is not the IPv6 failure',
    pgSupabaseDirectHint(supabaseDirect, 'No connection could be made because the target machine actively refused it. (os error 10061)'),
    null,
);

process.stdout.write('\nCSV\n');
equal('quoted fields with commas, quotes and newlines', parseCsv('a,b\n"x, y","say ""hi""\nthere"\n'), [
    ['a', 'b'],
    ['x, y', 'say "hi"\nthere'],
]);
equal('CRLF line endings and a byte-order mark', parseCsv(String.fromCharCode(0xfeff) + 'a;b\r\n1;2\r\n', ';'), [
    ['a', 'b'],
    ['1', '2'],
]);
equal('blank lines are not records', parseCsv('a\n\nb\n'), [['a'], ['b']]);
equal('empty trailing fields are kept', parseCsv('a,,\n'), [['a', '', '']]);
equal('semicolons detected', detectDelimiter('a;b;c\n1;2;3\n4;5;6'), ';');
equal('tabs detected', detectDelimiter('a\tb\n1\t2'), '\t');
equal('commas detected despite a semicolon in a value', detectDelimiter('name,note\nx,"a;b"\ny,c'), ',');
equal('integers', inferColumnType(['1', '22', '', '-3']), 'integer');
equal('leading zeros stay text', inferColumnType(['02134', '10001']), 'text');
equal('decimals', inferColumnType(['1.5', '2', '.25']), 'real');
equal('dates', inferColumnType(['2026-01-02', '2025-12-31']), 'date');
equal('timestamps', inferColumnType(['2026-01-02 10:00:00', '2026-01-02T10:00:00Z']), 'timestamp');
equal('booleans', inferColumnType(['true', 'false', 'yes']), 'boolean');
equal('SQLite types', [sqlTypeFor('integer', 'sqlite'), sqlTypeFor('real', 'sqlite'), sqlTypeFor('date', 'sqlite')], ['INTEGER', 'REAL', 'TEXT']);
equal('Postgres types', [sqlTypeFor('integer', 'postgres'), sqlTypeFor('timestamp', 'postgres')], ['bigint', 'timestamptz']);
equal('empty and repeated header names are made unique', headerNames(['id', '', 'Id', 'name']), ['id', 'column_2', 'Id_2', 'name']);

process.stdout.write('\nSQL literals and copy formats\n');
equal('strings double their quotes', sqlLiteral("it's", 'sqlite'), "'it''s'");
equal('NULL', sqlLiteral(null, 'postgres'), 'NULL');
equal('booleans per dialect', [sqlLiteral(true, 'postgres'), sqlLiteral(true, 'sqlite')], ['TRUE', '1']);
equal('blobs per dialect', [sqlLiteral(new Uint8Array([0xde, 0xad]), 'sqlite'), sqlLiteral(new Uint8Array([0xde, 0xad]), 'postgres')], ["X'dead'", "'\\xdead'::bytea"]);
equal('non-finite numbers in Postgres', sqlLiteral(Number.NaN, 'postgres'), "'NaN'");
check('a NUL character is refused, not truncated', threw(() => sqlLiteral('a\0b', 'sqlite')));
check('an omitted blob cannot be written as SQL', threw(() => sqlLiteral(new OmittedBlob(10), 'sqlite')));
equal('cell text for blobs is base64', cellText(new Uint8Array([104, 105])), 'aGk=');
equal(
    'TSV quotes only what needs it',
    formatRows(['a', 'b'], [['x\ty', 'plain'], [null, 1]], 'tsv', { dialect: 'sqlite' }),
    'a\tb\n"x\ty"\tplain\n\t1',
);
equal(
    'INSERT uses the quoted table and columns',
    formatRows(['id', 'name'], [[1, "O'Brien"]], 'insert', { dialect: 'postgres', table: '"public"."people"', quotedColumns: ['"id"', '"name"'] }),
    `INSERT INTO "public"."people" ("id", "name") VALUES (1, 'O''Brien');`,
);
equal('one row as JSON is an object', formatRows(['a'], [[1]], 'json', { dialect: 'sqlite' }), '{\n  "a": 1\n}');
equal(
    'Markdown escapes pipes and shows NULL',
    formatRows(['a', 'b'], [['x|y', null]], 'markdown', { dialect: 'sqlite' }),
    '| a | b |\n| --- | --- |\n| x\\|y | NULL |',
);

process.stdout.write('\nMermaid schema export\n');
{
    const column = (name: string, pk = 0, type = 'int') => ({ cid: 0, name, type, pk, notnull: pk ? 1 : 0 });
    const key = (id: number, seq: number, from: string, table: string, to = '') => ({
        id, seq, from, table, to, on_update: 'NO ACTION', on_delete: 'NO ACTION', match: 'NONE',
    });
    const diagram = schemaToMermaid([
        {
            name: 'sales.orders',
            columns: [column('order_id', 2), column('shop', 1)],
            foreignKeys: [],
            indexes: [],
        },
        {
            name: 'order lines',
            columns: [column('shop', 1), column('order_id', 2), column('line', 3), column('unit price', 0, 'decimal(10,2)')],
            foreignKeys: [key(0, 1, 'order_id', 'sales.orders'), key(0, 0, 'shop', 'sales.orders')],
            indexes: [],
        },
    ]);
    equal('one relationship per constraint, in key order even with implicit target columns', diagram, [
        'erDiagram',
        '    "sales.orders" {',
        '        int order_id PK',
        '        int shop PK',
        '    }',
        '    "order lines" {',
        '        int shop PK, FK',
        '        int order_id PK, FK',
        '        int line PK',
        '        decimal(10_2) unit_price "unit price decimal(10,2)"',
        '    }',
        '    "sales.orders" ||--o{ "order lines" : "shop, order_id → shop, order_id"',
        '',
    ].join('\n'));

    const self = schemaToMermaid([{
        name: 'a"b',
        columns: [column('id', 1), column('next_id'), column('outside')],
        foreignKeys: [key(0, 0, 'next_id', 'a"b', 'id'), key(1, 0, 'outside', 'hidden', 'id')],
        indexes: [{ name: 'next', unique: true, columns: ['next_id'] }],
    }]);
    equal('a nullable unique reference stays in the visible schema', self.split('\n').filter(line => line.includes(' : ')),
        ['    "a#34;b" |o..o| "a#34;b" : "next_id → id"']);

    const odd = schemaToMermaid([{
        name: '订单',
        columns: [column('pk'), column('编号'), column('unit price'), column('unit_price'), column('x"y\nvalue')],
        foreignKeys: [],
        indexes: [],
    }]);
    equal('reserved words, name collisions and quoted identifiers keep their original spelling', odd.split('\n').slice(1, 7), [
        '    "订单" {',
        '        int column1 "pk int"',
        '        int column2 "编号 int"',
        '        int unit_price_ "unit price int"',
        '        int unit_price',
        '        int x_y_value "x#34;y#10;value int"',
    ]);
}

process.stdout.write('\ncell parsing\n');
const col = (type: string, notnull = 0) => ({ name: 'c', type, notnull });
equal('integers become numbers', parseCellText(col('INTEGER'), '-42'), { ok: true, value: -42 });
equal('huge integers stay exact text', parseCellText(col('bigint'), '9007199254740993'), { ok: true, value: '9007199254740993' });
check('letters in an integer are refused', !parseCellText(col('int4'), '4x').ok);
equal('empty is NULL when allowed', parseCellText(col('text'), ''), { ok: true, value: null });
check('empty is refused when required', !parseCellText(col('text', 1), '').ok);
equal('booleans accept yes', parseCellText(col('boolean'), 'yes'), { ok: true, value: true });
check('invalid JSON is refused for json columns', !parseCellText(col('jsonb'), '{oops').ok);
equal('type families', [typeFamily('character varying(20)'), typeFamily('serial'), typeFamily('numeric(10,2)'), typeFamily('interval')], ['text', 'integer', 'number', 'text']);
for (const type of ["enum('print','web')", "set('boolean','real')", "ENUM('floating','doubles','numeric','decimal','money','serial')", "enum('it''s an int','json')"]) {
    equal(`${type} holds text, whatever its values say`, [typeFamily(type), parseCellText(col(type), 'web')], ['text', { ok: true, value: 'web' }]);
}
for (const type of ['maintenance_status', 'sprint', '"Print Int"', 'crm.real_estate', 'number_plate', 'boolean_like', 'json_kind', 'integer[]', 'INT4[]', 'numeric(10,2)[]', 'boolean[]', 'jsonb[]', 'int8range', 'int4multirange', 'numrange']) {
    equal(`Postgres ${type} is edited as text`, typeFamily(type), 'text');
}
const FAMILIES: Record<string, string[]> = {
    integer: ['INTEGER', 'INT', 'int2', 'int4', 'int8', 'INT64', 'uint32', 'smallint', 'bigint(20) unsigned', 'mediumint', 'tinyint(1) unsigned', 'int(10) unsigned zerofill', 'UNSIGNED BIG INT', 'LONG INTEGER', 'serial', 'bigserial', 'SMALLSERIAL'],
    number: ['REAL', 'FLOAT', 'float8', 'FLOATING POINT', 'double', 'double precision', 'DOUBLE UNSIGNED', 'numeric', 'numeric(10,2)', 'DECIMAL(10,2) unsigned', 'money', 'smallmoney', 'NUMBER', 'NUMBER(10,2)', 'BINARY_DOUBLE'],
    boolean: ['bool', 'BOOLEAN'],
    json: ['json', 'JSONB'],
    text: ['point', 'interval', 'INTERVAL DAY', 'varchar(20)', 'timestamp with time zone', 'uuid', 'vector(3)', 'BLOB', ''],
};
for (const [family, types] of Object.entries(FAMILIES)) {
    equal(`the types that hold ${family === 'text' ? 'anything else' : family} are still read so`, types.filter((t) => typeFamily(t) !== family), []);
}
check('JSON text is recognised for the viewer', JSON.stringify(asJsonDocument('{"a":[1,2]}')) === '{"a":[1,2]}');
check('plain text is not JSON', asJsonDocument('hello') === undefined && asJsonDocument('{not json}') === undefined);

process.stdout.write('\nthe statement under the cursor\n');
const script = "SELECT 1;\n\nSELECT ';' AS semi;\nSELECT 3";
const ranges = statementRanges(script);
equal('a semicolon in a string does not split', ranges.map((r) => r.sql), ['SELECT 1', "SELECT ';' AS semi", 'SELECT 3']);
equal('inside the second statement', statementAt(script, script.indexOf('semi'))?.sql, "SELECT ';' AS semi");
equal('right after a semicolon is the statement before it', statementAt(script, script.indexOf(';') + 1)?.sql, 'SELECT 1');
equal('a blank line belongs to the statement above', statementAt(script, script.indexOf('\n\n') + 1)?.sql, 'SELECT 1');
equal('the end of the script is the last statement', statementAt(script, script.length)?.sql, 'SELECT 3');
check('an empty script has no statement', statementAt('   ', 1) === null);
const trigger =
    'CREATE TRIGGER stamp AFTER INSERT ON notes BEGIN\n' +
    '  UPDATE notes SET size = CASE WHEN length(new.body) > 9 THEN 2 ELSE 1 END WHERE id = new.id;\n' +
    '  INSERT INTO seen (note) VALUES (new.id);\n' +
    'END';
const withTrigger = `SELECT 1;\n${trigger};\nINSERT INTO notes (id, body) VALUES (1, 'a long enough note');`;
equal(
    'a trigger is one statement, its body and all',
    statementRanges(withTrigger, 'sqlite').map((r) => r.sql),
    ['SELECT 1', trigger, "INSERT INTO notes (id, body) VALUES (1, 'a long enough note')"],
);
equal("the cursor in a trigger's body runs the whole trigger", statementAt(withTrigger, withTrigger.indexOf('INSERT INTO seen'), 'sqlite')?.sql, trigger);
equal('right after its END is still the trigger', statementAt(withTrigger, withTrigger.indexOf('END;') + 4, 'sqlite')?.sql, trigger);

process.stdout.write('\nNames as autocomplete inserts them\n');
equal('SQLite: capitals go in as written', completionName('Suppliers', 'sqlite'), 'Suppliers');
equal('SQLite: a space is quoted', completionName('Unit Price', 'sqlite'), '"Unit Price"');
equal('SQLite: a plain name stays plain', completionName('customer_id', 'sqlite'), 'customer_id');
equal('Postgres: capitals are quoted, or they fold to lower case', completionName('createdAt', 'postgres'), '"createdAt"');
equal('Postgres: a lower-case name stays plain', completionName('created_at', 'postgres'), 'created_at');
equal('a leading digit is quoted', completionName('2fa', 'postgres'), '"2fa"');
equal('a quote inside a name is doubled', completionName('a"b', 'postgres'), '"a""b"');

process.stdout.write('\nColumn names without table. first\n');
const shop: ColumnCatalog = {
    dialect: 'sqlite',
    defaultSchema: null,
    tables: [
        { schema: null, table: 'orders', columns: [{ name: 'id', type: 'INTEGER' }, { name: 'customer_id', type: 'INTEGER' }, { name: 'status', type: 'TEXT' }] },
        { schema: null, table: 'customers', columns: [{ name: 'id', type: 'INTEGER' }, { name: 'name', type: 'TEXT' }] },
        { schema: null, table: 'Order Details', columns: [{ name: 'Unit Price', type: 'REAL' }] },
    ],
};
/** Options with the cursor where `|` is, and the `|` removed. */
function at(catalog: ColumnCatalog, sqlWithCursor: string) {
    const offset = sqlWithCursor.indexOf('|');
    const sql = sqlWithCursor.replace('|', '');
    // The word being typed starts where its letters do.
    let from = offset;
    while (from > 0 && /[A-Za-z0-9_$]/.test(sql[from - 1])) from--;
    return columnOptions(catalog, sql, from);
}
/** What the popup shows for each option. */
const labels = (options: ReturnType<typeof at>) => (options ? options.map((o) => o.display ?? o.label) : null);
equal(
    'FROM and JOIN tables with their aliases',
    tablesIn('SELECT * FROM orders o JOIN customers AS c ON c.id = o.customer_id').map((t) => [t.table.name, t.alias?.name ?? null]),
    [['orders', 'o'], ['customers', 'c']],
);
equal('a FROM list, UPDATE and INSERT INTO', tablesIn('UPDATE a SET x = 1; INSERT INTO b (y) SELECT * FROM c, d').map((t) => t.table.name), ['a', 'b', 'c', 'd']);
equal("names in strings and comments are not tables", tablesIn("SELECT 'FROM fake' FROM real -- FROM other").map((t) => t.table.name), ['real']);
check('nothing after FROM: a table belongs there', at(shop, 'SELECT * FROM |') === null);
check('nothing after AS: an alias belongs there', at(shop, 'SELECT count(*) AS n| FROM orders') === null);
check('nothing inside VALUES', at(shop, 'INSERT INTO orders (status) VALUES (|') === null);
equal('the FROM table\'s columns, even when FROM comes later', labels(at(shop, 'SELECT st| FROM orders')), ['id', 'customer_id', 'status']);
equal(
    'a name two tables share comes qualified by alias',
    labels(at(shop, 'SELECT | FROM orders o JOIN customers c ON c.id = o.customer_id')),
    ['o.id', 'customer_id', 'status', 'c.id', 'name'],
);
equal(
    'a shared name is still found by its first letter',
    at(shop, 'SELECT i| FROM orders o JOIN customers c ON c.id = o.customer_id')
        ?.filter((o) => o.label.startsWith('i'))
        .map((o) => o.apply),
    ['o.id', 'c.id'],
);
equal('INSERT INTO t ( lists t\'s columns', labels(at(shop, 'INSERT INTO customers (|')), ['id', 'name']);
equal('a column that needs quotes is inserted quoted', at(shop, 'SELECT | FROM "Order Details"')?.[0]?.apply, '"Unit Price"');
equal(
    'with no FROM yet, every column once',
    at(shop, 'SELECT i|')?.map((o) => `${o.label}: ${o.detail}`),
    ['id: orders +1', 'customer_id: orders · INTEGER', 'status: orders · TEXT', 'name: customers · TEXT', 'Unit Price: Order Details · REAL'],
);
const pgCatalog: ColumnCatalog = {
    dialect: 'postgres',
    defaultSchema: 'public',
    tables: [
        { schema: 'public', table: 'users', columns: [{ name: 'createdAt', type: 'timestamp' }] },
        { schema: 'auth', table: 'sessions', columns: [{ name: 'token', type: 'text' }] },
    ],
};
equal('Postgres: a bare name folds to lower case', labels(at(pgCatalog, 'SELECT | FROM Users')), ['createdAt']);
equal('Postgres: camelCase goes in quoted', at(pgCatalog, 'SELECT | FROM users')?.[0]?.apply, '"createdAt"');
equal('Postgres: schema-qualified tables', labels(at(pgCatalog, 'SELECT | FROM auth.sessions s')), ['token']);

process.stdout.write('\nWhat an agent approval shows\n');
const diffSql = (sql: string) => buildDiffQuery(classifyStatement(sql))?.sql ?? null;
equal('a DELETE shows the rows it deletes', diffSql("DELETE FROM orders WHERE status = 'new'"), "SELECT * FROM orders WHERE status = 'new' LIMIT 21");
equal('an unbounded DELETE shows the table', diffSql('DELETE FROM orders'), 'SELECT * FROM orders LIMIT 21');
equal(
    'an UPDATE computes each new value beside the old',
    diffSql("UPDATE orders o SET status = 'paid', total = total * 2 WHERE o.id < 4"),
    "SELECT *, ('paid') AS __litedb_new_0, (total * 2) AS __litedb_new_1 FROM orders o WHERE o.id < 4 LIMIT 21",
);
equal(
    'a quoted column keeps its name',
    buildDiffQuery(classifyStatement('UPDATE "Order Details" SET "Unit Price" = 1 WHERE "OrderID" = 7'))?.assigned,
    ['Unit Price'],
);
check('UPDATE … FROM is not sampled: the join would have to be repeated', diffSql('UPDATE a SET x = b.y FROM b WHERE a.id = b.id') === null);
check('a tuple assignment is not sampled', diffSql('UPDATE t SET (a, b) = (1, 2) WHERE id = 1') === null);
const insertDiff = buildDiffQuery(classifyStatement("INSERT INTO people (name, score) VALUES ('Ada', 1), ('Alan', 2) ON CONFLICT DO NOTHING"));
equal(
    'an INSERT shows the rows its source produces',
    insertDiff && { sql: insertDiff.sql, columns: insertDiff.insertColumns },
    { sql: "SELECT * FROM (VALUES ('Ada', 1), ('Alan', 2)) AS __litedb_source LIMIT 21", columns: ['name', 'score'] },
);
equal(
    'INSERT … SELECT samples the SELECT',
    diffSql('INSERT INTO archive SELECT * FROM orders WHERE total < 5'),
    'SELECT * FROM (SELECT * FROM orders WHERE total < 5) AS __litedb_source LIMIT 21',
);
const mysqlDiff = (sql: string) => buildDiffQuery(classifyStatement(sql, 'mysql'));
equal(
    'MySQL: VALUES is read as a SELECT, which every version takes',
    [
        "INSERT INTO people (name, score) VALUES ('Ada, Jr.', 1 + (2 * 3)), (concat('a', 'b'), NULL) ON DUPLICATE KEY UPDATE score = VALUES(score)",
        "INSERT IGNORE INTO people VALUE ('Ada')",
        'REPLACE INTO people VALUES ROW(1, 2), ROW(3, 4)',
        'INSERT INTO archive SELECT * FROM orders WHERE total < 5 ON DUPLICATE KEY UPDATE total = 1',
        'INSERT INTO people () VALUES ()',
    ].map((sql) => mysqlDiff(sql)?.sql ?? null),
    [
        "SELECT * FROM (SELECT 'Ada, Jr.' AS column1, 1 + (2 * 3) AS column2 UNION ALL SELECT concat('a', 'b'), NULL) AS __litedb_source LIMIT 21",
        "SELECT * FROM (SELECT 'Ada' AS column1) AS __litedb_source LIMIT 21",
        'SELECT * FROM (SELECT 1 AS column1, 2 AS column2 UNION ALL SELECT 3, 4) AS __litedb_source LIMIT 21',
        'SELECT * FROM (SELECT * FROM orders WHERE total < 5) AS __litedb_source LIMIT 21',
        null,
    ],
);
equal(
    'and only the rows the card shows, with one more to say there are more',
    mysqlDiff(`INSERT INTO n (i) VALUES ${Array.from({ length: 500 }, (_, i) => `(${i})`).join(', ')}`)?.sql.split('UNION ALL').length,
    21,
);
check('DEFAULT VALUES has nothing to show', diffSql('INSERT INTO t DEFAULT VALUES') === null);
check('DDL has no rows to show', diffSql('DROP TABLE orders') === null);
const updated = shapeDiff(
    { mode: 'update', sql: '', assigned: ['status'] },
    { columns: ['id', 'status', '__litedb_new_0'], rows: [[1, 'new', 'paid'], [2, null, 'paid']] },
);
equal('an UPDATE sample keeps old and new apart', [updated.columns, updated.rows, updated.changes], [
    ['id', 'status'],
    [['1', 'new'], ['2', 'NULL']],
    [{ column: 'status', values: ['paid', 'paid'] }],
]);
equal(
    'a card says who a row is, not only its id',
    [['id', 'name', 'email'], ['id', 'first_name', 'last_name', 'email'], ['id', 'customer_name', 'total'], ['id', 'plan', 'email'], ['id', 'filename', 'sku'], ['id', 'total']].map(calledBy),
    [[1], [1, 2], [1], [2], [2], []],
);
check('one row more than shown means there are more', shapeDiff({ mode: 'delete', sql: '' }, { columns: ['id'], rows: [[1], [2], [3]] }, 2).truncated);
equal('cells read as text', [formatCell(null), formatCell(new Uint8Array(3)), formatCell('x'.repeat(200)).length], ['NULL', '[3 bytes]', 120]);
equal('column names match ignoring case', columnIndex(['ID', 'Status'], 'status'), 1);
equal('request files are told from answers', [requestToken('abc.json'), requestToken('abc.decision.json'), requestToken('abc.json.partial')], ['abc', null, null]);
const sample: ApprovalRequest = {
    version: 1, token: 't1', createdAt: '2026-11-09T10:00:00Z', expiresAt: '2026-11-09T10:05:00Z', client: 'claude-code',
    connection: 'sqlite:/a.db', connectionId: 'sqlite:/a.db', dialect: 'sqlite', policy: 'guarded', reason: 'r',
    destructive: true, requireTypedConfirmation: false, confirmPhrase: 'orders',
    statements: [{ sql: 'DELETE FROM orders WHERE id = 1', kind: 'destructive', verb: 'DELETE', table: 'orders', unbounded: false, reason: '',
        affectedRows: 1, estimatedRows: null, tableRows: 5, tableRowsCapped: false, diff: null }],
};
equal('a request reads back as written', parseRequest(serializeRequest(sample)), sample);
check('a request from a newer version is ignored', parseRequest(JSON.stringify({ ...sample, version: 2 })) === null);
check('an answer for another token does not count', parseDecision(JSON.stringify({ token: 'x', decision: 'approved' }), 't1') === null);
check('an answer must say approved or declined', parseDecision(JSON.stringify({ token: 't1', decision: 'yes' }), 't1') === null);

process.stdout.write('\nWhat an approval says a write affects\n');
{
    // The agent's card names the table; the SQL editor's leaves it to the reason above.
    const affects = (rows: number | null, tableRows: number | null, tableRowsCapped: boolean, table: string | null = 'users', unbounded = false) =>
        affectedLine({ rows, tableRows, tableRowsCapped, unbounded, table });
    equal('a count read against the table', affects(2, 4, false, 'orders')?.text, 'Affects 2 of 4 rows in orders');
    equal('all of a counted table, in red', affects(4, 4, false, 'orders'), { text: 'Affects 4 of 4 rows in orders, every row in the table', everyRow: true });
    equal('a table of one row', affects(1, 1, false)?.text, 'Affects 1 of 1 row in users, every row in the table');
    equal('a count under the probed size', affects(12, 200, true), { text: 'Affects 12 of 200+ rows in users', everyRow: false });
    equal('...up to one short of it', affects(199, 200, true)?.text, 'Affects 199 of 200+ rows in users');
    // "1,204 of 200+" would only say the probe stopped first.
    equal('a count that reaches the probed size stands alone', affects(200, 200, true)?.text, 'Affects 200 rows in users');
    equal('so does a count past it, and not in red', affects(1204, 200, true), { text: 'Affects 1,204 rows in users', everyRow: false });
    equal('the SQL editor leaves the table out', affects(1204, 200, true, null)?.text, 'Affects 1,204 rows');
    equal('a count with no size to read it against', [affects(3, null, false)?.text, affects(1, null, false)?.text], [
        'Affects 3 rows in users',
        'Affects 1 row in users',
    ]);
    equal('...or an empty table', affects(0, 0, false), { text: 'Affects 0 rows in users', everyRow: false });
    equal('no WHERE on a big table', affects(null, 200, true, 'users', true), { text: 'Affects every row of 200+ rows in users', everyRow: true });
    equal('an INSERT adds rows', [1, 3].map((n) => affectedLine({ rows: n, tableRows: null, tableRowsCapped: false, unbounded: false, verb: 'INSERT', table: 'orders' })?.text), ['Adds 1 row to orders', 'Adds 3 rows to orders']);
    check('rows not counted: the card falls back on the estimate', affects(null, 200, true) === null && affects(null, null, false) === null);
    // The SQL editor's card writes numbers the machine's way; the agent's, as the agent is told them.
    const german = (counts: ImpactCounts) => affectedLine(counts, (n) => n.toLocaleString('de-DE'))?.text;
    equal(
        'each number is written the way the card asks',
        [
            german({ rows: 1204, tableRows: 4812, tableRowsCapped: false, unbounded: false }),
            german({ rows: 1204, tableRows: 200, tableRowsCapped: true, unbounded: false }),
        ],
        ['Affects 1.204 of 4.812 rows', 'Affects 1.204 rows'],
    );
}

process.stdout.write('\nWhich requests for approval the audit log shows answered\n');
{
    type Logged = Parameters<typeof answeredRequests>[0][number];
    const SQL = "UPDATE customers SET city = 'Paris' WHERE country = 'France'";
    const OTHER = 'DELETE FROM orders WHERE id = 1';
    let n = 0;
    /** Claude Code asking for the UPDATE on the sample, or its answer. */
    const logged = (decision: Logged['decision'], patch: Partial<Logged> = {}): Logged => ({
        id: `e${++n}`, provenance: 'ai', connection: 'sqlite:sample.db', client: 'claude-code', sql: SQL, decision, ...patch,
    });
    /** Whether each request was answered, in a log written oldest first. */
    const answered = (...oldestFirst: Logged[]) => {
        const ids = answeredRequests([...oldestFirst].reverse());
        return oldestFirst.filter((e) => e.decision === 'pending').map((e) => ids.has(e.id));
    };
    equal('approved: the request was answered', answered(logged('pending'), logged('approved')), [true]);
    equal('declined: so was this one', answered(logged('pending'), logged('declined')), [true]);
    equal('nobody answered: it still says it did not run', answered(logged('pending')), [false]);
    equal(
        'an answer counts for the same SQL, connection and agent only',
        answered(
            logged('pending'),
            logged('approved', { sql: OTHER }),
            logged('approved', { connection: 'sqlite:shop.db' }),
            logged('approved', { client: 'cursor-vscode' }),
        ),
        [false],
    );
    equal(
        '...and the same statement run from the editor is not one',
        answered(logged('pending', { client: null }), logged('approved', { provenance: 'user', client: undefined })),
        [false],
    );
    equal(
        'a log from before agents were named still pairs them',
        answered(logged('pending', { client: undefined }), logged('approved', { client: undefined })),
        [true],
    );
    equal('an answer from before the request is not its answer', answered(logged('approved'), logged('pending')), [false]);
    equal('asked twice, approved once: the later request has the answer', answered(logged('pending'), logged('pending'), logged('approved')), [false, true]);
    equal('asked twice, answered twice', answered(logged('pending'), logged('pending'), logged('approved'), logged('declined')), [true, true]);
    equal(
        'a script: each statement has its own request and answer',
        answered(logged('pending'), logged('pending', { sql: OTHER }), logged('approved'), logged('approved', { sql: OTHER })),
        [true, true],
    );
    equal(
        'a write that ran without a prompt, or a block, answers nothing',
        answered(logged('pending'), logged('allowed'), logged('blocked')),
        [false],
    );
}

process.stdout.write('\nUndo for agent writes\n');
const blob = decodeValue(encodeValue(new Uint8Array([1, 2, 255]))!);
check('blobs survive the file', blob instanceof Uint8Array && Array.from(blob).join() === '1,2,255');
check('big integers survive the file', decodeValue(encodeValue(9007199254740993n)!) === 9007199254740993n);
check('an array column is not saved: it would not come back faithfully', encodeValue(['a']) === undefined);
const undoBase = { version: 1, id: 'u', table: 'lines', dialect: 'sqlite', connectionId: 'c', sql: '', capturedAt: '' } as const;
const composite: UndoRecord = {
    ...undoBase,
    kind: 'delete',
    key: ['order_id', 'line'],
    columns: ['order_id', 'line', 'qty'],
    rows: [[1, 1, 5], [1, 2, 7]],
};
equal('a composite key is looked up as a row value', currentStateQueries(composite), [
    'SELECT "order_id", "line" FROM lines WHERE ("order_id", "line") IN (VALUES (1, 1), (1, 2))',
]);
const reused = planUndo(composite, [[1, 2]]);
equal('a deleted row whose key is in use again is left alone', [reused.restore, reused.skipped, reused.statements], [
    1,
    1,
    ['INSERT INTO lines ("order_id", "line", "qty") VALUES (1, 1, 5)'],
]);
const rowidRecord: UndoRecord = { ...undoBase, kind: 'delete', key: ['rowid'], columns: ['rowid', 'body'], rows: [[7, 'note']] };
equal('a table without a key comes back at its rowid', planUndo(rowidRecord, []).statements, [
    "INSERT INTO lines (rowid, \"body\") VALUES (7, 'note')",
]);
const priced: UndoRecord = {
    ...undoBase,
    dialect: 'postgres',
    kind: 'update',
    key: ['id'],
    columns: ['id', 'price'],
    rows: [[1, '10.00']],
    assigned: ['price'],
    after: [[12.5]],
};
equal('12.5 and "12.50" are the same number, whichever driver read them', planUndo(priced, [[1, '12.50']]).statements, [
    'UPDATE lines SET "price" = \'10.00\' WHERE "id" = 1',
]);

process.stdout.write('\nUndo for every change\n');
const keyedInsert: UndoRecord = {
    ...undoBase,
    dialect: 'postgres',
    kind: 'insert',
    key: ['id'],
    columns: ['id', 'email', 'meta'],
    rows: [[1, 'a@x', '{"tier":1}'], [2, 'b@x', null]],
};
equal('a Postgres INSERT reads its rows back by key, every column', currentStateQueries(keyedInsert), [
    'SELECT "id", "id", "email", "meta" FROM lines WHERE "id" IN (1, 2)',
]);
const outAgain = planUndo(keyedInsert, [
    [1, 1, 'a@x', { tier: 1 }],
    [2, 2, 'changed@x', null],
]);
equal('undo deletes the rows still as inserted, and leaves an edited one', [outAgain.restore, outAgain.skipped, outAgain.statements], [
    1,
    1,
    ['DELETE FROM lines WHERE "id" IN (1)'],
]);
check('JSON read back as an object matches the text saved', outAgain.restore === 1);
equal('a row deleted since is nothing to take out', planUndo(keyedInsert, []).restore, 0);

const created: UndoRecord = { ...undoBase, kind: 'create', table: 'notes', object: 'table', lookup: 'notes', expectRows: 0, key: [], columns: [], rows: [] };
equal('a created table is looked up in sqlite_master', schemaStateQueries(created), {
    exists: "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'notes' COLLATE NOCASE",
    rows: 'SELECT COUNT(*) FROM notes',
});
equal('and in Postgres by to_regclass', schemaStateQueries({ ...created, dialect: 'postgres', table: '"public"."notes"' }).exists, `SELECT to_regclass('"public"."notes"') IS NOT NULL`);
equal('an empty created table is dropped', planSchemaUndo(created, { exists: true, rows: 0 }).statements, ['DROP TABLE notes']);
check('one that gained rows is kept', /holds 3 rows now/.test(planSchemaUndo(created, { exists: true, rows: 3 }).reason ?? ''));
check('one already gone is nothing to drop', planSchemaUndo(created, { exists: false, rows: null }).restore === 0);
equal('a created index is dropped', planSchemaUndo({ ...created, object: 'index', table: 'by_email' }, { exists: true, rows: null }).statements, ['DROP INDEX by_email']);
check('existsAnswer reads Postgres and SQLite alike', existsAnswer(true) && existsAnswer('t') && existsAnswer(1) && !existsAnswer(0) && !existsAnswer(false));

const dropped: UndoRecord = {
    ...undoBase,
    kind: 'drop',
    table: 'notes',
    object: 'table',
    lookup: 'notes',
    definition: ['CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)', 'CREATE INDEX by_body ON notes (body)', 'CREATE TRIGGER t AFTER INSERT ON notes BEGIN SELECT 1; END'],
    key: [],
    columns: ['id', 'body'],
    rows: [[1, 'a'], [2, "it's"]],
};
equal('a dropped table comes back: table, rows, then its index and trigger', planSchemaUndo(dropped, { exists: false, rows: null }).statements, [
    'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)',
    `INSERT INTO notes ("id", "body") VALUES (1, 'a'), (2, 'it''s')`,
    'CREATE INDEX by_body ON notes (body)',
    'CREATE TRIGGER t AFTER INSERT ON notes BEGIN SELECT 1; END',
]);
check('not over a table that took its name since', /exists again/.test(planSchemaUndo(dropped, { exists: true, rows: null }).reason ?? ''));
check('a record of a new kind survives the file', parseUndo(JSON.stringify(dropped))?.kind === 'drop');

equal('RETURNING goes before a trailing comment', withReturning('INSERT INTO t (a) VALUES (1) -- note'), 'INSERT INTO t (a) VALUES (1) RETURNING * -- note');
equal('an INSERT with its own RETURNING is left as it is', withReturning('INSERT INTO t (a) VALUES (1) RETURNING id'), null);
equal('a quoted, qualified name is read in parts', nameParts('"public"."Orders"', 'postgres'), ['public', 'Orders']);
equal('Postgres folds an unquoted name', nameParts('Public.Orders', 'postgres'), ['public', 'orders']);

process.stdout.write('\nPostgres row address\n');
equal('a row address is its table oid and its ctid', PG_ROW_LOCATOR_EXPR, "tableoid::text || ':' || ctid::text");
equal('it parses into the oid, the block and the offset', parsePgRowAddress('16398:(0,1)'), { oid: '16398', block: '0', offset: '1' });
equal(
    'and the WHERE names that one row',
    pgLocatorWhere('16398:(0,1)'),
    "tableoid = 16398 AND ctid = '(0,1)'::tid",
);
equal(
    'the widest oid, block and offset still name one row',
    pgLocatorWhere('4294967295:(4294967295,65535)'),
    "tableoid = 4294967295 AND ctid = '(4294967295,65535)'::tid",
);
equal('a zero oid and a zero ctid are well formed', parsePgRowAddress('0:(0,0)'), { oid: '0', block: '0', offset: '0' });
/** What a bad address is refused with. Empty when it was accepted. */
function addressError(value: unknown): string {
    try {
        pgLocatorWhere(value);
        return '';
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
}
const noAddress = 'This row has no usable address.';
const malformed = [
    null,
    undefined,
    1,
    '',
    '(0,1)',
    '16398:(0,1); DROP TABLE t',
    "16398:(0,1)' OR '1'='1",
    '16398:(0, 1)',
    '016398:(0,1)',
    '16398:(00,1)',
    '16398:(0,01)',
    '16398:(-1,1)',
    '16398:(0,1,2)',
    '16398:(0,65536)',
    '4294967296:(0,1)',
    '1:(4294967296,1)',
    ' 16398:(0,1)',
    '16398:(0,1) ',
    '16398:(0,1)\n',
    '+16398:(0,1)',
    '1e2:(0,1)',
    '16398:(0,1)::tid',
];
check(
    'a malformed address is refused, not written into SQL',
    malformed.every((value) => addressError(value) === noAddress && parsePgRowAddress(value) === null),
);
equal(
    'a write that would change more rows than asked is refused in plain words',
    refusedEditMessage('Rolled back, nothing changed: this would change 2 rows, more than the 1 allowed.'),
    'This edit would change 2 rows, so nothing was changed.',
);
equal(
    'and so is one whose count cannot be read',
    refusedEditMessage('rolled back'),
    'This edit would change more rows than intended, so nothing was changed.',
);

process.stdout.write('\nWhere Text to SQL puts its SQL\n');
/** The script after placing `sql` with the cursor at `offset`, and the placed text read back. */
function placed(script: string, offset: number, sql: string): [string, string] {
    const p = placeAfterStatement(script, offset, sql);
    const result = script.slice(0, p.from) + p.insert + script.slice(p.to);
    return [result, result.slice(p.start, p.start + sql.length)];
}
equal('an empty tab takes it whole', placed('', 0, 'SELECT 2'), ['SELECT 2', 'SELECT 2']);
equal('blank lines count as empty', placed('\n\n', 1, 'SELECT 2'), ['SELECT 2', 'SELECT 2']);
equal('after the statement, past its semicolon', placed('SELECT 1;', 3, 'SELECT 2'), ['SELECT 1;\n\nSELECT 2', 'SELECT 2']);
equal('a statement without a semicolon gets one', placed('SELECT 1', 8, 'SELECT 2'), ['SELECT 1;\n\nSELECT 2', 'SELECT 2']);
equal(
    'a statement below is not joined to the new one',
    placed('SELECT 1;\nSELECT 3;', 3, 'SELECT 2'),
    ['SELECT 1;\n\nSELECT 2;\nSELECT 3;', 'SELECT 2'],
);
equal(
    'SQL that ends in a semicolon gets no second one',
    placed('SELECT 1;\nSELECT 3;', 3, 'SELECT 2;'),
    ['SELECT 1;\n\nSELECT 2;\nSELECT 3;', 'SELECT 2;'],
);
equal('a space before the semicolon is kept', placed('SELECT 1 ;', 2, 'SELECT 2'), ['SELECT 1 ;\n\nSELECT 2', 'SELECT 2']);
equal(
    'trailing blank lines stay after the new statement',
    placed('SELECT 1\n\n', 0, 'SELECT 2'),
    ['SELECT 1;\n\nSELECT 2\n\n', 'SELECT 2'],
);
equal(
    'a semicolon in a string does not end the statement',
    placed("SELECT ';' AS x;", 2, 'SELECT 2'),
    ["SELECT ';' AS x;\n\nSELECT 2", 'SELECT 2'],
);
equal(
    "from inside a trigger's body, after the whole trigger",
    placed(`${trigger};\nSELECT 3;`, trigger.indexOf('INSERT INTO seen'), 'SELECT 2'),
    [`${trigger};\n\nSELECT 2;\nSELECT 3;`, 'SELECT 2'],
);
equal('tab titles come from the first line of SQL', titleFromSql('-- note\nselect * from orders where id = 1', 'Query 1'), 'select * from orders where i…');

process.stdout.write("\nWho wrote the editor's text\n");
{
    const span = [{ from: 5, to: 10 }];
    const insert = (at: number, length: number) => ({ fromA: at, toA: at, fromB: at, toB: at + length });
    equal("typing before the model's text moves it", mapSpans(span, [insert(0, 3)]), [{ from: 8, to: 13 }]);
    equal('typing into it splits it around what was typed', mapSpans(span, [insert(7, 2)]), [{ from: 5, to: 7 }, { from: 9, to: 12 }]);
    equal('typing right after it does not join it', mapSpans(span, [insert(10, 2)]), [{ from: 5, to: 10 }]);
    equal('deleting from the middle leaves one span', mapSpans(span, [{ fromA: 6, toA: 8, fromB: 6, toB: 6 }]), [{ from: 5, to: 8 }]);
    equal('several changes in one edit', mapSpans(span, [insert(0, 2), { fromA: 6, toA: 7, fromB: 8, toB: 8 }]), [{ from: 7, to: 11 }]);
    equal('deleting all of it leaves nothing', mapSpans(span, [{ fromA: 4, toA: 11, fromB: 4, toB: 4 }]), []);

    const ask = 'customers in Germany';
    const query = "SELECT name FROM customers WHERE country = 'DE'";
    const answer: AiWriting = { id: 'q', prompt: ask, model: 'model-a', size: nonSpace(query, 0, query.length) };
    const model: Author = { provenance: 'ai', prompt: ask, model: 'model-a' };
    const asWritten: AiSpan[] = [{ from: 0, to: query.length, writing: answer }];
    /** `text` with `from..to` replaced by `insert`, and the spans after that edit. */
    const edit = (text: string, spans: AiSpan[], from: number, to: number, insert: string): [string, AiSpan[]] => [
        text.slice(0, from) + insert + text.slice(to),
        mapSpans(spans, [{ fromA: from, toA: to, fromB: from, toB: from + insert.length }]),
    ];
    const whole = (text: string, spans: AiSpan[]) => authorOf(text, spans, 0, text.length);
    equal('what undo gives back is what an edit removed, where it was', removedSpans(asWritten, [{ fromA: 40, toA: 60, fromB: 40, toB: 41 }]), [{ from: 40, to: 47, writing: answer }]);
    equal('only what is not whitespace counts as written', nonSpace(' a\n\tbc ', 0, 7), 3);
    equal("the model's query is the model's, with what it was asked", whole(query, asWritten), model);
    const value = query.indexOf("'DE'") + 1;
    equal("a tweak leaves it the model's", whole(...edit(query, asWritten, value, value + 2, 'FR')), model);
    equal("cutting a clause leaves the rest the model's", whole(...edit(query, asWritten, query.indexOf(' WHERE'), query.length, '')), model);
    equal('so does adding a longer one', whole(...edit(query, asWritten, query.length, query.length, " AND city = 'Berlin' AND signed_up > '2026-01-01' ORDER BY name")), model);
    equal('typing over all of it makes it yours', whole(...edit(query, asWritten, 0, query.length, 'SELECT 1')), YOU);
    equal('so does rewriting most of it, even with its first word kept', whole(...edit(query, asWritten, query.indexOf('name'), query.length, 'id, total FROM orders WHERE total > 5')), YOU);

    const typed = 'DELETE FROM orders WHERE ';
    const statement = `${typed}status = 'void'`;
    const completed = [writtenAt(typed.length, "status = 'void'", { prompt: null, model: 'inline-model' })];
    equal("an accepted suggestion makes the statement you were typing the model's", whole(statement, completed), { provenance: 'ai', prompt: null, model: 'inline-model' });
    equal('typing over most of the suggestion makes it yours', whole(...edit(statement, completed, typed.length, typed.length + 12, 'total > 5')), YOU);

    const mixed = `SELECT 1;\n\n${query}`;
    const placed: AiSpan[] = [{ from: mixed.length - query.length, to: mixed.length, writing: answer }];
    const statements = statementRanges(mixed);
    equal('in a mix, each statement is put down to whoever wrote it', statements.map((r) => authorOf(mixed, placed, r.from, r.to)), [YOU, model]);
    equal("a run with any of the model's statements is the model's, for the gate", [runAuthor([YOU, model]), runAuthor([YOU])], [model, YOU]);
    check("the tab shows the sparkle while a statement in it is the model's", writtenByAi(mixed, placed, statements));
    const [retyped, gone] = edit(mixed, placed, mixed.length - query.length, mixed.length, 'SELECT 2');
    check('...and not once you have typed over it', !writtenByAi(retyped, gone, statementRanges(retyped)));
    equal(
        'spans saved with a tab are kept only where they fit its text',
        storedSpans([{ from: 0, to: 5, writing: answer }, { from: 3, to: 50, writing: answer }, { from: 2, to: 2, writing: answer }, { from: 0, to: 4 }, null], 10),
        [{ from: 0, to: 5, writing: answer }],
    );
    check('anything else saved there is ignored', storedSpans('nonsense', 10).length === 0);
    const before = restoredTab({ id: 't', title: 'Query 1', sql: 'DELETE FROM t', provenance: 'ai', aiPrompt: 'empty t', aiModel: null });
    equal(
        "a tab saved as the model's before spans stays the model's from end to end",
        before.ai?.map((s) => [s.from, s.to, s.writing.prompt, s.writing.size]),
        [[0, 13, 'empty t', 11]],
    );
    check('...and keeps its sparkle', before.provenance === 'ai');
    check('...and one saved as yours has none', restoredTab({ id: 't', title: 'Query 1', sql: 'SELECT 1', provenance: 'user', aiPrompt: null }).ai?.length === 0);
    check(
        'a tab whose saved spans no longer fit its text has no sparkle',
        restoredTab({ id: 't', title: 'Query 1', sql: 'SELECT 1', provenance: 'ai', ai: [{ from: 0, to: 50, writing: answer }] }).provenance === 'user',
    );

    // The editor keeps the spans through its history, as a tab's editor state does.
    let state = EditorState.create({ doc: 'SELECT 1;\n', extensions: [history(), authorship([])] });
    let clock = 0;
    // Each edit a second apart, so the history keeps them apart as it would a person's.
    const apply = (spec: TransactionSpec) => {
        clock += 1000;
        state = state.update({ ...spec, annotations: Transaction.time.of(clock) }).state;
    };
    const press = (command: StateCommand) => command({ state, dispatch: (tr) => (state = tr.state) });
    const spansNow = () => writtenSpans(state).map((s) => [s.from, s.to]);
    apply({ changes: { from: 10, insert: 'DELETE FROM orders' }, effects: addWritten.of([writtenAt(10, 'DELETE FROM orders', { prompt: 'empty orders', model: 'model-a' })]) });
    equal('Text to SQL marks what it wrote', spansNow(), [[10, 28]]);
    apply({ changes: { from: 10, to: 28, insert: 'SELECT 2' }, userEvent: 'input.type' });
    equal('typing over it takes it out', spansNow(), []);
    press(undo);
    check("undo gives the model's text back as the model's", state.doc.toString() === 'SELECT 1;\nDELETE FROM orders' && JSON.stringify(spansNow()) === '[[10,28]]');
    press(redo);
    equal('redo takes it out again', spansNow(), []);
    press(undo);
    press(undo);
    check('undoing the answer takes it out with its text', state.doc.toString() === 'SELECT 1;\n' && spansNow().length === 0);
    press(redo);
    equal('redoing it puts both back', spansNow(), [[10, 28]]);
    const end = state.doc.length;
    apply({ changes: { from: end, insert: ' WHERE id = 1' }, userEvent: 'input.complete' });
    apply({ effects: addWritten.of([writtenAt(end, ' WHERE id = 1', { prompt: null, model: 'inline-model' })]) });
    equal('an accepted suggestion is marked once it is in', spansNow(), [[10, 28], [28, 41]]);
    press(undo);
    equal('undo takes it out with its text', spansNow(), [[10, 28]]);
    press(redo);
    equal("...and redo puts it back as the model's", spansNow(), [[10, 28], [28, 41]]);

    process.stdout.write('\nWhen an error on screen goes stale\n');
    const failed = { from: 10, to: 20 };
    equal('an error stays with its statement while any of it is left', followRange(failed, [{ fromA: 12, toA: 15, fromB: 12, toB: 18 }]), { from: 10, to: 23 });
    equal('fixing its start keeps the rest', followRange(failed, [{ fromA: 10, toA: 15, fromB: 10, toB: 16 }]), { from: 16, to: 21 });
    equal('an edit before it moves it', followRange(failed, [insert(0, 5)]), { from: 15, to: 25 });
    check(
        'it goes once all of it is typed over or deleted',
        followRange(failed, [{ fromA: 0, toA: 30, fromB: 0, toB: 8 }]) === null && followRange(failed, [{ fromA: 10, toA: 20, fromB: 10, toB: 10 }]) === null,
    );
    // The same, with the edits as the editor reports them.
    const script = EditorState.create({ doc: 'SELEC * FROM orders;\nSELECT 2;' });
    const [failedAt] = statementRanges(script.doc.toString());
    const byHand = script.update({ changes: { from: 0, to: script.doc.length, insert: 'SELECT id FROM customers;' } });
    check('replacing the whole script by hand leaves the error nothing to be about', followRange(failedAt, changesOf(byHand.changes)) === null);
    const typo = script.update({ changes: { from: 0, to: 5, insert: 'SELECT' } });
    equal('fixing the typo keeps it beside the statement', followRange(failedAt, changesOf(typo.changes)), { from: 6, to: 20 });
}

process.stdout.write('\nInline suggestions: what is sent\n');
/** Prefix and suffix of the statement at the cursor, with the cursor where `|` is. */
function around(sqlWithCursor: string): [string, string] | null {
    const context = inlineContext(sqlWithCursor.replace('|', ''), sqlWithCursor.indexOf('|'));
    return context && [context.prefix, context.suffix];
}
equal('the statement the cursor is in, not the one above', around('SELECT 1;\nSELECT * FROM |'), ['SELECT * FROM ', '']);
equal('a ; in a string does not split, and the suffix keeps its ;', around("SELECT ';' AS x, | FROM t; SELECT 2"), ["SELECT ';' AS x, ", ' FROM t;']);
equal('a blank line ends a statement on both sides', around('SELECT 1\n\nSELECT * FROM t WHERE |\n\nSELECT 3'), ['SELECT * FROM t WHERE ', '']);
equal('a comment just above starts the statement', around('-- customers by revenue\n|'), ['-- customers by revenue\n', '']);
check('nothing in the middle of a word', around('SELECT na|me FROM t') === null);
check('nothing inside a comment', around('-- top customers|') === null && around('SELECT 1 /* note | */') === null);
check('nothing after a finished statement', around('SELECT 1;|') === null && around('SELECT 1\n\n|') === null);
equal(
    'a ; between dollar signs splits in SQLite, and not in Postgres, which quotes with them',
    (['postgres', 'sqlite'] as const).map((d) => inlineContext('SELECT $$a;b$$, ', 16, d)?.prefix),
    ['SELECT $$a;b$$, ', 'b$$, '],
);
equal(
    'columns for the tables the statement reads, names for the rest',
    schemaComment('sqlite', shop, 'SELECT * FROM orders o JOIN customers c ON '),
    '-- Dialect: SQLite\n-- Table orders (id INTEGER, customer_id INTEGER, status TEXT)\n-- Table customers (id INTEGER, name TEXT)\n-- Other tables: "Order Details"\n',
);
equal('with no table yet, names only', schemaComment('sqlite', shop, 'SELECT '), '-- Dialect: SQLite\n-- Tables: orders, customers, "Order Details"\n');
equal(
    'Postgres: quoted columns, and a schema on tables outside the default',
    schemaComment('postgres', pgCatalog, 'SELECT * FROM users'),
    '-- Dialect: PostgreSQL\n-- Table users ("createdAt" timestamp)\n-- Other tables: auth.sessions\n',
);
const wide: ColumnCatalog = {
    dialect: 'sqlite',
    defaultSchema: null,
    tables: Array.from({ length: 300 }, (_, t) => ({
        schema: null,
        table: `table_${String(t).padStart(3, '0')}`,
        columns: Array.from({ length: 60 }, (_, c) => ({ name: `column_${c}`, type: 'INTEGER' })),
    })),
};
const capped = schemaComment('sqlite', wide, 'SELECT * FROM table_000 JOIN table_001 ON ');
check('300 tables of 60 columns stay short', capped.length < 2000, `${capped.length} characters`);
check('...and say what was left out', /-- Table table_000 \(.*… \d+ more\)/.test(capped) && /… \d+ more\n$/.test(capped));
const long = buildInlinePrompt({ from: 0, pos: 6007, prefix: `SELECT\n${'a,\n'.repeat(2000)}`, suffix: '' }, 'sqlite', null);
check('a long statement is cut from the start, at a line', long.prefix.length <= 1200 && long.prefix.startsWith('a,') && long.prefix.endsWith('a,\n'));
check(
    'the cache tells statements apart by what follows the cursor',
    buildInlinePrompt({ from: 0, pos: 7, prefix: 'SELECT ', suffix: '' }, 'sqlite', shop).key !==
        buildInlinePrompt({ from: 0, pos: 7, prefix: 'SELECT ', suffix: ' FROM orders' }, 'sqlite', shop).key,
);

process.stdout.write('\nInline suggestions: what is kept\n');
const fim = { fim: true };
equal('code fences are stripped', cleanSuggestion('```sql\nid = 1\n```', 'SELECT * FROM t WHERE ', ''), 'id = 1');
equal('a restated statement keeps only what is new', cleanSuggestion('SELECT * FROM users WHERE id = 1', 'SELECT * FROM users WHERE ', ''), 'id = 1');
equal('a restated word keeps only its rest', cleanSuggestion('email FROM users', 'SELECT e', ''), 'mail FROM users');
equal('fill-in-the-middle keeps a doubled letter', cleanSuggestion('ardvarks', 'SELECT * FROM a', '', fim), 'ardvarks');
equal('a tail that repeats the suffix goes', cleanSuggestion('id, name FROM users', 'SELECT ', ' FROM users;', fim), 'id, name');
equal('...and so does one that runs on past it', cleanSuggestion('id FROM users WHERE id = 1', 'SELECT ', ' FROM users', fim), 'id');
equal('half a word is not a repeat', cleanSuggestion('a, id', 'SELECT ', ' identity_col FROM t', fim), 'a, id');
equal('a bracket the suffix already closes goes', cleanSuggestion('*) FROM users', 'SELECT COUNT(', ')', fim), '*');
equal('brackets it opens itself stay', cleanSuggestion('SUM(x)', 'SELECT COALESCE(', ', 0)', fim), 'SUM(x)');
equal('a quote the suffix already closes goes', cleanSuggestion("pending'", "SELECT * FROM t WHERE status = '", "'", fim), 'pending');
equal('it stops at a semicolon', cleanSuggestion('id = 1; DROP TABLE t', 'SELECT * FROM t WHERE ', ''), 'id = 1');
equal('...and at a blank line', cleanSuggestion('1\n\nSELECT 2', 'SELECT * FROM t LIMIT ', '', fim), '1');
equal('a ; inside a string is not the end', cleanSuggestion("'a;b'", 'SELECT ', '', fim), "'a;b'");
equal('one space after the prefix, not two', cleanSuggestion(' FROM users', 'SELECT * ', '', fim), 'FROM users');
equal('a line break to start with stays', cleanSuggestion('\nFROM users', 'SELECT *', '', fim), '\nFROM users');
check(
    'nothing left is null',
    cleanSuggestion('```\n```', 'SELECT ', '') === null && cleanSuggestion(' FROM users', 'SELECT *', ' FROM users', fim) === null,
);
equal('reasoning in <think> goes', cleanSuggestion('<think>they want a column; id fits</think>\n\nid FROM users', 'SELECT ', ''), 'id FROM users');
equal('...and so does the end of a block opened in the template', cleanSuggestion('a column; id fits</think>\nid', 'SELECT ', ''), 'id');
check('reasoning cut off by the token limit leaves nothing', cleanSuggestion('<think>they want a column', 'SELECT ', '') === null);

process.stdout.write('\nInline suggestions: reasoning models\n');
check('an empty reply cut off at the limit was spent thinking', spentOnThinking({ text: '', finishReason: 'length', reasoned: false }));
check('...as is one that stopped with reasoning beside it', spentOnThinking({ text: '', finishReason: 'stop', reasoned: true }));
check('...or that is all <think>', spentOnThinking({ text: '<think>the user typed SELECT', finishReason: 'length', reasoned: false }));
check('an answer is not', !spentOnThinking({ text: ' id', finishReason: 'length', reasoned: true }));
check('nor is an empty reply from a model that did not reason', !spentOnThinking({ text: '', finishReason: 'stop', reasoned: false }));
const shownGhost = { pos: 10, text: 'FROM users' };
equal('typing its next letters keeps the rest', typeThrough(shownGhost, 10, 10, 'FR'), { pos: 12, text: 'OM users' });
check('typing anything else clears it', typeThrough(shownGhost, 10, 10, 'x') === null);
check('so does deleting, or typing all of it', typeThrough(shownGhost, 9, 10, '') === null && typeThrough(shownGhost, 10, 10, 'FROM users') === null);
const asked = { from: 0, pos: 11, prefix: 'SELECT * FR', suffix: '' };
equal('a late answer drops what was typed meanwhile', reconcile(asked, { from: 0, pos: 12, prefix: 'SELECT * FRO', suffix: '' }, 'OM users'), 'M users');
check('...unless what was typed differs from it', reconcile(asked, { from: 0, pos: 12, prefix: 'SELECT * FRX', suffix: '' }, 'OM users') === null);
check('...or the text after the cursor changed', reconcile(asked, { from: 0, pos: 11, prefix: 'SELECT * FR', suffix: ' x' }, 'OM users') === null);

/** When to ask: one request at a time, a cache, and a pause after a failure. Async, so it runs last. */
async function suggesterChecks(): Promise<void> {
    process.stdout.write('\nInline suggestions: when to ask\n');
    const prompt = (key: string): InlinePrompt => ({ context: '', prefix: key, suffix: '', key });
    let clock = 0;
    let calls = 0;
    let answer: (p: InlinePrompt) => Promise<string | null> = async (p) => `${p.prefix}!`;
    const suggester = new InlineSuggester(
        (p) => {
            calls++;
            return answer(p);
        },
        { now: () => clock, backoffMs: 30_000 },
    );
    equal('a pause asks', await suggester.suggest(prompt('a')), { kind: 'ok', text: 'a!', cached: false });
    equal('the same statement again comes from the cache', await suggester.suggest(prompt('a')), { kind: 'ok', text: 'a!', cached: true });
    check('...without asking again', calls === 1, `${calls} calls`);

    let release: (text: string) => void = () => undefined;
    answer = () =>
        new Promise<string>((resolve) => {
            release = resolve;
        });
    const slow = suggester.suggest(prompt('b'));
    equal('one request at a time', await suggester.suggest(prompt('c')), { kind: 'busy' });
    release('b!');
    equal('...and its answer still arrives', await slow, { kind: 'ok', text: 'b!', cached: false });

    answer = async () => {
        throw new Error('down');
    };
    check('a failure is reported', (await suggester.suggest(prompt('d'))).kind === 'failed');
    equal('then it waits before asking again', await suggester.suggest(prompt('e')), { kind: 'cooling' });
    equal('cached answers still show meanwhile', await suggester.suggest(prompt('a')), { kind: 'ok', text: 'a!', cached: true });
    clock += 30_001;
    answer = async (p) => `${p.prefix}!`;
    equal('30 seconds later it asks again', await suggester.suggest(prompt('e')), { kind: 'ok', text: 'e!', cached: false });

    suggester.reset();
    const before = calls;
    await suggester.suggest(prompt('a'));
    check('another model forgets the cached answers', calls === before + 1, `${calls - before} calls`);

    const hung = new InlineSuggester(() => new Promise<string | null>(() => undefined), { timeoutMs: 20 });
    check('a request that never answers frees the slot', (await hung.suggest(prompt('f'))).kind === 'failed');
}

process.stdout.write('\nWhether Text to SQL can work, before a question is typed\n');
{
    const fresh: ProviderSetup = { provider: 'ollama', apiKey: '', endpoint: 'http://localhost:11434/v1', model: 'llama3' };
    equal('a fresh install asks Ollama first', textToSqlReadiness(fresh), { status: 'ask', endpoint: 'http://localhost:11434/v1' });
    equal(
        'Ollama not running: it says so, and what else works',
        textToSqlReadiness(fresh, { reached: false }),
        {
            status: 'missing',
            title: 'Text to SQL needs a model',
            detail: 'Ollama did not answer at http://localhost:11434/v1. Start Ollama, or add an OpenAI, Claude or Gemini key.',
        },
    );
    equal('Ollama with the model: ready, llama3 being llama3:latest', textToSqlReadiness(fresh, { reached: true, models: ['qwen2.5-coder:7b', 'llama3:latest'] }), { status: 'ready' });
    const pull = textToSqlReadiness(fresh, { reached: true, models: ['qwen2.5-coder:7b'] });
    equal('Ollama without it: the command that downloads it', pull, {
        status: 'missing',
        title: 'Ollama does not have llama3',
        detail: 'Download it with ollama pull llama3, or choose a model it has in Settings.',
        command: 'ollama pull llama3',
    });
    check('...which the detail spells out word for word', pull.status === 'missing' && !!pull.command && pull.detail.includes(pull.command));
    equal('...and with none pulled at all, the same', textToSqlReadiness(fresh, { reached: true, models: [] }).status, 'missing');
    equal(
        'a model named with its tag is matched by the whole name',
        [
            textToSqlReadiness({ ...fresh, model: 'qwen2.5-coder:7b' }, { reached: true, models: ['qwen2.5-coder:7b'] }).status,
            textToSqlReadiness({ ...fresh, model: 'qwen2.5-coder:7b' }, { reached: true, models: ['qwen2.5-coder:latest'] }).status,
        ],
        ['ready', 'missing'],
    );
    equal('...whatever its case: only a model surely not there counts as missing', textToSqlReadiness({ ...fresh, model: 'Llama3' }, { reached: true, models: ['llama3:latest'] }).status, 'ready');
    equal('Ollama answering without a list (an older one): ready, it cannot tell', textToSqlReadiness(fresh, { reached: true, models: null }), { status: 'ready' });
    equal(
        'a blank model name names no download: the request says what is wrong',
        textToSqlReadiness({ ...fresh, model: '  ' }, { reached: true, models: ['qwen2.5-coder:7b'] }),
        { status: 'ready' },
    );
    equal('Ollama with no endpoint: set one, by the name the field has', textToSqlReadiness({ ...fresh, endpoint: '  ' }), {
        status: 'missing',
        title: 'Text to SQL needs an endpoint',
        detail: 'Set the endpoint of your Ollama server in Settings, or add an OpenAI, Claude or Gemini key.',
    });

    const claude: ProviderSetup = { provider: 'anthropic', apiKey: 'sk-ant-1', model: 'claude-sonnet-5-5' };
    equal('a hosted provider with a key is ready, and nothing is asked', textToSqlReadiness(claude), { status: 'ready' });
    equal('...without one, it names the key to paste', textToSqlReadiness({ ...claude, apiKey: ' ' }), {
        status: 'missing',
        title: 'Claude needs an API key',
        detail: 'Paste an Anthropic API key in Settings, or choose another provider.',
    });
    equal(
        'OpenAI and Gemini name theirs',
        [
            textToSqlReadiness({ provider: 'openai', apiKey: '', model: 'gpt-4o-mini' }),
            textToSqlReadiness({ provider: 'gemini', apiKey: '', model: 'gemini-2.5-flash' }),
        ].map((r) => (r.status === 'missing' ? r.detail : r.status)),
        ['Paste an OpenAI API key in Settings, or choose another provider.', 'Paste a Google AI Studio key in Settings, or choose another provider.'],
    );

    const lmStudio: ProviderSetup = { provider: 'openai-compatible', apiKey: '', endpoint: 'http://localhost:1234/v1', model: 'qwen2.5-7b-instruct' };
    equal('a compatible server over http (LM Studio, one on the network) is asked', [textToSqlReadiness(lmStudio).status, textToSqlReadiness({ ...lmStudio, endpoint: 'http://192.168.1.20:8000/v1' }).status], ['ask', 'ask']);
    equal(
        '...and not running, it says where it looked',
        textToSqlReadiness(lmStudio, { reached: false }),
        { status: 'missing', title: 'Text to SQL needs a model', detail: 'Nothing answered at http://localhost:1234/v1. Start the server, or choose another provider.' },
    );
    equal('...answering at all, it is ready: only Ollama names its models reliably', textToSqlReadiness(lmStudio, { reached: true, models: ['other-model'] }), { status: 'ready' });
    equal(
        'a compatible endpoint over https is a hosted service: never asked, ready with or without a key',
        textToSqlReadiness({ ...lmStudio, endpoint: 'https://openrouter.ai/api/v1' }),
        { status: 'ready' },
    );
    equal('a compatible provider with no endpoint: set one', textToSqlReadiness({ ...lmStudio, endpoint: undefined }).status, 'missing');
}

process.stdout.write('\nCSV, Excel and JSON files opened read-only\n');
check('a .csv is a data file', isDataFile('C:\\data\\sales 2024.csv'));
check('extensions are read without regard to case', isDataFile('/home/me/Report.XLSX') && dataFileKind('/home/me/Report.XLSX') === 'Excel');
check('JSON Lines is named as such', dataFileKind('events.ndjson') === 'JSON Lines' && dataFileKind('events.jsonl') === 'JSON Lines');
check('TSV under either extension', dataFileKind('a.tsv') === 'TSV' && dataFileKind('a.tab') === 'TSV');
check('SQLite files are not data files', !isDataFile('app.db') && !isDataFile('app.sqlite3') && dataFileKind('app.db') === null);
check('a folder named like a file does not count', !isDataFile('/tmp/x.csv/app.db'));
check('a hidden file with no extension does not count', !isDataFile('/tmp/.csv'));
check('no extension at all', !isDataFile('/tmp/README'));
check('every extension has a name', DATA_FILE_EXTENSIONS.every((ext) => dataFileKind(`f.${ext}`) !== null));

process.stdout.write('\nSave as SQLite database, the name and the statements\n');
equal('the dialog starts beside the file, under its name', savedCopyPath('C:\\data\\sales 2024.csv'), 'C:\\data\\sales 2024.sqlite');
equal('only the last extension is replaced', savedCopyPath('/home/me/q1.report.XLSX'), '/home/me/q1.report.sqlite');
check(
    'a CSV, Excel or JSON name is refused, the file the copy came from included',
    saveCopyRefusal('C:\\data\\sales 2024.csv') !== null && saveCopyRefusal('/home/me/Book.XLSX') !== null,
);
check('a SQLite name is not', saveCopyRefusal('C:\\data\\sales 2024.sqlite') === null && saveCopyRefusal('/home/me/app.db') === null);
{
    const statements = saveCopyStatements("C:\\Users\\O'Brien\\sales.sqlite");
    equal('the lock comes off first and goes back on last', [statements[0], statements[statements.length - 1]], ['PRAGMA query_only = OFF', 'PRAGMA query_only = ON']);
    equal('the path is a string literal, its quote doubled', statements[SAVE_COPY_STATEMENT], "VACUUM INTO 'C:\\Users\\O''Brien\\sales.sqlite'");
    check('a path holding a NUL is refused', threw(() => saveCopyStatements('a\0b.sqlite')));
    // The app runs these itself. Sent as SQL by a person or a model, the gate
    // refuses every one on a copy, whatever the mode and whoever wrote them.
    const through: string[] = [];
    for (const policy of ['read-only', 'guarded', 'unrestricted', 'yolo'] as const) {
        for (const provenance of ['user', 'ai'] as const) {
            for (const sql of [...statements, statements.join(';\n')]) {
                if (evaluateScript(sql, policy, provenance, true, 'sqlite').action !== 'block') through.push(`${policy} ${provenance}: ${sql}`);
            }
        }
    }
    check('the gate refuses each of them, and all of them at once, on a copy', through.length === 0, through.join('; '));
}

/**
 * Save as SQLite database against SQLite itself (node:sqlite): a copy made as
 * datafile.rs makes one, saved by saveCopyAs and SqliteClient.saveCopy as the
 * app calls them, with the client's statements answered as sqlite.rs answers.
 */
async function saveCopyChecks(): Promise<void> {
    process.stdout.write('\nSave as SQLite database, against SQLite\n');
    const { DatabaseSync } = await import('node:sqlite');
    const { SqliteClient } = await import('./sqliteClient');
    type Db = InstanceType<typeof DatabaseSync>;

    const dir = mkdtempSync(join(tmpdir(), 'litedb-save-copy-'));
    const handles: Db[] = [];
    const db = (path: string): Db => {
        const handle = new DatabaseSync(path);
        handles.push(handle);
        return handle;
    };
    const rows = (handle: Db, sql: string) => handle.prepare(sql).all().map((row) => Object.values(row as Record<string, unknown>));
    const setting = (handle: Db, pragma: string) => Number(rows(handle, `PRAGMA ${pragma}`)[0]?.[0]);
    const failure = (work: Promise<unknown>) => work.then(() => 'no error', (error: unknown) => (error instanceof Error ? error.message : String(error)));

    // As datafile.rs leaves a workbook: a table per sheet, then query_only.
    const copy = db(':memory:');
    copy.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;');
    copy.exec('BEGIN');
    copy.exec('CREATE TABLE "Orders" ("id" INTEGER, "customer" TEXT, "total" REAL, "paid" BOOLEAN, "zip" TEXT)');
    copy.exec(`INSERT INTO "Orders" VALUES (1, 'Ann', 9.5, 1, '02134'), (2, 'Bob, Jr.', 12.0, 0, NULL), (3, NULL, 7.25, 1, '10001')`);
    copy.exec('CREATE TABLE "People" ("name" TEXT, "age" INTEGER)');
    copy.exec(`INSERT INTO "People" VALUES ('Cleo', 41), ('Zoë', NULL)`);
    copy.exec('COMMIT');
    copy.exec('PRAGMA query_only = ON');

    // A statement that fails once, as when a cancel meant for a query queued
    // behind the save interrupts whatever the connection is running.
    let interrupted: string | null = null;
    class Live extends SqliteClient {
        constructor(
            id: string,
            private readonly handle: Db,
        ) {
            super(id, id, id);
        }

        /** String by string, and on past an error with continueOnError, as sqlite.rs runs them. */
        async run(statements: string[], options: RunOptions = {}): Promise<RunResponse> {
            const results: StatementResult[] = [];
            const errors: RunError[] = [];
            for (const [statement, sql] of statements.entries()) {
                try {
                    if (sql === interrupted) {
                        interrupted = null;
                        throw new Error('interrupted');
                    }
                    const prepared = this.handle.prepare(sql);
                    const columns = prepared.columns().map((c) => c.name);
                    const found = columns.length > 0 ? prepared.all().map((row) => Object.values(row as Record<string, unknown>)) : [];
                    if (columns.length === 0) prepared.run();
                    results.push({ statement, columns, columnTypes: [], rows: found, returnsRows: columns.length > 0, rowsAffected: 0, truncated: false, elapsedMs: 0 });
                } catch (error) {
                    errors.push({ statement, message: error instanceof Error ? error.message : String(error), code: null, cancelled: false, position: null });
                    if (!options.continueOnError) break;
                }
            }
            return { results, errors, rolledBack: false, inTransaction: false, elapsedMs: 0 };
        }
    }
    const files: NewFileSystem = {
        async claim(path) {
            try {
                closeSync(openSync(path, 'wx'));
                return true;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
                throw error;
            }
        },
        async remove(path) {
            rmSync(path, { force: true });
        },
    };

    const id = 'file:orders.xlsx';
    setReadOnlyLock(id, true);
    try {
        const client = new Live(id, copy);
        const target = join(dir, 'orders.sqlite');
        check(
            'SQLite refuses VACUUM INTO while the copy is query_only, which is why the save lifts it',
            threw(() => copy.exec(saveCopyStatements(join(dir, 'premise.sqlite'))[SAVE_COPY_STATEMENT])),
        );

        await saveCopyAs(client, target, files);
        equal('afterwards the copy is as datafile.rs left it: query_only, synchronous off', [setting(copy, 'query_only'), setting(copy, 'synchronous')], [1, 0]);
        check('and SQLite refuses a write to it', threw(() => copy.exec(`INSERT INTO "People" VALUES ('Dan', 30)`)));

        const saved = db(target);
        equal(
            'every sheet is a table of the new file, with the same columns and declared types',
            rows(saved, "SELECT m.name AS tbl, p.name AS col, p.type FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table' ORDER BY m.rowid, p.cid"),
            [
                ['Orders', 'id', 'INTEGER'],
                ['Orders', 'customer', 'TEXT'],
                ['Orders', 'total', 'REAL'],
                ['Orders', 'paid', 'BOOLEAN'],
                ['Orders', 'zip', 'TEXT'],
                ['People', 'name', 'TEXT'],
                ['People', 'age', 'INTEGER'],
            ],
        );
        equal(
            'and the same rows, leading zeros and NULLs included',
            ['Orders', 'People'].map((table) => rows(saved, `SELECT * FROM "${table}" ORDER BY rowid`)),
            [
                [
                    [1, 'Ann', 9.5, 1, '02134'],
                    [2, 'Bob, Jr.', 12, 0, null],
                    [3, null, 7.25, 1, '10001'],
                ],
                [
                    ['Cleo', 41],
                    ['Zoë', null],
                ],
            ],
        );
        equal('the new file is an ordinary database, not query_only, with a rollback journal', [setting(saved, 'query_only'), rows(saved, 'PRAGMA journal_mode')[0]?.[0]], [0, 'delete']);
        saved.exec(`INSERT INTO "People" VALUES ('Dan', 30)`);
        equal('and it can be edited', rows(saved, 'SELECT count(*) FROM "People"'), [[3]]);

        const before = readFileSync(target);
        const again = await failure(saveCopyAs(client, target, files));
        check(
            'an existing file is refused, as after the dialog asked to replace it, and left as it was',
            /already exists/.test(again) && /left as it is/.test(again) && readFileSync(target).equals(before),
            again,
        );

        const source = join(dir, 'orders.xlsx');
        writeFileSync(source, 'PK the workbook');
        const onSource = await failure(saveCopyAs(client, source, files));
        check(
            'the file the copy was read from is refused by its name, and not touched',
            /name of a CSV, Excel or JSON file/.test(onSource) && readFileSync(source, 'utf8') === 'PK the workbook',
            onSource,
        );
        const asCsv = await failure(saveCopyAs(client, join(dir, 'orders.csv'), files));
        check('so is any new CSV, Excel or JSON name, which would open as a copy again', /name of a CSV/.test(asCsv) && !existsSync(join(dir, 'orders.csv')), asCsv);

        const cancelled = join(dir, 'cancelled.sqlite');
        interrupted = saveCopyStatements(cancelled)[SAVE_COPY_STATEMENT];
        const failed = await failure(saveCopyAs(client, cancelled, files));
        check('a VACUUM that fails is reported, and the file claimed for it removed', /could not write the new database: interrupted/.test(failed) && !existsSync(cancelled), failed);
        equal('the copy is locked again after a failed save too', setting(copy, 'query_only'), 1);

        const relocked = join(dir, 'relocked.sqlite');
        interrupted = 'PRAGMA query_only = ON';
        const relock = await failure(saveCopyAs(client, relocked, files));
        check('when the statement that locks the copy again fails, the save locks it itself', relock === 'no error' && setting(copy, 'query_only') === 1 && existsSync(relocked), relock);

        const plain = db(join(dir, 'plain.db'));
        plain.exec('CREATE TABLE t (a)');
        const notCopy = await failure(new Live('sqlite:plain.db', plain).saveCopy(join(dir, 'plain copy.sqlite')));
        check('a database that is not a file copy is not saved this way, and stays writable', /Only a CSV, Excel or JSON file/.test(notCopy) && setting(plain, 'query_only') === 0, notCopy);

        // The SQL editor's way in: execute() runs what a person or a model
        // wrote, and on a copy it refuses the save's own statements before
        // any of them reaches SQLite, one at a time or all together.
        const viaEditor = join(dir, 'via the editor.sqlite');
        const refusals: string[] = [];
        // execute() refuses before it returns a promise, so each call is wrapped.
        for (const sql of saveCopyStatements(viaEditor)) refusals.push(await failure((async () => client.execute([sql]))()));
        refusals.push(await failure((async () => client.execute(saveCopyStatements(viaEditor)))()));
        check(
            'the editor runs none of the save statements on a copy, and the copy stays locked',
            refusals.every((message) => /read-only copy of a file/.test(message)) && setting(copy, 'query_only') === 1 && !existsSync(viaEditor),
            refusals.join('; '),
        );
        const gridInsert = await failure(client.insertRow('People', { name: 'Dan' }));
        check(
            'a refused write on a copy points at Save as SQLite database',
            /read-only copy of a file/.test(gridInsert) && /Save as SQLite database/.test(gridInsert) && rows(copy, 'SELECT count(*) FROM "People"')[0]?.[0] === 2,
            gridInsert,
        );
        setDefaultPolicy('sqlite:plain.db', 'read-only');
        const modeRefusal = await failure((async () => new Live('sqlite:plain.db', plain).execute(['INSERT INTO t VALUES (1)']))());
        setDefaultPolicy('sqlite:plain.db', null);
        check(
            'a database in read-only mode is not sent to Save as SQLite database',
            /read-only mode/.test(modeRefusal) && !/Save as SQLite database/.test(modeRefusal),
            modeRefusal,
        );

        // Every way SQLite lets the copy's lock off, compiling alone being
        // enough. saveCopy is the only one the app runs: the gate refuses each
        // on a copy, and none is ever compiled to check or explain it.
        const lifts = ['PRAGMA query_only = OFF', 'PRAGMA query_only(0)', 'PRAGMA main."query_only" (false)', 'EXPLAIN PRAGMA query_only = 0', 'EXPLAIN QUERY PLAN PRAGMA query_only(0)'];
        const lifted = lifts.filter((sql) => {
            const probe = db(':memory:');
            probe.exec('PRAGMA query_only = ON');
            probe.prepare(sql);
            return setting(probe, 'query_only') === 0;
        });
        equal('in SQLite each of these lifts query_only once compiled', lifted, lifts);
        const through: string[] = [];
        for (const sql of lifts) {
            if (canValidate(classifyStatement(sql, 'sqlite'), 'sqlite')) through.push(`compiled to check: ${sql}`);
            for (const policy of ['read-only', 'guarded', 'unrestricted', 'yolo'] as const) {
                for (const provenance of ['user', 'ai'] as const) {
                    if (evaluateScript(sql, policy, provenance, true, 'sqlite').action !== 'block') through.push(`${policy} ${provenance}: ${sql}`);
                }
            }
        }
        check('the gate refuses every one of them on a copy, and none is compiled to check it', through.length === 0, through.join('; '));

        // A pragma with no value can still write: optimize can make
        // sqlite_stat1, incremental_vacuum frees pages, wal_checkpoint moves
        // the log into the file. None is a read, so a copy refuses each.
        const optimized = db(':memory:');
        optimized.exec('CREATE TABLE t (a INTEGER, b INTEGER); CREATE INDEX t_a ON t (a)');
        const insert = optimized.prepare('INSERT INTO t VALUES (?, ?)');
        for (let i = 0; i < 500; i++) insert.run(i % 7, i);
        rows(optimized, 'SELECT * FROM t WHERE a = 3');
        rows(optimized, 'PRAGMA optimize');
        equal('in SQLite a bare PRAGMA optimize writes sqlite_stat1', rows(optimized, "SELECT name FROM sqlite_master WHERE name = 'sqlite_stat1'"), [['sqlite_stat1']]);
        const bare = ['PRAGMA optimize', 'PRAGMA main.optimize', 'PRAGMA "optimize"', 'PRAGMA incremental_vacuum', 'PRAGMA wal_checkpoint', 'EXPLAIN PRAGMA optimize', 'PRAGMA not_a_pragma'];
        const read: string[] = [];
        for (const sql of bare) {
            if (classifyStatement(sql, 'sqlite').kind === 'read') read.push(`a read: ${sql}`);
            for (const policy of ['read-only', 'guarded', 'unrestricted', 'yolo'] as const) {
                for (const provenance of ['user', 'ai'] as const) {
                    if (evaluateScript(sql, policy, provenance, true, 'sqlite').action !== 'block') read.push(`${policy} ${provenance}: ${sql}`);
                }
            }
        }
        check('a bare PRAGMA that may write is not a read, and a copy refuses it', read.length === 0, read.join('; '));
        // lockCopy reads query_only, Undo reads foreign_keys: reads, copy or not.
        const own = ['PRAGMA query_only', 'PRAGMA foreign_keys', 'PRAGMA journal_mode', 'PRAGMA main.user_version', 'PRAGMA table_info(t)'];
        const refusedOwn = own.filter((sql) => classifyStatement(sql, 'sqlite').kind !== 'read' || evaluateScript(sql, 'read-only', 'ai', true, 'sqlite').action !== 'allow');
        check('the pragmas the app reads still read, on a copy too', refusedOwn.length === 0, refusedOwn.join('; '));
    } finally {
        setReadOnlyLock(id, false);
        for (const handle of handles) {
            try {
                handle.close();
            } catch {
                // Closed already.
            }
        }
        rmSync(dir, { recursive: true, force: true });
    }
}

process.stdout.write('\nSSL handed to the MCP server\n');
const base = { host: 'h', port: 5432, database: 'd', username: 'u', password: 'p', ssl: false };
check('off sends no sslmode', !postgresTarget({ ...base, sslMode: 'disable' }).includes('sslmode'));
check('require encrypts without verifying in node-pg', postgresTarget({ ...base, ssl: true, sslMode: 'require' }).endsWith('?sslmode=no-verify'));
check(
    'verify-full keeps verifying, with the CA file',
    postgresTarget({ ...base, ssl: true, sslMode: 'verify-full', sslRootCert: '/ca.pem' }).endsWith('?sslmode=verify-full&sslrootcert=%2Fca.pem'),
);
check('the old checkbox still means require', postgresTarget({ ...base, ssl: true }).endsWith('?sslmode=no-verify'));
const mysqlBase = { ...base, port: 3306, ssl: true };
check('MySQL names the mode as its own clients do', mysqlTarget({ ...mysqlBase, sslMode: 'require' }).endsWith('/d?ssl-mode=REQUIRED'));
check('MySQL off is said, not left out', mysqlTarget({ ...mysqlBase, sslMode: 'disable' }).endsWith('?ssl-mode=DISABLED'));
check('MySQL with no mode is PREFERRED, as in the app', mysqlTarget(mysqlBase).endsWith('?ssl-mode=PREFERRED'));
check(
    'MySQL verify-full keeps verifying, with the CA file',
    mysqlTarget({ ...mysqlBase, sslMode: 'verify-full', sslRootCert: '/ca.pem' }).endsWith('?ssl-mode=VERIFY_IDENTITY&ssl-ca=%2Fca.pem'),
);
check('a CA file is only passed on for the verify modes', !mysqlTarget({ ...mysqlBase, sslMode: 'require', sslRootCert: '/ca.pem' }).includes('ssl-ca'));
const form = { host: 'db.internal', port: 3306, database: 'shop', username: 'u', password: 'p' };
const direct = { agentHost: 'db.internal', agentPort: 3306 };
check(
    'a MySQL connection made with no mode is handed off as prefer, a Postgres one as off',
    serverHandoff(form, direct, 'prefer').sslMode === 'prefer' && serverHandoff(form, direct, 'disable').sslMode === 'disable',
);
const tunneled = serverHandoff({ ...form, sslMode: 'verify-full', ssh: { host: 'bastion' } }, { agentHost: '127.0.0.1', agentPort: 40000 }, 'prefer');
check(
    "through an SSH tunnel the agent uses the tunnel's local end, and checks the CA alone as the app does",
    tunneled.host === '127.0.0.1' && tunneled.port === 40000 && tunneled.sslMode === 'verify-ca' && tunneled.ssl,
);

process.stdout.write('\nWhat Star says when an agent is stopped\n');
/** An agent's statement as the log records it: a DELETE that Read-only refused. */
const agentEntry = (patch: Partial<AuditEntry>): AuditEntry => ({
    id: 'e1', at: '2026-12-09T10:00:00Z', provenance: 'ai', connection: 'sqlite:/shop.db', dialect: 'sqlite',
    sql: 'DELETE FROM orders WHERE id = 1', kind: 'write', verb: 'DELETE', table: 'orders', policy: 'read-only',
    decision: 'blocked', outcome: 'not-run', error: null, estimatedRows: null, actualRows: null, durationMs: null,
    model: null, prompt: null, client: 'claude-ai', ...patch,
});
const said = (...entries: AuditEntry[]) => narrate(entries)?.text;
equal(
    'refused in Read-only: what did not run, and why, with a shake of the head',
    narrate([agentEntry({})]),
    { text: "Claude's DELETE on orders didn't run. The connection is read-only", react: 'shake' },
);
equal('declined: you said no', said(agentEntry({ decision: 'declined', policy: 'guarded' })), "Claude's DELETE on orders didn't run. You declined it");
equal(
    'a script is stopped whole: the write is named, not the read logged before it',
    said(agentEntry({ sql: 'SELECT * FROM orders', kind: 'read', verb: 'SELECT', table: null }), agentEntry({})),
    "Claude's DELETE on orders didn't run. The connection is read-only",
);
equal(
    'refused in any other mode, the safety mode did it',
    said(agentEntry({ policy: 'guarded' })),
    "Claude's DELETE on orders didn't run. The safety mode blocked it",
);
equal(
    'a statement that does not start with a keyword is called a statement',
    said(agentEntry({ sql: '(SELECT 1)', kind: 'unknown', verb: '', table: null, client: null })),
    "An agent's statement didn't run. The connection is read-only",
);
equal(
    'at its shortest: the shortest agent name, no table, and you declined it',
    said(agentEntry({ client: 'zed', sql: 'SET x = 1', kind: 'session', verb: 'SET', table: null, decision: 'declined' })),
    "Zed's SET didn't run. You declined it",
);
const longest = agentEntry({ client: 'claude-code', sql: 'TRUNCATE order_items', kind: 'destructive', verb: 'TRUNCATE', table: 'order_items' });
equal(
    'at its longest: the longest agent name, a table, and the longest reason',
    said(longest),
    "Claude Code's TRUNCATE on order_items didn't run. The connection is read-only",
);
// Its bubble is 280 px wide. Asking for approval is the longest thing it says
// about a statement; saying why that statement didn't run is never longer.
const asking = said({ ...longest, decision: 'pending' }) ?? '';
check(
    'never longer than asking for approval of the same statement',
    [said(longest), said({ ...longest, policy: 'guarded' }), said({ ...longest, decision: 'declined' })].every((line) => (line?.length ?? Infinity) <= asking.length),
    `asking is ${asking.length} characters`,
);

process.stdout.write('\nWhere Star perches\n');
equal('in the middle of the status bar, PEEK above its top', perchAt('home', { left: 0, right: 1200, top: 776 }, 1200), { x: 568, y: 732, edge: 776 });
equal('near the right end of a dialog, clear of its close button', perchAt('dialog', { left: 360, right: 840, top: 200 }, 1200), { x: 704, y: 156, edge: 200 });
equal('on whole pixels', perchAt('approval', { left: 280.4, right: 919.6, top: 99.6 }, 1200), { x: 784, y: 56, edge: 100 });
equal(
    'a dialog near the top of a small window: it sinks behind the edge rather than rise out of the window',
    perchAt('approval', { left: 0, right: 640, top: 20 }, 640),
    { x: 504, y: 0, edge: 20 },
);
// 64 px is as high as a centred dialog's top edge goes, its height being
// capped at the window's less 8rem in ui/dialog.tsx. That cap is CSS, which
// this check cannot see: it checks only that Star fits above such an edge.
equal(
    'a dialog edge 64 px down: Star peeks out in full at y 20',
    perchAt('approval', { left: 280, right: 920, top: 64 }, 1200),
    { x: 784, y: 20, edge: 64 },
);
equal('a dialog taller than the window hides it, still inside the window', perchAt('dialog', { left: 0, right: 480, top: -30 }, 480), { x: 344, y: 0, edge: -30 });
equal(
    'measured again in a window made taller, it peeks out in full',
    [perchAt('dialog', { left: 80, right: 560, top: 30 }, 640).y, perchAt('dialog', { left: 80, right: 560, top: 130 }, 640).y],
    [0, 86],
);
equal('it never hangs off the left of the window', perchAt('dialog', { left: 0, right: 100, top: 200 }, 100), { x: 0, y: 156, edge: 200 });
equal('...or the right', perchAt('home', { left: 1000, right: 1400, top: 500 }, 1200), { x: 1136, y: 456, edge: 500 });

process.stdout.write('\nThe Settings shortcut\n');
type Modifier = 'ctrlKey' | 'metaKey' | 'altKey';
const press = (key: string, modifiers: Modifier[], code = 'Comma') => ({
    key,
    code,
    ctrlKey: modifiers.includes('ctrlKey'),
    metaKey: modifiers.includes('metaKey'),
    altKey: modifiers.includes('altKey'),
});
check('Ctrl+, opens Settings', isSettingsShortcut(press(',', ['ctrlKey'])));
check('so does ⌘,', isSettingsShortcut(press(',', ['metaKey'])));
check('a comma on its own is typed', !isSettingsShortcut(press(',', [])));
check('Ctrl+Alt+, is AltGr on Windows, and is left to type', !isSettingsShortcut(press(',', ['ctrlKey', 'altKey'])));
check('Ctrl+. and Ctrl+< are other keys', !isSettingsShortcut(press('.', ['ctrlKey'], 'Period')) && !isSettingsShortcut(press('<', ['ctrlKey'])));
check('on AZERTY the comma is where M is on QWERTY, and counts there', isSettingsShortcut(press(',', ['ctrlKey'], 'KeyM')));
check("...and QWERTY's comma key types ; there, which is not Settings", !isSettingsShortcut(press(';', ['ctrlKey'])));
check('on a Russian layout the comma key types б, and still counts', isSettingsShortcut(press('б', ['ctrlKey'])));
check('...and another of its letters on another key does not', !isSettingsShortcut(press('а', ['ctrlKey'], 'KeyF')));

// Which keys Star's eyes follow.
check('a letter is typed, and so are Enter, Tab and Backspace', ['a', 'é', ' ', 'Enter', 'Tab', 'Backspace'].every((key) => typesText(press(key, []))));
check('Ctrl+C and ⌘S type nothing', !typesText(press('c', ['ctrlKey'])) && !typesText(press('s', ['metaKey'])));
check('Ctrl+Enter runs a query, and Ctrl+Backspace deletes a word', !typesText(press('Enter', ['ctrlKey'])) && typesText(press('Backspace', ['ctrlKey'])));
check('AltGr types @ on a German keyboard', typesText(press('@', ['ctrlKey', 'altKey'])));
check('arrows, Shift and an input method at work type nothing', ['ArrowLeft', 'Shift', 'Process', 'F5'].every((key) => !typesText(press(key, []))));
check('a dead key on the comma key does not count', !isSettingsShortcut(press('Dead', ['ctrlKey'])));

function definitionChecks(): void {
    process.stdout.write('\nstructure editor, column definitions\n');
    const tick = (n: string) => `\`${n}\``;
    const auto = "`id` int unsigned NOT NULL AUTO_INCREMENT COMMENT 'key'";
    equal('a MySQL type change keeps AUTO_INCREMENT and the comment', editDefinition(auto, 'mysql', { type: 'bigint unsigned' }, tick), "`id` bigint unsigned NOT NULL AUTO_INCREMENT COMMENT 'key'");
    const text = "`n` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL";
    equal('a text type keeps its character set', editDefinition(text, 'mysql', { type: 'varchar(40)', nullable: false }, tick), '`n` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL DEFAULT NULL');
    equal('a number type drops it', editDefinition(text, 'mysql', { type: 'int' }, tick), '`n` int DEFAULT NULL');
    equal('a default is replaced where it is', editDefinition("status TEXT DEFAULT 'a' NOT NULL", 'sqlite', { defaultValue: "'b'" }, (n) => `"${n}"`), "status TEXT DEFAULT 'b' NOT NULL");
    equal('and removed with its value', editDefinition("at TEXT DEFAULT (datetime('now')) CHECK (at <> '')", 'sqlite', { defaultValue: '' }, (n) => `"${n}"`), "at TEXT CHECK (at <> '')");
    equal('NOT NULL comes off', editDefinition('a INT NOT NULL DEFAULT -1', 'sqlite', { nullable: true }, (n) => `"${n}"`), 'a INT DEFAULT -1');
    equal('a foreign key action is not taken for NULL', editDefinition('a INT REFERENCES b (id) ON DELETE SET NULL', 'sqlite', { nullable: false }, (n) => `"${n}"`), 'a INT NOT NULL REFERENCES b (id) ON DELETE SET NULL');
    equal('a literal default stays as typed', [defaultExpression("'x'", 'sqlite'), defaultExpression('-1', 'mysql'), defaultExpression('CURRENT_TIMESTAMP', 'sqlite'), defaultExpression('CURRENT_TIMESTAMP(3)', 'mysql')], ["'x'", '-1', 'CURRENT_TIMESTAMP', 'CURRENT_TIMESTAMP(3)']);
    equal('an expression goes in parentheses', [defaultExpression("datetime('now')", 'sqlite'), defaultExpression('uuid()', 'mysql'), defaultExpression('now()', 'postgres')], ["(datetime('now'))", '(uuid())', 'now()']);
    const read = readDefinition('CREATE TABLE "t" (id INTEGER PRIMARY KEY, "a b" TEXT, CONSTRAINT k FOREIGN KEY (id) REFERENCES p (id)) WITHOUT ROWID', 'sqlite');
    equal('a CREATE TABLE reads as columns, constraints and what follows', [read?.items.map((i) => i.column), read?.tail], [['id', 'a b', null], ' WITHOUT ROWID']);
}

async function runnerChecks(): Promise<void> {
    process.stdout.write('\nThe editor runs a writing script a statement at a time\n');
    let calls: string[] = [];
    let events: string[] = [];
    let failOn: string | null = null;
    let cancel = false;
    let open = false;
    const client = {
        async execute(sqls: string[], options: RunOptions): Promise<RunResponse> {
            const sql = sqls[0];
            calls.push(`${sql} [${options.maxRows}]`);
            if (sql === 'BEGIN') open = true;
            if (sql === 'COMMIT' || sql === 'ROLLBACK') open = false;
            const failed = failOn !== null && sql.startsWith(failOn);
            const returning = sql.includes('RETURNING');
            return {
                results: failed
                    ? []
                    : [{ statement: 0, columns: returning ? ['id'] : [], columnTypes: [], rows: returning ? [[1], [2]] : [], returnsRows: returning, rowsAffected: returning ? 0 : 1, truncated: false, elapsedMs: 1 }],
                errors: failed ? [{ statement: 0, message: 'boom', code: null, cancelled: cancel, position: null }] : [],
                rolledBack: false,
                inTransaction: open,
                elapsedMs: 1,
            };
        },
    };
    const collector = {
        altered: false,
        keepCatalog() {},
        catalogHeld: async () => true,
        mayGoOn: async () => true,
        async transactionEnded() {},
        setInTransaction(inTransaction: boolean) {
            events.push(`in transaction: ${inTransaction}`);
        },
        async prepare(sql: string) {
            const rewritten = sql.startsWith('INSERT');
            events.push(`prepare ${sql.split(' ')[0]}`);
            return {
                sql: rewritten ? `${sql} RETURNING *` : sql,
                rewritten,
                saved: async (result?: { rows: unknown[][] }) => {
                    events.push(`saved ${sql.split(' ')[0]}${result ? ` with ${result.rows.length} rows` : ''}`);
                },
                dropped: () => {
                    events.push(`dropped ${sql.split(' ')[0]}`);
                },
            };
        },
    } as unknown as UndoCollector;
    const script = ['UPDATE t SET a = 1 WHERE id = 1', 'SELECT * FROM t', 'INSERT INTO t (a) VALUES (1), (2)'].map((sql) => classifyStatement(sql));
    const writes = [true, false, true];
    const run = (transaction: boolean, inTransaction = false) => {
        calls = [];
        events = [];
        open = inTransaction;
        return runScriptWithUndo(client, script, writes, { transaction, base: { session: true, maxRows: 1000 }, stopAtLimit: true, inTransaction }, collector);
    };
    const steps = () => events.filter((e) => !e.startsWith('in transaction'));

    const ok = await run(true);
    equal('Transaction mode wraps the statements in BEGIN and COMMIT', calls, [
        'BEGIN [1000]',
        'UPDATE t SET a = 1 WHERE id = 1 [1000]',
        'SELECT * FROM t [1000]',
        'INSERT INTO t (a) VALUES (1), (2) RETURNING * [5001]',
        'COMMIT [1000]',
    ]);
    equal('each write is saved for Undo just before it runs and kept just after', steps(), ['prepare UPDATE', 'saved UPDATE', 'prepare INSERT', 'saved INSERT with 2 rows']);
    check('captures read inside the transaction it opened', events[0] === 'in transaction: true');
    equal('the rows an INSERT returned for Undo show as a count', [ok.results[2].statement, ok.results[2].returnsRows, ok.results[2].rowsAffected, ok.results[2].rows], [2, false, 2, []]);

    {
        const two = ['UPDATE t SET a = 1 WHERE id = 1', 'UPDATE t SET b = 1 WHERE id = 2', 'CREATE TABLE n (id INT)'].map((sql) => classifyStatement(sql));
        const did = (statement: number, rowsAffected: number) => ({ statement, columns: [], columnTypes: [], rows: [], returnsRows: false, rowsAffected, truncated: false, elapsedMs: 0 });
        const bad = { statement: 1, message: 'no such column', code: null, cancelled: false, position: null };
        const kept = statementOutcomes(two, { results: [did(0, 1), did(2, 0)], errors: [bad], rolledBack: false });
        equal('a statement that ran stays done when a later one fails', kept.map((o) => o.outcome), ['ok', 'error', 'ok']);
        equal('each has its own row count, and a CREATE none', kept.map((o) => o.rows), [1, null, null]);
        const back = statementOutcomes(two, { results: [did(0, 1)], errors: [bad], rolledBack: true });
        equal('rolled back, none of them stuck', back.map((o) => o.outcome), ['error', 'error', 'not-run']);
    }

    failOn = 'SELECT';
    const rolled = await run(true);
    equal('a failure rolls the whole script back', calls.slice(-2), ['SELECT * FROM t [1000]', 'ROLLBACK [1000]']);
    check('and what was saved before it no longer counts', steps().includes('dropped UPDATE') && rolled.rolledBack && rolled.errors[0].statement === 1);

    failOn = 'UPDATE';
    const carried = await run(false);
    check('without Transaction, the rest still runs after a failure', calls.length === 3 && carried.errors[0].statement === 0 && steps().includes('saved INSERT with 2 rows'));

    cancel = true;
    await run(false);
    check('Cancel stops the script', calls.length === 1);
    cancel = false;
    failOn = null;

    {
        const capped = (transaction: boolean, inTransaction: boolean, maxChanges: (number | null)[]) => {
            calls = [];
            events = [];
            open = inTransaction;
            return runScriptWithUndo(client, script, writes, { transaction, base: { session: true, maxRows: 1000 }, stopAtLimit: true, inTransaction, maxChanges }, collector);
        };
        const over = await capped(true, false, [0, null, null]);
        check(
            'a write that changes more rows than were approved is rolled back',
            over.rolledBack && over.errors[0]?.code === 'TooManyChanges' && calls[calls.length - 1] === 'ROLLBACK [1000]' && !calls.some((c) => c.startsWith('INSERT')),
            JSON.stringify({ calls, errors: over.errors }),
        );
        const within = await capped(true, false, [1, null, 2]);
        check('and one that stays within the count commits', within.errors.length === 0 && calls[calls.length - 1] === 'COMMIT [1000]', JSON.stringify(within.errors));
        const theirs = await capped(false, true, [0, null, null]);
        check('inside a transaction you opened, you commit it yourself', theirs.errors.length === 0, JSON.stringify(theirs.errors));
    }

    await run(true, true);
    check('inside a transaction you opened, no BEGIN or COMMIT of its own', calls[0].startsWith('UPDATE') && !calls.some((c) => c.startsWith('COMMIT')));
}

/**
 * The MySQL grid client's catalog and writes against a real server, when one
 * is named: EVAL_MYSQL_URL=mysql://root:pw@127.0.0.1:3306/db npm run test:unit.
 * Its SQL runs through mysql2 here instead of the app's Rust engine.
 */
async function mysqlClientChecks(): Promise<void> {
    process.stdout.write('\nMySQL grid client\n');
    const url = process.env.EVAL_MYSQL_URL;
    if (!url) {
        process.stdout.write('  skip set EVAL_MYSQL_URL to run these against a server\n');
        return;
    }
    const mysql = await import('mysql2/promise');
    const conn = await mysql.createConnection({ uri: url, supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, jsonStrings: true });
    await conn.query("SET SESSION sql_mode = REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', '')");
    const { MySqlClient } = await import('./mysqlClient');
    class Live extends MySqlClient {
        async run(statements: string[], options: RunOptions = {}): Promise<RunResponse> {
            const results = [];
            if (options.transaction) await conn.query('START TRANSACTION');
            try {
                for (let i = 0; i < statements.length; i++) {
                    const [rows, fields] = await conn.query({ sql: statements[i], rowsAsArray: true });
                    const isRows = Array.isArray(rows);
                    results.push({
                        statement: i,
                        columns: isRows ? (fields ?? []).map((f) => f.name) : [],
                        columnTypes: [],
                        rows: isRows ? asTheAppReads(rows as unknown[][], fields ?? []) : [],
                        returnsRows: isRows,
                        rowsAffected: isRows ? 0 : Number((rows as { affectedRows?: number }).affectedRows ?? 0),
                        truncated: false,
                        elapsedMs: 0,
                    });
                }
                if (options.transaction) await conn.query('COMMIT');
                return { results, errors: [], rolledBack: false, inTransaction: false, elapsedMs: 0 };
            } catch (error) {
                if (options.transaction) await conn.query('ROLLBACK');
                return { results, errors: [{ statement: results.length, message: String(error), code: null, cancelled: false, position: null }], rolledBack: !!options.transaction, inTransaction: false, elapsedMs: 0 };
            }
        }
    }
    const client = new Live('mysql-live', 'mysql-live');
    const GRID = '`litedb grid`';
    try {
        await conn.query(`DROP TABLE IF EXISTS litedb_lines, ${GRID}`);
        await conn.query(`CREATE TABLE ${GRID} (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(50), price DECIMAL(8,2) DEFAULT 1.00, born DATE)`);
        await conn.query(`CREATE TABLE litedb_lines (id INT PRIMARY KEY, grid_id INT, FOREIGN KEY (grid_id) REFERENCES ${GRID}(id))`);
        await client.init();
        await client.refreshTables();
        const shown = [await client.query('SHOW TABLES'), await client.query('SHOW CREATE TABLE litedb_lines')].map((r) => r.rows.flat());
        check('SHOW TABLES and SHOW CREATE TABLE come back as text', shown[0].includes('litedb_lines') && /FOREIGN KEY/.test(String(shown[1][1])), JSON.stringify(shown).slice(0, 200));
        check('tables in the connection database keep bare names', client.tables.some((t) => t.name === 'litedb grid') && client.tables.some((t) => t.name === 'litedb_lines'));
        const columns = await client.getColumns('litedb grid');
        check('an auto-increment key is generated and the primary key', columns[0].pk === 1 && columns[0].generated === true);
        check('column types and defaults come through', columns[2].type === 'decimal(8,2)' && columns[2].defaultValue === '1.00');
        const fks = await client.getForeignKeys('litedb_lines');
        check('foreign keys are read', fks.length === 1 && fks[0].table === 'litedb grid' && fks[0].to === 'id');
        const refs = await client.getReferencingKeys('litedb grid');
        check('and what refers to a table', refs.length === 1 && refs[0].table === 'litedb_lines');
        await client.insertRow('litedb grid', { name: "O'Brien \\ co", born: '2001-02-03' });
        await client.insertRow('litedb grid', { name: 'second' });
        const page = await client.queryTable('litedb grid', { limit: 50, offset: 0, search: "O'Brien", sortColumn: 'id', sortDirection: 'asc' });
        check('the grid finds a row by a search with a quote', page.total === 1 && page.rows[0].name === "O'Brien \\ co", JSON.stringify(page.rows[0]));
        const row = page.rows[0];
        await client.updateRow('litedb grid', row, { ...row, price: '9.50' });
        const after = await client.queryTable('litedb grid', { limit: 50, offset: 0, filters: [{ column: 'price', op: '=', value: '9.50' }] });
        check('an edit lands on its row, by key', after.total === 1 && after.rows[0].id === row.id);
        const seen = after.rows[0];
        await conn.query(`UPDATE ${GRID} SET name = 'renamed elsewhere' WHERE id = ?`, [seen.id]);
        await client.updateRow('litedb grid', seen, { ...seen, price: '8.00' });
        const both = (await conn.query(`SELECT name, price FROM ${GRID} WHERE id = ?`, [seen.id]))[0] as { name: string; price: string }[];
        check('an edit keeps what someone else changed in another column', both[0].name === 'renamed elsewhere' && both[0].price === '8.00', JSON.stringify(both));
        await conn.query(`UPDATE ${GRID} SET price = 7.00 WHERE id = ?`, [seen.id]);
        const clash = await client.updateRow('litedb grid', { ...seen, price: '8.00' }, { ...seen, price: '6.00' }).then(() => 'saved', (e: Error) => e.message);
        const kept = (await conn.query(`SELECT price FROM ${GRID} WHERE id = ?`, [seen.id]))[0] as { price: string }[];
        check('an edit of a value someone else changed since is refused, theirs kept', /someone else changed/.test(clash) && kept[0].price === '7.00', clash);
        const dated = { ...seen, price: '7.00' };
        await client.updateRow('litedb grid', dated, { ...dated, born: '1999-12-31' });
        await client.updateRow('litedb grid', { ...dated, born: '1999-12-31' }, { ...dated, born: '2000-01-01' });
        const born = (await conn.query(`SELECT CAST(born AS CHAR) AS b FROM ${GRID} WHERE id = ?`, [seen.id]))[0] as { b: string }[];
        check('a date read back as text compares as unchanged', born[0].b === '2000-01-01', JSON.stringify(born));
        await client.deleteRows('litedb grid', [after.rows[0]]);
        const left = await client.queryTable('litedb grid', { limit: 50, offset: 0 });
        check('a delete removes that row only', left.total === 1 && left.rows[0].name === 'second');
        check('names are quoted with backticks', client.qualified('litedb grid') === GRID);
    } catch (error) {
        check('the MySQL grid client checks ran to the end', false, String(error));
    } finally {
        await conn.query(`DROP TABLE IF EXISTS litedb_lines, ${GRID}`).catch(() => undefined);
        await conn.end();
    }
}

/** The sample shop builds, and the tour's change touches the rows the tour says. */
async function sampleChecks(): Promise<void> {
    process.stdout.write('\nsample database\n');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('BEGIN');
    for (const statement of sampleStatements()) db.exec(statement);
    db.exec('COMMIT');
    const count = (table: string) => Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
    equal('the sample has 40 customers, 8 products and 90 orders', [count('customers'), count('products'), count('orders')], [40, 8, 90]);
    equal('every order points at a customer and a product', db.prepare('PRAGMA foreign_key_check').all().length, 0);
    const emails = db.prepare("SELECT count(*) AS n FROM customers WHERE email NOT LIKE '%@example.com'").get() as { n: number };
    equal('every email is on example.com', Number(emails.n), 0);
    equal('the same statements every time', sampleStatements(), sampleStatements());
    const changed = db.prepare(SAMPLE_SQL.replace(/;\s*$/, '')).run();
    equal('the tour change moves the customers it names', Number(changed.changes), SAMPLE_FRENCH_CUSTOMERS);
    db.close();
}

/** A trigger written in the editor reaches SQLite whole: it is created, and it fires. */
async function triggerChecks(): Promise<void> {
    process.stdout.write('\na trigger run from the editor\n');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, size INTEGER); CREATE TABLE seen (note INTEGER)');
    check(
        'cut at its first semicolon, the trigger does not compile',
        threw(() => db.prepare(trigger.slice(0, trigger.indexOf(';')))),
        'which is what running it from the editor used to send',
    );
    // One statement per prepare: a string holding more would run only its first.
    for (const { sql } of statementRanges(withTrigger, 'sqlite')) db.prepare(sql).run();
    const one = (sql: string) => db.prepare(sql).get() as Record<string, unknown> | undefined;
    equal('the trigger is created', one("SELECT name FROM sqlite_master WHERE type = 'trigger'")?.name, 'stamp');
    equal('the INSERT after it fires both its statements', [one('SELECT size FROM notes WHERE id = 1')?.size, one('SELECT count(*) AS n FROM seen WHERE note = 1')?.n], [2, 1]);
    db.close();
}

/**
 * SQLite, not a reading of its rules, says where each statement ends: prepare
 * compiles the first statement in a string and reports its text, and the rest
 * is what follows. The app runs each string it is given with every statement
 * in it, so a statement LiteDB did not split off would run ungated.
 */
async function sqliteStatementChecks(): Promise<void> {
    process.stdout.write('\nStatements, as SQLite reads them\n');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (a INTEGER)');
    const ran = (script: string): number => {
        let count = 0;
        for (let rest = script; ; count++) {
            let text: string;
            try {
                text = db.prepare(rest).sourceSQL;
            } catch {
                // Nothing left but space and comments, or a statement SQLite refuses.
                return count;
            }
            rest = rest.slice(text.length);
        }
    };
    const scripts = [
        'SELECT $x$; DELETE FROM t; SELECT $x$',
        'SELECT $$; DELETE FROM t; SELECT $$',
        'SELECT $tag$; DELETE FROM t; SELECT $tag$',
        "SELECT $a(') ; DELETE FROM t; SELECT $b(')",
        'SELECT $a(() ; DELETE FROM t',
        "SELECT :a(') ; DELETE FROM t; SELECT @b(')",
        "SELECT #a(') ; DELETE FROM t; SELECT #b(')",
        "SELECT $a::b(') ; DELETE FROM t; SELECT $b(')",
        'SELECT $a(;) ; SELECT 2',
        'SELECT 1 AS éa; DELETE FROM t',
        'SELECT 1 AS a\u00A0b; DELETE FROM t',
        '\uFEFFSELECT 1; DELETE FROM t',
        "SELECT 'C:\\'; DELETE FROM t; --'",
        'SELECT 1 /* /* */ ; DELETE FROM t; -- */',
        "SELECT X'00''; DELETE FROM t; --'",
        'SELECT [a;b], `c;d`, "e;f" FROM (SELECT 1 AS "a;b", 2 AS "c;d", 3 AS "e;f"); DELETE FROM t',
        'SELECT 1; SELECT 2 /* ; DELETE FROM t',
    ];
    for (const script of scripts) {
        equal(`as many statements as SQLite runs: ${JSON.stringify(script)}`, statementRanges(script, 'sqlite').length, ran(script));
    }
    db.exec('INSERT INTO t VALUES (1), (2)');
    db.exec('SELECT $x$; DELETE FROM t; SELECT $x$');
    equal('and SQLite does run the DELETE between the $x$', (db.prepare('SELECT count(*) AS n FROM t').get() as { n: number }).n, 0);
    db.close();
}

/** A run that mixes your SQL with a model's puts each statement in the audit log under whoever wrote it. */
async function auditAuthorChecks(): Promise<void> {
    process.stdout.write('\nThe audit log says who wrote each statement\n');
    const lines: string[] = [];
    setAuditSink({ append: async (line) => void lines.push(line), read: async () => lines.join(''), location: () => 'memory' });
    try {
        const yours = classifyStatement('UPDATE orders SET status = 1 WHERE id = 2');
        const theirs = classifyStatement('DELETE FROM orders WHERE id = 3');
        await recordDecision({
            statements: [yours, theirs],
            decision: 'approved',
            outcome: 'ok',
            provenance: 'ai',
            policy: 'guarded',
            authors: new Map([
                [yours, YOU],
                [theirs, { provenance: 'ai', prompt: 'remove order 3', model: 'model-a' }],
            ]),
        });
        equal(
            'each entry names its own author',
            parseLog(lines.join('')).map((e) => [e.provenance, e.prompt, e.model]),
            [
                ['user', null, null],
                ['ai', 'remove order 3', 'model-a'],
            ],
        );
    } finally {
        setAuditSink(null);
    }
}

function sharePasswordChecks(): void {
    process.stdout.write('\nThe password switch covers only what it was turned on for\n');
    const store = new Map<string, string>();
    const g = globalThis as { localStorage?: unknown; window?: unknown };
    const saved = { localStorage: g.localStorage, window: g.window };
    g.localStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
    };
    g.window ??= { dispatchEvent: () => true };
    try {
        const shared = () => (['sqlite', 'postgres', 'mysql'] as const).filter(sharePasswordFor);
        equal('off unless turned on', shared(), []);
        store.set('litedb-share-postgres-password', 'on');
        equal('the earlier Postgres-only yes shares Postgres alone', shared(), ['postgres']);
        check('the switch shows off for it, with a note', !sharePasswordEnabled() && sharesPostgresFromEarlierChoice());
        setSharePassword(true);
        equal('turned on, it covers Postgres and MySQL', shared(), ['postgres', 'mysql']);
        check('and replaces the earlier choice', !store.has('litedb-share-postgres-password') && !sharesPostgresFromEarlierChoice());
        setSharePassword(false);
        equal('turned off, nothing is shared', shared(), []);
        store.set('litedb-share-postgres-password', 'on');
        equal('an explicit off wins over the earlier yes', shared(), []);
    } finally {
        g.localStorage = saved.localStorage;
        g.window = saved.window;
    }
}

/** Run SQL file: how a file splits, what runs in LiteDB's transaction, and what the dialog says it does. */
function sqlFileChecks(): void {
    process.stdout.write('\nrun SQL file\n');
    const planOf = (text: string, dialect: SqlDialect) => planSqlFile(text, evaluateScript(text, 'guarded', 'user', false, dialect).statements, dialect);
    const labels = (text: string, dialect: SqlDialect) => describeSqlFile(planOf(text, dialect).statements).map((g) => g.label);

    // Shaped like a seed script for psql: one transaction, tables, multi-row
    // INSERTs with semicolons and quotes in their values, then foreign keys.
    const seed = [
        '-- Test data',
        'BEGIN;',
        '',
        'CREATE TABLE dept (',
        '  dept_id INTEGER PRIMARY KEY,',
        "  name VARCHAR(100) NOT NULL DEFAULT 'none;yet'",
        ');',
        'CREATE TABLE person (person_id INTEGER PRIMARY KEY, dept_id INTEGER, note TEXT);',
        'INSERT INTO dept (dept_id, name) VALUES',
        "  (1, 'Sales; East'),",
        "  (2, 'O''Brien''s team');",
        "INSERT INTO person VALUES (1, 1, 'semi; colon'), (2, 2, NULL);",
        'INSERT INTO person VALUES (3, 1, $$dollar; quoted$$);',
        '',
        'ALTER TABLE person ADD CONSTRAINT fk_person_dept_id FOREIGN KEY (dept_id) REFERENCES dept (dept_id);',
        'COMMIT;',
    ].join('\n');
    const gate = evaluateScript(seed, 'guarded', 'user', false, 'postgres');
    equal('a seed script splits into its statements, not at the semicolons in its values', gate.statements.length, 8);
    equal('it asks before it runs', gate.action, 'confirm');
    equal('a read-only connection refuses it', evaluateScript(seed, 'read-only', 'user', false, 'postgres').action, 'block');
    const plan = planSqlFile(seed, gate.statements, 'postgres');
    equal('its BEGIN and COMMIT give way to LiteDB transaction', [plan.transaction, plan.unwrapped, plan.statements.length], [true, true, 6]);
    check('a multi-row INSERT stays whole', plan.statements[2].sql.startsWith('INSERT INTO dept') && plan.statements[2].sql.endsWith("team')"), plan.statements[2].sql);
    equal('the ALTER is found at its line', lineAt(seed, plan.offsets[5]), 15);
    equal('what it does, a line a kind', labels(seed, 'postgres'), ['Creates 2 tables', 'Adds rows to 2 tables in 3 statements', 'Changes 1 table']);
    equal('with the tables in the order the file names them', describeSqlFile(plan.statements)[0].tables, ['dept', 'person']);

    // pg_dump's plain format: settings first, no transaction of its own.
    const pgDump = "SET statement_timeout = 0;\nSET client_encoding = 'UTF8';\nCREATE TABLE public.t (id integer NOT NULL);\nINSERT INTO public.t VALUES (1);\n";
    const dumped = planOf(pgDump, 'postgres');
    equal('a pg_dump file runs whole in one transaction', [dumped.transaction, dumped.unwrapped, dumped.statements.length], [true, false, 4]);

    // sqlite3 .dump: a PRAGMA, then BEGIN TRANSACTION ... COMMIT.
    const sqliteDump = 'PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\nCREATE TABLE t(x);\nINSERT INTO t VALUES(1);\nCOMMIT;\n';
    const sqlite = planOf(sqliteDump, 'sqlite');
    equal('a sqlite3 .dump file loses its BEGIN and COMMIT, not its PRAGMA', [sqlite.transaction, sqlite.unwrapped, sqlite.statements.map((s) => s.verb)], [true, true, ['PRAGMA', 'CREATE', 'INSERT']]);

    // Transactions of its own partway through: run as written.
    const batches = 'BEGIN;\nINSERT INTO t VALUES (1);\nCOMMIT;\nBEGIN;\nINSERT INTO t VALUES (2);\nCOMMIT;\n';
    const own = planOf(batches, 'postgres');
    equal('a file with transactions of its own runs as written', [own.transaction, own.asWritten, own.statements.length], [false, 'transactions', 6]);

    // mysqldump: executable comments, DROP, CREATE, LOCK TABLES.
    const mysqlDump = [
        '/*!40101 SET NAMES utf8mb4 */;',
        'DROP TABLE IF EXISTS `t`;',
        'CREATE TABLE `t` (`id` int NOT NULL);',
        'LOCK TABLES `t` WRITE;',
        'INSERT INTO `t` VALUES (1),(2);',
        'UNLOCK TABLES;',
    ].join('\n');
    const mysql = planOf(mysqlDump, 'mysql');
    equal('a mysqldump file runs as written, since MySQL commits at its statements', [mysql.transaction, mysql.asWritten], [false, 'commits']);
    // SQL*Plus and sqlcmd files: Oracle needs no BEGIN, and a T-SQL BEGIN alone opens a block.
    const shape = (text: string, dialect: SqlDialect) => {
        const { transaction, asWritten, unwrapped, statements } = planOf(text, dialect);
        return [transaction, asWritten, unwrapped, statements.length];
    };
    equal('an Oracle file of rows and a COMMIT is one transaction', shape("INSERT INTO t VALUES (1);\nINSERT INTO t VALUES (2);\nCOMMIT;\n", 'oracle'), [true, null, true, 2]);
    equal('one with tables runs as written, since Oracle commits at them', shape('CREATE TABLE t (a NUMBER);\nINSERT INTO t VALUES (1);\nCOMMIT;\n', 'oracle'), [false, 'commits', false, 3]);
    equal('so does one that commits partway', shape('INSERT INTO t VALUES (1);\nCOMMIT;\nINSERT INTO t VALUES (2);\nCOMMIT;\n', 'oracle'), [false, 'transactions', false, 4]);
    equal('a PL/SQL block is not the start of a transaction', shape("BEGIN\n  INSERT INTO t VALUES (1);\nEND;\n/\nINSERT INTO t VALUES (2);\n", 'oracle'), [true, null, false, 2]);
    equal('a SQL Server file with tables is one transaction', shape('BEGIN TRANSACTION;\nCREATE TABLE t (a INT);\nINSERT INTO t VALUES (1);\nCOMMIT TRANSACTION;\nGO\n', 'mssql'), [true, null, true, 2]);
    equal('a T-SQL block is not the start of one', shape('BEGIN\n  INSERT INTO t VALUES (1);\nEND\nGO\nINSERT INTO t VALUES (2);\n', 'mssql'), [true, null, false, 2]);
    equal('CREATE DATABASE runs outside one', shape('CREATE DATABASE d;\nGO\nCREATE TABLE t (a INT);\n', 'mssql'), [false, 'commits', false, 2]);
    const drops = describeSqlFile(mysql.statements).find((g) => g.label.startsWith('Drops'));
    equal('its DROP reads as destructive, the table without its quotes', [drops?.label, drops?.kind, drops?.tables], ['Drops 1 table', 'destructive', ['t']]);
    equal('MySQL rows alone still run in one transaction', planOf('INSERT INTO t VALUES (1);\nUPDATE t SET a = 2 WHERE id = 1;', 'mysql').transaction, true);

    equal(
        'indexes, updates and deletes read as such',
        labels('CREATE UNIQUE INDEX idx_a ON t (a);\nCREATE INDEX idx_b ON t (b);\nUPDATE t SET a = 1 WHERE id = 2;\nDELETE FROM t WHERE id = 3;', 'postgres'),
        ['Creates 2 indexes', 'Updates rows in 1 table', 'Deletes rows from 1 table'],
    );
    equal('lines count from 1', [lineAt('abc', 0), lineAt('a\nb\nc', 4)], [1, 3]);
    equal('sizes read as people say them', [formatBytes(2_310_000), formatBytes(840 * 1024), formatBytes(12)], ['2.2 MB', '840 KB', '12 bytes']);
}

/** Stands in for the name model: finds the names it is given, as the model would. */
function stubNames(names: string[]): (texts: string[]) => Promise<Detection[][]> {
    return async (texts) =>
        texts.map((text) => {
            const spans: Detection[] = [];
            for (const name of names) {
                let at = text.indexOf(name);
                while (at !== -1) {
                    spans.push({ start: at, end: at + name.length, kind: 'name' });
                    at = text.indexOf(name, at + name.length);
                }
            }
            return spans;
        });
}

async function privacyChecks(): Promise<void> {
    process.stdout.write('\nmasking personal data\n');
    const kinds = (text: string) => findPatterns(text, { defaultCountry: 'GB' }).map((d) => [text.slice(d.start, d.end), d.kind]);
    equal('an email, a card and an IBAN in a sentence', kinds('Mail sara.ali@outlook.com, card 4111 1111 1111 1111, IBAN GB82 WEST 1234 5698 7654 32.'), [
        ['sara.ali@outlook.com', 'email'],
        ['4111 1111 1111 1111', 'card'],
        ['GB82 WEST 1234 5698 7654 32', 'iban'],
    ]);
    equal('a card number that fails its checksum is not one', kinds('ref 4111 1111 1111 1112'), []);
    // Put together here: written out, GitHub takes a made-up key for a real one.
    const stripeKey = `sk_live_${'Example0'.repeat(3)}`;
    equal('keys, a JWT and a password written as such', kinds(`AKIAIOSFODNN7EXAMPLE and ${stripeKey}, password is Tq9!xLm2v`), [
        ['AKIAIOSFODNN7EXAMPLE', 'token'],
        [stripeKey, 'token'],
        ['Tq9!xLm2v', 'password'],
    ]);
    equal('phone numbers, national ones read by the region', kinds('call 07911 123456 or +971 50 123 4567'), [
        ['07911 123456', 'phone'],
        ['+971 50 123 4567', 'phone'],
    ]);
    equal('an IP address and an Emirates ID', kinds('from 203.0.113.42, ID 784-1990-1234567-1'), [
        ['203.0.113.42', 'ip'],
        ['784-1990-1234567-1', 'id'],
    ]);
    equal(
        'order numbers, prices, timestamps and products are left alone',
        ['Order #10233', 'INV-2024-0042', '1499.00', '2026-11-03 14:20:00', 'MacBook Pro 14', 'Galaxy S24'].flatMap(kinds),
        [],
    );
    equal('a span widens to the word it touches', (() => {
        const t = "Kate O'Brien and sara_ali92";
        const a = widenToWords(t, { start: 5, end: 6, kind: 'name' });
        const b = widenToWords(t, { start: 17, end: 21, kind: 'username' });
        return [t.slice(a.start, a.end), t.slice(b.start, b.end)];
    })(), ["O'Brien", 'sara_ali92']);
    equal('but not over the quotes around a value', (() => {
        const t = "SCAN customers -- email = 'sara@zahra.ae'";
        const a = widenToWords(t, { start: t.indexOf('sara'), end: t.indexOf('sara') + 4, kind: 'username' });
        return t.slice(a.start, a.end);
    })(), 'sara@zahra.ae');
    equal(
        'where a pattern and the model overlap, the pattern names it',
        mergeDetections([{ start: 0, end: 13, kind: 'username' }, { start: 0, end: 13, kind: 'email' }, { start: 20, end: 25, kind: 'name' }]),
        [{ start: 0, end: 13, kind: 'email' }, { start: 20, end: 25, kind: 'name' }],
    );
    equal('names are asked about where they can be', ['Sara Ali', 'shipped', '2026-11-03', 'DE', '42', 'ab12cd34ef56ab78'].map(mayHoldNames), [true, false, false, true, false, false]);
    equal('the region comes from the locale', [regionOf('en-GB'), regionOf('ar-AE'), regionOf('en')], ['GB', 'AE', undefined]);

    equal(
        'column names say what they hold',
        [columnKind('email'), columnKind('phone_number'), columnKind('first_name'), columnKind('password_hash'), columnKind('dob'), columnKind('zip'), columnKind('ip_address'), columnKind('status')],
        ['email', 'phone', 'name', 'password', 'birthdate', 'address', 'ip', null],
    );
    equal('a medical record number identifies a patient, a patient_id only joins tables', [columnKind('mrn'), columnKind('medical_record_no'), columnKind('nhs_number'), columnKind('patient_id')], ['id', 'id', 'id', null]);
    equal('name is a person in customers and a product name in products', [columnKind('name', 'customers'), columnKind('name', 'products')], ['name', null]);
    equal('the user choice wins over the rules', [columnLevel('email', 'users', 'show'), columnLevel('sku', 'items', 'mask'), columnLevel('sku', 'items', undefined)], ['show', 'mask', 'auto']);

    // As levelFor in privacy/index.ts: the user's choice in any table named, then the strictest rule.
    const levelIn = (choices: Record<string, ColumnChoice>) => (column: string, tables: string[]): ColumnLevel => {
        return levelAcross(column, tables, (t, c) => choices[`${t}.${c}`]);
    };
    const ctx = (dialect: SqlDialect, choices: Record<string, ColumnChoice> = {}): MaskContext => ({
        dialect,
        levelOf: levelIn(choices),
        findNames: stubNames(['Sara Ali', 'Omar Khalil', 'Priya Natarajan']),
        patterns: { defaultCountry: 'GB' },
    });
    const masked = async (sql: string, dialect: SqlDialect = 'sqlite', choices: Record<string, ColumnChoice> = {}) => {
        const session = new MaskSession();
        return { sql: await maskSql(sql, session, ctx(dialect, choices)), session };
    };

    equal('a value compared with an email column', (await masked("SELECT * FROM customers WHERE email = 'sara@zahra.ae'")).sql, "SELECT * FROM customers WHERE email = '<email_1>'");
    equal('every value in an IN list', (await masked("SELECT 1 FROM users WHERE email IN ('a@x.io', 'b@y.io')")).sql, "SELECT 1 FROM users WHERE email IN ('<email_1>', '<email_2>')");
    equal(
        'INSERT values by their column, the city kept',
        (await masked("INSERT INTO customers (first_name, email, city) VALUES ('Sara', 'sara@x.io', 'Leeds')")).sql,
        "INSERT INTO customers (first_name, email, city) VALUES ('<name_1>', '<email_1>', 'Leeds')",
    );
    equal(
        'INSERT values from a subquery: what it compares belongs to its own column, what it gives to the new one',
        [
            (await masked("INSERT INTO customers (id, email, city) VALUES (9, (SELECT email FROM customers WHERE id = 1), 'Leeds')")).sql,
            (await masked("INSERT INTO customers (id, email, city) VALUES (9, lower((SELECT 'odd value')), 'Leeds')")).sql,
            (await masked("INSERT INTO customers (id, note, last_name) VALUES (9, (SELECT id FROM t WHERE email = 'a@b.io'), 'Grimm')")).sql,
        ],
        [
            "INSERT INTO customers (id, email, city) VALUES (9, (SELECT email FROM customers WHERE id = 1), 'Leeds')",
            "INSERT INTO customers (id, email, city) VALUES (9, lower((SELECT '<email_1>')), 'Leeds')",
            "INSERT INTO customers (id, note, last_name) VALUES (9, (SELECT id FROM t WHERE email = '<email_1>'), '<name_1>')",
        ],
    );
    equal(
        'UPDATE ... SET a phone, the id kept',
        (await masked("UPDATE customers SET phone = '+44 7911 123456' WHERE customer_id = 7")).sql,
        "UPDATE customers SET phone = '<phone_1>' WHERE customer_id = 7",
    );
    equal('lower(email) and email::text count as the column', [
        (await masked("SELECT 1 FROM t WHERE lower(email) = 'a@b.io'")).sql,
        (await masked("SELECT 1 FROM t WHERE email::text = 'a@b.io'", 'postgres')).sql,
    ], ["SELECT 1 FROM t WHERE lower(email) = '<email_1>'", "SELECT 1 FROM t WHERE email::text = '<email_1>'"]);
    equal('name in a table of people; a product name kept', [
        (await masked("SELECT * FROM customers WHERE name = 'Li Wei'")).sql,
        (await masked("SELECT * FROM products WHERE name = 'Galaxy S24'")).sql,
    ], ["SELECT * FROM customers WHERE name = '<name_1>'", "SELECT * FROM products WHERE name = 'Galaxy S24'"]);
    equal(
        'in other columns, by what the value holds; a comment too',
        (await masked("-- for Omar Khalil\nSELECT * FROM notes WHERE body LIKE '%Sara Ali%' AND ref = 'INV-2024-0042'")).sql,
        "-- for <name_1>\nSELECT * FROM notes WHERE body LIKE '%<name_2>%' AND ref = 'INV-2024-0042'",
    );
    equal(
        'a LIKE pattern keeps its wildcards around the stand-in',
        (await masked("SELECT * FROM notes WHERE body LIKE '%Sara Ali%'")).sql,
        "SELECT * FROM notes WHERE body LIKE '%<name_1>%'",
    );
    equal('the user can show a column the rules mask', (await masked("SELECT * FROM users WHERE email = 'a@b.io'", 'sqlite', { 'users.email': 'show' })).sql, "SELECT * FROM users WHERE email = 'a@b.io'");
    equal('and mask one they do not', (await masked("SELECT * FROM items WHERE sku = 'X-1'", 'sqlite', { 'items.sku': 'mask' })).sql, "SELECT * FROM items WHERE sku = '<value_1>'");

    const escaped = await masked("SELECT * FROM people WHERE last_name = 'O''Brien'");
    equal('an escaped literal is masked whole', escaped.sql, "SELECT * FROM people WHERE last_name = '<name_1>'");
    equal('and comes back as written', escaped.session.unmaskSql("SELECT * FROM people WHERE last_name = '<name_1>' ORDER BY 1", 'sqlite'), "SELECT * FROM people WHERE last_name = 'O''Brien' ORDER BY 1");
    const numeric = await masked('SELECT * FROM users WHERE phone = 447911123456');
    equal('a number in a private column, and back as a number', [numeric.sql, numeric.session.unmaskSql('SELECT * FROM users WHERE phone = <phone_1>', 'sqlite')], [
        'SELECT * FROM users WHERE phone = <phone_1>',
        'SELECT * FROM users WHERE phone = 447911123456',
    ]);

    const s = new MaskSession();
    equal('one value, one stand-in', [s.standIn('a@b.io', 'email'), s.standIn('c@d.io', 'email'), s.standIn('a@b.io', 'email'), s.standIn('Li Wei', 'name')], ['<email_1>', '<email_2>', '<email_1>', '<name_1>']);
    s.standIn("it's \\ here", 'value');
    equal(
        'unquoted stand-ins become literals, escaped per dialect; a comment gets the text',
        [
            s.unmaskSql('SELECT * FROM t WHERE e = <EMAIL_1> -- <name_1>', 'sqlite'),
            s.unmaskSql("SELECT * FROM t WHERE v = '<value_1>'", 'mysql'),
            s.unmaskSql("SELECT * FROM t WHERE v = '<value_1>'", 'postgres'),
            s.unmaskSql("SELECT '<email_9>'", 'sqlite'),
        ],
        [
            "SELECT * FROM t WHERE e = 'a@b.io' -- Li Wei",
            "SELECT * FROM t WHERE v = 'it''s \\\\ here'",
            "SELECT * FROM t WHERE v = 'it''s \\ here'",
            "SELECT '<email_9>'",
        ],
    );
    equal('prose gets the real values back', s.unmaskText('<name_1> wrote from < email_2 >.'), 'Li Wei wrote from c@d.io.');

    const proseSession = new MaskSession();
    const proseCtx = ctx('postgres');
    const question = await maskProse('orders by Sara Ali, mail sara@zahra.ae', proseSession, proseCtx);
    const error = await maskProse('duplicate key: Key (email)=(sara@zahra.ae) already exists, for Sara Ali', proseSession, proseCtx);
    equal('a question and an error share the stand-ins', [question, error], [
        'orders by <name_1>, mail <email_1>',
        'duplicate key: Key (email)=(<email_1>) already exists, for <name_1>',
    ]);
    equal('what was masked reads as a sentence', [describeMasked(proseSession.counts()), describeMasked({ name: 2, ip: 1, value: 1 })], [
        'a name and an email address',
        '2 names, an IP address and a value from a private column',
    ]);

    await questionLookupChecks(levelIn);
    resultColumnChecks();
    await maskingElsewhereChecks();
    await otherSchemaChecks();

    const schema: DatabaseSchema = {
        dialect: 'postgres',
        tables: [
            { name: 'tasks', columns: [
                { name: 'status', type: 'text', sampleValues: ['done', 'open'] },
                { name: 'assigned_to', type: 'text', sampleValues: ['Omar Khalil', 'Sara Ali'] },
                { name: 'contact', type: 'text', sampleValues: ['ops@zahra.ae'] },
            ] },
        ],
    };
    const samples = await maskSchemaSamples(schema, ctx('postgres'));
    equal('sample values go only where none looks personal', samples.tables[0].columns.map((c) => c.sampleValues ?? null), [['done', 'open'], null, null]);

    equal('the line under an answer', [
        maskedLine({ masked: 2, counts: { name: 1, email: 1 }, namesChecked: true }),
        maskedLine({ masked: 0, counts: {}, namesChecked: false }),
        maskedLine({ masked: 0, counts: {}, namesChecked: true }),
        maskedLine(null),
    ], ['Masked before sending: a name and an email address.', 'Names were not checked: the name finder did not load.', null, null]);
    equal('masking applies to hosted providers by default', [
        maskingApplies('hosted', 'openai', undefined),
        maskingApplies('hosted', 'ollama', 'http://localhost:11434/v1'),
        maskingApplies('hosted', 'openai-compatible', 'http://127.0.0.1:1234/v1'),
        maskingApplies('hosted', 'openai-compatible', 'https://openrouter.ai/api/v1'),
        maskingApplies('always', 'ollama', 'http://localhost:11434/v1'),
        maskingApplies('off', 'anthropic', undefined),
    ], [true, false, false, true, true, false]);
    equal('a local endpoint is one on this machine', [isLocalEndpoint('http://[::1]:8080'), isLocalEndpoint('http://lmstudio.localhost/v1'), isLocalEndpoint('https://example.com')], [true, true, false]);

    // The leak check: every request that can carry a value, built the way the
    // app builds it, must hold none of these.
    const PRIVATE = ['Sara Ali', 'sara@zahra.ae', 'Omar Khalil', '+44 7911 123456', '4111 1111 1111 1111', "O'Brien", "O''Brien", 'Priya Natarajan', 'AKIAIOSFODNN7EXAMPLE'];
    const people: DatabaseSchema = {
        dialect: 'postgres',
        tables: [{ name: 'customers', columns: [
            { name: 'customer_id', type: 'integer', isPrimaryKey: true },
            { name: 'name', type: 'text' },
            { name: 'email', type: 'text' },
            { name: 'notes', type: 'text', sampleValues: ['Called Priya Natarajan'] },
            { name: 'tier', type: 'text', sampleValues: ['gold', 'silver'] },
        ] }],
    };
    const leaks = (label: string, messages: unknown) => {
        const text = JSON.stringify(messages);
        const found = PRIVATE.filter((v) => text.includes(v) || text.includes(JSON.stringify(v).slice(1, -1)));
        check(`${label} carries none of the private values`, found.length === 0, `found ${found.join(', ')}`);
    };
    const masker = (): Masker => ({ session: new MaskSession(), ctx: ctx('postgres') });
    const statement = "SELECT * FROM customers WHERE email = 'sara@zahra.ae' OR name = 'O''Brien' -- asked by Omar Khalil, card 4111 1111 1111 1111";
    const dbError = 'ERROR: invalid input for Sara Ali, key AKIAIOSFODNN7EXAMPLE, phone +44 7911 123456';

    const t2s = masker();
    const asked = await textToSqlMessages(t2s, 'customers like Sara Ali or with email sara@zahra.ae or phone +44 7911 123456', people, { fewShot: 0 });
    leaks('Text to SQL', asked);
    check('Text to SQL tells the model what the stand-ins are', asked[0].content.includes('placeholders such as <email_1>'));
    check('a sample value with a name is dropped, the others kept', JSON.stringify(asked).includes('silver') && !JSON.stringify(asked).includes('Priya'));
    leaks('Text to SQL, sent back with an error', await repairMessages(t2s, asked, "SELECT * FROM customers WHERE email = '<email_1>'", dbError));
    equal(
        'the SQL it writes gets the real values back',
        unmaskSqlReply(t2s, "SELECT * FROM customers WHERE name = '<name_1>' OR email = '<email_1>'"),
        "SELECT * FROM customers WHERE name = 'Sara Ali' OR email = 'sara@zahra.ae'",
    );
    const explainMasker = masker();
    leaks('Explain error', await explainErrorMessages(explainMasker, statement, dbError, people));
    equal('its explanation gets them back', unmaskProseReply(explainMasker, 'The value <name_1> is not an email.'), "The value O'Brien is not an email.");
    const fixMasker = masker();
    leaks('Fix query', await fixQueryMessages(fixMasker, statement, dbError, people));
    equal('the fixed query gets them back, escaped', unmaskSqlReply(fixMasker, "SELECT * FROM customers WHERE email = '<email_1>' OR name = '<name_1>'"), "SELECT * FROM customers WHERE email = 'sara@zahra.ae' OR name = 'O''Brien'");
    leaks('Explain query', await explainQueryMessages(masker(), statement, "Seq Scan on customers  Filter: (email = 'sara@zahra.ae'::text)", people));
    const inlineMasker: Masker = { session: new MaskSession(), ctx: { ...ctx('postgres'), findNames: undefined } };
    const original = { context: '-- PostgreSQL\n', prefix: "SELECT * FROM customers WHERE email = 'sara@zahra.ae' AND name = ", suffix: '', key: 'k' };
    const sent = await inlinePrompt(inlineMasker, original);
    leaks('An inline suggestion', sent);
    equal('a suggestion gets the real values back', unmaskSuggestion(inlineMasker, original, sent, "'<email_1>'"), "'sara@zahra.ae'");
    equal('without masking, a request is built as before', await textToSqlMessages(null, 'q', null, { fewShot: 0, now: new Date(0) }), (await import('../promptBuilder')).buildTextToSqlMessages('q', null, { fewShot: 0, now: new Date(0) }));
}

/** Columns followed through CTEs, subqueries, unions and RETURNING (privacy/resultColumns.ts): none of it may uncover a hidden one. */
function resultColumnChecks(): void {
    process.stdout.write('\na hidden column, however a query reaches it\n');
    const table = (name: string, ...columns: string[]) => ({ name, columns: columns.map((c) => ({ name: c, type: 'text' })) });
    const schema: DatabaseSchema = {
        dialect: 'postgres',
        defaultSchema: 'public',
        tables: [
            table('customers', 'id', 'email', 'notes', 'plan', 'joined'),
            table('customers_archive', 'id', 'email', 'notes', 'plan', 'joined'),
            table('orders', 'id', 'customer_id', 'total', 'status', 'placed'),
            table('staff', 'id', 'first_name', 'last_name', 'boss_id'),
        ],
    };
    const choose = (t: string, c: string): ColumnChoice | undefined => (c === 'notes' && t.startsWith('customers') ? 'hide' : undefined);
    const levelOf = (column: string, tables: string[]) => levelAcross(column, [...new Set(tables.flatMap((t) => tablesNamed(t, schema)))], choose);
    const read = (known: DatabaseSchema | null) => (sql: string, columns: string, dialect: SqlDialect = 'postgres') =>
        resultColumns(sql, dialect, columns.split(' '), levelOf, known).map((c) => c.level).join(' ');
    const levels = read(schema);
    const cases: [sql: string, columns: string, levels: string, dialect?: SqlDialect][] = [
        // A hidden column by another name.
        ['WITH x AS (SELECT notes AS n, plan FROM customers) SELECT n, plan FROM x', 'n plan', 'hide auto'],
        ['WITH x AS (SELECT notes AS n FROM customers), y AS (SELECT n AS m FROM x) SELECT upper(m) AS k FROM y', 'k', 'hide'],
        ['WITH x(a, b) AS (SELECT id, notes FROM customers) SELECT b, a FROM x', 'b a', 'hide auto'],
        ['WITH x(a, b, c, d, e) AS (SELECT * FROM customers) SELECT a FROM x', 'a', 'hide'],
        ['SELECT n FROM (SELECT notes AS n FROM customers) s', 'n', 'hide'],
        ['SELECT s.b FROM (SELECT id, notes FROM customers) AS s(a, b)', 'b', 'hide'],
        ['SELECT c.b FROM customers AS c(a, z, b)', 'b', 'hide'],
        ['SELECT * FROM (SELECT notes AS n, id FROM customers) s', 'n id', 'hide auto'],
        ['SELECT (SELECT notes FROM customers c WHERE c.id = o.customer_id) AS n, o.total FROM orders o', 'n total', 'hide auto'],
        ['SELECT o.id, l.n FROM orders o CROSS JOIN LATERAL (SELECT c.notes AS n FROM customers c WHERE c.id = o.customer_id) l', 'id n', 'auto hide'],
        ['SELECT word FROM customers, unnest(string_to_array(notes, $$ $$)) AS word', 'word', 'hide'],
        ['SELECT id, plan FROM customers UNION ALL SELECT id, notes FROM customers_archive', 'id plan', 'auto hide'],
        ['(SELECT plan AS p FROM customers) UNION (SELECT notes FROM customers)', 'p', 'hide'],
        ['WITH r AS (SELECT id, notes AS n FROM customers UNION ALL SELECT id + 1, n FROM r WHERE id < 5) SELECT n FROM r', 'n', 'hide'],
        ['WITH RECURSIVE r(i, t) AS (SELECT id, notes FROM customers UNION ALL SELECT i + 1, t FROM r) SELECT t, i FROM r', 't i', 'hide auto'],
        ['SELECT *, lower(notes) FROM customers', 'id email notes plan joined lower', 'auto mask hide auto auto hide'],
        ['SELECT max(notes), c.* FROM customers c GROUP BY 2', 'max id email notes plan joined', 'hide auto mask hide auto auto'],
        ['WITH x AS (SELECT max(notes) FROM customers) SELECT max FROM x', 'max', 'hide'],
        ["SELECT CASE WHEN notes LIKE 'a%' THEN 1 ELSE 0 END AS starts FROM customers", 'starts', 'hide'],
        ["SELECT strpos(notes, 'a') AS at, notes = 'a' AS same, notes IS NULL AS none FROM customers", 'at same none', 'hide hide hide'],
        // What a check says about a masked value is not the value; what a CASE returns can be.
        ["SELECT strpos(email, '@') AS at, email LIKE 'a%' AS starts, (email = plan) AS same, email IS NULL AS none, email IN ('a', 'b') AS one FROM customers", 'at starts same none one', 'auto auto auto auto auto'],
        ["SELECT CASE WHEN strpos(email, plan) > 0 THEN 'yes' ELSE 'no' END AS ok, CASE email WHEN 'a' THEN 1 ELSE 0 END AS a FROM customers", 'ok a', 'auto auto'],
        ["SELECT CASE WHEN id = 1 THEN email ELSE 'none' END AS e, CASE WHEN id = 1 THEN 'x' ELSE CASE WHEN plan = 'a' THEN 'q' ELSE email END END AS f FROM customers", 'e f', 'mask mask'],
        ["SELECT CASE WHEN id = 1 THEN 1 END || email AS e, email || ' = ' || plan AS g, substr(email, strpos(email, '@')) AS h FROM customers", 'e g h', 'mask mask mask'],
        ["SELECT plan->>'email' AS x, email->>'a' AS y FROM customers", 'x y', 'auto mask'],
        ['SELECT @e := email AS y FROM customers', 'y', 'mask', 'mysql'],
        ['SELECT x.k, x.e FROM (SELECT email = plan AS k, email AS e FROM customers) x', 'k e', 'auto mask'],
        ['TABLE customers', 'id email notes plan joined', 'auto mask hide auto auto'],
        ['SELECT `n` FROM (SELECT `notes` AS `n` FROM `customers`) AS `s`', 'n', 'hide', 'mysql'],
        // The rows a write gives back.
        ["UPDATE customers SET plan = 'x' WHERE id = 1 RETURNING notes AS n, id", 'n id', 'hide auto'],
        ["INSERT INTO customers (id, notes) VALUES (1, 'a') RETURNING *", 'id email notes plan joined', 'auto mask hide auto auto'],
        ['INSERT INTO customers_archive SELECT * FROM customers RETURNING notes AS n', 'n', 'hide'],
        ['DELETE FROM orders o USING customers c WHERE c.id = o.customer_id RETURNING o.id, c.notes AS n', 'id n', 'auto hide'],
        ['WITH gone AS (DELETE FROM customers WHERE id = 1 RETURNING notes AS n) SELECT n FROM gone', 'n', 'hide'],
        // What must stay readable beside one.
        ['WITH x AS (SELECT c.email, o.total, o.status FROM orders o JOIN customers c ON c.id = o.customer_id) SELECT status, sum(total) AS spent FROM x GROUP BY 1', 'status spent', 'auto auto'],
        ['WITH x AS (SELECT notes, plan, joined FROM customers) SELECT plan, extract(year FROM joined) AS y, count(*) AS n FROM x GROUP BY 1, 2', 'plan y n', 'auto auto auto'],
        ['SELECT o.id, EXISTS (SELECT notes FROM customers c WHERE c.id = o.customer_id) AS known FROM orders o', 'id known', 'auto auto'],
        ['SELECT (SELECT count(notes) FROM customers) AS n, length(notes) AS l FROM customers', 'n l', 'auto auto'],
        ['SELECT * FROM customers UNION ALL SELECT * FROM customers_archive', 'id email notes plan joined', 'auto mask hide auto auto'],
        ['WITH a AS (SELECT * FROM customers UNION ALL SELECT * FROM customers_archive) SELECT id, plan, email FROM a', 'id plan email', 'auto auto mask'],
        ['SELECT s.last_name, b.id FROM staff s LEFT JOIN staff b ON b.id = s.boss_id', 'last_name id', 'mask auto'],
        ['SELECT d::date AS day, coalesce(sum(o.total), 0) AS t FROM generate_series(1, 5) AS d LEFT JOIN orders o ON o.placed = d GROUP BY 1', 'day t', 'auto auto'],
        ['EXPLAIN SELECT plan FROM customers', 'QUERY', 'auto'],
        ['SELECT 1', '?column?', 'auto'],
        ['', 'x', 'auto'],
    ];
    for (const [sql, columns, want, dialect] of cases) equal(sql || 'an empty statement', levels(sql, columns, dialect), want);

    const unknown = read(null);
    equal(
        'with no schema loaded, a hidden column is still followed',
        [unknown('WITH x AS (SELECT notes AS n FROM customers) SELECT n FROM x', 'n'), unknown('SELECT o.id, c.notes AS n FROM orders o JOIN customers c ON true', 'id n')],
        ['hide', 'auto hide'],
    );
}

/** Where a value gets out other than through its own column: an error, a view, the engine's statistics. */
async function maskingElsewhereChecks(): Promise<void> {
    process.stdout.write('\nmasking what an error, a view and statistics repeat\n');
    const rules = (columns: Record<string, ColumnChoice>, auto = true) => ({ auto, columns });
    const ctx = (columns: Record<string, ColumnChoice> = {}, dialect: SqlDialect = 'postgres'): MaskContext => ({
        dialect,
        levelOf: (column, tables) => levelBy(rules(columns), column, tables),
        patterns: {},
    });
    const error = (text: string, statement: string, columns: Record<string, ColumnChoice> = {}, dialect: SqlDialect = 'postgres') =>
        maskError(text, new MaskSession(), ctx(columns, dialect), statement);
    const insert = "INSERT INTO customers (id, email, plan) VALUES (1, 'a', 'b')";
    equal(
        'a key an error quotes is masked by its column',
        [
            await error('duplicate key value violates unique constraint "customers_email_key"\nDetail: Key (email)=(sara@x.io) already exists.', insert),
            await error('Key (first_name)=(Sara (Ali)) already exists.', insert),
            await error('Key (plan, notes)=(team, owes 400) already exists.', insert, { 'customers.notes': 'hide' }),
            await error('Key (customer_id)=(42) is not present in table "customers".', 'INSERT INTO orders (customer_id) VALUES (42)'),
        ],
        [
            'duplicate key value violates unique constraint "customers_email_key"\nDetail: Key (email)=(<email_1>) already exists.',
            'Key (first_name)=(<name_1>) already exists.',
            'Key (plan, notes)=([hidden]) already exists.',
            'Key (customer_id)=(42) is not present in table "customers".',
        ],
    );
    equal(
        'a row an error quotes is left out',
        await error('null value in column "plan" violates not-null constraint\nDetail: Failing row contains (7, Sara, (x), null).', insert),
        'null value in column "plan" violates not-null constraint\nDetail: Failing row contains [hidden].',
    );
    equal(
        'a value it could not read is left out, unless the statement says it',
        [
            await error('invalid input syntax for type integer: "owes "400", do not call"', 'SELECT notes::int FROM customers'),
            await error('invalid input syntax for type integer: "abc"', "SELECT 'abc'::int"),
            await error("Duplicate entry 'Sara-O'Neill' for key 'customers.uq'", insert, {}, 'mysql'),
            await error("Incorrect integer value: 'owes 400' for column 'x' at row 1", 'INSERT INTO t SELECT notes FROM customers', {}, 'mysql'),
        ],
        [
            'invalid input syntax for type integer: [hidden]',
            'invalid input syntax for type integer: "abc"',
            "Duplicate entry '<value_1>' for key 'customers.uq'",
            "Incorrect integer value: [hidden] for column 'x' at row 1",
        ],
    );

    const isTable = (t: string) => ['customers', 'orders'].includes(t);
    const level = (column: string, table: string, columns: Record<string, ColumnChoice>, auto = true) => levelBy(rules(columns, auto), column, [table], isTable);
    const hidden: Record<string, ColumnChoice> = { 'customers.notes': 'hide', 'customers.plan': 'mask', 'customers.city': 'show' };
    equal(
        "a view has the choices made for columns of that name, a table only its own",
        [level('notes', 'active_customers', hidden), level('plan', 'active_customers', hidden), level('city', 'active_customers', hidden), level('notes', 'orders', hidden)],
        ['hide', 'mask', 'auto', 'auto'],
    );
    equal('...until the view has one itself', level('notes', 'active_customers', { ...hidden, 'active_customers.notes': 'show' }), 'show');
    equal(
        'with the rules off, only choices count',
        [level('email', 'customers', hidden, false), level('notes', 'customers', hidden, false), level('notes', 'active_customers', hidden, false)],
        ['show', 'hide', 'hide'],
    );
    equal(
        "the samples the engine keeps of other tables' values are hidden",
        [level('most_common_vals', 'pg_stats', {}), level('histogram_bounds', 'pg_catalog.pg_stats', {}, false), level('sample', 'sqlite_stat4', {}), level('histogram', 'orders', {})],
        ['hide', 'hide', 'hide', 'auto'],
    );

    // Values already masked are found by their first word now, not by trying each: the same ones have to come out.
    const words = ['Ana', 'Ana Lopez', 'Lopez', 'ana', 'José', 'O\'Neill', '+44 20', '44', 'a-b', 'x.y@z.io', 'z.io', '  pad ', '#12', '...', 'Li', '李雷', 'straße 5'];
    const session = new MaskSession();
    for (const w of words) session.standIn(w, 'value');
    const everyValue = (text: string) =>
        words
            .filter((w) => w.length >= 3)
            .flatMap((w) => {
                const at: string[] = [];
                for (let i = text.indexOf(w); i !== -1; i = text.indexOf(w, i + 1)) {
                    const edge = (c: string | undefined) => !c || !/[\p{L}\p{N}]/u.test(c);
                    if (edge(text[i - 1]) && edge(text[i + w.length])) at.push(`${i}-${i + w.length}`);
                }
                return at;
            })
            .sort();
    let seed = 7;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const glue = ['', ' ', ', ', '-', 'x', '7', '\n', "'", '.'];
    const wrong = Array.from({ length: 3000 }, () => Array.from({ length: 1 + random(6) }, () => words[random(words.length)] + glue[random(glue.length)]).join('')).filter(
        (text) => session.knownIn(text).map((s) => `${s.start}-${s.end}`).sort().join() !== everyValue(text).join(),
    );
    equal('values masked before are found wherever they stand as words', wrong, []);
    equal(
        'a value with a line break put back in a comment stays in the comment',
        (() => {
            const s = new MaskSession();
            return s.unmaskSql(`SELECT 1 -- for ${s.standIn('Sara\nDROP TABLE x', 'name')}`, 'postgres');
        })(),
        'SELECT 1 -- for Sara DROP TABLE x',
    );
}

/** People in a question, found in the database itself (privacy/lookup.ts), against SQLite. */
/** Tables outside the connection's own schema, which the app calls crm.clients and SQL calls "crm"."clients". */
async function otherSchemaChecks(): Promise<void> {
    process.stdout.write('\ntables in other schemas\n');
    const text = (name: string) => ({ name, type: 'text' });
    const schema: DatabaseSchema = {
        dialect: 'postgres',
        defaultSchema: 'public',
        tables: [
            { name: 'customers', columns: [text('first_name'), text('notes')] },
            { name: 'clients', columns: [text('notes')] },
            { name: 'crm.clients', sqlName: '"crm"."clients"', columns: [text('last_name'), text('notes')] },
            { name: 'crm.leads', sqlName: '"crm"."leads"', columns: [text('notes')] },
        ],
    };
    equal(
        'a table in a query is the one the app means, whichever way it is written',
        ['customers', 'public.customers', 'CRM.Clients', 'clients', 'leads', 'ops.clients'].map((t) => tablesNamed(t, schema)),
        [['customers'], ['customers'], ['crm.clients'], ['clients'], ['crm.leads'], ['ops.clients']],
    );
    equal('...and with no schema open, either reading counts', tablesNamed('crm.clients', null), ['crm.clients', 'clients']);

    const choices: Record<string, ColumnChoice> = { 'crm.clients.notes': 'hide', 'clients.notes': 'show', 'crm.leads.notes': 'mask' };
    const levelOf = (column: string, tables: string[]) => levelAcross(column, [...new Set(tables.flatMap((t) => tablesNamed(t, schema)))], (t, c) => choices[`${t}.${c}`]);
    const levels = (sql: string, columns: string[]) => resultColumns(sql, 'postgres', columns, levelOf, schema).map((c) => c.level);
    equal(
        "a result's column has the choice made for its own table",
        [
            levels('SELECT notes FROM crm.clients', ['notes']),
            levels('SELECT c.notes FROM "crm"."clients" AS c', ['notes']),
            levels('SELECT notes FROM public.clients', ['notes']),
            levels('SELECT l.notes AS a, c.notes AS b FROM clients c, crm.leads l', ['a', 'b']),
            levels('SELECT * FROM crm.clients', ['last_name', 'notes']),
        ],
        [['hide'], ['hide'], ['show'], ['mask', 'show'], ['mask', 'hide']],
    );
    equal('Never mask on one table does not uncover the same column of another', [levelOf('notes', ['clients', 'crm.clients']), levelOf('notes', ['clients', 'customers'])], ['hide', 'show']);

    const session = new MaskSession();
    equal(
        'a typed query is masked by its own tables, joined with a comma too',
        await maskSql("SELECT 1 FROM clients c, crm.leads l WHERE l.notes = 'owes 40 euros'", session, { dialect: 'postgres', levelOf, findNames: undefined, patterns: {} }),
        "SELECT 1 FROM clients c, crm.leads l WHERE l.notes = '<value_1>'",
    );
    const column = { table: 'crm.clients', sqlName: '"crm"."clients"', name: 'last_name', kind: 'name' as const };
    check(
        'the lookup and the model are given the name the server knows',
        lookupSql(column, ['lindqvist'], [], 'postgres').includes(' FROM "crm"."clients" WHERE ') &&
            personSql(column, ['first_name', 'last_name'], ['zofia', 'lindqvist'], 'postgres').includes(' FROM "crm"."clients" WHERE ') &&
            serializeSchema(schema).includes('"crm"."clients"') &&
            !serializeSchema(schema).includes('"crm.clients"'),
        serializeSchema(schema),
    );
    equal('a column name with spaces is read like any other', [columnKind('Full Name'), columnKind('E-mail'), columnKind('Order Total')], ['name', 'email', null]);
    equal('a product is not a person for being in user_data.products', [columnKind('name', 'user_data.products'), columnKind('name', 'crm.customers')], [null, 'name']);
}

async function questionLookupChecks(levelIn: (choices: Record<string, ColumnChoice>) => MaskContext['levelOf']): Promise<void> {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec(`
        CREATE TABLE customers (id INTEGER, name TEXT, email TEXT, country TEXT, company TEXT);
        INSERT INTO customers VALUES
            (1, 'Grace Okoro', 'grace@example.com', 'NG', 'Blue Kite'), (2, 'Mark Price', 'mark@example.com', 'GB', 'Acme'),
            (3, 'May Every', 'may@example.com', 'US', 'Acme'), (4, 'Élodie Martin', 'elodie@example.com', 'FR', 'Acme'),
            (5, 'Dara O''Brien', 'dara@example.com', 'IE', 'Acme'), (6, 'Paris Orders', 'paris@example.com', 'US', 'Acme');
        CREATE TABLE staff (id INTEGER, first_name TEXT, last_name TEXT);
        INSERT INTO staff VALUES (1, 'Olu', 'Adeyemi'), (2, 'Ngozi', 'Bello');
        CREATE TABLE patients (id INTEGER, first_name TEXT, last_name TEXT);
        INSERT INTO patients VALUES (1, 'Olu', 'Bello'), (2, 'Ngozi', 'Adeyemi'), (3, 'Grace', 'Okoro'), (4, 'Femi', 'Ade'), (5, 'Femi', 'Ade'), (6, 'Femi', 'Ade');
        CREATE TABLE products (id INTEGER, name TEXT);
        INSERT INTO products VALUES (1, 'Monitor Stand');
    `);
    const insert = db.prepare('INSERT INTO customers (id, name) VALUES (?, ?)');
    for (let i = 0; i < 450; i++) insert.run(100 + i, `John N${i}x`);
    const text = (name: string) => ({ name, type: 'TEXT' });
    const schema: DatabaseSchema = {
        dialect: 'sqlite',
        tables: [
            { name: 'customers', columns: [{ name: 'id', type: 'INTEGER' }, text('name'), text('email'), text('country'), text('company')] },
            { name: 'staff', columns: [text('first_name'), text('last_name')] },
            { name: 'products', columns: [text('name')] },
            { name: 'orders', columns: [text('status')] },
        ],
    };
    /** With a second table of people, where the same first and last names are on other rows. */
    const clinic: DatabaseSchema = { ...schema, tables: [...schema.tables, { name: 'patients', columns: [text('first_name'), text('last_name')] }] };
    const ran: string[] = [];
    const read: LookupReader = async (sql, maxRows) => {
        ran.push(sql);
        return db.prepare(sql).all().slice(0, maxRows).map((row) => Object.values(row as object));
    };
    interface Setup {
        choices?: Record<string, ColumnChoice>;
        findNames?: MaskContext['findNames'];
        read?: LookupReader;
        budgetMs?: number;
        schema?: DatabaseSchema;
    }
    const ask = async (question: string, o: Setup = {}) => {
        const session = new MaskSession();
        const levelOf = levelIn(o.choices ?? {});
        const lookUp = (t: string) => lookUpValues(t, { schema: o.schema ?? schema, levelOf, read: o.read ?? read, budgetMs: o.budgetMs });
        return { sent: await maskQuestion(question, session, { dialect: 'sqlite', levelOf, findNames: o.findNames, patterns: {}, lookUp }), session };
    };
    const sent = async (question: string, o?: Setup) => (await ask(question, o)).sent;
    const each = async (questions: string[], o?: Setup) => {
        const out: string[] = [];
        for (const q of questions) out.push(await sent(q, o));
        return out;
    };

    equal(
        'a customer named in a question is found with no name finder',
        await each(['Move Grace Okoro to Ghana.', 'How many orders has Grace placed?', "What is Dara O'Brien's email?", 'What is Dara O\u2019Brien\u2019s email?']),
        ['Move <name_1> to Ghana.', 'How many orders has <name_1> placed?', "What is <name_1>'s email?", 'What is <name_1>\u2019s email?'],
    );
    const lower = await ask('how many orders has grace okoro placed');
    equal("in lower case, the query gets the database's spelling", [lower.sent, lower.session.unmaskSql("SELECT 1 FROM customers WHERE name = '<name_1>'", 'sqlite')], [
        'how many orders has <name_1> placed',
        "SELECT 1 FROM customers WHERE name = 'Grace Okoro'",
    ]);
    const first = await ask('Is Grace or Olu or Dara O\'Brien in Ghana?');
    equal(
        'the model is told which stand-in is only part of a name, and not which person',
        [first.sent, first.session.partsNote(), lower.session.partsNote()],
        ['Is <name_1> or <name_2> or <name_3> in Ghana?', "<name_1> is only part of a longer value in the database, such as a first name: match with LIKE '%<name_1>%', not =.", null],
    );
    equal('...in Text to SQL too', first.session.note()?.endsWith("LIKE '%<name_1>%', not =."), true);
    const where = async (question: string, o?: Setup) => (await ask(question, o)).session.namesNote();
    equal(
        'the model is told which columns a name is in',
        [await where('what did Olu sell'), await where('orders in May')],
        ['<name_1> is in staff.first_name.', null],
    );
    equal(
        'a person is placed by the row with both names, so a colleague is not looked for among the patients',
        [await where('move olu adeyemi to Leeds', { schema: clinic }), await where("Copy Ngozi Bello's shifts to Olu Adeyemi", { schema: clinic })],
        [
            "<name_1> <name_2> is one person in staff (first_name = '<name_1>' AND last_name = '<name_2>').",
            "<name_1> <name_2> is one person in staff (first_name = '<name_1>' AND last_name = '<name_2>'). <name_3> <name_4> is one person in staff (first_name = '<name_3>' AND last_name = '<name_4>').",
        ],
    );
    const both = await ask('When did Grace Okoro last visit?', { schema: clinic });
    equal(
        'someone written whole in one table and in two columns of another is found in both',
        [both.sent, both.session.namesNote(), both.session.unmaskText('<name_2>, <name_3>')],
        ['When did <name_1> last visit?', "<name_2> <name_3> is one person in patients (first_name = '<name_2>' AND last_name = '<name_3>'). <name_1> is in customers.name.", 'Grace, Okoro'],
    );
    equal(
        'two people with one name are told apart, not merged into whichever comes first',
        await where('When did Femi Ade last visit?', { schema: clinic }),
        "<name_1> <name_2> is several people in patients (first_name = '<name_1>' AND last_name = '<name_2>'). Answer for each of them, told apart.",
    );
    equal('two people named one after the other are not one person', await where('Compare Ngozi, Adeyemi', { schema: clinic }), '<name_1> is in staff.first_name, patients.first_name; <name_2> is in staff.last_name, patients.last_name.');
    const lost = await ask('move Olu Adeyemi', { schema: clinic, read: (sql, maxRows, signal) => (sql.startsWith('SELECT 1') ? Promise.reject(new Error('no')) : read(sql, maxRows, signal)) });
    equal('when that cannot be checked, the names are still masked and their columns told', [lost.sent, lost.session.namesNote()?.startsWith('<name_1> is in staff.first_name, patients.first_name;'), lost.session.valuesChecked], ['move <name_1> <name_2>', true, true]);
    await maskQuestion('and Dara?', first.session, { dialect: 'sqlite', levelOf: levelIn({}), patterns: {}, lookUp: (t) => lookUpValues(t, { schema, levelOf: levelIn({}), read }) });
    check('...and the example uses the newest one, which the question is about', first.session.partsNote()?.startsWith('<name_1>, <name_4> are only part') === true && first.session.partsNote()!.includes("LIKE '%<name_4>%'"), String(first.session.partsNote()));
    const accent = await ask('orders by élodie martin');
    equal('a name starting with É, which SQLite cannot lower, is found too', [accent.sent, accent.session.unmaskText('<name_1>')], ['orders by <name_1>', 'Élodie Martin']);
    const parts = await ask('what did Olu Adeyemi sell');
    equal(
        'a first and a last name in two columns stay two values',
        [parts.sent, parts.session.unmaskSql("SELECT 1 FROM staff WHERE first_name = '<name_1>' AND last_name = '<name_2>'", 'sqlite')],
        ['what did <name_1> <name_2> sell', "SELECT 1 FROM staff WHERE first_name = 'Olu' AND last_name = 'Adeyemi'"],
    );
    const plain = ['Mark every order as paid', 'What is the price of every product?', 'orders in May', 'customers in Paris', 'Show orders placed in March by country', 'How many Monitor Stand were sold?', 'Orders per customer'];
    equal('everyday words stay, though customers are called Mark Price, May Every and Paris Orders', await each(plain), plain);
    equal(
        '...but not where they read as a name',
        await each(['move mark price to france', 'What did Price buy?', "Where is May Every's parcel?", "Which items are in Grace's order?"]),
        ['move <name_1> to france', 'What did <name_1> buy?', "Where is <name_1>'s parcel?", "Which items are in <name_1>'s order?"],
    );
    equal('a name shared by hundreds of rows does not hide the others', await sent('Did John or Grace Okoro or Olu pay?'), 'Did <name_1> or <name_2> or <name_3> pay?');
    equal(
        'a column the user masks counts, one they show does not',
        [
            await sent('Orders from Blue Kite', { choices: { 'customers.company': 'mask' } }),
            await sent('Orders from Blue Kite'),
            await sent('Orders from Grace Okoro', { choices: { 'customers.name': 'show' } }),
        ],
        ['Orders from <value_1>', 'Orders from Blue Kite', 'Orders from Grace Okoro'],
    );

    const guess = stubNames(['Zainab Musa', "Grace Okoro's", 'Olu Adeyemi']);
    equal(
        'the name finder covers who the database does not know, and gives way where it does',
        await each(['Add Zainab Musa, referred by Grace Okoro', "Copy Grace Okoro's plan to Zainab Musa", 'what did Olu Adeyemi sell'], { findNames: guess }),
        ['Add <name_1>, referred by <name_2>', "Copy <name_1>'s plan to <name_2>", 'what did <name_1> <name_2> sell'],
    );

    const hasty = stubNames(['undo that', 'undo grace', 'same for germany', 'delete them', 'pro', 'April Jones', 'april jones', 'will', 'Undo', 'plan', 'rose carter', 'Will Smith', 'april', 'Rose']);
    equal(
        'everyday words the name finder takes for names stay in the question',
        await each(['undo that', 'same for germany please', 'ok delete them', 'is he on the pro plan', 'what will april look like', 'Undo it'], { findNames: hasty }),
        ['undo that', 'same for germany please', 'ok delete them', 'is he on the pro plan', 'what will april look like', 'Undo it'],
    );
    equal(
        '...and names made of them do not',
        await each(['undo grace', 'add April Jones', 'add april jones', 'is rose carter on it', 'and Will Smith?', 'what did Rose buy'], { findNames: hasty }),
        ['undo <name_1>', 'add <name_1>', 'add <name_1>', 'is <name_1> on it', 'and <name_1>?', 'what did <name_1> buy'],
    );
    const words = { looked: false, schemaWords: wordsInSchema(schema) };
    equal('without the database to ask, only chat words and those of the schema are let through', [
        withoutEveryday('undo that', [{ start: 0, end: 9, kind: 'name' }], words).length,
        withoutEveryday('redo country', [{ start: 0, end: 12, kind: 'name' }], words).length,
        withoutEveryday('a rose', [{ start: 2, end: 6, kind: 'name' }], words).length,
    ], [0, 0, 1]);

    ran.length = 0;
    await sent("'; DROP TABLE customers; -- Amina O'Hara% \\' x");
    check('the check only reads, one statement at a time, whatever the question says', ran.length > 0 && ran.every((sql) => splitStatements(sql, 'sqlite').length === 1 && classifyStatement(sql, 'sqlite').kind === 'read'), ran[0]);
    equal(
        'names and values are quoted for each dialect',
        [lookupSql({ table: 'my "t"', name: 'na`me', kind: 'username' }, ["o'b"], [], 'mysql'), lookupSql({ table: 'my "t"', name: 'name', kind: 'username' }, ["o'b"], [], 'postgres')],
        [
            "SELECT DISTINCT CAST(`na``me` AS CHAR) FROM `my \"t\"` WHERE LOWER(CAST(`na``me` AS CHAR)) IN ('o''b') LIMIT 200",
            `SELECT DISTINCT CAST("name" AS TEXT) FROM "my ""t""" WHERE LOWER(CAST("name" AS TEXT)) IN ('o''b') LIMIT 200`,
        ],
    );

    equal(
        '...and where a person is asked for',
        [personSql({ table: 'a"b' }, ['first', 'last'], ["o'b", 'x'], 'postgres'), personSql({ table: 't' }, ['a', 'b'], ['x', 'y\\'], 'mysql')],
        [
            `SELECT 1 FROM "a""b" WHERE LOWER(CAST("first" AS TEXT)) IN ('o''b') AND LOWER(CAST("last" AS TEXT)) IN ('x') LIMIT 2`,
            "SELECT 1 FROM `t` WHERE LOWER(CAST(`a` AS CHAR)) IN ('x') AND LOWER(CAST(`b` AS CHAR)) IN ('y\\\\') LIMIT 2",
        ],
    );

    const slow = await ask('Orders from Grace Okoro', { read: () => new Promise(() => undefined), budgetMs: 20 });
    const refused = await ask('Orders from Grace and Olu', {
        read: (sql, maxRows, signal) => (sql.includes('customers') ? Promise.reject(new Error('permission denied')) : read(sql, maxRows, signal)),
    });
    equal(
        'a database too slow to ask, or that refuses, is reported',
        [slow.session.valuesChecked, refused.session.valuesChecked, refused.sent, lower.session.valuesChecked],
        [false, false, 'Orders from Grace and <name_1>', true],
    );
    equal(
        '...in the line under the answer',
        maskedLine({ masked: 0, counts: {}, namesChecked: true, valuesChecked: false }),
        'Your question was not compared with every private column: the database took too long or refused.',
    );
    db.close();
}

definitionChecks();
sharePasswordChecks();
sqlFileChecks();
void privacyChecks()
    .then(() => privacyServerChecks(check))
    .then(() => askStarChecks(check, equal))
    .then(sampleChecks)
    .then(saveCopyChecks)
    .then(triggerChecks)
    .then(sqliteStatementChecks)
    .then(auditAuthorChecks)
    .then(suggesterChecks)
    .then(runnerChecks)
    .then(mysqlClientChecks)
    .then(() => mysqlTextChecks(check, equal))
    .then(() => pgTypeChecks(check, equal))
    .then(() => dialectChecks(check))
    .then(() => structureChecks(check))
    .then(() => sampleGuideChecks(check, equal))
    .then(() => scriptCallChecks(check, equal))
    .then(() => largeUndoChecks(check))
    .then(async () => {
        const { EVAL_POSTGRES_URL: postgres, EVAL_MYSQL_URL: mysql } = process.env;
        if (postgres) await scriptServerChecks(check, 'postgres', () => openPostgresForTests(postgres));
        if (mysql) await scriptServerChecks(check, 'mysql', () => openMySqlForTests(mysql));
    })
    .catch((error: unknown) => {
        failures++;
        process.stdout.write(`  FAIL the suggester checks threw, ${String(error)}\n`);
    })
    .then(() => {
        process.stdout.write('\n');
        process.stdout.write(failures === 0 ? 'self-test passed\n' : `self-test FAILED (${failures})\n`);
        process.exitCode = failures === 0 ? 0 : 1;
    });
