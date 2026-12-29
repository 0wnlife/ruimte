import { describe, expect, it } from 'bun:test';
import { ProjectFsError } from '../disk/fs-error.ts';
import { hostFs } from '../disk/host-fs.ts';
import type { ProjectFs, SpawnResult } from '../disk/project-fs.ts';
import { BOOT_SCRIPT } from '../environments/boot.ts';
import { locationKey } from '../environments/location.ts';
import type { PlacedStart } from '../environments/place-resolver.ts';
import type { Placement, PlaceLookup } from '../environments/placement.ts';
import { UntrustedFolders } from '../projects/untrusted.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { environmentLanguage, FIND_PROGRAMS_SCRIPT, insideExec } from './inside-exec.ts';
import { catalogPrograms, insideProfile, missingInside, type WantedProgram } from './inside.ts';
import type { LanguageProcessSpec } from './runtime.ts';
import { fakeSpawner, settle } from './test-fakes.ts';

const PLACEMENT: Placement = {
    environment: 'ext/box',
    title: 'Box',
    tty: ['box', 'exec', '-it', 'c1'],
    pipe: ['box', 'exec', '-i', 'c1'],
    joinsArguments: false,
    mounts: [{ host: '/Users/me/.claude', inside: '/ruimte/accounts/claude-1' }],
    path: '/usr/local/bin:/usr/bin:/home/me/.local/bin',
    clis: new Set(),
    sharesSignIn: true,
    holdRelay: () => () => undefined
};

const LOOKUP: PlaceLookup = { kind: 'inside', placement: PLACEMENT, cwd: '/workspaces/app', lives: { hostCwd: '/machine', folders: ['/workspaces/app'] } };

function printed(stdout: string, code = 0): SpawnResult {
    return { code, stdout: new TextEncoder().encode(stdout), stderr: code === 0 ? '' : 'sh: not found' };
}

/* What `FIND_PROGRAMS_SCRIPT` prints when the PATH inside has these programs. */
function placesOf(argv: readonly string[], there: readonly string[]): string {
    return argv
        .slice(5)
        .flatMap((program, at) => (there.includes(program) ? [`${at}\n`] : []))
        .join('');
}

function wanted(server: string, program = server): WantedProgram {
    return { server: server as WantedProgram['server'], program };
}

function rig(lookup: PlaceLookup = LOOKUP) {
    const spawner = fakeSpawner();
    /* What was asked of the process inside, in order, and the answer a stop waits for. */
    const asked: string[] = [];
    const stopped = Promise.withResolvers<'gone'>();
    const fs = new FakeProjectFs({
        spawn: (argv) => printed(placesOf(argv, ['gopls', 'my server']))
    }).seed({ '/workspaces/app/go.mod': 'module app\n' });
    const places: PlacedStart[] = [];
    const deps = {
        place: async (start: PlacedStart) => {
            places.push(start);
            return lookup;
        },
        fsOf: () => fs,
        settled: async () => undefined,
        spawn: spawner.spawn,
        processIn: (_placement: Placement, id: string) => ({
            pidFile: `/tmp/ruimte-${id}.pid`,
            signal: () => undefined,
            stop: ({ graceMs }: { graceMs?: number } = {}) => {
                asked.push(`stop ${graceMs ?? 'default'}`);
                return stopped.promise;
            },
            ended: async () => {
                asked.push('ended');
                return 'gone' as const;
            }
        })
    };
    return { spawner, asked, stopped, fs, places, deps };
}

