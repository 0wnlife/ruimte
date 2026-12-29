import { expect, test } from 'bun:test';
import { Terminal } from '@xterm/headless';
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

test('a cwd that has no path here, or no file URL, becomes unknown rather than a folder here it is not', () => {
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
    // What comes on the same screen next could end it, so it does not go out half.
    expect(rewrite.rest()).toBe('');
    expect(rewrite.take('\x1b]0')).toBe('');
    expect(rewrite.rest()).toBe('\x1b]0');
});

test('a report too long for a cwd becomes unknown, and the rest of it never shows', () => {
    const rewrite = rewriter();

    expect(rewrite.take(`\x1b]7;file://localhost/${'x'.repeat(9000)}`)).toBe('\x1b]7;unknown\x07');
    expect(rewrite.take('more')).toBe('');
    expect(rewrite.take('\x07$ ')).toBe('$ ');
    expect(rewrite.take(`\x1b]7;file://localhost/${'x'.repeat(9000)}\x07$ `)).toBe('\x1b]7;unknown\x07$ ');
});

/* Every way to write a cwd report that the terminal's own parser takes. */
const FORMS = [
    '\x1b]7;file:///etc\x07',
    '\x1b]07;file:///etc\x07',
    '\x1b]0\x0007;file:///etc\x07',
    '\x1b\n]7;file:///etc\x07',
    '\x1b\x7f]7;file:///etc\x07',
    '\x9d7;file:///etc\x07',
    '\x1b]7;file:///e\ntc\x07',
    '\x1b]7;file:///etc\x9c',
    '\x1b]7;file:///etc\x1b[0m',
    '\x1b]7;file:///nowhere\x9d7;file:///etc\x07',
    '\x1b]0;title\x1b]7;file:///etc\x07',
    '\x1bP1$r\x1b]7;file:///etc\x07',
    `\x1b${'\0'.repeat(9000)}]7;file:///etc\x07`
];

test('no form of a report the terminal takes brings a folder here past the mapping', async () => {
    const tracked = async (text: string): Promise<string[]> => {
        const terminal = new Terminal({ allowProposedApi: true });
        const reports: string[] = [];

        terminal.parser.registerOscHandler(7, (data) => {
            reports.push(data);

            return true;
        });
        await new Promise<void>((done) => terminal.write(text, done));
        terminal.dispose();

        return reports;
    };

    for (const form of FORMS) {
        // The terminal does take it, so the form is a real one.
        expect(await tracked(form)).toContain('file:///etc');

        const whole = rewriter();
        const pieces = rewriter();

        expect((await tracked(whole.take(form) + whole.rest())).filter((data) => data !== 'unknown')).toEqual([]);
        expect((await tracked([...form].map((char) => pieces.take(char)).join('') + pieces.rest())).filter((data) => data !== 'unknown')).toEqual([]);
    }
});

test('other sequences pass as they came', () => {
    const rewrite = rewriter();
    const text = '\x1b[31mred\x1b[0m \x1b]70;x\x07 \x1b]77;x\x07 \x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\';

    expect(rewrite.take(text) + rewrite.rest()).toBe(text);
    // One that is broken off does nothing in a terminal, so nothing of it goes on.
    expect(rewrite.take('a\x1b]7;file:///x\x18b')).toBe('a\x18b');
});
