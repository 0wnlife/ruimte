import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noneIfInside, nullUnlessInside, provideInsideFolders, refuseStartInside, RunsInsideError, startRefusal } from './machine-start.ts';

let root: string;
let folders: string[] | null;
let stop: () => void;

function at(...parts: string[]): string {
    return join(root, ...parts);
}

/* A git folder as far as its discovery goes, without starting git. */
async function gitFolder(path: string): Promise<void> {
    await mkdir(join(path, 'objects'), { recursive: true });
    await writeFile(join(path, 'HEAD'), 'ref: refs/heads/main\n');
}

/* A worktree at `path` of the repository at `main`, with its own git folder where git keeps it. */
async function worktree(main: string, path: string): Promise<void> {
    const own = join(main, '.git', 'worktrees', 'one');
    await mkdir(own, { recursive: true });
    await writeFile(join(own, 'HEAD'), 'ref: refs/heads/one\n');
    await writeFile(join(own, 'commondir'), '../..\n');
    await mkdir(path, { recursive: true });
    await writeFile(join(path, '.git'), `gitdir: ${own}\n`);
}

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-machine-start-')));
    await gitFolder(at('app', '.git'));
    await mkdir(at('app', 'src'));
    await gitFolder(at('other', '.git'));
    folders = [at('app')];
    stop = provideInsideFolders({ folders: () => folders, worktreeFolders: () => [at('worktrees')] });
});

afterEach(async () => {
    stop();
    await rm(root, { recursive: true, force: true });
});

describe('where a program may start on the machine', () => {
    test('nothing is in the way while no project runs in an environment', async () => {
        folders = [];
        expect(await startRefusal(at('app'))).toBeNull();
    });

    test('not in the folder a process inside can write, below it, or through a link to it', async () => {
        await symlink(at('app'), at('linked'));

        for (const folder of [at('app'), at('app', 'src'), at('linked'), at('app', 'gone')]) {
            expect(await startRefusal(folder)).toStartWith('Git for this project runs inside its environment.');
        }
        expect(await startRefusal(at('other'))).toBeNull();
    });

    test('not in the repository above the folder, whichever folder of it asks', async () => {
        folders = [at('app', 'src')];
        await mkdir(at('app', 'docs'));
        expect(await startRefusal(at('app'))).not.toBeNull();
        expect(await startRefusal(at('app', 'docs'))).not.toBeNull();
    });

    test('not in a repository with a submodule a process inside can write', async () => {
        await gitFolder(at('other', '.git', 'modules', 'lib'));
        await mkdir(at('other', 'lib'));
        await writeFile(at('other', 'lib', '.git'), 'gitdir: ../.git/modules/lib\n');
        folders = [at('other', 'lib')];
        expect(await startRefusal(at('other'))).not.toBeNull();
    });

    test('not in a worktree of its repository, nor in the main checkout of a worktree it can write', async () => {
        await worktree(at('app'), at('worktrees', 'one'));
        expect(await startRefusal(at('worktrees', 'one'))).not.toBeNull();

        await worktree(at('other'), at('beside'));
        folders = [at('beside')];
        expect(await startRefusal(at('other'))).not.toBeNull();
        expect(await startRefusal(at('app'))).toBeNull();
    });

    test('not in a worktree that has its git folder with it, which git never makes', async () => {
        await gitFolder(at('worktrees', 'planted', '.git'));
        expect(await startRefusal(at('worktrees', 'planted'))).not.toBeNull();
    });

    test('git may start in a folder of no repository with such a folder below it, another program may not', async () => {
        expect(await startRefusal(root)).toBeNull();
        expect(await startRefusal(root, 'An agent')).toStartWith('An agent for this project runs inside its environment.');
    });

    test('a folder that cannot be judged is refused and says so', async () => {
        await mkdir(at('huge'));
        await writeFile(at('huge', '.git'), `gitdir: ${'x'.repeat(100_000)}`);
        await mkdir(at('astray'));
        await writeFile(at('astray', '.git'), 'gitdir: /nowhere/at/all\n');

        expect(await startRefusal(at('huge'))).toContain('cannot tell');
        expect(await startRefusal(at('astray'))).toContain('cannot tell');

        folders = null;
        expect(await startRefusal(at('other'))).toContain('cannot tell');
    });
});

test('a refusal is an error of its own, which a read that answers null or nothing does not hide by accident', async () => {
    const refused = await refuseStartInside(at('app')).then(
        () => null,
        (e: unknown) => e
    );

    expect(refused).toBeInstanceOf(RunsInsideError);
    expect(refused).toMatchObject({ code: 'runs-inside' });
    expect(() => nullUnlessInside(refused)).toThrow(RunsInsideError);
    expect(nullUnlessInside(new Error('no repository'))).toBeNull();
    expect(noneIfInside(refused)).toEqual([]);
    expect(() => noneIfInside(new Error('broken'))).toThrow('broken');
});
