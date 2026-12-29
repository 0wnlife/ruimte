import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Environments } from '../environments/environments.ts';
import type { EnvironmentProvider } from '../environments/provider.ts';
import { BunPtyAdapter } from '../pty/bun-pty.ts';
import { SessionManager } from './manager.ts';
import { OPEN_BOUNDS } from './open-bounds-test-helpers.ts';
import { prepareShellIntegration } from './shell-integration.ts';
import { waitFor } from './test-helpers.ts';

/*
 * A terminal of a project that lives inside an environment, through the real boot script and a provider whose exec
 * prefix adds nothing (`env`, since an empty one is refused), so "inside" is this machine, and its home the folder
 * the integration goes to.
 */
const base = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-inside-shell-')));
const insideHome = join(base, 'inside-home');
const folder = join(base, 'box', 'app');
const zsh = Bun.which('zsh');
const bash = Bun.which('bash');
const PATH = process.env.PATH ?? '/usr/bin:/bin';

// A folder of the machine bound to an environment that shows it at another path, as a container mounts `/workspaces/<name>`.
const hostFolder = join(base, 'machine', 'app');
const mountedFolder = join(base, 'mounted', 'app');

function provider(id = 'test/box', mounts: { host: string; inside: string }[] = []): EnvironmentProvider {
    return {
        id,
        instance: 1,
        title: 'Box',
        description: '',
        joinsArguments: false,
        actions: [],
        instances: () => Promise.resolve([{ id: 'one', title: 'one' }]),
        network: () => Promise.resolve('host'),
        detect: () => Promise.resolve(false),
        status: () => Promise.resolve({ state: 'running' }),
        control: () => Promise.resolve(),
        exec: () => Promise.resolve(['env']),
        mounts: () => Promise.resolve(mounts)
    };
}

const running: Environments[] = [];

/*
 * The environments of a machine with this shell, holding a project that lives inside (`p1`) and a bound one (`b1`). The exec
 * client gets the machine's own variables, and since `env` hands them on, the boot script finds the login shell inside in
 * the machine's `SHELL`.
 */
async function environmentsWith(shell: string): Promise<Environments> {
    const environments = new Environments({
        connect: () => new Socket(),
        folderOf: (projectId) => (projectId === 'b1' ? hostFolder : folder),
        located: () => [{ projectId: 'p1', location: { environment: 'test/box', instance: 'one' }, folder }],
        projectsHolding: () => [],
        machineEnv: { PATH, HOME: insideHome, SHELL: shell },
        log: () => undefined
    });

    running.push(environments);
    environments.attach({
        environments: () => [provider(), provider('test/mounted', [{ host: hostFolder, inside: mountedFolder }])],
        onEnvironmentsChanged: () => () => undefined
    });
    expect(await environments.status('p1')).toMatchObject({ ready: true });
    expect(await environments.bind('b1', 'test/mounted')).toMatchObject({ ready: true });

    return environments;
}

const managers: SessionManager[] = [];

afterAll(async () => {
    for (const manager of managers) {
        manager.killAll();
    }
    running.forEach((environments) => environments.dispose());
    await rm(base, { recursive: true, force: true });
});

