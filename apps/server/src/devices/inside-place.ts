import type { PlaceKey } from '../disk/place-key.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { DeviceError } from './device-error.ts';

/*
 * An instance that is ready, as its devices reach it. What is made for an instance is kept for as long as it is ready,
 * while projects open and close there, so the folders are asked at every use and never copied.
 */
export interface InsideDevicePlace {
    /* `locationKey` of the instance. */
    key: PlaceKey;
    environment: string;
    instance: string;
    title: string;
    /* The PATH of a login shell there (`Placement.path`); empty keeps the guest's own. */
    loginPath: string;
    fs: ProjectFs;
    /* The folders of the projects that are open there now. */
    folders(): readonly string[];
    /* The folders there a device may take a file from now: those of its open projects and their worktree roots. */
    roots(): Promise<readonly string[]>;
}

/* A folder there a program can run in: one of an open project, since the guest reaches nothing else. */
export function cwdInside(place: InsideDevicePlace): string {
    const [folder] = place.folders();
    if (folder === undefined) {
        throw new DeviceError('device-environment-unavailable', `No project is open inside ${place.title}, so its devices are out of reach`);
    }
    return folder;
}
