import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import { Environments } from '../environments/environments.ts';
import type { EnvironmentProvider } from '../environments/provider.ts';
import { noWork } from '../environments/test-helpers.ts';
import { BunPtyAdapter } from '../pty/bun-pty.ts';
import { SessionManager } from './manager.ts';
import { OPEN_BOUNDS } from './open-bounds-test-helpers.ts';
import { prepareShellIntegration } from './shell-integration.ts';
import { waitFor } from './test-helpers.ts';

/*
 * A terminal of a folder bound to an environment, through the real boot script and a provider whose exec
 * prefix adds nothing (`env`, since an empty one is refused), so "inside" is this machine, and its home the folder
 * the integration goes to.
 */
const base = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-inside-shell-')));
const insideHome = join(base, 'inside-home');
const zsh = Bun.which('zsh');
const bash = Bun.which('bash');
const PATH = process.env.PATH ?? '/usr/bin:/bin';

// A folder of the machine bound to an environment that shows it at another path, as a container mounts `/workspaces/<name>`.
const hostFolder = join(base, 'machine', 'app');
const mountedFolder = join(base, 'mounted', 'app');
// Beside it, where the environment keeps a worktree the machine does not see.
const worktreeInside = join(base, 'mounted', 'app.worktrees', 'fix');

function provider(id: string, mounts: { host: string; inside: string }[]): EnvironmentProvider {
    return {
        id,
        instance: 1,
        title: 'Box',
        description: '',
        joinsArguments: false,
        actions: [],
        network: () => Promise.resolve('host'),
        detect: () => Promise.resolve(false),
        status: () => Promise.resolve({ state: 'running' }),
        control: () => Promise.resolve(),
        exec: () => Promise.resolve(['env']),
        mounts: () => Promise.resolve(mounts)
    };
}

const environments: Environments[] = [];

/*
 * The environments of a machine with this shell. The exec client gets the machine's own variables, and since `env` hands
 * them on, the boot script finds the login shell inside in the machine's `SHELL`.
 */
async function boundWith(shell: string): Promise<Environments> {
    const bound = new Environments({
        connect: () => new Socket(),
        folderOf: (projectId) => (projectId === 'b1' ? hostFolder : null),
        projectsHolding: () => [],
        insideWork: noWork(),
        machineEnv: { PATH, HOME: insideHome, SHELL: shell },
        log: () => undefined
    });

    environments.push(bound);
    bound.attach({
        environments: () => [provider('test/mounted', [{ host: hostFolder, inside: mountedFolder }])],
        onEnvironmentsChanged: () => () => undefined
    });
    expect(await bound.bind('b1', 'test/mounted')).toMatchObject({ ready: true });

    return bound;
}

const managers: SessionManager[] = [];

afterAll(async () => {
    for (const manager of managers) {
        manager.killAll();
    }
    environments.forEach((bound) => bound.dispose());
    await rm(base, { recursive: true, force: true });
});

async function managerWith(shell: string): Promise<{ manager: SessionManager; output: () => string }> {
    const manager = new SessionManager({
        ...OPEN_BOUNDS,
        adapter: new BunPtyAdapter(),
        shellEnvironment: await prepareShellIntegration(join(base, 'machine-ruimte')),
        environments: await boundWith(shell),
        env: { PATH, HOME: insideHome, SHELL: shell }
    });
    managers.push(manager);
    let output = '';
    manager.subscribe('person', (event) => {
        if (event.event === 'session.output') {
            output += event.payload.data;
        }
    });

    return { manager, output: () => output };
}

// A cwd mapped back to the machine, as the session writes it.
function hostMarker(path: string): string {
    return `\x1b]7;${pathToFileURL(path).href}\x07`;
}

