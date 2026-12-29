import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnChatProcess, type SpawnChatProcess } from '@adecore/agents/chat';
import { ManualClock } from '@adecore/agents/testing';
import type { Worktree } from '@ruimte/contracts';
import { turnsOf } from '../chat/chat-test-helpers.ts';
import { leadProject } from '../chat/lead-chat-test-helpers.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import { MachineHome } from '../disk/machine-home.ts';
import { BOOT_SCRIPT } from '../environments/boot.ts';
import type { EnvironmentProvider } from '../environments/provider.ts';
import { Checkpoints } from '../git/checkpoints.ts';
import { initRepo, NO_WORKTREE_AGENTS } from '../git/test-repo.ts';
import { Worktrees } from '../git/worktrees.ts';
import { projectOverlays } from '../projects/overlays.ts';
import { projectLinks } from '../projects/project-file-test-helpers.ts';
import { ProjectStore } from '../projects/project-store.ts';
import { BunPtyAdapter } from '../pty/bun-pty.ts';
import { bootTestDaemon, type TestDaemon } from '../testing/test-daemon.ts';

/*
 * The tasks around a chat in a worktree of a project linked to an environment, end to end: a provider whose exec prefix
 * only sets a variable (`env RUIMTE_TEST_INSIDE=box`), so "inside" is this machine too, with the real boot script, file
 * guest, git and terminals. It shows the project's folder alone, so git makes the worktree where this machine has no path.
 */
const CHAT = 'chat-lead';

let base: string;
let folder: string;
let projectId: string;
let store: ProjectStore;
let daemon: TestDaemon;
let boxState: 'running' | 'stopped';

function provider(): EnvironmentProvider {
    return {
        id: 'test/box',
        instance: 1,
        title: 'Box',
        description: '',
        joinsArguments: false,
        actions: [],
        network: () => Promise.resolve('host'),
        detect: () => Promise.resolve(false),
        status: () => Promise.resolve({ state: boxState }),
        control: () => Promise.resolve(),
        exec: () => Promise.resolve(['env', 'RUIMTE_TEST_INSIDE=box']),
        mounts: (target) => Promise.resolve([{ host: target.folder, inside: target.folder }])
    };
}

/* Everything the environment runs is real, except the CLI of a chat: that one is taken out of its boot line and runs in this process. */
function realBesidesClaude(clis: SpawnChatProcess): SpawnChatProcess {
    return (options) => {
        // What the boot script starts comes after its name, the way it gets its variables, its pid file and its folder.
        const at = options.command.indexOf(BOOT_SCRIPT) + 5;

        if (options.command[at] !== 'claude') {
            return spawnChatProcess(options);
        }

        const child = clis({ ...options, command: options.command.slice(at) });
        let booted = false;

        return {
            ...child,
            stdin: {
                ...child.stdin,
                write: (text: string) => {
                    // The first line holds the variables, which the boot script reads and the CLI never sees.
                    if (booted) {
                        child.stdin.write(text);
                    }

                    booted = true;
                }
            }
        } as ReturnType<SpawnChatProcess>;
    };
}

beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-linked-worktree-')));
    boxState = 'running';
    folder = join(base, 'app');
    await initRepo(folder, { 'base.txt': 'base\n' });

    const bin = join(base, 'inside-home', '.local', 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'claude'), '#!/bin/sh\n');
    await chmod(join(bin, 'claude'), 0o755);

    const home = join(base, 'home');
    store = new ProjectStore(home, projectLinks(), projectOverlays(home));
    const opened = await store.openProject({ folder });
    projectId = opened.summary.projectId;
    await store.save(projectId, opened.document.rev, leadProject());
    daemon = await bootTestDaemon({
        home,
        store,
        clock: new ManualClock(),
        env: { PATH: process.env.PATH, HOME: join(base, 'inside-home'), SHELL: '/bin/sh' },
        ptyAdapter: new BunPtyAdapter(),
        chatSpawn: realBesidesClaude,
        worktrees: new Worktrees(home, NO_WORKTREE_AGENTS),
        checkpoints: new Checkpoints(home, new MachineHome(home))
    });

    const { environments } = daemon.bundles.environments;
    environments.attach({ environments: () => [provider()], onEnvironmentsChanged: () => () => undefined });
    expect(await environments.bind(projectId, 'test/box')).toMatchObject({ ready: true });
});

afterEach(async () => {
    await daemon.stop();
    store.closeAll();
    await rm(base, { recursive: true, force: true, maxRetries: 5 });
});

/* Tasks that write down where they ran, as the shell that ran them sees it. */
async function chooseTasks(): Promise<void> {
    const launches = ['before', 'after'].map((id) => ({
        id,
        name: id === 'before' ? 'Install' : 'Test',
        kind: 'task',
        command: `echo "${id} $RUIMTE_TEST_INSIDE $(pwd)" >> '${join(base, 'ran.txt')}'`,
        shared: false
    }));

    expect(await daemon.request('launches.save', { projectId, baseRev: 0, launches })).toMatchObject({ ok: true });
    expect(await daemon.request('launch.beforeStart', { projectId, launchId: 'before' })).toMatchObject({ ok: true });
    expect(await daemon.request('launches.afterSettle', { projectId, launchId: 'after' })).toMatchObject({ ok: true });
}

function notes(): string[] {
    return (daemon.chats.get(CHAT)?.thread.list() ?? []).flatMap((item) => (item.kind === 'note' ? [item.text] : []));
}

function noted(text: string): Promise<void> {
    return daemon.until(() => notes().some((note) => note.includes(text)));
}

async function addWorktree(): Promise<Worktree> {
    const { worktree } = await daemon.bundles.git.worktrees.add(folder, 'lexer', { madeBy: 'client', projectId });

    return worktree;
}

describe.skipIf(process.platform === 'win32')('the tasks around a chat in a worktree that exists only inside an environment', () => {
    test('run in that worktree, before its first turn and after it settled', async () => {
        await chooseTasks();
        const worktree = await addWorktree();
        const inside = readInsideOnly(worktree.path)!.path;
        await daemon.chats.create({ chatId: CHAT, provider: 'claude', cwd: worktree.path });
        await daemon.chats.send(CHAT, 'Run the tests');
        await noted('Test ended with exit code 0.');

        expect(turnsOf(daemon.chats.get(CHAT)!.thread.list()).map((turn) => turn.state)).toEqual(['done']);
        expect(notes()).toContainEqual(expect.stringContaining('Install ended with exit code 0.'));
        expect(await readFile(join(base, 'ran.txt'), 'utf8')).toBe(`before box ${inside}\nafter box ${inside}\n`);

        // What a person who decides about a merge reads of it.
        const [listed] = await daemon.bundles.git.worktrees.list(folder);
        expect(listed?.path).toBe(worktree.path);
        expect(await daemon.bundles.git.tests.describe(listed!)).toMatchObject({
            tests: { result: { launchId: 'after', exitCode: 0, changed: false } },
            size: { files: 0 }
        });

        // A worktree made later may take its path, and nothing ran in that one.
        await daemon.bundles.git.worktrees.remove(folder, worktree.path);
        expect(await daemon.bundles.git.tests.describe({ path: worktree.path })).toEqual({ tests: {} });
    });
});
