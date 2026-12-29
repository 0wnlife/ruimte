import { REQUEST_SCHEMAS, type FsChangedEvent, type RequestType } from '@ruimte/contracts';
import { insideRootsOf, isInsideRoots } from '@/paths/project-platform';
import { useProject } from '@/state/project';
import type { ConnectionState } from '../transport-api/transport';
import { machineAnswers } from './features';

/*
 * A project that lives inside an environment names its files by paths inside it, which can equal paths on the
 * machine. So every file, byte and git request of such a project carries its id, and the machine answers it there,
 * never from its own disk. This is decided here, once for every request a window sends, rather than at each of the
 * hundred places that ask about a file: a request names the project when it is a file, byte, archive or git request,
 * its payload takes a `projectId`, and its path lies in the folders the project owns inside. That includes what needs a
 * file on the machine (`fs.reveal`, which copies it out there) and a clone or a folder completion inside. A machine project, and a
 * machine from before projects inside environments, gets exactly the payload it was given.
 */

// The fields a file or git request names its place by.
const PATH_FIELDS = ['path', 'cwd', 'folder', 'repo'] as const;

// Requests that name absolute folders in a `paths` list; elsewhere `paths` are relative to a `cwd`.
const LISTED_PATHS: ReadonlySet<RequestType> = new Set<RequestType>(['git.identity', 'git.workingAgents']);

/* The open project inside an environment on this machine, with the folders it owns there; null for every other. */
function insideProject(endpointId: string, connection: Pick<ConnectionState, 'features'> | undefined): { projectId: string; roots: string[] } | null {
    const { current, currentEndpointId } = useProject.getState();
    if (current === null || current.location === undefined || currentEndpointId !== endpointId || !machineAnswers(connection, 'environment.browse')) {
        return null;
    }
    return { projectId: current.projectId, roots: insideRootsOf(current.folder, current.location.worktreeRoot) };
}

/*
 * Whether an `fs.changed` from a machine is about the files a window shows of it: a watch inside the open project's
 * environment carries that project's id, and one on the machine's own disk none, so two folders at the same path, one
 * inside and one on the machine, never wake each other's readers.
 */
export function isOwnFsChange(endpointId: string, payload: Pick<FsChangedEvent, 'projectId'>): boolean {
    const { current, currentEndpointId } = useProject.getState();
    if (current !== null && current.location !== undefined && currentEndpointId === endpointId) {
        return payload.projectId === current.projectId;
    }
    return payload.projectId === undefined;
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

/* The project id a path of the open project inside an environment travels with, for a URL the machine serves it at. */
export function insideProjectIdFor(endpointId: string, connection: Pick<ConnectionState, 'features'> | undefined, path: string): string | null {
    const inside = insideProject(endpointId, connection);
    return inside !== null && isInsideRoots(inside.roots, path) ? inside.projectId : null;
}

/* The payload as it goes to the machine, with the project's id for a path inside. */
export function scopeRequest(endpointId: string, connection: Pick<ConnectionState, 'features'> | undefined, type: RequestType, payload: unknown): unknown {
    if (!type.startsWith('fs.') && !type.startsWith('git.') && !type.startsWith('archive.') && type !== 'bytes.read') {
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
        if (resource?.kind !== 'file' || typeof resource.path !== 'string' || resource.projectId !== undefined || !isInsideRoots(inside.roots, resource.path)) {
            return payload;
        }
        return { ...fields, resource: { ...resource, projectId: inside.projectId } };
    }
    const paths = namedPaths(type, fields);
    if (!paths.some((path) => isInsideRoots(inside.roots, path))) {
        return payload;
    }
    // One request runs in one place, so a list that also names folders of the machine stays on the machine.
    if (LISTED_PATHS.has(type) && !paths.every((path) => isInsideRoots(inside.roots, path))) {
        return payload;
    }
    if (fields.projectId !== undefined || !takesProjectId(type)) {
        return payload;
    }
    return { ...fields, projectId: inside.projectId };
}
