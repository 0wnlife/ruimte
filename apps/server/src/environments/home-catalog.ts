import { isAbsolute, join } from 'node:path';
import { gitNotes, sshNotes, type SettingsReader } from './home-notes.ts';

/*
 * What of a person's home folder Ruimte offers to copy into an environment, beside the agent accounts. Only the daemon knows
 * this list: an extension gets the paths of what is on and copies them. Nothing here is a cache, a history or a log.
 */

/* `usual` is what is on by default; `tools`, `shell` and `cloud` are off. The client says for each group what a person should know. */
export type HomeGroup = 'usual' | 'tools' | 'shell' | 'cloud';

export interface HomePath {
    /* On this machine. */
    host: string;
    /* In the home folder inside, with `/`: a Windows folder such as `%APPDATA%` has its Linux place there. */
    at: string;
    /* What stays out, relative to `host`, with `/`. */
    skip: readonly string[];
}

/* A settings file of an item that is read for what will not work inside, and what reads it. */
export interface HomeSettings {
    file: string;
    notes: SettingsReader;
}

export interface HomeItem {
    id: string;
    group: HomeGroup;
    paths: readonly HomePath[];
    settings: readonly HomeSettings[];
}

export interface HomeBase {
    home: string;
    env: Readonly<Record<string, string | undefined>>;
    platform: string;
}

export function homeCatalog({ home, env, platform }: HomeBase): HomeItem[] {
    const windows = platform === 'win32';
    const absolute = (value: string | undefined): string | null => (value !== undefined && isAbsolute(value) ? value : null);
    const config = absolute(env.XDG_CONFIG_HOME) ?? join(home, '.config');
    const roaming = absolute(env.APPDATA) ?? join(home, 'AppData', 'Roaming');
    const local = absolute(env.LOCALAPPDATA) ?? join(home, 'AppData', 'Local');
    const inHome = (at: string, skip: readonly string[] = []): HomePath => ({ host: join(home, ...at.split('/')), at, skip });
    const inConfig = (name: string, skip: readonly string[] = []): HomePath => ({ host: join(config, ...name.split('/')), at: `.config/${name}`, skip });
    const item = (group: HomeGroup, id: string, ...paths: HomePath[]): HomeItem => ({ id, group, paths, settings: [] });

    return [
        {
            ...item('usual', 'git', inHome('.gitconfig'), inConfig('git'), inHome('.git-credentials')),
            settings: [
                { file: join(home, '.gitconfig'), notes: gitNotes },
                { file: join(config, 'git', 'config'), notes: gitNotes }
            ]
        },
        item('usual', 'gh', windows ? { host: join(roaming, 'GitHub CLI'), at: '.config/gh', skip: [] } : inConfig('gh')),
        // Who may sign in to this machine says nothing about who may sign in inside.
        { ...item('usual', 'ssh', inHome('.ssh', ['authorized_keys', 'agent'])), settings: [{ file: join(home, '.ssh', 'config'), notes: sshNotes }] },

        item('tools', 'netrc', inHome('.netrc')),
        item('tools', 'npm', inHome('.npmrc')),
        item('tools', 'cargo', inHome('.cargo/config.toml'), inHome('.cargo/config'), inHome('.cargo/credentials.toml'), inHome('.cargo/credentials')),
        item(
            'tools',
            'composer',
            ...(windows
                ? ['auth.json', 'config.json'].map((name) => ({ host: join(roaming, 'Composer', name), at: `.config/composer/${name}`, skip: [] }))
                : [inConfig('composer/auth.json'), inConfig('composer/config.json'), inHome('.composer/auth.json'), inHome('.composer/config.json')])
        ),
        item(
            'tools',
            'pip',
            ...(windows
                ? [{ host: join(roaming, 'pip', 'pip.ini'), at: '.config/pip/pip.conf', skip: [] }]
                : [
                      inConfig('pip/pip.conf'),
                      inHome('.pip/pip.conf'),
                      ...(platform === 'darwin'
                          ? [{ host: join(home, 'Library', 'Application Support', 'pip', 'pip.conf'), at: '.config/pip/pip.conf', skip: [] }]
                          : [])
                  ])
        ),
        item('tools', 'bunfig', inHome('.bunfig.toml')),
        item('tools', 'docker', inHome('.docker/config.json')),
        item(
            'tools',
            'gnupg',
            windows ? { host: join(roaming, 'gnupg'), at: '.gnupg', skip: ['random_seed', 'crls.d'] } : inHome('.gnupg', ['random_seed', 'crls.d'])
        ),

        item('shell', 'vim', inHome('.vimrc')),
        item('shell', 'nvim', windows ? { host: join(local, 'nvim'), at: '.config/nvim', skip: [] } : inConfig('nvim')),
        item('shell', 'tmux', inHome('.tmux.conf'), inConfig('tmux', ['plugins'])),
        item('shell', 'zsh', inHome('.zshenv'), inHome('.zprofile'), inHome('.zshrc')),
        item('shell', 'bash', inHome('.bash_profile'), inHome('.bashrc')),
        item('shell', 'profile', inHome('.profile')),

        item('cloud', 'aws', inHome('.aws', ['cli/cache', 'sso/cache'])),
        item('cloud', 'azure', inHome('.azure', ['logs', 'commands', 'telemetry', 'cliextensions', 'commandIndex.json'])),
        item(
            'cloud',
            'gcloud',
            windows
                ? { host: join(roaming, 'gcloud'), at: '.config/gcloud', skip: ['logs', 'virtenv', 'cache'] }
                : inConfig('gcloud', ['logs', 'virtenv', 'cache'])
        ),
        item('cloud', 'kube', inHome('.kube', ['cache', 'http-cache']))
    ];
}
