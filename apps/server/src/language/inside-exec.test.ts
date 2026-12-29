import { describe, expect, it } from 'bun:test';
import type { SpawnResult } from '../disk/project-fs.ts';
import { BOOT_SCRIPT } from '../environments/boot.ts';
import type { Placement, PlaceLookup } from '../environments/environments.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { FIND_PROGRAMS_SCRIPT, insideExec } from './inside-exec.ts';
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
    sharesSignIn: true
};

const LOOKUP: PlaceLookup = { kind: 'inside', placement: PLACEMENT, cwd: '/workspaces/app', hostCwd: '/machine', roots: ['/workspaces/app'] };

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
    const runs: Array<{ command: readonly string[]; cwd: string }> = [];
    const fs = new FakeProjectFs({
        spawn: (argv) => printed(placesOf(argv, ['gopls', 'my server']))
    }).seed({ '/workspaces/app/go.mod': 'module app\n' });
    const places: Array<{ projectId: string; cwd: string }> = [];
    const deps = {
        place: async (place: { projectId: string; cwd: string }) => {
            places.push(place);
            return lookup;
        },
        fsOf: () => fs,
        spawn: spawner.spawn,
        runBriefly: async (command: readonly string[], cwd: string) => {
            runs.push({ command, cwd });
        }
    };
    return { spawner, runs, fs, places, deps };
}

describe('insideExec', () => {
    it('starts a server through the exec prefix and the boot script, its variables on stdin', async () => {
        const { spawner, deps, places } = rig();
        const exec = await insideExec(deps, 'p1', '/workspaces/app');

        exec.spawn({ command: 'gopls', args: ['serve'], cwd: '/workspaces/app', env: { GOTOOLCHAIN: 'local', PATH: '/machine/bin', HOME_DIR: '/elsewhere' } });
        const [process] = spawner.processes;
        const spec = process!.spec as LanguageProcessSpec;

        expect(places).toEqual([{ projectId: 'p1', cwd: '/workspaces/app' }]);
        expect(spec.command).toBe('box');
        expect(spec.args.slice(0, 6)).toEqual(['exec', '-i', 'c1', 'sh', '-c', BOOT_SCRIPT]);
        expect(spec.args.slice(6)).toEqual(['ruimte', 'stdin', expect.stringMatching(/^\/tmp\/ruimte-lsp-/), '/workspaces/app', 'gopls', 'serve']);
        expect(spec.cwd).toBe('/machine');
        const line = Buffer.from(spec.input!.trim(), 'base64').toString('utf8');
        expect(line).toContain("export GOTOOLCHAIN='local'");
        expect(line).toContain("export PATH='/usr/local/bin:/usr/bin:/home/me/.local/bin'");
        // A host path no mount shows stays out, and the machine's PATH never goes in.
        expect(line).not.toContain('/elsewhere');
        expect(line).not.toContain('/machine/bin');
    });

    it('stops the process inside through a second exec, then removes its pid file', async () => {
        const { spawner, runs, deps } = rig();
        const exec = await insideExec(deps, 'p1', '/workspaces/app');
        const child = exec.spawn({ command: 'gopls', args: [], cwd: '/workspaces/app', env: {} });
        const pidFile = spawner.processes[0]!.spec.args[8]!;

        child.kill('SIGTERM');
        await child.exited;
        await settle();

        expect(pidFile).toMatch(/^\/tmp\/ruimte-lsp-[0-9a-f]+\.pid$/);
        expect(runs.map((run) => run.command.slice(0, 5))).toEqual([
            ['box', 'exec', '-i', 'c1', 'sh'],
            ['box', 'exec', '-i', 'c1', 'sh']
        ]);
        expect(runs[0]!.command).toContain('ruimte-stop');
        expect(runs[0]!.command.at(-1)).toBe(pidFile);
        expect(runs[1]!.command).toContain('ruimte-remove');
        expect(runs.every((run) => run.cwd === '/machine')).toBe(true);
    });

    it('finds servers on the login PATH inside through the file guest', async () => {
        const { fs, deps } = rig();
        const exec = await insideExec(deps, 'p1', '/workspaces/app');

        expect([...(await exec.find([wanted('zig', 'zls'), wanted('go', 'gopls'), wanted('custom:1', 'my server')]))]).toEqual(['go', 'custom:1']);
        expect(fs.spawned[0]!.argv.slice(0, 5)).toEqual(['sh', '-c', FIND_PROGRAMS_SCRIPT, 'ruimte', PLACEMENT.path]);
        expect(fs.spawned[0]!.options.cwd).toBe('/workspaces/app');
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
            expect(fs.spawned).toHaveLength(2);
            expect(fs.spawned[1]!.argv.slice(-3)).toEqual([PLACEMENT.path, 'sql-language-server', '--version']);
        }
    });

    it('refuses with the reason while the environment is not ready', async () => {
        const { deps } = rig({ kind: 'blocked', reason: 'Box is stopped' });

        await expect(insideExec(deps, 'p1', '/workspaces/app')).rejects.toThrow('Box is stopped');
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
