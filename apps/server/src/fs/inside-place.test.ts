import { describe, expect, test } from 'bun:test';
import { instanceKey } from '../disk/place-key.ts';
import { insideWorktreeRoot } from '../environments/location.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { insidePlaces } from './inside-place.ts';

const LOCATION = { environment: 'ext/containers/box', instance: 'box' };

function placesIn(fs: FakeProjectFs, folder: string, worktreeRootOf = (_place: string, path: string) => insideWorktreeRoot(path)) {
    return insidePlaces({ locationOf: () => LOCATION, fsAt: () => fs, worktreeRootOf, folderOf: async () => folder, holdersOf: () => ['c1'] });
}

describe('the place of a project inside', () => {
    test('reaches its path and its worktree root', async () => {
        const fs = new FakeProjectFs({
            place: placeInside({ environment: 'ext/containers', instance: 'box' }),
            spawn: () => ({ code: 0, stdout: new TextEncoder().encode('/workspaces/app\n'), stderr: '' })
        }).seed({ '/workspaces/app/a.ts': '' });

        expect((await placesIn(fs, '/workspaces/app').placeOf('p1'))?.roots).toEqual(['/workspaces/app', '/workspaces/worktree/app']);
    });

    test('reaches the worktree root of its repository too for a project in a subfolder of one, never the repository', async () => {
        const fs = new FakeProjectFs({
            place: placeInside({ environment: 'ext/containers', instance: 'box' }),
            spawn: () => ({ code: 0, stdout: new TextEncoder().encode('/workspaces/repo\n'), stderr: '' })
        }).seed({ '/workspaces/repo/web/a.ts': '' });

        expect((await placesIn(fs, '/workspaces/repo/web').heldPlaceOf('c1', 'p1'))?.roots).toEqual([
            '/workspaces/repo/web',
            '/workspaces/repo/worktree/web',
            '/workspaces/worktree/repo'
        ]);
    });

    test('reaches the worktree root the instance decided, under the home inside, and not the one beside', async () => {
        const fs = new FakeProjectFs({ place: placeInside({ environment: 'ext/containers', instance: 'box' }) }).seed({ '/workspaces/app/a.ts': '' });
        const decided = (place: string, path: string) =>
            place === instanceKey('ext/containers', 'box') ? `/home/node/worktree/${path.split('/').pop()}` : insideWorktreeRoot(path);

        expect((await placesIn(fs, '/workspaces/app', decided).placeOf('p1'))?.roots).toEqual(['/workspaces/app', '/home/node/worktree/app']);
    });
});
