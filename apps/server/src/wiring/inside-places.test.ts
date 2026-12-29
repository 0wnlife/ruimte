import { describe, expect, test } from 'bun:test';
import { hostFs } from '../disk/host-fs.ts';
import { projectKey } from '../disk/place-key.ts';
import { readyFs, type FsLookup, type ProjectFs } from '../disk/project-fs.ts';
import type { Environments } from '../environments/environments.ts';
import { currentGit, onGit } from '../git/executor.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { gitPlaceOf, projectGitOf } from './inside-places.ts';

const BOX = { environment: 'docker/container', instance: 'box' };
const MACHINE: FsLookup = { kind: 'ready', fs: hostFs };
const STOPPED: FsLookup = { kind: 'not-ready', reason: 'the container is stopped' };
const BOUND: FsLookup = { kind: 'ready', fs: new FakeProjectFs({ place: { kind: 'mounted', id: projectKey('bound'), life: 1 } }) };

/* Environments where `in1` lives in a stopped instance and `bound` works in the environment of its folder `/home/me/bound`. */
const placeOf = gitPlaceOf({
    work: {
        of: async (projectId: string) => (projectId === 'in1' ? STOPPED : projectId === 'bound' ? BOUND : MACHINE),
        at: async (path: string) => (path.startsWith('/home/me/bound') ? BOUND : MACHINE)
    },
    files: { lookupAt: () => STOPPED }
} as unknown as Environments);

describe('where a git request runs', () => {
    test('is where the work of the project it names runs, whatever location it adds', async () => {
        expect(await placeOf({ cwd: '/workspaces/app', projectId: 'in1' })).toBe(STOPPED);
        expect(await placeOf({ projectId: 'bound' })).toBe(BOUND);
        expect(await placeOf({ cwd: '/home/me/app', projectId: 'here', location: BOX })).toBe(MACHINE);
    });

    test('is where the work in its folder runs when it names no project, whichever field holds the folder', async () => {
        for (const field of ['cwd', 'repo', 'folder', 'path']) {
            expect(await placeOf({ [field]: '/home/me/bound/src' } as never)).toBe(BOUND);
            expect(await placeOf({ [field]: '/home/me/app' } as never)).toBe(MACHINE);
        }
        expect(await placeOf({ paths: ['/home/me/bound'] })).toBe(BOUND);
        // Beside a folder, `path` and `paths` name files in it.
        expect(await placeOf({ cwd: '/home/me/bound', path: 'a.ts', paths: ['a.ts'] } as never)).toBe(BOUND);
    });

    test('is inside for a folder of a bound project, also when the request names another project', async () => {
        expect(await placeOf({ cwd: '/home/me/bound', projectId: 'here' })).toBe(BOUND);
    });

    test('is the instance a request without a project names, and the machine when it names nothing', async () => {
        expect(await placeOf({ location: { ...BOX, title: 'Box' } } as never)).toBe(STOPPED);
        expect(readyFs(await placeOf({}))).toBe(hostFs);
    });
});

describe('git for a project beside its files', () => {
    const stores = (workFsOf: () => ProjectFs, location: ReturnType<ProjectStore['locationOf']> = null) => ({
        locationOf: () => location,
        fsOf: () => {
            throw new Error('the container is stopped');
        },
        workFsOf
    });

    test('runs inside for a bound project, whose files stay here while it cannot', async () => {
        const shown = readyFs(BOUND);

        expect(
            projectGitOf(
                stores(() => shown),
                'bound'
            ).fs
        ).toBe(shown);

        const stopped = projectGitOf(
            stores(() => {
                throw new Error('the container is stopped');
            }),
            'bound'
        );

        expect(stopped.fs).toBe(hostFs);
        await expect(onGit(stopped, async () => await currentGit().run(['status'], '/home/me/bound'))).rejects.toMatchObject({
            code: 'runs-inside',
            message: 'the container is stopped'
        });
    });

    test('is not there at all for a project that lives in an environment that is not ready', () => {
        expect(() =>
            projectGitOf(
                stores(() => hostFs, { ...BOX, title: 'Box' }),
                'in1'
            )
        ).toThrow('the container is stopped');
    });
});
