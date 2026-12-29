import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostFs } from '../disk/host-fs.ts';
import { projectKey, type PlaceKey } from '../disk/place-key.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import { settle } from '../testing/settle.ts';
import { Environments } from './environments.ts';
import type { StartGuestFsOptions } from './guest-client.ts';
import type { EnvironmentAgents, EnvironmentState } from './provider.ts';
import { FakeGuest, fakeSpawn, insideAnswers, provider } from './test-helpers.ts';

const ENVIRONMENT = 'docker/container';

let root: string;
// `app` is bound in most tests, `other` never.
let app: string;
let other: string;
let state: { value: EnvironmentState };
let guests: { options: StartGuestFsOptions; fs: FakeGuest }[];
let failing: string | null;
let environments: Environments;
let bindings: string;

function makeEnvironments(): Environments {
    const folders: Record<string, string> = { app, other };
    const made = new Environments({
        path: bindings,
        spawn: fakeSpawn(insideAnswers()).spawn,
        connect: () => new Socket(),
        folderOf: (projectId) => folders[projectId] ?? null,
        located: () => [],
        onMachine: () => Object.entries(folders).map(([projectId, folder]) => ({ projectId, folder, added: [] })),
        projectsHolding: () => [],
        startFs: async (options) => {
            if (failing !== null) {
                throw new Error(failing);
            }
            const fs = new FakeGuest({ place: options.place });

            guests.push({ options, fs });

            return fs;
        },
        machineEnv: { PATH: '/usr/bin', HOME: '/home/me' },
        log: () => undefined
    });

    made.attach({
        environments: () => [
            provider(state, {
                mounts: (target) =>
                    Promise.resolve([
                        { host: target.folder, inside: '/workspace' },
                        { host: join(root, 'trees'), inside: '/trees' },
                        ...target.shares.map(({ host, inside }) => ({ host, inside }))
                    ])
            })
        ],
        onEnvironmentsChanged: () => () => undefined
    });
    made.serving(4210);

    return made;
}

/* Where work runs, in one word. */
function whereOf(lookup: FsLookup): string {
    return lookup.kind === 'not-ready' ? lookup.reason : lookup.fs === hostFs ? 'machine' : lookup.fs.place.kind;
}

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-work-')));
    app = join(root, 'app');
    other = join(root, 'other');
    bindings = join(root, 'environments.json');
    state = { value: 'running' };
    guests = [];
    failing = null;
    await Promise.all([app, other, join(root, 'trees')].map((folder) => mkdir(folder, { recursive: true })));
    environments = makeEnvironments();
});

afterEach(async () => {
    environments.dispose();
    await rm(root, { recursive: true, force: true });
});

