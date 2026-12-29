import { describe, expect, test } from 'bun:test';
import { commandsNamed, namesNoCommand, parseConfig, safeConfig, type ConfigEntry } from './repository-config.ts';

const local = (key: string, value: string | null = 'x'): ConfigEntry => ({ scope: 'local', key, value });

describe('the settings of a repository that name no command', () => {
    test.each([
        'core.fsmonitor',
        'core.sshcommand',
        'core.gitproxy',
        'core.askpass',
        'core.editor',
        'core.pager',
        'core.hookspath',
        'core.alternaterefscommand',
        'core.worktree',
        'sequence.editor',
        'filter.lfs.clean',
        'diff.external',
        'diff.word.textconv',
        'diff.word.command',
        'merge.ours.driver',
        'gpg.program',
        'gpg.ssh.program',
        'gpg.ssh.defaultkeycommand',
        'credential.helper',
        'credential.https://example.com.helper',
        'remote.origin.uploadpack',
        'remote.origin.receivepack',
        'remote.origin.vcs',
        'submodule.inner.update',
        'hook.lint.command',
        'protocol.ext.allow',
        'alias.status',
        'trailer.sign.command',
        'status.submodulesummary',
        'http.https://example.com.savecookies',
        'extensions.worktreeconfig',
        'a.setting.nobody.knows'
    ])('%s stays out', (key) => {
        expect(namesNoCommand(local(key))).toBe(false);
    });

    test('a merge option that may name a strategy stays out', () => {
        expect(namesNoCommand(local('branch.main.mergeoptions', '--no-ff --no-commit'))).toBe(true);
        expect(namesNoCommand(local('branch.main.mergeoptions', '--no-ff --strate=evil'))).toBe(false);
        expect(namesNoCommand(local('branch.main.mergeoptions', '-s evil'))).toBe(false);
    });

    test('the rest is written so that git reads the same back, and only what the repository set', () => {
        const entries = parseConfig(
            [
                'global',
                'user.name\nSomeone',
                'local',
                'core.bare\ntrue',
                'local',
                'remote.a"b\\c.url\nhttps://example.com/x;y#z',
                'local',
                'user.name\nA "quoted" \\ name\n[core]\n\tfsmonitor = evil',
                'worktree',
                'core.sparsecheckout',
                ''
            ].join('\0')
        );

        expect(safeConfig(entries, false)).toBe(
            [
                '[core]',
                '\tbare = false',
                '[remote "a\\"b\\\\c"]',
                '\turl = "https://example.com/x;y#z"',
                '[user]',
                '\tname = "A \\"quoted\\" \\\\ name\\n[core]\\n\\tfsmonitor = evil"',
                '[core]',
                '\tsparsecheckout',
                ''
            ].join('\n')
        );
    });
});

describe('the commands a repository names', () => {
    test('count for what they are used for', () => {
        const entries = [local('filter.x.clean'), local('core.sshcommand'), local('gpg.ssh.program')];

        expect(commandsNamed(entries, new Set(['content']))).toEqual(['runs a filter over its files (filter.x.clean)']);
        expect(commandsNamed(entries, new Set(['network', 'sign']))).toHaveLength(2);
        expect(commandsNamed(entries, new Set(['merge']))).toEqual([]);
    });

    test('one the person set the same for every repository is theirs', () => {
        const own = { scope: 'global', key: 'filter.lfs.clean', value: 'git-lfs clean -- %f' };

        expect(commandsNamed([own, { ...own, scope: 'local' }], new Set(['content']))).toEqual([]);
        expect(commandsNamed([own, local('filter.lfs.clean', 'evil')], new Set(['content']))).toHaveLength(1);
    });

    test('an address that names a helper is a command, also where another one is rewritten to it', () => {
        expect(commandsNamed([local('remote.origin.url', 'ext::sh -c x')], new Set(['network']))).toHaveLength(1);
        expect(commandsNamed([local('url.ext::sh -c x.insteadof', 'https://example.com')], new Set(['network']))).toHaveLength(1);
        expect(commandsNamed([local('remote.origin.url', 'git@example.com:a/b.git')], new Set(['network']))).toEqual([]);
    });
});
