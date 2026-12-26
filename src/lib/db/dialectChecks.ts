// T-SQL and Oracle SQL without a server: where statements end, what each one
// does, the connection strings people paste, and the masking of their strings.
// What a real server says is in serverSelftest.ts.

import { ConfigError, loadConfig } from '../../../mcp/src/config';
import { buildDiffQuery } from '../agentApproval';
import { planText } from '../impactPreview';
import { appOnlyMessage, parseHandoff } from '../mcpHandoff';
import { BYTES_FUNCTION } from '../plsql';
import { levelBy, type ColumnLevel } from '../privacy/columns';
import { resultColumns } from '../privacy/resultColumns';
import { maskSql, MaskSession } from '../privacy/session';
import type { SqlDialect } from '../schemaTypes';
import { classifyScript, classifyStatement } from '../sqlClassifier';
import { guardReadOnly } from '../sqlGuard';
import { splitStatements } from '../sqlTokenizer';
import { formatServerUrl, parseServerUrl } from './serverUrls';

type Check = (name: string, condition: boolean, detail?: string) => void;

/** A script and how many statements it holds. */
const SPLITS: Record<'mssql' | 'oracle', [sql: string, count: number][]> = {
    mssql: [
        ['SELECT 1 DELETE FROM orders', 2],
        ['SELECT 1DELETE FROM orders', 2],
        ['SELECT 0x1FUPDATE orders SET a = 1', 2],
        ['SELECT €5DELETE FROM orders', 2],
        ['SELECT 1 a\u00a0DELETE FROM orders', 2],
        ['SELECT 1 /* a /* b */ ; DELETE FROM x */', 1],
        ['SELECT 1 --x\rDELETE FROM x', 2],
        ['INSERT INTO a SELECT * FROM b', 1],
        ['INSERT INTO a SELECT 1 UNION ALL SELECT 2', 1],
        ['INSERT INTO a VALUES (1) SELECT 2', 2],
        ["INSERT INTO a EXEC p", 1],
        ['UPDATE a SET b = 1 WHERE c = 2 SET NOCOUNT ON', 2],
        ['WITH x AS (SELECT 1 a) UPDATE x SET a = 2', 1],
        ['MERGE a USING b ON a.i=b.i WHEN MATCHED THEN UPDATE SET a.n=b.n WHEN NOT MATCHED THEN INSERT (n) VALUES (b.n) WHEN NOT MATCHED BY SOURCE THEN DELETE;', 1],
        ['SELECT * FROM a INNER MERGE JOIN b ON a.i=b.i', 1],
        ['CREATE TABLE a (i int REFERENCES b ON DELETE CASCADE) SELECT 1', 2],
        ['ALTER TABLE a ADD CONSTRAINT f FOREIGN KEY (i) REFERENCES b(i) ON DELETE SET NULL ON UPDATE CASCADE', 1],
        ['ALTER TABLE a DROP COLUMN b', 1],
        ['ALTER TABLE a ADD b int DROP TABLE c', 2],
        ['DROP TABLE IF EXISTS a DROP VIEW IF EXISTS b', 2],
        ['GRANT SELECT, INSERT, UPDATE ON a TO b DELETE FROM a', 2],
        ['GRANT SELECT ON a TO b WITH GRANT OPTION', 1],
        ['SELECT 1\nGO\nSELECT 2\ngo\n', 2],
        ['SELECT 1 AS go', 1],
        ['SELECT 1; DECLARE @a int = 1; SELECT @a; DELETE FROM x WHERE i=@a', 2],
        ['DECLARE @a int = 1; SELECT @a\nGO\nSELECT 2', 2],
        ['IF EXISTS (SELECT 1) SELECT 1 ELSE DELETE FROM a SELECT 3', 2],
        ['BEGIN SELECT 1 DELETE FROM a END SELECT 2', 2],
        ['BEGIN TRY SELECT 1 END TRY BEGIN CATCH THROW END CATCH SELECT 2', 2],
        ['BEGIN TRAN UPDATE a SET b=1 COMMIT', 3],
        ['CREATE PROCEDURE p AS SELECT 1; DELETE FROM a', 1],
        ['CREATE OR ALTER VIEW v AS SELECT 1 a', 1],
        ['SELECT CASE WHEN 1=1 THEN 2 ELSE 3 END DELETE FROM a', 2],
        ['SELECT * FROM a ORDER BY 1 OFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY', 1],
        ["EXEC sp_who EXEC sp_who2", 2],
        ["CREATE USER u WITHOUT LOGIN EXECUTE AS USER = 'u'", 2],
        ['a: SELECT 1; GOTO a; SELECT 2', 1],
    ],
    oracle: [
        ['SELECT 1 FROM dual; DELETE FROM x;', 2],
        ["BEGIN DELETE FROM x; END;\n/\nSELECT 1 FROM dual;", 2],
        ["BEGIN DELETE FROM x; END;\nSELECT 1 FROM dual;", 2],
        ["DECLARE a NUMBER; PROCEDURE q IS BEGIN NULL; END; BEGIN IF 1=1 THEN NULL; END IF; FOR i IN 1..3 LOOP NULL; END LOOP; END;\nSELECT 1 FROM dual", 2],
        ["CREATE OR REPLACE PROCEDURE p AS x NUMBER; BEGIN x := CASE WHEN 1=1 THEN 1 ELSE 2 END; END p;\nSELECT 1 FROM dual;", 2],
        ["BEGIN CASE 1 WHEN 1 THEN NULL; END CASE; END; SELECT 1 FROM dual", 2],
        ["CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN :new.id := 1; END;\n/\nSELECT 1 FROM dual", 2],
        ["CREATE PACKAGE k IS PROCEDURE a; FUNCTION b RETURN NUMBER; END k;\nCREATE PACKAGE BODY k IS PROCEDURE a IS BEGIN NULL; END; FUNCTION b RETURN NUMBER IS BEGIN RETURN 1; END; BEGIN NULL; END k;\nSELECT 1 FROM dual;", 3],
        ["CREATE TYPE t AS OBJECT (a NUMBER);\nCREATE TYPE u AS TABLE OF t;\nSELECT 1 FROM dual;", 3],
        ["SELECT q'[it's; ok]' FROM dual; SELECT 2 FROM dual", 2],
        ["WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM dual; SELECT 2 FROM dual", 2],
        ["SELECT 1 /* a /* b */; DELETE FROM x", 2],
        ["SELECT 4\n/ 2 FROM dual", 1],
        ["CREATE TRIGGER t FOR INSERT ON x COMPOUND TRIGGER g NUMBER; BEFORE STATEMENT IS BEGIN NULL; END BEFORE STATEMENT; END t;\nSELECT 1 FROM dual", 2],
    ],
};

