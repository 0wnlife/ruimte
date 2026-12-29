import { describe, expect, it, spyOn } from 'bun:test';
import { watchesFile, type FileSystemWatcher } from '@adecore/lsp';
import { InsideGlob, insideTakes, insideWatches, MatchBudget } from './inside-glob.ts';

/* What the library says of a path and a pattern, which it matches only as part of a watcher. */
function libraryMatches(path: string, pattern: string): boolean {
    return watchesFile([{ globPattern: { baseUri: 'file:///base', pattern } }], '/project', `/base/${path}`, 1);
}

/* A series of numbers that is the same at every run. */
function series(seed: number): (below: number) => number {
    let state = seed;

    return (below) => {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;

        return Math.floor((state / 2_147_483_648) * below);
    };
}

describe('a pattern of a server inside', () => {
    it.each([
        ['**/*.ts', ['a.ts', 'src/a.ts', 'src/deep/a.ts'], ['a.tsx', 'src/a.ts/b']],
        ['*.{ts,tsx}', ['a.ts', 'a.tsx'], ['src/a.ts', 'a.js']],
        ['src/**', ['src/a', 'src/a/b'], ['src', 'other/a']],
        ['**/{package,tsconfig*}.json', ['package.json', 'a/tsconfig.base.json'], ['a/packages.json']],
        ['{a,b{c,d},}/x', ['a/x', 'bc/x', 'bd/x', '/x'], ['b/x', 'c/x']],
        ['file?.[ch]', ['file1.c', 'filex.h'], ['file.c', 'file/.c', 'file1.x']],
        ['[!a-c]*', ['d', 'dog'], ['a', 'cat', '']],
        ['a[b', ['a[b'], ['ab']],
        ['a}*,*', ['a}x,y'], ['a']],
        ['', [''], ['a']],
        ['{a,b', [], ['a', 'b', '{a,b']],
        ['[z-a]', [], ['a', 'm', '[z-a]']]
    ])('%s takes what it says', (pattern, taken, left) => {
        const glob = new InsideGlob(pattern);

        expect(taken.filter((path) => !glob.matches(path))).toEqual([]);
        expect(left.filter((path) => glob.matches(path))).toEqual([]);
    });

    it('means what the library says it does, for patterns and paths of every kind', () => {
        const next = series(7);
        const parts = ['a', 'b', '.', '/', '*', '**', '**/', '?', '[ab]', '[!a]', '[^b]', '{a,b}', '{', '}', ',', '{*,b/}', 'node'];
        const letters = ['a', 'b', '.', '/', ',', '}', 'node', 'a/b', '\n'];
        const make = (from: readonly string[], most: number): string => Array.from({ length: next(most + 1) }, () => from[next(from.length)]).join('');
        const differs: string[] = [];
        let matched = 0;

        for (let round = 0; round < 4_000; round++) {
            const pattern = make(parts, 6);
            // One that starts at the root is held against the whole path, which the watches below are about.
            if (pattern.startsWith('/')) {
                continue;
            }
            const glob = new InsideGlob(pattern);

            for (let turn = 0; turn < 5; turn++) {
                const path = make(letters, 6);
                const ours = glob.matches(path);

                matched += ours ? 1 : 0;
                if (ours !== libraryMatches(path, pattern)) {
                    differs.push(`${JSON.stringify(pattern)} on ${JSON.stringify(path)}`);
                }
            }
        }

        expect(differs).toEqual([]);
        // Enough of both answers for the comparison to say something.
        expect(matched).toBeGreaterThan(1_000);
    });

    it.each([
        ['the same choice over and over', `${'{a,a}'.repeat(60)}b`],
        ['a long run of stars', `${'*'.repeat(999)}b`],
        ['stars apart', `${'*a'.repeat(499)}b`],
        ['a comma in a class', `{${'*[,]'.repeat(200)}b}`],
        ['folders apart', `${'**/'.repeat(300)}b`],
        ['groups in groups', `${'{*,'.repeat(200)}b${'}'.repeat(200)}c`],
        ['five wildcards', '*a*a*a*a*b']
    ])('costs no more than its length times that of the path with %s', (_name, pattern) => {
        const budget = new MatchBudget(Number.MAX_SAFE_INTEGER);
        const take = spyOn(budget, 'take');
        const path = 'a'.repeat(255);

        expect(new InsideGlob(pattern).matches(path, budget)).toBe(false);
        // A character of a pattern is at most four steps.
        expect(take.mock.calls.length).toBeLessThan(8 * pattern.length * (path.length + 1));
    });

    it('counts as asked for once all the patterns together cost too much', () => {
        const watchers: FileSystemWatcher[] = Array.from({ length: 5_000 }, () => ({ globPattern: `${'*a'.repeat(499)}b` }));

        expect(insideWatches(watchers.slice(0, 1), '/project', `/project/${'a'.repeat(255)}`, 2)).toBe(false);
        expect(insideWatches(watchers, '/project', `/project/${'a'.repeat(255)}`, 2)).toBe(true);
    });
});

describe('what a server inside asked to hear about', () => {
    const PATHS = ['/project/src/a.ts', '/project/node_modules/x/a.ts', '/project/.git/HEAD', '/elsewhere/a.ts', '/project/a.ts', 'c:\\project\\src\\a.ts'];
    const WATCHERS: FileSystemWatcher[] = [
        { globPattern: '**/*.ts' },
        { globPattern: '**/*.ts', kind: 2 },
        { globPattern: '/project/src/**' },
        { globPattern: '/elsewhere/*' },
        { globPattern: '**/node_modules/**' },
        { globPattern: { baseUri: 'file:///project/node_modules', pattern: '**/*.ts' } },
        { globPattern: { baseUri: { uri: 'file:///project', name: 'project' } as never, pattern: '*.ts' } },
        { globPattern: { baseUri: 'untitled:x', pattern: '**' } },
        { globPattern: 'C:/project/**' }
    ];

    it('is what the library says of a server on this machine', () => {
        const ask = (watches: typeof watchesFile): boolean[] =>
            ['/project', 'C:\\project'].flatMap((root) =>
                WATCHERS.flatMap((watcher) => PATHS.flatMap((path) => ([1, 2, 3] as const).map((type) => watches([watcher], root, path, type))))
            );
        const ours = ask(insideWatches);

        expect(ours).toEqual(ask(watchesFile));
        expect(new Set(ours).size).toBe(2);
    });

    it('takes a file or a folder by the filters of a file operation', () => {
        const takes = (
            pattern: { glob: string; matches?: 'file' | 'folder'; options?: { ignoreCase?: boolean } },
            directory = false,
            scheme?: string
        ): boolean => insideTakes([{ pattern, ...(scheme === undefined ? {} : { scheme }) }], 'file:///project/My%20App/a.TS', directory);

        expect(takes({ glob: '**/My App/*' })).toBe(true);
        expect(takes({ glob: '**/*.ts' })).toBe(false);
        expect(takes({ glob: '**/*.ts', options: { ignoreCase: true } })).toBe(true);
        expect(takes({ glob: '**', matches: 'folder' })).toBe(false);
        expect(takes({ glob: '**', matches: 'folder' }, true)).toBe(true);
        expect(takes({ glob: '**' }, false, 'untitled')).toBe(false);
    });
});
