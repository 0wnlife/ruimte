import { existsSync } from 'node:fs';
import { MAX_WORKTREES_INSIDE } from '@ruimte/contracts';
import { z } from 'zod';
import { JsonFileStore } from '../json-file-store.ts';

// Only the environment per project: the folder is the project index's at every lookup, so a moved project is never matched by an old path.
const BindingsSchema = z.record(
    z.string(),
    // Null for a project on the machine, kept only for what is still known of the environments it was in.
    z.object({
        environment: z.string().nullable(),
        // The container it was last ready in there, for whoever asks while it is not ready.
        container: z.string().optional(),
        folders: z.array(z.string()).optional(),
        accountsCopiedIn: z.array(z.string()).optional(),
        // By the environment they are in and the repository they are of.
        worktreesIn: z.record(z.string(), z.record(z.string(), z.array(z.string()))).optional(),
        // The repositories, by environment, that have or had more there than are kept above.
        moreWorktreesIn: z.record(z.string(), z.array(z.string())).optional()
    })
);
type Bindings = z.infer<typeof BindingsSchema>;

/* The worktrees of a repository that exist only in an environment, as git ever listed them there for a project and until they are gone. */
export interface RememberedWorktrees {
    projectId: string;
    environment: string;
    repository: string;
    paths: readonly string[];
    /* These are not all: there were more than are kept. */
    more: boolean;
}

// Repositories in one project folder. Git inside says which one it lists, so their number is not left to it.
const MAX_REPOSITORIES = 200;

/*
 * Which project runs in which environment, a person's choice kept under `$RUIMTE_HOME`; without a path it stays in memory.
 * A file that is there and will not read is no empty one: nobody knows then which projects are bound, so `unreadable` says
 * why nothing may start, and the file is never written over.
 */
export class EnvironmentBindings {
    readonly unreadable: string | null;
    private readonly store: JsonFileStore<Bindings>;
    private bindings: Bindings;
    /* The file lacks what was seen since, as after a write that failed. */
    private unwritten = false;

    constructor(path: string | undefined) {
        this.store = new JsonFileStore(path, BindingsSchema, 'no project starts anything until it does');
        const read = this.store.read();

        this.bindings = read ?? {};
        this.unreadable =
            read === null && path !== undefined && existsSync(path)
                ? `${path} cannot be read, so Ruimte cannot tell which projects run in an environment. Repair or remove the file and restart Ruimte.`
                : null;
    }

    of(projectId: string): string | null {
        return this.bindings[projectId]?.environment ?? null;
    }

    /* The container a project was last ready in, in the environment it has now; null when that could not be told. */
    containerOf(projectId: string): string | null {
        return this.bindings[projectId]?.container ?? null;
    }

    /* Whoever calls this calls `save` after it. */
    ranIn(projectId: string, container: string | null): void {
        const binding = this.bindings[projectId];

        if (this.unreadable !== null || binding === undefined || container === this.containerOf(projectId)) {
            return;
        }
        const { container: _before, ...rest } = binding;

        this.bindings = { ...this.bindings, [projectId]: container === null ? rest : { ...rest, container } };
        this.unwritten = true;
    }

    /*
     * The folders of this machine its environments were seen to show since it was bound. They outlive a restart and the move
     * to another environment: what a process inside wrote there stays, and one in the environment before may still run.
     */
    foldersOf(projectId: string): readonly string[] {
        return this.bindings[projectId]?.folders ?? [];
    }

    /*
     * Answers whether one of them is new. They count from here on, written down or not: a process inside can write them
     * already, so a disk that is full must not have git start there. Whoever calls this calls `save` after it.
     */
    showed(projectId: string, folders: readonly string[]): boolean {
        const binding = this.bindings[projectId];
        const all = new Set([...(binding?.folders ?? []), ...folders]);

        if (this.unreadable !== null || binding === undefined || binding.environment === null || all.size === (binding.folders?.length ?? 0)) {
            return false;
        }

        this.bindings = { ...this.bindings, [projectId]: { ...binding, folders: [...all] } };
        this.unwritten = true;

        return true;
    }

    /* Whether that environment was last seen with the account folders as a copy, so the CLIs keep their conversations only inside. */
    accountsCopied(projectId: string, environment: string): boolean {
        return this.bindings[projectId]?.accountsCopiedIn?.includes(environment) === true;
    }

    /*
     * Kept, since a person is asked about a removal while the environment is stopped and shows nothing. Per environment and
     * past a bind elsewhere, since the copies stay in the one it left. Whoever calls this calls `save` after it.
     */
    showedAccounts(projectId: string, environment: string, copied: boolean): void {
        if (this.unreadable !== null || copied === this.accountsCopied(projectId, environment)) {
            return;
        }
        const binding = this.bindings[projectId] ?? { environment: null };
        const others = (binding.accountsCopiedIn ?? []).filter((id) => id !== environment);

        this.bindings = { ...this.bindings, [projectId]: { ...binding, accountsCopiedIn: copied ? [...others, environment] : others } };
        this.unwritten = true;
    }

    /* The worktrees that exist only in that environment, as far as is known. */
    worktreesInside(projectId: string, environment: string): string[] {
        return [...new Set(Object.values(this.bindings[projectId]?.worktreesIn?.[environment] ?? {}).flat())];
    }

