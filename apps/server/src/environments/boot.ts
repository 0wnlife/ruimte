import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, join, posix, relative, sep, win32 } from 'node:path';
import { isWithin } from '@adecore/utils/path';
import { isSegment } from '../disk/paths.ts';

/* A host folder an environment shows inside, and where. */
export interface Mount {
    host: string;
    inside: string;
    /* What is inside is a copy, or read-only there, so nothing inside changes the host folder. Without it a process inside can write there. */
    as?: 'copy' | 'read-only' | undefined;
}

// Reads `/proc/<pid>/stat` into variables. The command name in it may hold spaces, `)` and line ends, so the fields count from the last `) `.
export const PROCESS_STAT = [
    'ruimte_stat() {',
    '    [ -r "/proc/$1/stat" ] || return 1',
    '    ruimte_line=; while IFS= read -r ruimte_part; do ruimte_line="$ruimte_line$ruimte_part "; done 2>/dev/null < "/proc/$1/stat"',
    '    set -- ${ruimte_line##*) }',
    '    [ "$#" -ge 20 ] || return 1',
    '    ruimte_state=$1; ruimte_group=$3; ruimte_session=$4; shift 19; ruimte_start=$1',
    '}',
    // Without /proc, `ps` tells the same in words; one time zone and language, so two processes read one start alike.
    'ruimte_ps_start() { TZ=UTC LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null | tr -s " " _; }'
];

/*
 * The login shell of the user inside: what `SHELL` names, else the user's own, else `/bin/sh`. An exec may hand on the
 * `SHELL` of the machine, and an image may name a shell it does not hold, so each counts only when it is there. `SHELL`
 * follows, since programs inside start the shell it names.
 */
const LOGIN_SHELL = [
    'ruimte_shell=${SHELL-}',
    '[ -x "$ruimte_shell" ] || ruimte_shell=$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7)',
    '[ -x "$ruimte_shell" ] || ruimte_shell=/bin/sh',
    '[ -z "${SHELL-}" ] || SHELL=$ruimte_shell'
];

const LOGIN_COMMAND_SCRIPT = [...LOGIN_SHELL, 'exec "$ruimte_shell" -lc "$1"'].join('\n');

/* A command as the login shell of the user inside runs it, for a run with no terminal; the command is an argument and never part of the script. */
export function loginCommandArgs(command: string): string[] {
    return ['sh', '-c', LOGIN_COMMAND_SCRIPT, 'ruimte', command];
}

/*
 * What every process Ruimte starts in an environment runs first, as `sh -c BOOT_SCRIPT ruimte <env> <pidfile> <cwd> [argv...]`.
 * It notes the process, so a stop can reach it from outside the exec, takes the variables in without putting a value on a
 * command line, enters the folder and becomes the process. Without argv it becomes the login shell of the user inside.
 * `<env>` is `stdin` (one base64 line, for a process whose stdin is a pipe) or `file:<path>` (written before, for a
 * terminal, whose tty would echo the line back).
 *
 * The note is one line, `<pid> <session|group|pid> <start time>`: what the process leads, so a stop reaches what it
 * started too, and when it started, so a stop never reaches a later process with its pid. The shell here is still that
 * process after an `exec`. Nothing outside `sh` runs once the variables are in, since a PATH a person chose may lead nowhere.
 */
