import { describe, expect, it } from 'bun:test';
import type { LspTransport } from '@adecore/lsp';
import { ProjectFsError } from '../disk/fs-error.ts';
import { mappedTransport } from './inside-paths.ts';

const APP = '/Users/me/my app';
const SIDES = {
    toProgram: (path: string): string => {
        if (path === APP || path.startsWith(`${APP}/`)) {
            return `/workspace${path.slice(APP.length)}`;
        }
        throw new ProjectFsError('outside-root', `${path} is not shared with Box`);
    },
    fromProgram: (path: string): string => {
        if (path.includes('\\')) {
            throw new ProjectFsError('failed', 'a name this machine cannot spell');
        }

        return path.startsWith('/workspace') ? `${APP}${path.slice('/workspace'.length)}` : `/.ruimte-inside/box${path}`;
    }
};

/* The far end of a mapped transport: what the server got, and a way to have it say something. */
function rig(): { mapped: LspTransport; got: unknown[]; say: (message: unknown) => unknown } {
    const got: unknown[] = [];
    let listener: (message: unknown) => void = () => undefined;
    let heard: unknown;
    const mapped = mappedTransport(
        {
            send: (message) => {
                got.push(message);
            },
            onMessage: (next) => {
                listener = next;
                return { dispose: () => undefined };
            },
            onClose: () => ({ dispose: () => undefined }),
            close: () => undefined
        },
        SIDES
    );
    mapped.onMessage((message) => {
        heard = message;
    });

    return {
        mapped,
        got,
        say: (message) => {
            listener(message);
            return heard;
        }
    };
}

function request(params: object): Parameters<LspTransport['send']>[0] {
    return { jsonrpc: '2.0', id: 1, method: 'test', params };
}

describe('the messages of a server inside for a folder of the machine', () => {
    it('names every file by its path inside on the way there, as a value and as a key, and leaves the text of a file alone', async () => {
        const { mapped, got } = rig();
        const text = 'file:///Users/me/my%20app/a.ts';

        await mapped.send(
            request({
                rootUri: 'file:///Users/me/my%20app',
                workspaceFolders: [{ uri: 'file:///Users/me/my%20app', name: 'my app' }],
                textDocument: { uri: 'file:///Users/me/my%20app/src/a.ts', version: 2, text },
                edit: { changes: { 'file:///Users/me/my%20app/src/a.ts': [{ newText: text }] } },
                arguments: ['file:///Users/me/my%20app/b.ts', 3, null, true]
            })
        );

        expect(got).toEqual([
            request({
                rootUri: 'file:///workspace',
                workspaceFolders: [{ uri: 'file:///workspace', name: 'my app' }],
                textDocument: { uri: 'file:///workspace/src/a.ts', version: 2, text },
                edit: { changes: { 'file:///workspace/src/a.ts': [{ newText: text }] } },
                arguments: ['file:///workspace/b.ts', 3, null, true]
            })
        ]);
    });

    it('refuses to send a path the environment does not show, with the reason', async () => {
        const { mapped, got } = rig();

        await expect(mapped.send(request({ textDocument: { uri: 'file:///etc/hosts' } }))).rejects.toThrow('/etc/hosts is not shared with Box');
        expect(got).toEqual([]);
    });

    it('names every file by its path here on the way back, the links of a hover included', () => {
        const { say } = rig();

        expect(
            say({
                id: 1,
                result: {
                    contents: { kind: 'markdown', value: 'See [a](file:///workspace/a.ts#L3) and file:///workspace/b.ts' },
                    target: 'file:///workspace/my%20lib/c.ts#L9',
                    items: [{ label: 'file:///workspace/d.ts', data: { uri: 'file:///workspace/d.ts' } }],
                    relatedDocuments: { 'file:///workspace/e.ts': { kind: 'unchanged' } },
                    link: 'https://example.com/a'
                }
            })
        ).toEqual({
            id: 1,
            result: {
                contents: { kind: 'markdown', value: 'See [a](file:///Users/me/my%20app/a.ts#L3) and file:///workspace/b.ts' },
                target: 'file:///Users/me/my%20app/my%20lib/c.ts#L9',
                items: [{ label: 'file:///workspace/d.ts', data: { uri: 'file:///Users/me/my%20app/d.ts' } }],
                relatedDocuments: { 'file:///Users/me/my%20app/e.ts': { kind: 'unchanged' } },
                link: 'https://example.com/a'
            }
        });
    });

    it('never passes a file no folder shows for one of this machine', () => {
        const { say } = rig();

        expect(say({ result: [{ uri: 'file:///usr/lib/node/index.d.ts' }, { uri: 'file:///workspace/a%5Cb.ts' }] })).toEqual({
            result: [{ uri: 'file:///.ruimte-inside/box/usr/lib/node/index.d.ts' }, { uri: 'inside:///workspace/a%5Cb.ts' }]
        });
    });

    it('names the folder an absolute watch pattern starts with by its path here, and leaves a relative one', () => {
        const { say } = rig();
        const watching = (...patterns: unknown[]) => ({ registerOptions: { watchers: patterns.map((globPattern) => ({ globPattern })) } });

        expect(
            say(
                watching('/workspace/src/**/*.{ts,tsx}', '/workspace/package.json', '/usr/lib/**/*', '**/*.ts', {
                    baseUri: 'file:///workspace',
                    pattern: '**/*'
                })
            )
        ).toEqual(
            watching(`${APP}/src/**/*.{ts,tsx}`, `${APP}/package.json`, '/.ruimte-inside/box/usr/lib/**/*', '**/*.ts', {
                baseUri: 'file:///Users/me/my%20app',
                pattern: '**/*'
            })
        );
    });
});
