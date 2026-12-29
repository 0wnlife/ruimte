import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { projectKey } from '../disk/place-key.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import type { Surroundings } from '../environments/environments.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { detectLaunches, PlaceUnknown } from './detect.ts';
import { spellingAt } from './spelling.ts';

const INSIDE: Surroundings = { kind: 'inside', network: 'net', home: '/home/dev' };
const NOT_READY = { kind: 'not-ready', reason: 'Docker is not ready' } as const;
const makeFolder = tempHomes('ruimte-spelling-');

function work(...mounts: { host: string; inside: string }[]): FsLookup {
    return { kind: 'ready', fs: new MountedFs(new FakeProjectFs(), { life: 1, paths: new PathMap(projectKey('p1'), mounts), title: 'Docker' }) };
}

describe('a path in the files of a project, where its launches run', () => {
    test('is the one of this machine for a project that runs on it', () => {
        expect(spellingAt({ kind: 'machine', network: 'machine' }, NOT_READY)('/home/me/tool')).toBe('/home/me/tool');
    });

    test.skipIf(process.platform === 'win32')('is the one inside, where the home folder is another', () => {
        const spell = spellingAt(INSIDE, work({ host: '/home/me/app', inside: '/workspace' }), '/home/me');

        expect(spell('/home/me/app/public')).toBe('/workspace/public');
        expect(spell('/home/me/tool')).toBe('/home/dev/tool');
        expect(spell('/home/me')).toBe('/home/dev');
        expect(spell('/usr/bin/php')).toBe('/usr/bin/php');
    });

    test('is unknown while the environment, or the way to its files, is not ready', () => {
        expect(() => spellingAt(NOT_READY, work())('/home/me/tool')).toThrow(PlaceUnknown);
        expect(() => spellingAt(INSIDE, NOT_READY)('/home/me/tool')).toThrow(PlaceUnknown);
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

async function project(): Promise<string> {
    const folder = await makeFolder();

    await mkdir(join(folder, '.vscode'));
    await writeFile(join(folder, 'serve.run.xml'), RUN);
    await writeFile(join(folder, '.vscode', 'launch.json'), VSCODE);

    return folder;
}

describe.skipIf(process.platform === 'win32')('the launches a project describes', () => {
    test('name the folders inside, and stay in their own folder of this machine', async () => {
        const folder = await project();
        const spell = spellingAt(INSIDE, work({ host: folder, inside: '/workspace' }), homedir());
        const found = Object.fromEntries((await detectLaunches(folder, [], { sources: ['vscode-launch'], spell })).map((entry) => [entry.launch.name, entry]));

        expect(found.Serve?.launch).toMatchObject({ command: './serve.sh --cache=/home/dev/cache', env: { ROOT: '/workspace/public' } });
        expect(found.Serve?.launch.cwd).toBeUndefined();
        expect(found.Tool?.launch).toMatchObject({ command: 'node /home/dev/tool.js', env: { ROOT: '/workspace/public' } });
        expect(found.Own?.launch.command).toBe('node own.js');
    });

    test('are offered only where they need no path inside while that is not known', async () => {
        const found = await detectLaunches(await project(), [], { sources: ['vscode-launch'], spell: spellingAt(NOT_READY, NOT_READY) });

        expect(found.map(({ launch, unsupported }) => [launch.name, unsupported])).toEqual([
            ['Serve', 'a path inside an environment that is not ready'],
            ['Plain', undefined],
            ['Tool', 'a path inside an environment that is not ready'],
            ['Own', undefined]
        ]);
    });
});
