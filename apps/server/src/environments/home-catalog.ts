import { isAbsolute, join } from 'node:path';

/*
 * What of a person's home folder Ruimte offers to copy into an environment, beside the agent accounts. Only the daemon knows
 * this list: an extension gets the paths of what is on and copies them. Nothing here is a cache, a history or a log.
 */

/* `usual` is on by default; `tools`, `shell` and `cloud` are off. The client says for each group what a person should know. */
export type HomeGroup = 'usual' | 'tools' | 'shell' | 'cloud';

/* The ids of the group that is on by default. */
export const USUAL_ITEMS: ReadonlySet<string> = new Set(['git', 'gh', 'ssh']);

export interface HomePath {
    /* On this machine. */
    host: string;
    /* In the home folder inside, with `/`: a Windows folder such as `%APPDATA%` has its Linux place there. */
    at: string;
    /* What stays out, relative to `host`, with `/`. */
    skip: readonly string[];
}

export interface HomeItem {
    id: string;
    group: HomeGroup;
    paths: readonly HomePath[];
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
    const item = (group: HomeGroup, id: string, ...paths: HomePath[]): HomeItem => ({ id, group, paths });

    return [
        item('usual', 'git', inHome('.gitconfig'), inConfig('git'), inHome('.git-credentials')),
        item('usual', 'gh', windows ? { host: join(roaming, 'GitHub CLI'), at: '.config/gh', skip: [] } : inConfig('gh')),
        // Who may sign in to this machine says nothing about who may sign in inside.
        item('usual', 'ssh', inHome('.ssh', ['authorized_keys', 'agent'])),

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
