/*
 * What Ruimte takes over from the configuration of a repository it does not trust, and what it leaves out. An allow-list,
 * since git gains settings that name a command: one nobody knows here is left out rather than run.
 */

/* One setting as `git config --list -z --show-scope` prints it; a null value is a setting without `=`, which git reads as true. */
export interface ConfigEntry {
    scope: string;
    key: string;
    value: string | null;
}

/* What a setting that names a command is needed for, so an action refuses only over what it would reach. */
export type CommandUse = 'content' | 'merge' | 'network' | 'sign';

interface NamedCommand {
    use: CommandUse;
    /* What the repository does, as the end of "This repository ...". */
    says: string;
}

const CORE = [
    'abbrev',
    'attributesfile',
    'autocrlf',
    'bigfilethreshold',
    'checkstat',
    'commentchar',
    'commentstring',
    'commitgraph',
    'compression',
    'eol',
    'excludesfile',
    'filemode',
    'fscache',
    'hidedotfiles',
    'ignorecase',
    'logallrefupdates',
    'longpaths',
    'loosecompression',
    'multipackindex',
    'notesref',
    'precomposeunicode',
    'preloadindex',
    'protecthfs',
    'protectntfs',
    'quotepath',
    'repositoryformatversion',
    'safecrlf',
    'sharedrepository',
    'sparsecheckout',
    'sparsecheckoutcone',
    'splitindex',
    'symlinks',
    'trustctime',
    'untrackedcache',
    'warnambiguousrefs',
    'whitespace'
];

const DIFF = [
    'algorithm',
    'colormoved',
    'colormovedws',
    'context',
    'indentheuristic',
    'interhunkcontext',
    'mnemonicprefix',
    'noprefix',
    'orderfile',
    'relative',
    'renamelimit',
    'renames',
    'suppressblankempty',
    'wserrorhighlight'
];

/* The variables of `section.variable` that name no command. */
const PLAIN: Record<string, ReadonlySet<string> | 'all'> = {
    advice: 'all',
    apply: new Set(['ignorewhitespace', 'whitespace']),
    author: 'all',
    blame: 'all',
    branch: new Set(['autosetupmerge', 'autosetuprebase', 'sort']),
    checkout: new Set(['defaultremote', 'guess', 'thresholdforparallelism', 'workers']),
    commit: new Set(['cleanup', 'gpgsign', 'status', 'verbose']),
    committer: 'all',
    core: new Set(CORE),
    credential: new Set(['usehttppath', 'username']),
    diff: new Set(DIFF),
    extensions: 'all',
    feature: 'all',
    fetch: new Set(['all', 'fsckobjects', 'negotiationalgorithm', 'output', 'parallel', 'prune', 'prunetags', 'unpacklimit', 'writecommitgraph']),
    gpg: new Set(['format', 'mintrustlevel']),
    http: 'all',
    i18n: 'all',
    index: 'all',
    log: 'all',
    merge: new Set([
        'autostash',
        'branchdesc',
        'conflictstyle',
        'directoryrenames',
        'ff',
        'log',
        'renamelimit',
        'renames',
        'renormalize',
        'stat',
        'suppressdest',
        'verifysignatures'
    ]),
    pack: new Set(['threads', 'usebitmaps', 'usesparse', 'window']),
    pull: new Set(['ff', 'rebase']),
    push: new Set(['autosetupremote', 'default', 'followtags', 'gpgsign', 'useforceifincludes']),
    rebase: new Set(['abbreviatecommands', 'autosquash', 'autostash', 'backend', 'forkpoint', 'missingcommitscheck', 'rebasemerges', 'stat', 'updaterefs']),
    remote: new Set(['pushdefault']),
    rerere: 'all',
    sparse: 'all',
    ssh: new Set(['variant']),
    stash: 'all',
    status: 'all',
    tag: new Set(['forcesignannotated', 'gpgsign', 'sort']),
    transfer: new Set(['fsckobjects', 'hiderefs', 'unpacklimit']),
    user: 'all'
};

/* The variables of `section.<name>.variable` that name no command. */
const NAMED: Record<string, ReadonlySet<string> | 'all'> = {
    branch: new Set(['description', 'merge', 'pushremote', 'rebase', 'remote']),
    credential: new Set(['usehttppath', 'username']),
    gpg: new Set(['allowedsignersfile', 'revocationfile']),
    http: 'all',
    remote: new Set([
        'fetch',
        'followremotehead',
        'mirror',
        'partialclonefilter',
        'promisor',
        'proxy',
        'proxyauthmethod',
        'prune',
        'prunetags',
        'push',
        'pushurl',
        'skipdefaultupdate',
        'skipfetchall',
        'tagopt',
        'url'
    ]),
    url: new Set(['insteadof', 'pushinsteadof'])
};

// What the sections taken whole hold beside plain settings: these write a file, run git in a submodule or name another settings file.
const LEFT_OUT = new Set(['http.cookiefile', 'http.savecookies', 'status.submodulesummary', 'extensions.worktreeconfig']);

// The merge options of a branch that name no strategy, which would be a program of its own.
const PLAIN_MERGE_OPTIONS = /^\s*(?:--(?:no-)?(?:ff|ff-only|commit|stat|squash|log|autostash|signoff)(?:\s+|$))*$/;

interface KeyParts {
    section: string;
    name: string | null;
    variable: string;
}