describe('insideExec', () => {
    it('starts a server through the exec prefix and the boot script, its variables on stdin', async () => {
        const { spawner, deps, places } = rig();
        const exec = await insideExec(deps, 'p1', '/workspaces/app');

        exec.spawn({
            command: 'gopls',
            args: ['serve'],
            cwd: '/workspaces/app',
            env: { GOTOOLCHAIN: 'local', PATH: '/machine/bin', HOME_DIR: '/elsewhere' },
            approvedEnv: { GOPRIVATE: '/api' }
        });
        const [process] = spawner.processes;
        const spec = process!.spec as LanguageProcessSpec;

        expect(places).toEqual([{ owner: { kind: 'project', projectId: 'p1' }, cwd: '/workspaces/app' }]);
        expect(spec.command).toBe('box');
        expect(spec.args.slice(0, 6)).toEqual(['exec', '-i', 'c1', 'sh', '-c', BOOT_SCRIPT]);
        expect(spec.args.slice(6)).toEqual(['ruimte', 'stdin', '/tmp/ruimte-lsp.pid', '/workspaces/app', 'gopls', 'serve']);
        expect(spec.cwd).toBe('/machine');
        const line = Buffer.from(spec.input!.trim(), 'base64').toString('utf8');
        expect(line).toContain("export GOTOOLCHAIN='local'");
        expect(line).toContain("export PATH='/usr/local/bin:/usr/bin:/home/me/.local/bin'");
        // A host path no mount shows stays out, and the machine's PATH never goes in.
        expect(line).not.toContain('/elsewhere');
        expect(line).not.toContain('/machine/bin');
        // What a person saved for it is theirs, also when it looks like a path of the machine.
        expect(line).toContain("export GOPRIVATE='/api'");
    });

    it('lets a PATH a person saved win over the login PATH inside', async () => {
        const { spawner, deps } = rig();
        const exec = await insideExec(deps, 'p1', '/workspaces/app');

        exec.spawn({ command: 'mine', args: [], cwd: '/workspaces/app', env: {}, approvedEnv: { PATH: '/opt/mine/bin' } });

        expect(Buffer.from(spawner.processes[0]!.spec.input!.trim(), 'base64').toString('utf8')).toBe("export PATH='/opt/mine/bin'\n");
    });

    it('stops the process inside first, and its exec client only once that answered', async () => {
        const { spawner, asked, stopped, deps } = rig();
        const exec = await insideExec(deps, 'p1', '/workspaces/app');
        const child = exec.spawn({ command: 'gopls', args: [], cwd: '/workspaces/app', env: {} });

        child.kill('SIGTERM');
        await settle();
        expect(asked).toEqual(['stop default']);
        expect(spawner.processes[0]!.kills).toEqual([]);

        stopped.resolve('gone');
        await child.exited;
        await settle();
        expect(spawner.processes[0]!.kills).toEqual(['SIGTERM']);
        expect(asked).toEqual(['stop default', 'ended']);
    });

    it('kills the process inside at once when it is told to', async () => {
        const { asked, deps } = rig();
        const exec = await insideExec(deps, 'p1', '/workspaces/app');

        exec.spawn({ command: 'gopls', args: [], cwd: '/workspaces/app', env: {} }).kill('SIGKILL');

        expect(asked).toEqual(['stop 0']);
    });

    it('looks after the process inside when its exec client ended by itself', async () => {
        const { spawner, asked, deps } = rig();
        const exec = await insideExec(deps, 'p1', '/workspaces/app');

        exec.spawn({ command: 'gopls', args: [], cwd: '/workspaces/app', env: {} });
        await spawner.processes[0]!.crash(255);
        await settle();

        expect(asked).toEqual(['ended']);
    });

    it('finds servers on the login PATH inside through the file guest', async () => {
        const { fs, deps } = rig();
        const exec = await insideExec(deps, 'p1', '/workspaces/app');

        expect([...(await exec.find([wanted('zig', 'zls'), wanted('go', 'gopls'), wanted('custom:1', 'my server')]))]).toEqual(['go', 'custom:1']);
        expect(fs.ran[0]!.argv.slice(0, 5)).toEqual(['sh', '-c', FIND_PROGRAMS_SCRIPT, 'ruimte', PLACEMENT.path]);
        expect(fs.ran[0]!.options.cwd).toBe('/workspaces/app');
    });

    it('fails the look when it could not run, which is not the same as finding nothing', async () => {
        const fs = new FakeProjectFs({ spawn: () => printed('', 127) }).seed({ '/workspaces/app/go.mod': '' });
        const exec = await insideExec({ ...rig().deps, fsOf: () => fs }, 'p1', '/workspaces/app');

        await expect(exec.find([wanted('go', 'gopls')])).rejects.toThrow('sh: not found');
    });

    it('counts a SQL server found inside only when its --version says it is that server', async () => {
        const sql = catalogPrograms().find(({ server }) => server === 'sql-native')!;
        // A person named this one themselves, so it is what they say it is.
        const own = wanted('custom:1', 'sql-language-server');
        for (const [version, counted] of [
            ['sql-language-server 0.3.1\n', true],
            ['1.7.1\n', false]
        ] as const) {
            const fs = new FakeProjectFs({
                spawn: (argv) => printed(argv.includes('--version') ? version : placesOf(argv, ['sql-language-server']))
            }).seed({ '/workspaces/app/a.sql': '' });
            const exec = await insideExec({ ...rig().deps, fsOf: () => fs }, 'p1', '/workspaces/app');

            expect([...(await exec.find([sql, own]))]).toEqual(counted ? ['sql-native', 'custom:1'] : ['custom:1']);
            expect(fs.ran).toHaveLength(2);
            expect(fs.ran[1]!.argv.slice(-3)).toEqual([PLACEMENT.path, 'sql-language-server', '--version']);
        }
    });

    it('waits for the files of a linked folder, which open beside its environment', async () => {
        const { deps, fs } = rig();
        let opened = false;
        const exec = insideExec(
            {
                ...deps,
                fsOf: () => {
                    if (!opened) {
                        throw new Error('The files inside Box are being opened');
                    }

                    return fs;
                },
                settled: async () => {
                    opened = true;
                }
            },
            'p1',
            '/workspaces/app'
        );

        expect((await exec).title).toBe('Box');
    });

    it('runs nothing on this machine for a project that was unlinked meanwhile', async () => {
        const { deps, spawner } = rig();

        await expect(insideExec({ ...deps, fsOf: () => hostFs }, 'p1', '/workspaces/app')).rejects.toThrow('no longer runs inside an environment');
        expect(spawner.processes).toEqual([]);
    });

    it('refuses with the reason while the environment is not ready', async () => {
        const { deps } = rig({ kind: 'blocked', reason: 'Box is stopped' });

        await expect(insideExec(deps, 'p1', '/workspaces/app')).rejects.toThrow('Box is stopped');
    });
});

