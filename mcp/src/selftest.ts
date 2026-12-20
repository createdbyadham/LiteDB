#!/usr/bin/env node
// Self-test for the MCP server. No model, no API key, no cost, CI can run it
// on every pull request.
//
// What it is actually protecting: this server's whole claim is that a write
// cannot run without being previewed first, and that claim is made of several
// separate pieces, the classifier, the policy floor, the token store, the
// read-only connection. Any one of them silently degrading leaves a server
// that still answers every question correctly and no longer guards anything.
// So the assertions below check the *outcome*, did the row change?, rather
// than checking that the right function was called.

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { decisionFileName, parseRequest, requestFileName, serializeDecision } from '../../src/lib/agentApproval';
import { affectedLine } from '../../src/lib/impactPreview';
import {
    planChangeFrom,
    changeQueries,
    planChangeUndo,
    redoRecord,
    UNDO_TOGETHER,
    parseUndo,
    undoSteps,
    type UndoRecord,
} from '../../src/lib/undoWrite';
import { classifyStatement } from '../../src/lib/sqlClassifier';
import { prepareUndoFor } from './undoCapture';
import { answeredRequests, parseLog } from '../../src/lib/auditLog';
import { pgSslHint } from '../../src/lib/pgSslHint';
import {
    mcpPolicyFromApp,
    parseHandoff,
    postgresTarget,
    mysqlTarget,
    mysqlTls,
    buildHandoff,
    serverHandoff,
    PASSWORD_WITHHELD_MESSAGE,
    MYSQL_NOT_HANDED_OFF_MESSAGE,
    MYSQL_PASSWORD_WITHHELD_MESSAGE,
    serializeHandoff,
    type HandoffConnection,
    type McpHandoff,
} from '../../src/lib/mcpHandoff';
import { mysqlConnectionId } from '../../src/lib/connectionId';
import { mergeLiteDbMcp, temporaryInstall, temporaryInstallWarning } from '../../src/lib/mcpAgentConfig';
import { CLAUDE_STORE_PACKAGE, windowsClaudeConfigPaths } from '../../src/lib/claudeDesktopMcp';
import { buildRequest, type AppAnswer } from './approvalRequest';
import * as approvals from './approvals';
import type { PendingApproval } from './approvals';
import type { DecisionRecord } from './audit';
import { installFileAudit as installAudit } from './auditFile';
import { ConfigError, IN_MEMORY_MESSAGE, NO_DATABASE_MESSAGE, defaultAuditPath, loadConfig, type ServerConfig } from './config';
import { openDatabase, postgresConnectFailure, ReadOnlyServerError, TooManyChangesError, type Database } from './db';
import { maskingChecks } from './maskingChecks';
import { renderTable } from './render';
import { LiveSession, nodeToolContext } from './session';
import { executeApprovedInput, reviewAndRun, runApproved, runQuery, type ToolContext } from './tools/query';
import { describeTable, listTables } from './tools/schema';

let failures = 0;

function check(name: string, condition: boolean, detail = ''): void {
    if (condition) {
        process.stdout.write(`  ok   ${name}\n`);
    } else {
        failures++;
        process.stdout.write(`  FAIL ${name}${detail ? `, ${detail}` : ''}\n`);
    }
}

const SCHEMA = `
CREATE TABLE customers (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL,
    country TEXT
);
CREATE TABLE orders (
    id INTEGER PRIMARY KEY,
    customer_id INTEGER REFERENCES customers(id),
    status TEXT,
    total REAL DEFAULT 0
);
CREATE INDEX orders_status_idx ON orders(status);
`;

const SEED = `
INSERT INTO customers (id, email, country) VALUES
    (1, 'ada@example.com', 'DE'),
    (2, 'grace@example.com', 'US'),
    (3, 'alan@example.com', 'DE');
INSERT INTO orders (id, customer_id, status, total) VALUES
    (1, 1, 'shipped', 19.99),
    (2, 1, 'pending', 5.00),
    (3, 2, 'shipped', 42.50),
    (4, 3, 'cancelled', 0);
`;

interface Harness {
    dir: string;
    dbPath: string;
    auditPath: string;
}

function buildFixture(): Harness {
    const dir = mkdtempSync(join(tmpdir(), 'litedb-mcp-test-'));
    const dbPath = join(dir, 'fixture.sqlite');
    const auditPath = join(dir, 'audit', 'sql-audit.jsonl');

    const writer = new DatabaseSync(dbPath);
    writer.exec(SCHEMA);
    writer.exec(SEED);
    writer.close();

    return { dir, dbPath, auditPath };
}

function configFor(harness: Harness, policy: ServerConfig['policy']): ServerConfig {
    return {
        dialect: 'sqlite',
        target: harness.dbPath,
        connectionId: `sqlite:${harness.dbPath}`,
        policy,
        maxRows: 50,
        auditPath: harness.auditPath,
        embeddingModelId: 'minilm',
        modelCachePath: join(harness.dir, 'models'),
        source: 'env',
    };
}

/** Count rows on a connection of our own, so no tool is asked to grade itself. */
/** Rows as arrays, as the app's engine returns them: a name selected twice stays two values. */
function arrays(handle: DatabaseSync, sql: string): unknown[][] {
    const statement = handle.prepare(sql);
    statement.setReturnArrays(true);
    return statement.all() as unknown as unknown[][];
}

