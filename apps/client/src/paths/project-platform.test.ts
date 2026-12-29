import { expect, test } from 'bun:test';
import { insideRootsOf, isInsideRoots, projectPlatform } from './project-platform';

test('a project inside an environment joins its paths as POSIX on every machine', () => {
    expect(projectPlatform({ environment: 'ext/box', instance: 'one', title: 'One' }, 'win32')).toBe('linux');
    expect(projectPlatform(undefined, 'win32')).toBe('win32');
    expect(projectPlatform(null, 'darwin')).toBe('darwin');
});

test('a project inside an environment owns its folder and every worktree root the machine names, and nothing else', () => {
    const roots = insideRootsOf('/workspaces/app/', ['/workspaces/worktree/app', '/home/node/worktree/repo/']);
    expect(roots).toEqual(['/workspaces/app', '/workspaces/worktree/app', '/home/node/worktree/repo']);
    expect(isInsideRoots(roots, '/workspaces/app')).toBe(true);
    expect(isInsideRoots(roots, '/workspaces/app/src/main.ts')).toBe(true);
    expect(isInsideRoots(roots, '/workspaces/worktree/app/feature/a.ts')).toBe(true);
    expect(isInsideRoots(roots, '/home/node/worktree/repo/feature/a.ts')).toBe(true);
    expect(isInsideRoots(roots, '/workspaces/application/a.ts')).toBe(false);
    expect(isInsideRoots(roots, '/Users/me/app')).toBe(false);
});
