import { projectKey } from '../disk/place-key.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { pathInside, type InsideDevicePlace, type InsideWork } from './inside-place.ts';
import type { DeviceBackend, InsideBackends, InsideSurvey } from './manager.ts';

/* A project of the machine and the path its environment shows its folder at. */
export const INSIDE_PROJECT = 'atlas';
export const INSIDE_FOLDER = '/home/dev/atlas';
export const INSIDE_SHOWN = '/workspaces/atlas';
export const INSIDE_KEY = 'dev container-1';

/* A project's way into this guest, its folder shown there. */
export function workOn(guest: ProjectFs, projectId = INSIDE_PROJECT, folder = INSIDE_FOLDER, shown = INSIDE_SHOWN): InsideWork {
    return { folder, fs: new MountedFs(guest, { life: 1, title: 'Dev box', paths: new PathMap(projectKey(projectId), [{ host: folder, inside: shown }]) }) };
}

/* A place that is ready with one project running in it, on these files. */
export function insidePlaceOn(guest: ProjectFs, changes: Partial<InsideDevicePlace> = {}): InsideDevicePlace {
    const work = workOn(guest);

    return {
        key: INSIDE_KEY,
        environment: 'dev',
        title: 'Dev box',
        loginPath: '',
        projects: () => [INSIDE_PROJECT],
        work: () => work,
        toInside: (path) => pathInside([work], path, 'Dev box', async () => undefined),
        ...changes
    };
}

/* The environment of one project with these backends, already looked in; `refusal` is why it cannot be asked. */
export function insideOf(projectId: string, backends: readonly DeviceBackend[], refusal: () => string | null = () => null): InsideBackends {
    const known = (backendId: string): DeviceBackend | undefined => backends.find((backend) => backend.id === backendId);

    const survey = async (): Promise<InsideSurvey> => ({
        devices: (await Promise.all(backends.map((backend) => backend.list()))).flat(),
        unavailable: [],
        answered: true
    });

    return {
        survey,
        surveyOf: async (asked) => (asked === projectId ? await survey() : { devices: [], unavailable: [], answered: false }),
        refusal: (asked) => (asked === projectId ? refusal() : null),
        of: async (asked) => (asked === projectId ? backends : []),
        known,
        resolve: async (backendId) => known(backendId),
        onGone: () => undefined,
        closeAll: () => undefined
    };
}
