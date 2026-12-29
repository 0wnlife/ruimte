import { describe, expect, test } from 'bun:test';
import { ProjectFsError } from '../disk/fs-error.ts';
import { MACHINE_PLACE, type FsPlace } from '../disk/fs-place.ts';
import { projectKey } from '../disk/place-key.ts';
import { FakeProjectFs, type FakeSpawn } from '../testing/fake-project-fs.ts';
import { answer, gitArgs, scriptedGit } from '../testing/scripted-git.ts';
import { GIT } from './bare-repository.ts';
import { currentGit, gitExecutorOn, gitInside, MACHINE_GIT, onGit } from './executor.ts';
import { machineService } from './machine.ts';
import { machineStateIn, repositoryRoot, runGit, streamGit } from './run.ts';

const PLACE: FsPlace = { kind: 'environment', id: projectKey('one'), life: 1 };

/* An environment with the folders the runs start in. */
function insideFs(spawn: FakeSpawn): FakeProjectFs {
    return new FakeProjectFs({ place: PLACE, spawn }).seed({ '/work/app/src/a.ts': 'a' });
}

describe('the place git runs in', () => {
    test('is never guessed', async () => {
        const inside = gitExecutorOn(insideFs(scriptedGit({})));

        expect(() => currentGit()).toThrow('without saying where');
        expect(onGit(inside, () => currentGit())).toBe(inside);
        expect(await onGit(inside, async () => (await Promise.resolve(), currentGit()))).toBe(inside);
        expect(() => currentGit()).toThrow('without saying where');
    });

    test('is the machine for every method of a service handed out as one of the machine', async () => {
        class Service {
            readonly name = 'service';
            place(): boolean {
                return gitInside();
            }
            async later(): Promise<unknown> {
                await Promise.resolve();
                return currentGit();
            }
        }
        const service = machineService(new Service());
        const inside = gitExecutorOn(insideFs(scriptedGit({})));

        expect(service.name).toBe('service');
        expect(service.place()).toBe(false);
        expect(await onGit(inside, () => service.later())).toBe(MACHINE_GIT);
    });
});

