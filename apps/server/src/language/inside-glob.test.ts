import { afterEach, beforeEach, describe, expect, it, spyOn, type Mock } from 'bun:test';
import { watchesFile, type FileSystemWatcher } from '@adecore/lsp';
import { InsideGlob, insideTakes, insideWatches, MatchBudget, MatchBurst } from './inside-glob.ts';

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

describe('what every new name costs once the patterns are read', () => {
    const NAMES = Array.from({ length: 20 }, (_, i) => `/project/src/new-${i}.ts`);
    const TYPES = [1, 2, 3] as const;
    let taken: Mock<MatchBudget['take']>;

    /* The steps the names take, each on a budget of its own as in a burst that never runs out. */
    const stepsOver = (watchers: readonly FileSystemWatcher[]): number => {
        taken.mockClear();
        for (const name of NAMES) {
            const burst = new MatchBurst();

            expect(TYPES.some((type) => insideWatches(watchers, '/project', name, type, burst))).toBe(false);
        }

        // The step of a path is taken off its burst too, so every one is counted twice.
        return taken.mock.calls.reduce((sum, [steps = 1]) => sum + steps, 0) / 2;
    };
    /* Reads every pattern, over as many names as the budgets for that take. */
    const readAll = (watchers: readonly FileSystemWatcher[]): void =>
        watchers.forEach((watcher) => insideWatches([watcher], '/project', '/project/first.ts', 1));

    beforeEach(() => {
        taken = spyOn(MatchBudget.prototype, 'take');
    });

    afterEach(() => {
        taken.mockRestore();
    });

    it('reads the folder of a relative pattern once, however many names and kinds of change are held against it', () => {
        let reads = 0;
        const watchers: FileSystemWatcher[] = Array.from({ length: 5_000 }, (_, i) => ({
            globPattern: {
                pattern: '**/*.ts',
                get baseUri(): string {
                    reads++;

                    return `file:///elsewhere/${i}`;
                }
            }
        }));

        readAll(watchers);
        expect(reads).toBe(watchers.length);
        // The look at each watcher, and the comparing of its folder with the path.
        expect(stepsOver(watchers)).toBeLessThan(3 * watchers.length * NAMES.length * TYPES.length);
        expect(reads).toBe(watchers.length);
    });

    it('counts the length of a pattern and its folder when they are read, and only then', () => {
        const folder = `/elsewhere/${'b'.repeat(2_000)}`;
        const watcher: FileSystemWatcher = { globPattern: { baseUri: `file://${folder}`, pattern: 'a'.repeat(1_000) } };

        readAll([watcher]);
        expect(taken.mock.calls.flatMap(([steps = 1]) => (steps > 1 ? [steps] : []))).toEqual([1_000, 1_000, folder.length + 1, folder.length + 1]);
        expect(stepsOver([watcher])).toBe(NAMES.length * TYPES.length);
    });

    it('counts the comparing of a folder that is nearly as long as the path', () => {
        const long = 'b'.repeat(3_200);
        const watcher: FileSystemWatcher = { globPattern: { baseUri: `file:///project/${long}`, pattern: '*' } };

        readAll([watcher]);
        taken.mockClear();
        expect(insideWatches([watcher], '/project', `/project/${long}c/a.ts`, 1)).toBe(false);
        expect(taken.mock.calls.some(([steps = 1]) => steps >= 200)).toBe(true);
    });

    it('takes no memory as long as a pattern for one that fails on the first character', () => {
        const watchers: FileSystemWatcher[] = Array.from({ length: 1_000 }, () => ({ globPattern: `x${'*a'.repeat(499)}` }));

        readAll(watchers);

        const { Float64Array: Doubles, Int32Array: Integers } = globalThis;
        let allocated = 0;
        const counting = <List extends typeof Doubles | typeof Integers>(list: List): List =>
            new Proxy(list, {
                construct: (target, args: [number]) => {
                    allocated += args[0];

                    return Reflect.construct(target, args) as object;
                }
            });

        globalThis.Float64Array = counting(Doubles);
        globalThis.Int32Array = counting(Integers);
        try {
            expect(new Int32Array(1)).toHaveLength(1);
            expect(allocated).toBe(1);
            // One look, one step to stand at the start.
            expect(stepsOver(watchers)).toBe(2 * watchers.length * NAMES.length * TYPES.length);
            expect(allocated).toBe(1);
        } finally {
            globalThis.Float64Array = Doubles;
            globalThis.Int32Array = Integers;
        }
    });

    it('keeps two patterns apart that are matched on the same list, the longer one after the shorter', () => {
        const [short, long] = [new InsideGlob('*b'), new InsideGlob(`${'{a,b}'.repeat(3_000)}*`)];

        expect(short.matches('ab')).toBe(true);
        expect(long.matches('ab'.repeat(1_500))).toBe(true);
        expect(long.matches('ab'.repeat(1_499))).toBe(false);
        expect(short.matches('ab')).toBe(true);
        expect(short.matches('ba')).toBe(false);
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