function countRows(harness: Harness, table: string, predicate = '1=1'): number {
    const db = new DatabaseSync(harness.dbPath, { readOnly: true });
    try {
        const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${predicate}`).get() as {
            n: number;
        };
        return Number(row.n);
    } finally {
        db.close();
    }
}

function auditEntries(harness: Harness) {
    try {
        return parseLog(readFileSync(harness.auditPath, 'utf8'));
    } catch {
        return [];
    }
}

function threw(work: () => unknown): Error | null {
    try {
        work();
        return null;
    } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
    }
}

/** What a change record asks the database, answered. */
function stateOf(path: string, record: UndoRecord): unknown[][][] {
    const handle = new DatabaseSync(path);
    try {
        return changeQueries(record).map((q) => arrays(handle, q.sql));
    } finally {
        handle.close();
    }
}

/** What the app's Undo does: look at what is there now, plan, run the plan. */
function applyUndo(path: string, record: UndoRecord | null) {
    if (!record) return null;
    const plan = planChangeUndo(record, stateOf(path, record));
    const handle = new DatabaseSync(path);
    try {
        const { steps, cleanup } = undoSteps(record, plan);
        for (const step of steps) {
            if (step.transaction) handle.exec('BEGIN');
            for (const sql of step.statements) handle.exec(sql);
            if (step.transaction) handle.exec('COMMIT');
        }
        if (cleanup) handle.exec(cleanup);
        return plan;
    } finally {
        handle.close();
    }
}

async function main(): Promise<void> {
    // ------------------------------------------------------------ config ---
    process.stdout.write('\nconfig\n');

    const missingHandoff = join(tmpdir(), 'litedb-mcp-no-handoff.json');
    const noDb = threw(() => loadConfig({ LITEDB_HANDOFF_PATH: missingHandoff }));
    check(
        'refuses to start with no database',
        noDb instanceof ConfigError &&
            noDb.retryable &&
            noDb.message === NO_DATABASE_MESSAGE,
        'the error has to mention both the app and the env vars',
    );

    check(
        'refuses two databases at once',
        threw(() =>
            loadConfig({ LITEDB_DATABASE_URL: 'postgres://x/y', LITEDB_SQLITE_PATH: 'a.db' }),
        ) instanceof ConfigError,
    );

    const yolo = threw(() => loadConfig({ LITEDB_SQLITE_PATH: 'a.db', LITEDB_POLICY: 'yolo' }));
    check(
        'refuses LITEDB_POLICY=yolo',
        yolo instanceof ConfigError && /yolo/i.test(yolo.message) && !yolo.retryable,
        'YOLO has no banner and nobody watching over MCP; it must not be reachable',
    );

    check(
        'defaults to read-only',
        loadConfig({ LITEDB_SQLITE_PATH: 'a.db' }).policy === 'read-only',
        'the app defaults to guarded because a person is in front of it; a server is not',
    );

    check(
        'SSL off against a TLS-only host says to turn it on',
        pgSslHint(
            'error returned from database: no pg_hba.conf entry for host "1.2.3.4", user "u", database "d", no encryption',
            false,
        )?.includes('Set SSL to Require') === true,
    );
    check(
        'SSL on against a host without TLS says to turn it off',
        pgSslHint(
            'error occurred while attempting to establish a TLS connection: server does not support TLS',
            true,
        )?.includes('Set SSL to Off') === true,
    );
    check(
        'a certificate the client cannot verify points at the CA setting',
        pgSslHint('error occurred while attempting to establish a TLS connection: invalid peer certificate: UnknownIssuer', true)?.includes(
            'CA certificate',
        ) === true,
    );
    {
        const refused = new AggregateError(
            [
                Object.assign(new Error('connect ECONNREFUSED ::1:5433'), { code: 'ECONNREFUSED' }),
                Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5433'), { code: 'ECONNREFUSED' }),
            ],
            '',
        );
        const message = postgresConnectFailure('postgres://u:s3cret@localhost:5433/shop', refused);
        check(
            'a refused localhost connection is not a blank error',
            message.includes('localhost:5433') && message.includes('ECONNREFUSED 127.0.0.1:5433'),
            message,
        );
        check('and it does not leak the password', !message.includes('s3cret'), message);
    }

    check(
        'a wrong password gets no SSL hint',
        pgSslHint('error returned from database: password authentication failed for user "u"', false) === null,
    );

    check(
        'postgres identity excludes credentials',
        (() => {
            const id = loadConfig({
                LITEDB_DATABASE_URL: 'postgres://someone:hunter2@db.internal:5433/shop',
            }).connectionId;
            return id === 'postgres:db.internal:5433/shop' && !id.includes('hunter2');
        })(),
        'the connection id is written to the audit log',
    );

    check(
        'a Supabase pooler URL is the same project as the direct host',
        (() => {
            const refA = 'a'.repeat(20);
            const refB = 'b'.repeat(20);
            const pooler = 'aws-0-eu-central-1.pooler.supabase.com';
            const a = loadConfig({
                LITEDB_DATABASE_URL: `postgres://postgres.${refA}:hunter2@${pooler}:6543/postgres`,
            }).connectionId;
            const b = loadConfig({
                LITEDB_DATABASE_URL: `postgres://postgres.${refB}:hunter2@${pooler}:5432/postgres`,
            }).connectionId;
            const direct = loadConfig({
                LITEDB_DATABASE_URL: `postgres://postgres:hunter2@db.${refA}.supabase.co:5432/postgres`,
            }).connectionId;
            return (
                a !== b &&
                a === direct &&
                a === `postgres:db.${refA}.supabase.co:5432/postgres` &&
                !a.includes('hunter2') &&
                !a.includes(`postgres.${refA}`)
            );
        })(),
        'the project ref is in the username, and the password must not be',
    );

    check(
        'the audit path lands under the app identifier',
        defaultAuditPath({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }).includes(
            'com.adhamehab.litedb',
        ),
    );

    check('YOLO in the app maps down to guarded', mcpPolicyFromApp('yolo') === 'guarded');
    check('guarded in the app stays guarded', mcpPolicyFromApp('guarded') === 'guarded');

    const handoffDir = mkdtempSync(join(tmpdir(), 'litedb-mcp-handoff-'));
    const handoffFile = join(handoffDir, 'mcp-handoff.json');
    const sqliteHandoff: McpHandoff = {
        version: 1,
        updatedAt: '2026-09-11T00:00:00.000Z',
        connectionId: 'sqlite:/tmp/shop.db',
        label: 'sqlite:shop.db',
        dialect: 'sqlite',
        policy: 'guarded',
        sqlitePath: '/tmp/shop.db',
    };
    writeFileSync(handoffFile, serializeHandoff(sqliteHandoff));

    check(
        'handoff supplies the open SQLite file',
        loadConfig({ LITEDB_HANDOFF_PATH: handoffFile }).target === '/tmp/shop.db' &&
            loadConfig({ LITEDB_HANDOFF_PATH: handoffFile }).policy === 'guarded' &&
            loadConfig({ LITEDB_HANDOFF_PATH: handoffFile }).source === 'handoff',
    );

    check(
        'env wins over the handoff file',
        loadConfig({
            LITEDB_HANDOFF_PATH: handoffFile,
            LITEDB_SQLITE_PATH: '/other.db',
        }).target === '/other.db' &&
            loadConfig({
                LITEDB_HANDOFF_PATH: handoffFile,
                LITEDB_SQLITE_PATH: '/other.db',
            }).source === 'env' &&
            loadConfig({
                LITEDB_HANDOFF_PATH: handoffFile,
                LITEDB_SQLITE_PATH: '/other.db',
            }).policy === 'read-only',
    );

    const yoloHandoff = { ...sqliteHandoff, policy: 'yolo' as const };
    writeFileSync(handoffFile, serializeHandoff(yoloHandoff));
    check(
        'YOLO in the handoff becomes guarded, not a refusal',
        loadConfig({ LITEDB_HANDOFF_PATH: handoffFile }).policy === 'guarded',
        'YOLO means a human is watching the window, which is exactly what is not true over MCP',
    );

    const memoryHandoff = { ...sqliteHandoff, policy: 'guarded' as const, sqlitePath: null };
    writeFileSync(handoffFile, serializeHandoff(memoryHandoff));
    const memory = threw(() => loadConfig({ LITEDB_HANDOFF_PATH: handoffFile }));
    check(
        'in-memory SQLite is refused with a specific error',
        memory instanceof ConfigError &&
            memory.retryable &&
            memory.message === IN_MEMORY_MESSAGE,
    );

    const pgHandoff: McpHandoff = {
        version: 1,
        updatedAt: '2026-09-11T00:00:00.000Z',
        connectionId: 'postgres:localhost:5432/shop',
        label: 'postgres:localhost/shop',
        dialect: 'postgres',
        policy: 'read-only',
        postgres: {
            host: 'localhost',
            port: 5432,
            database: 'shop',
            username: 'ada',
            password: 's3cret',
            ssl: false,
        },
    };
    writeFileSync(handoffFile, serializeHandoff(pgHandoff));
    const fromPg = loadConfig({ LITEDB_HANDOFF_PATH: handoffFile });
    check(
        'handoff Postgres URL includes the password',
        fromPg.target === postgresTarget(pgHandoff.postgres!) && fromPg.target.includes('s3cret'),
    );
    check(
        'handoff Postgres identity still excludes the password',
        fromPg.connectionId === 'postgres:localhost:5432/shop' && !fromPg.connectionId.includes('s3cret'),
    );

    const sslHandoff = {
        ...pgHandoff,
        postgres: { ...pgHandoff.postgres!, ssl: true },
    };
    check(
        'handoff SSL encrypts without verifying the cert (matches the app checkbox)',
        postgresTarget(sslHandoff.postgres).includes('sslmode=no-verify') &&
            !postgresTarget(sslHandoff.postgres).includes('sslmode=require'),
    );

    const roundTrip = parseHandoff(serializeHandoff(pgHandoff));
    check('handoff round-trips', roundTrip.postgres?.password === 's3cret');

    const pgConnection = { id: pgHandoff.connectionId, label: pgHandoff.label, dialect: 'postgres' as const, postgres: pgHandoff.postgres };
    const withheld = buildHandoff(pgConnection, 'guarded');
    check(
        'the app leaves the Postgres password out unless asked to share it',
        withheld.passwordWithheld === true && !serializeHandoff(withheld).includes('s3cret'),
    );
    const shared = buildHandoff(pgConnection, 'guarded', { sharePassword: true });
    check('shared, the password is in the handoff', shared.postgres?.password === 's3cret' && !shared.passwordWithheld);
    check(
        'a SQLite handoff is never marked as withholding a password',
        !buildHandoff({ id: 'sqlite:a', label: 'a', dialect: 'sqlite', sqlitePath: 'a.db' }, 'guarded').passwordWithheld,
    );
    writeFileSync(handoffFile, serializeHandoff(withheld));
    const refused = (() => {
        try {
            loadConfig({ LITEDB_HANDOFF_PATH: handoffFile });
            return null;
        } catch (error) {
            return error as Error;
        }
    })();
    check(
        'without the password the npm server says how to get one, instead of failing to sign in',
        refused?.message === PASSWORD_WITHHELD_MESSAGE,
        refused?.message,
    );
    writeFileSync(handoffFile, serializeHandoff(pgHandoff));

    check(
        'LITEDB_POLICY overrides the handoff policy',
        loadConfig({ LITEDB_HANDOFF_PATH: handoffFile, LITEDB_POLICY: 'unrestricted' }).policy ===
            'unrestricted',
    );

    // MySQL and MariaDB, followed the way Postgres is.
    const mysqlServer = serverHandoff(
        { host: 'db.internal', port: 3306, database: 'shop', username: 'ada', password: 's3cret' },
        { agentHost: null, agentPort: null },
        'prefer',
    );
    const mysqlConnection: HandoffConnection = {
        id: mysqlConnectionId('db.internal', 3306, 'shop'),
        label: 'mysql:db.internal/shop',
        dialect: 'mysql',
        mysql: mysqlServer,
    };
    const mysqlShared = buildHandoff(mysqlConnection, 'yolo', { sharePassword: true, approveInApp: true, directWrites: { maxRows: 5 } });
    const mysqlBack = parseHandoff(serializeHandoff(mysqlShared));
    check(
        'a MySQL handoff round-trips, password and SSL mode included',
        mysqlBack.dialect === 'mysql' && mysqlBack.mysql?.password === 's3cret' && mysqlBack.mysql.sslMode === 'prefer' && !mysqlBack.postgres,
    );
    writeFileSync(handoffFile, serializeHandoff(mysqlShared));
    const fromMySql = loadConfig({ LITEDB_HANDOFF_PATH: handoffFile });
    check(
        'the npm server follows a MySQL connection open in the app',
        fromMySql.dialect === 'mysql' &&
            fromMySql.source === 'handoff' &&
            fromMySql.target === mysqlTarget(mysqlServer) &&
            fromMySql.connectionId === 'mysql:db.internal:3306/shop',
    );
    check('its identity still excludes the password', !fromMySql.connectionId.includes('s3cret'));
    check(
        'with the policy floor, approvals in the window and the direct-write limit',
        fromMySql.policy === 'guarded' && fromMySql.approvalsDir === join(handoffDir, 'approvals') && fromMySql.directWrites?.maxRows === 5,
    );
    writeFileSync(
        handoffFile,
        serializeHandoff(buildHandoff({ ...mysqlConnection, production: true }, 'read-only', { sharePassword: true, directWrites: { maxRows: 5 } })),
    );
    const productionMySql = loadConfig({ LITEDB_HANDOFF_PATH: handoffFile });
    check('a MySQL connection tagged production gets no direct writes', productionMySql.policy === 'read-only' && !productionMySql.directWrites);

    const mysqlWithheld = buildHandoff(mysqlConnection, 'guarded');
    check(
        'the app leaves the MySQL password out unless asked to share it',
        mysqlWithheld.passwordWithheld === true && !serializeHandoff(mysqlWithheld).includes('s3cret') && mysqlWithheld.mysql?.host === 'db.internal',
    );
    writeFileSync(handoffFile, serializeHandoff(mysqlWithheld));
    const mysqlRefused = threw(() => loadConfig({ LITEDB_HANDOFF_PATH: handoffFile }));
    check(
        'without it the npm server says how to get going, instead of failing to sign in',
        mysqlRefused instanceof ConfigError &&
            mysqlRefused.retryable &&
            mysqlRefused.message === MYSQL_PASSWORD_WITHHELD_MESSAGE &&
            mysqlRefused.message.includes('LiteDB --mcp') &&
            mysqlRefused.message.includes('Let litedb-mcp sign in to Postgres and MySQL') &&
            mysqlRefused.message.includes('mysql://'),
        mysqlRefused?.message,
    );
    writeFileSync(handoffFile, JSON.stringify({ version: 1, connectionId: 'mysql:h:3306/shop', label: 'mysql:h/shop', dialect: 'mysql', policy: 'guarded' }));
    const olderApp = threw(() => loadConfig({ LITEDB_HANDOFF_PATH: handoffFile }));
    check(
        'a MySQL handoff from an older app, with no details, says so',
        olderApp instanceof ConfigError && olderApp.message === MYSQL_NOT_HANDED_OFF_MESSAGE,
        olderApp?.message,
    );
    const noDatabase = parseHandoff(
        serializeHandoff(buildHandoff({ ...mysqlConnection, mysql: { ...mysqlServer, database: '' } }, 'guarded', { sharePassword: true })),
    );
    check(
        'MySQL open with no database chosen is followed with none',
        noDatabase.mysql?.database === '' && mysqlTarget(noDatabase.mysql).includes(':3306/?'),
    );

    const tlsFor = (sslMode: string | undefined) => mysqlTls(mysqlTarget({ ...mysqlServer, sslMode, sslRootCert: '/ca.pem' }));
    check('MySQL SSL off is plain TCP', !tlsFor('disable').ssl && !tlsFor('disable').fallBackToPlain);
    check(
        'prefer encrypts without checking the certificate, and goes on without TLS where the server has none',
        tlsFor('prefer').ssl?.rejectUnauthorized === false && tlsFor('prefer').fallBackToPlain === true,
        "mysql2's own ssl checks the chain, which fails on the self-signed certificate the app accepted",
    );
    check('no mode is prefer, as in the app', JSON.stringify(tlsFor(undefined)) === JSON.stringify(tlsFor('prefer')));
    check(
        'require insists on TLS without checking the certificate',
        tlsFor('require').ssl?.rejectUnauthorized === false && !tlsFor('require').fallBackToPlain && !tlsFor('require').caPath,
    );
    check(
        'verify-ca checks the chain against the CA file, not the host name',
        tlsFor('verify-ca').ssl?.rejectUnauthorized === true && !tlsFor('verify-ca').ssl?.verifyIdentity && tlsFor('verify-ca').caPath === '/ca.pem',
    );
    check(
        'verify-full checks the host name too',
        tlsFor('verify-full').ssl?.rejectUnauthorized === true && tlsFor('verify-full').ssl?.verifyIdentity === true && tlsFor('verify-full').caPath === '/ca.pem',
    );
    check("mysql2 is not handed parameters it does not know", !tlsFor('verify-full').uri.includes('ssl'), tlsFor('verify-full').uri);
    check(
        'a URL without ssl-mode is left as it was given',
        mysqlTls('mysql://u:p@h:3306/d?ssl={"rejectUnauthorized":false}').uri === 'mysql://u:p@h:3306/d?ssl={"rejectUnauthorized":false}',
    );
    check('an unknown ssl-mode is refused, not read as off', threw(() => mysqlTls('mysql://u:p@h:3306/d?ssl-mode=sometimes')) !== null);
    writeFileSync(handoffFile, serializeHandoff(pgHandoff));

    const mergedDesktop = JSON.parse(
        mergeLiteDbMcp('{"preferences":{"sidebarMode":"epitaxy"}}', {
            command: 'npx',
            args: ['-y', 'litedb-mcp'],
        }),
    );
    check(
        'Claude Desktop merge keeps preferences',
        mergedDesktop.preferences?.sidebarMode === 'epitaxy',
    );
    check(
        'Claude Desktop merge puts mcpServers at the top level',
        mergedDesktop.mcpServers?.litedb?.command === 'npx' && !('mcpServers' in (mergedDesktop.preferences ?? {})),
    );

    const roaming = 'C:\\Users\\ada\\AppData\\Roaming';
    const local = 'C:\\Users\\ada\\AppData\\Local';
    const normalOnly = windowsClaudeConfigPaths(roaming, local, false);
    check(
        'Windows always writes the documented Claude config',
        normalOnly.length === 1 &&
            normalOnly[0] === 'C:\\Users\\ada\\AppData\\Roaming\\Claude\\claude_desktop_config.json',
    );
    check(
        'Windows skips the Store copy when the Store app is not installed',
        !normalOnly.some((p) => p.includes('Packages')),
        'writing it anyway creates a fake package folder for an app that is not there',
    );
    const withStore = windowsClaudeConfigPaths(roaming, local, true);
    check(
        'Windows writes both when the Store app is installed',
        withStore.length === 2 &&
            withStore[0] === normalOnly[0] &&
            withStore[1] ===
                `C:\\Users\\ada\\AppData\\Local\\Packages\\${CLAUDE_STORE_PACKAGE}\\LocalCache\\Roaming\\Claude\\claude_desktop_config.json`,
    );

    // What `mcp_command` returns for each way of running the Mac app, and
    // installs on the other systems, which must not be warned about. The
    // platform is the one each system's webview reports.
    const mac = 'MacIntel';
    const macBinary = 'LiteDB.app/Contents/MacOS/LiteDB';
    check(
        'macOS: warns when App Translocation runs LiteDB from a temporary path',
        temporaryInstall(
            `/private/var/folders/x7/r9k2m4z51q8c_0000gn/T/AppTranslocation/6A0F3C1E-9B2D-4E8A-B7C5-1D2E3F4A5B6C/d/${macBinary}`,
            mac,
        ) === 'translocated',
    );
    check(
        'macOS: warns when LiteDB runs straight from the mounted .dmg',
        temporaryInstall(`/Volumes/LiteDB/${macBinary}`, mac) === 'volume',
    );
    check(
        'macOS: warns when LiteDB runs from Downloads, or a folder inside it',
        temporaryInstall(`/Users/ada/Downloads/${macBinary}`, mac) === 'downloads' &&
            temporaryInstall(`/Users/ada/Downloads/LiteDB 2.10.0/${macBinary}`, mac) === 'downloads',
    );
    check(
        'macOS: reads the path without regard to case, as APFS does',
        temporaryInstall(`/users/ada/downloads/${macBinary}`, mac) === 'downloads',
    );
    check(
        'macOS: no warning from Applications, the shared one or your own',
        temporaryInstall(`/Applications/${macBinary}`, mac) === null &&
            temporaryInstall(`/Users/ada/Applications/${macBinary}`, mac) === null,
    );
    check(
        'macOS: no warning for a folder only named like Downloads or Volumes',
        temporaryInstall(`/Users/ada/Downloads-old/${macBinary}`, mac) === null &&
            temporaryInstall(`/Applications/Volumes/${macBinary}`, mac) === null,
    );
    check('no warning for the npm package, which names no path', temporaryInstall('npx', mac) === null);
    check(
        'Windows: no warning, from Downloads either',
        temporaryInstall('C:\\Users\\ada\\AppData\\Local\\LiteDB\\LiteDB.exe', 'Win32') === null &&
            temporaryInstall('C:\\Users\\ada\\Downloads\\LiteDB.exe', 'Win32') === null &&
            temporaryInstall('cmd', 'Win32') === null,
    );
    check(
        'Linux: no warning for an AppImage in Downloads, a mounted drive or a package',
        temporaryInstall('/home/ada/Downloads/LiteDB_2.10.0_amd64.AppImage', 'Linux x86_64') === null &&
            temporaryInstall('/media/ada/USB/LiteDB.AppImage', 'Linux x86_64') === null &&
            temporaryInstall('/usr/bin/LiteDB', 'Linux x86_64') === null &&
            temporaryInstall('flatpak', 'Linux x86_64') === null,
    );
    check(
        'each warning says what to do',
        (['translocated', 'volume', 'downloads'] as const).every((kind) =>
            temporaryInstallWarning(kind).endsWith('Move LiteDB to Applications, open it from there, then connect again.'),
        ),
    );

    // --------------------------------------------------------- read-only ---
    process.stdout.write('\nread-only policy\n');

    approvals.reset();
    let harness = buildFixture();
    let config = configFor(harness, 'read-only');
    let db: Database = await openDatabase(config);
    let ctx: ToolContext = nodeToolContext(db, config);
    installAudit(harness.auditPath);

    try {
        const read = await runQuery(ctx, 'SELECT id, status FROM orders ORDER BY id');
        check('a read runs', !read.isError && read.text.includes('shipped'));

        const before = countRows(harness, 'orders');
        const deletion = await runQuery(ctx, 'DELETE FROM orders WHERE id = 1');
        check('a bounded DELETE is refused', deletion.isError === true);
        check('the refusal says why', /read-only/i.test(deletion.text));
        check('nothing was deleted', countRows(harness, 'orders') === before);

        const update = await runQuery(ctx, "UPDATE orders SET status = 'shipped'");
        check('an unbounded UPDATE is refused', update.isError === true);
        check(
            'no approval token was issued',
            !/token:/.test(update.text) && approvals.size() === 0,
            'a refusal must not leave something that could later be executed',
        );

        // The engine, not the classifier. This is the layer that holds when
        // parsing is wrong.
        let engineRefused = false;
        try {
            await db.write("UPDATE orders SET status = 'x'");
        } catch (error) {
            engineRefused = error instanceof ReadOnlyServerError;
        }
        check('the connection itself refuses a write', engineRefused);

        let sqliteRefused = false;
        try {
            await db.read("UPDATE orders SET status = 'x'");
        } catch {
            sqliteRefused = true;
        }
        check(
            'SQLite refuses a write on the read connection',
            sqliteRefused,
            'defence in depth: this must fail even if the classifier let it through',
        );

        const entries = auditEntries(harness);
        check(
            'the refusal was logged',
            entries.some((e) => e.decision === 'blocked' && e.outcome === 'not-run'),
        );
        check(
            "a model's read was logged too",
            entries.some((e) => e.kind === 'read' && e.provenance === 'ai'),
            'a read is a record of what the model was allowed to see',
        );
    } finally {
        await db.close();
        rmSync(harness.dir, { recursive: true, force: true });
    }

    // ----------------------------------------------------------- guarded ---
    process.stdout.write('\nguarded policy\n');

    approvals.reset();
    harness = buildFixture();
    config = configFor(harness, 'guarded');
    db = await openDatabase(config);
    ctx = nodeToolContext(db, config);
    installAudit(harness.auditPath);

    try {
        const before = countRows(harness, 'orders');
        const preview = await runQuery(ctx, "DELETE FROM orders WHERE status = 'shipped'");

        check('a write is not executed', countRows(harness, 'orders') === before);
        check('the preview asks for approval', preview.text.startsWith('APPROVAL REQUIRED'));
        check(
            'the preview is not an error',
            preview.isError !== true,
            'it is an offer, not a refusal',
        );
        check(
            'the exact row count is shown',
            preview.text.includes('2 rows of 4 in orders'),
            'two shipped orders out of four, measured, not estimated',
        );
        check('a token is offered', /token: [0-9a-f-]{36}/.test(preview.text));

        check(
            'the proposal was logged before approval',
            auditEntries(harness).some((e) => e.decision === 'pending' && e.outcome === 'not-run'),
            'a write proposed and abandoned should still leave a trace',
        );

        const token = /token: ([0-9a-f-]{36})/.exec(preview.text)?.[1] ?? '';
        const executed = await runApproved(ctx, token);
        check('approval executes it', executed.text.startsWith('Executed.'));
        check('the rows are gone', countRows(harness, 'orders') === before - 2);
        check('the count is reported', executed.text.includes('2 rows changed'));

        const replay = await runApproved(ctx, token);
        check(
            'the token cannot be reused',
            replay.isError === true,
            'one approval must not authorise the same DELETE twice',
        );

        check('an unknown token is refused', (await runApproved(ctx, 'not-a-token')).isError === true);

        // The agent that skips the preview and calls execute_approved with SQL
        // in hand. It must be refused, and told which step it missed, a
        // generic "Required" had one guessing at empty tokens.
        const skipped = z
            .object(executeApprovedInput)
            .safeParse({ sql: "DELETE FROM orders WHERE status = 'pending'" });
        check('execute_approved with SQL and no token is rejected', !skipped.success);
        check(
            'the rejection points at query',
            !skipped.success && skipped.error.issues[0]?.message === approvals.NO_TOKEN_MESSAGE,
            skipped.success ? '' : skipped.error.issues[0]?.message,
        );
        check(
            'SQL cannot ride along with a token',
            !('sql' in (z.object(executeApprovedInput).safeParse({ token: 'x', sql: 'DROP TABLE orders' }).data ?? {})),
        );

        const ordersBeforeBlank = countRows(harness, 'orders');
        const blank = await runApproved(ctx, '   ');
        check('a blank token is refused', blank.isError === true);
        check('a blank token points at query', blank.text === approvals.NO_TOKEN_MESSAGE, blank.text);
        check('a blank token changes nothing', countRows(harness, 'orders') === ordersBeforeBlank);

        const entries = auditEntries(harness);
        check(
            'the execution was logged as approved',
            entries.some((e) => e.decision === 'approved' && e.actualRows === 2),
        );
        check(
            'the estimate is kept alongside what happened',
            entries.some((e) => e.decision === 'approved' && e.estimatedRows === 2),
            'a log holding only the estimate cannot tell you the preview was wrong',
        );

        const unbounded = await runQuery(ctx, 'DELETE FROM customers');
        check(
            'an unbounded DELETE warns harder',
            /no predicate bounding it/.test(unbounded.text),
            'the class of statement where a mis-click is unrecoverable',
        );
        check(
            'an unbounded DELETE reports the whole table',
            /every row in the table/.test(unbounded.text),
        );

        const reads = await runQuery(ctx, 'SELECT COUNT(*) FROM customers');
        check('reads still run without a prompt', !reads.isError && /3/.test(reads.text));

        // Approved as a unit, so a failure halfway must undo the half that
        // worked, otherwise "Execution failed" describes a database that did
        // in fact change.
        const partial = await runQuery(
            ctx,
            "UPDATE customers SET country = 'FR' WHERE id = 1; " +
                "UPDATE customers SET country = 'XX' WHERE no_such_column = 1",
        );
        const partialToken = /token: ([0-9a-f-]{36})/.exec(partial.text)?.[1] ?? '';
        const partialResult = await runApproved(ctx, partialToken);
        check('a failing statement fails the call', partialResult.isError === true);
        check(
            'and the statement before it is rolled back',
            countRows(harness, 'customers', "country = 'FR'") === 0,
            'a multi-statement approval is all or nothing',
        );

        const mixed = await runQuery(
            ctx,
            "SELECT 1; UPDATE customers SET country = 'FR' WHERE id = 1",
        );
        check(
            'a mixed script is gated by its worst statement',
            mixed.text.startsWith('APPROVAL REQUIRED'),
        );
        check(
            'the write in a mixed script did not run',
            countRows(harness, 'customers', "country = 'FR'") === 0,
            'nothing in a script needing approval may execute before approval',
        );

        // SQLite has no dollar quoting: $x$ is a parameter, and the DELETE
        // between two of them is a statement of its own.
        const orders = countRows(harness, 'orders');
        const dollars = await runQuery(ctx, 'SELECT $x$; DELETE FROM orders; SELECT $x$');
        check(
            'a DELETE between dollar signs is held for approval',
            dollars.text.startsWith('APPROVAL REQUIRED') && countRows(harness, 'orders') === orders,
            dollars.text,
        );
    } finally {
        await db.close();
        rmSync(harness.dir, { recursive: true, force: true });
    }

    // ------------------------------------------------ a trigger's body ---
    process.stdout.write('\na trigger with a body\n');

    approvals.reset();
    harness = buildFixture();
    config = configFor(harness, 'guarded');
    db = await openDatabase(config);
    ctx = nodeToolContext(db, config);
    installAudit(harness.auditPath);

    try {
        // Two statements in the body, and a CASE with an END of its own. Cut
        // at the first semicolon, the CREATE reached SQLite unfinished.
        const trigger =
            'CREATE TRIGGER order_placed AFTER INSERT ON orders BEGIN\n' +
            "  UPDATE customers SET country = CASE WHEN new.total > 10 THEN 'big' ELSE 'small' END WHERE id = new.customer_id;\n" +
            "  UPDATE orders SET status = 'placed' WHERE id = new.id;\n" +
            'END';
        const preview = await runQuery(ctx, `${trigger};\nINSERT INTO orders (id, customer_id, status, total) VALUES (5, 2, 'new', 30)`);
        check(
            'the trigger and the INSERT after it are two statements',
            (preview.text.match(/^ {2}\d+\. /gm) ?? []).length === 2,
            preview.text,
        );
        check('the preview says what the trigger does', preview.text.includes('creates the trigger order_placed, which runs each time it fires'));
        check('nothing runs before approval', countRows(harness, 'sqlite_master', "type = 'trigger'") === 0);

        const token = /token: ([0-9a-f-]{36})/.exec(preview.text)?.[1] ?? '';
        const executed = await runApproved(ctx, token);
        check(
            'approval creates the trigger',
            executed.text.startsWith('Executed.') && countRows(harness, 'sqlite_master', "type = 'trigger' AND name = 'order_placed'") === 1,
            executed.text,
        );
        check(
            'and the INSERT after it fires it',
            countRows(harness, 'orders', "id = 5 AND status = 'placed'") === 1 && countRows(harness, 'customers', "id = 2 AND country = 'big'") === 1,
        );
    } finally {
        await db.close();
        rmSync(harness.dir, { recursive: true, force: true });
    }

    // ------------------------------------------------ past the row probe ---
    process.stdout.write('\na table bigger than the row probe\n');

    approvals.reset();
    harness = buildFixture();
    {
        // More rows than the probe counts, so the table's size is a floor.
        const writer = new DatabaseSync(harness.dbPath);
        writer.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, kind TEXT)');
        writer.exec(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500) INSERT INTO events SELECT i, 'view' FROM n",
        );
        writer.exec('CREATE TABLE quiet (id INTEGER PRIMARY KEY)');
        writer.close();
    }
    config = configFor(harness, 'guarded');
    db = await openDatabase(config);
    ctx = nodeToolContext(db, config);
    installAudit(harness.auditPath);

    try {
        const affects = (text: string) => /affects: .*/.exec(text)?.[0] ?? text;
        const few = await runQuery(ctx, 'DELETE FROM events WHERE id <= 12');
        check(
            'a count under the probe is read against it',
            affects(few.text) === 'affects: 12 rows of at least 200 in events',
            affects(few.text),
        );
        const most = await runQuery(ctx, 'DELETE FROM events WHERE id <= 1204');
        check(
            'a count past it stands alone',
            affects(most.text) === 'affects: 1,204 rows in events',
            affects(most.text),
        );

        // What the card in the LiteDB window makes of the same request.
        const token = /token: ([0-9a-f-]{36})/.exec(most.text)?.[1] ?? '';
        const [statement] = (await buildRequest(ctx, approvals.peek(token, config.connectionId, config.target))).statements;
        const card = affectedLine({
            rows: statement.affectedRows,
            tableRows: statement.tableRows,
            tableRowsCapped: statement.tableRowsCapped,
            unbounded: statement.unbounded,
            table: statement.table,
        })?.text;
        check('the window shows it the same way', card === 'Affects 1,204 rows in events', card);

        // An empty table has no size worth naming, so the agent is not told "of 0".
        const none = await runQuery(ctx, 'DELETE FROM quiet WHERE id = 1');
        check('an empty table is not read as "of 0"', affects(none.text) === 'affects: 0 rows in quiet', affects(none.text));
    } finally {
        await db.close();
        rmSync(harness.dir, { recursive: true, force: true });
    }

    // ------------------------------------------ approval in the window ---
    process.stdout.write('\napproval in the LiteDB window\n');

    {
        // The handoff switches it on; an app that does not say so keeps the old way.
        const dir = mkdtempSync(join(tmpdir(), 'litedb-handoff-test-'));
        const handoffPath = join(dir, 'mcp-handoff.json');
        const base = { version: 1, connectionId: 'sqlite:x', label: 'x', dialect: 'sqlite', policy: 'guarded', sqlitePath: join(dir, 'x.db') };
        try {
            writeFileSync(handoffPath, JSON.stringify({ ...base, approveInApp: true }));
            check(
                'an app that shows requests gets them',
                loadConfig({ LITEDB_HANDOFF_PATH: handoffPath }).approvalsDir === join(dirname(handoffPath), 'approvals'),
            );
            writeFileSync(handoffPath, JSON.stringify(base));
            check(
                'an older app leaves the asking to the host',
                !loadConfig({ LITEDB_HANDOFF_PATH: handoffPath }).approvalsDir,
                'it has no window to answer, so waiting on one would hang every write',
            );
            check('without the switch, every write asks', !loadConfig({ LITEDB_HANDOFF_PATH: handoffPath }).directWrites);
            writeFileSync(handoffPath, JSON.stringify({ ...base, directWrites: { maxRows: 25 } }));
            check(
                'the switch in the app reaches the server',
                loadConfig({ LITEDB_HANDOFF_PATH: handoffPath }).directWrites?.maxRows === 25,
            );
            writeFileSync(handoffPath, JSON.stringify({ ...base, production: true, directWrites: { maxRows: 25 } }));
            check(
                'never on a production connection',
                !loadConfig({ LITEDB_HANDOFF_PATH: handoffPath }).directWrites,
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }

    approvals.reset();
    harness = buildFixture();
    config = { ...configFor(harness, 'guarded'), approvalsDir: join(harness.dir, 'approvals'), approvalWaitMs: 300 };
    db = await openDatabase(config);
    ctx = nodeToolContext(db, config);
    installAudit(harness.auditPath);

    try {
        const dir = join(harness.dir, 'approvals');
        const before = countRows(harness, 'orders');
        const tokenIn = (text: string) => /token: ([0-9a-f-]{36})/.exec(text)?.[1] ?? '';
        const answer = (token: string, decision: 'approved' | 'declined') =>
            writeFileSync(join(dir, decisionFileName(token)), serializeDecision({ token, decision, at: new Date().toISOString() }));

        const token = tokenIn((await runQuery(ctx, "UPDATE orders SET status = 'refunded' WHERE customer_id = 1")).text);
        const waiting = await runApproved(ctx, token);
        check(
            'with no answer, the call says it is waiting',
            waiting.text.startsWith('WAITING FOR APPROVAL IN LITEDB') && waiting.isError !== true,
        );
        check('nothing ran while waiting', countRows(harness, 'orders', "status = 'refunded'") === 0);
        check('the token survives the wait', approvals.size() === 1);

        const requestPath = join(dir, requestFileName(token));
        const request = existsSync(requestPath) ? parseRequest(readFileSync(requestPath, 'utf8')) : null;
        check('the request is on disk for the window', request?.token === token);
        check('it carries the exact row count', request?.statements[0]?.affectedRows === 2);
        const diff = request?.statements[0]?.diff;
        check(
            'it shows the rows it changes, old and new',
            diff?.mode === 'update' &&
                diff.rows.length === 2 &&
                diff.changes?.[0]?.column === 'status' &&
                diff.changes[0].values.every((v) => v === 'refunded'),
            JSON.stringify(diff),
        );

        answer(token, 'approved');
        const approved = await runApproved(ctx, token);
        check('after Approve in the window, it runs', approved.text.startsWith('Executed.'), approved.text);
        check('the rows changed', countRows(harness, 'orders', "status = 'refunded'") === 2);
        check(
            'the request and the answer are cleaned up',
            !existsSync(requestPath) && !existsSync(join(dir, decisionFileName(token))),
        );

        const second = tokenIn((await runQuery(ctx, 'DELETE FROM orders WHERE id = 4')).text);
        // Answered while the call waits, as the window does.
        setTimeout(() => answer(second, 'declined'), 50);
        const declined = await runApproved(ctx, second);
        check('Decline in the window refuses it', declined.isError === true && declined.text.startsWith('DECLINED in LiteDB'));
        check('nothing was deleted', countRows(harness, 'orders') === before);
        check('a declined token is spent', (await runApproved(ctx, second)).isError === true);
        check(
            'the log records the decline',
            auditEntries(harness).some((e) => e.decision === 'declined' && e.outcome === 'not-run'),
        );

        const third = tokenIn((await runQuery(ctx, 'DELETE FROM orders WHERE id = 3')).text);
        writeFileSync(
            join(dir, decisionFileName(third)),
            serializeDecision({ token: 'some-other-token', decision: 'approved', at: new Date().toISOString() }),
        );
        const forged = await runApproved(ctx, third);
        check(
            "an answer naming another token does not count",
            forged.text.startsWith('WAITING') && countRows(harness, 'orders', 'id = 3') === 1,
        );

        // In the app's audit log, a request that was answered stops saying it did not run.
        const answered = answeredRequests(auditEntries(harness).reverse());
        const asked = auditEntries(harness).filter((e) => e.decision === 'pending');
        check(
            'the log ties the approval and the decline to their requests, and not the one still waiting',
            asked.map((e) => answered.has(e.id)).join() === 'true,true,false',
            asked.map((e) => `${e.sql}: ${answered.has(e.id)}`).join('; '),
        );
    } finally {
        await db.close();
        rmSync(harness.dir, { recursive: true, force: true });
    }

    // -------------------------------------------------------------- undo ---
    process.stdout.write('\nundo\n');

    approvals.reset();
    harness = buildFixture();
    config = configFor(harness, 'guarded');
    db = await openDatabase(config);
    ctx = nodeToolContext(db, config);
    installAudit(harness.auditPath);

    try {
        const tokenIn = (text: string) => /token: ([0-9a-f-]{36})/.exec(text)?.[1] ?? '';
        const approve = async (sql: string) => runApproved(ctx, tokenIn((await runQuery(ctx, sql)).text));
        const lastUndo = () => {
            const link = auditEntries(harness).filter((e) => e.decision === 'approved').pop()?.undo;
            return link ? parseUndo(readFileSync(join(dirname(harness.auditPath), link), 'utf8')) : null;
        };
        const undoIt = () => applyUndo(harness.dbPath, lastUndo());

        {
            // Approved for 1 row; by the time it runs, a second one matches.
            const stale = tokenIn((await runQuery(ctx, "UPDATE orders SET total = 99 WHERE status = 'pending'")).text);
            const other = new DatabaseSync(harness.dbPath);
            other.exec("INSERT INTO orders (id, customer_id, status, total) VALUES (50, 1, 'pending', 1)");
            const refused = await runApproved(ctx, stale);
            check(
                'an approved write that would now change more rows than approved is rolled back',
                refused.isError === true && /changed after it was approved/.test(refused.text) && countRows(harness, 'orders', 'total = 99') === 0,
                refused.text,
            );
            other.exec('DELETE FROM orders WHERE id = 50');
            other.close();
            const fine = await approve("UPDATE orders SET total = 5.00 WHERE status = 'pending'");
            check('one that matches what was approved runs', fine.text.startsWith('Executed.'), fine.text);
        }

        await approve("DELETE FROM orders WHERE status = 'shipped'");
        const deleted = lastUndo();
        check('a DELETE saves the rows it removed', deleted?.kind === 'change' && deleted.change?.tables.find((t) => t.name === '"orders"')?.removed.length === 2);
        const restored = undoIt();
        check('undo puts them back', restored?.restore === 2 && countRows(harness, 'orders', "status = 'shipped'") === 2);

        await approve("UPDATE orders SET status = 'refunded' WHERE customer_id = 1");
        // Someone changes one of the rows again before the undo.
        const other = new DatabaseSync(harness.dbPath);
        other.exec("UPDATE orders SET status = 'disputed' WHERE id = 2");
        other.close();
        const reverted = undoIt();
        check(
            'undo reverts what is still as the write left it, and leaves newer work alone',
            reverted?.restore === 1 &&
                reverted.skipped === 1 &&
                countRows(harness, 'orders', "id = 1 AND status = 'shipped'") === 1 &&
                countRows(harness, 'orders', "id = 2 AND status = 'disputed'") === 1,
        );

        const before = countRows(harness, 'customers');
        await approve("INSERT INTO customers (email, country) VALUES ('new@example.com', 'FR'), ('two@example.com', 'FR')");
        undoIt();
        check('undo removes the rows it added', countRows(harness, 'customers') === before);

        const total = countRows(harness, 'orders', 'total = 5');
        await approve('UPDATE orders SET total = 5 WHERE id = 1; DELETE FROM orders WHERE id = 1; UPDATE orders SET total = 5 WHERE id = 2');
        const script = auditEntries(harness).filter((e) => e.decision === 'approved').slice(-3);
        check("an agent's script has one Undo, on its last change", script.every((e, i) => (i === 2 ? !!e.undo : e.noUndo === UNDO_TOGETHER)));
        undoIt();
        check('and it takes the whole script back', countRows(harness, 'orders', 'total = 5') === total && countRows(harness, 'orders', 'id = 1') === 1);

        const pragma = await approve('CREATE TEMP TABLE scratch (a)');
        check('what cannot be undone says why in the log', !pragma.isError && /temporary/.test(auditEntries(harness).pop()?.noUndo ?? ''), pragma.text);
        await approve("UPDATE orders SET status = 'x' WHERE id = 1");
        const held = lastUndo();
        await approve("DELETE FROM orders WHERE id = 1");
        check('a row deleted since is not brought back by an older undo', applyUndo(harness.dbPath, held)?.restore === 0 && countRows(harness, 'orders', 'id = 1') === 0);

        // Review and run, for a change Ask Star wrote: the same road in one go, its entries kept by the app.
        const kept: DecisionRecord[] = [];
        const shown: PendingApproval[] = [];
        const logged = auditEntries(harness).length;
        const review = (sql: string, answer: AppAnswer = 'approved', on = ctx) =>
            reviewAndRun(
                {
                    ...on,
                    record: async (entry) => void kept.push(entry),
                    approve: async (approval) => {
                        shown.push(approval);
                        return answer;
                    },
                },
                sql,
            );
        const matching = countRows(harness, 'orders', 'id >= 2');
        const ran = await review('UPDATE orders SET total = 7 WHERE id >= 2 RETURNING id');
        check('a reviewed change runs, and counts the rows RETURNING gave back', ran.status === 'done' && ran.actualRows === matching && matching > 0, JSON.stringify(ran));
        check('...after the card had its exact count', shown[0]?.estimates[0]?.exactRows === matching);
        check('...with Undo saved and the entry left to the app', kept.length === 1 && kept[0].decision === 'approved' && !!kept[0].undo?.link && auditEntries(harness).length === logged, JSON.stringify(kept[0]?.undo));
        const no = await review('DELETE FROM orders', 'declined');
        check('a no runs nothing', no.status === 'declined' && kept[1]?.decision === 'declined' && countRows(harness, 'orders') > 0);
        const bad = await review("UPDATE orders SET total = 1 WHERE id = 2; INSERT INTO nowhere VALUES (1)");
        check('a script that fails part way leaves nothing behind', bad.status === 'failed' && countRows(harness, 'orders', 'id = 2 AND total = 1') === 0, JSON.stringify(bad.status));
        const cards = shown.length;
        const readOnly = await review('DELETE FROM orders', 'approved', { ...ctx, config: { ...ctx.config, policy: 'read-only' } });
        const reads = await review('SELECT 1');
        check('a read-only connection and a plain read never get as far as the card', readOnly.status === 'refused' && reads.status === 'refused' && shown.length === cards);
        const loose = await review("UPDATE orders SET total = 8 WHERE id = 2", 'approved', { ...ctx, config: { ...ctx.config, policy: 'unrestricted', directWrites: { maxRows: 100 } } });
        check('the card comes up whatever the connection lets agents do alone', loose.status === 'done' && shown.length === cards + 1);
    } finally {
        await db.close();
        rmSync(harness.dir, { recursive: true, force: true });
    }

    // ---------------------------------------------- undo for every change ---
    // What the app saves for your own statements, grid edits and imports: the
    // same capture, called before each statement, against a real file.
    process.stdout.write('\nundo for every change\n');

    harness = buildFixture();
    config = configFor(harness, 'unrestricted');
    db = await openDatabase(config);

    try {
        const records: UndoRecord[] = [];
        const keep = async (record: UndoRecord) => {
            records.push(record);
            return `undo/${record.id}.json`;
        };
        const change = async (sql: string) => {
            const { undo, reason } = await prepareUndoFor(db, classifyStatement(sql, 'sqlite'), config.connectionId, keep);
            await db.write(sql);
            const link = undo ? await undo.save() : null;
            return { record: link ? records[records.length - 1] : null, reason: reason ?? undo?.reason?.() ?? null };
        };
        const own = () => new DatabaseSync(harness.dbPath);
        const exec = (sql: string) => {
            const handle = own();
            handle.exec(sql);
            handle.close();
        };
        /** Everything in the file: its definitions and every row. */
        const picture = () => {
            const handle = own();
            try {
                const objects = arrays(handle, "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name");
                return JSON.stringify([objects, objects.filter((o) => o[0] === 'table').map((o) => arrays(handle, `SELECT * FROM "${String(o[1])}" ORDER BY 1`))]);
            } finally {
                handle.close();
            }
        };
        const undoIt = (record: UndoRecord | null) => applyUndo(harness.dbPath, record);
        exec(`
            CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT UNIQUE, up TEXT AS (upper(name)) STORED);
            CREATE TABLE child (id INTEGER PRIMARY KEY, parent INT REFERENCES parent(id) ON DELETE CASCADE ON UPDATE CASCADE);
            CREATE TABLE stock (id INTEGER PRIMARY KEY, n INT);
            CREATE TABLE sale (id INTEGER PRIMARY KEY);
            CREATE TRIGGER sold AFTER INSERT ON sale BEGIN UPDATE stock SET n = n - 1; END;
            CREATE TRIGGER returned AFTER DELETE ON sale BEGIN UPDATE stock SET n = n + 1; END;
            CREATE TABLE bare (a, b);
            CREATE TABLE wr (k TEXT PRIMARY KEY) WITHOUT ROWID;
            CREATE INDEX bare_a ON bare (a);
            CREATE VIEW shipped AS SELECT * FROM orders WHERE status = 'shipped';
            INSERT INTO parent (id, name) VALUES (1, 'a'), (2, 'b');
            INSERT INTO child VALUES (1, 1), (2, 1), (3, 2);
            INSERT INTO stock VALUES (1, 10);
            INSERT INTO sale VALUES (1);
            INSERT INTO bare VALUES (1, x'00ff'), (1, x'00ff'), (2.5, NULL), ('it''s', 7);
            INSERT INTO wr VALUES ('k');
        `);
        for (const sql of [
            `UPDATE "main"."orders" SET status = 'held' WHERE id = 4`,
            'DELETE FROM parent WHERE id = 1',
            'UPDATE parent SET id = 9 WHERE id = 1',
            'INSERT INTO sale VALUES (2)',
            'DELETE FROM sale',
            "INSERT INTO parent (id, name) VALUES (1, 'q') ON CONFLICT(id) DO UPDATE SET name = 'q'",
            "INSERT OR REPLACE INTO parent (id, name) VALUES (5, 'a')",
            'REPLACE INTO stock VALUES (1, 99)',
            'WITH x AS (SELECT 1) UPDATE stock SET n = 0',
            'DELETE FROM bare',
            "INSERT INTO wr VALUES ('m')",
            'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)',
            'CREATE TABLE copied AS SELECT * FROM stock',
            'CREATE INDEX customers_country_idx ON customers (country)',
            'CREATE TRIGGER t2 AFTER DELETE ON stock BEGIN SELECT 1; END',
            'ALTER TABLE customers ADD COLUMN phone TEXT',
            'ALTER TABLE wr RENAME TO wr2',
            'DROP TABLE bare',
            'DROP TABLE parent',
            'DROP VIEW shipped',
            'DROP INDEX bare_a',
            'DROP TRIGGER sold',
        ]) {
            const before = picture();
            const { record, reason } = await change(sql);
            const changed = picture() !== before;
            undoIt(record);
            const after = picture();
            check(`undone: ${sql}`, changed && record !== null && after.replace(/\\"/g, '') === before.replace(/\\"/g, ''), reason ?? '');
        }

        const updated = await change("UPDATE stock SET n = 1 WHERE id = 1");
        const plan = planChangeUndo(updated.record as UndoRecord, stateOf(harness.dbPath, updated.record as UndoRecord));
        const redo = redoRecord(updated.record as UndoRecord, plan, 'r', 'undo');
        undoIt(updated.record);
        undoIt(redo);
        check('an undo can be undone', countRows(harness, 'stock', 'n = 1') === 1);

        const made = await change('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');
        exec("INSERT INTO notes (body) VALUES ('kept')");
        const refused = undoIt(made.record);
        check('a created table that gained rows is not dropped', refused?.restore === 0 && countRows(harness, 'notes') === 1);

        const added = await change("INSERT INTO parent (id, name) VALUES (7, 'new')");
        exec('INSERT INTO child VALUES (70, 7)');
        const kept = undoIt(added.record);
        check('undoing an INSERT does not cascade into newer rows', kept?.restore === 0 && countRows(harness, 'child', 'id = 70') === 1 && /depend/.test(kept?.reason ?? ''));

        exec('CREATE TABLE big (id INTEGER PRIMARY KEY, v INT); WITH RECURSIVE g(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM g WHERE i < 6000) INSERT INTO big SELECT i, 0 FROM g');
        const few = await change('UPDATE big SET v = 1 WHERE id IN (3, 5000)');
        undoIt(few.record);
        check('a few rows of a large table', countRows(harness, 'big', 'v = 1') === 0 && few.record?.change?.tables[0].changed.length === 2);
        const many = await change('UPDATE big SET v = 2');
        check('more rows than a copy is kept of says so', many.record === null && /5,000/.test(many.reason ?? ''), many.reason ?? '');

        const nothing = await change('DROP TABLE IF EXISTS no_such_table');
        check('a DROP IF EXISTS that dropped nothing has nothing to undo', nothing.record === null && nothing.reason === null);
    } finally {
        await db.close();
        rmSync(harness.dir, { recursive: true, force: true });
    }

    // ---------------------------------------------- writes without asking ---
    process.stdout.write('\nwrites without asking\n');

    approvals.reset();
    harness = buildFixture();
    config = { ...configFor(harness, 'guarded'), directWrites: { maxRows: 2 } };
    db = await openDatabase(config);
    ctx = nodeToolContext(db, config);
    installAudit(harness.auditPath);

    try {
        const write = (sql: string) => runQuery(ctx, sql, { direct: true });
        const ran = (text: string) => text.startsWith('Executed without approval');
        const asked = (text: string) => text.startsWith('APPROVAL REQUIRED');

        const bounded = await write("UPDATE orders SET status = 'held' WHERE status = 'shipped'");
        check(
            'a bounded UPDATE within the limit runs in one call',
            ran(bounded.text) && countRows(harness, 'orders', "status = 'held'") === 2,
            bounded.text,
        );
        const entry = auditEntries(harness).pop();
        check(
            'it is logged as run without approval, with its limit, its rows and an undo',
            entry?.decision === 'allowed' && entry.directLimit === 2 && entry.actualRows === 2 && Boolean(entry.undo),
        );

        const tooMany = await write('UPDATE orders SET total = 1 WHERE id > 0');
        check(
            'over the limit it asks, and says why',
            asked(tooMany.text) && tooMany.text.includes('more than the 2') && countRows(harness, 'orders', 'total = 1') === 0,
            tooMany.text,
        );
        check('a write with no WHERE clause asks', asked((await write('DELETE FROM customers')).text) && countRows(harness, 'customers') === 3);
        check('a schema change asks', asked((await write('CREATE TABLE notes (id INTEGER PRIMARY KEY)')).text));

        const two = await write("INSERT INTO customers (email) VALUES ('a@example.com'), ('b@example.com')");
        check('an INSERT of listed rows within the limit runs', ran(two.text) && countRows(harness, 'customers') === 5, two.text);
        check(
            'an INSERT of more rows than the limit asks',
            asked((await write("INSERT INTO customers (email) VALUES ('c@x'), ('d@x'), ('e@x')")).text) &&
                countRows(harness, 'customers') === 5,
        );
        check(
            'an INSERT fed by a SELECT asks: its size is not in the statement',
            asked((await write('INSERT INTO customers (email) SELECT email FROM customers WHERE id = 1')).text),
        );
        const upsert = await write(
            "INSERT INTO customers (id, email) VALUES (1, 'x@example.com') ON CONFLICT(id) DO UPDATE SET email = excluded.email",
        );
        check('an upsert asks', asked(upsert.text) && countRows(harness, 'customers', "email = 'x@example.com'") === 0);
        check('INSERT OR REPLACE asks', asked((await write("INSERT OR REPLACE INTO customers (id, email) VALUES (1, 'y@x')")).text));

        const viaQuery = await runQuery(ctx, 'DELETE FROM orders WHERE id = 4');
        check('query never writes, even where write may', asked(viaQuery.text) && countRows(harness, 'orders', 'id = 4') === 1);

        // The limit holds when the write runs, not only when it is counted.
        let rolledBack = false;
        try {
            await db.writeAll(['UPDATE orders SET total = 2 WHERE id > 0'], { maxChanges: 2 });
        } catch (error) {
            rolledBack = error instanceof TooManyChangesError;
        }
        check('a run over its row limit is rolled back', rolledBack && countRows(harness, 'orders', 'total = 2') === 0);

        const off = await runQuery({ ...ctx, config: { ...ctx.config, directWrites: null } }, 'DELETE FROM orders WHERE id = 4', {
            direct: true,
        });
        check(
            'switched off, write previews and says why',
            asked(off.text) && off.text.includes('does not allow writes without approval') && countRows(harness, 'orders', 'id = 4') === 1,
        );
        const readOnly = await runQuery({ ...ctx, config: { ...ctx.config, policy: 'read-only' } }, 'DELETE FROM orders WHERE id = 4', {
            direct: true,
        });
        check('a read-only connection refuses it all the same', readOnly.text.startsWith('REFUSED') && countRows(harness, 'orders', 'id = 4') === 1);
    } finally {
        await db.close();
        rmSync(harness.dir, { recursive: true, force: true });
    }

    // ---------------------------------------------------- WAL visibility ---
    process.stdout.write('\nWAL visibility\n');

    approvals.reset();
    harness = buildFixture();
    {
        const walSetup = new DatabaseSync(harness.dbPath);
        walSetup.exec('PRAGMA journal_mode=WAL');
        walSetup.close();
    }
    config = configFor(harness, 'guarded');
    db = await openDatabase(config);
    ctx = nodeToolContext(db, config);
    installAudit(harness.auditPath);

    try {
        const mtimeBefore = statSync(harness.dbPath).mtimeMs;
        const preview = await runQuery(ctx, "UPDATE orders SET status = 'refunded' WHERE id = 2");
        const token = /token: ([0-9a-f-]{36})/.exec(preview.text)?.[1] ?? '';
        // Clear of any filesystem timestamp granularity.
        await new Promise((resolve) => setTimeout(resolve, 20));
        const result = await runApproved(ctx, token);
        check('an approved write to a WAL-mode file runs', result.text.startsWith('Executed.'));
        check(
            "and moves the main file's modified time",
            statSync(harness.dbPath).mtimeMs !== mtimeBefore,
            'the app spots outside writes by mtime; a write left sitting in -wal is invisible to it and gets saved over',
        );
        check(
            'a successful checkpoint is not reported as a warning',
            !result.text.includes('another program'),
        );
    } finally {
        await db.close();
        rmSync(harness.dir, { recursive: true, force: true });
    }

    approvals.reset();
    harness = buildFixture();
    {
        const walSetup = new DatabaseSync(harness.dbPath);
        walSetup.exec('PRAGMA journal_mode=WAL');
        walSetup.close();
    }
    config = configFor(harness, 'guarded');
    db = await openDatabase(config);
    ctx = nodeToolContext(db, config);
    installAudit(harness.auditPath);
    try {
        const holder = new DatabaseSync(harness.dbPath);
        holder.exec('BEGIN');
        holder.prepare('SELECT * FROM orders').all();
        try {
            const preview = await runQuery(ctx, "UPDATE orders SET status = 'held' WHERE id = 1");
            const token = /token: ([0-9a-f-]{36})/.exec(preview.text)?.[1] ?? '';
            const result = await runApproved(ctx, token);
            check(
                'a busy checkpoint is reported to the agent',
                result.text.startsWith('Executed.') && result.text.includes('another program'),
                result.text,
            );
        } finally {
            holder.exec('ROLLBACK');
            holder.close();
        }
    } finally {
        await db.close();
        rmSync(harness.dir, { recursive: true, force: true });
    }

    // ------------------------------------------- app saves between calls ---
    process.stdout.write('\napp saves the file between tool calls\n');

    // The desktop app writes a whole file image. Before connections were
    // released per call, a WAL-mode file came out of this sequence with the
    // app's edit reverted or "database disk image is malformed".
    approvals.reset();
    harness = buildFixture();
    {
        const walSetup = new DatabaseSync(harness.dbPath);
        walSetup.exec('PRAGMA journal_mode=WAL');
        walSetup.close();
    }
    const savedEnv = { ...process.env };
    Object.assign(process.env, {
        LITEDB_SQLITE_PATH: harness.dbPath,
        LITEDB_POLICY: 'guarded',
        LITEDB_AUDIT_PATH: harness.auditPath,
        LITEDB_HANDOFF_PATH: join(harness.dir, 'no-handoff.json'),
    });
    const session = new LiveSession();
    try {
        const approve = async (sql: string) => {
            const preview = await session.run((c) => runQuery(c, sql));
            const token = /token: ([0-9a-f-]{36})/.exec(preview.text)?.[1] ?? '';
            return session.run((c) => runApproved(c, token));
        };

        await session.run((c) => runQuery(c, 'SELECT * FROM orders'));
        const first = await approve("UPDATE orders SET status = 'agent-1' WHERE id = 1");
        check('the first agent write runs', first.text.startsWith('Executed.'), first.text);
        check(
            'no -wal is left behind once the call ends',
            !existsSync(`${harness.dbPath}-wal`),
            'a handle kept open between calls is what goes stale under the app',
        );

        // The app: copy the main file, edit it hard enough to split pages,
        // write the image back over the original.
        const appCopy = join(harness.dir, 'app-copy.sqlite');
        writeFileSync(appCopy, readFileSync(harness.dbPath));
        {
            const app = new DatabaseSync(appCopy);
            app.exec('BEGIN');
            const insert = app.prepare(
                "INSERT INTO orders (customer_id, status, total) VALUES (1, 'app-bulk', 1)",
            );
            for (let i = 0; i < 2000; i++) insert.run();
            app.exec("UPDATE orders SET status = 'app' WHERE id = 2");
            app.exec('COMMIT');
            app.close();
        }
        writeFileSync(harness.dbPath, readFileSync(appCopy));

        const seen = await session.run((c) =>
            runQuery(c, "SELECT status FROM orders WHERE id = 2"),
        );
        check("the agent's next read sees the app's save", seen.text.includes('app'), seen.text);

        const second = await approve("UPDATE orders SET status = 'agent-2' WHERE id = 3");
        check('a later agent write runs', second.text.startsWith('Executed.'), second.text);

        const verify = new DatabaseSync(harness.dbPath, { readOnly: true });
        try {
            const integrity = (verify.prepare('PRAGMA integrity_check').get() as { integrity_check: string })
                .integrity_check;
            check('the file is not corrupted', integrity === 'ok', integrity);
            const statuses = verify
                .prepare('SELECT status FROM orders WHERE id IN (1, 2, 3) ORDER BY id')
                .all()
                .map((r) => (r as { status: string }).status)
                .join(',');
            check(
                "neither side's write is lost",
                statuses === 'agent-1,app,agent-2',
                statuses,
            );
            check(
                "and the app's bulk insert survived",
                countRows(harness, 'orders', "status = 'app-bulk'") === 2000,
            );
        } finally {
            verify.close();
        }
    } finally {
        await session.close();
        process.env = savedEnv;
        rmSync(harness.dir, { recursive: true, force: true });
    }

    // ------------------------------------------------------ the AI floor ---
    process.stdout.write('\nAI policy floor\n');

    approvals.reset();
    harness = buildFixture();
    config = configFor(harness, 'unrestricted');
    db = await openDatabase(config);
    ctx = nodeToolContext(db, config);
    installAudit(harness.auditPath);

    try {
        const before = countRows(harness, 'orders');
        const result = await runQuery(ctx, 'DELETE FROM orders WHERE id = 1');
        check(
            'unrestricted still previews generated SQL',
            result.text.startsWith('APPROVAL REQUIRED'),
            "raising the connection speeds up your own typing, not the model's writes",
        );
        check('and still does not execute it', countRows(harness, 'orders') === before);
        check(
            'the floor is visible in the result',
            /Policy in force: guarded/.test(result.text),
            'the user should be able to see that the floor was applied',
        );
    } finally {
        await db.close();
        rmSync(harness.dir, { recursive: true, force: true });
    }

    // ------------------------------------------------------ approvals ---
    process.stdout.write('\napproval store\n');

    approvals.reset();
    const fakeDecision = {
        action: 'confirm' as const,
        kind: 'write' as const,
        worst: null,
        statements: [],
        reason: 'test',
        requireTypedConfirmation: false,
        appliedPolicy: 'guarded' as const,
    };

    const held = approvals.create('DELETE FROM orders', fakeDecision, [], 'sqlite:a', '/a.db', 1_000);
    check('an approval is stored', approvals.size() === 1);
    check(
        'the SQL is held server-side',
        held.sql === 'DELETE FROM orders',
        'execute_approved takes no SQL argument, so nothing can be substituted',
    );

    check(
        'an approval expires',
        threw(() => approvals.claim(held.token, 'sqlite:a', '/a.db', 1_000 + approvals.TTL_MS + 1)) !==
            null,
        'the row count that justified it goes stale',
    );

    approvals.reset();
    const fresh = approvals.create('DELETE FROM orders', fakeDecision, [], 'sqlite:a', '/a.db', 1_000);
    check(
        'a fresh approval is claimable',
        approvals.claim(fresh.token, 'sqlite:a', '/a.db', 1_000).token === fresh.token,
    );
    check('claiming removes it', approvals.size() === 0);

    approvals.reset();
    const bound = approvals.create('DELETE FROM orders', fakeDecision, [], 'sqlite:a', '/a.db', 1_000);
    check(
        'a token cannot run against a different database',
        threw(() => approvals.claim(bound.token, 'sqlite:b', '/b.db', 1_000)) !== null,
    );
    check(
        'the mismatched token is still claimable on the original database',
        approvals.claim(bound.token, 'sqlite:a', '/a.db', 1_000).token === bound.token,
    );

    approvals.reset();
    const role = approvals.create(
        'DELETE FROM orders',
        fakeDecision,
        [],
        'postgres:localhost:5432/shop',
        'postgres://ada@localhost:5432/shop',
        1_000,
    );
    check(
        'a token cannot run as a different role on the same database',
        threw(() =>
            approvals.claim(
                role.token,
                'postgres:localhost:5432/shop',
                'postgres://admin@localhost:5432/shop',
                1_000,
            ),
        ) !== null,
    );

    // ------------------------------------------------------ schema tools ---
    process.stdout.write('\nschema tools\n');

    harness = buildFixture();
    config = configFor(harness, 'read-only');
    db = await openDatabase(config);
    ctx = nodeToolContext(db, config);
    installAudit(harness.auditPath);

    try {
        const tables = await listTables(ctx);
        check(
            'list_tables finds both tables',
            /customers/.test(tables.text) && /orders/.test(tables.text),
        );
        check('list_tables reports row counts', /4 rows/.test(tables.text));
        check('list_tables reports the primary key', /primary key: id/.test(tables.text));

        const described = await describeTable(ctx, 'ORDERS', true);
        check('describe_table is case-insensitive', /Table: orders/.test(described.text));
        check('it reports the primary key', /PRIMARY KEY/.test(described.text));
        check(
            'it reports foreign keys',
            /customer_id -> customers\.id/.test(described.text),
            'a model that cannot see the join key will invent one',
        );
        check('it reports indexes', /orders_status_idx/.test(described.text));
        check(
            'it reports the values a column actually holds',
            /values: [^\n]*shipped/.test(described.text),
            'the difference between a query that runs and one that is right',
        );

        let unknown = '';
        try {
            await describeTable(ctx, 'nope', false);
        } catch (error) {
            unknown = error instanceof Error ? error.message : '';
        }
        check('an unknown table lists the real ones', /customers/.test(unknown));
    } finally {
        await db.close();
        rmSync(harness.dir, { recursive: true, force: true });
    }

    // ----------------------------------------------------------- render ---
    process.stdout.write('\nrendering\n');

    check(
        'NULL and empty string render differently',
        /NULL/.test(
            renderTable(
                ['a', 'b'],
                [
                    [null, ''],
                    [1, 'x'],
                ],
                { maxRows: 10 },
            ),
        ),
        'they are different answers to "what is in this cell"',
    );

    check(
        'truncation announces itself',
        /1 more row/.test(renderTable(['a'], [[1], [2], [3]], { maxRows: 2 })),
        'a truncated result that looks complete is how a model invents a total',
    );

    check(
        'a vector array is summarised, not printed',
        /\[384 floats\]/.test(
            renderTable(['v'], [[Array.from({ length: 384 }, () => 0.1)]], { maxRows: 1 }),
        ),
    );

    check(
        'a pgvector string is summarised too',
        /\[384 floats\]/.test(
            renderTable(['v'], [[`[${Array.from({ length: 384 }, () => 0.1).join(',')}]`]], {
                maxRows: 1,
            }),
        ),
        'pgvector returns a string, not an array, this is the shape that actually arrives',
    );

    check(
        'an ordinary bracketed string is left alone',
        /\["a","b"\]/.test(
            renderTable(['v'], [['["a","b"]'.padEnd(70, ' ')]], { maxRows: 1 }),
        ),
        'the vector summary must not swallow JSON stored as text',
    );

    await maskingChecks(check);
    await embeddingChecks();
    await mysqlChecks();
    await mysqlHandoffChecks();
    await postgresChecks();

    process.stdout.write('\n');
    process.stdout.write(failures === 0 ? 'self-test passed\n' : `self-test FAILED (${failures})\n`);
    process.exitCode = failures === 0 ? 0 : 1;
}

/**
 * What the server asks Hugging Face for when it loads a model, with fetch
 * stubbed so nothing is downloaded: the config is served, everything else is
 * refused, and every URL is written down.
 *
 * The weights are the point. Under Node, transformers.js loads full precision
 * unless told otherwise. Those vectors are not the 8-bit ones every stored
 * vector was made with (cosine about 0.99 against them on MiniLM), and a
 * search with them still returns rows, just not quite the right ones.
 */
async function embeddingChecks(): Promise<void> {
    process.stdout.write('\nembedding model, no download\n');
    const cache = mkdtempSync(join(tmpdir(), 'litedb-mcp-models-'));
    const requested: string[] = [];
    const realFetch = globalThis.fetch;
    const { error, warn } = console;
    // In place before the library is first imported: transformers.js 4 keeps
    // the fetch it finds then. Everything but the config is refused at once.
    // The library lists the files a model needs before it loads any, and a
    // missing tokenizer only drops out of that list, so the weights are still
    // asked for.
    globalThis.fetch = async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        requested.push(url);
        if (url.endsWith('/config.json')) {
            return new Response(JSON.stringify({ model_type: 'bert' }), {
                headers: { 'Content-Type': 'application/json' },
            });
        }
        return new Response('not found', { status: 404 });
    };
    // A failed load is logged by the module and the library; expected here.
    console.error = console.warn = () => undefined;
    try {
        const { configureEmbeddingCache, localEmbeddings } = await import('../../src/lib/localEmbeddings');
        configureEmbeddingCache(cache);
        const loaded = await localEmbeddings.initialize('minilm');
        check('a model whose weights cannot be fetched is not reported loaded', !loaded && !localEmbeddings.isReady);
        check(
            'the weights asked for are the 8-bit ones stored vectors were made with',
            requested.some((url) => url.endsWith('/Xenova/all-MiniLM-L6-v2/resolve/main/onnx/model_quantized.onnx')) &&
                !requested.some((url) => url.endsWith('/onnx/model.onnx')),
            requested.join(' '),
        );
        check(
            'a downloaded file is kept in the configured cache directory',
            existsSync(join(cache, 'Xenova', 'all-MiniLM-L6-v2', 'config.json')),
            'not inside node_modules, which an installed package has no business writing to',
        );
    } finally {
        globalThis.fetch = realFetch;
        console.error = error;
        console.warn = warn;
        rmSync(cache, { recursive: true, force: true });
    }
}