    /* The same of every project and environment, by repository. */
    everyWorktreeInside(): RememberedWorktrees[] {
        return Object.entries(this.bindings).flatMap(([projectId, { worktreesIn = {}, moreWorktreesIn = {} }]) =>
            Object.entries(worktreesIn).flatMap(([environment, repositories]) =>
                Object.entries(repositories).map(([repository, paths]) => ({
                    projectId,
                    environment,
                    repository,
                    paths,
                    more: moreWorktreesIn[environment]?.includes(repository) === true
                }))
            )
        );
    }

    /*
     * Takes in what git listed for one repository; `more` says these are not all. Git forgets a worktree whose folder still
     * holds work, so one it does not list any more stays: only `forgetWorktrees` and `lostWorktrees` drop it. Answers
     * those, and the ones that are new. Whoever calls this calls `save` after it.
     */
    listedWorktrees(
        projectId: string,
        environment: string,
        repository: string,
        worktrees: readonly string[],
        more: boolean
    ): { unlisted: string[]; fresh: string[] } {
        const binding = this.bindings[projectId];
        const { [repository]: before = [], ...others } = binding?.worktreesIn?.[environment] ?? {};
        const largest = binding?.moreWorktreesIn?.[environment] ?? [];
        const unlisted = before.filter((path) => !worktrees.includes(path));
        // Git still has the others when they do not all fit.
        const kept = [...unlisted, ...worktrees].slice(0, MAX_WORKTREES_INSIDE);
        const isMore = more || kept.length < unlisted.length + worktrees.length || (unlisted.length > 0 && largest.includes(repository));

        if (before.length === kept.length && before.every((path) => kept.includes(path)) && largest.includes(repository) === isMore) {
            return { unlisted, fresh: [] };
        }

        const listed =
            kept.length === 0 && !isMore ? others : { ...Object.fromEntries(Object.entries(others).slice(1 - MAX_REPOSITORIES)), [repository]: kept };

        this.keepWorktrees(
            projectId,
            environment,
            listed,
            [...largest.filter((other) => other !== repository), ...(isMore ? [repository] : [])].filter((other) => other in listed)
        );

        return { unlisted, fresh: kept.filter((path) => !before.includes(path)) };
    }

    /* Nothing stands there any more. Whoever calls this calls `save` after it. */
    forgetWorktrees(projectId: string, environment: string, gone: readonly string[]): void {
        const { worktreesIn, moreWorktreesIn } = this.bindings[projectId] ?? {};
        const largest = moreWorktreesIn?.[environment] ?? [];
        const left = Object.entries(worktreesIn?.[environment] ?? {})
            .map(([repository, paths]) => [repository, paths.filter((path) => !gone.includes(path))] as const)
            .filter(([repository, paths]) => paths.length > 0 || largest.includes(repository));

        this.keepWorktrees(projectId, environment, Object.fromEntries(left), largest);
    }

    /* A rebuild or a removal took them. Whoever calls this calls `save` after it. */
    lostWorktrees(projectId: string, environment: string): void {
        if (this.bindings[projectId]?.worktreesIn?.[environment] !== undefined) {
            this.keepWorktrees(projectId, environment, {}, []);
        }
    }

    private keepWorktrees(projectId: string, environment: string, listed: Readonly<Record<string, string[]>>, largest: readonly string[]): void {
        if (this.unreadable !== null) {
            return;
        }
        const binding = this.bindings[projectId] ?? { environment: null };
        const { [environment]: _before, ...others } = binding.worktreesIn ?? {};
        const { [environment]: _largest, ...othersMore } = binding.moreWorktreesIn ?? {};

        this.bindings = {
            ...this.bindings,
            [projectId]: {
                ...binding,
                worktreesIn: Object.keys(listed).length === 0 ? others : { ...others, [environment]: listed },
                moreWorktreesIn: largest.length === 0 ? othersMore : { ...othersMore, [environment]: [...largest] }
            }
        };
        this.unwritten = true;
    }

    /* Writes what the file does not have yet, also what an earlier write failed on. */
    save(): void {
        if (this.unwritten) {
            this.write(this.bindings);
        }
    }

    projects(): string[] {
        return Object.keys(this.bindings).filter((projectId) => this.of(projectId) !== null);
    }

    /* Null runs the project on the machine again. A choice that cannot be written down is not made. */
    set(projectId: string, environment: string | null): void {
        if (this.unreadable !== null) {
            throw new Error(this.unreadable);
        }
        const { [projectId]: before, ...others } = this.bindings;

        if (environment !== null) {
            const { container, ...rest } = before ?? {};

            this.write({
                ...others,
                [projectId]: { ...rest, environment, ...(container !== undefined && environment === before?.environment ? { container } : {}) }
            });
        } else {
            const { accountsCopiedIn = [], worktreesIn = {}, moreWorktreesIn = {} } = before ?? {};
            const known = accountsCopiedIn.length > 0 || Object.keys(worktreesIn).length > 0;

            this.write(known ? { ...others, [projectId]: { environment, accountsCopiedIn, worktreesIn, moreWorktreesIn } } : others);
        }
    }

    /* Everything of a project a person deleted. One whose folder is only missing keeps it, or it would come back on the machine. */
    forget(projectId: string): void {
        if (this.unreadable === null && projectId in this.bindings) {
            const { [projectId]: _gone, ...others } = this.bindings;

            this.write(others);
        }
    }

    private write(bindings: Bindings): void {
        this.store.write(bindings);
        this.bindings = bindings;
        this.unwritten = false;
    }
}
