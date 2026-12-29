import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostFs } from '../disk/host-fs.ts';
import { projectKey } from '../disk/place-key.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { listDirectory } from '../fs/list.ts';
import { forgetSearchCache, listSearchableFiles } from '../fs/search.ts';
import { provideFolderPlaces } from '../git/folder-place.ts';
import { FIELD } from '../git/run.ts';
import { CommitSource } from '../search/commit-source.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { answer, scriptedGit } from '../testing/scripted-git.ts';

/* What reads a project's folder by its path alone, for a project whose folder an environment shows at `/workspace`. */
let folder: string;
let inside: FakeProjectFs;
let forget: () => void;

beforeEach(async () => {
    folder = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-bound-lookups-')));
    await mkdir(join(folder, '.git'));
    await mkdir(join(folder, 'src'));
    await writeFile(join(folder, 'src', 'kept.ts'), '');
    await writeFile(join(folder, 'local.env'), '');
    inside = new FakeProjectFs({
        place: { kind: 'environment', id: projectKey('app'), life: 1 },
        spawn: scriptedGit({
            'check-ignore': answer('/workspace/local.env\0'),
            'for-each-ref': answer('abc123\n'),
            log: answer(['abc123', 'abc', '1800000000', 'Add the score'].join(FIELD)),
            'ls-files': answer('src/kept.ts\0'),
            'rev-parse --verify': answer('abc123\n')
        })
    }).seed({ '/workspace/local.env': '' });
    const mounted = new MountedFs(inside, { life: 1, paths: new PathMap(projectKey('app'), [{ host: folder, inside: '/workspace' }]), title: 'Box' });
    forget = provideFolderPlaces(async (path) => ({ kind: 'ready', fs: path.startsWith(folder) ? mounted : hostFs }));
});

afterEach(async () => {
    forget();
    forgetSearchCache();
    await rm(folder, { recursive: true, force: true });
});

test('a search by name lists the files with git inside', async () => {
    expect(await listSearchableFiles(folder)).toEqual({ files: ['src/kept.ts'], truncated: false });
    expect(inside.ran[0]?.options.cwd).toBe('/workspace');
});

test('the files panel marks what git inside ignores', async () => {
    const { entries } = await listDirectory(folder, { hidden: true });

    expect(entries.filter(({ ignored }) => ignored).map(({ name }) => name)).toEqual(['local.env']);
});

test('a search over the commits reads them inside', async () => {
    const commits = new CommitSource({ reposOf: async () => [{ path: folder, label: 'app' }], chatsOf: async () => new Map() });
    const { hits, failed } = await commits.find({ projectId: 'app', query: 'score', limit: 5, stopped: () => false });

    expect(failed).toEqual([]);
    expect(hits).toEqual([expect.objectContaining({ type: 'commit', cwd: folder, hash: 'abc123' })]);
});