/* Git prints the section and the variable in lower case and the name between them as it was written, dots included. */
function partsOf(key: string): KeyParts {
    const first = key.indexOf('.');
    const last = key.lastIndexOf('.');

    return {
        section: key.slice(0, first).toLowerCase(),
        name: first === last ? null : key.slice(first + 1, last),
        variable: key.slice(last + 1).toLowerCase()
    };
}

/* Whether a setting comes from a file of the repository's, one it includes counted too. */
export function isOfRepository(entry: ConfigEntry): boolean {
    return entry.scope === 'local' || entry.scope === 'worktree';
}

/* The settings `git config --list -z --show-scope` printed. */
export function parseConfig(output: string): ConfigEntry[] {
    const fields = output.split('\0');
    const entries: ConfigEntry[] = [];

    for (let i = 0; i + 1 < fields.length; i += 2) {
        const setting = fields[i + 1]!;
        const newline = setting.indexOf('\n');

        entries.push({
            scope: fields[i]!,
            key: newline === -1 ? setting : setting.slice(0, newline),
            value: newline === -1 ? null : setting.slice(newline + 1)
        });
    }

    return entries;
}

/* Whether a setting of a repository can be handed to git without git running what the repository names. */
export function namesNoCommand({ key, value }: Pick<ConfigEntry, 'key' | 'value'>): boolean {
    const { section, name, variable } = partsOf(key);

    if (LEFT_OUT.has(`${section}.${variable}`)) {
        return false;
    }

    if (section === 'branch' && variable === 'mergeoptions') {
        return PLAIN_MERGE_OPTIONS.test(value ?? '');
    }

    const known = (name === null ? PLAIN : NAMED)[section];

    return known === 'all' || known?.has(variable) === true;
}

// Git takes no other escape in the name of a section, where a tab stands as it is.
function quotedName(name: string): string {
    return `"${name.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function quoted(text: string): string {
    return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\t', '\\t')}"`;
}

/* A settings file of git's with what `namesNoCommand` lets through, `bare` as Ruimte found the repository. */
export function safeConfig(entries: readonly ConfigEntry[], bare: boolean): string {
    const lines = ['[core]', `\tbare = ${bare}`];

    for (const entry of entries) {
        if (!isOfRepository(entry) || !namesNoCommand(entry)) {
            continue;
        }

        const { section, name, variable } = partsOf(entry.key);

        lines.push(name === null ? `[${section}]` : `[${section} ${quotedName(name)}]`);
        lines.push(entry.value === null ? `\t${variable}` : `\t${variable} = ${quoted(entry.value)}`);
    }

    return `${lines.join('\n')}\n`;
}

/* An address that git hands to a program named in it (`ext::sh -c ...`) or to a helper of that name. */
function namesHelper(url: string): boolean {
    return /^[^/:]+::/.test(url);
}

function namedCommand({ key, value }: ConfigEntry): NamedCommand | null {
    const { section, name, variable } = partsOf(key);
    const text = value ?? '';

    if (section === 'url' && name !== null && namesHelper(name)) {
        return { use: 'network', says: `rewrites an address to one that names a command (${key})` };
    }

    // An empty value takes back what an earlier file set, and names nothing.
    if (text === '') {
        return null;
    }

    switch (section) {
        case 'filter':
            return ['clean', 'smudge', 'process'].includes(variable) ? { use: 'content', says: `runs a filter over its files (${key})` } : null;
        case 'merge':
            return name !== null && variable === 'driver' ? { use: 'merge', says: `runs a merge driver of its own (${key})` } : null;
        case 'branch':
            return variable === 'mergeoptions' && !namesNoCommand({ key, value })
                ? { use: 'merge', says: `sets merge options Ruimte cannot judge (${key})` }
                : null;
        case 'pull':
            return variable === 'twohead' || variable === 'octopus' ? { use: 'merge', says: `names a merge strategy of its own (${key})` } : null;
        case 'core':
            return ['sshcommand', 'gitproxy', 'askpass'].includes(variable) ? { use: 'network', says: `names a command to reach its remote (${key})` } : null;
        case 'credential':
            return variable === 'helper' ? { use: 'network', says: `names a command that signs in (${key})` } : null;
        case 'remote':
            if (['uploadpack', 'receivepack', 'vcs'].includes(variable)) {
                return { use: 'network', says: `names a command for its remote (${key})` };
            }

            return ['url', 'pushurl'].includes(variable) && namesHelper(text)
                ? { use: 'network', says: `has a remote whose address names a command (${key})` }
                : null;
        case 'gpg':
            return variable === 'program' || variable === 'defaultkeycommand' ? { use: 'sign', says: `names a command that signs (${key})` } : null;
        default:
            return null;
    }
}

/*
 * The commands the repository's own settings name for these uses, as the reason of a refusal. One the person set the same
 * for every repository is theirs, such as Git LFS after `git lfs install --local`, and runs from their settings.
 */
export function commandsNamed(entries: readonly ConfigEntry[], uses: ReadonlySet<CommandUse>): string[] {
    const own = new Set(entries.filter((entry) => !isOfRepository(entry)).map((entry) => `${entry.key}\0${entry.value}`));

    return entries.flatMap((entry) => {
        const command = isOfRepository(entry) && !own.has(`${entry.key}\0${entry.value}`) ? namedCommand(entry) : null;

        return command !== null && uses.has(command.use) ? [command.says] : [];
    });
}

/* The last value of a boolean setting, wherever it is set. */
export function isOn(entries: readonly ConfigEntry[], key: string): boolean {
    const last = entries.findLast((entry) => entry.key === key);

    return last !== undefined && !['false', 'no', 'off', '0', ''].includes((last.value ?? 'true').toLowerCase());
}
