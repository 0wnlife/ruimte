import { tmpdir } from 'node:os';
import { copyOut, DEVICE_BUNDLE_MAX_ENTRIES, type CopiedOut } from '../disk/copy-out.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { DeviceError } from './device-error.ts';

export type { CopiedOut } from '../disk/copy-out.ts';

// What one file or app bundle from inside an environment may weigh, so a device action never fills the machine's disk.
export const DEVICE_COPY_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/*
 * The copy a device of this machine reads instead of a file in a folder that a process inside can write. By its path here
 * that process could put a link in its place between the check and the read, to any file of the person. `refuse` rejects a
 * path of the machine no device may be handed, and hears each file of a bundle.
 */
export async function copySharedForDevice(
    { fs, path }: { fs: ProjectFs; path: string },
    refuse: (path: string) => Promise<void>,
    prefix: string,
    temp?: string
): Promise<CopiedOut> {
    // By its real path, whose name says what the file is where a link has another one.
    return await copyOutForDevice(fs, await fs.realpath(path), prefix, temp, refuse);
}

/*
 * Copies a file or an app bundle from inside an environment to a folder of its own in the machine's temporary folder,
 * which a device may take a path from, since a device runs on the machine and reads only its disk. `real` is the
 * path inside as the device rules judged it there (`checkDevicePath` with the project's `ProjectFs`). The copy keeps
 * the name, whose extension says what the device takes. A link in a bundle is refused, never followed or copied. What the
 * environment shows of this machine is copied only when `judgeOwn` is there to judge it. `prefix` names the folder (`devicePrefixOf`).
 */
export function copyOutForDevice(
    fs: ProjectFs,
    real: string,
    prefix: string,
    temp: string = tmpdir(),
    judgeOwn?: (path: string) => Promise<void>
): Promise<CopiedOut> {
    return copyOut(fs, real, temp, {
        maxBytes: DEVICE_COPY_MAX_BYTES,
        maxEntries: DEVICE_BUNDLE_MAX_ENTRIES,
        links: 'refuse',
        refuse: (message) => new DeviceError('device-path-refused', `${message}, for a device`),
        ...(judgeOwn === undefined ? {} : { judgeOwn }),
        prefix
    });
}
