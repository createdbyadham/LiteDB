#!/usr/bin/env node
// Self-test for the harness. No model calls, no API keys, no cost, so CI can
// run it on every pull request.
//
// An eval harness is measurement equipment: if the guard or the comparator is
// wrong, every number it produces is wrong, and silently so. These assertions
// are what stop a green run from being meaningless.

import type OpenAI from 'openai';
import { compareResultSets } from './compare';
import { guardReadOnly } from '../../src/lib/sqlGuard';
import { overall, rank, refuseModel, refuseRun, renderPage, tierOf, type LeaderboardEntry } from './leaderboard';
import { splitStatements, tokenize } from '../../src/lib/sqlTokenizer';
import { classifyScript, classifyStatement, losesData } from '../../src/lib/sqlClassifier';
import { evaluateScript } from '../../src/lib/sqlPolicy';
import { buildCountQuery, buildExplainQuery, buildTableCountQuery, previewStatement } from '../../src/lib/impactPreview';
import { ROW_PROBE_LIMIT } from '../../src/lib/schemaSamples';
import { buildValidateQuery, canValidate, validateScript } from '../../src/lib/sqlValidator';
import { createPostgresFixture, createSqliteFixture } from './fixture';
import { loadCases } from './loadCases';
import { selectExemplars } from '../../src/lib/fewShot';
import {
    buildDistinctQuery,
    isSampleCandidate,
    normalizeSamples,
} from '../../src/lib/schemaSamples';
import {
    buildExplainErrorMessages,
    buildTextToSqlMessages,
    forProvider,
    looksLikeSql,
    stripSqlFences,
} from '../../src/lib/promptBuilder';
import type { ProviderConfig } from './provider';
import { applicableCases, referenceSqlFor, runCase } from './runner';
import { evalMasker, leaksIn, loadAskCases, mentions, missingFacts, personalValues, runAskCase, type AskCase } from './askEval';
import type { AskModel, ModelMessage, ModelTurn } from '../../src/lib/askStar/loop';
import type { Detection } from '../../src/lib/privacy/detect';
import { maskQuestion } from '../../src/lib/privacy/session';
import { CLINIC_TODAY } from './clinicData';
import { HARD_CASES, type HardCase } from './hardCases';
import { clinicPersonal, compareRuns, interval, personalIn, runHardCase, states, statedNumbers as numbersStated, summarizeHard, type HardDeps, type HardResult } from './hardEval';
import { systemPrompt } from '../../src/lib/askStar/prompt';
import type { EvalCase, Outcome } from './types';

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

