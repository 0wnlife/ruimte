import { expect, test } from 'bun:test';
import { insideOnlyPath, shownPath } from './inside-path.ts';

test('a path only inside names its project and the path there', () => {
    expect(insideOnlyPath('/.ruimte-inside/0123456789ab/workspaces/app.worktrees/x')).toEqual({ owner: '0123456789ab', path: '/workspaces/app.worktrees/x' });
    expect(insideOnlyPath('C:\\.ruimte-inside\\0123456789ab\\workspaces\\app')).toEqual({ owner: '0123456789ab', path: '/workspaces/app' });
    expect(insideOnlyPath('/.ruimte-inside/0123456789ab')).toEqual({ owner: '0123456789ab', path: '/' });
    // On a machine that is not Windows a backslash is part of a name.
    expect(insideOnlyPath('/.ruimte-inside/0123456789ab/a\\b')?.path).toBe('/a\\b');
});

test('any other path is of the machine and is shown as it is', () => {
    for (const path of ['/workspaces/app', '/home/me/.ruimte-inside/0123456789ab/x', '/.ruimte-inside/other/x', 'src/a.ts', 'D:\\code\\app']) {
        expect(insideOnlyPath(path)).toBeNull();
        expect(shownPath(path)).toBe(path);
    }
    expect(shownPath('/.ruimte-inside/0123456789ab/workspaces/app')).toBe('/workspaces/app');
});
