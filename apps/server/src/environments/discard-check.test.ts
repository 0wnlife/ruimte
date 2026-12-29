import { afterEach, describe, expect, jest, test } from 'bun:test';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import { DiscardCheck, type DiscardHost, type WorktreeWithWork } from './discard-check.ts';
import type { Placement } from './placement.ts';
import type { EnvironmentStatus } from './provider.ts';
import { noWork } from './test-helpers.ts';

const BOX = 'docker/container';

/* A project bound to `environment`, whose placement is there while it is ready. */
interface Bound {
    environment?: string;
    container?: string | null;
    pipe?: string[];
    status?: Partial<EnvironmentStatus>;
    work?: WorktreeWithWork[];
}

function worktree(projectId: string, name: string, work: Partial<WorktreeWithWork> = { changed: 1 }): WorktreeWithWork {
    return {
        path: insideOnlyFrom(projectKey(projectId), ['workspaces', 'app.worktrees', name]),
        changed: 0,
        untracked: 0,
        commits: 0,
        operation: null,
        ...work
    };
}

function check(projects: Record<string, Bound>, overrides: Partial<DiscardHost> = {}): DiscardCheck {
    const of = (projectId: string): Bound => projects[projectId] ?? {};
    const status = (projectId: string): EnvironmentStatus => ({
        projectId,
        environment: of(projectId).environment ?? BOX,
        state: 'running',
        ready: true,
        ...of(projectId).status
    });

    return new DiscardCheck({
        work: noWork({ nameOf: async (projectId) => projectId.toUpperCase(), worktreesWithWork: async (projectId) => of(projectId).work ?? [] }),
        bound: () => Object.keys(projects),
        bindingOf: (projectId) => (projectId in projects ? (of(projectId).environment ?? BOX) : null),
        titleOf: () => 'Docker',
        status: async (projectId) => status(projectId),
        placementOf: (projectId) => {
            const { container = 'boot/mnt:[1]', pipe = [projectId] } = of(projectId);

            return status(projectId).ready ? ({ container, pipe } as unknown as Placement) : undefined;
        },
        execOf: async (projectId) => of(projectId).pipe ?? [projectId],
        remembered: () => [],
        ...overrides
    });
}

afterEach(() => {
    jest.useRealTimers();
});

