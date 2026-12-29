import { realpath, stat } from 'node:fs/promises';
import * as machinePath from 'node:path';
import { ChatUiRefusal } from '@adecore/agents/chat';
import { isNotFound } from '@adecore/utils/errors';
import { fileExists } from '@adecore/utils/fs';
import { isWithin } from '@adecore/utils/path';
import { onProjectFs } from '../agent-calls/project-place.ts';
import { ProjectFsError } from '../disk/fs-error.ts';
import { hostFs } from '../disk/host-fs.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { realOrNull } from '../disk/real-path.ts';
import { errorText } from '../error-text.ts';

/*
 * The few file operations a UI block's links and reads take, on the file system the chat's project lives on: the
 * machine's own disk with the calls they always made, or an environment's through its port, POSIX on every machine.
 * A path inside is never looked up on the machine, where the same path is another file.
 */
export interface UiDisk {
    readonly fs: ProjectFs;
    readonly path: typeof machinePath.posix | typeof machinePath.win32;
    real(path: string): Promise<string>;
    realOrNull(path: string): Promise<string | null>;
    isFile(path: string): Promise<boolean>;
    exists(path: string): Promise<boolean>;
    within(root: string, path: string): boolean;
    notFound(error: unknown): boolean;
}

const MACHINE_DISK: UiDisk = {
    fs: hostFs,
    path: hostFs.path,
    real: (path) => realpath(path),
    realOrNull,
    isFile: async (path) => (await stat(path)).isFile(),
    exists: fileExists,
    within: isWithin,
    notFound: isNotFound
};

export function uiDiskOn(fs: ProjectFs): UiDisk {
    if (fs.place.kind === 'machine') {
        return MACHINE_DISK;
    }
    const paths = fs.path;
    return {
        fs,
        path: paths,
        real: (path) => fs.realpath(path),
        realOrNull: (path) => fs.realpath(path).catch(() => null),
        isFile: async (path) => (await fs.stat(path)).kind === 'file',
        exists: (path) =>
            fs.lstat(path).then(
                () => true,
                () => false
            ),
        within: (root, path) => {
            const rest = paths.relative(root, path);
            return rest !== '..' && !rest.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rest);
        },
        notFound: (error) => error instanceof ProjectFsError && error.code === 'not-found'
    };
}

/* What the chats' UI hosts know of the file systems; absent, every project is on the machine. */
export interface UiDiskHost {
    fsOf?(projectId: string): ProjectFs;
}

/* The disk of a project, refused as unavailable with the reason while its environment is not ready. */
export function uiDiskOf(host: UiDiskHost, projectId: string): UiDisk {
    if (host.fsOf === undefined) {
        return MACHINE_DISK;
    }
    try {
        return uiDiskOn(host.fsOf(projectId));
    } catch (e) {
        throw new ChatUiRefusal('access-unavailable', errorText(e));
    }
}

/* Runs `work` with git on the disk's file system, so a project inside reads its repositories there. */
export function onUiDisk<T>(disk: UiDisk, work: () => Promise<T>): Promise<T> {
    return onProjectFs(disk.fs, work);
}
