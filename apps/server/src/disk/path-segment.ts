/* Whether a value can be one name in a path: an id from the wire that becomes a folder or file name must pass this first. */
export function isPathSegment(value: string): boolean {
    return value !== '' && value !== '.' && !/[/\\\0]/.test(value) && !value.includes('..');
}

// Names Windows keeps for devices, with or without an extension.
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i;

/*
 * Whether a name that came from elsewhere can name one new entry in a folder of this machine. A backslash is refused on
 * every machine, since a legal name on Linux with one climbs out of the folder on Windows; a colon, a device and a name
 * that ends in a dot or space, which Windows drops, only there.
 */
export function isFileName(name: string, platform: NodeJS.Platform = process.platform): boolean {
    if (name === '' || name === '.' || name === '..' || /[/\\\0]/.test(name)) {
        return false;
    }
    return platform !== 'win32' || !(name.includes(':') || /[. ]$/.test(name) || WINDOWS_DEVICE.test(name));
}
