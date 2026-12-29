import { z } from 'zod';
import { JsonFileStore } from '../json-file-store.ts';

// Only the environment per project: the folder is the project index's at every lookup, so a moved project is never matched by an old path.
const BindingsSchema = z.record(z.string(), z.object({ environment: z.string() }));
type Bindings = z.infer<typeof BindingsSchema>;

/* Which project runs in which environment, a person's choice kept under `$RUIMTE_HOME`; without a path it stays in memory. */
export class EnvironmentBindings {
    private readonly store: JsonFileStore<Bindings>;
    private readonly bindings: Bindings;

    constructor(path: string | undefined) {
        this.store = new JsonFileStore(path, BindingsSchema, 'every project runs on the machine');
        this.bindings = this.store.read() ?? {};
    }

    of(projectId: string): string | null {
        return this.bindings[projectId]?.environment ?? null;
    }

    projects(): string[] {
        return Object.keys(this.bindings);
    }

    /* Null runs the project on the machine again. */
    set(projectId: string, environment: string | null): void {
        if (environment === null) {
            delete this.bindings[projectId];
        } else {
            this.bindings[projectId] = { environment };
        }
        this.store.write(this.bindings);
    }
}
