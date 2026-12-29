import { expect, test } from 'bun:test';
import { posix, win32 } from 'node:path';
import { cacheKey, samePlace, storedKey } from './fs-place.ts';
import { isBelow, isInside, isSegment, pathsOf } from './paths.ts';
import { projectKey } from './place-key.ts';

test('a path is inside a folder by its segments, not by how it starts', () => {
    expect(isInside(posix, '/work/app', '/work/app')).toBe(true);
    expect(isInside(posix, '/work/app', '/work/app/..config')).toBe(true);
    expect(isInside(posix, '/work/app', '/work/application')).toBe(false);
    expect(isInside(posix, '/work/app', '/work/app/../secret')).toBe(false);
    expect(isInside(posix, '/', '/etc')).toBe(true);
    expect(isInside(win32, 'C:\\work', 'D:\\work')).toBe(false);
    expect(isBelow(posix, '/work/app', '/work/app')).toBe(false);
    expect(isBelow(posix, '/work/app', '/work/app/a.ts')).toBe(true);
});

test('a name is one segment only when joining it stays in its folder', () => {
    for (const name of ['', '.', '..', 'a/b', '/etc', 'a\0b']) {
        expect(isSegment(posix, name)).toBe(false);
        expect(isSegment(win32, name)).toBe(false);
    }
    for (const name of ['a\\b', 'C:', 'a.txt:stream', 'a.', 'a ', 'NUL', 'com1.txt']) {
        expect(isSegment(posix, name)).toBe(true);
        expect(isSegment(win32, name)).toBe(false);
    }
    for (const name of ['..config', 'nullable', '.env']) {
        expect(isSegment(posix, name)).toBe(true);
        expect(isSegment(win32, name)).toBe(true);
    }
});

test('an absolute path tells the flavor it is written in', () => {
    expect(pathsOf('/work/app')).toBe(posix);
    expect(pathsOf('C:\\work')).toBe(win32);
    expect(pathsOf('\\\\server\\share')).toBe(win32);
});

test('memory tells the lives of an environment apart, while the disk does not', () => {
    const machine = { kind: 'machine' as const };
    const first = { kind: 'environment' as const, id: projectKey('box'), life: 1 };
    const second = { ...first, life: 2 };

    expect(new Set([machine, first, second].map((place) => cacheKey(place, '/work'))).size).toBe(3);
    expect(cacheKey(machine, '/work')).toBe('/work');
    expect(storedKey(first, '/work')).toBe(storedKey(second, '/work'));
    expect(storedKey(first, '/work')).not.toBe(storedKey(machine, '/work'));
    expect(samePlace(first, second)).toBe(true);
    expect(samePlace(first, machine)).toBe(false);
});