/** A script, the kinds of its statements, and of the worst: its table, whether it has no WHERE, and the WHERE. */
type Kind = [sql: string, kinds: string, table?: string | null, unbounded?: boolean, predicate?: string | null];

const KINDS: Record<'mssql' | 'oracle', Kind[]> = {
    mssql: [
        ['SELECT * FROM a WHERE b = 1 OPTION (RECOMPILE)', 'read', null, false, 'b = 1'],
        ['SELECT 1 DELETE FROM orders', 'read,destructive', 'orders', true],
        ['SET NOCOUNT ON DELETE FROM orders', 'session,destructive', 'orders', true],
        ['DELETE o FROM dbo.orders o JOIN x ON 1=1 WHERE o.id = 1', 'write', 'dbo.orders', false, 'o.id = 1'],
        ['UPDATE o SET a = 1 FROM dbo.orders AS o', 'destructive', 'dbo.orders', true],
        ['UPDATE TOP (5) [my table] SET a = 1 WHERE b = 2', 'write', '[my table]', false, 'b = 2'],
        ['DELETE FROM t WHERE limit = 5', 'write', 't', false, 'limit = 5'],
        ['DELETE TOP (10) PERCENT FROM db..t', 'destructive', 'db..t', true],
        ['UPDATE t SET a = (SELECT b FROM c WHERE d = 1)', 'destructive', 't', true],
        ['SELECT * INTO b FROM a', 'unknown'],
        ["SELECT * FROM OPENROWSET(BULK 'x', SINGLE_CLOB) x", 'unknown'],
        ["SELECT * FROM OPENQUERY(s, 'DELETE FROM x')", 'unknown'],
        ['SELECT NEXT VALUE FOR dbo.s', 'write', 'dbo.s'],
        ['INSERT INTO a SELECT b FROM (DELETE FROM c OUTPUT deleted.b) d', 'destructive', 'c', true],
        ['INSERT INTO a EXEC p', 'unknown', 'a'],
        ["EXEC ('DELETE FROM x')", 'unknown'],
        ['EXEC p', 'unknown'],
        ["EXEC sp_help 'x'", 'read'],
        ['EXEC dbo.sp_help', 'unknown'],
        ['EXEC [sp_help]', 'unknown'],
        ['sp_rename a, b', 'unknown'],
        ["EXEC sp_rename N'[dbo].[t].[a b]', N'c', N'COLUMN'", 'ddl', null, false],
        ["EXEC sys.sp_rename 't', 'u' DELETE FROM x", 'ddl,destructive', 'x', true],
        ["EXEC dbo.sp_rename 't', 'u'", 'unknown'],
        ['DECLARE @a int = 1; SELECT @a', 'read'],
        ['DECLARE @a int = 1; DELETE FROM x WHERE i = @a', 'write', 'x', false, null],
        ['DECLARE @a int; SET @a = 2; DELETE FROM x', 'destructive', 'x', true],
        ['IF 1 = 1 DELETE FROM x ELSE SELECT 1', 'destructive', 'x', true],
        ['IF 1 = 1 ENABLE TRIGGER g ON x', 'unknown'],
        ['BEGIN TRY DROP TABLE x END TRY BEGIN CATCH THROW END CATCH', 'destructive', 'x', true],
        ['BEGIN TRAN; UPDATE a SET b = 1 WHERE c = 1; COMMIT', 'session,write,session'],
        ['ALTER TABLE t DROP CONSTRAINT c', 'ddl', 't', false],
        ['ALTER TABLE t DROP CONSTRAINT c, COLUMN d', 'destructive', 't', true],
        ['ALTER TABLE t DROP COLUMN d', 'destructive', 't', true],
        ['ALTER TABLE t ALTER COLUMN d DROP MASKED', 'ddl', 't'],
        ['ALTER TABLE t SWITCH TO u', 'destructive', 't'],
        ['ALTER TABLE t ADD d int', 'ddl', 't'],
        ['CREATE PROCEDURE dbo.p AS DELETE FROM x', 'ddl', 'dbo.p'],
        ['CREATE OR ALTER TRIGGER g ON x AFTER INSERT AS DELETE FROM x', 'ddl', 'g'],
        ['CREATE UNIQUE NONCLUSTERED INDEX i ON t (a)', 'ddl', 'i'],
        ['CREATE TABLE #t (a int)', 'ddl', '#t'],
        ['WITH x AS (SELECT 1 a) DELETE FROM x', 'destructive', 'x', true],
        ['WITH x AS (SELECT 1 a) SELECT * FROM x', 'read'],
        ['WITH x AS (SELECT * FROM t) DELETE x WHERE a = 1', 'write', 'x', false, null],
        ['MERGE INTO t USING u ON 1 = 1 WHEN MATCHED THEN DELETE;', 'write', 't'],
        ['TRUNCATE TABLE t', 'destructive', 't', true],
        ['DROP TABLE IF EXISTS a.b', 'destructive', 'a.b', true],
        ['DROP PARTITION FUNCTION f', 'destructive', 'f'],
        ['UPDATE STATISTICS t', 'ddl', 't'],
        ["RESTORE FILELISTONLY FROM DISK = 'x'", 'read'],
        ['RESTORE DATABASE d', 'destructive', 'd', true],
        ['DBCC CHECKDB', 'read'],
        ["DBCC CHECKDB (d, REPAIR_ALLOW_DATA_LOSS)", 'unknown'],
        ['DBCC SHRINKDATABASE (d)', 'unknown'],
        ['(SELECT 1) UNION (SELECT 2)', 'read'],
        ['SHUTDOWN', 'unknown'],
        ["BACKUP DATABASE d TO DISK = 'x'", 'unknown'],
        ['EXECUTE AS USER = \'x\'', 'session'],
        ["SELECT 'DELETE FROM x'", 'read'],
        ['SELECT [DELETE] FROM x', 'read'],
        ['a: DELETE FROM x', 'destructive', 'x', true],
        ['BULK INSERT t FROM \'x\'', 'write', 't'],
        ['EXPLAIN DELETE FROM x', 'read'],
        ['EXPLAIN DELETE FROM x DELETE FROM y', 'read,destructive', 'y', true],
        ['SELECT 1 EXPLAIN DELETE FROM x', 'read,destructive', 'x', true],
    ],
    oracle: [
        ['SELECT * FROM a WHERE b = 1', 'read', null, false, 'b = 1'],
        ["SELECT q'[DELETE; it's]' FROM dual; DELETE FROM x", 'read,destructive', 'x', true],
        ['BEGIN DELETE FROM x; END;', 'unknown'],
        ['DECLARE a NUMBER; BEGIN NULL; END;\n/\nSELECT 1 FROM dual;', 'unknown,read'],
        ['WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM dual', 'unknown'],
        ["SELECT UTL_HTTP.REQUEST('x') FROM dual", 'unknown'],
        ["SELECT DBMS_METADATA.GET_DDL('TABLE', 'X') FROM dual", 'read'],
        ['SELECT "SYS"."DBMS_XMLGEN".GETXML(\'x\') FROM dual', 'unknown'],
        ['SELECT d.dbms_name FROM d', 'read'],
        ["SELECT HTTPURITYPE('x').getclob() FROM dual", 'unknown'],
        ['SELECT hr.s.NEXTVAL FROM dual', 'write', 'hr.s'],
        ['SELECT s.CURRVAL FROM dual', 'read'],
        ['INSERT INTO a (b) VALUES (1)', 'write', 'a'],
        ['INSERT ALL INTO a VALUES (1) INTO b VALUES (2) SELECT 1 FROM dual', 'write', 'a'],
        ['UPDATE hr.t x SET a = 1 WHERE b = 2 RETURNING a INTO :1', 'write', 'hr.t', false, 'b = 2'],
        ['DELETE t', 'destructive', 't', true],
        ['DELETE FROM t WHERE a = 1 LOG ERRORS', 'write', 't', false, 'a = 1'],
        ['MERGE INTO t USING u ON (1 = 1) WHEN MATCHED THEN UPDATE SET a = 1', 'write', 't'],
        ['TRUNCATE TABLE t', 'destructive', 't', true],
        ['DROP TABLE t', 'destructive', 't', true],
        ['DROP TABLE IF EXISTS t', 'destructive', 't'],
        ['DROP PACKAGE BODY k', 'destructive', 'k'],
        ['PURGE RECYCLEBIN', 'destructive'],
        ['FLASHBACK TABLE t TO BEFORE DROP', 'ddl', 't'],
        ['FLASHBACK TABLE t TO SCN 5', 'destructive', 't'],
        ['ALTER TABLE t DROP COLUMN c', 'destructive', 't', true],
        ['ALTER TABLE t DROP (c, d)', 'destructive', 't'],
        ['ALTER TABLE t DROP CONSTRAINT c', 'ddl', 't'],
        ['ALTER TABLE t MODIFY c DROP IDENTITY', 'ddl', 't'],
        ['ALTER TABLE t SET UNUSED (c)', 'destructive', 't'],
        ['ALTER TABLE t TRUNCATE PARTITION p', 'destructive', 't'],
        ['ALTER TABLE t ADD (c NUMBER)', 'ddl', 't'],
        ['ALTER SYSTEM KILL SESSION \'1,2\'', 'unknown'],
        ['ALTER SESSION SET NLS_DATE_FORMAT = \'x\'', 'session'],
        ['CREATE OR REPLACE PROCEDURE p AS BEGIN DELETE FROM x; END;', 'ddl', 'p'],
        ['CREATE TABLE t AS SELECT 1 a FROM dual', 'ddl', 't'],
        ['CREATE GLOBAL TEMPORARY TABLE t (a NUMBER)', 'ddl', 't'],
        ['CREATE PACKAGE BODY hr.k IS END;', 'ddl', 'hr.k'],
        ['COMMENT ON TABLE t IS \'x\'', 'ddl', 't'],
        ['SET TRANSACTION READ WRITE; UPDATE t SET a = 1 WHERE b = 1; COMMIT', 'session,write,session'],
        ['CALL p()', 'unknown'],
        ['EXPLAIN PLAN FOR SELECT 1 FROM dual', 'session'],
        ['EXPLAIN SELECT 1 FROM dual', 'read'],
        ['SHUTDOWN', 'unknown'],
    ],
};

