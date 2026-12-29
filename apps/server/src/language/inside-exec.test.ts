import { describe, expect, it } from 'bun:test';
import { BOOT_SCRIPT, FIND_CLIS_SCRIPT } from '../environments/boot.ts';
import type { Placement, PlaceLookup } from '../environments/environments.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { insideExec } from './inside-exec.ts';
import { insideProfile, missingInside } from './inside.ts';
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

function rig(lookup: PlaceLookup = LOOKUP) {
    const spawner = fakeSpawner();
    const runs: Array<{ command: readonly string[]; cwd: string }> = [];
    const fs = new FakeProjectFs({
        spawn: (argv) => ({ code: 0, stdout: new TextEncoder().encode(argv.slice(5).includes('gopls') ? ' gopls' : ''), stderr: '' })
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

        expect([...(await exec.find(['gopls', 'zls']))]).toEqual(['gopls']);
        expect(fs.spawned[0]!.argv.slice(0, 5)).toEqual(['sh', '-c', FIND_CLIS_SCRIPT, 'ruimte', PLACEMENT.path]);
        expect(fs.spawned[0]!.options.cwd).toBe('/workspaces/app');
    });

    it('counts a SQL server found inside only when its --version says it is that server', async () => {
        for (const [printed, counted] of [
            ['sql-language-server 0.3.1\n', true],
            ['1.7.1\n', false]
        ] as const) {
            const fs = new FakeProjectFs({
                spawn: (argv) =>
                    argv.includes('--version')
                        ? { code: 0, stdout: new TextEncoder().encode(printed), stderr: '' }
                        : { code: 0, stdout: new TextEncoder().encode(' sql-language-server gopls'), stderr: '' }
            }).seed({ '/workspaces/app/a.sql': '' });
            const exec = await insideExec({ ...rig().deps, fsOf: () => fs }, 'p1', '/workspaces/app');

            expect([...(await exec.find(['sql-language-server', 'gopls']))].sort()).toEqual(counted ? ['gopls', 'sql-language-server'] : ['gopls']);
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
        expect(missingInside('rust', 'Box')).toBe('rust-analyzer is not installed in Box. rustup component add rust-analyzer, then restart it here');
    });
});
