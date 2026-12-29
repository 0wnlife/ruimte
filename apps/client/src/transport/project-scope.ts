import { REQUEST_SCHEMAS, type FsChangedEvent, type GitChangedEvent, type GitStatusEvent, type GitWorktreesEvent, type RequestType } from '@ruimte/contracts';
import { insideRootsOf, isInsideRoots } from '@/paths/project-platform';
import { useProject } from '@/state/project';
import type { ConnectionState } from '../transport-api/transport';
import { machineAnswers } from './features';

/*
 * A project that lives inside an environment names its files by paths inside it, which can equal paths on the
 * machine. So every file, byte and git request of such a project carries its id, and the machine answers it there,
 * never from its own disk. This is decided here, once for every request a window sends, rather than at each of the
 * hundred places that ask about a file: a request names the project when it is a file, byte, archive or git request,
 * its payload takes a `projectId`, and its path is an absolute POSIX path. A path outside the project's own folders goes
 * inside too, where the machine refuses it: read from the machine's disk, a log an agent wrote to `/tmp` inside would be
 * another file. What means the machine's own disk says so (`onMachineDisk`). That includes what needs a file on the
 * machine (`fs.reveal`, which copies it out there) and a clone or a folder completion inside. A machine project, and a
 * machine from before projects inside environments, gets exactly the payload it was given.
 */

// The fields a file or git request names its place by.
const PATH_FIELDS = ['path', 'cwd', 'folder', 'repo'] as const;

// The requests that name a place by its path alone: whole areas, and single ones of others.
const SCOPED_AREAS = ['fs.', 'git.', 'archive.'] as const;
const SCOPED_REQUESTS: ReadonlySet<RequestType> = new Set<RequestType>(['bytes.read', 'provenance.commits']);

// Requests that name absolute folders in a `paths` list; elsewhere `paths` are relative to a `cwd`.
const LISTED_PATHS: ReadonlySet<RequestType> = new Set<RequestType>(['git.identity', 'git.workingAgents']);

/*
 * Requests that let go of what an earlier project may have held: they come after the window went on to another project,
 * so a path the open one does not own is of the machine, as it was when the watch began.
 */
const RELEASES: ReadonlySet<RequestType> = new Set<RequestType>(['fs.unwatch', 'git.unwatch']);

/* A payload about the machine's own disk, also while the open project lives inside an environment. */
export function onMachineDisk<T extends object>(payload: T): T & { projectId: undefined } {
    // Present and undefined: `scopeRequest` leaves a payload that names its project alone, and the wire drops the key.
    return { ...payload, projectId: undefined };
}

/* The open project when it lives inside an environment on this machine, with the folders it owns there; null for every other. */
function insideProject(endpointId: string, connection: Pick<ConnectionState, 'features'> | undefined): { projectId: string; roots: string[] } | null {
    const { current, currentEndpointId } = useProject.getState();
    if (current === null || current.location === undefined || currentEndpointId !== endpointId || !machineAnswers(connection, 'environment.browse')) {
        return null;
    }
    return { projectId: current.projectId, roots: insideRootsOf(current.folder, current.location.worktreeRoots) };
}

/*
 * Whether an event from a machine that names a path is about what a window shows of it: one from inside the open
 * project's environment carries that project's id, and one of the machine's own disk none, so two folders at the same
 * path, one inside and one on the machine, never wake each other's readers.
 */
function isOwnEvent(endpointId: string, payload: { projectId?: string | undefined }): boolean {
    const { current, currentEndpointId } = useProject.getState();
    if (current !== null && current.location !== undefined && currentEndpointId === endpointId) {
        return payload.projectId === current.projectId;
    }
    return payload.projectId === undefined;
}

export function isOwnFsChange(endpointId: string, payload: Pick<FsChangedEvent, 'projectId'>): boolean {
    return isOwnEvent(endpointId, payload);
}

/* The same for `git.status`, `git.changed` and `git.worktrees`. */
export function isOwnGitEvent(endpointId: string, payload: Pick<GitStatusEvent | GitChangedEvent | GitWorktreesEvent, 'projectId'>): boolean {
    return isOwnEvent(endpointId, payload);
}

function takesProjectId(type: RequestType): boolean {
    const payload = (REQUEST_SCHEMAS[type] as { payload: { shape?: Record<string, unknown> } }).payload;
    return payload.shape !== undefined && 'projectId' in payload.shape;
}

function namedPaths(type: RequestType, payload: Record<string, unknown>): string[] {
    const named = PATH_FIELDS.map((field) => payload[field]);
    const listed = LISTED_PATHS.has(type) && Array.isArray(payload.paths) ? payload.paths : [];
    return [...named, ...listed].filter((value): value is string => typeof value === 'string');
}

/* A path inside an environment is POSIX on every machine, so one of a Windows machine is never of the project. */
function isPosixPath(path: string): boolean {
    return path.startsWith('/');
}

/* The project id a path travels with while the open project lives inside an environment, for a URL the machine serves it at. */
export function insideProjectIdFor(endpointId: string, connection: Pick<ConnectionState, 'features'> | undefined, path: string): string | null {
    const inside = insideProject(endpointId, connection);
    return inside !== null && isPosixPath(path) ? inside.projectId : null;
}

/* The payload as it goes to the machine, with the open project's id when that lives inside an environment. */
export function scopeRequest(endpointId: string, connection: Pick<ConnectionState, 'features'> | undefined, type: RequestType, payload: unknown): unknown {
    if (!SCOPED_AREAS.some((area) => type.startsWith(area)) && !SCOPED_REQUESTS.has(type)) {
        return payload;
    }
    if (payload === null || typeof payload !== 'object') {
        return payload;
    }
    const inside = insideProject(endpointId, connection);
    if (inside === null) {
        return payload;
    }
    const fields = payload as Record<string, unknown>;
    if (type === 'bytes.read') {
        const resource = fields.resource as { kind?: unknown; path?: unknown; projectId?: unknown } | undefined;
        if (resource?.kind !== 'file' || typeof resource.path !== 'string' || 'projectId' in resource || !isPosixPath(resource.path)) {
            return payload;
        }
        return { ...fields, resource: { ...resource, projectId: inside.projectId } };
    }
    const paths = namedPaths(type, fields);
    const isInside = RELEASES.has(type) ? (path: string) => isInsideRoots(inside.roots, path) : isPosixPath;
    if (!paths.some(isInside) || 'projectId' in fields || !takesProjectId(type)) {
        return payload;
    }
    return { ...fields, projectId: inside.projectId };
}