export const BOOT_SCRIPT = [
    'mode=$1; pidfile=$2; dir=$3; shift 3',
    ...PROCESS_STAT,
    'ruimte_leads=pid; ruimte_start=',
    'if ruimte_stat "$$"; then',
    '    [ "$ruimte_group" = "$$" ] && ruimte_leads=group',
    '    [ "$ruimte_session" = "$$" ] && ruimte_leads=session',
    'else',
    '    ruimte_start=$(ruimte_ps_start "$$")',
    '    [ "$(ps -o pgid= -p "$$" 2>/dev/null | tr -d " ")" = "$$" ] && ruimte_leads=group',
    'fi',
    'printf "%s %s %s\\n" "$$" "$ruimte_leads" "$ruimte_start" > "$pidfile"',
    ...LOGIN_SHELL,
    'case $mode in',
    '    stdin) IFS= read -r ruimte_env && ruimte_env=$(printf %s "$ruimte_env" | base64 -d) ;;',
    '    file:*) ruimte_env=$(cat "${mode#file:}"); rm -f "${mode#file:}" ;;',
    'esac',
    'eval "$ruimte_env"',
    'unset ruimte_env mode ruimte_leads ruimte_line ruimte_part ruimte_state ruimte_group ruimte_session ruimte_start',
    'cd "$dir" || { printf "Ruimte: %s is not there inside this environment\\n" "$dir" >&2; exit 1; }',
    // The lines that point the login shell at Ruimte's shell integration, whose files `INTEGRATION_SCRIPT` put inside.
    'if [ "$1" = "--shell-integration" ]; then ruimte_integration=$2; eval "$3"; shift 3; fi',
    'if [ "$#" -eq 0 ]; then exec "$ruimte_shell" -l; fi',
    'if [ "$1" = "--shell-command" ]; then exec "$ruimte_shell" -l -i -c "$2"; fi',
    'exec "$@"'
].join('\n');

/*
 * A shell integration a login shell inside loads, as the machine has it: its files, by POSIX path relative to the folder
 * they go in, and the POSIX `sh` lines the boot script runs just before it becomes the login shell, with `$ruimte_shell`
 * that shell and `$ruimte_integration` the folder inside that holds the files. Which shell gets what is the lines' own.
 */
export interface ShellIntegration {
    files: Readonly<Record<string, string>>;
    setup: string;
}

// What a process inside is, beside the program it runs: its login shell, or a command that shell runs.
export type BootRun = { kind: 'shell'; integration?: ShellIntegration } | { kind: 'shell-command'; command: string } | { kind: 'argv'; argv: string[] };

/* `integrationFolder` is where `INTEGRATION_SCRIPT` put the files of the run's integration inside; without one the shell starts without it. */
export function bootArgs(env: 'stdin' | { file: string }, pidFile: string, cwd: string, run: BootRun, integrationFolder: string | null = null): string[] {
    const mode = env === 'stdin' ? 'stdin' : `file:${env.file}`;
    const integration =
        run.kind === 'shell' && run.integration !== undefined && integrationFolder !== null
            ? ['--shell-integration', integrationFolder, run.integration.setup]
            : [];
    const tail = run.kind === 'shell' ? integration : run.kind === 'shell-command' ? ['--shell-command', run.command] : run.argv;

    return ['sh', '-c', BOOT_SCRIPT, 'ruimte', mode, pidFile, cwd, ...tail];
}

export type InsideSignal = 'INT' | 'HUP' | 'TERM' | 'KILL';

/*
 * Puts the files of a shell integration inside, as `sh -c INTEGRATION_SCRIPT ruimte <hash> [relative path...]` with one
 * base64 line per file on stdin, and prints the folder that holds them: `~/.cache/ruimte/shell/<hash>`, named by the
 * content, so it is written once per content. The files are written in a folder beside it that a rename makes whole at
 * once; a terminal that made the same folder first wins, and the copy of the one that lost goes.
 */
export const INTEGRATION_SCRIPT = [
    'root="$HOME/.cache/ruimte/shell"; folder="$root/$1"; shift',
    'if [ ! -d "$folder" ]; then',
    '    mkdir -p "$root" && writing=$(mktemp -d "$root/.writing.XXXXXX") || exit 1',
    '    for file in "$@"; do',
    '        IFS= read -r line && mkdir -p "$writing/$(dirname "$file")" && printf %s "$line" | base64 -d > "$writing/$file" || { rm -rf "$writing"; exit 1; }',
    '    done',
    '    chmod -R go-rwx "$writing"',
    // A folder made beside this one in the meantime takes this one into it, which goes again.
    '    mv "$writing" "$folder" 2>/dev/null',
    '    rm -rf "$writing" "$folder/${writing##*/}"',
    // Ending with stdin unread fails the write on the machine, and the shell would start without files that are there.
    'else',
    '    cat > /dev/null',
    'fi',
    'printf %s "$folder"'
].join('\n');

