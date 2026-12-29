import { describe, expect, test } from 'bun:test';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { insideWorktreeRoot, insideWorktreeRootsOf, repositoryRootsOf, rootsOf } from './location.ts';

const beside = (_place: string, path: string) => insideWorktreeRoot(path);

function inRepository(top: string | null) {
    return new FakeProjectFs({
        place: placeInside({ environment: 'ext/containers', instance: 'box' }),
        spawn: () =>
            top === null
                ? { code: 128, stdout: new Uint8Array(), stderr: 'not a git repository' }
                : { code: 0, stdout: new TextEncoder().encode(`${top}\n`), stderr: '' }
    }).seed({ '/workspaces/repo/web/package.json': '{}' });
}

describe('the roots a file guest may touch for a project inside', () => {
    test('are its path and the worktree root beside it', () => {
        expect(rootsOf('/workspaces/repo/')).toEqual(['/workspaces/repo', '/workspaces/worktree/repo']);
    });

    test('add its repository and the worktree root of it for a project in a subfolder of one', async () => {
        expect(await repositoryRootsOf(inRepository('/workspaces/repo'), '/workspaces/repo/web', beside)).toEqual([
            '/workspaces/repo',
            '/workspaces/worktree/repo'
        ]);
    });

    test('add nothing for a project at the root of its repository or in none', async () => {
        expect(await repositoryRootsOf(inRepository('/workspaces/repo/web'), '/workspaces/repo/web', beside)).toEqual([]);
        expect(await repositoryRootsOf(inRepository(null), '/workspaces/repo/web', beside)).toEqual([]);
    });

    test('add nothing for a top git names that does not hold the project', async () => {
        expect(await repositoryRootsOf(inRepository('/elsewhere'), '/workspaces/repo/web', beside)).toEqual([]);
        expect(await repositoryRootsOf(inRepository('relative'), '/workspaces/repo/web', beside)).toEqual([]);
    });

    test('give an agent or a client the worktree root of the repository, never the repository, asking git once', async () => {
        const fs = inRepository('/workspaces/repo');

        expect(await insideWorktreeRootsOf(fs, '/workspaces/repo/web', beside)).toEqual(['/workspaces/repo/worktree/web', '/workspaces/worktree/repo']);
        expect(await insideWorktreeRootsOf(fs, '/workspaces/repo/web/', beside)).toEqual(['/workspaces/repo/worktree/web', '/workspaces/worktree/repo']);
        expect(fs.ran).toHaveLength(1);
        expect(await insideWorktreeRootsOf(inRepository(null), '/workspaces/repo/web', beside)).toEqual(['/workspaces/repo/worktree/web']);
    });

    test('ask git again when the guest could not answer', async () => {
        const fs = new FakeProjectFs({ place: placeInside({ environment: 'ext/containers', instance: 'box' }) }).seed({
            '/workspaces/repo/web/package.json': '{}'
        });

        expect(await insideWorktreeRootsOf(fs, '/workspaces/repo/web', beside)).toEqual(['/workspaces/repo/worktree/web']);
        expect(await insideWorktreeRootsOf(fs, '/workspaces/repo/web', beside)).toEqual(['/workspaces/repo/worktree/web']);
        expect(fs.ran).toHaveLength(2);
    });
});