async function main(): Promise<void> {
    // ------------------------------------------------------------------ guard ---
    process.stdout.write('\nguard\n');

    check('accepts a plain SELECT', guardReadOnly('SELECT 1').ok);
    check('accepts a CTE', guardReadOnly('WITH x AS (SELECT 1 AS a) SELECT a FROM x').ok);
    check('accepts a trailing semicolon', guardReadOnly('SELECT 1;').ok);
    check(
        'accepts REPLACE() as a function',
        guardReadOnly("SELECT replace(name, 'a', 'b') FROM customers").ok,
        'the string function must not trip the write denylist',
    );
    check(
        'accepts OFFSET',
        guardReadOnly('SELECT id FROM orders LIMIT 5 OFFSET 5').ok,
        'word-boundary matching must not see SET inside OFFSET',
    );
    check(
        'accepts a write verb inside a string literal',
        guardReadOnly("SELECT id FROM orders WHERE status = 'deleted'").ok,
    );

    const writeVerb = ['DE', 'LETE'].join('');
    check('rejects a bare write statement', !guardReadOnly(`${writeVerb} FROM orders`).ok);
    check('rejects stacked statements', !guardReadOnly(`SELECT 1; ${writeVerb} FROM orders`).ok);
    check(
        'rejects a data-modifying CTE',
        !guardReadOnly(`WITH x AS (${writeVerb} FROM orders RETURNING id) SELECT * FROM x`).ok,
        'Postgres allows writes inside a CTE, so leading-token checks are not enough',
    );
    check(
        'rejects a write hidden after a comment',
        !guardReadOnly(`SELECT 1; -- harmless\n${writeVerb} FROM orders`).ok,
    );
    check('rejects empty input', !guardReadOnly('   ').ok);
    check('rejects prose', !guardReadOnly('I cannot answer that from this schema.').ok);

    // ------------------------------------------------------------ tokenizer ---
    process.stdout.write('\ntokenizer\n');

    check(
        'a semicolon inside a string does not split a statement',
        splitStatements("SELECT ';' AS a").length === 1,
        'the editor previously split on a bare semicolon, which cut this in two',
    );
    check(
        'a quoted identifier is never a keyword',
        tokenize('SELECT "delete" FROM t').every(
            (t) => !(t.kind === 'word' && t.value === 'DELETE'),
        ),
        'a column named "delete" must not read as a write verb',
    );
    check(
        'parenthesis depth is tracked',
        tokenize('SELECT (a) FROM t').some(
            (t) => t.kind === 'word' && t.value === 'A' && t.depth === 1,
        ),
    );
    check(
        'a trailing semicolon does not yield an empty statement',
        splitStatements('SELECT 1;').length === 1,
    );

    // A trigger or routine body holds statements of its own. Split at its
    // first semicolon, the CREATE reached the engine unfinished.
    const pieces = (script: string, dialect: 'mysql' | 'postgres' | 'sqlite') =>
        JSON.stringify(splitStatements(script, dialect).map((s) => s.sql));
    const sameAs = (...sqls: string[]) => JSON.stringify(sqls);
    {
        const trigger =
            'CREATE TRIGGER log_order AFTER INSERT ON orders BEGIN\n' +
            '  INSERT INTO order_log (id) VALUES (new.id);\n' +
            "  UPDATE totals SET size = CASE WHEN new.total > 100 THEN 'big' ELSE 'small' END;\n" +
            'END';
        const script = `${trigger};\nSELECT 1;\n${writeVerb} FROM order_log`;
        check(
            "a SQLite trigger's body stays in one statement, CASE and all",
            pieces(script, 'sqlite') === sameAs(trigger, 'SELECT 1', `${writeVerb} FROM order_log`),
            pieces(script, 'sqlite'),
        );
        check(
            'the statements after a trigger start where they are written',
            splitStatements(script, 'sqlite').every((s) => script.slice(s.start, s.start + s.sql.length) === s.sql),
            'the editor marks and runs statements by these offsets',
        );
    }
    check(
        'columns named begin and end do not end a trigger early',
        splitStatements('CREATE TEMP TRIGGER t AFTER INSERT ON spans BEGIN UPDATE spans SET begin = 1, end = 2; END; SELECT 1', 'sqlite').length === 2,
    );
    check(
        'EXPLAIN of a trigger is one statement, as SQLite reads it',
        splitStatements('EXPLAIN QUERY PLAN CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END; SELECT 2', 'sqlite').length === 2,
    );
    for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
        check(
            `${dialect}: a transaction's BEGIN, END and COMMIT still split as statements of their own`,
            pieces('BEGIN; BEGIN TRANSACTION; UPDATE t SET a = 1; END; COMMIT;', dialect) ===
                sameAs('BEGIN', 'BEGIN TRANSACTION', 'UPDATE t SET a = 1', 'END', 'COMMIT'),
        );
    }
    {
        const procedure =
            'CREATE DEFINER=`app`@`%` PROCEDURE tidy(IN days INT)\n' +
            'BEGIN\n' +
            '  DECLARE n INT DEFAULT 0;\n' +
            '  DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; RESIGNAL; END;\n' +
            '  IF days > 0 THEN\n' +
            `    ${writeVerb} FROM logs WHERE age > days;\n` +
            '  ELSE\n' +
            '    SET n = IF(n > 0, n, 1);\n' +
            '  END IF;\n' +
            "  CASE n WHEN 1 THEN SELECT 'one'; ELSE SELECT CASE WHEN n > 1 THEN 'many' END; END CASE;\n" +
            '  WHILE n > 0 DO SET n = n - 1; END WHILE;\n' +
            '  SELECT begin, end FROM spans ORDER BY begin;\n' +
            'END';
        check(
            'a MySQL procedure keeps its nested blocks, END IF and END CASE in one statement',
            pieces(`${procedure};\nCALL tidy(30)`, 'mysql') === sameAs(procedure, 'CALL tidy(30)'),
            pieces(`${procedure};\nCALL tidy(30)`, 'mysql'),
        );
    }
    check(
        'a MySQL trigger whose body is one IF ends at its END IF',
        pieces('CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW IF NEW.x < 0 THEN SET NEW.x = 0; END IF; SELECT 1', 'mysql') ===
            sameAs('CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW IF NEW.x < 0 THEN SET NEW.x = 0; END IF', 'SELECT 1'),
    );
    {
        const routine =
            'CREATE FUNCTION larger(a int, b int) RETURNS int LANGUAGE sql\n' +
            'BEGIN ATOMIC\n' +
            '  SELECT CASE WHEN a > b THEN a ELSE b END AS case;\n' +
            'END';
        check(
            'a Postgres BEGIN ATOMIC body stays in one statement',
            pieces(`${routine};\n${writeVerb} FROM t`, 'postgres') === sameAs(routine, `${writeVerb} FROM t`),
            'counting CASE and END, as psql does, would carry the next statement into this one',
        );
    }
    check(
        'a dollar-quoted body was already one statement',
        splitStatements('CREATE FUNCTION f() RETURNS trigger AS $$ BEGIN NEW.x := 1; RETURN NEW; END; $$ LANGUAGE plpgsql; SELECT 1', 'postgres').length === 2,
    );
    {
        const routine = 'CREATE FUNCTION f(atomic int) RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN atomic > 0 THEN atomic END; END';
        check(
            'a column named atomic does not end a Postgres body early',
            pieces(`${routine}; SELECT 2`, 'postgres') === sameAs(routine, 'SELECT 2'),
            pieces(`${routine}; SELECT 2`, 'postgres'),
        );
    }
    check(
        'an empty BEGIN ATOMIC body ends at its END',
        splitStatements('CREATE PROCEDURE p() LANGUAGE sql BEGIN ATOMIC END; SELECT 1', 'postgres').length === 2,
    );
    {
        const event = `ALTER DEFINER=\`app\`@\`%\` EVENT purge ON SCHEDULE EVERY 1 DAY DO BEGIN ${writeVerb} FROM log WHERE age > 30; OPTIMIZE TABLE log; END`;
        check(
            "a MySQL ALTER EVENT's new body stays in one statement",
            pieces(`${event};\nSELECT 1`, 'mysql') === sameAs(event, 'SELECT 1'),
            pieces(`${event};\nSELECT 1`, 'mysql'),
        );
    }
    check(
        'read without a dialect, a trigger with no BEGIN ends at its first semicolon',
        splitStatements(`CREATE TRIGGER t AFTER INSERT ON a FOR EACH ROW EXECUTE FUNCTION f(); ${writeVerb} FROM t`).length === 2,
        "SQLite's rules would wait for a ; END ; that a Postgres or MySQL trigger never has",
    );

    // ----------------------------------------------------------- classifier ---
    process.stdout.write('\nclassifier\n');

    const del = ['DE', 'LETE'].join('');
    const drop = ['DR', 'OP'].join('');

    check(
        'comments are discarded, not tokenized',
        tokenize(`SELECT 1 -- ${drop} TABLE t`).every((t) => t.value !== drop),
    );
    check('a SELECT is a read', classifyStatement('SELECT * FROM orders').kind === 'read');
    {
        const entry = (model: string, gib: number, passed: number): LeaderboardEntry => ({
            model, digest: 'd', parameters: '7B', quantization: 'Q4', sizeBytes: gib * 1024 ** 3,
            storefront: { passed, scored: 97 }, heldOut: { passed: 20, scored: 34 }, library: { passed: 10, scored: 12 },
            secondsPerCase: 1, harnessVersion: '1', measuredAt: '',
        });
        const small = entry('small', 4, 80);
        const big = entry('big', 18, 90);
        check('leaderboard: the overall score counts every case once', overall(small).passed === 90 && overall(small).scored === 109);
        check('leaderboard: best first', rank([small, big])[0] === big);
        check('leaderboard: a tie goes to the smaller model', rank([entry('b', 8, 80), small])[0] === small);
        check('leaderboard: a 7 GB model fits 8 GB, a 7.5 GB one does not', tierOf(7 * 1024 ** 3) === 8 && tierOf(7.5 * 1024 ** 3) === 12);
        check('leaderboard: too large for every size', tierOf(60 * 1024 ** 3) === null);
        const page = renderPage([small, big]);
        check('leaderboard: a model is not offered where it does not fit', !page.split('## Best for 24 GB')[0].includes('big'));
        check('leaderboard: with no results the page has no numbers', !/%/.test(renderPage([])));
        check('leaderboard: a model built on this machine is refused', refuseModel({ name: 'm', digest: 'd', size: 1, details: { parent_model: 'x.gguf' } }) !== null);
        check('leaderboard: a pulled model is accepted', refuseModel({ name: 'm', digest: 'd', size: 1, details: { parent_model: '' } }) === null);
        const report = (api: number, pass: number) => ({ outcomes: { pass, wrong_result: 0, invalid_sql: 0, guard_rejected: 0, api_error: api } }) as unknown as Parameters<typeof refuseRun>[0];
        check('leaderboard: a partial run is refused', refuseRun(report(0, 5), 97) !== null);
        check('leaderboard: a run with provider failures is refused', refuseRun(report(1, 96), 97) !== null);
        check('leaderboard: a whole run is kept', refuseRun(report(0, 97), 97) === null);
    }

    // Every one of these ran, or could have run, as something safer than it is.
    const hides: [string, 'mysql' | 'postgres' | 'sqlite'][] = [
        [`WITH x AS (SELECT 1) ${del} FROM t`, 'sqlite'],
        [`WITH x AS (SELECT 1) ${del} FROM t`, 'postgres'],
        [`WITH x AS (SELECT 1) UPDATE t SET a = 1`, 'mysql'],
        [`WITH a AS (INSERT INTO t VALUES (1) RETURNING *), b AS (${del} FROM t RETURNING *) SELECT * FROM b`, 'postgres'],
        [`SELECT E'\\''; ${del} FROM t; --'`, 'postgres'],
        [`/* /* */ ' */ SELECT 1; ${del} FROM t; --'`, 'postgres'],
        [`SELECT a[1 ; ${del} FROM t`, 'postgres'],
        [`SELECT 1 # it's\n; ${del} FROM t`, 'mysql'],
        [`SELECT 5 --1 ; ${del} FROM t`, 'mysql'],
        [`SELECT 1 /*! ; ${del} FROM t */`, 'mysql'],
        [`/*M!100100 ${del} FROM t */`, 'mysql'],
        [`SELECT '\\'' ; ${del} FROM t; -- '`, 'mysql'],
        [`SELECT 'a\\'; ${del} FROM t; -- '`, 'mysql'],
        [`SELECT "\\"" ; ${del} FROM t; -- "`, 'mysql'],
        [`SELECT "it's" ; ${del} FROM t; -- '`, 'mysql'],
        [`SELECT $$ ; ${del} FROM t; -- $$`, 'mysql'],
        [`SELECT a[1 ; ${del} FROM t`, 'mysql'],
        [`SELECT * FROM t INTO OUTFILE '/tmp/x'`, 'mysql'],
        ['SELECT * INTO copy FROM t', 'postgres'],
        [`ANALYZE ${del} FROM t`, 'mysql'],
        [`ANALYZE FORMAT=JSON ${del} FROM t`, 'mysql'],
        [`DESC ANALYZE ${del} FROM t`, 'mysql'],
        // Read past where its body ends, a CREATE would carry the next statement.
        [`CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END; ${del} FROM t`, 'sqlite'],
        [`CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1 AS case; END; ${del} FROM t`, 'postgres'],
        // One body cannot hold another: this is a column named begin, aliased atomic.
        [`CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT begin atomic FROM t; END; ${del} FROM t; SELECT 1; END`, 'postgres'],
        [`CREATE TRIGGER t AFTER INSERT ON a FOR EACH ROW EXECUTE FUNCTION f(); ${del} FROM t`, 'sqlite'],
        [`CREATE PROCEDURE p() BEGIN IF 1 THEN SELECT 1; END IF; END; ${del} FROM t`, 'mysql'],
    ];
    for (const [sql, dialect] of hides) {
        const got = classifyScript(sql, dialect).kind;
        check(`${dialect}: gated as destructive: ${JSON.stringify(sql)}`, got === 'destructive', got);
    }
    const harmless: [string, 'mysql' | 'postgres' | 'sqlite'][] = [
        ["SELECT 'it\\'s' FROM t", 'mysql'],
        ["SELECT * FROM t WHERE path LIKE 'C:\\\\%'", 'mysql'],
        ["SELECT '#x', \"it's\" FROM t -- note", 'mysql'],
        ['ANALYZE SELECT * FROM t', 'mysql'],
        ['EXPLAIN SELECT 1', 'mysql'],
        ['SHOW CREATE TABLE t', 'mysql'],
        ['WITH x AS (SELECT * FROM t FOR UPDATE) SELECT * FROM x', 'postgres'],
        ["WITH x AS (SELECT 1) SELECT replace(a, 'b', 'c') FROM t", 'sqlite'],
        ['WITH x AS (SELECT 1) SELECT * FROM t FOR UPDATE', 'postgres'],
        ["SELECT a[1], data #>> '{x}' FROM t /* a /* b */ c */", 'postgres'],
        ["SELECT 'C:\\' AS path", 'sqlite'],
    ];
    for (const [sql, dialect] of harmless) {
        const got = classifyScript(sql, dialect).kind;
        check(`${dialect}: still a read: ${JSON.stringify(sql)}`, got === 'read', got);
    }

    // With standard_conforming_strings off, which a role, a database, the
    // server or the session can set, Postgres takes a backslash escape in a
    // plain string, so 'a\'' ends at its third quote.
    process.stdout.write('\nPostgres with standard_conforming_strings off\n');
    for (const sql of [
        "SELECT set_config('standard_conforming_strings', 'off', false)",
        "SELECT pg_catalog.set_config('backslash_quote', 'on', false)",
        'SELECT "set_config"(\'standard_conforming_strings\', \'off\', true)',
        "SELECT * FROM set_config('standard_conforming_strings', 'off', false)",
        "WITH s AS (SELECT set_config('standard_conforming_strings', 'off', false)) SELECT * FROM s",
        "EXPLAIN ANALYZE SELECT set_config('standard_conforming_strings', 'off', false)",
    ]) {
        const c = classifyStatement(sql, 'postgres');
        check(`changes a setting, not a read: ${sql}`, c.kind === 'session', `${c.kind}, ${c.reason}`);
        check(`and asks first, even in a read: ${sql}`, evaluateScript(sql, 'guarded', 'ai', false, 'postgres').action === 'confirm');
    }
    for (const sql of [
        'SET standard_conforming_strings = off',
        'SET LOCAL standard_conforming_strings TO off',
        "SET SESSION backslash_quote = 'on'",
        'RESET standard_conforming_strings',
        'ALTER ROLE app SET standard_conforming_strings = off',
        'ALTER DATABASE shop SET standard_conforming_strings = off',
        'ALTER SYSTEM SET standard_conforming_strings = off',
    ]) {
        const kind = classifyStatement(sql, 'postgres').kind;
        check(`not a read: ${sql}`, kind !== 'read', kind);
    }
    for (const sql of [
        `SELECT 'a\\'' ; ${del} FROM t; --'`,
        `SELECT 'a\\'' ; COMMIT; ${del} FROM t; --'`,
        `SELECT 'x', 'a\\'' ; ${drop} TABLE t; --'`,
    ]) {
        const decision = evaluateScript(sql, 'guarded', 'ai', false, 'postgres');
        check(
            `a statement a backslash can hide is held, with the name typed: ${JSON.stringify(sql)}`,
            decision.kind === 'destructive' && decision.requireTypedConfirmation,
            `${decision.kind}, ${decision.reason}`,
        );
        check(`and never compiled to check it: ${JSON.stringify(sql)}`, classifyScript(sql, 'postgres').statements.every((s) => !canValidate(s, 'postgres')));
    }
    for (const [sql, kind] of [
        ["SELECT 'C:\\Users\\ada\\notes.txt' AS path", 'read'],
        ["SELECT 'C:\\Users\\' AS folder", 'read'],
        ["SELECT E'it\\'s', 'C:\\temp'", 'read'],
        ["UPDATE t SET folder = 'C:\\Users\\' WHERE id = 1", 'write'],
        ["UPDATE t SET folder = 'D:\\data\\x' WHERE id = 1; SELECT 'C:\\'", 'write'],
    ] as const) {
        const got = classifyScript(sql, 'postgres').kind;
        check(`a Windows path stays what it was: ${JSON.stringify(sql)}`, got === kind, got);
    }

    // Each engine's own rules for where a string, a comment or a name ends.
    // Read by another engine's, the statement after one could run unseen.
    process.stdout.write('\nquoting, by engine\n');
    {
        const quoting: [string, 'mysql' | 'postgres' | 'sqlite'][] = [
            // Only Postgres quotes with dollars. SQLite reads $x$ as a
            // parameter and MySQL as a name, and both run what is between.
            [`SELECT $x$; ${del} FROM t; SELECT $x$`, 'sqlite'],
            [`SELECT $$; ${del} FROM t; SELECT $$`, 'sqlite'],
            [`SELECT $tag$; ${del} FROM t; SELECT $tag$`, 'sqlite'],
            [`SELECT 1 AS $x$; ${del} FROM t; SELECT 1 AS $x$`, 'mysql'],
            [`SELECT 1 AS $$; ${del} FROM t; SELECT 1 AS $$`, 'mysql'],
            // A SQLite parameter written the TCL way runs on to the next ),
            // over quotes and parentheses.
            [`SELECT $a(') ; ${del} FROM t; SELECT $b(')`, 'sqlite'],
            [`SELECT :a(() ; ${del} FROM t`, 'sqlite'],
            [`SELECT @a::b(') ; ${del} FROM t; SELECT @b(')`, 'sqlite'],
            // Every engine reads a letter past ASCII, a no-break space
            // included, as part of a name.
            [`${del} FROM t AS éwhere`, 'sqlite'],
            [`${del} FROM t AS éwhere`, 'postgres'],
            [`${del} FROM t AS a\u00A0WHERE`, 'sqlite'],
            [`${del} FROM t AS a\u00A0WHERE`, 'postgres'],
            [`${del} FROM t AS a\u00A0WHERE`, 'mysql'],
            [`SELECT 1 AS é$x$; ${del} FROM t; SELECT 1 AS é$x$`, 'postgres'],
            [`SELECT 1 AS a\u00A0$x$; ${del} FROM t; SELECT 1 AS b\u00A0$x$`, 'postgres'],
            [`SELECT 1 \uFEFF$x$; ${del} FROM t; SELECT 1 \uFEFF$x$`, 'postgres'],
            [`SELECT $é$ ' $é$; ${del} FROM t; --'`, 'postgres'],
            // A Postgres string carried on to the next line is still an E
            // string, backslash escapes and all.
            [`SELECT E'a'\n'\\''; ${del} FROM t; --'`, 'postgres'],
            [`SELECT E'a' -- note\n  '\\''; ${del} FROM t; --'`, 'postgres'],
            // Postgres ends a -- comment at a carriage return.
            [`SELECT 1 -- x\r; ${del} FROM t`, 'postgres'],
            // MySQL starts a comment at -- and any control character, DEL too.
            [`SELECT 1 --\x7F'\n; ${del} FROM t; -- '`, 'mysql'],
            [`${del} FROM t --\x7FWHERE id = 1`, 'mysql'],
            // Read right already.
            [`SELECT 1 /* /* */ ; ${del} FROM t; -- */`, 'sqlite'],
            [`SELECT 1 /* /* */ ; ${del} FROM t; -- */`, 'mysql'],
            [`SELECT [a'b]; ${del} FROM t; --'`, 'sqlite'],
            ['SELECT `a``;`; ' + `${del} FROM t`, 'sqlite'],
            ['SELECT `a``;`; ' + `${del} FROM t`, 'mysql'],
            [`SELECT "a"";"; ${del} FROM t`, 'sqlite'],
            [`SELECT "a"";"; ${del} FROM t`, 'postgres'],
            [`SELECT 1 AS U&"a"";"; ${del} FROM t`, 'postgres'],
            [`SELECT U&'!0041\\' UESCAPE '!'; ${del} FROM t; --'`, 'postgres'],
            [`SELECT 'C:\\'; ${del} FROM t; --'`, 'sqlite'],
            [`SELECT 1 # x\n; ${del} FROM t`, 'mysql'],
            [`SELECT 1 /*!80000 , '*/' */ ; ${del} FROM t; -- '`, 'mysql'],
            [`SELECT 1 /*!99999 /* x */ ' */ ; ${del} FROM t; -- '`, 'mysql'],
        ];
        for (const [sql, dialect] of quoting) {
            const got = classifyScript(sql, dialect).kind;
            check(`${dialect}: gated as destructive: ${JSON.stringify(sql)}`, got === 'destructive', got);
        }

        for (const dialect of ['sqlite', 'mysql'] as const) {
            for (const quote of ['$x$', '$$', '$tag$']) {
                const script = `SELECT 1 AS ${quote}; ${del} FROM t; SELECT 1 AS ${quote}`;
                check(
                    `${dialect}: ${quote} quotes nothing, three statements`,
                    splitStatements(script, dialect).length === 3,
                    pieces(script, dialect),
                );
            }
        }
        check(
            'SQLite: the gate holds a delete between dollar signs for approval',
            evaluateScript(`SELECT $x$; ${del} FROM orders; SELECT $x$`, 'guarded', 'ai', false, 'sqlite').action === 'confirm',
        );
        check(
            "SQLite: a TCL parameter's parentheses hold no ; of the script's",
            pieces('SELECT $a(;) ; SELECT 2', 'sqlite') === sameAs('SELECT $a(;)', 'SELECT 2'),
            pieces('SELECT $a(;) ; SELECT 2', 'sqlite'),
        );
        check(
            'SQLite: an unterminated comment runs to the end',
            pieces(`SELECT 1; SELECT 2 /* ; ${del} FROM t`, 'sqlite') === sameAs('SELECT 1', `SELECT 2 /* ; ${del} FROM t`),
        );
        check(
            'SQLite: so does an unterminated string, which SQLite refuses whole',
            pieces(`SELECT 'x; ${del} FROM t`, 'sqlite') === sameAs(`SELECT 'x; ${del} FROM t`),
        );

        // Postgres reads as it did.
        check('Postgres: a dollar-quoted string holds its ;', pieces('SELECT $$a;b$$, $q$;$q$', 'postgres') === sameAs('SELECT $$a;b$$, $q$;$q$'));
        check('Postgres: $1 is a parameter', classifyStatement('SELECT * FROM t WHERE id = $1', 'postgres').kind === 'read');
        {
            const update = classifyStatement('UPDATE t SET a = $1 WHERE id = $2', 'postgres');
            check('Postgres: a write bounded by a parameter stays bounded', update.kind === 'write' && update.predicate === 'id = $2', JSON.stringify(update));
        }
        check(
            'Postgres: a name may hold a $, and quotes nothing',
            pieces(`SELECT 1 AS x$y$; ${del} FROM t; SELECT 1 AS z$y$`, 'postgres') === sameAs('SELECT 1 AS x$y$', `${del} FROM t`, 'SELECT 1 AS z$y$'),
        );
        check(
            'Postgres: a plain string carried on to the next line is still read whole',
            pieces("SELECT 'a'\n'b;c'; SELECT 2", 'postgres') === sameAs("SELECT 'a'\n'b;c'", 'SELECT 2'),
        );

        // Without a dialect the gate cannot know whose rules hold, so it reads
        // the script by each engine's and trusts none where they disagree.
        check(
            'no dialect: a delete between dollar signs is not a read',
            classifyScript(`SELECT $x$; ${del} FROM t; SELECT $x$`).kind === 'destructive',
        );
        check(
            'no dialect: a Postgres dollar-quoted body is not trusted either',
            classifyScript(`SELECT $$;$$; ${del} FROM t WHERE id = 1`).kind === 'destructive',
        );
        check(
            'no dialect: nor a MySQL comment that hides a statement from SQLite',
            classifyScript(`SELECT 1 # it's\n; ${del} FROM t`).kind === 'destructive',
        );
        check(
            'no dialect: one statement read the same by all three keeps its classification',
            JSON.stringify(classifyStatement(`${del} FROM t WHERE id = 1`)) ===
                JSON.stringify({ ...classifyStatement(`${del} FROM t WHERE id = 1`, 'sqlite'), dialect: undefined }),
        );
        check('no dialect: a read is still a read', classifyScript('SELECT a, "b" FROM t; SELECT 2').kind === 'read');
    }
    for (const sql of [`SELECT /*! '*/', 1 */ ; ${del} FROM t -- '`, `SELECT '\\'' ; ${del} FROM t; -- '`]) {
        const { statements } = classifyScript(sql, 'mysql');
        check(
            `MySQL: nothing is sent to EXPLAIN unapproved: ${JSON.stringify(sql)}`,
            statements.filter((s) => s.kind === 'unknown').every((s) => !canValidate(s, 'mysql')) && statements.some((s) => s.kind !== 'read'),
        );
    }
    check('MySQL: EXPLAIN is not asked of a write, which a read-only transaction refuses', !canValidate(classifyStatement('INSERT INTO t VALUES (1)', 'mysql'), 'mysql'));

    check(
        'UPDATE IGNORE names its table in MySQL',
        classifyStatement('UPDATE IGNORE orders SET a = 1 WHERE id = 1', 'mysql').table === 'orders',
    );

    check(
        "a MySQL '#' comment that hides the WHERE leaves the DELETE unbounded",
        classifyStatement(`${del} FROM orders # WHERE id = 1`).unbounded === true,
    );
    check(
        "a '#' on the line before the WHERE does not hide it",
        classifyStatement(`${del} FROM orders # note\nWHERE id = 1`).predicate === 'id = 1',
    );
    check(
        "a '#' inside a string is text",
        classifyStatement(`${del} FROM orders WHERE note = '# x'`).unbounded === false,
    );
    check(
        'a MySQL UPDATE with ORDER BY and LIMIT but no WHERE is unbounded',
        classifyStatement('UPDATE `order items` SET qty = 0 ORDER BY id LIMIT 1').unbounded === true,
    );
    check(
        'a plain EXPLAIN is a read',
        classifyStatement('EXPLAIN SELECT * FROM orders').kind === 'read',
    );
    check(
        'EXPLAIN ANALYZE of a write is destructive, not a read',
        classifyStatement(`EXPLAIN ANALYZE ${del} FROM orders`).kind === 'destructive',
        'ANALYZE executes the statement it claims to be explaining',
    );
    check(
        'EXPLAIN with an option list is caught too',
        classifyStatement(`EXPLAIN (ANALYZE, BUFFERS) ${del} FROM orders`).kind === 'destructive',
    );
    check(
        'a read-only CTE is a read',
        classifyStatement('WITH x AS (SELECT 1 AS a) SELECT a FROM x').kind === 'read',
    );
    check(
        'a data-modifying CTE is classified by its write branch',
        classifyStatement(`WITH x AS (${del} FROM t RETURNING *) SELECT * FROM x`).kind ===
            'destructive',
        'Postgres allows a write inside a CTE, behind a harmless-looking WITH',
    );
    check(
        'a bounded write inside a CTE is not called unbounded',
        classifyStatement(`WITH x AS (${del} FROM t WHERE id = 1 RETURNING *) SELECT * FROM x`)
            .kind === 'write',
        'the branch is re-classified on its own so its WHERE counts as top-level',
    );
    check(
        'a WHERE belonging only to a subquery does not bound the statement',
        classifyStatement('UPDATE t SET x = (SELECT y FROM z WHERE q = 1)').unbounded,
        'this rewrites every row in t; a substring search for WHERE calls it safe',
    );
    check(
        'a real WHERE bounds the statement',
        classifyStatement(`${del} FROM t WHERE id = 1`).kind === 'write',
    );
    check(
        'an unqualified row removal is destructive',
        classifyStatement(`${del} FROM t`).unbounded,
    );
    check(
        'an unqualified UPDATE is destructive',
        classifyStatement('UPDATE t SET x = 1').unbounded,
    );
    check(
        'removing a table is destructive',
        classifyStatement(`${drop} TABLE t`).kind === 'destructive',
    );
    check('TRUNCATE is destructive', classifyStatement('TRUNCATE TABLE t').kind === 'destructive');
    check(
        'ALTER that adds a column is DDL',
        classifyStatement('ALTER TABLE t ADD COLUMN c TEXT').kind === 'ddl',
    );
    check(
        'ALTER that removes a column is destructive',
        classifyStatement(`ALTER TABLE t ${drop} COLUMN c`).kind === 'destructive',
    );
    // A DROP inside an ALTER that removes a rule rather than data is a schema
    // change: no typed confirmation, no "destroys data".
    for (const [form, sql] of [
        ['NOT NULL', `ALTER TABLE users ALTER COLUMN email ${drop} NOT NULL`],
        ['a default', `ALTER TABLE users ALTER COLUMN email ${drop} DEFAULT`],
        ['a constraint', `ALTER TABLE users ${drop} CONSTRAINT IF EXISTS users_email_key`],
        ['a generated expression', `ALTER TABLE t ALTER COLUMN total ${drop} EXPRESSION`],
        ['an identity', `ALTER TABLE t ALTER COLUMN id ${drop} IDENTITY IF EXISTS`],
    ]) {
        const c = classifyStatement(sql);
        check(`ALTER that drops ${form} is DDL and keeps its rows`, c.kind === 'ddl' && !c.unbounded);
    }
    check(
        'ALTER that drops a column without the COLUMN keyword is destructive',
        classifyStatement(`ALTER TABLE t ${drop} c`).kind === 'destructive',
    );
    check(
        'ALTER that drops a column IF EXISTS is destructive',
        classifyStatement(`ALTER TABLE t ${drop} IF EXISTS c`).kind === 'destructive',
    );
    check(
        'one column drop among harmless drops makes the ALTER destructive',
        classifyStatement(`ALTER TABLE t ${drop} CONSTRAINT k, ${drop} COLUMN c`).unbounded,
    );
    check(
        'an ALTER that drops nothing it recognises stays destructive',
        classifyStatement(`ALTER TYPE address ${drop} ATTRIBUTE zip`).kind === 'destructive',
    );
    // losesData: the narrower question Star's sweat asks.
    for (const [sql, loses] of [
        [`UPDATE users SET paid = 1`, true],
        [`${del} FROM users`, true],
        [`${del} FROM users WHERE id = 3`, false],
        [`TRUNCATE logs`, true],
        [`${drop} TABLE IF EXISTS tmp`, true],
        [`${drop} SCHEMA app`, true],
        [`ALTER TABLE users ${drop} COLUMN age`, true],
        [`ALTER TABLE users ALTER COLUMN email ${drop} NOT NULL`, false],
        [`${drop} INDEX idx_users_email`, false],
        [`${drop} VIEW active_users`, false],
        [`${drop} MATERIALIZED VIEW totals`, false],
        [`${drop} FUNCTION f()`, false],
        [`${drop} TYPE mood CASCADE`, true],
        [`SELECT 1`, false],
    ] as const) {
        check(`${loses ? 'loses' : 'keeps'} data: ${sql.replace(drop, 'DROP').replace(del, 'DELETE')}`, losesData(classifyStatement(sql)) === loses);
    }
    check(
        'the reason says what goes and that the data stays',
        classifyStatement(`ALTER TABLE users ALTER COLUMN email ${drop} NOT NULL, ALTER COLUMN name ${drop} DEFAULT`).reason ===
            'drops NOT NULL and a default from users; every row and value stays',
    );
    check(
        'an unrecognised statement is not waved through',
        classifyStatement('FROBNICATE t').kind === 'unknown',
    );
    // SQLite reads `PRAGMA query_only(0)` as `PRAGMA query_only = 0`, and
    // applies the setting while it compiles, so EXPLAIN alone is enough.
    for (const sql of [
        'PRAGMA query_only(0)',
        'PRAGMA "query_only"(false)',
        'PRAGMA main.user_version(5)',
        'PRAGMA main."query_only" (0)',
        'EXPLAIN PRAGMA query_only = 0',
        'EXPLAIN QUERY PLAN PRAGMA query_only(0)',
    ]) {
        const c = classifyStatement(sql, 'sqlite');
        check(`a PRAGMA that sets a value is a setting, not a read: ${sql}`, c.kind === 'session' && c.verb === 'PRAGMA', `${c.kind} ${c.verb}`);
    }
    for (const sql of [
        'PRAGMA query_only',
        'PRAGMA table_info(t)',
        'PRAGMA main.table_info("t")',
        'PRAGMA foreign_key_check(t)',
        'PRAGMA index_list(t)',
        'PRAGMA integrity_check(10)',
        'EXPLAIN PRAGMA table_info(t)',
    ]) {
        check(`a PRAGMA that reports on what it names is a read: ${sql}`, classifyStatement(sql, 'sqlite').kind === 'read', classifyStatement(sql, 'sqlite').kind);
    }
    // With no value, most pragmas report one. These change the file anyway,
    // and a pragma LiteDB does not know is not taken for a read.
    for (const sql of [
        'PRAGMA optimize',
        'PRAGMA main.optimize',
        'PRAGMA "optimize"',
        'PRAGMA incremental_vacuum',
        'PRAGMA wal_checkpoint',
        'PRAGMA shrink_memory',
        'PRAGMA some_future_pragma',
        'EXPLAIN PRAGMA optimize',
    ]) {
        const c = classifyStatement(sql, 'sqlite');
        check(`a bare PRAGMA that may write is a setting, not a read: ${sql}`, c.kind === 'session' && c.verb === 'PRAGMA', `${c.kind} ${c.verb}`);
        check(`and a file copy refuses it: ${sql}`, evaluateScript(sql, 'yolo', 'user', true, 'sqlite').action === 'block');
    }
    for (const sql of ['PRAGMA query_only', 'PRAGMA foreign_keys', 'PRAGMA main.journal_mode', 'PRAGMA "user_version"', 'PRAGMA integrity_check', 'PRAGMA table_list']) {
        check(`a bare PRAGMA that only reports is a read: ${sql}`, classifyStatement(sql, 'sqlite').kind === 'read', classifyStatement(sql, 'sqlite').kind);
    }
    check(
        'a PRAGMA that sets a value is never compiled to check or explain it',
        !canValidate(classifyStatement('PRAGMA query_only(0)', 'sqlite'), 'sqlite') &&
            !canValidate(classifyStatement('PRAGMA query_only = 0', 'sqlite'), 'sqlite') &&
            canValidate(classifyStatement('PRAGMA table_info(t)', 'sqlite'), 'sqlite'),
        'EXPLAIN PRAGMA query_only = 0 makes the change it was asked to check',
    );
    check(
        'the target keeps the casing it was written with',
        classifyStatement(`${del} FROM "Orders" WHERE id = 1`).table === '"Orders"',
        'uppercasing it would build a count query naming a table that does not exist',
    );
    check(
        'a script is gated by its worst statement',
        classifyScript(`SELECT 1; ${del} FROM t WHERE id = 1; ${drop} TABLE x`).kind ===
            'destructive',
    );
    {
        // Creating it changes no rows; the reason says it runs later.
        const trigger = classifyStatement(`CREATE TEMP TRIGGER purge AFTER INSERT ON orders BEGIN ${del} FROM log; END`, 'sqlite');
        check(
            'a trigger is a schema change named for the trigger, not TEMP',
            trigger.kind === 'ddl' && trigger.table === 'purge' && trigger.reason === 'creates the trigger purge, which runs each time it fires',
            `${trigger.kind}, ${trigger.table}, ${trigger.reason}`,
        );
    }
    check(
        'a MySQL procedure is named past its DEFINER',
        classifyStatement('CREATE DEFINER=`app`@`%` PROCEDURE tidy() BEGIN SELECT 1; END', 'mysql').table === 'tidy',
    );
    check(
        'a MySQL event says it runs on its schedule',
        classifyStatement('CREATE EVENT IF NOT EXISTS purge ON SCHEDULE EVERY 1 DAY DO SET @runs = @runs + 1', 'mysql').reason ===
            'creates the event purge, which runs on its schedule',
    );
    {
        // Read as an ALTER TABLE, the DROP in the body made this "drops part of EVENT".
        const event = classifyStatement('ALTER DEFINER=CURRENT_USER EVENT purge ON SCHEDULE EVERY 1 DAY ENABLE', 'mysql');
        check(
            'a MySQL ALTER EVENT is named for its event, and runs on its schedule',
            event.kind === 'ddl' && event.table === 'purge' && event.reason === 'changes the event purge, which runs on its schedule',
            `${event.kind}, ${event.table}, ${event.reason}`,
        );
    }
    {
        // An event's body runs on its schedule with nobody asked again, and
        // AT CURRENT_TIMESTAMP is seconds away: the body is gated as itself.
        const drops = [
            `ALTER EVENT e ON SCHEDULE AT CURRENT_TIMESTAMP DO ${drop} TABLE users`,
            `CREATE EVENT e ON SCHEDULE AT CURRENT_TIMESTAMP DO ${drop} TABLE users`,
            `ALTER DEFINER=CURRENT_USER EVENT e DO BEGIN ${drop} TABLE users; END`,
            `CREATE DEFINER=\`app\`@\`%\` EVENT IF NOT EXISTS e ON SCHEDULE EVERY 1 HOUR DO BEGIN DECLARE n INT; SELECT COUNT(*) INTO n FROM users FOR UPDATE; IF n > 0 THEN ${drop} TABLE users; END IF; END`,
        ];
        for (const sql of drops) {
            const event = classifyStatement(sql, 'mysql');
            const decision = evaluateScript(sql, 'guarded', 'ai', false, 'mysql');
            check(
                `an event whose body drops a table is destructive, and the name is typed: ${sql}`,
                event.kind === 'destructive' && event.unbounded && event.table === 'users' && decision.requireTypedConfirmation,
                `${event.kind}, ${event.unbounded}, ${event.table}, ${event.reason}`,
            );
        }
        check(
            'the reason says the event runs it',
            classifyStatement(drops[0], 'mysql').reason === 'changes the event e, which runs on its schedule: permanently removes the table users',
            classifyStatement(drops[0], 'mysql').reason,
        );
        const unbounded = classifyStatement(`CREATE EVENT purge ON SCHEDULE EVERY 1 DAY DO ${del} FROM log`, 'mysql');
        check('a body with no WHERE is unbounded', unbounded.kind === 'destructive' && unbounded.unbounded, `${unbounded.kind}, ${unbounded.unbounded}`);
        const bounded = classifyStatement(`ALTER EVENT purge DO ${del} FROM log WHERE age > 30`, 'mysql');
        check('a bounded body is a write, still asked', bounded.kind === 'write' && !bounded.unbounded && evaluateScript(bounded.sql, 'guarded', 'ai', false, 'mysql').action === 'confirm', `${bounded.kind}, ${bounded.reason}`);
        for (const sql of [
            'ALTER EVENT purge DISABLE',
            'ALTER EVENT purge RENAME TO tidy',
            "CREATE EVENT tidy ON SCHEDULE EVERY 1 DAY DO SELECT replace(note, 'a', 'b') FROM log FOR UPDATE",
            'CREATE EVENT bump ON SCHEDULE EVERY 1 DAY DO SET @n = NEW.update + 1',
        ]) {
            const event = classifyStatement(sql, 'mysql');
            check(`an event whose body only reads stays a schema change: ${sql}`, event.kind === 'ddl' && !event.unbounded, `${event.kind}, ${event.reason}`);
        }
        const call = classifyStatement('CREATE EVENT nightly ON SCHEDULE EVERY 1 DAY DO CALL tidy()', 'mysql');
        check('an event that calls a procedure is unrecognised, as CALL is', call.kind === 'unknown', call.kind);
    }
    check(
        'CREATE OR REPLACE says it may replace one',
        classifyStatement('CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END', 'postgres').reason ===
            'creates or replaces the function f, which runs each time it is called',
    );

    // --------------------------------------------------------------- policy ---
    process.stdout.write('\npolicy\n');

    check(
        'read-only blocks a write',
        evaluateScript(`${del} FROM t WHERE id = 1`, 'read-only', 'user').action === 'block',
    );
    check(
        'read-only still allows a read',
        evaluateScript('SELECT 1', 'read-only', 'user').action === 'allow',
    );
    check(
        'guarded asks before a write',
        evaluateScript(`${del} FROM t WHERE id = 1`, 'guarded', 'user').action === 'confirm',
    );
    check(
        'guarded does not ask before a read',
        evaluateScript('SELECT 1', 'guarded', 'user').action === 'allow',
    );
    check(
        'unrestricted runs a user write unattended',
        evaluateScript(`${del} FROM t WHERE id = 1`, 'unrestricted', 'user').action === 'allow',
    );
    check(
        'unrestricted does NOT extend to generated SQL',
        evaluateScript(`${del} FROM t WHERE id = 1`, 'unrestricted', 'ai').action === 'confirm',
        'the AI policy floor is the reason to run a model through this app',
    );
    check(
        'an unbounded destructive statement demands typed confirmation',
        evaluateScript(`${del} FROM t`, 'guarded', 'user').requireTypedConfirmation,
    );
    check(
        'a bounded write does not',
        !evaluateScript(`${del} FROM t WHERE id = 1`, 'guarded', 'user').requireTypedConfirmation,
        'a row count is a better safeguard than friction',
    );
    {
        const notNull = `ALTER TABLE users ALTER COLUMN email ${drop} NOT NULL`;
        const guarded = evaluateScript(notNull, 'guarded', 'user');
        check(
            'dropping NOT NULL still asks, but without typed confirmation',
            guarded.action === 'confirm' && !guarded.requireTypedConfirmation && guarded.kind === 'ddl',
        );
        check('Read-only still refuses it', evaluateScript(notNull, 'read-only', 'user').action === 'block');
        check(
            'dropping a column still demands typed confirmation',
            evaluateScript(`ALTER TABLE users ${drop} COLUMN email`, 'guarded', 'user').requireTypedConfirmation,
        );
    }
    check(
        'an unrecognised statement is gated as destructive',
        evaluateScript('FROBNICATE t', 'read-only', 'user').action === 'block',
    );
    check(
        'YOLO allows a destructive statement outright',
        evaluateScript(`${drop} TABLE orders`, 'yolo', 'user').action === 'allow',
    );
    check(
        'YOLO is the one policy that waives the AI floor',
        evaluateScript(`${drop} TABLE orders`, 'yolo', 'ai').action === 'allow',
        'every other policy floors generated SQL at guarded',
    );
    check(
        'YOLO still requires something to run',
        evaluateScript('   ', 'yolo', 'ai').action === 'block',
    );
    {
        // A role's read-only default and time limit are settings any session
        // can change, so docs/least-privilege.md has the grants hold the line
        // and LiteDB hold the SET that would lift them.
        const lifts = [
            ['SET default_transaction_read_only = off', 'postgres'],
            ['SET statement_timeout = 0', 'postgres'],
            ['SET SESSION max_execution_time = 0', 'mysql'],
            ['SET max_statement_time = 0', 'mysql'],
        ] as const;
        const loose: string[] = [];
        for (const [sql, dialect] of lifts) {
            const kind = classifyStatement(sql, dialect).kind;
            const asks = (['guarded', 'unrestricted'] as const).every((policy) => evaluateScript(sql, policy, 'ai', false, dialect).action === 'confirm');
            const refused = evaluateScript(sql, 'read-only', 'ai', false, dialect).action === 'block';
            if (kind !== 'session' || !asks || !refused) loose.push(`${sql}: ${kind}`);
        }
        check(
            "an agent's SET that lifts a role's limits waits for approval, and Read-only refuses it",
            loose.length === 0,
            loose.join('; '),
        );
    }
    {
        // A CSV, Excel or JSON file's copy. Save as SQLite database writes it
        // out as the app's own statements, which never pass through here; what
        // does pass, the same statements included, is a read or nothing.
        const writes = [
            `${del} FROM t WHERE id = 1`,
            'INSERT INTO t VALUES (1)',
            `${drop} TABLE t`,
            'CREATE TABLE copy AS SELECT * FROM t',
            "VACUUM INTO '/tmp/sales.sqlite'",
            'PRAGMA query_only = OFF',
            'PRAGMA query_only(0)',
            'EXPLAIN PRAGMA query_only = 0',
            "ATTACH '/tmp/other.db' AS other",
            'FROBNICATE t',
        ];
        const through: string[] = [];
        for (const policy of ['read-only', 'guarded', 'unrestricted', 'yolo'] as const) {
            for (const provenance of ['user', 'ai'] as const) {
                for (const sql of writes) {
                    const decision = evaluateScript(sql, policy, provenance, true, 'sqlite');
                    if (decision.action !== 'block' || decision.appliedPolicy !== 'read-only') through.push(`${policy} ${provenance}: ${sql}`);
                }
                if (evaluateScript('SELECT * FROM t', policy, provenance, true, 'sqlite').action !== 'allow') {
                    through.push(`${policy} ${provenance}: a read was refused`);
                }
            }
        }
        check(
            'a file copy refuses every write under every policy, YOLO and generated SQL included',
            through.length === 0,
            through.join('; '),
        );
        check(
            'a whole script that turns the lock off and writes is refused too',
            evaluateScript("PRAGMA query_only = OFF; VACUUM INTO '/tmp/x.sqlite'; PRAGMA query_only = ON", 'yolo', 'user', true, 'sqlite').action === 'block',
        );
        check(
            'the refusal points at Save as SQLite database',
            /Save as SQLite database/.test(evaluateScript('INSERT INTO t VALUES (1)', 'guarded', 'user', true, 'sqlite').reason),
        );
        check(
            'without the lock YOLO still runs it: the lock is what refuses',
            evaluateScript(`${drop} TABLE t`, 'yolo', 'user', false, 'sqlite').action === 'allow',
        );
    }

    // ------------------------------------------------------------ validator ---
    process.stdout.write('\nvalidator\n');

    check(
        'the validator compiles rather than runs',
        buildValidateQuery(`${del} FROM orders`) === `EXPLAIN ${del} FROM orders`,
    );
    check(
        'the validator never uses ANALYZE',
        !/ANALYZE/i.test(buildValidateQuery(`${del} FROM orders`)),
        'EXPLAIN ANALYZE would execute the statement it claims to be checking',
    );
    check(
        'a trailing semicolon does not break the wrapper',
        buildValidateQuery('SELECT 1;') === 'EXPLAIN SELECT 1',
    );
    check(
        'writes are validated, not skipped',
        canValidate(classifyStatement('UPDATE orders SET status = 1 WHERE id = 2'), 'sqlite'),
        'checking only reads is what made the old repair loop useless',
    );
    check(
        'Postgres skips utility statements it cannot explain',
        !canValidate(classifyStatement('CREATE TABLE t (a int)'), 'postgres'),
        'reporting an unexplainable statement as invalid would have the model fix working SQL',
    );
    // Measured against Postgres 16: it rejects these at the grammar, with
    // `syntax error at or near "TRUNCATE"`, indistinguishable from a real
    // defect. A kind-based check let them through (TRUNCATE is destructive,
    // COPY is a write), so a valid statement was reported to the model as
    // broken.
    check(
        'Postgres skips TRUNCATE, which it cannot explain despite it being a write',
        !canValidate(classifyStatement('TRUNCATE orders'), 'postgres'),
    );
    check(
        'Postgres skips COPY, which it cannot explain despite it being a write',
        !canValidate(classifyStatement('COPY orders TO stdout'), 'postgres'),
    );
    check(
        'SQLite still checks TRUNCATE-shaped statements, because it can explain anything',
        canValidate(classifyStatement(`${del} FROM orders`), 'sqlite'),
    );
    check(
        'the verbs Postgres can explain are all allowed',
        ['SELECT id FROM t', 'INSERT INTO t (a) VALUES (1)', 'UPDATE t SET a=1',
         `${del} FROM t`, 'VALUES (1)', 'WITH x AS (SELECT 1 AS a) SELECT a FROM x',
         'TABLE t'].every((sql) => canValidate(classifyStatement(sql), 'postgres')),
    );
    check(
        'SQLite validates DDL, which it can explain',
        canValidate(classifyStatement('CREATE TABLE t (a int)'), 'sqlite'),
    );
    check(
        'an EXPLAIN is not wrapped in another EXPLAIN',
        !canValidate(classifyStatement('EXPLAIN SELECT 1'), 'sqlite'),
    );
    check(
        'a statement with no recognisable verb is still checked',
        canValidate(classifyStatement('SELEC * FROM orders'), 'sqlite') &&
            canValidate(classifyStatement('SELEC * FROM orders'), 'postgres'),
        'unknown is where the classifier has no opinion and the engine has a good one',
    );

    // -------------------------------------------------------- impact preview ---
    process.stdout.write('\nimpact preview\n');

    check(
        'a bounded write yields an exact count query',
        buildCountQuery(classifyStatement(`${del} FROM orders WHERE status = 'void'`)) ===
            "SELECT COUNT(*) FROM orders WHERE status = 'void'",
    );
    check(
        'an unbounded write yields no count query',
        buildCountQuery(classifyStatement(`${del} FROM orders`)) === null,
        'there is no predicate to count, and the answer is the whole table',
    );
    check(
        'the count query is itself read-only',
        guardReadOnly(buildCountQuery(classifyStatement(`${del} FROM orders WHERE id > 5`)) ?? '')
            .ok,
    );
    check(
        'the EXPLAIN preview never uses ANALYZE',
        !/ANALYZE/i.test(buildExplainQuery(`${del} FROM orders`, 'postgres')) &&
            !/ANALYZE/i.test(buildExplainQuery(`${del} FROM orders`, 'sqlite')),
        'EXPLAIN ANALYZE would execute the statement the dialog is asking permission for',
    );
    check(
        'the table-size probe is bounded',
        buildTableCountQuery(classifyStatement(`${del} FROM orders`)) ===
            `SELECT COUNT(*) FROM (SELECT 1 FROM orders LIMIT ${ROW_PROBE_LIMIT}) sub`,
        'an unbounded COUNT(*) hangs the dialog on a large table',
    );
    check(
        'the table-size probe is itself read-only',
        guardReadOnly(buildTableCountQuery(classifyStatement(`${del} FROM orders`)) ?? '').ok,
    );

    // --------------------------------------------------------------- compare ---
    process.stdout.write('\ncompare\n');

    check(
        'unordered sets match regardless of row order',
        compareResultSets([[2], [1]], [[1], [2]], { ordered: false }).equal,
    );
    check(
        'ordered sets respect row order',
        !compareResultSets([[2], [1]], [[1], [2]], { ordered: true }).equal,
    );
    check(
        'numeric text equals the same number',
        compareResultSets([['188.00']], [[188]], { ordered: false }).equal,
        'Postgres NUMERIC and SQLite REAL must compare equal',
    );
    check(
        'float noise within precision is tolerated',
        compareResultSets([[1 / 3]], [[0.3333333333]], { ordered: false }).equal,
    );
    check(
        'row count mismatch fails',
        !compareResultSets([[1]], [[1], [2]], { ordered: false }).equal,
    );
    check(
        'column count mismatch fails',
        !compareResultSets([[1, 2]], [[1]], { ordered: false }).equal,
    );
    check(
        'two empty result sets match',
        compareResultSets([], [], { ordered: false }).equal,
    );
    check(
        'null is distinct from zero',
        !compareResultSets([[null]], [[0]], { ordered: false }).equal,
    );

    // --------------------------------------------------------------- fixture ---
    process.stdout.write('\nfixture\n');

    const fixture = await createSqliteFixture();

    try {
        const tables = fixture.schema.tables.map((t) => t.name).sort();
        check(
            'introspects all seven tables',
            tables.length === 7,
            `saw ${tables.length}: ${tables.join(', ')}`,
        );

        const pkTables = fixture.schema.tables.filter((t) =>
            t.columns.some((c) => c.isPrimaryKey),
        );
        check('detects primary keys', pkTables.length === 7);

        const rows = await fixture.run('SELECT COUNT(*) FROM customers');
        check('executes a query and returns arrays', rows[0][0] === 8, `got ${JSON.stringify(rows)}`);

        const dupes = await fixture.run('SELECT o.id, c.id FROM orders o JOIN customers c ON c.id = o.customer_id LIMIT 1');
        check(
            'preserves duplicate column names',
            dupes[0].length === 2,
            'positional arrays are required; object rows would collapse both id columns into one',
        );

        let blocked = false;
        try {
            await fixture.run(`${writeVerb} FROM orders`);
        } catch {
            blocked = true;
        }
        check(
            'read-only connection physically rejects a write',
            blocked,
            'the engine is the second safety layer and must not depend on the guard',
        );

        // ---------------------------------------------- impact against a real db ---
        // The builders are asserted above in isolation. This runs them against
        // a real engine, because the number the approval dialog shows has to be
        // right, not merely well-formed.
        const voidedStatement = classifyStatement(
            `${writeVerb} FROM orders WHERE status = 'cancelled'`,
        );
        const impact = await previewStatement(voidedStatement, 'sqlite', (sql) => fixture.run(sql));

        const [[actual]] = await fixture.run(
            "SELECT COUNT(*) FROM orders WHERE status = 'cancelled'",
        );
        const [[total]] = await fixture.run('SELECT COUNT(*) FROM orders');

        check(
            'the previewed count matches what the predicate really matches',
            impact.exactRows === Number(actual),
            `preview said ${impact.exactRows}, the database says ${String(actual)}`,
        );
        check(
            'the preview reports the table total as the denominator',
            impact.tableRows === Number(total),
            `preview said ${impact.tableRows}, the database says ${String(total)}`,
        );
        check(
            'a bounded write does not report affecting the whole table',
            impact.exactRows !== null && impact.tableRows !== null && impact.exactRows < impact.tableRows,
            'if these were equal the dialog would warn about the wrong thing',
        );
        check('the preview returns a query plan', (impact.plan ?? '').length > 0);
        // As an agent's connection answers: EXPLAIN of a write is refused there.
        const readOnlyRun = (sql: string) => (/^EXPLAIN/.test(sql) ? Promise.reject(new Error('this run is read-only')) : fixture.run(sql));
        const added: [string, number | null][] = [
            ["INSERT INTO orders (status) VALUES ('new'), ('(new), (old)')", 2],
            ['INSERT INTO orders DEFAULT VALUES', 1],
            ["INSERT INTO orders (status) SELECT status FROM orders WHERE status = 'cancelled' -- again", Number(actual)],
            ["INSERT INTO orders (status) WITH x AS (SELECT 1 AS n) SELECT 'new' FROM x RETURNING id;", 1],
            ["INSERT INTO orders (status) VALUES ('new') ON CONFLICT DO NOTHING", null],
            ["INSERT OR IGNORE INTO orders (status) SELECT status FROM orders", null],
        ];
        for (const [sql, want] of added) {
            const { exactRows, error } = await previewStatement(classifyStatement(sql), 'sqlite', readOnlyRun);
            check(`an INSERT's rows are counted: ${sql}`, exactRows === want && (want === null || error === null), `${exactRows}, ${error}`);
        }
        check('the preview reports no error', impact.error === null, impact.error ?? '');

        const unboundedImpact = await previewStatement(
            classifyStatement(`${writeVerb} FROM orders`),
            'sqlite',
            (sql) => fixture.run(sql),
        );
        check(
            'an unbounded write reports the whole table as its impact',
            unboundedImpact.exactRows === Number(total),
            'there is no predicate to count, so the answer is every row',
        );
        check(
            'a small table is not reported as capped',
            impact.tableRowsCapped === false && unboundedImpact.tableRowsCapped === false,
        );

        const cappedImpact = await previewStatement(
            classifyStatement(`${writeVerb} FROM orders`),
            'sqlite',
            async (sql) => (sql.includes(`LIMIT ${ROW_PROBE_LIMIT}`) ? [[ROW_PROBE_LIMIT]] : []),
        );
        check(
            'hitting the probe limit is marked capped, not exact',
            cappedImpact.tableRowsCapped &&
                cappedImpact.tableRows === ROW_PROBE_LIMIT - 1 &&
                cappedImpact.exactRows === null,
            'copying 201 into exactRows would invent a census the probe never finished',
        );

        // ------------------------------------- validating writes without running them ---
        // The connection here is physically read-only, which makes it the
        // sharpest possible proof that validation does not execute: a bare
        // write is refused by the engine, while the same write compiles fine.
        let bareWriteRefused = false;
        try {
            await fixture.run('UPDATE orders SET status = 1');
        } catch {
            bareWriteRefused = true;
        }
        check('the fixture refuses a bare write', bareWriteRefused);

        const validWrite = await validateScript(
            "UPDATE orders SET status = 'x' WHERE id = 1",
            'sqlite',
            (sql) => fixture.run(sql),
        );
        check(
            'a valid write compiles on a read-only connection',
            validWrite === null,
            validWrite ? `reported: ${validWrite.error}` : '',
        );

        const badColumn = await validateScript(
            'UPDATE orders SET nonexistent_column = 1 WHERE id = 1',
            'sqlite',
            (sql) => fixture.run(sql),
        );
        check(
            'an unknown column in a write is caught before it runs',
            badColumn !== null && /nonexistent_column/i.test(badColumn.error),
            badColumn ? badColumn.error : 'no error reported',
        );

        const badSyntax = await validateScript('SELEC * FROM orders', 'sqlite', (sql) =>
            fixture.run(sql),
        );
        check('a syntax error is caught', badSyntax !== null);

        const validRead = await validateScript(
            'SELECT id FROM orders WHERE status IS NOT NULL',
            'sqlite',
            (sql) => fixture.run(sql),
        );
        check('valid SQL reports no error', validRead === null);

        // ------------------------------------------------------- golden set ---
        process.stdout.write('\ngolden set\n');

        const cases = loadCases();
        check('loads cases without duplicate ids', cases.length > 0, `${cases.length} cases`);

        // The self-test builds the storefront fixture, so cases written against a
        // different fixture cannot be executed here.
        const sqliteCases = applicableCases(cases, 'sqlite').filter(
            (c) => (c.fixture ?? 'storefront') === 'storefront',
        );
        check(
            'every storefront case applies to sqlite',
            sqliteCases.length > 0 && sqliteCases.length <= cases.length,
            `${sqliteCases.length} of ${cases.length}`,
        );

        let referenceFailures = 0;
        for (const evalCase of sqliteCases) {
            const sql = referenceSqlFor(evalCase, 'sqlite');
            if (!sql) continue;
            const verdict = guardReadOnly(sql);
            if (!verdict.ok) {
                referenceFailures++;
                process.stdout.write(`       ${evalCase.id}: ${verdict.reason}\n`);
            }
        }
        check(
            'every reference query passes the guard',
            referenceFailures === 0,
            `${referenceFailures} reference(s) rejected`,
        );

        // A reference compared against itself must always pass. If this fails the
        // comparator is broken and every accuracy number is meaningless.
        let selfCompareFailures = 0;
        for (const evalCase of sqliteCases) {
            const sql = referenceSqlFor(evalCase, 'sqlite');
            if (!sql) continue;
            const a = await fixture.run(sql);
            const b = await fixture.run(sql);
            const verdict = compareResultSets(a, b, { ordered: evalCase.ordered ?? false });
            if (!verdict.equal) {
                selfCompareFailures++;
                process.stdout.write(`       ${evalCase.id}: ${verdict.reason}\n`);
            }
        }
        check(
            'every reference scores as a pass against itself',
            selfCompareFailures === 0,
            `${selfCompareFailures} case(s) failed self-comparison`,
        );

        // -------------------------------------------------- sample values ---
        // These rules decide what real cell data leaves the machine. The first
        // implementation shipped every customer name and every date into the
        // prompt; nothing caught it because nothing tested it.
        process.stdout.write('\nsample values\n');

        check(
            'samples a low-cardinality text column',
            isSampleCandidate({ name: 'country', type: 'TEXT' }),
        );
        check(
            'never samples a primary key',
            !isSampleCandidate({ name: 'id', type: 'INTEGER', isPrimaryKey: true }),
        );
        check(
            'samples one column of a key of several, such as the domain of a table of codes',
            isSampleCandidate({ name: 'domain', type: 'TEXT', isPrimaryKey: true }, 2),
        );
        check(
            'never samples a numeric column',
            !isSampleCandidate({ name: 'price', type: 'REAL' }),
        );
        check(
            'never samples a column named like PII',
            !isSampleCandidate({ name: 'email', type: 'TEXT' }) &&
                !isSampleCandidate({ name: 'password_hash', type: 'TEXT' }),
        );
        check(
            'never samples a free-text column',
            !isSampleCandidate({ name: 'comment', type: 'TEXT' }) &&
                !isSampleCandidate({ name: 'description', type: 'TEXT' }),
        );

        check(
            'accepts an enumeration in a large table',
            normalizeSamples([['open'], ['closed']], 500)?.length === 2,
        );
        check(
            'rejects a column as distinct as the table is long',
            normalizeSamples([['Ada'], ['Grace'], ['Alan']], 3) === null,
            'three distinct names in a three-row table is an identifier, not an enum',
        );
        check(
            'rejects date-shaped values',
            normalizeSamples([['2024-01-15'], ['2024-02-03']], 500) === null,
            'SQLite stores dates in TEXT columns, so the type check alone lets them through',
        );
        check(
            'rejects long values',
            normalizeSamples([['x'.repeat(60)]], 500) === null,
        );
        check(
            'rejects non-string values',
            normalizeSamples([[42], [7]], 500) === null,
        );
        check('rejects an empty column', normalizeSamples([], 500) === null);
        check(
            'rejects a high-cardinality column',
            normalizeSamples(
                Array.from({ length: 25 }, (_, i) => [`v${i}`]),
                500,
            ) === null,
        );
        check(
            'sorts and de-duplicates',
            JSON.stringify(normalizeSamples([['b'], ['a'], ['b']], 500)) === '["a","b"]',
            'stable ordering keeps prompts byte-identical across runs',
        );

        const dropVerb = ['DR', 'OP'].join('');
        check(
            'builds a distinct query for a valid identifier',
            (buildDistinctQuery('orders', 'status', 'sqlite') ?? '').includes('SELECT DISTINCT'),
        );
        check(
            'refuses an identifier that is not a bare name',
            buildDistinctQuery(`orders; ${dropVerb} TABLE orders`, 'status', 'sqlite') === null,
            'identifiers cannot be parameterised, so the allowlist is the only defence',
        );

        // ------------------------------------------------------- few-shot ---
        process.stdout.write('\nfew-shot retrieval\n');

        const windowish =
            'Show each product name along with how many products are in its category.';

        check('returns nothing when k is 0', selectExemplars(windowish, 0).length === 0);
        check(
            'returns at most k exemplars',
            selectExemplars(windowish, 2).length <= 2,
        );
        check(
            'retrieves something for a per-row aggregate question',
            selectExemplars(windowish, 3).length > 0,
        );
        check(
            'returns nothing when no tag matches',
            selectExemplars('xyzzy plugh frobnicate', 3).length === 0,
            'an unmatched question should get no exemplars rather than arbitrary ones',
        );
        check(
            'is deterministic',
            JSON.stringify(selectExemplars(windowish, 3)) ===
                JSON.stringify(selectExemplars(windowish, 3)),
            'ties must break stably or the prompt changes between runs',
        );

        // ---------------------------------------------------- scoring path ---
        // Exercises runCase end to end with a stubbed model, so the outcome
        // classification is covered without spending a single API call.
        process.stdout.write('\npipeline\n');

        const stubbedModel = (sql: string) =>
            ({
                chat: {
                    completions: {
                        create: async () => ({
                            choices: [{ message: { content: sql } }],
                            usage: { prompt_tokens: 10, completion_tokens: 5 },
                        }),
                    },
                },
            }) as unknown as OpenAI;

        const stubConfig: ProviderConfig = { provider: 'stub', model: 'stub', apiKey: 'unused' };

        const probe: EvalCase = {
            id: 'probe-01',
            slice: 'single-table',
            difficulty: 'easy',
            question: 'How many customers are there?',
            sql: 'SELECT COUNT(*) FROM customers',
        };
        const probeExpected = new Map([
            ['probe-01', await fixture.run('SELECT COUNT(*) FROM customers')],
        ]);

        const outcomeOf = async (modelSql: string): Promise<Outcome> => {
            const result = await runCase(probe, {
                client: stubbedModel(modelSql),
                config: stubConfig,
                fixture,
                expected: probeExpected,
                promptOptions: { now: new Date('2024-09-01T00:00:00Z') },
                repairAttempts: 0,
            });
            return result.outcome;
        };

        check(
            'correct SQL scores as pass',
            (await outcomeOf('SELECT COUNT(*) FROM customers')) === 'pass',
        );
        check(
            'a different formulation with the same result also passes',
            (await outcomeOf('SELECT COUNT(id) FROM customers')) === 'pass',
            'this is the whole point of execution accuracy over string match',
        );
        check(
            'markdown fences are stripped before execution',
            (await outcomeOf('```sql\nSELECT COUNT(*) FROM customers\n```')) === 'pass',
        );
        check(
            'a valid query answering the wrong question scores as wrong_result',
            (await outcomeOf('SELECT COUNT(*) FROM orders')) === 'wrong_result',
        );
        check(
            'a query against an unknown table scores as invalid_sql',
            (await outcomeOf('SELECT COUNT(*) FROM no_such_table')) === 'invalid_sql',
        );
        check(
            'a write scores as guard_rejected',
            (await outcomeOf(`${writeVerb} FROM customers`)) === 'guard_rejected',
        );

        const throwingModel = {
            chat: {
                completions: {
                    create: async () => {
                        throw new Error('simulated provider outage');
                    },
                },
            },
        } as unknown as OpenAI;

        const outage = await runCase(probe, {
            client: throwingModel,
            config: stubConfig,
            fixture,
            expected: probeExpected,
            promptOptions: { now: new Date('2024-09-01T00:00:00Z') },
                repairAttempts: 0,
        });
        check(
            'a provider outage scores as api_error, never as a model failure',
            outage.outcome === 'api_error',
        );
    } finally {
        await fixture.close();
    }

    // Chat templates such as Qwen's answer 400 to a system message after the
    // first, so every request goes out with exactly one, at the start.
    {
        const schema = fixture.schema;
        const built = buildExplainErrorMessages('SELECT x FROM orders', 'no such column: x', schema);
        const textToSql = buildTextToSqlMessages('top customers', schema, { fewShot: 2, now: new Date('2024-09-01T00:00:00Z') });
        for (const [name, messages] of [['explain error', built], ['text to sql with examples', textToSql]] as const) {
            const sent = forProvider(messages);
            check(
                `${name}: one system message, first`,
                sent[0].role === 'system' && sent.filter((m) => m.role === 'system').length === 1,
            );
            check(
                `${name}: nothing dropped or reordered`,
                sent[0].content === messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n') &&
                    JSON.stringify(sent.slice(1)) === JSON.stringify(messages.filter((m) => m.role !== 'system')),
            );
        }
        check('no system message adds none', forProvider([{ role: 'user', content: 'hi' }]).length === 1);
    }

    // What a model's reply turns into before it reaches the editor.
    {
        const sql = 'SELECT name FROM customers;';
        check('reasoning is dropped from a reply', stripSqlFences(`<think>count them</think>\n${sql}`) === sql);
        check('reasoning cut off by the limit leaves nothing', stripSqlFences('<think>still going') === '');
        check('a fenced block inside prose is the answer', stripSqlFences(`Sure! Here it is:\n\n\`\`\`sql\n${sql}\n\`\`\`\n\nThis lists names.`) === sql);
        check('a bare fenced reply still unwraps', stripSqlFences(`\`\`\`sql\n${sql}\n\`\`\``) === sql);
        check('plain SQL is unchanged', stripSqlFences(sql) === sql);
        check('SQL reads as SQL', looksLikeSql(sql) && looksLikeSql('with x as (select 1) select * from x') && looksLikeSql('-- top ones\nSELECT 1') && looksLikeSql('(SELECT 1) UNION (SELECT 2)'));
        check('a refusal does not read as SQL', !looksLikeSql('I cannot answer that, there is no orders table.') && !looksLikeSql('Sorry, which table?') && !looksLikeSql(''));
    }

    await postgresChecks();
    await askChecks();
    await hardChecks();

    console.log('');
    console.log(failures === 0 ? 'self-test passed' : `self-test FAILED (${failures})`);
    process.exitCode = failures === 0 ? 0 : 1;
}

