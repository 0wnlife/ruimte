import { pathToFileURL } from 'node:url';

// An OSC 7 longer than this is no cwd a shell reports, so it goes on as it came rather than holding the stream.
const MAX_HELD = 8192;
const START = '\x1b]7;';
const UNKNOWN = `${START}unknown\x07`;

export interface CwdRewriter {
    /* The text to show for `text`, holding back the start of a cwd report that the next piece may finish. */
    take(text: string): string;
    /* Whatever is still held back, for a stream that ends. */
    rest(): string;
}

/*
 * Rewrites the cwd a shell inside an environment reports (OSC 7) to the folder on the machine it stands for, before the
 * screen or a client reads it, so both track the same cwd. `hostPathOf` maps a path inside to one here, null when nothing
 * here shows it: such a report becomes `unknown`, so the cwd stays unknown rather than naming a folder it is not.
 */
export function cwdRewriter(hostPathOf: (path: string) => string | null): CwdRewriter {
    let held = '';

    const rewrite = (data: string): string => {
        try {
            const url = new URL(data);

            if (url.protocol !== 'file:' || url.search !== '' || url.hash !== '') {
                return UNKNOWN;
            }

            const host = hostPathOf(decodeURIComponent(url.pathname));

            return host === null ? UNKNOWN : `${START}${pathToFileURL(host).href}\x07`;
        } catch {
            return UNKNOWN;
        }
    };

    const take = (text: string): string => {
        let input = held + text;
        held = '';
        let output = '';

        for (;;) {
            const start = input.indexOf(START);

            if (start === -1) {
                // A trailing piece of the start sequence may be finished by the next piece.
                const partial = partialStart(input);
                output += input.slice(0, input.length - partial);
                held = input.slice(input.length - partial);

                return output;
            }

            output += input.slice(0, start);
            const rest = input.slice(start + START.length);
            const bell = rest.indexOf('\x07');
            const st = rest.indexOf('\x1b\\');
            const end = bell === -1 ? st : st === -1 ? bell : Math.min(bell, st);

            if (end === -1) {
                if (input.length - start > MAX_HELD) {
                    output += input.slice(start);
                } else {
                    held = input.slice(start);
                }

                return output;
            }

            const after = end + (end === st ? 2 : 1);
            output += end > MAX_HELD ? input.slice(start, start + START.length + after) : rewrite(rest.slice(0, end));
            input = rest.slice(after);
        }
    };

    return {
        take,
        rest: () => {
            const rest = held;
            held = '';

            return rest;
        }
    };
}

/* How many trailing characters of `text` are the start of `START`. */
function partialStart(text: string): number {
    for (let length = Math.min(START.length - 1, text.length); length > 0; length--) {
        if (START.startsWith(text.slice(text.length - length))) {
            return length;
        }
    }

    return 0;
}
