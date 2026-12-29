import { describe, expect, test } from 'bun:test';
import { ProjectFsError } from '../disk/fs-error.ts';
import { NO_MACHINE_HOME } from '../disk/machine-home.ts';
import { projectKey } from '../disk/place-key.ts';
import { MAX_LIST_ENTRIES, type FsName, type SpawnResult } from '../disk/project-fs.ts';
import { FakeProjectFs, type FakeSpawn } from '../testing/fake-project-fs.ts';
import type { InsidePlace } from './inside-place.ts';
import { grepInside, searchInside, searchTime } from './inside-search.ts';

const FOLDER = '/workspaces/app';

function ran(stdout: string, code = 0): SpawnResult {
    return { code, stdout: new TextEncoder().encode(stdout), stderr: '' };
}

/* A guest without git and ripgrep, which may end or tell of a read. */
class BareGuest extends FakeProjectFs {
    ended = false;
    readonly listed: string[] = [];
    onRead: (path: string) => void = () => undefined;

    constructor(name: string) {
        super({ place: { kind: 'environment', id: projectKey(name), life: 1 }, spawn: () => ran('', 127) });
    }

    override async names(dir: string): Promise<FsName[]> {
        this.refuseWhenEnded();
        this.listed.push(dir);

        return super.names(dir);
    }

    override async read(path: string, options?: { offset?: number; length?: number }): Promise<Uint8Array> {
        this.refuseWhenEnded();
        this.onRead(path);

        return super.read(path, options);
    }

    private refuseWhenEnded(): void {
        if (this.ended) {
            throw new ProjectFsError('ended', 'the file guest ended');
        }
    }
}

function placeOn(fs: FakeProjectFs): InsidePlace {
    return {
        projectId: 'inside',
        fs,
        folder: FOLDER,
        roots: [FOLDER],
        shownWorktrees: async () => [],
        within: null,
        home: { refuse: async () => undefined, refuseHolding: async () => undefined, policy: async () => NO_MACHINE_HOME }
    };
}

describe('a search inside an environment without git or ripgrep', () => {
    test('never lists what it never shows, however much is in there', async () => {
        const fs = new BareGuest('modules').seed({ [`${FOLDER}/src/main.ts`]: '', [`${FOLDER}/node_modules/dep/main.ts`]: '' });

        expect(await searchInside(placeOn(fs), FOLDER, 'main')).toEqual({ files: ['src/main.ts'], truncated: false });
        expect(fs.listed).toEqual([FOLDER, `${FOLDER}/src`]);
    });

    test('finds what is in a folder that holds more than one listing hands out', async () => {
        const many = Object.fromEntries(Array.from({ length: MAX_LIST_ENTRIES + 1 }, (_, i) => [`${FOLDER}/file-${i}.txt`, '']));
        const fs = new BareGuest('many').seed(many);

        expect(await searchInside(placeOn(fs), FOLDER, `file-${MAX_LIST_ENTRIES}`)).toEqual({ files: [`file-${MAX_LIST_ENTRIES}.txt`], truncated: false });
    });

    test('matches a regular expression too', async () => {
        const fs = new BareGuest('regex').seed({ [`${FOLDER}/a.ts`]: 'const greeting = 1;\n' });

        expect(await grepInside(placeOn(fs), FOLDER, 'gree.ing', { regex: true })).toMatchObject({ matches: [{ path: 'a.ts', line: 1 }], truncated: false });
    });

    test('stops a pattern that backtracks without end, and answers with what it found before', async () => {
        const fs = new BareGuest('slow').seed({ [`${FOLDER}/a.txt`]: 'aaa\n', [`${FOLDER}/b.txt`]: `${'a'.repeat(64)}b\n` });
        let stop = (): void => undefined;

        // The time is up once the thread was handed the file it never gets through.
        fs.onRead = (path) => {
            if (path.endsWith('/b.txt')) {
                setImmediate(() => stop());
            }
        };

        const found = await grepInside(placeOn(fs), FOLDER, '^(a+)+$', {
            regex: true,
            budget: (end) => {
                stop = end;

                return () => undefined;
            }
        });

        expect(found).toMatchObject({ matches: [{ path: 'a.txt', line: 1 }], files: 1, truncated: true });
    });

    test('fails when the guest ended rather than answer that nothing is there', async () => {
        const fs = new BareGuest('ended').seed({ [`${FOLDER}/a.txt`]: 'text' });
        fs.ended = true;

        await expect(searchInside(placeOn(fs), FOLDER, 'a')).rejects.toMatchObject({ code: 'ended' });
    });

    test('fails when the guest ends while the files are read', async () => {
        const fs = new BareGuest('ending').seed({ [`${FOLDER}/a.txt`]: 'text', [`${FOLDER}/b.txt`]: 'text' });
        fs.onRead = () => {
            fs.ended = true;
        };

        await expect(grepInside(placeOn(fs), FOLDER, 'text')).rejects.toMatchObject({ code: 'ended' });
    });
});

