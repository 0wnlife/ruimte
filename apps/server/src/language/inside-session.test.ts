import { describe, expect, it } from 'bun:test';
import type { FileOperation, LspTransport } from '@adecore/lsp';
import { InsideSession } from './inside-session.ts';

/* A server that says these capabilities, and what the session told it. */
async function rig(capabilities: object) {
    const told: { method: string; params: unknown }[] = [];
    const listeners = new Set<(message: unknown) => void>();
    const say = (message: object): void => listeners.forEach((listener) => listener({ jsonrpc: '2.0', ...message }));
    const transport: LspTransport = {
        send: (message) => {
            const { id, method, params } = message as { id?: number; method?: string; params?: unknown };

            if (method !== undefined) {
                told.push({ method, params });
            }
            if (id !== undefined && method !== undefined) {
                queueMicrotask(() => say({ id, result: method === 'initialize' ? { capabilities } : null }));
            }
        },
        onMessage: (listener) => {
            listeners.add(listener);

            return { dispose: () => listeners.delete(listener) };
        },
        onClose: () => ({ dispose: () => undefined }),
        close: () => undefined
    };
    const session = new InsideSession(transport, { rootUri: 'file:///app' });

    await session.initialize();

    return {
        session,
        told,
        register: (registration: object) => say({ id: 'r', method: 'client/registerCapability', params: { registrations: [registration] } })
    };
}

function document(path: string) {
    return { uri: `file://${path}`, languageId: 'typescript' };
}

describe('a session with a server inside', () => {
    it('offers a feature for the documents its patterns take, those of its start and those it registered', async () => {
        const { session, register } = await rig({
            hoverProvider: { documentSelector: [{ language: 'typescript', pattern: '**/src/*.ts' }] },
            definitionProvider: { documentSelector: [{ language: 'css', pattern: '**' }] },
            renameProvider: { documentSelector: [{ language: 'typescript' }] }
        });

        register({ id: 'one', method: 'textDocument/formatting', registerOptions: { documentSelector: [{ pattern: '**/a.ts' }], first: true } });
        register({ id: 'two', method: 'textDocument/formatting', registerOptions: { documentSelector: [{ scheme: 'file', pattern: '**/{b,c}.ts' }] } });

        expect(session.supports('textDocument/hover', document('/app/src/a.ts'))).toBe(true);
        expect(session.supports('textDocument/hover', document('/app/a.ts'))).toBe(false);
        expect(session.supports('textDocument/definition', document('/app/a.ts'))).toBe(false);
        expect(session.supports('textDocument/rename', document('/app/a.ts'))).toBe(true);
        expect(session.providerOptions('textDocument/formatting', document('/app/a.ts'))).toMatchObject({ first: true });
        expect(session.providerOptions('textDocument/formatting', document('/app/b.ts'))).not.toHaveProperty('first');
        expect(session.supports('textDocument/formatting', document('/app/d.ts'))).toBe(false);
        expect(session.supports('textDocument/formatting')).toBe(true);
    });

    it('asks and tells of the files its filters take', async () => {
        const filters = [{ pattern: { glob: '**/*.ts' } }];
        const operations: FileOperation[] = ['willRename', 'didRename', 'willCreate', 'didCreate', 'willDelete', 'didDelete'];
        const { session, told } = await rig({ workspace: { fileOperations: Object.fromEntries(operations.map((operation) => [operation, { filters }])) } });
        const [taken, left] = ['file:///app/a.ts', 'file:///app/a.css'];

        for (const uri of [left, taken]) {
            const renamed = [{ oldUri: uri, newUri: 'file:///app/b', directory: false }];
            const files = [{ uri, directory: false }];

            await session.willRenameFiles(renamed);
            await session.didRenameFiles(renamed);
            await session.willCreateFiles(files);
            await session.didCreateFiles(files);
            await session.willDeleteFiles(files);
            await session.didDeleteFiles(files);
        }

        const about = told.filter(({ method }) => method.endsWith('Files'));

        expect(about.map(({ method }) => method)).toEqual(operations.map((operation) => `workspace/${operation}Files`));
        expect(JSON.stringify(about)).not.toContain(left);
    });

    it('makes no regular expression of a pattern, whichever it is', async () => {
        const evil = `${'{a,a}'.repeat(60)}b`;
        const { session, register } = await rig({
            hoverProvider: { documentSelector: [{ pattern: `**/${evil}` }] },
            workspace: { fileOperations: { didCreate: { filters: [{ pattern: { glob: `**/${evil}` } }] } } }
        });
        const uri = `file:///app/${'a'.repeat(60)}`;

        register({ id: 'one', method: 'textDocument/formatting', registerOptions: { documentSelector: [{ pattern: `**/${evil}` }] } });

        // Through an expression each of these would not come back.
        expect(session.supports('textDocument/hover', { uri, languageId: 'x' })).toBe(false);
        expect(session.supports('textDocument/formatting', { uri, languageId: 'x' })).toBe(false);
        await session.didCreateFiles([{ uri, directory: false }]);
        expect(JSON.stringify(session.capabilities)).not.toContain('"documentSelector":[{"pattern"');
    });
});
