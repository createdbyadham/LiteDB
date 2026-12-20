// Live connection the tools consult on every call.
//
// Env-configured servers are a fixed target and could open once at startup.
// The handoff path cannot: the app may switch database or policy between
// tool calls, and "the agent follows, no restart" is the whole point of
// writing the file. Re-resolving here is what makes that true.
//
// Approvals are keyed to a connection id *and* the live target, so a token
// issued against shop.db cannot execute against the file you opened next,
// and a preview as user A cannot run as user B on the same host/database.
//
// Reconnects are serialised. MCP hosts overlap tool calls; two opens of the
// same fingerprint would leak a client and two opens of different ones would
// run SQL against two databases in one process.

import { regionOf } from '../../src/lib/privacy/detect';
import { askApp } from './appApproval';
import { installFileAudit } from './auditFile';
import { loadConfig, type ServerConfig } from './config';
import { openDatabase, type Database } from './db';
import { AgentMasks } from './masking';
import { nodeNameFinder } from './nameFinder';
import type { ToolContext } from './tools/query';
import { prepareUndo } from './undo';

/** A tool context that still knows this server's own configuration. */
export type NodeToolContext = ToolContext & { config: ServerConfig };

/**
 * A tool context for this server: approvals through the files the app
 * watches, when the handoff says it shows them, and Undo files beside the
 * audit log.
 */
export function nodeToolContext(db: Database, config: ServerConfig, client: string | null = null, masks?: AgentMasks): NodeToolContext {
    return {
        db,
        config,
        client,
        approve: config.approvalsDir ? (approval) => askApp({ db, config, client }, approval) : undefined,
        undo: (statements) => prepareUndo(db, statements, config.connectionId, config.auditPath),
        mask: masks?.for(db, config.connectionId, config.masking),
    };
}

export class LiveSession {
    /** The host's name for itself, once its initialize has arrived. */
    client: () => string | null = () => null;
    private db: Database | null = null;
    private fingerprint = '';
    private chain: Promise<void> = Promise.resolve();
    private inFlight = 0;
    /** One agent per process, so one set of placeholders. */
    private masks: AgentMasks | null = null;

    /**
     * Run one tool call, then hand the connection back once no call is using
     * it. Counted rather than released per call because hosts overlap calls,
     * and a multi-statement approval holds a transaction across awaits.
     */
    async run<T>(work: (ctx: NodeToolContext) => Promise<T>): Promise<T> {
        this.inFlight++;
        try {
            return await work(await this.context());
        } finally {
            this.inFlight--;
            const db = this.db;
            if (this.inFlight === 0 && db) {
                try {
                    await db.release();
                } catch {
                    // Reopened on the next call either way.
                }
            }
        }
    }

    async context(): Promise<NodeToolContext> {
        const run = this.chain.then(() => this.contextLocked(), () => this.contextLocked());
        this.chain = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    }

    private async drop(): Promise<void> {
        if (!this.db) return;
        const db = this.db;
        this.db = null;
        this.fingerprint = '';
        try {
            await db.close();
        } catch {
            // Already gone.
        }
    }

    private async contextLocked(): Promise<NodeToolContext> {
        let config;
        try {
            config = loadConfig();
        } catch (error) {
            await this.drop();
            throw error;
        }

        const fingerprint = `${config.dialect}\0${config.target}\0${config.policy}`;
        let db = this.db;
        if (!db || this.fingerprint !== fingerprint) {
            const next = await openDatabase(config);
            const previous = db;
            this.db = next;
            this.fingerprint = fingerprint;
            db = next;
            if (previous) {
                try {
                    await previous.close();
                } catch {
                    // Replaced. A failure to close the old handle must not
                    // fail the new query.
                }
            }
        }

        installFileAudit(config.auditPath);
        this.masks ??= new AgentMasks(nodeNameFinder(config.modelCachePath), { defaultCountry: regionOf(Intl.DateTimeFormat().resolvedOptions().locale) });
        return nodeToolContext(db, config, this.client(), this.masks);
    }

    async close(): Promise<void> {
        const run = this.chain.then(() => this.drop(), () => this.drop());
        this.chain = run.then(
            () => undefined,
            () => undefined,
        );
        await run;
    }
}
