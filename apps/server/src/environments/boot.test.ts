import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootArgs, exportScript, hostFile, hostPath, insideArg, insidePath, insideVariables, preparedOf, shareInside, signInEnv, stdinLine } from './boot.ts';

const MOUNTS = [
    { host: '/home/person/app', inside: '/workspaces/app' },
    { host: '/home/person/app/vendor', inside: '/opt/vendor' }
];

function toInside(path: string): string | null {
    return insidePath(path, MOUNTS);
}

describe('paths inside', () => {
    test('go by the longest mount that holds them', () => {
        expect(insidePath('/home/person/app', MOUNTS)).toBe('/workspaces/app');
        expect(insidePath('/home/person/app/src/index.ts', MOUNTS)).toBe('/workspaces/app/src/index.ts');
        expect(insidePath('/home/person/app/vendor/lib', MOUNTS)).toBe('/opt/vendor/lib');
    });

    test('take a folder whose name only starts with two dots as inside', () => {
        expect(insidePath('/home/person/app/..cache/x', MOUNTS)).toBe('/workspaces/app/..cache/x');
    });

    test('are null where no mount shows them, a sibling with the same prefix included', () => {
        expect(insidePath('/home/person/other', MOUNTS)).toBeNull();
        expect(insidePath('/home/person/app-old', MOUNTS)).toBeNull();
    });

    test('map back to the machine by the longest mount that shows them', () => {
        expect(hostPath('/workspaces/app', MOUNTS)).toBe('/home/person/app');
        expect(hostPath('/workspaces/app/src/', MOUNTS)).toBe('/home/person/app/src');
        expect(hostPath('/opt/vendor/lib', MOUNTS)).toBe('/home/person/app/vendor/lib');
        expect(hostPath('/workspaces/app/..cache/x', MOUNTS)).toBe('/home/person/app/..cache/x');
        expect(hostPath('/workspaces/app/sub/../src', MOUNTS)).toBe('/home/person/app/src');
        expect(hostPath('/workspaces/app/nested', [...MOUNTS, { host: '/data/nested', inside: '/workspaces/app/nested' }])).toBe('/data/nested');
    });

    test('are null on the machine where no mount shows them, or for no absolute path', () => {
        expect(hostPath('/workspaces/app-old', MOUNTS)).toBeNull();
        expect(hostPath('/workspaces/app/../other', MOUNTS)).toBeNull();
        expect(hostPath('/root', MOUNTS)).toBeNull();
        expect(hostPath('workspaces/app', MOUNTS)).toBeNull();
        expect(hostPath('/workspaces/app', [])).toBeNull();
    });

    test('change an argument only where it is a mounted path, alone or after =', () => {
        expect(insideArg('/home/person/app/a.md', toInside)).toBe('/workspaces/app/a.md');
        expect(insideArg('--add-dir=/home/person/app/docs', toInside)).toBe('--add-dir=/workspaces/app/docs');
        expect(insideArg('--model=sonnet', toInside)).toBe('--model=sonnet');
        expect(insideArg('/etc/hosts', toInside)).toBe('/etc/hosts');
    });
});

describe('variables inside', () => {
    const machine = { PATH: '/usr/bin', HOME: '/home/person', LANG: 'en_US.UTF-8', EDITOR: 'vim' };

    test('carry what a launch added, never the host-only ones or what the machine already has', () => {
        const env = { ...machine, PATH: '/opt/bin', HOME: '/root', RUIMTE_HOOK_TOKEN: 'secret', TERM: 'xterm-256color' };

        expect(insideVariables({ base: env }, machine, toInside)).toEqual({ LANG: 'en_US.UTF-8', RUIMTE_HOOK_TOKEN: 'secret', TERM: 'xterm-256color' });
    });

    test('carry a host path as its path inside, and drop one no mount shows', () => {
        const env = { NOTES: '/home/person/app/notes', CLAUDE_CONFIG_DIR: '/home/person/.ruimte/accounts/claude/work' };

        expect(insideVariables({ base: env }, {}, toInside)).toEqual({ NOTES: '/workspaces/app/notes' });
    });

    test('carry what a person approved as it is, a path no mount shows and a value the machine has too', () => {
        const approved = { API_PREFIX: '/api', NOTES: '/home/person/app/notes', EDITOR: 'vim', PATH: '/opt/tool/bin' };

        expect(insideVariables({ base: { ...machine, NOTES: 'other' }, approved }, machine, toInside)).toEqual({ LANG: 'en_US.UTF-8', ...approved });
    });

    test('never let an approved one take the place of what Ruimte hands over', () => {
        const approved = { RUIMTE_HOOK_TOKEN: 'mine', RUIMTE_STAGE: 'test' };

        expect(insideVariables({ base: { RUIMTE_HOOK_TOKEN: 'secret' }, approved }, {}, toInside)).toEqual({
            RUIMTE_HOOK_TOKEN: 'secret',
            RUIMTE_STAGE: 'test'
        });
    });

    test('refuse a start with an approved name sh cannot set, and say which', () => {
        expect(() => insideVariables({ base: {}, approved: { 'my-name': 'x' } }, {}, toInside)).toThrow('"my-name"');
    });

    test('quote every value for sh, and never put a name in the script that sh would run', () => {
        expect(exportScript({ A: "it's $HOME" })).toBe("export A='it'\\''s $HOME'\n");
        expect(() => exportScript({ 'A=1; rm -rf x; B': 'x' })).toThrow('cannot be set');
    });

    test('go over stdin as one base64 line', () => {
        const line = stdinLine({ A: 'b' });

        expect(line.endsWith('\n')).toBe(true);
        expect(Buffer.from(line.trim(), 'base64').toString()).toBe("export A='b'\n");
    });
});

