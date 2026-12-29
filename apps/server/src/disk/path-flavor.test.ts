import { describe, expect, test } from 'bun:test';
import { posix, win32 } from 'node:path';
import { pathsOf } from './path-flavor.ts';

describe('pathsOf', () => {
    test('keeps a path inside an environment POSIX on a Windows machine, and a path of that machine its own', () => {
        expect(pathsOf('/workspaces/app', win32).join('/workspaces/app', '.ruimte')).toBe('/workspaces/app/.ruimte');
        expect(pathsOf('C:\\work\\app', win32)).toBe(win32);
        expect(pathsOf('\\\\server\\share', win32)).toBe(win32);
    });

    test('is POSIX for every path of a POSIX machine', () => {
        expect(pathsOf('/home/me/app', posix)).toBe(posix);
    });
});