async function managerWith(shell: string): Promise<{ manager: SessionManager; output: () => string }> {
    const manager = new SessionManager({
        ...OPEN_BOUNDS,
        adapter: new BunPtyAdapter(),
        shellEnvironment: await prepareShellIntegration(join(base, 'machine-ruimte')),
        environments: await environmentsWith(shell),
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

function marker(path: string): string {
    return `\x1b]7;file://localhost${path}\x07`;
}

// A cwd mapped back to the machine, as the session writes it.
function hostMarker(path: string): string {
    return `\x1b]7;${pathToFileURL(path).href}\x07`;
}

describe.skipIf(process.platform === 'win32' || Bun.which('node') === null)('the shell integration of a terminal inside an environment', () => {
    beforeAll(async () => {
        await mkdir(join(folder, 'sub'), { recursive: true });
        await mkdir(join(hostFolder, 'sub'), { recursive: true });
        await mkdir(join(mountedFolder, 'sub'), { recursive: true });
        await mkdir(insideHome, { recursive: true });
        // A home without startup files would have zsh ask its first-run questions.
        await writeFile(join(insideHome, '.zshrc'), 'PS1="inside> "\n');
    });

    test.skipIf(zsh === null)('a zsh inside loads the integration from its home there and reports its cwd as a path inside', async () => {
        const { manager, output } = await managerWith(zsh!);

        await manager.create({ sessionId: 'node-1', projectId: 'p1', cwd: folder, cols: 100, rows: 24 });
        await manager.attach('node-1', 'person', 100, 24);
        await waitFor(() => output().includes(marker(folder)), 'the shell reporting its folder inside').catch(() => {
            throw new Error(JSON.stringify(output()));
        });
        manager.write('node-1', 'cd sub\r', 'person');
        await waitFor(() => output().includes(marker(join(folder, 'sub'))), 'the shell reporting the folder it went to').catch(() => {
            throw new Error(JSON.stringify(output()));
        });
        // The integration restores the person's own ZDOTDIR before their files run.
        manager.write('node-1', 'printf "[%s]\\n" "${ZDOTDIR-unset}"\r', 'person');
        await waitFor(() => output().includes('[unset]'), 'the person keeping their own ZDOTDIR');

        // A second terminal finds the folder written once, and no half-written one stays beside it.
        const shells = join(insideHome, '.cache', 'ruimte', 'shell');
        const written = await readdir(shells);
        await manager.create({ sessionId: 'node-2', projectId: 'p1', cwd: join(folder, 'sub'), cols: 100, rows: 24 });
        await manager.attach('node-2', 'person', 100, 24);
        await waitFor(() => output().split(marker(join(folder, 'sub'))).length > 2, 'the second terminal reporting its folder inside');
        expect(written).toHaveLength(1);
        expect(await readdir(shells)).toEqual(written);
        expect(await readdir(join(shells, written[0]!, 'zsh'))).toEqual(['.zshenv']);
    });

    // Bash is the login shell of most images, so a container's terminal shows its cwd only through this.
    test.skipIf(bash === null)('a bash inside gets the cwd hook from its home there and reports its cwd as a path inside', async () => {
        const { manager, output } = await managerWith(bash!);

        await manager.create({ sessionId: 'node-bash', projectId: 'p1', cwd: folder, cols: 100, rows: 24 });
        await manager.attach('node-bash', 'person', 100, 24);
        await waitFor(() => output().includes(marker(folder)), 'the shell reporting its folder inside').catch(() => {
            throw new Error(JSON.stringify(output()));
        });
        manager.write('node-bash', 'cd sub\r', 'person');
        await waitFor(() => output().includes(marker(join(folder, 'sub'))), 'the shell reporting the folder it went to').catch(() => {
            throw new Error(JSON.stringify(output()));
        });
        // The hook keeps the status of the person's last command.
        manager.write('node-bash', 'false\r', 'person');
        manager.write('node-bash', 'printf "[status %s]\\n" "$?"\r', 'person');
        await waitFor(() => output().includes('[status 1]'), 'the status of the last command surviving the hook').catch(() => {
            throw new Error(JSON.stringify(output()));
        });
        expect((await manager.attach('node-bash', 'other', 100, 24)).screen).toContain(`"cwd":"${join(folder, 'sub')}"`);
    });

    test.skipIf(zsh === null)('a zsh of a bound folder loads the integration inside and its cwd there reaches the client as the folder here', async () => {
        await mkdir(join(hostFolder, 'sub'), { recursive: true });
        await mkdir(join(mountedFolder, 'sub'), { recursive: true });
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
        // A folder no mount shows leaves the cwd unknown.
        manager.write('node-bound', 'cd /\r', 'person');
        await waitFor(() => output().includes('\x1b]7;unknown\x07'), 'the shell reporting a folder no mount shows as unknown');
        expect(output()).not.toContain(`\x1b]7;file://localhost${mountedFolder}`);
    });

    test('a shell the integration has no rules for starts without it inside, as on the machine', async () => {
        const { manager, output } = await managerWith('/bin/sh');

        await manager.create({ sessionId: 'node-3', projectId: 'p1', cwd: folder, cols: 100, rows: 24 });
        await manager.attach('node-3', 'person', 100, 24);
        manager.write('node-3', 'printf "[%s|%s]\\n" "${ZDOTDIR-}" "$(pwd)"\r', 'person');
        await waitFor(() => output().includes(`[|${folder}]`), 'the shell starting in its folder inside').catch(() => {
            throw new Error(JSON.stringify(output()));
        });
        expect(output()).not.toContain('\x1b]7;');
    });
});