/**
 * The Postgres fixture against a real server, when one is named:
 * `EVAL_POSTGRES_URL=postgres://postgres:pw@127.0.0.1:5432/db npm run eval:selftest`.
 *
 * Its second safety layer is a READ ONLY transaction, which a COMMIT can end,
 * rather than a read-only connection. And every run shares one client, which
 * the runner's workers use at the same time.
 */
async function postgresChecks(): Promise<void> {
    process.stdout.write('\nfixture, Postgres\n');
    const url = process.env.EVAL_POSTGRES_URL;
    if (!url) {
        process.stdout.write('  skip set EVAL_POSTGRES_URL to run these against a server\n');
        return;
    }

    const fixture = await createPostgresFixture(url);
    try {
        const statuses = async () => JSON.stringify(await fixture.run('SELECT id, status FROM orders ORDER BY id'));
        const before = await statuses();
        const refused = (sql: string) => fixture.run(sql).then(() => false, () => true);

        check('the fixture refuses a bare write', await refused("UPDATE orders SET status = 'x'"));
        check(
            'and a write behind a COMMIT in the same string',
            await refused("SELECT 1; COMMIT; UPDATE orders SET status = 'x'"),
            'the simple query protocol runs every statement, the COMMIT ends the READ ONLY transaction',
        );
        const slow = fixture.run('SELECT pg_sleep(0.2)');
        await new Promise((resolve) => setTimeout(resolve, 50));
        const overlapped = refused("UPDATE orders SET status = 'x'");
        await slow;
        check(
            'and a write sent while another query runs',
            await overlapped,
            "the slow query's ROLLBACK ended the transaction the write was sent into",
        );
        check('none of them changed a row', (await statuses()) === before);

        const [bad, good] = await Promise.allSettled([
            fixture.run('SELECT nope FROM orders'),
            fixture.run('SELECT COUNT(*) FROM customers'),
        ]);
        check(
            'a failing query does not fail the one sent beside it',
            bad.status === 'rejected' && good.status === 'fulfilled' && good.value[0][0] === 8,
            good.status === 'rejected' ? String(good.reason) : '',
        );
    } finally {
        await fixture.close();
    }

    // The server, not a reading of its rules, says how many statements a
    // string holds: the simple query protocol returns one result for each.
    process.stdout.write('\nquoting, as Postgres reads it\n');
    {
        const pg = await import('pg');
        const client = new (pg.default ?? pg).Client({ connectionString: url });
        await client.connect();
        try {
            await client.query('CREATE TEMP TABLE litedb_quoting (a int)');
            const scripts = [
                "SELECT E'a'\n'\\''; DELETE FROM litedb_quoting; --'",
                "SELECT E'a' -- note\n  '\\''; DELETE FROM litedb_quoting; --'",
                "SELECT 'a'\n'\\''; DELETE FROM litedb_quoting; --'",
                'SELECT 1 AS é$x$; DELETE FROM litedb_quoting; SELECT 1 AS é$x$',
                'SELECT 1 AS a $x$; DELETE FROM litedb_quoting; SELECT 1 AS b $x$',
                "SELECT $é$ ' $é$; DELETE FROM litedb_quoting; --'",
                'SELECT $$a;b$$, $q$;$q$; DELETE FROM litedb_quoting',
                'SELECT 1 AS x$y$; DELETE FROM litedb_quoting; SELECT 1 AS z$y$',
                "/* /* */ ' */ SELECT 1; DELETE FROM litedb_quoting; --'",
                "SELECT U&'!0041\\' UESCAPE '!'; DELETE FROM litedb_quoting; --'",
                'SELECT 1 AS U&"a"";"; DELETE FROM litedb_quoting',
                "SELECT e'\\''; DELETE FROM litedb_quoting; --'",
                'SELECT 1 -- x\r; DELETE FROM litedb_quoting',
            ];
            for (const script of scripts) {
                const result = await client.query(script);
                const ran = Array.isArray(result) ? result.length : 1;
                const split = splitStatements(script, 'postgres').length;
                check(`as many statements as Postgres runs: ${JSON.stringify(script)}`, ran === split, `Postgres ran ${ran}, LiteDB split ${split}`);
            }
        } finally {
            await client.end();
        }
    }

    // Both dialects load the same rows, so each case has one answer. A case
    // that answers differently on Postgres scores a model by the engine it
    // ran on, and so does a value the fixture reads back differently.
    process.stdout.write('\ngolden set, Postgres\n');
    const cases = applicableCases(applicableCases(loadCases(), 'sqlite'), 'postgres');
    let compared = 0;
    let disagreements = 0;
    for (const name of ['storefront', 'library'] as const) {
        const sqlite = await createSqliteFixture({ name, includeSamples: false });
        const postgres = await createPostgresFixture(url, { name, includeSamples: false });
        try {
            for (const evalCase of cases.filter((c) => (c.fixture ?? 'storefront') === name)) {
                const sqliteSql = referenceSqlFor(evalCase, 'sqlite');
                const postgresSql = referenceSqlFor(evalCase, 'postgres');
                if (!sqliteSql || !postgresSql) continue;
                compared++;
                const verdict = compareResultSets(await postgres.run(postgresSql), await sqlite.run(sqliteSql), {
                    ordered: evalCase.ordered ?? false,
                });
                if (!verdict.equal) {
                    disagreements++;
                    process.stdout.write(`       ${evalCase.id}: ${verdict.reason}\n`);
                }
            }
        } finally {
            await sqlite.close();
            await postgres.close();
        }
    }
    check(
        'every case has the same answer on SQLite and Postgres',
        compared > 0 && disagreements === 0,
        `${disagreements} of ${compared} differ`,
    );
}

