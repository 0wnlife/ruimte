import { CodedError } from '@adecore/agents';
import { MAX_ENVIRONMENT_DETAIL, shownPath } from '@ruimte/contracts';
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

/* What the work of a project inside is, for whoever is about to take its environment away. */
export interface InsideWork {
    /* The name a person knows a project by. */
    nameOf(projectId: string): Promise<string>;
    /* Has git look inside, and throws when it cannot say. Only the worktrees that hold work. */
    worktreesWithWork(projectId: string): Promise<readonly WorktreeWithWork[]>;
    /* Whether an agent of the project is in a turn, one that waits for the person included. */
    hasAgentInTurn(projectId: string): boolean;
}

export interface DiscardHost {
    readonly work: InsideWork;
    bound(): readonly string[];
    bindingOf(projectId: string): string | null;
    titleOf(environment: string): string;
    /* Asks the provider and makes it ready when it runs. */
    status(projectId: string): Promise<EnvironmentStatus>;
    placementOf(projectId: string): Placement | undefined;
    /* The exec prefix the provider of an environment has for a project; null when it does not say. */
    execOf(projectId: string, environment: string): Promise<readonly string[] | null>;
    remembered(): readonly RememberedWorktrees[];
}

/* That nothing is lost, just now, by taking the environment of a project away. */
export interface CheckedDiscard {
    readonly projectId: string;
    readonly environment: string;
    /* Every project that runs in the same container, itself included. */
    readonly together: readonly string[];
}

export class DiscardError extends CodedError<'environment-holds-work' | 'environment-unchecked'> {}

// Long enough for git to read a few large worktrees, and well within the wait of the person's request.
const CHECK_LIMIT_MS = 10_000;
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
            throw this.unchecked('this environment', 'the project runs on the machine.');
        }

        const title = this.host.titleOf(environment);
        const late = () => this.unchecked(title, `it did not answer within ${CHECK_LIMIT_MS / 1000} seconds.`);

        try {
            return await withinLimit(this.checkNow(projectId, environment, title), CHECK_LIMIT_MS, late);
        } catch (e) {
            throw e instanceof DiscardError ? e : this.unchecked(title, errorText(e));
        }
    }

    /* The part that changes from one moment to the next, for right before the environment goes: it answers without a wait. */
    refuseAgents({ environment, together }: CheckedDiscard): void {
        if (together.some((projectId) => this.host.work.hasAgentInTurn(projectId))) {
            throw holdsWork(this.host.titleOf(environment), ['An agent inside is in the middle of a turn.']);
        }
    }

    private async checkNow(projectId: string, environment: string, title: string): Promise<CheckedDiscard> {
        const status = await this.host.status(projectId);
        const placement = this.host.placementOf(projectId);

        if (!status.ready || placement === undefined) {
            throw this.unchecked(title, notReady(status));
        }

        const beside = await Promise.all(
            this.host.bound().map(async (other) => ((await this.isBeside(other, projectId, environment, placement)) ? other : null))
        );
        const together = beside.filter((other) => other !== null);

        await this.refuseLeftBehind(environment, title, placement);

        const held = (await Promise.all(together.map((each) => this.heldBy(each)))).filter((sentence) => sentence !== null);

        if (held.length > 0) {
            throw holdsWork(title, held);
        }

        return { projectId, environment, together };
    }

    /* Whether a bound project runs in the same container; throws when it may and nobody can look. */
    private async isBeside(other: string, projectId: string, environment: string, placement: Placement): Promise<boolean> {
        if (other === projectId) {
            return true;
        }

        const status = await this.host.status(other);
        const beside = this.host.placementOf(other);

        if (status.ready && beside !== undefined) {
            return isSameContainer(placement, beside);
        }
        // The very same one runs, since the project that asks is in it.
        if (status.state === 'stopped' || this.host.bindingOf(other) !== environment) {
            return false;
        }

        // It fails in an environment of its own more often than in this one, so what is known of it decides.
        const mayLose =
            this.host.work.hasAgentInTurn(other) ||
            this.host.remembered().some((remembered) => remembered.projectId === other && remembered.environment === environment) ||
            isSameExec(await this.host.execOf(other, environment), placement.pipe);

        if (mayLose) {
            throw this.unchecked(this.host.titleOf(environment), `${await this.host.work.nameOf(other)} may run in it too, and ${notReady(status)}`);
        }

        return false;
    }

    /* A project that was in this container before and runs elsewhere now left worktrees git has no way to look at. */
    private async refuseLeftBehind(environment: string, title: string, placement: Placement): Promise<void> {
        const left = this.host
            .remembered()
            .filter((remembered) => remembered.environment === environment && this.host.bindingOf(remembered.projectId) !== environment);

        for (const { projectId, paths } of left) {
            if (isSameExec(await this.host.execOf(projectId, environment), placement.pipe)) {
                const name = await this.host.work.nameOf(projectId);

                throw this.unchecked(
                    title,
                    `${name} left worktrees in it and runs elsewhere now: ${listed(paths.map(shownPath))}. Choose this environment for ${name} again, so they can be checked or removed.`
                );
            }
        }
    }

    private async heldBy(projectId: string): Promise<string | null> {
        const inTurn = this.host.work.hasAgentInTurn(projectId);
        const worktrees = await this.host.work.worktreesWithWork(projectId);
        const held = [
            ...(inTurn ? ['an agent in the middle of a turn'] : []),
            ...(worktrees.length === 0 ? [] : [`${worktrees.length === 1 ? 'the worktree' : 'the worktrees'} ${listed(worktrees.map(worktreeWords))}`])
        ];

        return held.length === 0 ? null : `${await this.host.work.nameOf(projectId)} has ${held.join(', and ')}.`;
    }

    private unchecked(title: string, reason: string): DiscardError {
        return new DiscardError(
            'environment-unchecked',
            `${title} cannot be rebuilt or removed now, because Ruimte cannot check whether work inside would be lost: ${reason}`.slice(
                0,
                MAX_ENVIRONMENT_DETAIL
            )
        );
    }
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

function isSameExec(left: readonly string[] | null, right: readonly string[]): boolean {
    return left !== null && left.length === right.length && left.every((part, index) => part === right[index]);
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
