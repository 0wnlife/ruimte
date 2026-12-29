import { CodedError } from '@adecore/agents';
import { MAX_ENVIRONMENT_DETAIL, shownPath } from '@ruimte/contracts';
import { readInsideOnly } from '../disk/inside-path.ts';
import { errorText } from '../error-text.ts';
import { withinLimit } from '../timers.ts';
import type { RememberedWorktrees } from './bindings.ts';
import type { Placement } from './placement.ts';
import type { EnvironmentStatus } from './provider.ts';

/* A worktree that exists only inside, with what of its work nothing outside holds. */
export interface WorktreeWithWork {
    path: string;
    changed: number;
    untracked: number;
    /* Commits that no branch, tag or remote has. */
    commits: number;
    /* A merge, rebase or the like that stopped halfway. */
    operation: string | null;
}

/* What git inside says of the worktrees a project has only there. */
export interface WorkInside {
    /* Every worktree it looked at. */
    looked: readonly string[];
    /* Those of them that hold work. */
    withWork: readonly WorktreeWithWork[];
}

/* What the work of a project inside is, for whoever is about to take its environment away. */
export interface InsideWork {
    /* The name a person knows a project by; null for one this machine does not know now. */
    nameOf(projectId: string): Promise<string | null>;
    /* Has git look in the environment of the project, also at these repositories, and throws when it cannot say. */
    worktreesInside(projectId: string, repositories: readonly string[]): Promise<WorkInside>;
    /* Whether an agent of the project is in a turn, one that waits for the person included. */
    hasAgentInTurn(projectId: string): boolean;
}

export interface DiscardHost {
    readonly work: InsideWork;
    /* The bound projects this machine has a folder of. */
    bound(): readonly string[];
    bindingOf(projectId: string): string | null;
    titleOf(environment: string): string;
    /* Asks the provider and makes it ready when it runs. */
    status(projectId: string): Promise<EnvironmentStatus>;
    placementOf(projectId: string): Placement | undefined;
    /* The container a bound project was last ready in; null when that is not known. */
    lastContainerOf(projectId: string): string | null;
    /* The exec prefix the environment of a bound project has for it. */
    execOf(projectId: string): Promise<readonly string[]>;
    remembered(): readonly RememberedWorktrees[];
    /* Which of these paths inside hold a checkout in the container. */
    standingIn(placement: Placement, paths: readonly string[]): Promise<readonly string[]>;
}

/* That nothing is lost, just now, by taking the environment of a project away. */
export interface CheckedDiscard {
    readonly projectId: string;
    readonly environment: string;
    /* Every project that runs in the same container, itself included. */
    readonly together: readonly string[];
}

export class DiscardError extends CodedError<'environment-holds-work' | 'environment-unchecked'> {}

/* How long each step waits. They follow one another, and together stay under the wait of the request that asks. */
export const DISCARD_LIMITS_MS = {
    // Its own environment, which is made ready first when it was not.
    own: 15_000,
    // Another project, twice: its status and its exec.
    other: 5_000,
    // Git, in the worktrees of one project.
    work: 18_000,
    // One short program inside.
    standing: 5_000
};
// More than these make the reason too long to read.
const NAMED_WORKTREES = 5;

/*
 * Whether an environment can be rebuilt or removed without losing work. The container goes for every project in it, so all of
 * them count. It refuses rather than asks: what would be lost, and equally whatever cannot be checked.
 */
export class DiscardCheck {
    private readonly host: DiscardHost;

    constructor(host: DiscardHost) {
        this.host = host;
    }

    /* Throws a `DiscardError` with the reason when work would be lost or nobody can tell. */
    async check(projectId: string): Promise<CheckedDiscard> {
        const environment = this.host.bindingOf(projectId);

        if (environment === null) {
            throw unchecked('this environment', 'the project runs on the machine.');
        }

        const title = this.host.titleOf(environment);

        try {
            return await this.checkNow(projectId, environment, title);
        } catch (e) {
            throw e instanceof DiscardError ? e : unchecked(title, errorText(e));
        }
    }

