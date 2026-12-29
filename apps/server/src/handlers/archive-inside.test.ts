import { beforeEach, describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { ServerFrame } from '@ruimte/contracts';
import { readArchiveEntry } from '../archive/archive.ts';
import { MachineHome } from '../disk/machine-home.ts';
import { buildTar, buildZip } from '../disk/test-archives.ts';
import { Dispatcher } from '../dispatcher.ts';
import { insideWorktreeRoot } from '../environments/location.ts';
import { insidePlaces } from '../fs/inside-place.ts';
import { readServedFile } from '../fs/read.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { archiveArea } from './archive.ts';
import { bytesArea } from './bytes.ts';
import { askOnce, byteSourcesWith } from './test-helpers.ts';

const FOLDER = '/workspaces/app';
const LOCATION = { environment: 'ext/box', instance: 'one' };

let guest: FakeProjectFs;
let dispatcher: Dispatcher;
let holders: string[];
let created: string[];

beforeEach(() => {
    guest = new FakeProjectFs({ place: placeInside({ environment: 'ext/box', instance: 'one' }) }).seed({
        [`${FOLDER}/site.zip`]: buildZip([
            { name: 'docs/readme.md', data: '# Read me' },
            { name: 'bin/run', data: '#!/bin/sh\n', mode: 0o100755 },
            { name: 'link', data: 'docs/readme.md', mode: 0o120777 },
            { name: '.git/config', data: '[core]' }
        ]),
        [`${FOLDER}/logs.tar.gz`]: gzipSync(buildTar([{ name: 'a.log', data: 'first' }])),
        [`${FOLDER}/taken/docs/readme.md`]: 'mine',
        '/etc/elsewhere.zip': buildZip([{ name: 'x', data: 'y' }])
    });
    holders = ['client'];
    created = [];
    const inside = insidePlaces({
        locationOf: (projectId) => (projectId === 'inside' ? LOCATION : null),
        fsAt: () => guest,
        worktreeRootOf: (_place, path) => insideWorktreeRoot(path),
        folderOf: async () => FOLDER,
        holdersOf: () => holders
    });
    // A machine home that holds none of these paths: nothing here may be judged or read on the machine.
    const machineHome = new MachineHome(join(tmpdir(), 'ruimte-archive-inside-unused'));
    dispatcher = new Dispatcher();
    archiveArea({
        boundaryOf: async () => ({ folders: [], worktreesOf: async () => [], worktreesRoot: '/nowhere' }),
        machineHome,
        language: {
            createFiles: async (_client, projectId, path, _directory, _edits, file) => {
                created.push(`${projectId}:${path}`);
                await file.move();
                return [];
            }
        },
        inside
    }).handlers?.(dispatcher);
    bytesArea({ sources: byteSourcesWith({ file: readServedFile, archiveEntry: readArchiveEntry }), machineHome, inside }).handlers?.(dispatcher);
});

function ask(type: string, payload: Record<string, unknown>): Promise<ServerFrame> {
    return askOnce(dispatcher, { id: 'client' }, type, payload);
}

describe('an archive of a project inside an environment', () => {
    test('lists through the guest', async () => {
        expect(await ask('archive.list', { path: `${FOLDER}/site.zip`, projectId: 'inside' })).toMatchObject({
            ok: true,
            result: { format: 'zip', entries: expect.arrayContaining([expect.objectContaining({ path: 'docs/readme.md', size: 9 })]) }
        });
        expect(await ask('archive.list', { path: `${FOLDER}/logs.tar.gz`, projectId: 'inside' })).toMatchObject({
            ok: true,
            result: { format: 'tar-gzip', entries: [{ path: 'a.log', kind: 'file' }] }
        });
    });

    test('refuses an archive outside the project and a client that does not hold it', async () => {
        expect(await ask('archive.list', { path: '/etc/elsewhere.zip', projectId: 'inside' })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        holders = [];
        expect(await ask('archive.list', { path: `${FOLDER}/site.zip`, projectId: 'inside' })).toMatchObject({ ok: false, error: { code: 'not-held' } });
    });

    test('hands an entry over bytes.read, read inside', async () => {
        const reply = await ask('bytes.read', {
            resource: { kind: 'file', path: `${FOLDER}/site.zip`, entry: 'docs/readme.md', projectId: 'inside' },
            offset: 0,
            length: 100
        });

        expect(reply).toMatchObject({ ok: true, result: { mime: 'text/plain; charset=utf-8', language: 'markdown', size: 9 } });
        expect(Buffer.from((reply as { result: { data: string } }).result.data, 'base64').toString()).toBe('# Read me');
    });

    test('extracts inside, skipping the link and the repository state, and keeps the executable bit', async () => {
        const reply = await ask('archive.extract', { path: `${FOLDER}/site.zip`, to: `${FOLDER}/out`, projectId: 'inside' });

        expect(reply).toMatchObject({ ok: true, result: { to: `${FOLDER}/out`, files: 2, skippedTotal: 2 } });
        const skipped = (reply as { result: { skipped: { path: string; reason: string }[] } }).result.skipped;
        expect(skipped).toEqual(
            expect.arrayContaining([
                { path: 'link', reason: 'link' },
                { path: '.git/config', reason: 'closed' }
            ])
        );
        expect(guest.text(`${FOLDER}/out/docs/readme.md`)).toBe('# Read me');
        expect((await guest.stat(`${FOLDER}/out/bin/run`)).mode & 0o111).not.toBe(0);
        expect(await guest.lstat(`${FOLDER}/out/link`).catch(() => null)).toBeNull();
        expect(created).toEqual([`inside:${FOLDER}/out`]);
        // No temporary file is left beside what was written.
        expect((await guest.names(`${FOLDER}/out/docs`)).map((entry) => entry.name)).toEqual(['readme.md']);
    });

    test('refuses a file already there before writing anything, and a folder outside the project', async () => {
        expect(await ask('archive.extract', { path: `${FOLDER}/site.zip`, to: `${FOLDER}/taken`, projectId: 'inside' })).toMatchObject({
            ok: false,
            error: { code: 'exists' }
        });
        expect(guest.text(`${FOLDER}/taken/docs/readme.md`)).toBe('mine');
        expect(await guest.lstat(`${FOLDER}/taken/bin`).catch(() => null)).toBeNull();
        expect(await ask('archive.extract', { path: `${FOLDER}/site.zip`, to: '/etc/out', projectId: 'inside' })).toMatchObject({
            ok: false,
            error: { code: 'outside-project' }
        });
        expect(await ask('archive.extract', { path: `${FOLDER}/site.zip`, to: `${FOLDER}/.git/hooks`, projectId: 'inside' })).toMatchObject({
            ok: false,
            error: { code: 'git-state' }
        });
    });
});
