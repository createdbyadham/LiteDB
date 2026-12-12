// The sample database guide (SampleTour.tsx) ticks its steps off from what
// happens rather than from clicks on its card: an agent's handshake with this
// window, the audit log, the Undo event. These checks pin down the parts of
// that which run without a window.
//
// Run from selftest.ts, like structureChecks.ts.

import { parseLog, setAuditSink } from '../auditLog';
import { record as recordAgentAudit } from '../../../mcp/src/audit';
import { changedRows, fromAgent, isSampleEntry, restartTour, sampleTour, trackEntry, updateTour } from '../sampleTour';
import { agentsConnected, announceWhenInitialized } from '../agentActivity';
import { classifyStatement } from '../sqlClassifier';
import { sqliteConnectionId } from '../connectionId';
import { SAMPLE_FRENCH_CUSTOMERS, SAMPLE_SQL, SAMPLE_TABLE } from '../sampleData';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

type Check = (name: string, condition: boolean, detail?: string) => void;
type Equal = (name: string, actual: unknown, expected: unknown) => void;

export async function sampleGuideChecks(check: Check, equal: Equal): Promise<void> {
    await auditChecks(check, equal);
    await connectedChecks(equal);
}

/**
 * The guide ticks itself off from the audit log, so it has to recognise an
 * agent's entries for the sample. The app's own entries carry the label
 * (`sqlite:shop.db`); an agent's, written by LiteDB --mcp or litedb-mcp, carry
 * the connection's full id.
 */
async function auditChecks(check: Check, equal: Equal): Promise<void> {
    process.stdout.write('\nsample guide\n');
    equal('the table the sample opens on is the one the tour changes', classifyStatement(SAMPLE_SQL).table, SAMPLE_TABLE);
    // Where db_sample_path puts the sample, and the id and label openSqliteFile gives it.
    const path = 'C:\\Users\\me\\AppData\\Local\\com.adhamehab.litedb\\samples\\shop.db';
    const sample = { id: sqliteConnectionId(path), label: 'sqlite:shop.db' };
    const lines: string[] = [];
    setAuditSink({
        append: async (line) => {
            lines.push(line);
        },
        read: async () => lines.join(''),
        location: () => 'memory',
    });
    try {
        // As LiteDB --mcp stamps it, and litedb-mcp from mcp-handoff.json: the open connection's id.
        await recordAgentAudit(
            { config: { connectionId: sample.id, dialect: 'sqlite', policy: 'guarded' }, client: 'claude-code' },
            { statements: [classifyStatement(SAMPLE_SQL)], decision: 'approved', outcome: 'ok', actualRows: SAMPLE_FRENCH_CUSTOMERS },
        );
    } finally {
        setAuditSink(null);
    }
    const [agent] = parseLog(lines.join(''));
    check(
        "an agent's change to the sample counts for the guide",
        isSampleEntry(agent, sample),
        `entry for ${agent?.connection}, sample ${sample.label}`,
    );
    check("...and is read as the agent's change of rows", !!agent && fromAgent(agent) && changedRows(agent));
    const own = { ...agent, provenance: 'user' as const, connection: sample.label, client: null };
    check('a change run in the editor still counts', isSampleEntry(own, sample));
    check(
        "another database's entries do not",
        !isSampleEntry({ ...agent, connection: sqliteConnectionId('C:\\Users\\me\\data\\shop.db') }, sample),
    );
    check('no entry does not', !isSampleEntry(undefined, sample));

    // What step 3 says was changed, and by whom.
    const says = () => [sampleTour().changedBy, sampleTour().rows, sampleTour().undone];
    restartTour();
    trackEntry(agent);
    equal('the guide names the rows the agent changed', says(), ['agent', SAMPLE_FRENCH_CUSTOMERS, false]);
    trackEntry({ ...agent, actualRows: 8 });
    equal('...and the latest change, the one the Undo message is about', says(), ['agent', 8, false]);
    trackEntry({ ...agent, decision: 'declined', outcome: 'not-run', actualRows: null });
    equal('...not one that was declined', says(), ['agent', 8, false]);
    trackEntry({ ...own, sql: `${own.sql} /* undo of ${agent.id} */` });
    equal('putting it back is not a change of its own', says(), ['agent', 8, false]);
    updateTour({ undone: true });
    trackEntry({ ...own, actualRows: 2 });
    equal('a change after the undo does not reopen the step', says(), ['agent', 8, true]);
    restartTour();
}

/**
 * The guide's first step also ticks when an agent connects to the window,
 * before it has run anything: LiteDB --mcp announces each connection once its
 * MCP handshake is done. An agent that connected before the guide opened
 * (Claude Desktop, say, which the bridge reconnects as the app starts) is in
 * the count the guide reads when it mounts. Driven through the SDK's own
 * client and server, since both hang on the SDK calling `oninitialized`.
 */
async function connectedChecks(equal: Equal): Promise<void> {
    process.stdout.write('\nagent connected\n');
    const heard: (string | null)[] = [];
    // The SDK hands a notification to its handler a tick after it arrives.
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const connect = async (name: string) => {
        const server = new McpServer({ name: 'litedb', version: 'self-test' });
        const forget = announceWhenInitialized(server.server, (client) => heard.push(client));
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        await server.connect(serverSide);
        await settle();
        const before = { heard: heard.length, connected: agentsConnected() };
        const client = new Client({ name, version: '1.0.0' });
        await client.connect(clientSide);
        await settle();
        return { client, before, forget };
    };
    const first = await connect('claude-code');
    equal('nothing is announced or counted before the handshake', [first.before.heard, first.before.connected], [0, 0]);
    equal('an agent is announced once its handshake is done, by its own name', heard, ['claude-code']);
    equal('...and counted as connected', agentsConnected(), 1);
    await first.client.notification({ method: 'notifications/initialized' });
    await settle();
    equal('...once, however often it repeats the notice', [heard, agentsConnected()], [['claude-code'], 1]);
    const second = await connect('cursor');
    equal('each connection is announced on its own', heard, ['claude-code', 'cursor']);
    equal('...and counted on its own', agentsConnected(), 2);
    first.forget();
    first.forget();
    equal('a closed connection leaves the count, once', agentsConnected(), 1);
    second.forget();
    equal('...down to none', agentsConnected(), 0);
    await Promise.all([first.client.close(), second.client.close()]);
}
