import { extname } from 'node:path';
import { DEVICE_MEDIA_IMAGES, DEVICE_MEDIA_VIDEOS, type DeviceAction } from '@ruimte/contracts';
import { DeviceError } from './device-error.ts';

/* The paths on the machine a device action reads, which the daemon checks before any backend sees them. */
export function actionPaths(action: DeviceAction): string[] {
    switch (action.action) {
        case 'installApp':
            return [action.path];
        case 'addMedia':
            return [...action.paths];
        case 'setCamera':
            return action.path === undefined ? [] : [action.path];
        default:
            return [];
    }
}

/* The same action with every path of `actionPaths` as another place goes by it. */
export function mapActionPaths(action: DeviceAction, map: (path: string) => string): DeviceAction {
    switch (action.action) {
        case 'installApp':
            return { ...action, path: map(action.path) };
        case 'addMedia':
            return { ...action, paths: action.paths.map(map) };
        case 'setCamera':
            return action.path === undefined ? action : { ...action, path: map(action.path) };
        default:
            return action;
    }
}

export function requireExtension(path: string, allowed: readonly string[], takes: string): void {
    const extension = extname(path.replace(/\/+$/, '')).toLowerCase();
    if (!allowed.includes(extension)) {
        throw new DeviceError('device-path-refused', `${path} is not something this device takes: it takes ${takes}`);
    }
}

export function requireMedia(paths: readonly string[]): void {
    for (const path of paths) {
        requireExtension(path, [...DEVICE_MEDIA_IMAGES, ...DEVICE_MEDIA_VIDEOS], 'png, jpg, jpeg, heic, gif, mp4 or mov');
    }
}

export function isVideo(path: string): boolean {
    return DEVICE_MEDIA_VIDEOS.includes(extname(path).toLowerCase());
}
