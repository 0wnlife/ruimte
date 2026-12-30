import { dirname } from 'node:path';
import type { CopiedOut } from '../disk/copy-out.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { copyOutForDevice } from './inside-files.ts';

/* The rules for the paths a device is handed (`actionPaths`). */
export interface HandedPaths {
    /* Rejects a path a device may not be handed, such as the machine's own state. */
    refuse(path: string): Promise<void>;
    /*
     * What a device of this machine reads instead of a file a process inside an environment can put another in the place of;
     * null for a path no such process has a say in, which the device reads itself.
     */
    copy(path: string): Promise<CopiedOut | null>;
}

/* The part of `InsideCopies` a copy for a device needs. */
export interface DeviceCopies {
    /* What the folder of such a copy starts with, which this daemon's maintenance knows its own by. */
    readonly devicePrefix: string;
    hold(folder: string): LetGo;
}

/* A file a device of this machine is to read. `inside` reads it when it exists only inside an environment; null for a path of the machine. */
export interface DeviceFile {
    path: string;
    inside: ProjectFs | null;
}

/* Says that what was kept is read no longer. */
export type LetGo = () => void;

/* Keeps the files of an action past its end, for a device that goes on reading them until the answer is called. */
export type KeepFiles = () => LetGo;

export const NOTHING_KEPT: KeepFiles = () => () => undefined;

/* What a device was handed for one action: `paths` in the order they were asked, each the file itself or a copy of it. */
export class HandedFiles {
    readonly paths: readonly string[];
    private readonly remove: () => Promise<void>;
    private kept = false;

    constructor(paths: readonly string[], remove: () => Promise<void>) {
        this.paths = paths;
        this.remove = remove;
    }

    keep(): LetGo {
        this.kept = true;

        return () => void this.remove();
    }

    /* The action is over: its copies go, unless something keeps them. */
    async done(): Promise<void> {
        if (!this.kept) {
            await this.remove();
        }
    }
}

/*
 * The files a device of this machine is handed. It reads the machine's disk, so one that exists only inside an environment,
 * and one a process inside could swap after it was judged, is read from a copy. `hold` keeps the folder of a copy from the
 * daemon's maintenance, however long the device reads it.
 */
export class DeviceFiles {
    private readonly rules: HandedPaths;
    private readonly copies: DeviceCopies;

    constructor(rules: HandedPaths, copies: DeviceCopies) {
        this.rules = rules;
        this.copies = copies;
    }

    refuse(path: string): Promise<void> {
        return this.rules.refuse(path);
    }

    async hand(files: readonly DeviceFile[]): Promise<HandedFiles> {
        const copies: { copy: CopiedOut; letGo: LetGo }[] = [];
        const paths: string[] = [];
        const remove = async (): Promise<void> => {
            await Promise.all(
                copies.map(async ({ copy, letGo }) => {
                    await copy.remove();
                    letGo();
                })
            );
        };

        try {
            for (const { path, inside } of files) {
                const copy = inside === null ? await this.rules.copy(path) : await copyOutForDevice(inside, path, this.copies.devicePrefix);

                if (copy !== null) {
                    copies.push({ copy, letGo: this.copies.hold(dirname(copy.path)) });
                }
                paths.push(copy?.path ?? path);
            }
        } catch (error) {
            await remove();
            throw error;
        }

        return new HandedFiles(paths, remove);
    }
}
