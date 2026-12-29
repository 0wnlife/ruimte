import { expect, test } from 'bun:test';
import { insideRootsOf, isInsideRoots, projectPlatform } from './project-platform';

test('a project inside an environment joins its paths as POSIX on every machine', () => {
    expect(projectPlatform({ environment: 'ext/box', instance: 'one', title: 'One' }, 'win32')).toBe('linux');
    expect(projectPlatform(undefined, 'win32')).toBe('win32');
    expect(projectPlatform(null, 'darwin')).toBe('darwin');
});

test('a project inside an environment owns its folder and the worktree root beside it, and nothing else', () => {
    const roots = insideRootsOf('/workspaces/app/');
    expect(roots).toEqual(['/workspaces/app', '/workspaces/worktree/app']);
    expect(isInsideRoots(roots, '/workspaces/app')).toBe(true);
    expect(isInsideRoots(roots, '/workspaces/app/src/main.ts')).toBe(true);
    expect(isInsideRoots(roots, '/workspaces/worktree/app/feature/a.ts')).toBe(true);
    expect(isInsideRoots(roots, '/workspaces/application/a.ts')).toBe(false);
    expect(isInsideRoots(roots, '/Users/me/app')).toBe(false);
});

test('a project inside an environment owns the worktree root the machine names for it, such as the home fallback', () => {
    const roots = insideRootsOf('/workspaces/app', '/home/node/worktree/app/');
    expect(roots).toEqual(['/workspaces/app', '/home/node/worktree/app']);
    expect(isInsideRoots(roots, '/home/node/worktree/app/feature/a.ts')).toBe(true);
    expect(isInsideRoots(roots, '/workspaces/worktree/app/feature/a.ts')).toBe(false);
});
