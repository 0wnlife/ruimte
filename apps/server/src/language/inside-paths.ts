import { sep } from 'node:path';
import { fileUriToPath, pathToFileUri, type LspTransport } from '@adecore/lsp';
import type { ProjectFs } from '../disk/project-fs.ts';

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
    'query',
    'sortText',
    'text',
    'title',
    'value'
]);

/* The text a server writes as Markdown, whose links a person can follow. */
const MARKDOWN_KEYS: ReadonlySet<string> = new Set(['contents', 'documentation', 'value']);
const MARKDOWN_FILE_LINK = /(\]\(<?)(file:[^)>\s]+)/g;

export function mappedTransport(transport: LspTransport, sides: Sides): LspTransport {
    const outward = (uri: string): string => mappedUri(uri, (path) => sides.toProgram(path));
    const inward = (uri: string): string => inwardUri(uri, sides);

    return {
        // A path the environment does not show rejects here, which fails that one request with the reason.
        send: async (message) => await transport.send(mapped(message, outward, (text) => text) as typeof message),
        onMessage: (listener) =>
            transport.onMessage((message) =>
                listener(
                    mapped(
                        message,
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
        const folder = sides.fromProgram(names.slice(0, end).join('/') || '/').replaceAll(sep, '/');

        return [folder.replace(/\/$/, ''), ...names.slice(end)].join('/');
    } catch {
        return pattern;
    }
}

/* A file URI with its path through `map` and the place in the file it may name behind it kept; any other string as it is. */
function mappedUri(uri: string, map: (path: string) => string): string {
    if (!uri.startsWith('file:')) {
        return uri;
    }

    const end = uri.search(/[?#]/);
    const [file, place] = end === -1 ? [uri, ''] : [uri.slice(0, end), uri.slice(end)];
    const path = fileUriToPath(file);

    return path === null ? uri : pathToFileUri(map(path)) + place;
}

/* A path this machine cannot spell stays no file of it: the answer goes on, and nothing here opens under that name. */
function inwardUri(uri: string, sides: Sides): string {
    try {
        return mappedUri(uri, (path) => sides.fromProgram(path));
    } catch {
        return uri.replace(/^file:/, 'inside:');
    }
}

function withLinks(text: string, uri: (uri: string) => string): string {
    return text.replace(MARKDOWN_FILE_LINK, (_link, open: string, target: string) => open + uri(target));
}
