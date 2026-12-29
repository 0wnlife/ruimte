import { describe, expect, it } from 'bun:test';
import { WatchBounds, wildcardsIn } from './inside-patterns.ts';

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

describe('the wildcards of a pattern', () => {
    it.each([
        ['src/a.ts', 0],
        ['**/*.ts', 2],
        ['/app/**/src/**/*.test.*', 4],
        // One path goes through one alternative only.
        ['**/{tailwind,tailwind.config,tailwind.*.config,tailwind.config.*}.{js,cjs,ts}', 2],
        ['{**/a/*,b/{*c*,d}*}', 3],
        ['{*,*', 2],
        ['a}*,*', 2]
    ])('are counted along one way through %s', (pattern, count) => {
        expect(wildcardsIn(pattern)).toBe(count);
    });
});

describe('what a server inside has this machine watch', () => {
    it('takes every pattern the usual servers ask for as it is', () => {
        const dropped: string[] = [];
        const message = registering('a', ['**/*.{ts,tsx}', '**/{package,tsconfig}.json', '/app/**/node_modules/**/package.json', '**/.eslintr{c.js,c.yaml,c}']);

        expect(new WatchBounds((line) => dropped.push(line)).bounded(message)).toEqual(message);
        expect(dropped).toEqual([]);
    });

    it('leaves out a registration past the most it takes, counting those that stand', () => {
        const dropped: string[] = [];
        const bounds = new WatchBounds((line) => dropped.push(line));
        const idsOf = (message: ReturnType<typeof registering>) => bounds.bounded(message).params.registrations.map(({ id }) => id);
        const many = Array.from({ length: 3_000 }, (_, index) => `${index}.ts`);

        expect(idsOf(registering('a', many))).toEqual(['a', 'a-format']);
        expect(idsOf(registering('b', many))).toEqual(['b-format']);
        // One under the same id takes the place of the one before.
        expect(idsOf(registering('a', many))).toEqual(['a', 'a-format']);
        bounds.bounded({ method: 'client/unregisterCapability', params: { unregisterations: [{ id: 'a', method: 'workspace/didChangeWatchedFiles' }] } });
        expect(idsOf(registering('b', many))).toEqual(['b', 'b-format']);
        expect(dropped).toEqual(['Left out what it registered for workspace/didChangeWatchedFiles: more than 5000 file patterns']);
    });

    it('bounds the patterns of file operations it says at its start, and leaves any other answer alone', () => {
        const dropped: string[] = [];
        const bounds = new WatchBounds((line) => dropped.push(line));
        const long = 'a'.repeat(1_001);
        const starting = (glob: string) => ({
            result: { capabilities: { workspace: { fileOperations: { willRename: { filters: [{ pattern: { glob } }] } } } } }
        });

        expect(bounds.bounded(starting(long))).toEqual(starting(''));
        expect(bounds.bounded({ result: { data: { pattern: long } } })).toEqual({ result: { data: { pattern: long } } });
        expect(dropped).toEqual(['Left out a file pattern of 1001 characters, more than 1000']);
    });
});
