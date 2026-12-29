import { expect, test } from 'bun:test';
import { gitNotes, sshNotes } from './home-notes.ts';

const HOME = '/home/me';
const COPIED = ['/home/me/.gitconfig', '/home/me/.config/git', '/home/me/.ssh'].map((host) => ({ host, skip: [] }));

test('names what of the git settings is missing inside, and never a setting that works there', () => {
    const text = [
        '[user]',
        '    name = Someone',
        '    signingkey = 0xABCDEF',
        '[credential]',
        '    helper = osxkeychain',
        '    helper = store --file ~/.git-credentials',
        '[credential "https://github.com"]',
        '    helper = !/opt/homebrew/bin/gh auth git-credential',
        '[include]',
        '    path = .config/git/work',
        '    path = ~/dotfiles/git/shared',
        '[includeIf "gitdir:~/work/"]',
        '    path = "/etc/gitconfig.work"',
        '[core]',
        '    excludesFile = ~/.config/git/ignore',
        '    editor = nvim',
        '[gpg "ssh"]',
        '    program = /Applications/Sign.app/sign',
        '[gpg]',
        '    program = gpg'
    ].join('\n');

    expect(gitNotes(text, HOME, COPIED, HOME)).toEqual([
        { code: 'helper', detail: 'osxkeychain' },
        { code: 'helper', detail: '/opt/homebrew/bin/gh' },
        { code: 'outside', detail: '~/dotfiles/git/shared' },
        { code: 'absolute', detail: '/etc/gitconfig.work' },
        { code: 'absolute', detail: '/Applications/Sign.app/sign' }
    ]);
});

test('names the program of a helper and never a value set in front of it', () => {
    const noteOf = (helper: string) => gitNotes(`[credential]\n    helper = ${helper}`, HOME, COPIED, HOME);

    expect(noteOf('!GH_TOKEN=hidden gh auth git-credential')).toEqual([{ code: 'helper', detail: 'gh' }]);
    expect(noteOf("!'C:/Program Files/GitHub CLI/gh.exe' auth git-credential")).toEqual([{ code: 'helper', detail: 'C:/Program Files/GitHub CLI/gh.exe' }]);
    expect(noteOf('!GH_TOKEN="hid den" gh auth git-credential')).toEqual([{ code: 'command', detail: '' }]);
    expect(noteOf('"!f() { echo password=hidden; }; f"')).toEqual([{ code: 'command', detail: '' }]);
    expect(noteOf('')).toEqual([]);
});

test('names a path in what a copied folder leaves out, unless it goes inside by itself', () => {
    const folder = { host: `${HOME}/.config`, skip: ['keys', 'git/private'] };
    const text = 'Include ~/.config/ssh ~/.config/keys/work ~/.config/git/private';

    expect(sshNotes(text, `${HOME}/.ssh`, [folder], HOME)).toEqual([
        { code: 'outside', detail: '~/.config/keys/work' },
        { code: 'outside', detail: '~/.config/git/private' }
    ]);
    expect(sshNotes(text, `${HOME}/.ssh`, [folder, { host: `${HOME}/.config/keys`, skip: [] }], HOME)).toEqual([
        { code: 'outside', detail: '~/.config/git/private' }
    ]);
});

test('passes over a line longer than any path', () => {
    expect(sshNotes(`IdentityFile /keys/id${' '.repeat(100_000)}x\nIdentityFile = /keys/other`, `${HOME}/.ssh`, COPIED, HOME)).toEqual([
        { code: 'absolute', detail: '/keys/other' }
    ]);
});

test('names what of the ssh settings is missing inside', () => {
    const text = [
        'Include work.conf ~/elsewhere/ssh.conf',
        'Host example',
        '    HostName example.com',
        '    IdentityFile ~/.ssh/id_ed25519',
        '    IdentityFile="/Volumes/keys/id"',
        '    IdentityAgent "~/Library/agent.sock"',
        '    UserKnownHostsFile /dev/null'
    ].join('\n');

    expect(sshNotes(text, '/home/me/.ssh', COPIED, HOME)).toEqual([
        { code: 'outside', detail: '~/elsewhere/ssh.conf' },
        { code: 'absolute', detail: '/Volumes/keys/id' },
        { code: 'outside', detail: '~/Library/agent.sock' }
    ]);
});
