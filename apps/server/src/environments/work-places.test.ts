import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_ENVIRONMENT_PATH, MAX_WORKTREES_INSIDE } from '@ruimte/contracts';
import { hostFs } from '../disk/host-fs.ts';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { provideInsideFolders, startRefusal } from '../disk/machine-start.ts';
import { projectKey, type PlaceKey } from '../disk/place-key.ts';
import { MACHINE_REACH } from '../disk/port-reach.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import type { StandingInside } from '../disk/standing-inside.ts';
import { settle } from '../testing/settle.ts';
import type { Mount } from './boot.ts';
import { Environments } from './environments.ts';
import type { StartGuestFsOptions } from './guest-client.ts';
import type { EnvironmentAgents, EnvironmentState } from './provider.ts';
import { FakeGuest, fakeSpawn, insideAnswers, noWork, provider } from './test-helpers.ts';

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
// What the provider says of the machine's worktree folder, `trees`.
let treesAs: Mount['as'];
// What the container says of the paths it is asked about.
let inside: { standing: StandingInside };
let minding: () => void;

/* `mounted` is the folder of the machine the environment shows for a project's own. */
function makeEnvironments(mounted = (folder: string): string => folder): Environments {
    const folders: Record<string, string> = { app, other };
    // Those of this test alone, since a guest may still be opening when it ends.
    const started = guests;
    const made = new Environments({
        path: bindings,
        spawn: fakeSpawn((argv) => insideAnswers('', inside)(argv)).spawn,
        connect: () => new Socket(),
        folderOf: (projectId) => folders[projectId] ?? null,
        projectsHolding: () => [],
        insideWork: noWork(),
        startFs: async (options) => {
            if (failing !== null) {
                throw new Error(failing);
            }
            const fs = new FakeGuest({ place: options.place });

            started.push({ options, fs });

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
                        { host: mounted(target.folder), inside: '/workspace' },
                        { host: join(root, 'trees'), inside: '/trees', as: treesAs },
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
    treesAs = undefined;
    inside = { standing: 'stands' };
    await Promise.all([app, other, join(root, 'trees')].map((folder) => mkdir(folder, { recursive: true })));
    environments = makeEnvironments();
    minding = provideInsideFolders({ folders: () => environments.insideFolders(), worktreeFolders: () => [] });
});

afterEach(async () => {
    minding();
    environments.dispose();
    await rm(root, { recursive: true, force: true });
});

describe('the work of a project', () => {
    test('runs on the machine until a person binds it, and there again once it is unbound', async () => {
        expect(whereOf(await environments.work.of('app'))).toBe('machine');
        await environments.bind('app', ENVIRONMENT);
        expect(whereOf(await environments.work.of('app'))).toBe('mounted');
        expect(whereOf(await environments.work.of('other'))).toBe('machine');
        expect([environments.work.holds(projectKey('app')), environments.work.holds(projectKey('other'))]).toEqual([true, false]);
        await environments.bind('app', null);
        expect(environments.work.holds(projectKey('app'))).toBe(false);
        expect(whereOf(await environments.work.of('app'))).toBe('machine');
        expect(guests.map(({ fs }) => fs.ends)).toEqual([1]);
    });

    test('is refused with the reason while the environment is not ready, never on the machine', async () => {
        state.value = 'stopped';
        await environments.bind('app', ENVIRONMENT);

        expect(whereOf(await environments.work.of('app'))).toBe('This project runs in Docker, which is not ready. Start it from the Run menu.');
        expect(whereOf(await environments.work.at(app))).toContain('not ready');
    });

    test('has its files ready for a start that asks, also after their guest ended by itself', async () => {
        await environments.bind('app', ENVIRONMENT);
        await environments.work.of('app');
        guests[0]!.fs.endBy('the connection was lost');
        await settle();
        expect(whereOf(environments.work.now('app'))).toContain('the connection was lost');

        await environments.readyFiles({ kind: 'project', projectId: 'app' });

        expect(whereOf(environments.work.now('app'))).toBe('mounted');
        await environments.readyFiles({ kind: 'project', projectId: 'app' });
        await environments.readyFiles({ kind: 'project', projectId: 'other' });
        await environments.readyFiles({ kind: 'unknown' });
        expect(guests).toHaveLength(2);
    });

    test('is refused for every project when nobody can tell which are bound', async () => {
        await writeFile(bindings, 'no json');
        const unreadable = makeEnvironments();

        expect(whereOf(unreadable.work.now('other'))).toContain('cannot be read');
        expect(unreadable.work.holds(projectKey('other'))).toBe(true);
        expect(whereOf(await unreadable.work.at(other))).toContain('cannot be read');
        await expect(unreadable.work.sharedAt(join(other, 'app.apk'))).rejects.toMatchObject({ code: 'not-ready' });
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

    test('has its servers asked for from where it runs, and by nobody while that is not ready', async () => {
        expect(environments.work.reachOf('app')).toBe(MACHINE_REACH);
        await environments.bind('app', ENVIRONMENT);
        await environments.work.of('app');
        guests[0]!.fs.listening.add(8000);

        expect(await environments.work.reachOf('app')?.connects('127.0.0.1', 8000, 1_000)).toBe(true);
        expect(await environments.work.reachOf('app')?.connects('127.0.0.1', 8001, 1_000)).toBe(false);

        guests[0]!.fs.endBy('the container stopped');
        await settle();
        expect(environments.work.reachOf('app')).toBeNull();

        await writeFile(bindings, 'no json');
        const unreadable = makeEnvironments();
        expect(unreadable.work.reachOf('other')).toBeNull();
        unreadable.dispose();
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
        environments.useAgents({
            clis: () => [],
            installLine: () => null,
            accountFolders: () => [{ kind: 'claude', folder: account }]
        } satisfies EnvironmentAgents);
        await environments.bind('app', ENVIRONMENT);
        await environments.work.of('app');
        expect(guests.at(-1)!.options.roots).toEqual(['/workspace', '/trees', '/workspace.worktrees']);
        expect(guests.at(-1)!.options.closed).toEqual([expect.stringMatching(/^\/ruimte\/accounts\/claude-/)]);
    });
});

describe('a folder that exists only inside', () => {
    const ONLY = '/workspace.worktrees/side';

    function onlyInside(projectId: string): string {
        return insideOnlyFrom(projectKey(projectId), ONLY.split('/').filter(Boolean));
    }

    test('goes to the project it names, also when another one has the same path inside', async () => {
        await Promise.all([environments.bind('app', ENVIRONMENT), environments.bind('other', ENVIRONMENT)]);
        await Promise.all(['app', 'other'].map((projectId) => environments.work.of(projectId)));
        const [first, second] = guests;

        first!.fs.seed({ [`${ONLY}/a.ts`]: 'first' });
        second!.fs.seed({ [`${ONLY}/a.ts`]: 'second' });
        const read = async (projectId: string): Promise<string> => {
            const lookup = await environments.work.at(onlyInside(projectId));

            return lookup.kind === 'ready' ? new TextDecoder().decode(await lookup.fs.read(join(onlyInside(projectId), 'a.ts'))) : lookup.reason;
        };
        const ofGuest = (guest: (typeof guests)[number]) => (guest.options.place.kind === 'machine' ? '' : guest.options.place.id);

        expect(
            new Map([
                [ofGuest(first!), 'first'],
                [ofGuest(second!), 'second']
            ])
        ).toEqual(
            new Map([
                [projectKey('app') as string, await read('app')],
                [projectKey('other') as string, await read('other')]
            ])
        );
        expect(environments.work.worktreeRootsOf(projectKey('app'))).toEqual([
            { repository: app, root: insideOnlyFrom(projectKey('app'), ['workspace.worktrees']) }
        ]);

        const lookup = await environments.work.at(onlyInside('app'));

        // The file system of one project never leads to the folder of another.
        expect(lookup.kind === 'ready' ? () => lookup.fs.toProgram(onlyInside('other')) : null).toThrow('is not shared with Docker');
    });

    test('is never looked for on the machine: not while its environment stands still, and not once no project runs in it', async () => {
        expect(whereOf(await environments.work.at(onlyInside('app')))).toBe(
            `${ONLY} exists only inside an environment that no project of this machine runs in now.`
        );
        expect(await startRefusal(onlyInside('app'))).toContain('exists only inside an environment');
        state.value = 'stopped';
        await environments.bind('app', ENVIRONMENT);
        expect(whereOf(await environments.work.at(onlyInside('app')))).toContain('not ready');
        expect(environments.placeNow({ owner: { kind: 'project', projectId: 'app' }, cwd: onlyInside('app') }).kind).toBe('blocked');
    });

    test('is where a process of its own project starts, and of no other', async () => {
        await environments.bind('app', ENVIRONMENT);
        const placeIn = (projectId: string, cwd: string) => environments.placeNow({ owner: { kind: 'project', projectId }, cwd });

        expect(placeIn('app', onlyInside('app'))).toMatchObject({ kind: 'inside', cwd: ONLY });
        expect(placeIn('app', onlyInside('other'))).toMatchObject({ kind: 'blocked', reason: `${ONLY} is inside the environment of another project.` });
        expect(placeIn('other', onlyInside('app')).kind).toBe('blocked');
        expect(environments.placeNow({ owner: { kind: 'none' }, cwd: onlyInside('app') }).kind).toBe('blocked');
    });

    test('is reached wherever a person made a worktree there, but not when that would open the sign-in or everything', async () => {
        const account = join(root, 'account');

        await mkdir(account);
        environments.useAgents({ clis: () => [], installLine: () => null, accountFolders: () => [{ kind: 'claude', folder: account }] });
        await environments.bind('app', ENVIRONMENT);
        await environments.work.of('app');

        const key = projectKey('app');
        const at = (...names: string[]): string => insideOnlyFrom(key, names);
        const elsewhere = at('trees-of-mine', 'a', 'fix');

        await environments.work.listedWorktrees(key, app, [elsewhere, at('workspace.worktrees', 'side'), at(), join(app, 'nested')]);
        await environments.work.listedWorktrees(key, app, [elsewhere]);

        expect(guests.at(-1)!.fs.allowed).toEqual([['/trees-of-mine/a/fix']]);
        expect(environments.work.worktreeFoldersOf('app')).toEqual([at('workspace.worktrees'), elsewhere]);
        expect(environments.work.worktreeFoldersOf('other')).toEqual([]);
    });

    test('lies in the root of the repository a project is a part of, too', async () => {
        await mkdir(join(app, '.git'));
        await mkdir(join(app, 'packages'));
        app = join(app, 'packages');
        environments.dispose();
        minding();
        environments = makeEnvironments((folder) => (folder === app ? join(folder, '..') : folder));
        minding = provideInsideFolders({ folders: () => environments.insideFolders(), worktreeFolders: () => [] });
        await environments.bind('app', ENVIRONMENT);
        await environments.work.of('app');

        expect(guests.at(-1)!.options.roots).toEqual(['/workspace', '/trees', '/workspace/packages.worktrees', '/workspace.worktrees']);
    });
});

describe('worktrees that exist only inside', () => {
    const at = (projectId: string, name: string): string => insideOnlyFrom(projectKey(projectId), ['workspace.worktrees', name]);
    const FIX = '/workspace.worktrees/fix';

    async function bound(...projectIds: string[]): Promise<void> {
        for (const projectId of projectIds) {
            await environments.bind(projectId, ENVIRONMENT);
            await environments.work.of(projectId);
        }
    }

    test('are found from anywhere but the environment they are in, also after the project left it and a restart', async () => {
        await bound('app');
        await environments.work.listedWorktrees(projectKey('app'), app, [at('app', 'fix')]);

        const found = { path: at('app', 'fix'), title: 'Docker', isRemembered: true };

        expect(await environments.work.worktreeElsewhere(app, FIX, projectKey('app'))).toBeNull();
        expect(await environments.work.worktreeElsewhere(app, FIX, null)).toEqual(found);
        expect(await environments.work.worktreeElsewhere(app, FIX, projectKey('other'))).toEqual(found);
        expect(await environments.work.worktreeElsewhere(app, '/workspace.worktrees/none', null)).toBeNull();
        expect(await environments.work.worktreeElsewhere(other, FIX, null)).toBeNull();

        await environments.bind('app', null);
        environments.dispose();
        environments = makeEnvironments();
        expect(await environments.work.worktreeElsewhere(app, FIX, projectKey('app'))).toEqual(found);
    });

    test('are found by the real path of the repository', async () => {
        const link = join(root, 'link');

        await symlink(app, link);
        await bound('app');
        await environments.work.listedWorktrees(projectKey('app'), link, [at('app', 'fix')]);
        expect(await environments.work.worktreeElsewhere(app, FIX, null)).toMatchObject({ path: at('app', 'fix') });
    });

    test('are kept and opened up to a limit, past which any path of the repository may be one', async () => {
        await bound('app');
        const many = Array.from({ length: MAX_WORKTREES_INSIDE + 5 }, (_, index) => insideOnlyFrom(projectKey('app'), ['made', `fix-${index}`]));

        await environments.work.listedWorktrees(projectKey('app'), app, many);
        expect(guests.at(-1)!.fs.allowed.flat()).toHaveLength(MAX_WORKTREES_INSIDE);
        expect((await environments.status('app')).worktreesInside).toHaveLength(MAX_WORKTREES_INSIDE);

        const past = (): Promise<unknown> => environments.work.worktreeElsewhere(app, `/made/fix-${MAX_WORKTREES_INSIDE + 1}`, null);

        expect(await past()).toEqual({ path: many[MAX_WORKTREES_INSIDE + 1], title: 'Docker', isRemembered: false });
        await environments.bind('app', null);
        environments.dispose();
        environments = makeEnvironments();
        expect(await past()).toEqual({ path: many[MAX_WORKTREES_INSIDE + 1], title: 'Docker', isRemembered: false });

        // One listing of all of them ends the doubt.
        await bound('app');
        inside.standing = 'gone';
        await environments.work.listedWorktrees(projectKey('app'), app, many.slice(0, 2));
        expect(await past()).toBeNull();
    });

    test('are told by the environment that remembers the path before one that only had too many', async () => {
        const many = Array.from({ length: MAX_WORKTREES_INSIDE + 1 }, (_, index) => insideOnlyFrom(projectKey('app'), ['made', `fix-${index}`]));

        await bound('app', 'other');
        await environments.work.listedWorktrees(projectKey('app'), app, many);
        await environments.work.listedWorktrees(projectKey('other'), app, [at('other', 'fix')]);
        expect(await environments.work.worktreeElsewhere(app, FIX, null)).toEqual({ path: at('other', 'fix'), title: 'Docker', isRemembered: true });
    });

    test('leave out a path longer than a status carries, and still say there are more', async () => {
        await bound('app');
        await environments.work.listedWorktrees(projectKey('app'), app, [at('app', 'x'.repeat(MAX_ENVIRONMENT_PATH)), at('app', 'fix')]);
        expect((await environments.status('app')).worktreesInside).toEqual([at('app', 'fix')]);
        expect(await environments.work.worktreeElsewhere(app, '/anything', null)).not.toBeNull();
    });

    test('are of one environment for two projects only when it shows both folders at the same place', async () => {
        const shares = (): boolean => environments.work.sharesEnvironment(at('app', 'fix'), at('other', 'fix'));

        // Each project has a container of its own here, with its folder at the same path.
        await bound('app', 'other');
        await environments.work.listedWorktrees(projectKey('app'), app, [at('app', 'fix')]);
        expect(environments.work.sharesEnvironment(at('app', 'fix'), at('app', 'fix'))).toBe(true);
        expect(shares()).toBe(false);
        expect(await environments.work.worktreeElsewhere(app, FIX, projectKey('other'))).not.toBeNull();

        // One container that shows the folder around both.
        environments.dispose();
        minding();
        environments = makeEnvironments(() => root);
        minding = provideInsideFolders({ folders: () => environments.insideFolders(), worktreeFolders: () => [] });
        await Promise.all(['app', 'other'].map((projectId) => environments.refresh(projectId)));
        await Promise.all(['app', 'other'].map((projectId) => environments.work.of(projectId)));
        expect(shares()).toBe(true);
        expect(await environments.work.worktreeElsewhere(app, FIX, projectKey('other'))).toBeNull();

        await environments.bind('other', null);
        expect(shares()).toBe(false);
    });

    test.each([undefined, 'copy', 'read-only'] as const)('go in the folder of the machine only when it is no copy and can be written (%p)', async (as) => {
        treesAs = as;
        await bound('app');
        expect(environments.work.writesTo(projectKey('app'), join(root, 'trees', 'one'))).toBe(as === undefined);
        expect(environments.work.writesTo(projectKey('app'), other)).toBe(false);
        expect(environments.work.writesTo(projectKey('other'), join(root, 'trees'))).toBe(false);
    });
});

describe('a folder a request names without its project', () => {
    async function repository(folder: string): Promise<void> {
        await mkdir(join(folder, '.git', 'worktrees', 'side'), { recursive: true });
        await writeFile(join(folder, '.git', 'worktrees', 'side', 'commondir'), '../..\n');
    }

    async function worktree(folder: string, gitDir: string): Promise<string> {
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, '.git'), `gitdir: ${gitDir}\n`);

        return folder;
    }

    test('runs inside when a process there can write it, and here when none can', async () => {
        await environments.bind('app', ENVIRONMENT);
        await mkdir(join(app, 'src'));

        expect(whereOf(await environments.work.at(join(app, 'src')))).toBe('mounted');
        expect(whereOf(await environments.work.at(join(app, 'gone', 'file.ts')))).toBe('mounted');
        expect(whereOf(await environments.work.at(join(root, 'trees', 'one')))).toBe('mounted');
        expect(whereOf(await environments.work.at(other))).toBe('machine');
        expect(whereOf(await environments.work.at(root))).toBe('machine');
    });

    test('runs in the environment of the project it is in when two show it', async () => {
        await environments.bind('other', ENVIRONMENT);
        await environments.bind('app', ENVIRONMENT);
        const placeOf = async (path: string) => {
            const lookup = await environments.work.at(path);

            return lookup.kind === 'ready' && lookup.fs.place.kind === 'mounted' ? lookup.fs.place.id : null;
        };

        expect(await placeOf(app)).toBe(projectKey('app'));
        expect(await placeOf(other)).toBe(projectKey('other'));
    });

    test('a worktree elsewhere goes by its repository', async () => {
        await Promise.all([repository(app), repository(other)]);
        await environments.bind('app', ENVIRONMENT);

        expect(whereOf(await environments.work.at(await worktree(join(root, 'side'), join(app, '.git/worktrees/side'))))).toBe('mounted');
        expect(whereOf(await environments.work.at(await worktree(join(root, 'others'), join(other, '.git/worktrees/side'))))).toBe('machine');
        // One git made inside names its repository by the path there, and lies in a folder the environment shows.
        expect(whereOf(await environments.work.at(await worktree(join(root, 'trees', 'side'), '/workspace/.git/worktrees/side')))).toBe('mounted');
    });

    test('is refused with the reason where nobody can tell, and where no environment of a project has it', async () => {
        await repository(app);
        const folder = await worktree(join(root, 'unknown'), '/workspace/.git/worktrees/side');

        await environments.bind('app', ENVIRONMENT);
        expect(whereOf(await environments.work.at(folder))).toContain('cannot tell');

        const minded = provideInsideFolders({ folders: () => [other], worktreeFolders: () => [] });

        try {
            expect(whereOf(await environments.work.at(other))).toContain(`can write ${other}`);
        } finally {
            minded();
        }
    });

    test('the repository a bound project is a part of goes inside with all that is in it', async () => {
        await mkdir(join(root, '.git'));
        await environments.bind('app', ENVIRONMENT);

        expect(whereOf(await environments.work.at(root))).toBe('mounted');
        expect(whereOf(await environments.work.at(other))).toBe('mounted');
    });
});

describe.skipIf(process.platform === 'win32')('a file a process inside can put a link in the place of', () => {
    test('is read through the project whose environment has it, however the path gets there', async () => {
        await environments.bind('app', ENVIRONMENT);
        await symlink(join(app, 'build'), join(root, 'builds'));
        await symlink(join(root, 'secret.png'), join(app, 'swapped.png'));

        // The link in the project is taken as it is written: where it leads by now is the environment's word.
        for (const [path, known] of [
            [join(app, 'build', 'app.apk'), join(app, 'build', 'app.apk')],
            [join(root, 'builds', 'app.apk'), join(app, 'build', 'app.apk')],
            [join(app, 'swapped.png'), join(app, 'swapped.png')],
            [join(root, 'trees', 'fix', 'a.png'), join(root, 'trees', 'fix', 'a.png')]
        ] as const) {
            const shared = await environments.work.sharedAt(path);

            expect(shared?.path).toBe(known);
            expect(shared?.fs.place).toMatchObject({ kind: 'mounted', id: projectKey('app') });
        }
        expect(await environments.work.sharedAt(join(other, 'app.apk'))).toBeNull();
    });

    test('is found by its real path when the environment was given its folder through a link', async () => {
        await symlink(app, join(root, 'alias'));
        const aliased = makeEnvironments(() => join(root, 'alias'));

        try {
            await aliased.bind('app', ENVIRONMENT);

            expect((await aliased.work.sharedAt(join(app, 'app.apk')))?.path).toBe(join(app, 'app.apk'));
            expect((await aliased.work.sharedAt(join(root, 'alias', 'app.apk')))?.fs.toProgram(join(app, 'app.apk'))).toBe('/workspace/app.apk');
        } finally {
            aliased.dispose();
        }
    });

    test('is not read from this machine while the environment is not ready', async () => {
        state.value = 'stopped';
        await environments.bind('app', ENVIRONMENT);

        await expect(environments.work.sharedAt(join(app, 'app.apk'))).rejects.toMatchObject({ code: 'not-ready' });
        expect(await environments.work.sharedAt(join(other, 'app.apk'))).toBeNull();
    });
});
