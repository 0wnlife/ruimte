import { expect, test } from 'bun:test';
import { gitNotes, sshNotes } from './home-notes.ts';

const HOME = '/home/me';
const COPIED = ['/home/me/.gitconfig', '/home/me/.config/git', '/home/me/.ssh'];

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
        { code: 'helper', detail: '!/opt/homebrew/bin/gh' },
        { code: 'outside', detail: '~/dotfiles/git/shared' },
        { code: 'absolute', detail: '/etc/gitconfig.work' },
        { code: 'absolute', detail: '/Applications/Sign.app/sign' }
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
