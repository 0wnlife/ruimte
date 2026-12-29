import { CodedError } from '@adecore/agents';
import { onProjectFs } from '../agent-calls/project-place.ts';
import { ProjectFsError, type FsErrorCode, type ProjectFs } from '../disk/project-fs.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { MACHINE_PLACE } from '../projects/untrusted.ts';

type ProjectFiles = Pick<ProjectStore, 'fsOf'>;

/* Whether this is the refusal of an instance that is not ready: nothing was looked at, and the same question is answered once it is. */
export function isNotReady(error: unknown): boolean {
    return error instanceof CodedError && error.code === 'environment-not-ready';
}

/* False only while the project lives in an instance that is not ready. A project that is gone will not get ready, so whoever asks hears that. */
export function filesReady(projects: ProjectFiles, projectId: string): boolean {
    try {
        projects.fsOf(projectId);
        return true;
    } catch (e) {
        return !isNotReady(e);
    }
}

/*
 * The instance stopped answering while work ran in it. No `CodedError`, since it answers nothing for good: the outbox
 * tries again, and a machine that asked hears `internal`, which it tries again too.
 */
export class FilesUnreachable extends Error {
    constructor(cause: ProjectFsError) {
        super(`The files of this project cannot be reached: ${cause.message}`, { cause });
        this.name = 'FilesUnreachable';
    }
}

const UNREACHABLE: ReadonlySet<FsErrorCode> = new Set(['ended', 'timeout']);

/*
 * Runs `work` with git where the project lives. Git and the path checks report an instance that went away as a failure
 * of their own, such as a folder that is no repository, so after a failure the project's folder is asked for once more.
 */
export async function onReachableFs<T>(fs: ProjectFs, folder: string, work: () => Promise<T>): Promise<T> {
    try {
        return await onProjectFs(fs, work);
    } catch (e) {
        if (fs.key !== MACHINE_PLACE) {
            await fs.stat(folder).catch((failure: unknown) => {
                if (failure instanceof ProjectFsError && UNREACHABLE.has(failure.code)) {
                    throw new FilesUnreachable(failure);
                }
            });
        }
        throw e;
    }
}

/*
 * The nodes whose work waits for the files of their project, each told once when its instance is ready. In memory only:
 * after a restart the link opens again, which asks for every result anew.
 */
export class FileWaits {
    private readonly projects: ProjectFiles;
    private readonly waiting = new Map<string, string>();

    constructor(projects: ProjectFiles) {
        this.projects = projects;
    }

    add(nodeId: string, projectId: string): void {
        this.waiting.set(nodeId, projectId);
    }

    drop(nodeId: string): void {
        this.waiting.delete(nodeId);
    }

    /* The nodes whose project can be read now, which wait no longer. */
    takeReady(): string[] {
        const ready = [...this.waiting].filter(([, projectId]) => filesReady(this.projects, projectId)).map(([nodeId]) => nodeId);
        for (const nodeId of ready) {
            this.waiting.delete(nodeId);
        }
        return ready;
    }
}