test('the boot arguments name the mode, the pid file, the folder and what runs', () => {
    expect(bootArgs('stdin', '/tmp/p', '/w', { kind: 'argv', argv: ['claude', '-p'] }).slice(3)).toEqual(['ruimte', 'stdin', '/tmp/p', '/w', 'claude', '-p']);
    expect(bootArgs({ file: '/tmp/e' }, '/tmp/p', '/w', { kind: 'shell' }).slice(3)).toEqual(['ruimte', 'file:/tmp/e', '/tmp/p', '/w']);
    expect(bootArgs({ file: '/tmp/e' }, '/tmp/p', '/w', { kind: 'shell-command', command: 'make' }).slice(7)).toEqual(['--shell-command', 'make']);
});

describe('signInEnv', () => {
    const homes = [{ env: 'CLAUDE_CONFIG_DIR', folder: '/Users/bas/.claude', loginEnv: ['ANTHROPIC_API_KEY'] }];
    const claude = homes[0]!;
    const shown = (path: string): string | null => insidePath(path, [{ host: '/Users/bas/.claude', inside: '/Users/bas/.claude' }]);

    test("points the CLI at the default account's folder where the machine leaves it to the CLI", () => {
        expect(signInEnv({}, homes, claude, shown)).toEqual({ CLAUDE_CONFIG_DIR: '/Users/bas/.claude' });
    });

    test("takes the launch's account folder and sign-in variables, and leaves out a folder no mount shows", () => {
        expect(signInEnv({ CLAUDE_CONFIG_DIR: '/Users/bas/.ruimte/accounts/work', ANTHROPIC_API_KEY: 'key' }, homes, claude, shown)).toEqual({
            ANTHROPIC_API_KEY: 'key'
        });
        expect(signInEnv({ CLAUDE_CONFIG_DIR: '/Users/bas/.claude/work' }, homes, claude, shown)).toEqual({
            CLAUDE_CONFIG_DIR: '/Users/bas/.claude/work'
        });
    });

    test("hands a key to its own CLI alone, never to a plain shell or another vendor's CLI", () => {
        const other = { env: 'CODEX_HOME', folder: null, loginEnv: ['OPENAI_API_KEY'] };
        const env = { ANTHROPIC_API_KEY: 'key', OPENAI_API_KEY: 'other' };

        expect(signInEnv(env, [claude, other], null, shown)).toEqual({ CLAUDE_CONFIG_DIR: '/Users/bas/.claude' });
        expect(signInEnv(env, [claude, other], other, shown)).toEqual({ CLAUDE_CONFIG_DIR: '/Users/bas/.claude', OPENAI_API_KEY: 'other' });
    });
});

describe('preparedOf', () => {
    test('reads the six lines, an older script without the last ones included', () => {
        expect(preparedOf('/home/dev\n curl\n/usr/bin:/home/dev/.local/bin\n claude codex\nboot/net:[4026531840]\nboot/mnt:[4026532000]\n')).toEqual({
            home: '/home/dev',
            missing: ['curl'],
            path: '/usr/bin:/home/dev/.local/bin',
            found: ['claude', 'codex'],
            network: 'boot/net:[4026531840]',
            container: 'boot/mnt:[4026532000]'
        });
        expect(preparedOf('/home/dev\n')).toEqual({ home: '/home/dev', missing: [], path: '', found: [], network: null, container: null });
    });
});

describe('a shared account folder inside', () => {
    test('is a POSIX path of its own, the same at every call, also for a Windows folder', () => {
        const windows = shareInside('claude', 'C:\\Users\\bas\\.ruimte\\accounts\\claude-work');

        expect(windows).toMatch(/^\/ruimte\/accounts\/claude-[0-9a-f]{12}$/);
        expect(shareInside('claude', 'C:\\Users\\bas\\.ruimte\\accounts\\claude-work')).toBe(windows);
        expect(shareInside('claude', '/home/bas/.ruimte/accounts/claude-work')).not.toBe(windows);
        expect(shareInside('Some CLI', '/x')).toMatch(/^\/ruimte\/accounts\/some-cli-[0-9a-f]{12}$/);
    });
});

test('a file inside is read here only by its real path, and only while a mount shows that', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-host-file-')));

    try {
        const shared = join(root, 'shared');
        const mounts = [{ host: shared, inside: '/app' }];
        await mkdir(shared);
        await writeFile(join(shared, 'real.jsonl'), '');
        await writeFile(join(root, 'private'), '');
        await symlink(join(shared, 'real.jsonl'), join(shared, 'link.jsonl'));
        await symlink(join(root, 'private'), join(shared, 'out.jsonl'));

        expect(hostFile('/app/link.jsonl', mounts)).toBe(join(shared, 'real.jsonl'));
        expect(hostFile('/app/out.jsonl', mounts)).toBeNull();
        expect(hostFile('/app/gone.jsonl', mounts)).toBeNull();
        expect(hostFile(join(root, 'private'), mounts)).toBeNull();
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
