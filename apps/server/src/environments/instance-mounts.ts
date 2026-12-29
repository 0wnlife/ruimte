import { existsSync } from 'node:fs';
import { z } from 'zod';
import type { PlaceKey } from '../disk/place-key.ts';
import { JsonFileStore } from '../json-file-store.ts';

const InstanceSchema = z.object({
    // The folders of this machine it was seen to show in a way that can be written.
    folders: z.array(z.string()),
    accountsCopied: z.boolean().optional()
});

// Per instance (`instanceKey`), what it was last seen to show.
const MountsSchema = z.record(z.string(), InstanceSchema);
type Mounts = z.infer<typeof MountsSchema>;

/*
 * The folders of this machine an instance shows, which a process of a project that lives in it can write. Such a project
 * has no binding to keep them with (`EnvironmentBindings.foldersOf`), so they are kept here, right after a restart too. A
 * file that will not read says nothing about them (`unreadable`) and is never written over.
 */
export class InstanceMounts {
    readonly unreadable: boolean;
    private readonly store: JsonFileStore<Mounts>;
    private mounts: Mounts;
    /* The file lacks what was seen since, as after a write that failed. */
    private unwritten = false;

    /* Absent keeps them in memory, as a test does. */
    constructor(path: string | undefined) {
        this.store = new JsonFileStore(path, MountsSchema, 'nothing starts in a folder of this machine until it does');
        const read = this.store.read();

        this.mounts = read ?? {};
        this.unreadable = read === null && path !== undefined && existsSync(path);
    }

    /* Whether any instance shows a folder, or may: a file that will not read says nothing. */
    any(): boolean {
        return this.unreadable || Object.values(this.mounts).some(({ folders }) => folders.length > 0);
    }

    of(key: PlaceKey): readonly string[] {
        return this.mounts[key]?.folders ?? [];
    }

    /* Answers whether one of them is new. They count from here on, written down or not; whoever calls this calls `save` after it. */
    showed(key: PlaceKey, folders: readonly string[]): boolean {
        const known = this.of(key);
        const all = new Set([...known, ...folders]);

        if (this.unreadable || all.size === known.length) {
            return false;
        }

        this.keep(key, { ...this.mounts[key], folders: [...all] });

        return true;
    }

    /* Whether the instance was last seen with the account folders as a copy (`EnvironmentBindings.accountsCopied`). */
    accountsCopied(key: PlaceKey): boolean {
        return this.mounts[key]?.accountsCopied === true;
    }

    /* Kept as for a bound project, since a stopped instance shows nothing. Whoever calls this calls `save` after it. */
    showedAccounts(key: PlaceKey, copied: boolean): void {
        if (!this.unreadable && copied !== this.accountsCopied(key)) {
            this.keep(key, { folders: [...this.of(key)], accountsCopied: copied });
        }
    }

    save(): void {
        if (this.unwritten) {
            this.store.write(this.mounts);
            this.unwritten = false;
        }
    }

    private keep(key: PlaceKey, instance: z.infer<typeof InstanceSchema>): void {
        this.mounts = { ...this.mounts, [key]: instance };
        this.unwritten = true;
    }
}
