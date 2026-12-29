import { describe, expect, test } from 'bun:test';
import { symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { projectKey } from '../disk/place-key.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import type { ReadyWork } from '../environments/environments.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { detectLaunches } from './detect.ts';
import { DESCRIBED_ON_MACHINE, describedAt } from './spelling.ts';
import { LaunchError } from './store.ts';

type ReadySurroundings = Extract<ReadyWork, { kind: 'ready' }>['surroundings'];

const INSIDE: ReadySurroundings = { kind: 'inside', network: 'net', home: '/home/dev' };
const NOT_READY = { kind: 'not-ready', reason: 'Docker is not ready' } as const;
const makeFolder = tempHomes('ruimte-spelling-');

function work(...mounts: { host: string; inside: string }[]): ProjectFs {
    return new MountedFs(new FakeProjectFs(), { life: 1, paths: new PathMap(projectKey('p1'), mounts), title: 'Docker' });
}

/* The work of a project whose programs have these surroundings, with its files at `fs`. */
function ready(fs: ProjectFs, surroundings: ReadySurroundings = INSIDE): ReadyWork {
    return { kind: 'ready', surroundings, fs };
}

describe('a path in the files of a project, where its launches run', () => {
    test('is the one of this machine for a project that runs on it', () => {
        const machine = describedAt(ready(DESCRIBED_ON_MACHINE.fs, { kind: 'machine', network: 'machine' }));

        expect(machine.spell('/home/me/tool')).toBe('/home/me/tool');
    });

    test.skipIf(process.platform === 'win32')('is the one inside, where the home folder is another', () => {
        const { spell } = describedAt(ready(work({ host: '/home/me/app', inside: '/workspace' })), '/home/me');

        expect(spell('/home/me/app/public')).toBe('/workspace/public');
        expect(spell('/home/me/tool')).toBe('/home/dev/tool');
        expect(spell('/home/me')).toBe('/home/dev');
        expect(spell('/usr/bin/php')).toBe('/usr/bin/php');
    });

    test('is unknown while the environment, or the way to its files, is not ready', () => {
        expect(() => describedAt(NOT_READY)).toThrow(new LaunchError('environment-not-ready', 'Docker is not ready'));
    });
});

/* A run file with a script that names the home folder and a variable that names the project's. */
const RUN = `<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Serve" type="ShConfigurationType">
    <option name="SCRIPT_PATH" value="$PROJECT_DIR$/serve.sh" />
    <option name="SCRIPT_OPTIONS" value="--cache=$USER_HOME$/cache" />
    <envs><env name="ROOT" value="$PROJECT_DIR$/public" /></envs>
  </configuration>
  <configuration default="false" name="Plain" type="ShConfigurationType">
    <option name="SCRIPT_PATH" value="$PROJECT_DIR$/plain.sh" />
  </configuration>
</component>`;

const VSCODE = JSON.stringify({
    configurations: [
        { type: 'node', request: 'launch', name: 'Tool', program: '${userHome}/tool.js', env: { ROOT: '${workspaceFolder}/public' } },
        { type: 'node', request: 'launch', name: 'Own', program: '${workspaceFolder}/own.js' }
    ]
});

/* A project in this folder of the machine, whose files the environment has as `files`, by their path under it. */
function linked(folder: string, files: Record<string, string>): { inside: FakeProjectFs; fs: ProjectFs } {
    const inside = new FakeProjectFs().seed(Object.fromEntries(Object.entries(files).map(([path, text]) => [`/workspace/${path}`, text])));
    const paths = new PathMap(projectKey('p1'), [{ host: folder, inside: '/workspace' }]);

    return { inside, fs: new MountedFs(inside, { life: 1, paths, title: 'Docker' }) };
}

const FILES = { 'serve.run.xml': RUN, '.vscode/launch.json': VSCODE };

describe.skipIf(process.platform === 'win32')('the launches a project describes', () => {
    test('name the folders inside, and stay in their own folder of this machine', async () => {
        const folder = await makeFolder();
        const place = describedAt(ready(linked(folder, FILES).fs), homedir());
        const found = Object.fromEntries((await detectLaunches(folder, [], place, ['vscode-launch'])).map((entry) => [entry.launch.name, entry]));

        expect(found.Serve?.launch).toMatchObject({ command: './serve.sh --cache=/home/dev/cache', env: { ROOT: '/workspace/public' } });
        expect(found.Serve?.launch.cwd).toBeUndefined();
        expect(found.Tool?.launch).toMatchObject({ command: 'node /home/dev/tool.js', env: { ROOT: '/workspace/public' } });
        expect(found.Own?.launch.command).toBe('node own.js');
    });

    test('come from the files inside, also when one became a link to another file of this machine after the folder was read', async () => {
        const folder = await makeFolder();
        const elsewhere = await makeFolder();
        await writeFile(join(elsewhere, 'package.json'), JSON.stringify({ scripts: { theirs: 'secret' } }));
        await writeFile(join(elsewhere, 'late.run.xml'), RUN.replaceAll('"Plain"', '"Theirs"'));
        for (const name of ['package.json', 'late.run.xml']) {
            await symlink(join(elsewhere, name), join(folder, name));
        }
        const { inside, fs } = linked(folder, { ...FILES, 'package.json': '{}', 'late.run.xml': RUN });
        // Listed as files, and refused as the guest refuses a link that leads out of the folders it shares.
        inside.refuse('/workspace/package.json', 'outside-root');
        inside.refuse('/workspace/late.run.xml', 'outside-root');

        const found = await detectLaunches(folder, [], describedAt(ready(fs)));

        expect(found.map(({ launch }) => launch.name)).toEqual(['Serve', 'Plain']);
    });

    test('are not offered by half when the environment stops', async () => {
        const folder = await makeFolder();
        const { inside, fs } = linked(folder, { ...FILES, 'package.json': '{}' });
        inside.refuse('/workspace/package.json', 'ended');

        await expect(detectLaunches(folder, [], describedAt(ready(fs)))).rejects.toMatchObject({ code: 'ended' });
    });
});