describe('taking an environment away', () => {
    test('goes on when everything is committed and no agent works, with every project of the container', async () => {
        expect(await check({ one: {}, two: {}, apart: { container: 'boot/mnt:[2]' } }).check('one')).toEqual({
            projectId: 'one',
            environment: BOX,
            together: ['one', 'two']
        });
    });

    test('is refused for work in a worktree, saying which and how much', async () => {
        const work = [worktree('one', 'fix', { changed: 2, untracked: 1 }), worktree('one', 'side', { commits: 1, operation: 'rebase' })];

        await expect(check({ one: { work } }).check('one')).rejects.toMatchObject({
            code: 'environment-holds-work',
            message:
                'Docker cannot be rebuilt or removed now, because work inside would be lost. ONE has the worktrees /workspaces/app.worktrees/fix (2 uncommitted files, 1 new file), /workspaces/app.worktrees/side (1 commit no branch holds, a rebase stopped halfway). Commit the work on a branch and let the agents finish first.'
        });
    });

    test('names a few worktrees and counts the rest', async () => {
        const work = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => worktree('one', name));

        await expect(check({ one: { work } }).check('one')).rejects.toThrow('/e (1 uncommitted file) and 2 more.');
    });

    test('is refused for the work of another project in the container, also one of another provider, and not for one elsewhere', async () => {
        const work = [worktree('two', 'fix')];

        await expect(check({ one: {}, two: { work } }).check('one')).rejects.toThrow('TWO has the worktree /workspaces/app.worktrees/fix');
        await expect(check({ one: {}, two: { work, environment: 'other/box' } }).check('one')).rejects.toThrow('TWO has');
        await expect(check({ one: {}, two: { work, container: 'boot/mnt:[2]', pipe: ['one'] } }).check('one')).rejects.toThrow('TWO has');
        // One that cannot say which container it is may be the same.
        await expect(check({ one: {}, two: { work, container: null } }).check('one')).rejects.toThrow('TWO has');
        expect((await check({ one: {}, two: { work, container: 'boot/mnt:[2]' } }).check('one')).together).toEqual(['one']);
        expect((await check({ one: {}, two: { work, status: { state: 'stopped', ready: false } } }).check('one')).together).toEqual(['one']);
    });

    test('is refused while an agent of any of them is in a turn, asked again right before it runs', async () => {
        const busy = new Set(['two']);
        const work = noWork({ hasAgentInTurn: (projectId) => busy.has(projectId) });
        const discards = check({ one: {}, two: {} }, { work });

        await expect(discards.check('one')).rejects.toMatchObject({
            code: 'environment-holds-work',
            message: expect.stringContaining('two has an agent in the middle of a turn.')
        });

        busy.clear();
        const checked = await discards.check('one');

        discards.refuseAgents(checked);
        busy.add('two');
        expect(() => discards.refuseAgents(checked)).toThrow('middle of a turn');
    });

    test('is refused with the reason when nobody can look', async () => {
        const unchecked = (reason: string) => ({ code: 'environment-unchecked', message: expect.stringContaining(reason) });
        const failing = noWork({ worktreesWithWork: () => Promise.reject(new Error('git is gone')) });

        await expect(check({ one: { status: { state: 'stopped', ready: false } } }).check('one')).rejects.toMatchObject(unchecked('Start it first.'));
        await expect(check({ one: { status: { state: 'failed', ready: false, detail: 'no sh' } } }).check('one')).rejects.toMatchObject(unchecked('no sh'));
        await expect(check({ one: {} }, { work: failing }).check('one')).rejects.toMatchObject(unchecked('git is gone'));
    });

    test('is refused when git does not answer within a few seconds', async () => {
        jest.useFakeTimers();
        const checking = check({ one: {} }, { work: noWork({ worktreesWithWork: () => new Promise(() => undefined) }) }).check('one');
        const refused = expect(checking).rejects.toMatchObject({ code: 'environment-unchecked', message: expect.stringContaining('within 10 seconds') });

        jest.advanceTimersByTime(10_000);
        await refused;
    });

    test('is refused for another project that is not ready only when it may be in there with something to lose', async () => {
        const failed = { state: 'failed', ready: false, detail: 'no sh' } as const;
        const remembered = () => [{ projectId: 'two', environment: BOX, repository: '/app', paths: [worktree('two', 'fix').path], more: false }];

        expect((await check({ one: {}, two: { status: failed } }).check('one')).together).toEqual(['one']);
        expect((await check({ one: {}, two: { status: failed, environment: 'other/box' } }, { remembered }).check('one')).together).toEqual(['one']);
        await expect(check({ one: {}, two: { status: failed } }, { remembered }).check('one')).rejects.toThrow('TWO may run in it too');
        await expect(check({ one: {}, two: { status: failed, pipe: ['one'] } }).check('one')).rejects.toThrow('TWO may run in it too');
    });

    test('is refused for worktrees a project left in this container before it went elsewhere', async () => {
        const left = { projectId: 'gone', environment: BOX, repository: '/app', paths: [worktree('gone', 'fix').path], more: false };
        const execOf = (same: boolean) => async (projectId: string) => (same ? ['one'] : [projectId]);

        await expect(check({ one: {} }, { remembered: () => [left], execOf: execOf(true) }).check('one')).rejects.toMatchObject({
            code: 'environment-unchecked',
            message: expect.stringContaining('GONE left worktrees in it and runs elsewhere now: /workspaces/app.worktrees/fix.')
        });
        expect((await check({ one: {} }, { remembered: () => [left], execOf: execOf(false) }).check('one')).together).toEqual(['one']);
    });
});
