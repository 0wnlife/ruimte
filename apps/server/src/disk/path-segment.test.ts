import { describe, expect, test } from 'bun:test';
import { isFileName, isPathSegment } from './path-segment.ts';

describe('isPathSegment', () => {
    test('accepts the ids and names this machine makes', () => {
        for (const value of ['chat-1a2b3c', '.env']) {
            expect(isPathSegment(value)).toBe(true);
        }
    });

    test('refuses anything that leaves the folder or names none', () => {
        for (const value of ['', '.', '..', 'a/b', 'a\\b', 'a\0b', 'x..y']) {
            expect(isPathSegment(value)).toBe(false);
        }
    });
});

describe('isFileName', () => {
    test('takes the names a person gives a file, dots included', () => {
        for (const name of ['.env', 'a..b', 'notes (1).md', '...x']) {
            expect(isFileName(name, 'linux')).toBe(true);
            expect(isFileName(name, 'win32')).toBe(true);
        }
        expect(isFileName('12:00.log', 'linux')).toBe(true);
    });

    test('refuses what leaves the folder on any machine, and on Windows what it reads as something else', () => {
        for (const name of ['', '.', '..', 'a/b', '..\\x', 'a\0b']) {
            expect(isFileName(name, 'linux')).toBe(false);
            expect(isFileName(name, 'win32')).toBe(false);
        }
        for (const name of ['x.txt:stream', 'C:', '.. ', 'a.', 'NUL', 'com1.txt']) {
            expect(isFileName(name, 'win32')).toBe(false);
        }
    });
});
