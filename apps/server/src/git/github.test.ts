import { describe, expect, test } from 'bun:test';
import { ProjectFsError } from '../disk/fs-error.ts';
import { projectKey } from '../disk/place-key.ts';
import { FakeProjectFs, type FakeSpawn } from '../testing/fake-project-fs.ts';
import { gitExecutorOn, onGit, onMachine } from './executor.ts';
import { ghError, runGh } from './github.ts';

describe('ghError', () => {
    test('tells a missing gh and a missing login apart', () => {
        expect(ghError({ code: 128, stdout: '', stderr: 'gh could not be started' }).code).toBe('gh-missing');
        expect(ghError({ code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login' }).code).toBe('gh-unauthenticated');
        expect(ghError({ code: 1, stdout: '', stderr: 'boom' }).code).toBe('gh-failed');
    });
});

describe('runGh', () => {
    test('says the folder is missing instead of a gh that cannot start', async () => {
        await expect(onMachine(() => runGh(['--version'], '/definitely/not/a/folder'))).rejects.toMatchObject({ code: 'folder-missing' });
    });
    const inMounted = (spawn: FakeSpawn): Promise<Error> => {
        const fs = new FakeProjectFs({ place: { kind: 'mounted', id: projectKey('bound'), life: 1 }, spawn }).seed({ '/work/app/a.ts': '' });

        return onGit(gitExecutorOn(fs), async () => ghError(await runGh(['api', 'user'], '/work/app')));
    };

    test('says that gh or its sign-in is missing in the environment, not on the machine', async () => {
        const missing = await inMounted(() => Promise.reject(new ProjectFsError('not-started', 'gh is not there')));
        const signedOut = await inMounted(() => ({ code: 4, stdout: new Uint8Array(), stderr: 'To get started with GitHub CLI, please run:  gh auth login' }));

        expect(missing).toMatchObject({ code: 'gh-missing', message: 'The GitHub CLI (gh) is not installed inside the environment of this project.' });
        expect(signedOut).toMatchObject({
            code: 'gh-unauthenticated',
            message: 'gh is not signed in inside the environment of this project. Run `gh auth login` there.'
        });
    });
});
