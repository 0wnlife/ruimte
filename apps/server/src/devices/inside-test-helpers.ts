import type { PlaceKey } from '../disk/place-key.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { locationKey } from '../environments/location.ts';
import type { InsideDevicePlace } from './inside-place.ts';
import type { DeviceBackend, InsideBackends } from './manager.ts';

export const INSIDE_FOLDER = '/workspaces/atlas';
export const INSIDE_LOCATION = { environment: 'dev', instance: 'box' };
export const INSIDE_KEY = locationKey(INSIDE_LOCATION);

/* A ready instance with one project open in it, on these files. */
export function insidePlaceOn(fs: ProjectFs, changes: Partial<InsideDevicePlace> = {}): InsideDevicePlace {
    return {
        key: INSIDE_KEY,
        ...INSIDE_LOCATION,
        title: 'Dev box',
        loginPath: '',
        fs,
        folders: () => [INSIDE_FOLDER],
        roots: async () => [INSIDE_FOLDER, '/workspaces/worktree/atlas'],
        ...changes
    };
}

/* One instance with these backends, already looked in. */
export function insideOf(key: PlaceKey, backends: readonly DeviceBackend[]): InsideBackends {
    const known = (backendId: string): DeviceBackend | undefined => backends.find((backend) => backend.id === backendId);
    return {
        survey: async () => ({ devices: (await Promise.all(backends.map((backend) => backend.list()))).flat(), unavailable: [], answered: true }),
        at: async (place) => (place === key ? backends : []),
        known,
        resolve: async (backendId) => known(backendId),
        onGone: () => undefined,
        closeAll: () => undefined
    };
}
