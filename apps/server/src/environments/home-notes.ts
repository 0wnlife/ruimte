import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { isWithin } from '@adecore/utils/path';
import { MAX_ENVIRONMENT_COPY_NOTE_DETAIL, MAX_ENVIRONMENT_COPY_NOTES } from '@ruimte/contracts';

/*
 * What of a person's git and ssh settings will not work inside, read from the text of those settings alone, never from a
 * key or a sign-in. A client says it beside the item; nothing is rewritten.
 */
export interface HomeNote {
    /*
     * Of the settings: `helper`, git asks a program of this machine for its sign-in; `command`, a command of the person's own
     * for it; `outside`, a file that is not copied; `absolute`, a path of this machine. Of a path that is on and stays out:
     * `kept`, it leads to an account or the data of Ruimte; `written`, through a folder a process inside can write; `untold`,
     * whether it does cannot be told. `within`: a path of their own that is copied, in an item that is off; `through`: that item.
     */
    code: 'helper' | 'command' | 'outside' | 'absolute' | 'kept' | 'written' | 'untold' | 'within' | 'through';
    detail: string;
}

/* A path of this machine that goes inside, without what its `skip` names below it. */
export interface CopiedPath {
    host: string;
    skip: readonly string[];
}

/* `copied` is every path of this machine that goes inside, `beside` the folder of the file. */
export type SettingsReader = (text: string, beside: string, copied: readonly CopiedPath[], home?: string) => HomeNote[];

export const MAX_SETTINGS_BYTES = 256 * 1024;
// No path setting is longer; the patterns below never see a line that is.
const MAX_LINE = 8 * 1024;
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

function linesOf(text: string): string[] {
    return text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length <= MAX_LINE);
}

function unquoted(value: string): string {
    return value.startsWith('"') && value.endsWith('"') && value.length > 1 ? value.slice(1, -1) : value;
}

function goesInside({ host, skip }: CopiedPath, path: string): boolean {
    return isWithin(host, path) && !skip.some((name) => isWithin(join(host, ...name.split('/')), path));
}

/* A path in a setting, against what is copied: null when it is there inside too. A path from `~` moves along with the home folder. */
function noteOfPath(value: string, beside: string, copied: readonly CopiedPath[], home: string): HomeNote | null {
    if (value === '' || value.toLowerCase() === 'none' || value.startsWith('$') || value.startsWith('%') || value.startsWith('/dev/')) {
        return null;
    }

    const fromHome = value === '~' || value.startsWith('~/');

    if (!fromHome && isAbsolute(value)) {
        return { code: 'absolute', detail: value };
    }

    const path = fromHome ? join(home, value.slice(1)) : resolve(beside, value);

    return copied.some((folder) => goesInside(folder, path)) ? null : { code: 'outside', detail: value };
}

/* The program of a credential helper, never a variable set before it, whose value may be a sign-in. */
function helperNote(value: string): HomeNote | null {
    const command = value.startsWith('!') ? value.slice(1).trim() : value;
    const quoted = /^(["'])([^"'=]+)\1(?:\s|$)/.exec(command)?.[2];
    const words = command.split(/\s+/);
    const program = quoted ?? words.find((word) => !/^[A-Za-z_]\w*=[^"'`$\\(]*$/.test(word)) ?? '';

    if (value === '' || (!value.startsWith('!') && PLAIN_HELPERS.has(program))) {
        return null;
    }

    return quoted !== undefined || /^[\w./\\:~+@-]+$/.test(program) ? { code: 'helper', detail: program } : { code: 'command', detail: '' };
}

/* Each note once, within what the wire carries: past that a client would refuse the whole list. */
export function boundedNotes(notes: readonly HomeNote[]): HomeNote[] {
    const seen = new Map<string, HomeNote>();

    for (const { code, detail } of notes) {
        const shown = detail.length <= MAX_ENVIRONMENT_COPY_NOTE_DETAIL ? detail : `${detail.slice(0, MAX_ENVIRONMENT_COPY_NOTE_DETAIL - 3)}...`;

        seen.set(`${code}\0${shown}`, { code, detail: shown });
    }

    return [...seen.values()].slice(0, MAX_ENVIRONMENT_COPY_NOTES);
}

export function gitNotes(text: string, beside: string, copied: readonly CopiedPath[], home: string = homedir()): HomeNote[] {
    let section = '';

    return linesOf(text)
        .map((line) => {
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
                return helperNote(value);
            }
            // A signing key is most often an id; only a path can be missing inside. A bare program is looked for on the PATH there.
            if (!GIT_PATHS.has(key) || ((key === 'user.signingkey' || key.endsWith('.program')) && !/^[~/]|^[A-Za-z]:\\/.test(value))) {
                return null;
            }

            return noteOfPath(value, beside, copied, home);
        })
        .filter((note) => note !== null);
}

export function sshNotes(text: string, beside: string, copied: readonly CopiedPath[], home: string = homedir()): HomeNote[] {
    return linesOf(text)
        .flatMap((line) => {
            const setting = /^([A-Za-z]+)(?:\s*=\s*|\s+)(.*)$/.exec(line);

            if (setting === null || !SSH_PATHS.has(setting[1]!.toLowerCase())) {
                return [];
            }

            // More than one path may stand on a line, each in quotes when it has a space.
            return (setting[2]!.match(/"[^"]*"|\S+/g) ?? []).map((value) => noteOfPath(unquoted(value), beside, copied, home));
        })
        .filter((note) => note !== null);
}
