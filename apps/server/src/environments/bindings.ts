import { existsSync } from 'node:fs';
import { z } from 'zod';
import { JsonFileStore } from '../json-file-store.ts';

// Only the environment per project: the folder is the project index's at every lookup, so a moved project is never matched by an old path.
const BindingsSchema = z.record(
    z.string(),
    z.object({ environment: z.string(), folders: z.array(z.string()).optional(), accountsCopied: z.boolean().optional() })
);
type Bindings = z.infer<typeof BindingsSchema>;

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

        if (this.unreadable !== null || binding === undefined || all.size === (binding.folders?.length ?? 0)) {
            return false;
        }

        this.bindings = { ...this.bindings, [projectId]: { ...binding, folders: [...all] } };
        this.unwritten = true;

        return true;
    }

    /* Whether the environment was last seen with the account folders as a copy, so the CLIs keep their conversations only inside. */
    accountsCopied(projectId: string): boolean {
        return this.bindings[projectId]?.accountsCopied === true;
    }

    /* Kept, since a person is asked about a removal while the environment is stopped and shows nothing. Whoever calls this calls `save` after it. */
    showedAccounts(projectId: string, copied: boolean): void {
        const binding = this.bindings[projectId];

        if (this.unreadable !== null || binding === undefined || copied === (binding.accountsCopied === true)) {
            return;
        }

        this.bindings = { ...this.bindings, [projectId]: { ...binding, accountsCopied: copied } };
        this.unwritten = true;
    }

    /* Writes what the file does not have yet, also what an earlier write failed on. */
    save(): void {
        if (this.unwritten) {
            this.write(this.bindings);
        }
    }

    projects(): string[] {
        return Object.keys(this.bindings);
    }

    /* Null runs the project on the machine again. A choice that cannot be written down is not made. */
    set(projectId: string, environment: string | null): void {
        if (this.unreadable !== null) {
            throw new Error(this.unreadable);
        }
        const { [projectId]: before, ...others } = this.bindings;
        // Of another environment nothing is known yet.
        const { accountsCopied, ...kept } = before ?? {};
        const same = accountsCopied !== undefined && before?.environment === environment;

        this.write(environment === null ? others : { ...others, [projectId]: { ...kept, environment, ...(same ? { accountsCopied } : {}) } });
    }

    private write(bindings: Bindings): void {
        this.store.write(bindings);
        this.bindings = bindings;
        this.unwritten = false;
    }
}