describe('whether a path inside came from another machine', () => {
    const BOX = { environment: 'dev', instance: 'box' };
    const SENT = '/workspaces/sent';
    const LINK = '/workspaces/app/shortcut';

    function judgeOver(fs: FakeProjectFs, fsOf: () => ProjectFs = () => fs): (path: string) => Promise<boolean> {
        const untrusted = new UntrustedFolders({
            lineage: { peerOf: () => null, startedBy: () => null, forkedFrom: () => null },
            folders: () => [{ path: SENT, place: locationKey(BOX) }],
            cwdOf: () => null,
            homeOf: () => null
        });
        const language = environmentLanguage({
            ...rig().deps,
            fsOf,
            homeOf: () => ({ key: locationKey(BOX), environment: BOX.environment, title: 'Box', files: 'instance' }),
            agentWorktrees: async () => null,
            untrusted,
            onChange: () => () => undefined
        });

        return (path) => language.untrusted('p1', path);
    }

    function filesWithLink(): FakeProjectFs {
        const fs = new FakeProjectFs({ place: placeInside(BOX) }).seed({ [`${SENT}/a.ts`]: '', '/workspaces/app/a.ts': '' });
        const realpath = fs.realpath.bind(fs);
        fs.realpath = async (path) => (path === LINK ? SENT : await realpath(path));

        return fs;
    }

    it('is judged by where its links lead', async () => {
        const judge = judgeOver(filesWithLink());

        expect(await judge('/workspaces/app')).toBe(false);
        expect(await judge(LINK)).toBe(true);
    });

    it('counts as such when nothing says where it leads', async () => {
        const fs = filesWithLink();
        const judge = judgeOver(fs);
        fs.realpath = async () => {
            throw new ProjectFsError('timeout', 'no answer');
        };

        expect(await judge('/workspaces/app')).toBe(true);
    });

    it('is judged as it is written while the environment is not ready, where nothing starts', async () => {
        const judge = judgeOver(filesWithLink(), () => {
            throw new Error('Box is stopped');
        });

        expect(await judge('/workspaces/app')).toBe(false);
        expect(await judge(SENT)).toBe(true);
    });
});

describe('insideProfile', () => {
    it('runs one process by name with nothing of the machine', () => {
        const typescript = insideProfile('typescript')!;
        const rust = insideProfile('rust')!;
        const inside = { storagePath: '/home/dev/.cache/ruimte/php-language-server', stubsPath: '/home/dev/.cache/ruimte/php-stubs/0123456789abcdef' };
        const php = insideProfile('php-native', () => inside)!;
        const context = { installDirectory: '/machine/install', projectFolder: '/workspaces/app', typescriptLib: '', typescriptExecutable: '' };

        expect(typescript.components.map((component) => component.command)).toEqual(['tsgo']);
        expect(rust.components[0]!.env?.PATH).toBeUndefined();
        expect(rust.runsBuildCode?.off).toBeDefined();
        expect(JSON.stringify(php.components[0]!.initializationOptions(context))).not.toContain('/machine');
        expect(insideProfile('vue')).toBeNull();
        // A schema snapshot is a file of the machine; inside, the dialect and every file's choice stay without it.
        const sql = {
            sql: {
                dialect: 'mysql',
                schema: '/machine/snapshots/a.json',
                overrides: [{ path: '/workspaces/app/q.sql', dialect: 'sqlite', schema: '/machine/b.json' }]
            },
            unbound: []
        };
        const sqlNative = insideProfile('sql-native')!.components[0]!;
        expect(sqlNative.initializationOptions({ ...context, sql })).toEqual({
            sqlLanguageServer: { dialect: 'mysql', overrides: [{ path: '/workspaces/app/q.sql', dialect: 'sqlite' }] }
        });
        expect(JSON.stringify(sqlNative.settings!({ ...context, sql }))).not.toContain('/machine');
        // PHP gets every option it gets on the machine, its paths those inside.
        expect(php.components[0]!.initializationOptions({ ...context, sql })).toEqual({
            ...inside,
            sql: { dialect: 'mysql', overrides: [{ path: '/workspaces/app/q.sql', dialect: 'sqlite' }] }
        });
        // Without stubs inside it would fetch them, so it does not start.
        expect(() => insideProfile('php-native', () => null)!.components[0]!.initializationOptions(context)).toThrow('stubs are not inside');
        expect(JSON.stringify(php.components[0]!.settings!({ ...context, sql }))).not.toContain('/machine');
        expect(missingInside('rust', 'Box')).toBe(
            'rust-analyzer is not installed in Box. rustup component add rust-analyzer. Ruimte looks for it again each time the language servers of the project are shown'
        );
    });
});
