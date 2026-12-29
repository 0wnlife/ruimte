import { existsSync } from 'node:fs';
import { z } from 'zod';
import type { PlaceKey } from '../disk/place-key.ts';
import { JsonFileStore } from '../json-file-store.ts';

// Per instance (`instanceKey`), the folders of this machine it was seen to show in a way that can be written.
const MountsSchema = z.record(z.string(), z.array(z.string()));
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
    /* The file lacks folders that were seen since, as after a write that failed. */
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
        return this.unreadable || Object.values(this.mounts).some((folders) => folders.length > 0);
    }

    of(key: PlaceKey): readonly string[] {
        return this.mounts[key] ?? [];
    }

    /* Answers whether one of them is new. They count from here on, written down or not; whoever calls this calls `save` after it. */
    showed(key: PlaceKey, folders: readonly string[]): boolean {
        const known = this.of(key);
        const all = new Set([...known, ...folders]);

        if (this.unreadable || all.size === known.length) {
            return false;
        }

        this.mounts = { ...this.mounts, [key]: [...all] };
        this.unwritten = true;

        return true;
    }

    save(): void {
        if (this.unwritten) {
            this.store.write(this.mounts);
            this.unwritten = false;
        }
    }
}
