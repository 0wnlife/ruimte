import { pathToFileURL } from 'node:url';

// A cwd report longer than this is no cwd a shell reports; it becomes `unknown` rather than holding the stream.
const MAX_HELD = 8192;
const UNKNOWN = '\x1b]7;unknown\x07';

export interface CwdRewriter {
    /* The text to show for `text`, holding back the start of a cwd report that the next piece may finish. */
    take(text: string): string;
    /* Whatever is still held back, for a stream that ends. */
    rest(): string;
}

/* What an escape sequence is, as far as a cwd report goes; `end` is where the text goes on after it. */
type Sequence =
    | { kind: 'other' }
    // The text ended before that could be told, still in what opens a report or already in the path.
    | { kind: 'opening' }
    | { kind: 'open' }
    // Broken off, so the terminal does nothing with it.
    | { kind: 'broken'; end: number }
    | { kind: 'report'; data: string; end: number };

/*
 * Reads the sequence at `start` the way xterm's parser does, since a report it takes and this misses would name a folder
 * here that the process inside chose: `ESC ]` or the one character for it, control characters that count for nothing
 * anywhere in between, a number with any zeros in front, and an end by BEL, by ST or by any other escape.
 */
function sequenceAt(text: string, start: number): Sequence {
    let at = start + 1;

    if (text[start] === '\x1b') {
        while (at < text.length && isIgnored(text[at]!)) {
            at += 1;
        }
        if (at === text.length) {
            return { kind: 'opening' };
        }
        if (text[at] !== ']') {
            return { kind: 'other' };
        }
        at += 1;
    }

    let id = '';
    for (; at < text.length && text[at] !== ';'; at++) {
        const char = text[at]!;

        if (isIgnored(char) && char !== '\x07' && char !== '\x7f') {
            continue;
        }
        if (id === '' && char === '0') {
            continue;
        }
        if (id !== '' || char !== '7') {
            return { kind: 'other' };
        }
        id = char;
    }
    if (at === text.length) {
        return { kind: 'opening' };
    }
    if (id === '') {
        return { kind: 'other' };
    }

    const from = at + 1;

    for (at = from; at < text.length; at++) {
        const char = text[at]!;

        if (char === '\x07' || char === '\x9c' || char === '\x1b') {
            const data = [...text.slice(from, at)].filter((given) => given === '\x7f' || !isIgnored(given)).join('');

            // An ESC that opens something else belongs to that.
            return { kind: 'report', data, end: char !== '\x1b' ? at + 1 : text[at + 1] === '\\' ? at + 2 : at };
        }
        if (char === '\x18' || char === '\x1a' || (char >= '\x80' && char <= '\x9f')) {
            return { kind: 'broken', end: at };
        }
    }

    return { kind: 'open' };
}

/* The control characters a terminal carries out or skips without leaving the sequence they are in. */
function isIgnored(char: string): boolean {
    return (char < ' ' && char !== '\x18' && char !== '\x1a' && char !== '\x1b') || char === '\x7f';
}

/*
 * Rewrites the cwd a shell inside an environment reports (OSC 7) to the folder on the machine it stands for, before the
 * screen or a client reads it, so both track the same cwd. `hostPathOf` maps a path inside to how it goes by here, null
 * when this machine cannot spell it: such a report becomes `unknown`, so the cwd stays unknown rather than naming a folder it is not.
 */
export function cwdRewriter(hostPathOf: (path: string) => string | null): CwdRewriter {
    let held = '';
    // The rest of a report that was too long, up to its end.
    let dropping = false;

    const rewrite = (data: string): string => {
        try {
            const url = new URL(data);

            if (url.protocol !== 'file:' || url.search !== '' || url.hash !== '') {
                return UNKNOWN;
            }

            const host = hostPathOf(decodeURIComponent(url.pathname));

            return host === null ? UNKNOWN : `\x1b]7;${pathToFileURL(host).href}\x07`;
        } catch {
            return UNKNOWN;
        }
    };

    const take = (text: string): string => {
        let input = held + text;
        let output = '';
        held = '';

        if (dropping) {
            // As if the report opened here, which is where it is.
            const sequence = sequenceAt(`\x1b]7;${input}`, 0);

            if (sequence.kind !== 'report' && sequence.kind !== 'broken') {
                return '';
            }
            dropping = false;
            input = input.slice(sequence.end - 4);
        }

        for (let at = 0; ;) {
            const start = nextEscape(input, at);

            output += input.slice(at, start);
            if (start === input.length) {
                return output;
            }

            const sequence = sequenceAt(input, start);

            if (sequence.kind === 'other') {
                output += input[start]!;
                at = start + 1;
            } else if (sequence.kind === 'broken') {
                // Left out, since the start of a rewritten report behind it would end it after all.
                at = sequence.end;
            } else if (sequence.kind === 'report') {
                output += sequence.data.length > MAX_HELD ? UNKNOWN : rewrite(sequence.data);
                at = sequence.end;
            } else if (input.length - start <= MAX_HELD) {
                held = input.slice(start);

                return output;
            } else if (sequence.kind === 'open') {
                dropping = true;

                return output + UNKNOWN;
            } else {
                // Thousands of control characters before it says what it is: without its first one it is nothing.
                return output + input.slice(start + 1);
            }
        }
    };

    return {
        take,
        rest: () => {
            // A report nothing ended stays out, since what comes on this screen next could end it.
            const rest = held !== '' && sequenceAt(held, 0).kind === 'open' ? '' : held;
            held = '';

            return rest;
        }
    };
}

function nextEscape(text: string, from: number): number {
    const escapes = [text.indexOf('\x1b', from), text.indexOf('\x9d', from)].filter((at) => at !== -1);

    return escapes.length === 0 ? text.length : Math.min(...escapes);
}
