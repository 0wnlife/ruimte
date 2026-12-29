import { expect, test } from 'bun:test';
import { sep } from 'node:path';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { holdsWorktree } from './inside-checkouts.ts';

const ROOT = '/workspaces/app.worktrees';

test('a folder with a name this machine cannot spell is not one without a worktree', async () => {
    const guest = new FakeProjectFs().seed({ [`${ROOT}/feature/notes.md`]: 'a folder between', [`${ROOT}/plain/notes.md`]: 'no worktree' });
    const naming = guest.names.bind(guest);
    const fs = new MountedFs(guest, { life: 1, title: 'Box', paths: new PathMap(projectKey('app'), []) });
    const at = (path: string): string => insideOnlyFrom(projectKey('app'), path.split('/').filter(Boolean));

    // Two segments on this machine, whichever one the test runs on, as `aux` is no name on Windows.
    guest.names = async (dir) => [...(await naming(dir)), ...(dir.endsWith('/feature') ? [{ name: `a${sep}b`, kind: 'directory' as const }] : [])];

    expect(await holdsWorktree(fs, at(ROOT), at(`${ROOT}/plain`))).toBe(false);
    await expect(holdsWorktree(fs, at(ROOT), at(`${ROOT}/feature`))).rejects.toThrow(
        'a name this machine cannot spell, so nothing is done with the folder from here'
    );
});