describe('a search inside an environment with git and ripgrep', () => {
    /* A guest whose git and ripgrep print these names. */
    function printing(name: string, names: readonly string[], printed: FakeSpawn = () => ran(names.map((entry) => `${entry}\0`).join(''))): FakeProjectFs {
        return new FakeProjectFs({ place: { kind: 'environment', id: projectKey(name), life: 1 }, spawn: printed }).seed({
            [`${FOLDER}/a.txt`]: 'the text',
            '/etc/secret': 'the text of another folder'
        });
    }

    test('goes only by names below the folder, and reads none that a link leads out of it', async () => {
        const fs = printing('names', ['./a.txt', '../../etc/secret', '/etc/secret', 'link']).link(`${FOLDER}/link`, '/etc/secret');

        expect((await searchInside(placeOn(fs), FOLDER, '')).files.sort()).toEqual(['a.txt', 'link']);
        expect((await grepInside(placeOn(fs), FOLDER, 'text')).matches.map(({ path }) => path)).toEqual(['a.txt']);
    });

    test('takes a list of files however long it is', async () => {
        const names = Array.from({ length: 30_000 }, (_, i) => `${'deep/'.repeat(20)}file-${i}.ts`);

        expect((await searchInside(placeOn(printing('long', names)), FOLDER, 'file-29999')).files).toEqual([names.at(-1)!]);
    });

    test.each(['timeout', 'too-large', 'ended'] as const)('says that git was cut off with %s instead of walking the folder', async (code) => {
        const fs = printing(code, [], () => {
            throw new ProjectFsError(code, 'cut off');
        });

        await expect(searchInside(placeOn(fs), FOLDER, 'a')).rejects.toMatchObject({ code });
    });

    test('answers with what ripgrep told of before its time was up', async () => {
        const fs = printing('slow-ripgrep', []);

        fs.run = async (argv, options) => {
            if (argv[0] === 'rg') {
                options.onOutput(new TextEncoder().encode('./a.txt\0./b.t'), 'stdout');
                throw new ProjectFsError('timeout', 'took too long');
            }

            return { code: 0, truncated: false };
        };

        expect(await grepInside(placeOn(fs), FOLDER, 'text')).toMatchObject({ matches: [{ path: 'a.txt' }], truncated: true });
    });

    test('walks for as long as its time lasts, and gives every step what is left of it', async () => {
        const fs = printing('time', [], () => ran('', 127)).seed({ [`${FOLDER}/deep/b.txt`]: 'the text' });
        let now = 0;
        const listing = fs.names.bind(fs);

        fs.names = async (dir) => {
            now += 600;

            return await listing(dir);
        };

        expect(
            await grepInside(
                placeOn(fs),
                FOLDER,
                'text',
                {},
                searchTime(500, () => now)
            )
        ).toMatchObject({ matches: [{ path: 'a.txt' }], truncated: true });
        expect(fs.ran.map(({ options }) => options.timeoutMs)).toEqual([500, 500, 500]);
    });
});

test('ripgrep inside reads dot files in a repository, as on the machine, and only there', async () => {
    const flagsIn = async (repository: boolean): Promise<string[]> => {
        const fs = new FakeProjectFs({
            place: { kind: 'environment', id: projectKey(repository ? 'repository' : 'folder'), life: 1 },
            spawn: (argv) => (argv[0] === 'rg' ? ran('', 1) : repository ? ran(`${FOLDER}\n`) : ran('', 128))
        }).seed({ [`${FOLDER}/a.txt`]: '' });

        await grepInside(placeOn(fs), FOLDER, 'text');

        return fs.ran.find(({ argv }) => argv[0] === 'rg')!.argv;
    };

    expect(await flagsIn(true)).toEqual(expect.arrayContaining(['--hidden', '--glob=!.git', '--glob=!.ruimte']));
    expect(await flagsIn(false)).not.toContain('--hidden');
});
