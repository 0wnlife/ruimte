import { CodedError } from '@adecore/agents';

/*
 * Why a call through a `ProjectFs` failed. Only `not-found` and `not-a-directory` say something about the path; every
 * other code says the question was not answered, so nobody may read it as "not there" (`isAbsent`).
 */
export type FsErrorCode =
    | 'not-found'
    | 'not-a-directory'
    | 'exists'
    // Outside the folders an environment shares.
    | 'outside-root'
    // The system does not let this user.
    | 'denied'
    // A rename or a link between two mounts, which takes a copy instead.
    | 'cross-device'
    | 'too-large'
    // The program or its folder could not be found or started.
    | 'not-started'
    | 'canceled'
    | 'timeout'
    // The environment's file guest is gone, and every call to it fails from here on.
    | 'ended'
    // The environment is not ready, so there is no file system to ask.
    | 'not-ready'
    | 'failed';

export class ProjectFsError extends CodedError<FsErrorCode> {}

/* Whether a failure means that nothing stands at the path. */
export function isAbsent(error: unknown): boolean {
    return error instanceof ProjectFsError && (error.code === 'not-found' || error.code === 'not-a-directory');
}

/* The answer, or null when nothing stands at the path; any other failure is thrown. */
export async function orAbsent<T>(answer: Promise<T>): Promise<T | null> {
    try {
        return await answer;
    } catch (error) {
        if (isAbsent(error)) {
            return null;
        }

        throw error;
    }
}

/* Whether a failure means that this path cannot be seen from here, though something may stand there. */
export function isHidden(error: unknown): boolean {
    return error instanceof ProjectFsError && (error.code === 'outside-root' || error.code === 'denied');
}

/* Whether a failure is of the environment itself, which did not answer: it says nothing of any path, now or later. */
export function isUnanswered(error: unknown): boolean {
    return error instanceof ProjectFsError && (error.code === 'ended' || error.code === 'not-ready' || error.code === 'timeout');
}

/*
 * What a folder on the way through a tree holds, for a walk that goes on without the ones it cannot read: null when it went
 * away, `unread` when it is there and may hold something. An environment that does not answer ends the walk.
 */
export async function orUnread<T>(answer: Promise<T>): Promise<T | 'unread' | null> {
    try {
        return await orAbsent(answer);
    } catch (error) {
        if (isUnanswered(error)) {
            throw error;
        }

        return 'unread';
    }
}

/* `orAbsent` that takes a hidden path as nothing too, for a caller that goes by what it can see. */
export async function orUnseen<T>(answer: Promise<T>): Promise<T | null> {
    try {
        return await orAbsent(answer);
    } catch (error) {
        if (isHidden(error)) {
            return null;
        }

        throw error;
    }
}

/* What a Node error code means to a caller of the port. */
export function fsErrorOf(error: unknown): ProjectFsError {
    if (error instanceof ProjectFsError) {
        return error;
    }

    const code = (error as NodeJS.ErrnoException | null)?.code;
    const message = error instanceof Error ? error.message : String(error);

    switch (code) {
        case 'ENOENT':
            return new ProjectFsError('not-found', message);
        case 'EEXIST':
        case 'ENOTEMPTY':
            return new ProjectFsError('exists', message);
        case 'ENOTDIR':
            return new ProjectFsError('not-a-directory', message);
        case 'EACCES':
        case 'EPERM':
            return new ProjectFsError('denied', message);
        case 'EXDEV':
            return new ProjectFsError('cross-device', message);
        default:
            return new ProjectFsError('failed', message);
    }
}
