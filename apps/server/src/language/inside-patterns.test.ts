import { describe, expect, it } from 'bun:test';
import { NO_FILE } from './inside-glob.ts';
import { RegistrationBounds } from './inside-patterns.ts';

function registering(id: string, patterns: readonly string[]) {
    return {
        method: 'client/registerCapability',
        params: {
            registrations: [
                { id, method: 'workspace/didChangeWatchedFiles', registerOptions: { watchers: patterns.map((globPattern) => ({ globPattern })) } },
                { id: `${id}-format`, method: 'textDocument/formatting' }
            ]
        }
    };
}

function starting(capabilities: object) {
    return { id: 1, result: { capabilities } };
}

function rig() {
    const dropped: string[] = [];
    const bounds = new RegistrationBounds((line) => dropped.push(line));

    return {
        bounds,
        dropped,
        idsOf: (message: { method: string; params: { registrations: { id: string }[] } }) => bounds.bounded(message).params.registrations.map(({ id }) => id),
        leave: (id: string) => bounds.bounded({ method: 'client/unregisterCapability', params: { unregisterations: [{ id, method: 'x' }] } })
    };
}

const many = Array.from({ length: 3_000 }, (_, index) => `${index}.ts`);

describe('what a server inside has standing here', () => {
    it('is everything the usual servers ask for, as it is', () => {
        const { bounds, dropped } = rig();
        const message = registering('a', ['**/*.{ts,tsx}', '**/{package,tsconfig}.json', '/app/**/node_modules/**/package.json', '**/a/**/b/**/c/**/*.*']);
        const start = starting({
            hoverProvider: true,
            completionProvider: { triggerCharacters: ['.'], documentSelector: [{ language: 'typescript', pattern: '**/*.ts' }] },
            workspace: { fileOperations: { willRename: { filters: [{ scheme: 'file', pattern: { glob: '**/*.ts', matches: 'file' } }] } } }
        });

        expect(bounds.bounded(start)).toEqual(start);
        expect(bounds.bounded(message)).toEqual(message);
        expect(dropped).toEqual([]);
    });

    it('leaves out a registration past the most patterns, counting those that stand and none that went', () => {
        const { idsOf, leave, dropped } = rig();

        expect(idsOf(registering('a', many))).toEqual(['a', 'a-format']);
        expect(idsOf(registering('b', many))).toEqual(['b-format']);
        // One under the same id takes the place of the one before.
        expect(idsOf(registering('a', many))).toEqual(['a', 'a-format']);
        leave('a');
        expect(idsOf(registering('b', many))).toEqual(['b', 'b-format']);
        expect(dropped).toEqual(['Left out 1 of the 2 things it registered for: more than this machine keeps']);
    });

    it('counts what it says it can do at its start', () => {
        const { bounds, idsOf } = rig();

        bounds.bounded(starting({ workspace: { fileOperations: { didCreate: { filters: many.map((glob) => ({ pattern: { glob } })) } } } }));

        expect(idsOf(registering('a', many))).toEqual(['a-format']);
    });

    it('is no more registrations than this machine keeps, in one message or in many, and says so once a message', () => {
        const { idsOf, leave, dropped } = rig();
        const formats = (from: number, count: number) => ({
            method: 'client/registerCapability',
            params: { registrations: Array.from({ length: count }, (_, index) => ({ id: `${from + index}`, method: 'textDocument/formatting' })) }
        });

        expect(idsOf(formats(0, 200_000))).toHaveLength(2_000);
        expect(idsOf(formats(200_000, 5))).toEqual([]);
        leave('0');
        expect(idsOf(formats(200_000, 5))).toEqual(['200000']);
        expect(dropped).toHaveLength(3);
    });

    it('is no larger than this machine keeps, whatever it consists of', () => {
        const { bounds, idsOf, dropped } = rig();
        const large = (id: string) => ({
            method: 'client/registerCapability',
            params: { registrations: [{ id, registerOptions: { data: 'x'.repeat(2_500_000) } }] }
        });

        expect(idsOf(large('a'))).toEqual(['a']);
        expect(idsOf(large('b'))).toEqual([]);
        expect(bounds.bounded(starting({ experimental: 'x'.repeat(2_500_000) }))).toEqual(starting({}));
        expect(dropped.at(-1)).toBe('Left out everything it says it can do: more than this machine keeps');
    });

    it('has no pattern longer than one may be, wherever a pattern stands', () => {
        const { bounds, dropped } = rig();
        const long = 'a'.repeat(1_001);
        const said = (pattern: string) =>
            starting({
                hoverProvider: { documentSelector: [{ pattern }] },
                workspace: { fileOperations: { willRename: { filters: [{ pattern: { glob: pattern } }] } } }
            });

        // One no file has: an empty pattern in the filter of a document takes every file.
        expect(bounds.bounded(said(long))).toEqual(said(NO_FILE));
        expect(bounds.bounded({ result: { data: { pattern: long } } })).toEqual({ result: { data: { pattern: long } } });
        expect(dropped).toEqual(Array.from({ length: 2 }, () => 'Left out a file pattern of 1001 characters, more than 1000'));
    });

    it('is nothing this machine could trip over when it is matched', () => {
        const { bounds } = rig();
        const asked = (registerOptions: object) => ({ method: 'client/registerCapability', params: { registrations: [{ id: 'a', registerOptions }] } });

        expect(
            bounds.bounded(
                asked({
                    documentSelector: [null, 5, { pattern: { baseUri: 'file:///a', pattern: '**' } }],
                    watchers: [null, {}, { globPattern: 5 }, { globPattern: { pattern: '*' } }, { globPattern: '*' }],
                    filters: [{ pattern: '*' }, { pattern: { glob: '*' } }]
                })
            )
        ).toEqual(asked({ documentSelector: [{ pattern: NO_FILE }], watchers: [{ globPattern: '*' }], filters: [{ pattern: { glob: '*' } }] }));
        expect(bounds.bounded(asked({ documentSelector: 'all', watchers: 'all' }))).toEqual(asked({ documentSelector: [], watchers: [] }));
        expect(bounds.bounded({ method: 'client/registerCapability', params: null })).toEqual({
            method: 'client/registerCapability',
            params: { registrations: [] }
        } as never);
    });
});