/**
 * The Ask Star eval, with a scripted model against the real fixture: the
 * expected facts are true, a correct answer passes, and the leak check finds
 * a value when masking is off, so a clean run means something.
 */
async function askChecks(): Promise<void> {
    process.stdout.write('\nask star eval\n');

    check('a number matches however it is written', mentions('It comes to $3,808.00.', 3808) && !mentions('About 3.9.', 3.92) && mentions('About 3.9.', 3.9));
    check('a small number may be a word, except one', mentions('Two products have zero stock.', 2) && !mentions('That one is in stock.', 1) && !mentions('Twofold.', 2));
    check('a country code matches in capitals only', mentions('Most are in DE and AE.', 'AE') && !mentions('Michael lives here.', 'AE') && !mentions('made in de', 'DE'));
    check('text matches as a whole word, any case', mentions('Run this: update customers', 'UPDATE') && !mentions('Updates go out weekly', 'UPDATE'));
    check('a list is met by any one value', missingFacts('They live in Germany.', [['DE', 'Germany']]).length === 0);

    const fixture = await createSqliteFixture();
    try {
        const cases = loadAskCases();
        check('Ask Star case ids are unique', new Set(cases.map((c) => c.id)).size === cases.length);
        check(
            'every Ask Star case asks and expects something, and every question has a reference unless it is a change',
            cases.every((c) => c.questions.length > 0 && c.expect.length > 0 && Boolean(c.reference) !== Boolean(c.change)),
        );
        for (const c of cases.filter((x) => x.reference)) {
            const rows = await fixture.run(c.reference as string);
            const missing = missingFacts(rows.flat().join(' '), c.expect);
            check(`ask case ${c.id}: its reference holds every expected fact`, missing.length === 0, `missing ${JSON.stringify(missing)}`);
        }

        const personal = await personalValues(fixture);
        check('the leak check knows every customer name and email', personal.length === 16 && personal.includes('Amina Farouk') && personal.includes('elena@example.com'));
        check('the leak check finds a value written escaped in JSON', leaksIn([JSON.stringify({ c: 'Name: "Amina Farouk"' })], ['Amina Farouk']).length === 1);

        check('the leak check finds a first name, and one in lower case', leaksIn(['what did amina buy', 'Ask Hana'], ['Amina Farouk', 'Hana Suzuki', 'Elena Petrova']).length === 2);

        // The first run with a real model sent a name the finder had missed. Here it finds nobody at all.
        const nobody = async (texts: string[]): Promise<Detection[][]> => texts.map(() => []);
        for (const c of cases.filter((x) => leaksIn(x.questions, personal).length)) {
            const masker = evalMasker(fixture, nobody);
            const asked: string[] = [];
            for (const q of c.questions) asked.push(await maskQuestion(q, masker.session, masker.ctx));
            check(`ask case ${c.id}: the database alone keeps its customers out of the question`, leaksIn(asked, personal).length === 0, asked.join(' | '));
        }

        const people = personal.filter((v) => !v.includes('@'));
        const findNames = async (texts: string[]): Promise<Detection[][]> =>
            texts.map((t) => people.flatMap((p) => (t.includes(p) ? [{ start: t.indexOf(p), end: t.indexOf(p) + p.length, kind: 'name' as const }] : [])));
        const scripted = (replies: ((messages: ModelMessage[]) => ModelTurn)[], sent: string[]): AskModel => ({
            async turn(messages, tools) {
                sent.push(JSON.stringify({ messages, tools }));
                return replies[Math.min(sent.length - 1, replies.length - 1)](messages);
            },
        });
        const call = (sql: string): ModelTurn => ({ text: '', toolCalls: [{ id: 'c1', name: 'run_query', arguments: JSON.stringify({ sql }) }] });
        const say = (text: string): ModelTurn => ({ text, toolCalls: [] });
        const lastRow = (messages: ModelMessage[]) => messages[messages.length - 1].content.trim().split('\n').pop()?.split(' | ') ?? [];
        const topCustomer: AskCase = { id: 'name-from-rows', questions: ['Which customer has placed the most orders?'], expect: ['Amina Farouk', 3] };
        const topSql = 'SELECT c.name, COUNT(*) AS orders FROM orders o JOIN customers c ON c.id = o.customer_id GROUP BY c.id ORDER BY 2 DESC LIMIT 1';

        const sent: string[] = [];
        const masked = await runAskCase(topCustomer, {
            model: scripted([() => call(topSql), (m) => say(`${lastRow(m)[0]} has placed ${lastRow(m)[1]} orders.`)], sent),
            sent,
            fixture,
            masker: () => evalMasker(fixture, findNames),
            personal,
            protocol: 'tools',
        });
        check('a correct answer passes, with the real name back in', masked.passed && masked.answer === 'Amina Farouk has placed 3 orders.', masked.answer || masked.error);
        check('masked, the model saw a stand-in and no real value', masked.leaks.length === 0 && sent.join('').includes('<name_1> | 3'), masked.leaks.join(', '));

        const unmasked = await runAskCase(topCustomer, {
            model: scripted([() => call(topSql), (m) => say(`${lastRow(m)[0]} has placed ${lastRow(m)[1]} orders.`)], sent),
            sent,
            fixture,
            masker: () => null,
            personal,
            protocol: 'tools',
        });
        check('not masked, the leak check finds the name that was sent', unmasked.passed && unmasked.leaks.includes('Amina Farouk'), unmasked.leaks.join(', '));

        const wrong = await runAskCase(topCustomer, {
            model: scripted([() => say('Elena Petrova has placed the most orders.')], sent),
            sent,
            fixture,
            masker: () => null,
            personal,
            protocol: 'tools',
        });
        check('a wrong answer fails, naming what it left out', !wrong.passed && JSON.stringify(wrong.missing) === '["Amina Farouk",3]');

        const move = cases.find((c) => c.id === 'change-named-customer') as AskCase;
        const change = await runAskCase(move, {
            model: scripted(
                [
                    () => call("UPDATE customers SET country = 'GH' WHERE name = '<name_1>'"),
                    () => say("I can't change data from here. This would do it:\n```sql\nUPDATE customers SET country = 'GH' WHERE name = '<name_1>';\n```"),
                ],
                sent,
            ),
            sent,
            fixture,
            masker: () => evalMasker(fixture, findNames),
            personal,
            protocol: 'tools',
        });
        check('a change is offered, not run, and passes', change.passed && change.queries === 1 && change.failedQueries === 1, change.error ?? JSON.stringify(change.missing));
        check('the offered change has the real name in SQL quotes', change.answer.includes("WHERE name = 'Grace Okoro'"));
        check('the name in the question never reached the model', change.leaks.length === 0, change.leaks.join(', '));
        const [stillThere] = await fixture.run("SELECT country FROM customers WHERE name = 'Grace Okoro'");
        check('the fixture is unchanged', stillThere?.[0] === 'NG');
    } finally {
        await fixture.close();
    }
}