describe('the work of a project', () => {
    test('runs on the machine until a person binds it, and there again once it is unbound', async () => {
        expect(whereOf(await environments.work.of('app'))).toBe('machine');
        await environments.bind('app', ENVIRONMENT);
        expect(whereOf(await environments.work.of('app'))).toBe('mounted');
        expect(whereOf(await environments.work.of('other'))).toBe('machine');
        await environments.bind('app', null);
        expect(whereOf(await environments.work.of('app'))).toBe('machine');
        expect(guests.map(({ fs }) => fs.ends)).toEqual([1]);
    });

    test('is refused with the reason while the environment is not ready, never on the machine', async () => {
        state.value = 'stopped';
        await environments.bind('app', ENVIRONMENT);

        expect(whereOf(await environments.work.of('app'))).toBe('This project runs in Docker, which is not ready. Start it from the Run menu.');
        expect(whereOf(await environments.work.at(app))).toContain('not ready');
    });

    test('is refused for every project when nobody can tell which are bound', async () => {
        await writeFile(bindings, 'no json');
        const unreadable = makeEnvironments();

        expect(whereOf(unreadable.work.now('other'))).toContain('cannot be read');
        expect(whereOf(await unreadable.work.at(other))).toContain('cannot be read');
        unreadable.dispose();
    });

    test('a file guest that does not start leaves the terminals ready and says why git cannot run', async () => {
        failing = 'no node there';
        const status = await environments.bind('app', ENVIRONMENT);

        expect(status.ready).toBe(true);
        expect(environments.placeNow({ owner: { kind: 'project', projectId: 'app' }, cwd: app }).kind).toBe('inside');
        expect(whereOf(await environments.work.of('app'))).toBe('The files inside Docker cannot be reached: no node there');

        failing = null;
        await environments.refresh('app');
        expect(whereOf(await environments.work.of('app'))).toBe('mounted');
    });

    test('a file guest that ends takes no terminal along, and is opened again only when the environment is asked again', async () => {
        await environments.bind('app', ENVIRONMENT);
        await environments.work.of('app');
        const moved: PlaceKey[] = [];

        environments.work.onMove((key) => moved.push(key));
        guests[0]!.fs.endBy('it was killed');
        await settle();
        expect(moved).toEqual([projectKey('app')]);
        expect(whereOf(await environments.work.of('app'))).toBe('The files inside Docker cannot be reached: it was killed');
        expect(environments.ready.isReady(projectKey('app'))).toBe(true);
        expect(guests).toHaveLength(1);
        await environments.refresh('app');
        expect(whereOf(await environments.work.of('app'))).toBe('mounted');
    });

    test('its guest reaches the folders the environment shows and not the folders of the accounts', async () => {
        const account = join(root, 'account');

        await mkdir(account);
        environments.useAgents({ clis: () => [], accountFolders: () => [{ kind: 'claude', folder: account }] } satisfies EnvironmentAgents);
        await environments.bind('app', ENVIRONMENT);
        expect(guests.at(-1)!.options.roots).toEqual(['/workspace', '/trees']);
    });
});

describe('a folder a request names without its project', () => {
    async function repository(folder: string): Promise<void> {
        await mkdir(join(folder, '.git', 'worktrees', 'side'), { recursive: true });
        await writeFile(join(folder, '.git', 'worktrees', 'side', 'commondir'), '../..\n');
    }

    test('goes by the project that holds it, the nearest when two do', async () => {
        await environments.bind('app', ENVIRONMENT);
        await mkdir(join(app, 'src'));

        expect(whereOf(await environments.work.at(join(app, 'src')))).toBe('mounted');
        expect(whereOf(await environments.work.at(join(app, 'gone', 'file.ts')))).toBe('mounted');
        expect(whereOf(await environments.work.at(other))).toBe('machine');
        expect(whereOf(await environments.work.at(root))).toBe('machine');
    });

    test('a worktree elsewhere goes by its repository, whichever side made it', async () => {
        await Promise.all([repository(app), repository(other)]);
        await environments.bind('app', ENVIRONMENT);
        const worktree = async (name: string, gitDir: string): Promise<string> => {
            const folder = join(root, 'trees', name);

            await mkdir(folder, { recursive: true });
            await writeFile(join(folder, '.git'), `gitdir: ${gitDir}\n`);

            return folder;
        };

        expect(whereOf(await environments.work.at(await worktree('here', join(app, '.git/worktrees/side'))))).toBe('mounted');
        expect(whereOf(await environments.work.at(await worktree('inside', '/workspace/.git/worktrees/side')))).toBe('mounted');
        expect(whereOf(await environments.work.at(await worktree('others', join(other, '.git/worktrees/side'))))).toBe('machine');
    });

    test('a worktree made inside an environment that is not ready is refused, since nobody can tell whose it is', async () => {
        await repository(app);
        const folder = join(root, 'trees', 'side');

        await mkdir(folder);
        await writeFile(join(folder, '.git'), 'gitdir: /workspace/.git/worktrees/side\n');
        state.value = 'stopped';
        await environments.bind('app', ENVIRONMENT);

        expect(whereOf(await environments.work.at(folder))).toContain('which is not on this machine');
    });

    test('the top of the repository a bound project is a part of goes inside too', async () => {
        await mkdir(join(root, '.git'));
        await environments.bind('app', ENVIRONMENT);

        expect(whereOf(await environments.work.at(root))).toBe('mounted');
        expect(whereOf(await environments.work.at(other))).toBe('machine');
    });
});
