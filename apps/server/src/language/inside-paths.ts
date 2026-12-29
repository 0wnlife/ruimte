import { posix, sep } from 'node:path';
import { fileUriToPath, pathToFileUri, type LspTransport } from '@adecore/lsp';
import type { ProjectFs } from '../disk/project-fs.ts';
import { RegistrationBounds } from './inside-patterns.ts';

/*
 * The messages of a language server that runs inside for a folder of this machine. The host names every file by its path
 * here and the server by its path there, so the file URIs in a message change sides as it passes, through the project's
 * own file system, which alone knows what is shown where. So does the folder an absolute watch pattern starts with, which
 * TypeScript writes as a plain path. Nothing else in a message is a path: text of a file, a label or a message to a
 * person goes through as it is, whatever it looks like.
 */
type Sides = Pick<ProjectFs, 'toProgram' | 'fromProgram'>;

/* What a string under one of these keys is: text, also when it starts with `file:`. A list or an object under it is walked. */
const TEXT_KEYS: ReadonlySet<string> = new Set([
    'contents',
    'detail',
    'documentation',
    'filterText',
    'insertText',
    'label',
    'message',
    'name',
    'newName',
    'newText',
    'placeholder',
    'query',
    'sortText',
    'text',
    'textEditText',
    'title',
    'value'
]);

/* The text a server writes as Markdown, whose links a person can follow. */
const MARKDOWN_KEYS: ReadonlySet<string> = new Set(['contents', 'documentation', 'value']);
const MARKDOWN_FILE_LINK = /((?:\]\(|\]:|<)\s*<?)(file:[^)>\s]+)/gi;

/* A `file:` scheme however a parser of URIs takes one: in any case, behind spaces, and with a tab or a line break in it. */
// oxlint-disable-next-line no-control-regex
const FILE_SCHEME = /^[\0- ]*f[\t\n\r]*i[\t\n\r]*l[\t\n\r]*e[\t\n\r]*:/i;

/* `dropped` hears, in a line for the log of the server, what a message asked for that is not taken over. */
export function mappedTransport(transport: LspTransport, sides: Sides, dropped: (line: string) => void): LspTransport {
    const registered = new RegistrationBounds(dropped);
    const outward = (uri: string): string => mappedUri(uri, (path) => sides.toProgram(path));
    const inward = (uri: string): string => inwardUri(uri, sides);

    return {
        // A path the environment does not show rejects here, which fails that one request with the reason.
        send: async (message) => await transport.send(mapped(message, outward, (text) => text) as typeof message),
        onMessage: (listener) =>
            transport.onMessage((message) =>
                listener(
                    mapped(
                        registered.bounded(message),
                        inward,
                        (text) => withLinks(text, inward),
                        (pattern) => inwardPattern(pattern, sides)
                    )
                )
            ),
        onClose: (listener) => transport.onClose(listener),
        close: () => transport.close()
    };
}

type Text = (text: string) => string;

/* A copy of a message with every file URI in it, as a value or as a key, through `uri`, its Markdown through `markdown` and its watch patterns through `pattern`. */
function mapped(value: unknown, uri: Text, markdown: Text, pattern: Text = (text) => text, key = ''): unknown {
    if (typeof value === 'string') {
        if (key === 'globPattern') {
            return pattern(value);
        }

        return TEXT_KEYS.has(key) ? (MARKDOWN_KEYS.has(key) ? markdown(value) : value) : uri(value);
    }
    if (Array.isArray(value)) {
        return value.map((item) => mapped(item, uri, markdown, pattern, key));
    }
    if (typeof value !== 'object' || value === null) {
        return value;
    }

    // The files an edit or a report is about are the keys of an object there.
    return Object.fromEntries(Object.entries(value).map(([name, member]) => [uri(name), mapped(member, uri, markdown, pattern, name)]));
}

/* A watch pattern with the folder it starts with, up to its first wildcard, as a path here; a relative one as it is. */
function inwardPattern(pattern: string, sides: Sides): string {
    if (!pattern.startsWith('/')) {
        return pattern;
    }

    const names = pattern.split('/');
    const wild = names.findIndex((name) => /[*?[{]/.test(name));
    const end = wild === -1 ? names.length : wild;

    try {
        // Forward slashes, as a pattern is written on every machine.
        const folder = sides.fromProgram(posix.normalize(names.slice(0, end).join('/') || '/')).replaceAll(sep, '/');

        return [folder.replace(/\/$/, ''), ...names.slice(end)].join('/');
    } catch {
        return pattern;
    }
}

/* A file URI with its path through `map` and the place in the file it may name behind it kept; any other string as it is. */
function mappedUri(uri: string, map: (path: string) => string): string {
    if (!FILE_SCHEME.test(uri)) {
        return uri;
    }

    const { path, place } = readFileUri(uri);

    return path === null ? uri : pathToFileUri(map(path)) + place;
}

function readFileUri(uri: string): { path: string | null; place: string } {
    const end = uri.search(/[?#]/);
    const [file, place] = end === -1 ? [uri, ''] : [uri.slice(0, end), uri.slice(end)];

    return { path: fileUriToPath(file), place };
}

/*
 * A path this machine cannot spell stays no file of it: the answer goes on, and nothing here opens under that name. Neither
 * does one that is no path inside, with a host or a drive, which this machine could read as a share or a disk of its own.
 */
function inwardUri(uri: string, sides: Sides): string {
    if (!FILE_SCHEME.test(uri)) {
        return uri;
    }

    const { path, place } = readFileUri(uri);

    try {
        if (path !== null && posix.isAbsolute(path)) {
            // A `..` behind an escaped slash is still in the path here, and would lead out of the folder it is mapped by.
            return pathToFileUri(sides.fromProgram(posix.normalize(path))) + place;
        }
    } catch {
        // Told below as one this machine has no name for.
    }

    return uri.replace(FILE_SCHEME, 'inside:');
}

function withLinks(text: string, uri: (uri: string) => string): string {
    return text.replace(MARKDOWN_FILE_LINK, (_link, open: string, target: string) => open + uri(target));
}