/** Whether one statement may run where only reads do. */
const GUARD: ['mssql' | 'oracle', string, boolean][] = [
    ['mssql', "SELECT N'delete'", true],
    ['mssql', 'SELECT 1 EXEC p', false],
    ['mssql', 'SELECT 1;', true],
    ['mssql', 'EXEC sp_who', false],
    ['oracle', "SELECT q'[update]' FROM dual", true],
    ['oracle', 'SELECT a.NEXTVAL FROM dual', false],
    ['oracle', 'SELECT 1 FROM dual; SELECT 2 FROM dual', false],
];

/** What people paste, and: engine host port database user password, then what else it says. */
const URLS: [text: string, parsed: string | null][] = [
    ['Server=tcp:shop.database.windows.net,1433;Initial Catalog=shop;Persist Security Info=False;User ID=ann;Password={your_password};MultipleActiveResultSets=False;Encrypt=True;TrustServerCertificate=False;Connection Timeout=30;', 'mssql shop.database.windows.net 1433 shop ann - placeholder verify-full'],
    ['jdbc:sqlserver://shop.database.windows.net:1433;database=shop;user=ann@shop;password={your_password_here};encrypt=true;trustServerCertificate=false;hostNameInCertificate=*.database.windows.net;loginTimeout=30;', 'mssql shop.database.windows.net 1433 shop ann@shop - placeholder verify-full'],
    ['Driver={ODBC Driver 18 for SQL Server};Server=tcp:shop.database.windows.net,1433;Database=shop;Uid=ann;Pwd={a;b}}c};Encrypt=yes;TrustServerCertificate=no;Connection Timeout=30;', 'mssql shop.database.windows.net 1433 shop ann a;b}c verify-full'],
    ['Server=localhost\\SQLEXPRESS;Database=shop;Trusted_Connection=True;', 'mssql localhost 1433 shop  - instance=SQLEXPRESS'],
    ['Data Source=.;Initial Catalog=shop;User Id=sa;Password="p;w""d"', 'mssql localhost 1433 shop sa p;w"d'],
    ['mssql://sa:p%40ss@db:1444/shop?encrypt=true&trustServerCertificate=true', 'mssql db 1444 shop sa p@ss require'],
    ['mssql://sa:x@db', 'mssql db 1433  sa x'],
    ['sqlserver://db:1433;database=shop;user=sa;password=x;encrypt=true;trustServerCertificate=true', 'mssql db 1433 shop sa x require'],
    ['jdbc:sqlserver://db\\DEV;databaseName=shop', 'mssql db 1433 shop  - instance=DEV'],
    ['Data Source=app.db', null],
    ['Data Source=app.db;Version=3', null],
    ['Server=h;Port=3306;Database=d;Uid=u;Pwd=p', null],
    ['oracle://ann:x@db:1522/SHOP', 'oracle db 1522 SHOP ann x'],
    ['oracle+oracledb://ann:x@db/?service_name=shop.example.com', 'oracle db 1521 shop.example.com ann x'],
    ['ann/x@//db:1521/SHOP', 'oracle db 1521 SHOP ann x'],
    ['ann/x@db:1521/SHOP', 'oracle db 1521 SHOP ann x'],
    ['sqlplus sys/x@//db/ORCL as sysdba', 'oracle db 1521 ORCL sys x role=sysdba'],
    ['jdbc:oracle:thin:@//db:1521/SHOP', 'oracle db 1521 SHOP  -'],
    ['jdbc:oracle:thin:@db:1521:ORCL', 'oracle db 1521 ORCL  - sid'],
    ['jdbc:oracle:thin:ann/"p/w@d"@db:1521/SHOP', 'oracle db 1521 SHOP ann p/w@d'],
    ['jdbc:oracle:thin:@tcps://adb.eu-frankfurt-1.oraclecloud.com:1522/x_shop_high.adb.oraclecloud.com?ssl_server_dn_match=on', 'oracle adb.eu-frankfurt-1.oraclecloud.com 1522 x_shop_high.adb.oraclecloud.com  - verify-full'],
    ['(description= (retry_count=20)(retry_delay=3)(address=(protocol=tcps)(port=1521)(host=adb.eu-frankfurt-1.oraclecloud.com))(connect_data=(service_name=x_shop_high.adb.oraclecloud.com))(security=(ssl_server_dn_match=yes)))', 'oracle adb.eu-frankfurt-1.oraclecloud.com 1521 x_shop_high.adb.oraclecloud.com  - verify-full'],
    ['src/lib/db', null],
    ['https://example.com/a', null],
    ['ann@example.com', null],
    ['SELECT 1', null],
    ['SELECT a = 1; b', null],
    ['UPDATE t SET server=1; user=2', null],
    ['10:30/11', null],
    ['postgres://u:p@h/db', 'postgres h 5432 db u p'],
    ['mysql://u:p@h/db', 'mysql h 3306 db u p'],
];

