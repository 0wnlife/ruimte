import { describe, expect, test } from 'bun:test';
import {
    DeviceInfoSchema,
    deviceButtons,
    deviceMatches,
    deviceReachable,
    deviceOf,
    devicePermissions,
    deviceReferenceOf,
    deviceTools,
    storedDeviceOf,
    type DeviceInfo
} from './device.ts';
import { liveStreamContentType, liveStreamFormatOf } from './live-stream.ts';

describe('device contracts', () => {
    test('reads what a device announces and keeps only what this version knows', () => {
        const emulator: DeviceInfo = DeviceInfoSchema.parse({
            deviceId: 'Pixel_9_Pro_API_35',
            backendId: 'android',
            platform: 'android',
            kind: 'simulator',
            name: 'Pixel 9 Pro API 35',
            runtime: 'API 35',
            state: 'booted',
            capabilities: {
                boot: true,
                shutdown: true,
                stream: true,
                input: true,
                screenshot: false,
                buttons: ['back', 'home', 'crown'],
                tools: ['appearance', 'hologram'],
                permissions: ['camera', 'telepathy']
            }
        });
        expect(deviceButtons(emulator)).toEqual(['back', 'home']);
        expect(deviceTools(emulator)).toEqual(['appearance']);
        expect(devicePermissions(emulator)).toEqual(['camera']);
    });

    test('gives a device without lists the buttons of an iPhone and no tools', () => {
        const capabilities = { boot: true, shutdown: true, stream: true, input: true, screenshot: true };
        expect(deviceButtons({ capabilities })).toEqual(['home', 'swipeHome', 'appSwitcher', 'lock', 'siri']);
        expect(deviceTools({ capabilities })).toEqual([]);
    });

    test('names the format of a stream by its content type', () => {
        expect(liveStreamFormatOf(liveStreamContentType('h264'))).toBe('h264');
        expect(liveStreamFormatOf('application/x-ruimte-jpeg-stream')).toBe('jpeg');
        expect(liveStreamFormatOf('video/mp4')).toBeNull();
    });
});

describe('which device a node or view shows', () => {
    const OWN: DeviceInfo = {
        deviceId: 'Pixel_8',
        backendId: 'android',
        platform: 'android',
        kind: 'simulator',
        name: 'Pixel 8',
        runtime: 'API 35',
        state: 'booted',
        capabilities: { boot: true, shutdown: true, stream: true, input: true, screenshot: true }
    };
    const INSIDE: DeviceInfo = { ...OWN, deviceId: 'inside', inside: { environment: 'dev', title: 'Dev box', projects: ['atlas', 'borealis'] } };

    test('a device of the machine and one inside with the same name are two devices', () => {
        expect(deviceMatches(OWN, deviceReferenceOf(OWN), 'atlas')).toBe(true);
        expect(deviceMatches(OWN, deviceReferenceOf(OWN), null)).toBe(true);
        expect(deviceMatches(INSIDE, deviceReferenceOf(INSIDE), 'atlas')).toBe(true);
        expect(deviceMatches(OWN, deviceReferenceOf(INSIDE), 'atlas')).toBe(false);
        expect(deviceMatches(INSIDE, deviceReferenceOf(OWN), 'atlas')).toBe(false);
        expect(deviceMatches(INSIDE, { ...deviceReferenceOf(INSIDE), inside: { environment: 'other' } }, 'atlas')).toBe(false);
    });

    test('a device inside is one of the projects its environment holds, and of no other project with an environment of that kind', () => {
        expect(deviceMatches(INSIDE, deviceReferenceOf(INSIDE), 'borealis')).toBe(true);
        expect(deviceMatches(INSIDE, deviceReferenceOf(INSIDE), 'cascade')).toBe(false);
        expect(deviceMatches(INSIDE, deviceReferenceOf(INSIDE), null)).toBe(false);
        expect(deviceReachable(INSIDE, 'cascade')).toBe(false);
        expect(deviceReachable(OWN, null)).toBe(true);
    });

    test('a reference carries nothing of this machine, so a project file names the same device on another', () => {
        expect(deviceReferenceOf(INSIDE).inside).toEqual({ environment: 'dev' });
    });

    test('where it lives is stored beside the device, whose own keys stay the ones every version knows', () => {
        const stored = storedDeviceOf(deviceReferenceOf(INSIDE));

        expect(Object.keys(stored.device).toSorted()).toEqual(['kind', 'name', 'platform', 'runtime']);
        expect(deviceOf(stored)).toEqual(deviceReferenceOf(INSIDE));
        expect(storedDeviceOf(deviceReferenceOf(OWN))).toEqual({ device: deviceReferenceOf(OWN) });
    });

    test('a device an older version picked since is one of the machine', () => {
        const { device, deviceInside } = storedDeviceOf(deviceReferenceOf(INSIDE));
        const picked = { ...device, name: 'Pixel 9' };

        expect(deviceOf({ device: picked, deviceInside })).toEqual(picked);
    });
});
