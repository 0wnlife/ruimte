import { expect, test } from 'bun:test';
import { hostPath } from '../environments/boot.ts';
import { cwdRewriter } from './inside-cwd.ts';

const MOUNTS = [{ host: '/home/person/app', inside: '/workspaces/app' }];

function rewriter() {
    return cwdRewriter((path) => hostPath(path, MOUNTS));
}

test('a cwd reported inside becomes the folder on the machine, encoded as a file URL', () => {
    const rewrite = rewriter();

    expect(rewrite.take('a\x1b]7;file://localhost/workspaces/app/my src\x07b')).toBe('a\x1b]7;file:///home/person/app/my%20src\x07b');
    expect(rewrite.take('\x1b]7;file://box/workspaces/app\x1b\\$ ')).toBe('\x1b]7;file:///home/person/app\x07$ ');
});

test('a cwd no mount shows, or no file URL, becomes unknown rather than a folder here it is not', () => {
    const rewrite = rewriter();

    expect(rewrite.take('\x1b]7;file://localhost/root\x07')).toBe('\x1b]7;unknown\x07');
    expect(rewrite.take('\x1b]7;unknown\x07')).toBe('\x1b]7;unknown\x07');
    expect(rewrite.take('\x1b]7;https://example.com/workspaces/app\x07')).toBe('\x1b]7;unknown\x07');
});

test('a report split over pieces is held back until it ends, and the rest goes when the stream does', () => {
    const rewrite = rewriter();

    expect(rewrite.take('one\x1b')).toBe('one');
    expect(rewrite.take(']7;file://localhost/workspaces')).toBe('');
    expect(rewrite.take('/app\x07two')).toBe('\x1b]7;file:///home/person/app\x07two');
    expect(rewrite.take('\x1b]')).toBe('');
    expect(rewrite.take('0;title\x07')).toBe('\x1b]0;title\x07');
    expect(rewrite.take('three\x1b]7;file://')).toBe('three');
    expect(rewrite.rest()).toBe('\x1b]7;file://');
    expect(rewrite.rest()).toBe('');
});

test('a report too long for a cwd goes on as it came, without holding the stream', () => {
    const rewrite = rewriter();
    const long = `\x1b]7;file://localhost/${'x'.repeat(9000)}`;

    expect(rewrite.take(long)).toBe(long);
    expect(rewrite.take('\x07')).toBe('\x07');
});
