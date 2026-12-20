// Names in free text, for the npm server: the model LiteDB itself uses
// (src/lib/privacy/names.ts), run in this process.
//
// It needs '@huggingface/transformers', which is an optional peer for the
// reason given in the README: some 490 MB, for a server of 20. Without it the
// column names and the patterns still mask, and every answer that had text in
// it says names were not looked for.

import { findNames, nameFinder } from '../../src/lib/privacy/names';
import type { NameFinder } from './masking';

/** `cacheDir` is where the model is kept, beside the embedding models. */
export function nodeNameFinder(cacheDir: string): NameFinder {
    let placed: Promise<void> | null = null;
    const place = async () => {
        try {
            const { env } = await import('../../src/lib/transformersEnv');
            env.cacheDir = cacheDir;
        } catch {
            // Not installed: findNames finds that out too, and says so in its status.
        }
    };
    return {
        find: async (texts) => {
            await (placed ??= place());
            return findNames(texts);
        },
        status: () => {
            const status = nameFinder.status();
            return status.state === 'failed' && status.error.includes('@huggingface/transformers')
                ? { state: 'failed', error: "it needs the '@huggingface/transformers' package beside litedb-mcp. Run: npm install @huggingface/transformers@4" }
                : status;
        },
    };
}