    /* What changes from one moment to the next, for right before the environment goes: it answers without a wait. */
    confirm({ projectId, environment, together }: CheckedDiscard): void {
        const title = this.host.titleOf(environment);
        const placement = this.host.placementOf(projectId);

        if (this.host.bindingOf(projectId) !== environment) {
            throw unchecked(title, 'this project was bound to another environment meanwhile.');
        }
        if (placement === undefined || this.host.bound().some((other) => !together.includes(other) && this.isReadyIn(other, placement))) {
            throw unchecked(title, 'something about it changed during the check. Try again.');
        }
        if (together.some((each) => this.host.work.hasAgentInTurn(each))) {
            throw holdsWork(title, ['An agent inside is in the middle of a turn.']);
        }
    }

    private async checkNow(projectId: string, environment: string, title: string): Promise<CheckedDiscard> {
        const status = await within(this.host.status(projectId), DISCARD_LIMITS_MS.own, title);
        const placement = this.host.placementOf(projectId);

        if (!status.ready || placement === undefined) {
            throw unchecked(title, notReady(status));
        }

        const others = this.host.bound().filter((other) => other !== projectId);
        const beside = await Promise.all(others.map(async (other) => ((await this.isBeside(other, environment, placement)) ? other : null)));
        const together = [projectId, ...beside.filter((other) => other !== null)];
        const found = await Promise.all(together.map((each) => this.workOf(each)));
        const held = found.flatMap(({ sentence }) => (sentence === null ? [] : [sentence]));

        if (held.length > 0) {
            throw holdsWork(title, held);
        }

        await this.refuseUnseen(title, placement, new Set(found.flatMap(({ looked }) => looked.map(pathInside))));

        return { projectId, environment, together };
    }

    private isReadyIn(projectId: string, placement: Placement): boolean {
        const other = this.host.placementOf(projectId);

        return other !== undefined && isSameContainer(placement, other);
    }

    /* Whether another bound project runs in the same container; throws when it may and nobody can look. */
    private async isBeside(other: string, environment: string, placement: Placement): Promise<boolean> {
        const title = this.host.titleOf(environment);
        const name = await this.nameOf(other);
        const answered = await within(this.host.status(other), DISCARD_LIMITS_MS.other, name).catch((e: unknown) => ({ failure: errorText(e) }));
        const mayBe = (reason: string): DiscardError =>
            unchecked(title, `${name} may run in it too, and ${reason} Start its environment, or let ${name} run elsewhere first.`);

        if (!('failure' in answered)) {
            if (answered.ready && this.host.placementOf(other) !== undefined) {
                return this.isReadyIn(other, placement);
            }
            // The very same one runs, since the project that asks is in it.
            if (answered.state === 'stopped') {
                return false;
            }
        }

        const reason = 'failure' in answered ? answered.failure : notReady(answered);

        // Ready a moment ago, or when it was last seen.
        if (this.isReadyIn(other, placement) || (placement.container !== null && this.host.lastContainerOf(other) === placement.container)) {
            throw mayBe(reason);
        }
        // It fails in a container of its own more often than in this one. Only one of the same provider can be reached the same way.
        if (this.host.bindingOf(other) !== environment) {
            return false;
        }

        const exec = await within(this.host.execOf(other), DISCARD_LIMITS_MS.other, name).catch((e: unknown) => {
            throw mayBe(`Ruimte cannot tell how it is reached: ${errorText(e)}${/[.!?]$/.test(errorText(e)) ? '' : '.'}`);
        });

        if (isSameExec(exec, placement.pipe)) {
            throw mayBe(reason);
        }

        return false;
    }

    /*
     * A worktree that is remembered from any project, stands in this container and was looked at by git of no project in it: one
     * of a project that left or that this machine no longer has, or of a repository git does not find any more. The container
     * itself is asked, since what else is known of it, such as its namespaces, changes whenever it starts.
     */
    private async refuseUnseen(title: string, placement: Placement, looked: ReadonlySet<string>): Promise<void> {
        const unseen = this.host
            .remembered()
            .flatMap(({ projectId, paths }) => paths.map((path) => ({ projectId, path: pathInside(path) })))
            // A folder of this machine that is shown there stays.
            .filter(({ path }) => !looked.has(path) && !isShown(placement, path));

        if (unseen.length === 0) {
            return;
        }

        const standing = new Set(
            await within(this.host.standingIn(placement, [...new Set(unseen.map(({ path }) => path))]), DISCARD_LIMITS_MS.standing, title)
        );
        const left = unseen.filter(({ path }) => standing.has(path));

        if (left.length > 0) {
            const names = await Promise.all([...new Set(left.map(({ projectId }) => projectId))].map((each) => this.nameOf(each)));

            throw unchecked(
                title,
                `it still has worktrees of ${names.join(', ')} that git does not list there. Keep what you need of them and remove them in a terminal there, or choose this environment again for a project that runs elsewhere now: ${listed([...new Set(left.map(({ path }) => path))])}.`
            );
        }
    }

