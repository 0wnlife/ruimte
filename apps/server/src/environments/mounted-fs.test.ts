import { describe, expect, test } from 'bun:test';
import { storedPlace } from '../disk/fs-place.ts';
import { projectKey } from '../disk/place-key.ts';
import type { FsBurst } from '../disk/project-fs.ts';
import { gitExecutorOn, onGit } from '../git/executor.ts';
import { ignoredPaths } from '../git/ignore.ts';
import { repositoryRoot } from '../git/run.ts';
import { FakeProjectFs, type FakeSpawn } from '../testing/fake-project-fs.ts';
import { answer, scriptedGit } from '../testing/scripted-git.ts';
import { MountedFs } from './mounted-fs.ts';
import { PathMap } from './path-map.ts';

// Paths of a machine that is not Windows; what a name with a backslash does there is `boot.test.ts`'s.
describe.skipIf(process.platform === 'win32')('a folder of the machine reached from inside', () => {
    function mounted(spawn?: FakeSpawn): { inside: FakeProjectFs; fs: MountedFs } {
        const inside = new FakeProjectFs({ spawn }).seed({ '/workspace/app/src/a.ts': 'a', '/workspace/app/.git/HEAD': 'ref' });
        const fs = new MountedFs(inside, {
            life: 1,
            title: 'Dev container',
            paths: new PathMap(projectKey('p1'), [
                { host: '/home/dev/code', inside: '/workspace' },
                { host: '/home/dev/trees', inside: '/trees' }
            ])
        });

        return { inside, fs };
    }

    test('reads, lists and writes by the paths of the machine', async () => {
        const { inside, fs } = mounted();

        expect(new TextDecoder().decode(await fs.read('/home/dev/code/app/src/a.ts'))).toBe('a');
        expect((await fs.list('/home/dev/code/app/src')).entries.map((entry) => entry.path)).toEqual(['/home/dev/code/app/src/a.ts']);
        expect(await fs.realpath('/home/dev/code/app')).toBe('/home/dev/code/app');
        await fs.write('/home/dev/code/app/b.ts', new TextEncoder().encode('b'), { atomic: true });
        expect(inside.text('/workspace/app/b.ts')).toBe('b');
    });

    test("its files are the machine's, so nothing on disk about them moves when the project is bound", () => {
        expect(storedPlace(mounted().fs.place)).toBeNull();
    });

    test('a folder no mount shows is refused, never looked for inside under the same path', async () => {
        const { inside, fs } = mounted();

        inside.seed({ '/etc/hosts': 'inside' });
        await expect(fs.read('/etc/hosts')).rejects.toMatchObject({ code: 'outside-root', message: '/etc/hosts is not shared with Dev container' });
        await expect(fs.run(['git', 'status'], { cwd: '/etc' } as never)).rejects.toMatchObject({ code: 'outside-root' });
        expect(inside.ran).toEqual([]);
    });

    test('a path inside that no mount shows leads back to itself and to nothing on the machine', async () => {
        const { inside, fs } = mounted();
        const scratch = await fs.scratch();

        expect(scratch).toMatch(/^\/\.ruimte-inside\/[0-9a-f]{12}\/tmp\/ruimte-\d+$/);
        await fs.write(`${scratch}/index`, new Uint8Array([1]), { atomic: false });
        expect(inside.exists(`${fs.toProgram(scratch)}/index`)).toBe(true);
        expect(fs.toProgram(fs.fromProgram('/home/dev/code/app'))).toBe('/home/dev/code/app');
        expect(fs.fromProgram('/workspace/../etc/passwd')).toStartWith('/.ruimte-inside/');
        expect(fs.fromProgram('src/a.ts')).toBe('src/a.ts');
    });

    test('a watch tells changes by the folder it was asked for', () => {
        const { inside, fs } = mounted();
        const bursts: FsBurst[] = [];
        const stop = fs.watch('/home/dev/code/app', { recursive: true }, { onChange: (burst) => bursts.push(burst), onEnd: () => undefined });

        inside.touch('/workspace/app/src/a.ts');
        stop();
        expect(bursts).toEqual([{ kind: 'paths', changes: [{ path: '/home/dev/code/app/src/a.ts', kind: 'changed' }] }]);
    });

    test('git runs in the folder inside and what it prints is named by the machine', async () => {
        const { inside, fs } = mounted(
            scriptedGit({
                'rev-parse --show-toplevel': answer('/workspace/app\n'),
                'ls-files': answer(''),
                'check-ignore': (_args, options) => answer(String(options.stdin).split('\0').includes('/workspace/app/dist') ? '/workspace/app/dist\0' : '')
            })
        );

        await onGit(gitExecutorOn(fs), async () => {
            expect(await repositoryRoot('/home/dev/code/app')).toBe('/home/dev/code/app');
            expect([...(await ignoredPaths(['/home/dev/code/app/dist', '/home/dev/code/app/src'], '/home/dev/code/app'))]).toEqual(['/home/dev/code/app/dist']);
        });
        expect(new Set(inside.ran.map(({ options }) => options.cwd))).toEqual(new Set(['/workspace/app']));
    });
});