/* The arguments and stdin of `INTEGRATION_SCRIPT` for an integration's files. */
export function integrationArgs(integration: ShellIntegration): { argv: string[]; input: string } {
    const files = Object.entries(integration.files).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const hash = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 16);

    return {
        argv: ['sh', '-c', INTEGRATION_SCRIPT, 'ruimte', hash, ...files.map(([path]) => path)],
        input: files.map(([, content]) => `${Buffer.from(content).toString('base64')}\n`).join('')
    };
}

/*
 * Writes a settings file inside, as `sh -c WRITE_HOOKS_SCRIPT ruimte <path>` with two base64 lines on stdin: what was read,
 * then what to write. The new text goes to a file beside it that takes its place only once all of it arrived and the file
 * still holds what was read; else it prints `changed`. A link is followed, so the person's own file behind it is written.
 */
export const WRITE_HOOKS_SCRIPT = [
    'IFS= read -r was && IFS= read -r text || exit 1',
    'path=$(readlink -f "$1" 2>/dev/null); path=${path:-$1}; folder=$(dirname "$path")',
    'mkdir -p "$folder" && writing=$(mktemp "$folder/.ruimte-hooks.XXXXXX") || exit 1',
    'trap \'rm -f "$writing"\' EXIT',
    // The copy only gives the new file the mode of the old one.
    'if [ -e "$path" ]; then cp -p "$path" "$writing" || exit 1; fi',
    'printf %s "$text" | base64 -d > "$writing" || exit 1',
    'if [ "$(cat "$path" 2>/dev/null | base64 | tr -d "\\n")" != "$was" ]; then printf changed; exit 0; fi',
    'mv -f "$writing" "$path"'
].join('\n');

