import { tmpdir } from 'node:os';
import { copyOut, DEVICE_FILE_PREFIX, type CopiedOut } from '../disk/copy-out.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { DeviceError } from './device-error.ts';

export type { CopiedOut } from '../disk/copy-out.ts';

// What one file or app bundle from inside an environment may weigh, so a device action never fills the machine's disk.
export const DEVICE_COPY_MAX_BYTES = 2 * 1024 * 1024 * 1024;
// An app bundle has many files, but never this many.
export const DEVICE_COPY_MAX_ENTRIES = 20_000;

/*
 * Copies a file or an app bundle from inside an environment to a folder of its own in the machine's temporary folder,
 * which a device may take a path from, since a device runs on the machine and reads only its disk. `real` is the
 * path inside as the device rules judged it there (`checkDevicePath` with the project's `ProjectFs`). The copy keeps
 * the name, whose extension says what the device takes. A link in a bundle is refused, never followed or copied.
 */
export function copyOutForDevice(fs: ProjectFs, real: string, temp: string = tmpdir()): Promise<CopiedOut> {
    return copyOut(fs, real, temp, {
        maxBytes: DEVICE_COPY_MAX_BYTES,
        maxEntries: DEVICE_COPY_MAX_ENTRIES,
        links: 'refuse',
        refuse: (message) => new DeviceError('device-path-refused', `${message}, for a device`),
        prefix: DEVICE_FILE_PREFIX
    });
}
