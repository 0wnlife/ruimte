import { existsSync } from 'node:fs';
import { z } from 'zod';
import { JsonFileStore } from '../json-file-store.ts';

// Only the environment per project: the folder is the project index's at every lookup, so a moved project is never matched by an old path.
const BindingsSchema = z.record(z.string(), z.object({ environment: z.string(), folders: z.array(z.string()).optional() }));
type Bindings = z.infer<typeof BindingsSchema>;

/*
 * Which project runs in which environment, a person's choice kept under `$RUIMTE_HOME`; without a path it stays in memory.
 * A file that is there and will not read is no empty one: nobody knows then which projects are bound, so `unreadable` says
 * why nothing may start, and the file is never written over.
 */
export class EnvironmentBindings {
    readonly unreadable: string | null;
    private readonly store: JsonFileStore<Bindings>;
    private readonly bindings: Bindings;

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
     * The folders of this machine its environment was last seen to show. They outlive a restart: what a process inside
     * wrote there stays, and the environment may answer long after the first git runs.
     */
    foldersOf(projectId: string): readonly string[] {
        return this.bindings[projectId]?.folders ?? [];
    }

    showed(projectId: string, folders: readonly string[]): void {
        const binding = this.bindings[projectId];

        if (this.unreadable !== null || binding === undefined || JSON.stringify(binding.folders ?? []) === JSON.stringify(folders)) {
            return;
        }

        this.bindings[projectId] = { ...binding, folders: [...folders] };
        this.store.write(this.bindings);
    }

    projects(): string[] {
        return Object.keys(this.bindings);
    }

    /* Null runs the project on the machine again. */
    set(projectId: string, environment: string | null): void {
        if (this.unreadable !== null) {
            throw new Error(this.unreadable);
        }
        if (environment === null) {
            delete this.bindings[projectId];
        } else {
            this.bindings[projectId] = { environment };
        }
        this.store.write(this.bindings);
    }
}