/* The stdin of `WRITE_HOOKS_SCRIPT`. */
export function hooksInput(was: string, text: string): string {
    return [was, text].map((part) => `${Buffer.from(part).toString('base64')}\n`).join('');
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function shellQuote(value: string): string {
    return `'${value.replaceAll("'", `'\\''`)}'`;
}

/*
 * The whole command that runs `argv` inside: the exec prefix, then the arguments as they are, or quoted into one
 * command line for a prefix that hands the rest to a shell as one string, as `ssh host` does.
 */
export function insideCommand(prefix: readonly string[], argv: readonly string[], joinsArguments: boolean): string[] {
    return joinsArguments ? [...prefix, argv.map(shellQuote).join(' ')] : [...prefix, ...argv];
}

// Where the pid and variable files go inside, the one folder every POSIX system has, so a stop finds what a start wrote.
export const INSIDE_TEMP = '/tmp';

/* A pid file of one process inside, by an id of the machine's. */
export function pidFileOf(id: string): string {
    return `${INSIDE_TEMP}/ruimte-${id.replace(/[^A-Za-z0-9_-]/g, '_')}.pid`;
}

/*
 * Prints two lines: the PATH a login shell of the user inside has, with `~/.local/bin`, where a CLI's own installer puts
 * it, behind it; and which of the CLIs in `$@` that PATH finds.
 */
const FIND_CLIS = [
    ...LOGIN_SHELL,
    // A login shell may print a banner, so the PATH comes on a line of its own that is looked for. The pattern opens
    // with `(`: bash 3.2, macOS's `sh`, ends a command substitution at a bare `pattern)` and fails the whole script.
    'login_path=$("$ruimte_shell" -l -c \'printf "\\nruimte-path=%s\\n" "$PATH"\' </dev/null 2>/dev/null | while IFS= read -r line; do case $line in (ruimte-path=*) printf %s "${line#ruimte-path=}" ;; esac; done)',
    'login_path=${login_path:-$PATH}',
    'case ":$login_path:" in *":$HOME/.local/bin:"*) ;; *) login_path="$login_path:$HOME/.local/bin" ;; esac',
    'printf "%s\\n" "$login_path"',
    "found=''",
    'for cli in "$@"; do (PATH=$login_path; command -v "$cli") >/dev/null 2>&1 && found="$found $cli"; done',
    'printf "%s\\n" "$found"'
];

/* What `FIND_CLIS` prints, on its own, as `sh -c FIND_CLIS_SCRIPT ruimte [cli executable...]`: an install may have changed both. */
export const FIND_CLIS_SCRIPT = [...FIND_CLIS, 'exit 0'].join('\n');

/*
 * Run once an environment runs, as `sh -c PREPARE_SCRIPT ruimte <relay|host> [cli executable...]`. It prints six lines:
 * the home folder; what Ruimte needs there and does not find; the two of `FIND_CLIS`; which network it runs in;
 * and which container. `$1` is `relay` when Ruimte has to reach the machine through a JavaScript runtime inside.
 *
 * The network is the kernel's boot id with the network namespace, or with the host name where the namespace cannot be
 * read, so two placements that reach one container through different execs know they share its loopback. Without a
 * boot id it is empty: a namespace number alone repeats on every other kernel. The container is told the same way, by the
 * mount namespace, since two containers may share a network and every one on the host network does.
 */
export const PREPARE_SCRIPT = [
    'printf "%s\\n" "$HOME"',
    "missing=''",
    'for tool in base64 mktemp cat rm mkdir dirname cp mv tr sleep; do command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"; done',
    'if [ "$1" = relay ] && ! command -v node >/dev/null 2>&1 && ! command -v bun >/dev/null 2>&1; then missing="$missing node-or-bun"; fi',
    'command -v curl >/dev/null 2>&1 || missing="$missing curl"',
    'printf "%s\\n" "$missing"',
    'shift',
    ...FIND_CLIS,
    'ruimte_boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)',
    'ruimte_name=$(uname -n 2>/dev/null)',
    'for ruimte_kind in net mnt; do',
    'ruimte_ns=$(readlink "/proc/self/ns/$ruimte_kind" 2>/dev/null)',
    '[ -z "$ruimte_ns" ] && [ -n "$ruimte_name" ] && ruimte_ns="uts:$ruimte_name"',
    'if [ -n "$ruimte_boot" ] && [ -n "$ruimte_ns" ]; then printf "%s/%s\\n" "$ruimte_boot" "$ruimte_ns"; else echo; fi',
    'done',
    'exit 0'
].join('\n');

/* What `FIND_CLIS_SCRIPT` printed. */
export function foundClisOf(printed: string): { path: string; found: string[] } {
    const [path = '', found = ''] = printed.split('\n');

    return { path: path.trim(), found: words(found) };
}

function words(line: string): string[] {
    return line
        .trim()
        .split(/\s+/)
        .filter((word) => word !== '');
}

/* What `PREPARE_SCRIPT` printed, line by line; a line it did not print reads as empty, and an empty network or container as none. */
export function preparedOf(printed: string): {
    home: string;
    missing: string[];
    path: string;
    found: string[];
    network: string | null;
    container: string | null;
} {
    const [home = '', missing = '', path = '', found = '', network = '', container = ''] = printed.split('\n').map((line) => line.trim());

    return { home, missing: words(missing), path, found: words(found), network: network || null, container: container || null };
}

// Where the account folders the machine shares go inside, one folder of Ruimte's own on any POSIX system.
export const SHARES_INSIDE = '/ruimte/accounts';

/*
 * Where a shared account folder goes inside: the same for the same folder at every start, so an environment created
 * once keeps finding it, and a POSIX path whatever the machine's own is, since a Windows path means nothing in a Linux
 * container. The kind keeps it readable; the hash of the host path keeps two accounts of one CLI apart.
 */
export function shareInside(kind: string, host: string): string {
    const name = kind.toLowerCase().replace(/[^a-z0-9-]/g, '-') || 'account';
    const hash = createHash('sha256').update(host).digest('hex').slice(0, 12);

    return `${SHARES_INSIDE}/${name}-${hash}`;
}

/* The config folder variable of a CLI and its sign-in variables, as the provider describes them; `folder` is its default account's. */
export interface CliHome {
    env: string;
    folder: string | null;
    loginEnv: readonly string[];
}

/* The path inside of one that goes by here (`PathMap`); null for one the environment does not have. */
type ToInside = (path: string) => string | null;

/*
 * What signs a CLI inside in the way Ruimte's accounts sign it in on the machine: each CLI's config folder, in its
 * variable, as its path inside (the default account's folder too, which the machine leaves to the CLI), and the sign-in
 * variables of `started` alone, the CLI this process is. A plain shell or another vendor's CLI gets none of those, since
 * they may be the machine's own keys. A folder no mount shows stays out, so the CLI inside falls back on its own sign-in.
 */
export function signInEnv(
    env: Readonly<Record<string, string | undefined>>,
    homes: readonly CliHome[],
    started: CliHome | null,
    toInside: ToInside
): Record<string, string> {
    const signIn: Record<string, string> = {};

    for (const home of homes) {
        const folder = env[home.env] ?? home.folder;
        const inside = folder === null || folder === undefined || !isAbsolute(folder) ? null : toInside(folder);

        if (inside !== null) {
            signIn[home.env] = inside;
        }
    }
    for (const name of started?.loginEnv ?? []) {
        const value = env[name];

        if (value !== undefined && value !== '') {
            signIn[name] = value;
        }
    }

    return signIn;
}

function requireName(name: string): void {
    if (!NAME.test(name)) {
        throw new Error(`The variable ${JSON.stringify(name)} cannot be set inside an environment: use letters, digits and underscores, and no digit first`);
    }
}

/* The variables as lines `sh` runs with `eval`. A name `sh` cannot set throws, since it would run as part of the script. */
export function exportScript(env: Readonly<Record<string, string>>): string {
    return Object.entries(env)
        .map(([name, value]) => {
            requireName(name);

            return `export ${name}=${shellQuote(value)}\n`;
        })
        .join('');
}

export function stdinLine(env: Readonly<Record<string, string>>): string {
    return `${Buffer.from(exportScript(env)).toString('base64')}\n`;
}

/* A host path inside the environment, by the longest mount that holds it; null for a path no mount shows. */
export function insidePath(path: string, mounts: readonly Mount[]): string | null {
    const best = mountOf(path, mounts);

    if (best === null) {
        return null;
    }

    return best.rest === '' ? best.mount.inside : posix.join(best.mount.inside, ...best.rest.split(sep));
}

/* The mount that shows a path of the machine, the longest that holds it, and what comes after it. */
export function mountOf(path: string, mounts: readonly Mount[]): { mount: Mount; rest: string } | null {
    let best: { mount: Mount; rest: string } | null = null;

    for (const mount of mounts) {
        if (!isWithin(mount.host, path)) {
            continue;
        }

        const rest = relative(mount.host, path);
        if (best === null || mount.host.length > best.mount.host.length) {
            best = { mount, rest };
        }
    }

    return best;
}

/*
 * A POSIX path inside the environment on the machine, by the longest mount that shows it: the reverse of `insidePath`.
 * Null for a path no mount shows, which then stays unknown rather than standing for a folder here it is not.
 */
export function hostPath(path: string, mounts: readonly Mount[]): string | null {
    if (!path.startsWith('/')) {
        return null;
    }

    const normalized = posix.normalize(path);
    let best: { mount: Mount; rest: string } | null = null;

    for (const mount of mounts) {
        const rest = posix.relative(mount.inside, normalized);

        if (rest === '..' || rest.startsWith('../') || posix.isAbsolute(rest)) {
            continue;
        }

        if (best === null || mount.inside.length > best.mount.inside.length) {
            best = { mount, rest };
        }
    }

    if (best === null) {
        return null;
    }

    const names = best.rest === '' ? [] : best.rest.split('/');

    // A name with a backslash is one folder inside and two on Windows, where it could climb out of the mount.
    return names.every((name) => isSegment(sep === '\\' ? win32 : posix, name)) ? join(best.mount.host, ...names) : null;
}

/*
 * The file on the machine a path inside names, its links followed, for a path a process inside chose and the machine is to
 * read. Null for one that is not there, or that a link leads out of the mounts.
 */
export function hostFile(path: string, mounts: readonly Mount[]): string | null {
    const host = hostPath(path, mounts);

    if (host === null) {
        return null;
    }

    try {
        const real = realpathSync(host);

        return insidePath(real, mounts) === null ? null : real;
    } catch {
        return null;
    }
}

/* An argument with a host path in it, alone or after `=`, as the environment sees it; anything else as it was. */
export function insideArg(arg: string, toInside: ToInside): string {
    const equals = arg.indexOf('=');
    const [head, path] = equals > 0 && isAbsolute(arg.slice(equals + 1)) ? [arg.slice(0, equals + 1), arg.slice(equals + 1)] : ['', arg];

    if (!isAbsolute(path)) {
        return arg;
    }

    const mapped = toInside(path);

    return mapped === null ? arg : `${head}${mapped}`;
}

// The machine's own: what the user inside has instead, and never a value of the host's.
const HOST_ONLY = new Set([
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'PWD',
    'OLDPWD',
    'TMPDIR',
    'TMP',
    'TEMP',
    'HOSTNAME',
    'XDG_RUNTIME_DIR',
    'SSH_AUTH_SOCK',
    'DISPLAY'
]);
// What a terminal needs to draw, whatever the machine's own environment holds.
const ALWAYS = new Set(['TERM', 'COLORTERM', 'LANG', 'LC_ALL', 'LC_CTYPE']);

/* The variables of a process that starts inside, by who chose them. */
export interface StartVariables {
    // The machine's own and what Ruimte adds: filtered, and a path of the machine mapped.
    base: Readonly<Record<string, string | undefined>>;
    // What a person saved or approved for this start, such as those of a launch: passed on as they are.
    approved?: Readonly<Record<string, string>>;
}

/*
 * What of a start's variables goes inside. Of `base`: what was added or changed on top of the machine's own, and what a
 * terminal needs. A value there that is a host path goes as its path inside, or not at all when no mount shows it: a CLI's
 * config folder under `$RUIMTE_HOME` would otherwise point at a folder that is not there, where the CLI inside has its own.
 * What a person chose wins over all of that and changes in nothing, since `/api` may be no path and a path may be one
 * inside. It cannot take the place of what Ruimte itself hands over. A name `sh` cannot set refuses the start.
 */
export function insideVariables(
    { base, approved = {} }: StartVariables,
    machine: Readonly<Record<string, string | undefined>>,
    toInside: ToInside
): Record<string, string> {
    const inside: Record<string, string> = {};

    for (const [name, value] of Object.entries(base)) {
        if (value === undefined || HOST_ONLY.has(name) || (!ALWAYS.has(name) && machine[name] === value)) {
            continue;
        }

        const mapped = isAbsolute(value) ? toInside(value) : value;

        if (mapped !== null) {
            inside[name] = mapped;
        }
    }
    for (const [name, value] of Object.entries(approved)) {
        requireName(name);
        if (!(name.startsWith('RUIMTE_') && name in inside)) {
            inside[name] = value;
        }
    }

    return inside;
}
