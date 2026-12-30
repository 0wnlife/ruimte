import type { DeviceInfo, DeviceReference } from '@ruimte/contracts';

/*
 * Which device a line from a device node points at. The ids are the machine's, so `device` is what the
 * reference leads to among the devices there are now, and null says that none is it. `unreadable`
 * is why the devices could not be listed, so nobody takes that for a device that is gone.
 */
export function renderDevice(reference: DeviceReference, device: DeviceInfo | null | { unreadable: string }): string {
    const lines = [`# Device: ${reference.name}`, '', `platform: ${reference.platform}`, `kind: ${reference.kind}`, `runtime: ${reference.runtime}`];

    if (device !== null && 'unreadable' in device) {
        return [...lines, '', `The devices of this machine could not be read: ${device.unreadable}`].join('\n');
    }

    if (device === null) {
        return [
            ...lines,
            '',
            'This machine has no such device right now: a phone that is unplugged or a simulator that was removed is not there to be found, so nothing can be put on it until it is back.'
        ].join('\n');
    }

    return [...lines, `state: ${device.state}`, `deviceId: ${device.deviceId}`, `backendId: ${device.backendId}`].join('\n');
}
