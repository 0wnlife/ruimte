import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { isWithin } from '@adecore/utils/path';

/*
 * What of a person's git and ssh settings will not work inside, read from those settings alone, never from a key or a
 * sign-in. A client says it beside the item; nothing is rewritten.
 */
export interface HomeNote {
    /* `helper`: git asks a program of this machine for its sign-in. `outside`: a file that is not copied. `absolute`: a path of this machine. */
    code: 'helper' | 'outside' | 'absolute';
    detail: string;
}

const MAX_SETTINGS_BYTES = 256 * 1024;
// These keep the sign-in in a file or in memory inside, so they work there.
const PLAIN_HELPERS = new Set(['store', 'cache']);
const GIT_PATHS = new Set([
    'include.path',
    'includeif.path',
    'core.excludesfile',
    'core.attributesfile',
    'core.hookspath',
    'core.askpass',
    'init.templatedir',
    'commit.template',
    'gpg.program',
    'gpg.ssh.program',
    'gpg.ssh.allowedsignersfile',
    'user.signingkey',
    'http.sslcainfo'
]);
const SSH_PATHS = new Set(['include', 'identityfile', 'certificatefile', 'userknownhostsfile', 'identityagent']);

/* The text of a settings file, or nothing for one that is not there, is no plain file or is too large to be one. */
export async function settingsText(path: string): Promise<string> {
    try {
        const handle = await open(path, 'r');

        try {
            const found = await handle.stat();

            return found.isFile() && found.size <= MAX_SETTINGS_BYTES ? await handle.readFile('utf8') : '';
        } finally {
            await handle.close();
        }
    } catch {
        return '';
    }
}

function unquoted(value: string): string {
    return value.startsWith('"') && value.endsWith('"') && value.length > 1 ? value.slice(1, -1) : value;
}

/* A path in a setting, against what is copied: null when it is there inside too. A path from `~` moves along with the home folder. */
function noteOfPath(value: string, beside: string, copied: readonly string[], home: string): HomeNote | null {
    if (value === '' || value.toLowerCase() === 'none' || value.startsWith('$') || value.startsWith('%') || value.startsWith('/dev/')) {
        return null;
    }

    const fromHome = value === '~' || value.startsWith('~/');

    if (!fromHome && isAbsolute(value)) {
        return { code: 'absolute', detail: value };
    }

    const path = fromHome ? join(home, value.slice(1)) : resolve(beside, value);

    return copied.some((folder) => isWithin(folder, path)) ? null : { code: 'outside', detail: value };
}

function once(notes: readonly (HomeNote | null)[]): HomeNote[] {
    const seen = new Map(notes.filter((note) => note !== null).map((note) => [`${note.code}\0${note.detail}`, note]));

    return [...seen.values()];
}

/* `copied` is every path of this machine that goes inside, `beside` the folder of the file. */
export function gitNotes(text: string, beside: string, copied: readonly string[], home: string = homedir()): HomeNote[] {
    let section = '';

    return once(
        text.split('\n').map((raw) => {
            const line = raw.trim();
            const header = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"(.*)")?\s*\]/.exec(line);

            if (header !== null) {
                // `[gpg "ssh"]` has a part that counts; that of a `[credential "https://..."]` or an `[includeIf ...]` does not.
                section = header[1]!.toLowerCase() === 'gpg' && header[2] !== undefined ? `gpg.${header[2].toLowerCase()}` : header[1]!.toLowerCase();

                return null;
            }

            const setting = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line);

            if (setting === null) {
                return null;
            }

            const key = `${section}.${setting[1]!.toLowerCase()}`;
            const value = unquoted(setting[2]!.trim());

            if (key === 'credential.helper') {
                const [program = ''] = value.split(/\s+/);

                return program === '' || PLAIN_HELPERS.has(program) ? null : { code: 'helper', detail: program };
            }
            // A signing key is most often an id; only a path can be missing inside. A bare program is looked for on the PATH there.
            if (!GIT_PATHS.has(key) || ((key === 'user.signingkey' || key.endsWith('.program')) && !/^[~/]|^[A-Za-z]:\\/.test(value))) {
                return null;
            }

            return noteOfPath(value, beside, copied, home);
        })
    );
}

export function sshNotes(text: string, beside: string, copied: readonly string[], home: string = homedir()): HomeNote[] {
    return once(
        text.split('\n').flatMap((raw) => {
            const setting = /^\s*([A-Za-z]+)(?:\s+|\s*=\s*)(.+?)\s*$/.exec(raw);

            if (setting === null || !SSH_PATHS.has(setting[1]!.toLowerCase())) {
                return [];
            }

            // More than one path may stand on a line, each in quotes when it has a space.
            return (setting[2]!.match(/"[^"]*"|\S+/g) ?? []).map((value) => noteOfPath(unquoted(value), beside, copied, home));
        })
    );
}