describe.skipIf(process.platform === 'win32' || Bun.which('node') === null)('the shell integration of a terminal inside an environment', () => {
    beforeAll(async () => {
        await mkdir(join(hostFolder, 'sub'), { recursive: true });
        await mkdir(join(mountedFolder, 'sub'), { recursive: true });
        await mkdir(worktreeInside, { recursive: true });
        await mkdir(insideHome, { recursive: true });
        // A home without startup files would have zsh ask its first-run questions.
        await writeFile(join(insideHome, '.zshrc'), 'PS1="inside> "\n');
    });

    test.skipIf(zsh === null)('a zsh inside loads the integration from its home there and its cwd reaches the client as the folder here', async () => {
        const { manager, output } = await managerWith(zsh!);

        await manager.create({ sessionId: 'node-1', projectId: 'b1', cwd: hostFolder, cols: 100, rows: 24 });
        await manager.attach('node-1', 'person', 100, 24);
        await waitFor(() => output().includes(hostMarker(hostFolder)), 'the shell reporting its folder here').catch(() => {
            throw new Error(JSON.stringify(output()));
        });
        manager.write('node-1', 'cd sub\r', 'person');
        await waitFor(() => output().includes(hostMarker(join(hostFolder, 'sub'))), 'the shell reporting the folder it went to').catch(() => {
            throw new Error(JSON.stringify(output()));
        });
        // The integration restores the person's own ZDOTDIR before their files run.
        manager.write('node-1', 'printf "[%s]\\n" "${ZDOTDIR-unset}"\r', 'person');
        await waitFor(() => output().includes('[unset]'), 'the person keeping their own ZDOTDIR');

        // A second terminal finds the folder written once, and no half-written one stays beside it.
        const shells = join(insideHome, '.cache', 'ruimte', 'shell');
        const written = await readdir(shells);
        await manager.create({ sessionId: 'node-2', projectId: 'b1', cwd: join(hostFolder, 'sub'), cols: 100, rows: 24 });
        await manager.attach('node-2', 'person', 100, 24);
        await waitFor(() => output().split(hostMarker(join(hostFolder, 'sub'))).length > 2, 'the second terminal reporting its folder here');
        expect(written).toHaveLength(1);
        expect(await readdir(shells)).toEqual(written);
        expect(await readdir(join(shells, written[0]!, 'zsh'))).toEqual(['.zshenv']);
    });

    // Bash is the login shell of most images, so a container's terminal shows its cwd only through this.
    test.skipIf(bash === null)('a bash inside gets the cwd hook from its home there and its cwd reaches the client as the folder here', async () => {
        const { manager, output } = await managerWith(bash!);

        await manager.create({ sessionId: 'node-bash', projectId: 'b1', cwd: hostFolder, cols: 100, rows: 24 });
        await manager.attach('node-bash', 'person', 100, 24);
        await waitFor(() => output().includes(hostMarker(hostFolder)), 'the shell reporting its folder here').catch(() => {
            throw new Error(JSON.stringify(output()));
        });
        manager.write('node-bash', 'cd sub\r', 'person');
        await waitFor(() => output().includes(hostMarker(join(hostFolder, 'sub'))), 'the shell reporting the folder it went to').catch(() => {
            throw new Error(JSON.stringify(output()));
        });
        // The hook keeps the status of the person's last command.
        manager.write('node-bash', 'false\r', 'person');
        manager.write('node-bash', 'printf "[status %s]\\n" "$?"\r', 'person');
        await waitFor(() => output().includes('[status 1]'), 'the status of the last command surviving the hook').catch(() => {
            throw new Error(JSON.stringify(output()));
        });
        expect((await manager.attach('node-bash', 'other', 100, 24)).screen).toContain(`"cwd":"${join(hostFolder, 'sub')}"`);
    });

    test.skipIf(zsh === null)('a zsh of a bound folder loads the integration inside and its cwd there reaches the client as the folder here', async () => {
        const { manager, output } = await managerWith(zsh!);

        await manager.create({ sessionId: 'node-bound', projectId: 'b1', cwd: hostFolder, cols: 100, rows: 24 });
        await manager.attach('node-bound', 'person', 100, 24);
        await waitFor(() => output().includes(hostMarker(hostFolder)), 'the shell reporting its folder here').catch(() => {
            throw new Error(JSON.stringify(output()));
        });
        manager.write('node-bound', 'cd sub\r', 'person');
        await waitFor(() => output().includes(hostMarker(join(hostFolder, 'sub'))), 'the shell reporting the folder it went to').catch(() => {
            throw new Error(JSON.stringify(output()));
        });
        // The shell really is in the folder inside; only the cwd it reports is mapped.
        manager.write('node-bound', 'printf "[%s]\\n" "$PWD"\r', 'person');
        await waitFor(() => output().includes(`[${join(mountedFolder, 'sub')}]`), 'the shell working in the folder inside');
        // A folder no mount shows goes by the path that names it as one inside this project's environment.
        manager.write('node-bound', 'cd ../../app.worktrees/fix\r', 'person');
        const named = insideOnlyFrom(projectKey('b1'), worktreeInside.split('/').filter(Boolean));
        await waitFor(() => output().includes(hostMarker(named)), 'the shell reporting a folder that exists only inside');
        expect(output()).not.toContain('\x1b]7;file://localhost');
    });

    test('a shell the integration has no rules for starts without it inside, as on the machine', async () => {
        const { manager, output } = await managerWith('/bin/sh');

        await manager.create({ sessionId: 'node-3', projectId: 'b1', cwd: hostFolder, cols: 100, rows: 24 });
        await manager.attach('node-3', 'person', 100, 24);
        manager.write('node-3', 'printf "[%s|%s]\\n" "${ZDOTDIR-}" "$(pwd)"\r', 'person');
        await waitFor(() => output().includes(`[|${mountedFolder}]`), 'the shell starting in its folder inside').catch(() => {
            throw new Error(JSON.stringify(output()));
        });
        expect(output()).not.toContain('\x1b]7;');
    });
});
