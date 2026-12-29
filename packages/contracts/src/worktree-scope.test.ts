import { describe, expect, test } from 'bun:test';
import type { GitRepo } from './git.ts';
import { makesSet } from './worktree-scope.ts';

const ROOT: GitRepo = { path: '/app', label: 'app', kind: 'root' };
const API: GitRepo = { path: '/app/api', label: 'api', kind: 'nested' };

describe('makesSet', () => {
    test('takes a folder with a repository beside its own, or with none of its own', () => {
        expect(makesSet([ROOT, API])).toBe(true);
        expect(makesSet([API])).toBe(true);
    });

    test('leaves out a folder of one repository, its submodules included', () => {
        expect(makesSet([])).toBe(false);
        expect(makesSet([ROOT, { path: '/app/vendor', label: 'vendor', kind: 'submodule' }])).toBe(false);
    });
});
