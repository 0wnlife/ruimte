import { afterEach, describe, expect, jest, test } from 'bun:test';
import { ANSWER_TIMEOUT_MS } from '@ruimte/contracts';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import type { StandingInside } from '../disk/standing-inside.ts';
import { DISCARD_LIMITS_MS, DiscardCheck, type DiscardHost, type WorktreeWithWork } from './discard-check.ts';
import { PathMap } from './path-map.ts';
import type { Placement } from './placement.ts';
import type { EnvironmentStatus } from './provider.ts';
import { noWork } from './test-helpers.ts';

const BOX = 'docker/container';
const ONLY_ONE = [{ projectId: 'one', environment: BOX }];

/* A project bound to `environment`, whose placement is there while it is ready. */
interface Bound {
    environment?: string;
    container?: string | null;
    pipe?: string[];
    status?: Partial<EnvironmentStatus>;
    work?: WorktreeWithWork[];
    /* The container it was in when it was last ready. */
    last?: string;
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

function allAre(answer: StandingInside): DiscardHost['standingIn'] {
    return async (_placement, paths) => new Map(paths.map((path) => [path, answer]));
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
        work: noWork({
            nameOf: async (projectId) => projectId.toUpperCase(),
            worktreesInside: async (projectId) => ({ looked: (of(projectId).work ?? []).map(({ path }) => path), withWork: of(projectId).work ?? [] })
        }),
        bound: () => Object.keys(projects),
        bindingOf: (projectId) => (projectId in projects ? (of(projectId).environment ?? BOX) : null),
        titleOf: () => 'Docker',
        status: async (projectId) => status(projectId),
        placementOf: (projectId) => {
            const { container = 'boot/mnt:[1]', pipe = [projectId] } = of(projectId);

            return status(projectId).ready ? ({ container, pipe, paths: new PathMap(projectKey(projectId), []) } as unknown as Placement) : undefined;
        },
        lastContainerOf: (projectId) => of(projectId).last ?? null,
        execOf: async (projectId) => of(projectId).pipe ?? [projectId],
        remembered: () => [],
        standingIn: allAre('gone'),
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
            together: [...ONLY_ONE, { projectId: 'two', environment: BOX }],
            maybe: []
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
        expect((await check({ one: {}, two: { work, container: 'boot/mnt:[2]' } }).check('one')).together).toEqual(ONLY_ONE);
        expect((await check({ one: {}, two: { work, status: { state: 'stopped', ready: false } } }).check('one')).together).toEqual(ONLY_ONE);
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

        discards.confirm(checked);
        busy.add('two');
        expect(() => discards.confirm(checked)).toThrow('middle of a turn');
    });

    test('is refused with the reason when nobody can look', async () => {
        const unchecked = (reason: string) => ({ code: 'environment-unchecked', message: expect.stringContaining(reason) });
        const failing = noWork({ worktreesInside: () => Promise.reject(new Error('git is gone')) });

        await expect(check({ one: { status: { state: 'stopped', ready: false } } }).check('one')).rejects.toMatchObject(unchecked('Start it first.'));
        await expect(check({ one: { status: { state: 'failed', ready: false, detail: 'no sh' } } }).check('one')).rejects.toMatchObject(unchecked('no sh'));
        await expect(check({ one: {} }, { work: failing }).check('one')).rejects.toMatchObject(unchecked('git is gone'));
    });

    test('is refused when git does not answer in time, naming the project it was asked for, and every step fits the wait of a request', async () => {
        jest.useFakeTimers();
        const checking = check({ one: {} }, { work: noWork({ nameOf: async () => 'ONE', worktreesInside: () => new Promise(() => undefined) }) }).check('one');
        const refused = expect(checking).rejects.toMatchObject({
            code: 'environment-unchecked',
            message: expect.stringContaining('git for ONE did not answer within 18 seconds')
        });

        await settled();
        jest.advanceTimersByTime(DISCARD_LIMITS_MS.work);
        await refused;
        expect(DISCARD_LIMITS_MS.own + 2 * DISCARD_LIMITS_MS.other + DISCARD_LIMITS_MS.work + DISCARD_LIMITS_MS.standing).toBeLessThan(ANSWER_TIMEOUT_MS);
    });

    test('goes on past another project whose environment never answers, unless that may be this one, which is named', async () => {
        jest.useFakeTimers();
        const hanging = (two: Bound): Promise<unknown> => {
            const status = async (projectId: string): Promise<EnvironmentStatus> =>
                projectId === 'two' ? await new Promise(() => undefined) : { projectId, environment: BOX, state: 'running', ready: true };
            const settling = check({ one: {}, two }, { status })
                .check('one')
                .then(
                    ({ together }) => together.map(({ projectId }) => projectId),
                    (e: unknown) => String(e)
                );

            return settled().then(() => {
                jest.advanceTimersByTime(DISCARD_LIMITS_MS.other);

                return settling;
            });
        };

        expect(await hanging({ environment: 'other/box', container: 'boot/mnt:[2]' })).toEqual(['one']);
        expect(await hanging({ container: 'boot/mnt:[2]' })).toEqual(['one']);
        expect(await hanging({ container: null, environment: 'other/box' })).toContain('TWO may run in it too');
        expect(await hanging({ container: 'boot/mnt:[2]', last: 'boot/mnt:[1]' })).toContain('TWO may run in it too, and TWO did not answer within 5 seconds.');
    });

    test('is refused for another project that is not ready only when it can be in this very container, with the way out', async () => {
        const status = { state: 'failed', ready: false, detail: 'no sh' } as const;
        const asking = (two: Bound, overrides: Partial<DiscardHost> = {}) => check({ one: {}, two: { status, ...two } }, overrides).check('one');

        expect((await asking({})).together).toEqual(ONLY_ONE);
        expect((await asking({ last: 'boot/mnt:[2]' })).together).toEqual(ONLY_ONE);
        expect((await asking({ pipe: ['one'], environment: 'other/box' })).together).toEqual(ONLY_ONE);
        await expect(asking({ last: 'boot/mnt:[1]' })).rejects.toThrow(
            'TWO may run in it too, and it is not ready: no sh. Start its environment, or let TWO run elsewhere first.'
        );
        await expect(asking({ last: 'boot/mnt:[1]', environment: 'other/box' })).rejects.toThrow('TWO may run in it too');
        await expect(asking({ pipe: ['one'] })).rejects.toThrow('TWO may run in it too');
        await expect(asking({}, { execOf: () => Promise.reject(new Error('no engine')) })).rejects.toThrow('Ruimte cannot tell how it is reached: no engine.');
    });

    describe('with a worktree that is remembered and stands in the container', () => {
        const path = worktree('gone', 'fix').path;
        const of = (projectId: string) => ({ projectId, environment: BOX, repository: '/app', paths: [path], more: false });
        const asking = (projectId: string, answer: StandingInside, projects: Record<string, Bound> = { one: {} }) =>
            check(projects, {
                remembered: () => [of(projectId)],
                standingIn: allAre(answer)
            }).check('one');

        test('is refused when git of no project there looked at it, whoever it is of', async () => {
            for (const projectId of ['one', 'gone']) {
                await expect(asking(projectId, 'stands')).rejects.toMatchObject({
                    code: 'environment-unchecked',
                    message: expect.stringContaining(`worktrees of ${projectId.toUpperCase()} that git does not list there.`)
                });
            }
        });

        test('is refused where nobody may look, naming the path and the way out', async () => {
            await expect(asking('gone', 'unknown')).rejects.toMatchObject({
                code: 'environment-unchecked',
                message: expect.stringContaining(
                    'may not look in there. Choose this environment again for the project they are of, so Ruimte can look: /workspaces/app.worktrees/fix.'
                )
            });
        });

        test('is refused when there were more than are remembered, unless that project runs in another container', async () => {
            const more = (environment: string, two: Bound = {}): Promise<unknown> =>
                check({ one: {}, two }, { remembered: () => [{ ...of('two'), environment, more: true }] }).check('one');

            await expect(more(BOX, { environment: 'other/box', container: 'boot/mnt:[2]' })).rejects.toMatchObject({
                code: 'environment-unchecked',
                message: expect.stringContaining('TWO had more worktrees there than Ruimte keeps track of.')
            });
            await expect(more(BOX)).rejects.toThrow('at most 200 of a repository are left');
            await more(BOX, { container: 'boot/mnt:[2]' });
            await more('other/box');
        });

        test('goes on when it stands in another container, or git looked at it for any project', async () => {
            expect((await asking('gone', 'gone')).together).toEqual(ONLY_ONE);
            // Looked at and without work, by the name another project has for it.
            const looked = noWork({ worktreesInside: async (projectId) => ({ looked: [worktree(projectId, 'fix').path], withWork: [] }) });

            expect((await check({ one: {} }, { work: looked, remembered: () => [of('gone')], standingIn: allAre('stands') }).check('one')).together).toEqual(
                ONLY_ONE
            );
        });

        test('goes on when it is a folder of this machine that is shown there', async () => {
            const placement = { container: null, pipe: ['one'], paths: new PathMap(projectKey('one'), [{ host: '/shared', inside: '/workspaces' }]) };
            const shown = check(
                { one: {} },
                { remembered: () => [of('gone')], standingIn: allAre('stands'), placementOf: () => placement as unknown as Placement }
            );

            expect((await shown.check('one')).together).toEqual(ONLY_ONE);
        });
    });

    test('leaves a project alone whose container cannot be told apart, and still looks at it', async () => {
        const busy = new Set<string>();
        const work = noWork({ hasAgentInTurn: (projectId) => busy.has(projectId) });
        const discards = check({ one: {}, two: { container: null, environment: 'other/box' } }, { work });
        const checked = await discards.check('one');

        expect(checked).toMatchObject({ together: ONLY_ONE, maybe: [{ projectId: 'two', environment: 'other/box' }] });
        busy.add('two');
        expect(() => discards.confirm(checked)).toThrow('middle of a turn');
        // The same exec leads to the same container, whether that says which one it is or not.
        expect((await check({ one: {}, two: { container: null, pipe: ['one'] } }).check('one')).maybe).toEqual([]);
    });

    test('is not confirmed once another project in it was bound elsewhere', async () => {
        const projects: Record<string, Bound> = { one: {}, two: {} };
        const discards = check(projects);
        const checked = await discards.check('one');

        projects.two = { environment: 'other/box' };
        expect(() => discards.confirm(checked)).toThrow('something about it changed');
    });

    test('is not confirmed once another project came into the container, or this one left it', async () => {
        const projects: Record<string, Bound> = { one: {} };
        const discards = check(projects);
        const checked = await discards.check('one');

        projects.two = {};
        expect(() => discards.confirm(checked)).toThrow('something about it changed');
        delete projects.two;
        discards.confirm(checked);
        projects.one = { environment: 'other/box' };
        expect(() => discards.confirm(checked)).toThrow('bound to another environment');
    });
});

/* Lets what is only waiting on promises go on, with the clock standing still. */
async function settled(): Promise<void> {
    for (let turn = 0; turn < 50; turn++) {
        await Promise.resolve();
    }
}
