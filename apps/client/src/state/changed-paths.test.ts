import { expect, test } from 'bun:test';
import { unnamedChange } from './changed-paths';

test('a watch that names only its root stands for everything below it', () => {
    const root = '/work/atlas';

    expect(unnamedChange({ root, paths: [root] }, `${root}/src/deep`)).toBe(true);
    expect(unnamedChange({ root, paths: [root] }, root)).toBe(true);
    expect(unnamedChange({ root, paths: [root] }, '/work/other')).toBe(false);
    expect(unnamedChange({ root, paths: [root], changedPaths: [`${root}/a.ts`] }, `${root}/src`)).toBe(false);
    expect(unnamedChange({ root, paths: [`${root}/src`] }, `${root}/docs`)).toBe(false);
});