describe('git inside an environment', () => {
    test('runs through the port with the arguments, folder, environment and input it was given', async () => {
        const fs = insideFs(scriptedGit({ 'check-ignore': answer('dist/\0') }));
        const result = await onGit(gitExecutorOn(fs), () => runGit(['check-ignore', '-z', '--stdin'], '/work/app', { stdin: 'dist/\0', env: { A: '1' } }));

        expect(result).toEqual({ code: 0, stdout: 'dist/\0', stderr: '' });
        expect(fs.ran).toHaveLength(1);
        expect(fs.ran[0]!.options).toMatchObject({ cwd: '/work/app', stdin: 'dist/\0', env: { A: '1' } });
    });

    test('trusts a folder of the machine shown there, which another user owns, and nothing else about its git changes', async () => {
        const spawn = scriptedGit({ status: answer(), fetch: answer() });
        const bound = new FakeProjectFs({ place: { ...PLACE, kind: 'mounted' }, spawn }).seed({ '/work/app/a.ts': 'a' });
        const living = insideFs(spawn);

        await onGit(gitExecutorOn(bound), () => runGit(['status'], '/work/app', { env: { A: '1' } }));
        await onGit(gitExecutorOn(bound), () => streamGit(['fetch'], '/work/app'));
        await onGit(gitExecutorOn(living), () => runGit(['status'], '/work/app'));

        const trust = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*' };
        expect(bound.ran[0]!.options.env).toEqual({ ...trust, A: '1' });
        expect(bound.ran.at(-1)!.options.env).toMatchObject(trust);
        expect(living.ran[0]!.options.env).not.toHaveProperty('GIT_CONFIG_COUNT');
    });

    test('refuses a folder laid out as a bare repository, as on the machine', async () => {
        const refusal = answer('', 128, "fatal: cannot use bare repository '/work/app/planted' (safe.bareRepository is 'explicit')");
        const fs = insideFs((argv) => (GIT.every((part, index) => argv[index] === part) ? refusal : answer('the planted alias ran')));
        const result = await onGit(gitExecutorOn(fs), () => runGit(['status'], '/work/app'));

        expect(result.code).toBe(128);
        expect(result.stdout).toBe('');
        expect(fs.ran.map(({ argv }) => argv)).toEqual([[...GIT, 'status']]);
    });

    test('has no deadline of its own, since a git that writes is never ended on a clock', async () => {
        const fs = insideFs(scriptedGit({ commit: answer(), 'rev-parse --git-dir': answer('.git\n'), status: answer() }));
        const inside = gitExecutorOn(fs);

        await onGit(inside, () => runGit(['commit', '-m', 'x'], '/work/app'));
        await onGit(inside, () => streamGit(['commit', '-m', 'x'], '/work/app'));
        expect(fs.ran.map(({ options }) => options.timeoutMs)).toEqual([null, null, null]);

        await onGit(inside, () => runGit(['status'], '/work/app', { timeoutMs: 10 }));
        expect(fs.ran.at(-1)!.options.timeoutMs).toBe(10);
    });

    test('reads a git that is not there and one past its deadline as git that failed', async () => {
        const fs = insideFs((argv) => {
            throw new ProjectFsError(argv.includes('slow') ? 'timeout' : 'not-started', 'no');
        });
        const inside = gitExecutorOn(fs);

        expect(await onGit(inside, () => runGit(['status'], '/work'))).toEqual({ code: 128, stdout: '', stderr: 'git could not be started' });
        expect(await onGit(inside, () => runGit(['slow'], '/work', { timeoutMs: 10 }))).toMatchObject({ code: 137, timedOut: true });
    });

    test.each(['ended', 'not-ready', 'too-large', 'outside-root'] as const)(
        'never reads a port that failed with %s as a folder without a repository',
        async (code) => {
            const fs = insideFs(() => {
                throw new ProjectFsError(code, 'the environment said so');
            });
            const inside = gitExecutorOn(fs);

            await expect(onGit(inside, () => repositoryRoot('/work/app'))).rejects.toMatchObject({ code });
            await expect(onGit(inside, () => streamGit(['fetch'], '/work/app'))).rejects.toMatchObject({ code });
        }
    );

    test('answers more than the port keeps by default', async () => {
        const listed = 'a'.repeat(3 * 1024 * 1024);
        const fs = insideFs(scriptedGit({ 'ls-files': answer(listed) }));

        expect((await onGit(gitExecutorOn(fs), () => runGit(['ls-files'], '/work/app'))).stdout).toHaveLength(listed.length);
    });

    test('tells the lines of a long command, with no variable of the machine', async () => {
        const fs = insideFs(scriptedGit({ 'rev-parse --git-dir': answer('.git\n'), push: answer('one\ntwo\n', 1, 'remote: three\r') }));
        const lines: string[] = [];
        const result = await onGit(gitExecutorOn(fs), () => streamGit(['push'], '/work', { onLine: (line) => lines.push(line) }));

        expect(result).toEqual({ code: 1, stdout: 'one\ntwo\n', stderr: 'remote: three\r' });
        expect(lines).toEqual(['one', 'two', 'remote: three']);
        expect(fs.ran.at(-1)!.options.env).toEqual({ GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });
    });

    test('ends a long command inside when a person cancels it', async () => {
        const started = Promise.withResolvers<void>();
        const fs = insideFs((argv, { signal }) => {
            if (gitArgs(argv)[0] !== 'push') {
                return answer('.git\n');
            }
            const ended = Promise.withResolvers<never>();
            signal!.addEventListener('abort', () => ended.reject(new ProjectFsError('canceled', 'canceled')));
            started.resolve();
            return ended.promise;
        });
        let cancel: (() => void) | undefined;
        const running = onGit(gitExecutorOn(fs), () =>
            streamGit(['push'], '/work', {
                onSpawn: (kill) => {
                    cancel = kill;
                }
            })
        );

        await started.promise;
        cancel!();
        expect((await running).code).toBe(143);
    });

    test('kills by force what does not listen to a cancel inside, and never on the machine', async () => {
        const killAfter = async (place: FsPlace): Promise<unknown> => {
            const fs = new FakeProjectFs({ place, spawn: scriptedGit({ 'rev-parse --git-dir': answer('.git\n'), push: answer() }) }).seed({ '/work/a': '' });

            await onGit(gitExecutorOn(fs), () => streamGit(['push'], '/work'));

            return fs.ran.at(-1)!.options.killAfterMs;
        };

        // Undefined leaves it to the port, which kills after a while.
        expect(await killAfter(PLACE)).toBeUndefined();
        expect(await killAfter(MACHINE_PLACE)).toBeNull();
    });

    test('never looks for the state of the machine under a path from inside', async () => {
        const asked: string[] = [];
        const leftOut = machineStateIn({
            stateWithin: async (folder) => {
                asked.push(folder);

                return ['.ruimte-home'];
            }
        });

        expect(await onGit(gitExecutorOn(insideFs(scriptedGit({}))), () => leftOut('/work/app'))).toEqual([]);
        expect(asked).toEqual([]);
        expect(await onGit(MACHINE_GIT, () => leftOut('/work/app'))).toEqual(['.ruimte-home']);
    });

    test('answers paths as git printed them', async () => {
        const fs = insideFs(scriptedGit({ 'rev-parse --show-toplevel': answer('/work/app\n') }));

        expect(await onGit(gitExecutorOn(fs), () => repositoryRoot('/work/app/src'))).toBe('/work/app');
    });
});