/**
 * A Postgres server, when one is named:
 * `EVAL_POSTGRES_URL=postgres://postgres:pw@127.0.0.1:5432/db npm run mcp:selftest`.
 *
 * With standard_conforming_strings off, `'a\''` ends at its third quote, so
 * text LiteDB reads as one SELECT can hold a COMMIT and a DELETE. Each string
 * reaches the server on the extended protocol, which refuses more than one
 * statement, and the gate holds both the text and set_config() for approval.
 */
async function postgresChecks(): Promise<void> {
    const url = process.env.EVAL_POSTGRES_URL;
    process.stdout.write('\nPostgres\n');
    if (!url) {
        process.stdout.write('  skip set EVAL_POSTGRES_URL to run these against a server\n');
        return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'litedb-pg-'));
    const auditPath = join(dir, 'audit', 'sql-audit.jsonl');
    installAudit(auditPath);
    // As on a server, database or role where the setting is off.
    const off = `${url}${url.includes('?') ? '&' : '?'}options=-c%20standard_conforming_strings%3Doff`;
    const table = `litedb_scs_${process.pid}_${Date.now()}`;
    const guarded = loadConfig({ LITEDB_DATABASE_URL: url, LITEDB_POLICY: 'guarded', LITEDB_AUDIT_PATH: auditPath });
    const admin = await openDatabase({ ...guarded, policy: 'unrestricted' });
    const offAdmin = await openDatabase({ ...guarded, target: off, policy: 'unrestricted' });
    const offGuarded = await openDatabase({ ...guarded, target: off });
    const onGuarded = await openDatabase(guarded);
    const rows = async () => Number((await admin.read(`SELECT count(*) FROM ${table}`)).rows[0]?.[0]);
    const setting = async (db: Database) => String((await db.read('SHOW standard_conforming_strings')).rows[0]?.[0]);
    try {
        await admin.write(`CREATE TABLE ${table} (id int)`);
        await admin.write(`INSERT INTO ${table} VALUES (1), (2)`);
        check('the connection reads with standard_conforming_strings off', (await setting(offGuarded)) === 'off');

        const committed = `SELECT 'a\\'' ; COMMIT; DELETE FROM ${table}; --'`;
        const read = await offGuarded.read(committed).then(() => 'ran', (e: unknown) => String(e));
        check('read() refuses a string the server reads as several statements', read !== 'ran' && (await rows()) === 2, `${read}, ${await rows()} rows left`);
        const write = await offAdmin.write(`SELECT 'a\\'' ; DELETE FROM ${table}; --'`).then(() => 'ran', (e: unknown) => String(e));
        check('write() refuses one too', write !== 'ran' && (await rows()) === 2, `${write}, ${await rows()} rows left`);

        const offCtx = nodeToolContext(offGuarded, { ...guarded, target: off });
        const held = await runQuery(offCtx, committed);
        check('the gate holds that text for approval rather than reading it', /APPROVAL REQUIRED/.test(held.text) && (await rows()) === 2, held.text);

        const onCtx = nodeToolContext(onGuarded, guarded);
        const config = await runQuery(onCtx, "SELECT set_config('standard_conforming_strings', 'off', false)");
        check(
            'set_config() is held for approval, not run as a read',
            /APPROVAL REQUIRED/.test(config.text) && (await setting(onGuarded)) === 'on',
            config.text,
        );

        const semicolon = await onGuarded.read("SELECT 'a;b', E'c\\\\d'");
        check('one statement with a semicolon and a backslash still reads', semicolon.rows[0]?.[0] === 'a;b' && semicolon.rows[0]?.[1] === 'c\\d', JSON.stringify(semicolon.rows));
        const vacuum = await admin.write(`VACUUM ${table}`).then(() => 'ok', (e: unknown) => String(e));
        check('VACUUM, which no transaction may hold, still runs', vacuum === 'ok', vacuum);
        await admin.writeAll([`INSERT INTO ${table} VALUES (3)`, `DELETE FROM ${table} WHERE id = 3`]);
        check('writeAll still runs statements in one transaction', (await rows()) === 2);
    } catch (error) {
        check('the Postgres checks ran to the end', false, error instanceof Error ? error.message : String(error));
    } finally {
        await admin.write(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
        for (const db of [admin, offAdmin, offGuarded, onGuarded]) await db.close().catch(() => undefined);
        rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * The same guarantees against a real MySQL or MariaDB server, when one is
 * named: `EVAL_MYSQL_URL=mysql://root:pw@127.0.0.1:3306/db npm run mcp:selftest`.
 */
async function mysqlChecks(): Promise<void> {
    const url = process.env.EVAL_MYSQL_URL;
    process.stdout.write('\nMySQL\n');
    if (!url) {
        process.stdout.write('  skip set EVAL_MYSQL_URL to run these against a server\n');
        return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'litedb-mysql-'));
    const auditPath = join(dir, 'audit', 'sql-audit.jsonl');
    const config = { ...loadConfig({ LITEDB_DATABASE_URL: url, LITEDB_POLICY: 'guarded', LITEDB_AUDIT_PATH: auditPath }) };
    check('a mysql:// URL is MySQL, named without its password', config.dialect === 'mysql' && config.connectionId.startsWith('mysql:') && !config.connectionId.includes(':litedb@'));
    installAudit(auditPath);
    const db = await openDatabase(config);
    const admin = await openDatabase({ ...config, policy: 'unrestricted' });
    const ctx = nodeToolContext(db, config);
    const tokenIn = (text: string) => /token: ([0-9a-f-]{36})/.exec(text)?.[1] ?? '';
    const count = async (sql: string) => Number((await admin.read(sql)).rows[0]?.[0]);
    const undoLast = async () => {
        const link = parseLog(readFileSync(auditPath, 'utf8')).filter((e) => e.decision === 'approved').pop()?.undo;
        const record = link ? parseUndo(readFileSync(join(dirname(auditPath), link), 'utf8')) : null;
        if (!record) return null;
        const plan = await planChangeFrom(record, (sql) => admin.read(sql));
        for (const step of undoSteps(record, plan).steps) {
            if (step.transaction) await admin.writeAll(step.statements);
            else for (const sql of step.statements) await admin.write(sql);
        }
        return plan;
    };

    try {
        for (const sql of [
            'DROP TABLE IF EXISTS litedb_orders',
            'DROP TABLE IF EXISTS `litedb customers`',
            'CREATE TABLE `litedb customers` (id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(100) NOT NULL, note TEXT)',
            'CREATE TABLE litedb_orders (id INT AUTO_INCREMENT PRIMARY KEY, customer_id INT, status VARCHAR(20), total DECIMAL(10,2), INDEX litedb_status (status))',
            "INSERT INTO `litedb customers` (email, note) VALUES ('ada@example.com', 'C:\\\\data'), ('grace@example.com', NULL)",
            "INSERT INTO litedb_orders (customer_id, status, total) VALUES (1, 'shipped', 19.99), (1, 'pending', 5.00), (2, 'shipped', 42.50)",
        ]) {
            await admin.write(sql);
        }

        const tables = await db.tableNames();
        check('tables are listed by bare name in the connection database', tables.includes('litedb_orders') && tables.includes('litedb customers'));
        const columns = await db.columns('litedb_orders');
        check('columns and the primary key come from information_schema', columns.find((c) => c.name === 'id')?.isPrimaryKey === true && columns.some((c) => c.type.startsWith('decimal')));
        check('indexes are read', (await db.indexes('litedb_orders')).some((i) => i.name === 'litedb_status'));

        const readOnly = await openDatabase({ ...config, policy: 'read-only' });
        const refused = await readOnly.write("UPDATE litedb_orders SET status = 'x'").then(() => null, (e: unknown) => e);
        await readOnly.close();
        check(
            'a read-only server refuses writes',
            refused instanceof ReadOnlyServerError && (await count("SELECT COUNT(*) FROM litedb_orders WHERE status = 'x'")) === 0,
        );
        const sneak = await db.read('CREATE TABLE litedb_escape (id INT)').then(() => true).catch(() => false);
        check('DDL through read() is refused, though MySQL would commit it on its own', !sneak && (await count("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'litedb_escape'")) === 0);

        const preview = await runQuery(ctx, "DELETE FROM litedb_orders WHERE status = 'shipped'");
        check('a write is previewed, not run', tokenIn(preview.text) !== '' && (await count("SELECT COUNT(*) FROM litedb_orders WHERE status = 'shipped'")) === 2);
        check('the preview counts the rows exactly', /2 of/.test(preview.text) || /\b2\b/.test(preview.text));
        await runApproved(ctx, tokenIn(preview.text));
        check('approved, it runs', (await count("SELECT COUNT(*) FROM litedb_orders WHERE status = 'shipped'")) === 0);
        const restored = await undoLast();
        check('Undo puts the deleted rows back', restored?.restore === 2 && (await count("SELECT COUNT(*) FROM litedb_orders WHERE status = 'shipped'")) === 2);

        await runApproved(ctx, tokenIn((await runQuery(ctx, "UPDATE `litedb customers` SET note = 'D:\\\\new' WHERE id = 1")).text));
        await undoLast();
        const note = String((await admin.read('SELECT note FROM `litedb customers` WHERE id = 1')).rows[0]?.[0]);
        check('Undo of an UPDATE on a quoted table restores a backslash exactly', note === 'C:\\data', note);

        const before = await count('SELECT COUNT(*) FROM `litedb customers`');
        await runApproved(ctx, tokenIn((await runQuery(ctx, "INSERT INTO `litedb customers` (email) VALUES ('x@example.com'), ('y@example.com')")).text));
        const inserted = parseLog(readFileSync(auditPath, 'utf8')).filter((e) => e.decision === 'approved').pop();
        check('a MySQL INSERT is saved with its rows, found by auto-increment key', Boolean(inserted?.undo));
        await undoLast();
        check('Undo removes the rows it added', (await count('SELECT COUNT(*) FROM `litedb customers`')) === before);

        const approve = async (sql: string) => runApproved(ctx, tokenIn((await runQuery(ctx, sql)).text));
        await approve("INSERT INTO `litedb customers` (id, email) VALUES (900, 'a'), (901, 'b')");
        await admin.write("UPDATE `litedb customers` SET email = 'edited since' WHERE id = 900");
        const keepEdited = await undoLast();
        check('undo leaves an inserted row that was edited since', keepEdited?.restore === 1 && keepEdited.skipped === 1);
        await admin.write('DELETE FROM `litedb customers` WHERE id = 900');
        const everything = async () => JSON.stringify([await admin.columns('litedb_orders'), (await admin.read('SELECT * FROM litedb_orders ORDER BY id')).rows, (await admin.read('SELECT * FROM `litedb customers` ORDER BY id')).rows]);
        for (const sql of [
            "INSERT IGNORE INTO `litedb customers` (id, email) VALUES (1, 'i'), (950, 'j')",
            'UPDATE litedb_orders o JOIN `litedb customers` c ON c.id = o.customer_id SET o.total = 1, c.note = NULL WHERE c.id = 1',
            'INSERT INTO litedb_orders (status) SELECT email FROM `litedb customers`',
            "REPLACE INTO `litedb customers` (id, email) VALUES (1, 'r')",
            "INSERT INTO `litedb customers` (id, email) VALUES (1, 'z') ON DUPLICATE KEY UPDATE email = VALUES(email)",
            'TRUNCATE TABLE litedb_orders',
            "UPDATE litedb_orders SET total = 3; DELETE FROM litedb_orders WHERE id = 1",
            'ALTER TABLE litedb_orders DROP COLUMN total',
            'ALTER TABLE litedb_orders MODIFY status VARCHAR(50) NOT NULL',
            'ALTER TABLE litedb_orders RENAME COLUMN status TO state',
        ]) {
            const before = await everything();
            await approve(sql);
            const changed = (await everything()) !== before;
            await undoLast();
            check(`undone: ${sql}`, changed && (await everything()) === before);
        }
        await admin.write("DELETE FROM `litedb customers` WHERE id > 2");

        const mixed = await admin.writeAll(["UPDATE litedb_orders SET total = 0", 'CREATE TABLE litedb_mixed (id INT)']).then(() => null, (e: unknown) => e);
        check('a transaction with DDL in it is refused before anything runs', mixed instanceof Error && (await count('SELECT COUNT(*) FROM litedb_orders WHERE total = 0')) === 0);

        await admin.write('CREATE TABLE litedb_gen (id INT PRIMARY KEY, n INT, twice INT GENERATED ALWAYS AS (n * 2) STORED)');
        await admin.write('INSERT INTO litedb_gen (id, n) VALUES (1, 21)');
        await runApproved(ctx, tokenIn((await runQuery(ctx, 'DELETE FROM litedb_gen WHERE id = 1')).text));
        await undoLast();
        check('a row with a generated column comes back', (await count('SELECT twice FROM litedb_gen WHERE id = 1')) === 42);

        for (const hidden of ["SELECT 1 # it's\n; DELETE FROM litedb_orders", 'SELECT 1 /*! ; DELETE FROM litedb_orders */', 'WITH x AS (SELECT 1) DELETE FROM litedb_orders', "SELECT 1 INTO OUTFILE '/tmp/litedb'", 'ANALYZE DELETE FROM litedb_orders', "SELECT 1 --\x7F'\n; DELETE FROM litedb_orders; -- '", 'SELECT 1 AS $x$; DELETE FROM litedb_orders; SELECT 1 AS $x$']) {
            const r = await runQuery(ctx, hidden);
            check(`held for approval: ${JSON.stringify(hidden)}`, /APPROVAL REQUIRED/.test(r.text));
        }
        // MySQL starts a comment at -- and DEL, so this WHERE is never read.
        const unbounded = await runQuery(ctx, 'DELETE FROM litedb_orders --\x7FWHERE id = 1');
        check(
            'a WHERE after -- and DEL is shown as no WHERE at all',
            /APPROVAL REQUIRED/.test(unbounded.text) && unbounded.text.includes('unbounded (no WHERE clause)'),
            unbounded.text,
        );
        const estimate = await runQuery(ctx, 'UPDATE litedb_orders SET total = 1');
        check('an UPDATE with no WHERE has a row estimate or a table size', /\d+ rows?|\d+ of/.test(estimate.text), estimate.text);

        await runApproved(ctx, tokenIn((await runQuery(ctx, 'DROP INDEX litedb_status ON litedb_orders')).text));
        await undoLast();
        check('DROP INDEX is undone from information_schema', (await db.indexes('litedb_orders')).some((i) => i.name === 'litedb_status'));

        await runApproved(ctx, tokenIn((await runQuery(ctx, 'DROP TABLE litedb_orders')).text));
        const back = await undoLast();
        check('DROP TABLE is undone from SHOW CREATE TABLE, with its rows', back?.restore === 1 && (await count('SELECT COUNT(*) FROM litedb_orders')) === 3);
        check('and its index', (await db.indexes('litedb_orders')).some((i) => i.name === 'litedb_status'));
    } catch (error) {
        check('the MySQL checks ran to the end', false, error instanceof Error ? error.message : String(error));
    } finally {
        await admin.write('DROP TABLE IF EXISTS litedb_gen').catch(() => undefined);
        await admin.write('DROP TABLE IF EXISTS litedb_orders').catch(() => undefined);
        await admin.write('DROP TABLE IF EXISTS `litedb customers`').catch(() => undefined);
        await db.close().catch(() => undefined);
        await admin.close().catch(() => undefined);
        rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * A MySQL connection open in the app, followed through the handoff as the app
 * writes it, against the server EVAL_MYSQL_URL names. In a database of its
 * own, made here and dropped after.
 */
async function mysqlHandoffChecks(): Promise<void> {
    const url = process.env.EVAL_MYSQL_URL;
    process.stdout.write('\nMySQL, following the app\n');
    if (!url) {
        process.stdout.write('  skip set EVAL_MYSQL_URL to run these against a server\n');
        return;
    }
    const given = new URL(url.replace(/^mariadb:/i, 'mysql:'));
    const host = given.hostname.replace(/^\[(.*)\]$/, '$1');
    const port = Number(given.port || 3306);
    const name = `litedb_handoff_${globalThis.crypto.randomUUID().slice(0, 8)}`;
    const dir = mkdtempSync(join(tmpdir(), 'litedb-mysql-handoff-'));
    const handoffPath = join(dir, 'mcp-handoff.json');
    const auditPath = join(dir, 'audit', 'sql-audit.jsonl');
    const adminConfig = loadConfig({ LITEDB_DATABASE_URL: url, LITEDB_POLICY: 'unrestricted', LITEDB_AUDIT_PATH: auditPath });
    const admin = await openDatabase(adminConfig);
    await admin.write(`CREATE DATABASE \`${name}\``);
    const own = new URL(given.toString());
    own.pathname = `/${name}`;
    // Checks the database from outside the server under test, and plays the app's Undo.
    const owner = await openDatabase({ ...adminConfig, target: own.toString() });

    /** The handoff the app writes for this database, in `sslMode`. */
    const handoff = (policy: McpHandoff['policy'], options: Parameters<typeof buildHandoff>[2], sslMode = 'prefer', production = false) => {
        const mysql = serverHandoff(
            {
                host,
                port,
                database: name,
                username: decodeURIComponent(given.username),
                password: decodeURIComponent(given.password),
                sslMode,
            },
            // What the app's driver reports for a connection without a tunnel.
            { agentHost: host, agentPort: port },
            'prefer',
        );
        const connection: HandoffConnection = { id: mysqlConnectionId(host, port, name), label: `mysql:${host}/${name}`, dialect: 'mysql', mysql, production };
        writeFileSync(handoffPath, serializeHandoff(buildHandoff(connection, policy, options)));
    };
    const shared = { sharePassword: true, approveInApp: true, directWrites: { maxRows: 2 } };
    const count = async (where: string) => Number((await owner.read(`SELECT COUNT(*) FROM orders WHERE ${where}`)).rows[0]?.[0]);
    const tokenIn = (text: string) => /token: ([0-9a-f-]{36})/.exec(text)?.[1] ?? '';
    const lastEntry = (decision: string) => parseLog(readFileSync(auditPath, 'utf8')).filter((e) => e.decision === decision).pop();
    const undo = async (link: string | null | undefined) => {
        const record = link ? parseUndo(readFileSync(join(dirname(auditPath), link), 'utf8')) : null;
        if (!record) return null;
        const plan = await planChangeFrom(record, (sql) => owner.read(sql));
        for (const step of undoSteps(record, plan).steps) {
            if (step.transaction) await owner.writeAll(step.statements);
            else for (const sql of step.statements) await owner.write(sql);
        }
        return plan;
    };
    /** Whether the server's own connection for this config is encrypted. */
    const cipher = async (sslMode: string) => {
        handoff('guarded', shared, sslMode);
        const db = await openDatabase(loadConfig({ LITEDB_HANDOFF_PATH: handoffPath, LITEDB_AUDIT_PATH: auditPath }));
        try {
            return String((await db.read("SHOW SESSION STATUS LIKE 'Ssl_cipher'")).rows[0]?.[1] ?? '');
        } finally {
            await db.close();
        }
    };
    const refusal = (sslMode: string) => cipher(sslMode).then(() => '', (e: unknown) => (e instanceof Error ? e.message : String(e)));

    const savedEnv = { ...process.env };
    for (const key of ['LITEDB_DATABASE_URL', 'LITEDB_SQLITE_PATH', 'LITEDB_POLICY']) delete process.env[key];
    Object.assign(process.env, { LITEDB_HANDOFF_PATH: handoffPath, LITEDB_AUDIT_PATH: auditPath, LITEDB_APPROVAL_WAIT_MS: '300' });
    approvals.reset();
    const session = new LiveSession();
    try {
        await owner.write('CREATE TABLE orders (id INT PRIMARY KEY, status VARCHAR(20), total DECIMAL(10,2))');
        await owner.write("INSERT INTO orders VALUES (1, 'shipped', 19.99), (2, 'pending', 5.00), (3, 'shipped', 42.50), (4, 'cancelled', 0)");

        handoff('guarded', { approveInApp: true });
        const withheld = await session.context().then(() => null, (e: unknown) => e);
        check(
            'with the password held back, the server says how to get going',
            withheld instanceof ConfigError && withheld.message === MYSQL_PASSWORD_WITHHELD_MESSAGE,
            withheld instanceof Error ? withheld.message : '',
        );

        // As the app writes it for YOLO, with approvals in the window and small writes allowed.
        handoff('yolo', shared);
        const ctx = await session.context();
        check(
            'shared, it connects to the database open in the app',
            ctx.config.dialect === 'mysql' && ctx.config.source === 'handoff' && ctx.config.connectionId === mysqlConnectionId(host, port, name),
            ctx.config.connectionId,
        );
        check('YOLO in the app is guarded for the agent', ctx.config.policy === 'guarded');

        const read = await session.run((c) => runQuery(c, 'SELECT id, status FROM orders ORDER BY id'));
        check('it answers a read', !read.isError && read.text.includes('shipped') && read.text.includes('cancelled'), read.text);

        const held = await session.run((c) => runQuery(c, "DELETE FROM orders WHERE status = 'shipped'"));
        check(
            'it holds back a guarded write',
            held.text.startsWith('APPROVAL REQUIRED') && (await count("status = 'shipped'")) === 2,
            held.text,
        );
        const token = tokenIn(held.text);
        const waiting = await session.run((c) => runApproved(c, token));
        check('the write waits for the LiteDB window', waiting.text.startsWith('WAITING FOR APPROVAL IN LITEDB') && (await count("status = 'shipped'")) === 2, waiting.text);
        const requestPath = join(dir, 'approvals', requestFileName(token));
        const request = existsSync(requestPath) ? parseRequest(readFileSync(requestPath, 'utf8')) : null;
        check('the window is shown the MySQL write with its row count', request?.dialect === 'mysql' && request.statements[0]?.affectedRows === 2);
        writeFileSync(
            join(dir, 'approvals', decisionFileName(token)),
            serializeDecision({ token, decision: 'approved', at: new Date().toISOString() }),
        );
        const approved = await session.run((c) => runApproved(c, token));
        check('approved in the window, it runs', approved.text.startsWith('Executed.') && (await count("status = 'shipped'")) === 0, approved.text);
        const putBack = await undo(lastEntry('approved')?.undo);
        check('and Undo puts the rows back', putBack?.restore === 2 && (await count("status = 'shipped'")) === 2);

        const allowed = await session.run((c) => runQuery(c, "UPDATE orders SET status = 'held' WHERE id = 2", { direct: true }));
        const entry = lastEntry('allowed');
        check(
            'a small write the app allows runs in one call',
            allowed.text.startsWith('Executed without approval') && (await count("status = 'held'")) === 1,
            allowed.text,
        );
        check('it is logged with an Undo record', entry?.directLimit === 2 && entry.actualRows === 1 && Boolean(entry.undo));
        const reverted = await undo(entry?.undo);
        check('which puts the row back', reverted?.restore === 1 && (await count("id = 2 AND status = 'pending'")) === 1);
        const tooMany = await session.run((c) => runQuery(c, 'UPDATE orders SET total = 0 WHERE id > 0', { direct: true }));
        check('one over the limit asks', tooMany.text.startsWith('APPROVAL REQUIRED') && (await count('total = 0')) === 1, tooMany.text);

        handoff('read-only', shared, 'prefer', true);
        const production = await session.run((c) => runQuery(c, 'DELETE FROM orders WHERE id = 4', { direct: true }));
        check('tagged production, it is read-only and writes nothing', production.text.startsWith('REFUSED') && (await count('id = 4')) === 1, production.text);
        await session.close();

        // How the agent encrypts, against this server: what the app would do in each mode.
        const required = await refusal('require');
        const offersTls = required === '';
        if (offersTls) {
            check('prefer encrypts where the server offers TLS', (await cipher('prefer')) !== '');
            check('require encrypts, accepting the certificate the server made for itself', (await cipher('require')) !== '');
            const unverified = await refusal('verify-ca');
            check(
                'verify-ca without the CA refuses that certificate, as the app does',
                /certificate/i.test(unverified),
                unverified || 'it connected',
            );
        } else {
            check('require refuses a server without TLS', /secure connection/i.test(required), required);
            check('prefer goes on in plain TCP where the server has no TLS', (await cipher('prefer')) === '');
        }
        check('off is plain TCP', (await cipher('disable')) === '');
    } catch (error) {
        check('the MySQL handoff checks ran to the end', false, error instanceof Error ? error.message : String(error));
    } finally {
        await session.close().catch(() => undefined);
        process.env = savedEnv;
        await owner.close().catch(() => undefined);
        await admin.write(`DROP DATABASE IF EXISTS \`${name}\``).catch(() => undefined);
        await admin.close().catch(() => undefined);
        rmSync(dir, { recursive: true, force: true });
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
});