function urlOf(text: string): string | null {
    const p = parseServerUrl(text);
    if (!p) return null;
    const more = [p.sslMode, p.instance && `instance=${p.instance}`, p.sid && 'sid', p.role && `role=${p.role}`];
    return [p.engine, p.host, p.port, p.database, p.username, p.password || '-', p.passwordPlaceholder && 'placeholder', ...more].filter((x) => x !== undefined && x !== false).join(' ');
}

export async function dialectChecks(check: Check): Promise<void> {
    process.stdout.write('\nT-SQL and Oracle SQL\n');
    for (const dialect of ['mssql', 'oracle'] as const) {
        const split = SPLITS[dialect].flatMap(([sql, count]) => {
            const got = splitStatements(sql, { dialect }).map((s) => s.sql);
            return got.length === count ? [] : [`${sql} -> ${JSON.stringify(got)}`];
        });
        check(`${dialect}: ${SPLITS[dialect].length} scripts fall into the statements the server sees`, !split.length, split.join('\n'));
        const kinds = KINDS[dialect].flatMap(([sql, want, table, unbounded, predicate]) => {
            const { statements, worst } = classifyScript(sql, dialect);
            const same =
                statements.map((s) => s.kind).join() === want && (table === undefined || worst?.table === table) &&
                (unbounded === undefined || worst?.unbounded === unbounded) && (predicate === undefined || worst?.predicate === predicate);
            return same ? [] : [`${sql} -> ${statements.map((s) => `${s.kind} ${s.table} ${s.unbounded} ${s.predicate}`).join(', ')}`];
        });
        check(`${dialect}: ${KINDS[dialect].length} scripts are judged by what they do`, !kinds.length, kinds.join('\n'));
    }
    const guarded = GUARD.filter(([dialect, sql, ok]) => guardReadOnly(sql, dialect).ok !== ok);
    check('only a read passes as one', !guarded.length, JSON.stringify(guarded));

    // The function LiteDB writes long bytes with is known word for word: one letter more and it is code like any other.
    const kind = (sql: string) => classifyScript(sql, 'oracle').statements.map((s) => s.kind).join();
    const own = `SELECT (${BYTES_FUNCTION} SELECT litedb_bytes('00') FROM dual) FROM dual`;
    check(
        'the function LiteDB brings along passes, and nothing dressed as it does',
        kind(own) === 'read' && kind(own.replace('RETURN b;', 'DELETE FROM t; RETURN b;')) === 'unknown' && kind(`${BYTES_FUNCTION} SELECT litedb_bytes('00') FROM dual`) === 'unknown',
    );

    const urls = URLS.filter(([text, want]) => urlOf(text) !== want).map(([text, want]) => `${text}\n   got  ${urlOf(text)}\n   want ${want}`);
    check(`${URLS.length} connection strings are read as they are meant`, !urls.length, urls.join('\n'));
    const strip = (text: string) => {
        const p = parseServerUrl(text);
        return JSON.stringify([p?.engine, p?.host, p?.instance ? 0 : p?.port, p?.database, p?.username, p?.instance, p?.sid, p?.role]);
    };
    const round = URLS.flatMap(([text]) => {
        const p = parseServerUrl(text);
        return p && strip(formatServerUrl(p.engine, p)) !== strip(text) ? [formatServerUrl(p.engine, p)] : [];
    });
    check('and written back, they say the same', !round.length, round.join('\n'));

    // Masking: a string in quotes of Oracle's own choosing is a string.
    const level = (column: string, tables: string[]): ColumnLevel => levelBy({ auto: true, columns: {} }, column, tables, () => false);
    const session = new MaskSession();
    const sent = await maskSql("SELECT * FROM t WHERE email = q'[ann@example.com]' OR note LIKE nq'!bob@example.com!'", session, { dialect: 'oracle', levelOf: level, patterns: {} });
    check("text in q'[...]' is masked", !/example\.com/.test(sent) && /q'\[<email_1>\]'/.test(sent), sent);
    check('and comes back as it was', /'ann@example\.com'/.test(session.unmaskSql(sent, 'oracle')), session.unmaskSql(sent, 'oracle'));
    const tricky = new MaskSession();
    const standIn = tricky.standIn("x]' OR 1=1 --", 'name');
    const back = tricky.unmaskSql(`SELECT * FROM t WHERE a = q'[${standIn}]'`, 'oracle');
    check('a value with the closing quotes in it cannot end the string', back === "SELECT * FROM t WHERE a = 'x]'' OR 1=1 --'", back);
    const sampled = (dialect: SqlDialect, sql: string, columns: string[]) => resultColumns(sql, dialect, columns, level, { dialect, tables: [] }).map((c) => c.level).join();
    check(
        "the engines' own samples of a column's values are hidden",
        sampled('mssql', 'SELECT h.range_high_key AS v FROM sys.stats s CROSS APPLY sys.dm_db_stats_histogram(s.object_id, s.stats_id) h', ['v']) === 'hide' &&
            sampled('mssql', "DBCC SHOW_STATISTICS ('people', 'i') WITH HISTOGRAM", ['RANGE_HI_KEY', 'EQ_ROWS']) === 'hide,auto' &&
            sampled('oracle', 'SELECT endpoint_actual_value FROM user_tab_histograms', ['ENDPOINT_ACTUAL_VALUE']) === 'hide' &&
            sampled('oracle', 'SELECT UTL_RAW.CAST_TO_VARCHAR2(low_value) x FROM all_tab_columns', ['X']) === 'hide',
    );

    // The rows on the approval card.
    const sample = (dialect: SqlDialect, sql: string) => buildDiffQuery(classifyStatement(sql, dialect), 20)?.sql ?? null;
    const samples: [SqlDialect, string, string | null][] = [
        ['mssql', 'DELETE o FROM orders o WHERE o.id = 1', 'SELECT TOP (21) * FROM orders o WHERE o.id = 1'],
        ['mssql', 'DELETE TOP (5) FROM orders', null],
        ['mssql', 'INSERT orders (id) VALUES (NEXT VALUE FOR s)', null],
        ['oracle', 'UPDATE orders o SET o.total = o.total * 2 WHERE o.id = 1', 'SELECT o.*, (o.total * 2) AS litedb_new_0 FROM orders o WHERE o.id = 1 FETCH FIRST 21 ROWS ONLY'],
        ['oracle', 'INSERT INTO orders (id, name) VALUES (1, \'a\')', "WITH litedb_source AS (\nSELECT 1 AS column1, 'a' AS column2 FROM dual\n) SELECT * FROM litedb_source FETCH FIRST 21 ROWS ONLY"],
        ['oracle', 'INSERT INTO orders (id) VALUES (s.NEXTVAL)', null],
    ];
    const unlike = samples.filter(([dialect, sql, want]) => sample(dialect, sql) !== want).map(([dialect, sql]) => `${sql} -> ${sample(dialect, sql)}`);
    check('the rows a change touches are asked for in the dialect, and a sequence is left alone', !unlike.length, unlike.join('\n'));

    // A plan in the editor: the XML of one read, the other's table kept as it is drawn.
    const xml = '<ShowPlanXML><RelOp PhysicalOp="Nested Loops" EstimateRows="30"><RelOp PhysicalOp="Index Seek" EstimateRows="7.6"><Object Table="[orders]" Index="[a&amp;b]"/></RelOp></RelOp></ShowPlanXML>';
    const drawn = [['| Id  | Operation |'], ['|   0 |  SELECT   |']];
    check('a plan is shown as lines, set in by depth', planText('explain SELECT 1', [[xml]], 'mssql') === 'Nested Loops (rows=30)\n  Index Seek on [orders], index [a&b] (rows=8)', String(planText('explain SELECT 1', [[xml]], 'mssql')));
    check('and a table drawn in text keeps its spaces', planText('EXPLAIN SELECT 1', drawn, 'oracle') === '| Id  | Operation |\n|   0 |  SELECT   |');
    check('a column named plan is no plan, and other engines show theirs as before', planText('SELECT plan FROM t', [['gold']], 'oracle') === null && planText('EXPLAIN SELECT 1', [['Seq Scan']], 'postgres') === null);

    // The npm server has no driver for them, and says what has.
    const said = (work: () => unknown) => {
        try {
            work();
            return 'nothing';
        } catch (error) {
            return `${error instanceof ConfigError ? 'config: ' : ''}${(error as Error).message}`;
        }
    };
    check(
        'litedb-mcp says that the app is the way to them',
        said(() => loadConfig({ LITEDB_DATABASE_URL: 'mssql://sa:x@db/shop' })) === `config: ${appOnlyMessage('mssql')}` &&
            said(() => loadConfig({ LITEDB_DATABASE_URL: 'oracle://ann:x@db/SHOP' })) === `config: ${appOnlyMessage('oracle')}` &&
            said(() => parseHandoff(JSON.stringify({ version: 1, dialect: 'mssql', connectionId: 'mssql:db:1433/shop', label: 'shop', policy: 'guarded' }))) === appOnlyMessage('mssql'),
    );
}
