import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { ManualClock } from '@adecore/agents/testing';
import { emptyCanvasView } from '@ruimte/contracts';
import { resolveMachine } from '../agent-calls/remote-agent.ts';
import { MachineHome } from '../disk/machine-home.ts';
import { instanceKey } from '../disk/place-key.ts';
import { Checkpoints } from '../git/checkpoints.ts';
import { Worktrees } from '../git/worktrees.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { gitArgs, scriptedGit } from '../testing/scripted-git.ts';
import { bootTestDaemon, invokeTool, releasedProject, type TestDaemon } from '../testing/test-daemon.ts';

/*
 * What does not reach a project inside an environment yet, each refused with the reason: its path would otherwise be
 * read as the folder of the machine that happens to have the same one.
 */
let daemon: TestDaemon;
let root: string;
let projectId: string;
let folder: string;
/* What is inside: the project's folder, with a git that knows no repository there. */
let guest: FakeProjectFs;
let store: ProjectStore;

beforeAll(async () => {
    const canvas = emptyCanvasView('main', 'Main');
    canvas.nodes = [{ id: 'asker', kind: 'chat', x: 0, y: 0, w: 400, h: 300, title: 'Asker', provider: 'claude' }];
    const released = await releasedProject('ruimte-located-refusals-', { name: 'repo', color: '#123456', views: [canvas] });
    root = released.root;
    store = released.store;
    projectId = released.projectId;
    folder = released.folder;
    // As the registry says of a project inside; the folder of the same path stays on the machine.
    spyOn(released.store, 'locationOf').mockImplementation(() => ({ environment: 'dev/box', instance: 'one', title: 'Dev box' }));
    guest = new FakeProjectFs({ place: placeInside({ environment: 'dev/box', instance: 'one' }), spawn: scriptedGit({}) }).seed({
        [`${released.folder}/README.md`]: 'inside',
        [`${released.folder}/only-inside.txt`]: 'one\ntwo'
    });
    spyOn(released.store, 'fsOf').mockImplementation(() => guest);
    spyOn(released.store, 'workFsOf').mockImplementation(() => guest);
    daemon = await bootTestDaemon({
        home: released.home,
        store: released.store,
        clock: new ManualClock(),
        worktrees: new Worktrees(released.home, { in: () => [], stop: async () => undefined }),
        checkpoints: new Checkpoints(released.home, new MachineHome(released.home))
    });
});

afterAll(async () => {
    await daemon.stop();
    await rm(root, { recursive: true, force: true });
});

describe('a project inside an environment', () => {
    test('has no launches yet', async () => {
        expect(await daemon.request('launches.read', { projectId })).toMatchObject({
            ok: false,
            error: { code: 'project-not-found', message: 'This project lives in Dev box, where launches do not run yet' }
        });
    });

    test('has no routines yet', async () => {
        await expect(daemon.bundles.routines.routines.get(projectId, 'morning')).rejects.toMatchObject({
            code: 'project-not-found',
            message: 'This project lives in Dev box, where routines do not run yet'
        });
    });

    test('has no language servers yet', async () => {
        expect((await invokeTool(daemon, 'asker', 'language_file', { action: 'diagnostics', path: 'a.ts' }))[0]).toStartWith('refused\tno-language-servers\t');
    });

    test('has no database connections yet', async () => {
        expect(await daemon.request('database.connections', { projectId })).toMatchObject({
            ok: false,
            error: { code: 'project-not-found', message: 'This project lives in Dev box, where Ruimte keeps no database connections yet' }
        });
    });

    test('has no code hosts yet', async () => {
        expect((await invokeTool(daemon, 'asker', 'issue_list', {}))[0]).toBe(
            'refused\tno-host\tThis project lives inside an environment, where Ruimte reads no code hosts yet'
        );
    });

    test('has who wrote a file read off the file there', async () => {
        expect(await daemon.request('provenance.read', { projectId, path: `${folder}/only-inside.txt` })).toMatchObject({
            ok: true,
            result: { lines: 2, runs: [] }
        });
    });

    test('gives no task to another machine', () => {
        expect(() => resolveMachine(daemon.host, projectId, 'MacBook Pro')).toThrow('The work of this project runs inside an environment');
    });
});

describe('git of a project inside an environment', () => {
    /* The git verbs asked inside while `work` ran. */
    const ranInside = async (work: () => Promise<unknown>): Promise<string[]> => {
        const before = guest.ran.length;
        await work();

        return guest.ran.slice(before).flatMap(({ argv }) => gitArgs(argv)[0] ?? []);
    };

    test('runs there for the worktree tools', async () => {
        expect(await ranInside(() => invokeTool(daemon, 'asker', 'worktree_list', {}))).toContain('worktree');
        expect(await ranInside(() => invokeTool(daemon, 'asker', 'worktree_diff', { branch: 'lexer' }))).toContain('worktree');
    });

    test('runs there for the ignored files', async () => {
        expect(await ranInside(() => invokeTool(daemon, 'asker', 'project_ignored', {}))).toContain('rev-parse');
    });

    test('runs there for the worktree an inline edit is about', async () => {
        const ran = await ranInside(async () => {
            const answer = await daemon.request('project.newInlineChat', { projectId, path: '/elsewhere/lexer/a.ts', provider: 'claude' });

            expect(answer).toMatchObject({ ok: false, error: { code: 'inline-path-outside' } });
        });

        expect(ran).toContain('worktree');
    });
});

describe('an agent inside an environment', () => {
    test('opens no terminal agent in a folder another machine sent, nor through a link to it', async () => {
        guest.seed({ [`${folder}/sent/AGENTS.md`]: 'theirs', [`${folder}/shortcut/AGENTS.md`]: 'theirs' });
        const realpath = guest.realpath.bind(guest);
        spyOn(guest, 'realpath').mockImplementation((path) => realpath(path.replace(/\/shortcut$/, '/sent')));
        await store.peers.untrustFolder(`${folder}/sent`, 'task', instanceKey('dev/box', 'one'));

        for (const cwd of ['sent', 'shortcut']) {
            expect((await invokeTool(daemon, 'asker', 'agent_start', { cli: 'claude', terminal: true, cwd }))[0]).toStartWith('refused\tuntrusted-folder\t');
        }
    });
});