    /* What a project would lose, as a sentence. */
    private async workOf(projectId: string): Promise<{ looked: readonly string[]; sentence: string | null }> {
        const environment = this.host.bindingOf(projectId);
        const name = await this.nameOf(projectId);
        const repositories = this.host
            .remembered()
            .flatMap((kept) => (kept.projectId === projectId && kept.environment === environment ? [kept.repository] : []));
        const inTurn = this.host.work.hasAgentInTurn(projectId);
        const { looked, withWork } = await within(this.host.work.worktreesInside(projectId, repositories), DISCARD_LIMITS_MS.work, `git for ${name}`);
        const held = [
            ...(inTurn ? ['an agent in the middle of a turn'] : []),
            ...(withWork.length === 0 ? [] : [`${withWork.length === 1 ? 'the worktree' : 'the worktrees'} ${listed(withWork.map(worktreeWords))}`])
        ];

        return { looked, sentence: held.length === 0 ? null : `${name} has ${held.join(', and ')}.` };
    }

    private async nameOf(projectId: string): Promise<string> {
        return (await this.host.work.nameOf(projectId)) ?? 'a project that is not on this machine now';
    }
}

/* The answer of one step, or a failure that names who kept it waiting. */
function within<T>(work: Promise<T>, ms: number, who: string): Promise<T> {
    return withinLimit(work, ms, () => new Error(`${who} did not answer within ${ms / 1000} seconds.`));
}

/* A path that exists only inside as its programs name it, which is one path whichever project it is known by. */
function pathInside(path: string): string {
    return readInsideOnly(path)?.path ?? path;
}

function isShown({ paths }: Placement, inside: string): boolean {
    const here = paths.fromInside(inside);

    return here !== null && readInsideOnly(here) === null && !paths.isCopy(here);
}

function unchecked(title: string, reason: string): DiscardError {
    return new DiscardError(
        'environment-unchecked',
        `${title} cannot be rebuilt or removed now, because Ruimte cannot check whether work inside would be lost: ${reason}`.slice(0, MAX_ENVIRONMENT_DETAIL)
    );
}

function holdsWork(title: string, held: readonly string[]): DiscardError {
    const message = `${title} cannot be rebuilt or removed now, because work inside would be lost. ${held.join(' ')}`;

    return new DiscardError(
        'environment-holds-work',
        `${message.slice(0, MAX_ENVIRONMENT_DETAIL - 100)} Commit the work on a branch and let the agents finish first.`
    );
}

function notReady({ state, detail }: EnvironmentStatus): string {
    if (state === 'stopped') {
        return 'it does not run. Start it first.';
    }

    return `it is not ready${detail === undefined ? '' : `: ${detail}`}.`;
}

/* A container that cannot be told apart counts as the same one: looking at one project too many loses nothing. */
function isSameContainer(left: Placement, right: Placement): boolean {
    return left.container === null || right.container === null || left.container === right.container || isSameExec(left.pipe, right.pipe);
}

function isSameExec(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((part, index) => part === right[index]);
}

function listed(names: readonly string[]): string {
    const rest = names.length - NAMED_WORKTREES;

    return `${names.slice(0, NAMED_WORKTREES).join(', ')}${rest > 0 ? ` and ${rest} more` : ''}`;
}

function worktreeWords({ path, changed, untracked, commits, operation }: WorktreeWithWork): string {
    const counted = (count: number, one: string, many: string): string[] => (count === 0 ? [] : [`${count} ${count === 1 ? one : many}`]);
    const work = [
        ...counted(changed, 'uncommitted file', 'uncommitted files'),
        ...counted(untracked, 'new file', 'new files'),
        ...counted(commits, 'commit no branch holds', 'commits no branch holds'),
        ...(operation === null ? [] : [`a ${operation} stopped halfway`])
    ];

    return `${shownPath(path)} (${work.join(', ')})`;
}
