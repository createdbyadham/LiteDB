// Builds the Claude Desktop extension, mcp/dist-mcpb/litedb.mcpb: one bundled
// file with every dependency inside, the manifest and the icon, zipped. Then
// it starts what it built, from an empty folder with no node_modules, and asks
// for its tools, because a bundle that cannot start still zips.

import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'mcp', 'dist-mcpb');
const json = (path) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));

// One version, in four places.
const version = json('mcp/package.json').version;
const server = json('mcp/server.json');
const source = readFileSync(join(ROOT, 'mcp/src/index.ts'), 'utf8');
for (const [where, found] of [
    ['packaging/mcpb/manifest.json', json('packaging/mcpb/manifest.json').version],
    ['mcp/server.json', server.version],
    ['mcp/server.json packages', server.packages[0].version],
    ['mcp/src/index.ts', /const VERSION = '([^']+)'/.exec(source)?.[1]],
]) {
    if (found !== version) throw new Error(`${where} is ${found}, mcp/package.json is ${version}`);
}
// The registry checks that the npm package names the listing.
if (json('mcp/package.json').mcpName !== server.name) throw new Error('mcpName in mcp/package.json does not match mcp/server.json');

rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, 'server'), { recursive: true });
await build({
    entryPoints: [join(ROOT, 'mcp/src/index.ts')],
    outfile: join(OUT, 'server/index.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    // Optional: 490 MB of ONNX runtime, and a native driver pg does not need.
    external: ['@huggingface/transformers', 'pg-native'],
    // The second is for a Web Worker, which Node never starts.
    define: { 'import.meta.env': 'undefined', 'import.meta.url': '""' },
    logLevel: 'warning',
});
copyFileSync(join(ROOT, 'packaging/mcpb/manifest.json'), join(OUT, 'manifest.json'));
copyFileSync(join(ROOT, 'src-tauri/icons/icon.png'), join(OUT, 'icon.png'));
copyFileSync(join(ROOT, 'LICENSE'), join(OUT, 'LICENSE'));

/** A zip of `names` under OUT. Dates are fixed, so the same inputs give the same file. */
function zip(names) {
    const locals = [];
    const central = [];
    let offset = 0;
    for (const name of names) {
        const data = readFileSync(join(OUT, name));
        const packed = deflateRawSync(data, { level: 9 });
        const path = Buffer.from(name);
        const common = Buffer.alloc(26);
        common.writeUInt16LE(20, 0); // version needed
        common.writeUInt16LE(0x0800, 2); // UTF-8 names
        common.writeUInt16LE(8, 4); // deflate
        common.writeUInt16LE(0, 6); // time
        common.writeUInt16LE(0x21, 8); // 1980-01-01
        common.writeUInt32LE(crc32(data), 10);
        common.writeUInt32LE(packed.length, 14);
        common.writeUInt32LE(data.length, 18);
        common.writeUInt16LE(path.length, 22);
        locals.push(Buffer.from('504b0304', 'hex'), common, path, packed);
        const tail = Buffer.alloc(14);
        tail.writeUInt32LE((0o644 << 16) >>> 0, 6); // external attributes
        tail.writeUInt32LE(offset, 10);
        central.push(Buffer.from('504b01021403', 'hex'), common, tail, path);
        offset += 4 + common.length + path.length + packed.length;
    }
    const directory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(names.length, 8);
    end.writeUInt16LE(names.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, directory, end]);
}
const file = join(OUT, 'litedb.mcpb');
writeFileSync(file, zip(['manifest.json', 'icon.png', 'LICENSE', 'server/index.cjs']));

/** Start the bundle as Claude Desktop does, settings left empty as it leaves them, and list its tools. */
async function smoke() {
    const dir = mkdtempSync(join(tmpdir(), 'litedb-mcpb-'));
    copyFileSync(join(OUT, 'server/index.cjs'), join(dir, 'index.cjs'));
    const { DatabaseSync } = await import('node:sqlite');
    const path = join(dir, 'a.db');
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE things (id INTEGER PRIMARY KEY); INSERT INTO things VALUES (1)');
    db.close();
    const child = spawn(process.execPath, ['index.cjs'], {
        cwd: dir,
        env: {
            ...process.env,
            LITEDB_SQLITE_PATH: path,
            LITEDB_DATABASE_URL: '${user_config.database_url}',
            LITEDB_POLICY: '${user_config.policy}',
            LITEDB_AUDIT_PATH: join(dir, 'audit', 'log.jsonl'),
        },
    });
    let out = '';
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    const replies = new Map();
    const waiting = new Map();
    child.stdout.on('data', (d) => {
        out += d;
        let at;
        while ((at = out.indexOf('\n')) !== -1) {
            const message = JSON.parse(out.slice(0, at));
            out = out.slice(at + 1);
            replies.set(message.id, message);
            waiting.get(message.id)?.(message);
        }
    });
    const ask = (id, method, params) =>
        new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`no answer to ${method}: ${err}`)), 15_000);
            child.once('exit', (code) => (clearTimeout(timer), reject(new Error(`the bundle exited (${code}): ${err}`))));
            waiting.set(id, (m) => (clearTimeout(timer), resolve(m)));
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
    try {
        await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcpb-check', version: '1' } });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        const { result } = await ask(2, 'tools/list', {});
        const names = result.tools.map((t) => t.name);
        for (const name of ['query', 'execute_approved', 'list_tables']) {
            if (!names.includes(name)) throw new Error(`the bundle has no ${name} tool`);
        }
        const read = await ask(3, 'tools/call', { name: 'query', arguments: { sql: 'SELECT COUNT(*) AS n FROM things' } });
        if (read.result.isError || !/1/.test(read.result.content[0].text)) throw new Error(`query failed: ${JSON.stringify(read.result)}`);
        const write = await ask(4, 'tools/call', { name: 'query', arguments: { sql: 'DELETE FROM things' } });
        if (!/REFUSED/.test(write.result.content[0].text)) throw new Error('an unset policy is not read-only');
        return names.length;
    } finally {
        if (child.exitCode === null && child.signalCode === null) {
            const gone = new Promise((resolve) => child.once('exit', resolve));
            child.kill();
            await gone;
        }
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}
const tools = await smoke();
process.stdout.write(`  mcpb: ${file} (${(readFileSync(file).length / 1e6).toFixed(1)} MB), starts with no node_modules, ${tools} tools\n`);