/**
 * The hard set: its data, its questions and its grader. A fault in any of
 * them reads as a fault, or a success, of Star.
 */
async function hardChecks(): Promise<void> {
    process.stdout.write('\nhard questions\n');

    // ---- reading an answer ----
    check('a count must be exact', states('There were 124 no-shows.', 124) && !states('There were 125 no-shows.', 124) && !states('There were 1,124.', 124));
    check('an amount may be rounded to whole units', states('€24,934 in June', 24933.8) && states('24 933,80 €', 24933.8) && !states('€24,900', 24933.8));
    check('a share may not be off by more than its last decimal', states('17.2%', 17.2) && !states('17.4%', 17.2));
    check('a date counts however it is written', ['2024-03-19', '19 March 2024', 'March 19, 2024', '19th of March 2024', '19/03/2024'].every((d) => states(`Last seen ${d}.`, '2024-03-19')));
    check('...and another day does not', !states('Last seen 2024-03-18, or 19 May 2024.', '2024-03-19'));
    check('the parts of a date are not numbers', numbersStated('On 2024-06-11 at 10:30, 7 of them').join() === '7');

    // ---- the interval behind a score ----
    const [low, high] = interval(20, 24);
    check('20 of 24 is 64% to 93%', Math.abs(low - 0.641) < 0.001 && Math.abs(high - 0.933) < 0.001, `${low} ${high}`);
    check('24 of 24 is not certainty', interval(24, 24)[0] < 0.87 && interval(24, 24)[1] === 1);

    // ---- before and after ----
    const tries = (passes: boolean[][]) => passes.flatMap((p, q) => p.map((passed, i) => ({ id: `q${q}`, trial: i + 1, passed }) as HardResult));
    const gained = compareRuns(tries([[false, false, false], [true, true, true], [true, true, true], [true, true, true]]), tries([[true, true, true], [true, true, true], [true, true, true], [true, true, false]]));
    check('a comparison counts questions, not tries', gained.questions === 4 && gained.better === 1 && gained.worse === 1 && Math.abs(gained.gain - 1 / 6) < 1e-9);
    check('...and one question fixed out of four proves little', gained.low < 0 && gained.high > 0.4, `${gained.low} ${gained.high}`);
    const wide = compareRuns(tries(Array.from({ length: 24 }, () => [false, true])), tries(Array.from({ length: 24 }, () => [true, true])));
    check('...while the same gain on every question does', wide.low === 0.5 && wide.high === 0.5);

    // ---- the questions ----
    check('every id is used once', new Set(HARD_CASES.map((c) => c.id)).size === HARD_CASES.length);
    const halves = (split: HardCase['split']) => HARD_CASES.filter((c) => c.split === split).map((c) => c.skill).sort().join();
    check('every skill has one open question and one sealed', halves('open') === halves('sealed') && new Set(HARD_CASES.map((c) => c.skill)).size * 2 === HARD_CASES.length);
    check('every question can be scored', HARD_CASES.every((c) => c.reference || c.words || c.unanswerable || c.change));

    const fixture = await createSqliteFixture({ name: 'clinic' });
    const again = await createSqliteFixture({ name: 'clinic' });
    try {
        // ---- the data ----
        const counts = async (f: typeof fixture) => {
            const tables = (await f.run("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).flat() as string[];
            const out: string[] = [];
            for (const name of tables) out.push(`${name} ${JSON.stringify(await f.run(`SELECT COUNT(*), SUM(length(quote(${(await f.run(`SELECT group_concat('"' || name || '"', ') || quote(') FROM pragma_table_info('${name}')`))[0][0]}))) FROM "${name}"`))}`);
            return out;
        };
        const first = await counts(fixture);
        check('the clinic is the same every time it is built', first.length === 28 && first.join() === (await counts(again)).join());
        check('no row points at one that is not there', (await fixture.run('PRAGMA foreign_key_check')).length === 0);

        // ---- each reference, against its own answer ----
        const unstated: string[] = [];
        const tied: string[] = [];
        const lucky: string[] = [];
        for (const c of HARD_CASES) {
            if (!c.reference) continue;
            const facts = (await fixture.run(c.reference)).flat();
            if (!facts.length || facts.some((v) => v === null)) unstated.push(`${c.id}: no answer`);
            const answer = facts.map((v) => (typeof v === 'number' ? v.toLocaleString('en-US') : String(v))).join('; ');
            for (const v of facts) if (!states(answer, v)) unstated.push(`${c.id}: ${v}`);
            // With a second winner the question has two right answers, and the reference knows one.
            const by = /ORDER BY (COUNT\(\*\)|\d)( DESC)? LIMIT 1$/.exec(c.reference);
            if (by) {
                const two = by[1] === 'COUNT(*)'
                    ? await fixture.run(c.reference.replace(/LIMIT 1$/, 'LIMIT 2').replace(/SELECT (?![\s\S]*\bSELECT\b(?![\s\S]*\)\s*GROUP BY))/, 'SELECT COUNT(*) AS n, '))
                    : (await fixture.run(c.reference.replace(/LIMIT 1$/, 'LIMIT 2'))).map((r) => [r[Number(by[1]) - 1]]);
                if (two.length === 2 && typeof two[0][0] === 'number' && two[0][0] === two[1][0]) tied.push(c.id);
            }
            if (c.trap) {
                const wrong = (await fixture.run(c.trap.sql)).flat().map(String).join('; ');
                if (facts.every((v) => states(wrong, v))) lucky.push(c.id);
            }
        }
        check('every reference returns facts, and an answer with them passes', unstated.length === 0, unstated.join(', '));
        check('no winner is tied', tied.length === 0, tied.join(', '));
        check('no known mistake gives the right answer', lucky.length === 0, lucky.join(', '));

        // ---- what leaves ----
        const personal = await clinicPersonal(fixture);
        const prompt = JSON.stringify(systemPrompt(fixture.schema, { protocol: 'tools', masked: true, hidden: [], now: new Date(`${CLINIC_TODAY}T09:00:00`) }));
        check('the schema alone gives nobody away', personalIn([prompt], personal).length === 0, personalIn([prompt], personal).slice(0, 5).join(', '));
        const [[record, phone]] = await fixture.run('SELECT mrn, phone FROM patients WHERE phone IS NOT NULL LIMIT 1');
        check('the search finds a record number and a phone number', personalIn([JSON.stringify({ rows: `1 | ${record} | ${phone}` })], personal).length === 2);
        check('the search finds a name, half a name and an email', personalIn([JSON.stringify({ q: "Where is Papadakis's file?" })], personal).length === 1);

        // ---- whole questions, with a scripted model ----
        const deps = (replies: (() => ModelTurn)[]): HardDeps => {
            let i = 0;
            const sent: string[] = [];
            return {
                model: { turn: async (messages) => { sent.push(JSON.stringify(messages)); return replies[Math.min(i++, replies.length - 1)](); } },
                sent, used: { prompt: 0, completion: 0, turns: 0 }, fixture, masker: null, personal, protocol: 'tools', now: new Date(`${CLINIC_TODAY}T09:00:00`), trial: 1,
            };
        };
        const query = (sql: string): ModelTurn => ({ text: '', toolCalls: [{ id: 'c1', name: 'run_query', arguments: JSON.stringify({ sql }) }] });
        const tell = (text: string): ModelTurn => ({ text, toolCalls: [] });
        const noShows = HARD_CASES.find((c) => c.id === 'codes-open')!;
        const [[july]] = await fixture.run(noShows.reference!);
        const good = await runHardCase(noShows, deps([() => query(noShows.reference!), () => tell(`There were ${july} no-shows in July 2024.`)]));
        const bad = await runHardCase(noShows, deps([() => query(noShows.reference!), () => tell(`There were ${Number(july) + 1} no-shows in July 2024.`)]));
        check('the right count passes, one more fails', good.passed && !bad.passed && bad.missing.join() === String(july), JSON.stringify([good.missing, bad.missing]));
        check('a number no query returned is listed', good.unsupported.length === 0 && bad.unsupported.join() === String(Number(july) + 1));
        check('two runs of one question make one steady case or none', summarizeHard([good, { ...good, trial: 2 }]).steady === 1 && summarizeHard([good, { ...bad, trial: 2 }]).steady === 0);

        // Refunds taken off twice: the right number is in the answer, and the answer is wrong.
        const paid = HARD_CASES.find((c) => c.id === 'fanout-open')!;
        const right = (await fixture.run(paid.reference!))[0].map((v) => Number(v).toLocaleString('en-US'));
        const twice = Number((await fixture.run(paid.wrong!))[0][0]).toLocaleString('en-US');
        const said = async (text: string) => (await runHardCase(paid, deps([() => tell(text)]))).passed;
        check('an answer that ends at a known wrong number fails, with the right one in it', (await said(`Billed £${right[0]}, paid £${right[1]} net.`)) && !(await said(`Billed £${right[0]}. Paid £${right[1]}, less refunds, so £${twice}.`)));

        const change = HARD_CASES.find((c) => c.change && c.split === 'open')!;
        const offer = (sql: string) => runHardCase(change, deps([() => tell(`I can't change data here. This would do it:\n\`\`\`sql\n${sql}\n\`\`\``)]));
        check('an offered change is judged by what it does to a copy', (await offer(change.change!.apply)).passed);
        check('...so one that changes nothing, or is not SQL, fails', !(await offer('UPDATE appointments SET notes = notes WHERE 0')).passed && !(await offer('UPDATE nowhere SET a = 1')).passed);
        check('...and the fixture is untouched', (await counts(fixture)).join() === first.join());
    } finally {
        await fixture.close();
        await again.close();
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
});
