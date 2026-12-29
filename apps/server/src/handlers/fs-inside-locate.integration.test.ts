import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import { MachineHome } from '../disk/machine-home.ts';
import { Dispatcher } from '../dispatcher.ts';
import { fakeInsideProject, type FakeInsideProject } from '../fs/inside-lookup-test-helpers.ts';
import { FolderWatcher } from '../fs/watch.ts';
import { realTimers } from '../timers.ts';
import { fsArea } from './fs.ts';
import { askOnce, NO_LANGUAGE_SERVERS, noInsideFiles } from './test-helpers.ts';

let root: string;
let project: string;
let app: FakeInsideProject;

// Real, since the other folders a relative path is tried from are the repositories git finds.
beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-locate-inside-')));
    project = join(root, 'app');
    await mkdir(join(project, 'sub'), { recursive: true });
    await writeFile(join(root, 'notes.md'), 'beside the project on the machine');
    await writeFile(join(project, 'own.md'), 'of the project');
    app = fakeInsideProject('app', project, {});
});

afterEach(async () => {
    app.stop();
    await rm(root, { recursive: true, force: true });
});

test('a relative path of an agent inside never climbs out of the project to a file of this machine', async () => {
    const located = async (inside: boolean, path: string) => {
        const dispatcher = new Dispatcher();
        const files = noInsideFiles();

        fsArea({
            watcher: new FolderWatcher('linux', new FakeWatch(), 0),
            inside: inside ? { ...files, places: app.places } : files,
            boundaryOf: async () => ({ folders: [project], worktreesOf: async () => [], worktreesRoot: join(root, 'worktrees') }),
            machineHome: new MachineHome(join(root, 'home')),
            language: NO_LANGUAGE_SERVERS,
            timers: realTimers
        }).handlers?.(dispatcher);

        return await askOnce(dispatcher, { id: 'client' }, 'fs.locate', { cwd: join(project, 'sub'), folder: project, path });
    };

    // From the folder it is written in the path stays in the project, from the project's own folder it does not.
    expect(await located(false, '../notes.md')).toMatchObject({ ok: true, result: { matches: [join(root, 'notes.md')] } });
    expect(await located(true, '../notes.md')).toMatchObject({ ok: true, result: { matches: [] } });
    expect(await located(true, '../own.md')).toMatchObject({ ok: true, result: { matches: [join(project, 'own.md')] } });
});
