import { createHash } from 'node:crypto';
import {
    DEVICE_PROJECTS_MAX,
    DeviceInfoSchema,
    DeviceInsideSchema,
    deviceTools,
    type DeviceAction,
    type DeviceInfo,
    type DeviceInside,
    type DeviceTool
} from '@ruimte/contracts';
import type { Timers } from '../timers.ts';
import { AdbShellSource } from './adb-shell-source.ts';
import { AndroidBackend } from './android.ts';
import { DeviceError } from './device-error.ts';
import { actionPaths, mapActionPaths } from './device-paths.ts';
import { controlInside, InsideScrcpyServer } from './inside-control.ts';
import { avdsInside, emulatorInside } from './inside-emulator.ts';
import type { InsideDevicePlace } from './inside-place.ts';
import { adbInside, bytesInside, simctlInside, simulatorShotInside } from './inside-runners.ts';
import type { InsideDeviceTools } from './inside-tools.ts';
import { IosSimulatorBackend } from './ios-simulator.ts';
import type { DeviceBackend } from './manager.ts';

/*
 * What reaches a device inside: everything through its SDK there. A live picture, a recording and the camera need a
 * socket held open to the machine's loopback or its files, so a device inside has none of them; its shots and its
 * elements are what an agent sees.
 */
const NOT_INSIDE: ReadonlySet<DeviceTool> = new Set(['record', 'camera']);
/* A simulator's helper runs on the Mac it belongs to, so inside only what `simctl` does alone. */
const SIMULATOR_INSIDE: ReadonlySet<DeviceTool> = new Set([
    'openUrl',
    'launchApp',
    'terminateApp',
    'appearance',
    'textSize',
    'location',
    'clearLocation',
    'permissions',
    'push',
    'capture',
    'statusBar',
    'installApp',
    'addMedia'
]);

const INSIDE_MARK = '-inside-';

/* A short tag of a place, so its backend and device ids never equal the machine's or those of another place. */
export function insideTag(key: string): string {
    return createHash('sha256').update(key).digest('hex').slice(0, 12);
}

/* The backend id a backend inside has: the inner one's, marked with the place. */
export function insideBackendId(innerId: string, key: string): string {
    return `${innerId}${INSIDE_MARK}${insideTag(key)}`;
}

/* Whether a backend id is one of a place, also of one that is gone. */
export function isInsideBackendId(backendId: string): boolean {
    return backendId.includes(INSIDE_MARK);
}

/* What of the inner backend a device inside keeps. */
export interface InsideBackendOptions {
    /* Whether it takes taps, keys and text. */
    input: boolean;
    keeps(tool: DeviceTool): boolean;
    /* A png of the screen, for a backend whose own way does not reach inside. */
    screenshot?: (deviceId: string) => Promise<Uint8Array>;
}

/* Text an environment gave, cut to what the wire takes, so a long name there never makes the machine's own list invalid. */
function cut(text: string, schema: { maxLength: number | null }): string {
    return text.slice(0, schema.maxLength ?? undefined);
}

/* The environment and the projects a device of this place, or the reason there is none, is told with. */
export function insideMark(place: InsideDevicePlace): DeviceInside {
    return {
        environment: place.environment,
        title: cut(place.title, DeviceInsideSchema.shape.title),
        projects: place.projects().slice(0, DEVICE_PROJECTS_MAX)
    };
}

/*
 * A backend of the machine's kind running inside an environment: the same backend, its runners those inside, its ids
 * namespaced with the place (`inside-<tag>:<id>`), each device marked with the environment and the projects it belongs
 * to, and what needs the machine left out. Every path it is handed goes by here and is mapped as it is handed on.
 */
export function insideBackend(inner: DeviceBackend, place: InsideDevicePlace, options: InsideBackendOptions): DeviceBackend {
    const id = insideBackendId(inner.id, place.key);
    const prefix = `inside-${insideTag(place.key)}:`;
    const takesInput = options.input && inner.createSource !== undefined;
    const own = (deviceId: string): string => {
        if (!deviceId.startsWith(prefix)) {
            throw new DeviceError('device-not-found', `The device is not one of ${place.title}`);
        }
        return deviceId.slice(prefix.length);
    };
    const marked = (device: DeviceInfo): DeviceInfo => ({
        ...device,
        deviceId: `${prefix}${device.deviceId}`,
        backendId: id,
        name: cut(device.name, DeviceInfoSchema.shape.name),
        runtime: cut(device.runtime, DeviceInfoSchema.shape.runtime),
        inside: insideMark(place),
        capabilities: {
            ...device.capabilities,
            // The input is for agents, who see the device through its shots: a client sends none to a device it has no picture of.
            stream: false,
            input: device.capabilities.input && takesInput,
            tools: deviceTools(device).filter((tool) => options.keeps(tool))
        }
    });
    const screenshot = options.screenshot ?? inner.screenshot?.bind(inner);

    return {
        id,
        platform: inner.platform,
        ...(inner.kinds === undefined ? {} : { kinds: inner.kinds }),
        // One device the wire cannot carry, such as one with an endless id, is left out rather than failing the whole list.
        list: async () => (await inner.list()).map(marked).filter((device) => DeviceInfoSchema.safeParse(device).success),
        ...(inner.boot ? { boot: async (deviceId: string) => marked(await inner.boot!(own(deviceId))) } : {}),
        ...(inner.ready ? { ready: async (deviceId: string) => marked(await inner.ready!(own(deviceId))) } : {}),
        ...(inner.shutdown ? { shutdown: async (deviceId: string) => marked(await inner.shutdown!(own(deviceId))) } : {}),
        ...(inner.detail ? { detail: (deviceId: string) => inner.detail!(own(deviceId)) } : {}),
        ...(inner.action
            ? {
                  action: async (deviceId: string, action: DeviceAction, session, keep) => {
                      const there = new Map(await Promise.all(actionPaths(action).map(async (path) => [path, await place.toInside(path)] as const)));

                      return await inner.action!(
                          own(deviceId),
                          {
                              ...mapActionPaths(action, (path) => there.get(path)!),
                              backendId: inner.id,
                              deviceId: own(deviceId)
                          } as DeviceAction,
                          session,
                          keep
                      );
                  }
              }
            : {}),
        ...(takesInput ? { createSource: (deviceId: string) => inner.createSource!(own(deviceId)) } : {}),
        ...(screenshot ? { screenshot: (deviceId: string) => screenshot(own(deviceId)) } : {}),
        ...(takesInput && inner.type ? { type: (deviceId: string, text: string, keyboard) => inner.type!(own(deviceId), text, keyboard) } : {}),
        ...(inner.tree ? { tree: (deviceId: string) => inner.tree!(own(deviceId)) } : {}),
        ...(inner.closeTree ? { closeTree: (deviceId: string) => inner.closeTree!(own(deviceId)) } : {}),
        ...(inner.power ? { power: (deviceId: string) => inner.power!(own(deviceId)) } : {}),
        ...(inner.closeAll ? { closeAll: () => inner.closeAll!() } : {})
    };
}

/* The bytes of the pinned screen server beside Ruimte; null where there is none. */
export type ScrcpyServerBytes = (() => Promise<Uint8Array>) | null;

/*
 * The backends the tooling inside gives: Android through its adb, and simulators through its simctl. The screen
 * server is copied inside on first use. Without it an Android device there takes only what `input` in its shell does,
 * and its clipboard is out of reach.
 */
export function backendsInside(place: InsideDevicePlace, tools: InsideDeviceTools, scrcpyServer: ScrcpyServerBytes, timers: Timers): DeviceBackend[] {
    const backends: DeviceBackend[] = [];
    const sdk = tools.android;
    if (sdk !== null) {
        const run = adbInside(place);
        const server = scrcpyServer === null ? null : new InsideScrcpyServer(place, scrcpyServer);
        const android = new AndroidBackend({
            locate: () => sdk,
            run,
            runBytes: bytesInside(place),
            launch: emulatorInside(place, timers),
            readAvds: avdsInside(place),
            createSource: (adb, serial) =>
                new AdbShellSource(
                    async (script, stdin) => {
                        const ran = await run(adb, ['-s', serial, 'shell', script], stdin);
                        if (ran.exitCode !== 0) {
                            throw new DeviceError('adb-failed', ran.stderr.trim() || ran.stdout.trim() || 'adb failed');
                        }
                        return ran.stdout;
                    },
                    { control: server === null ? null : controlInside(place, server, adb, serial) }
                )
        });
        backends.push(insideBackend(android, place, { input: true, keeps: (tool) => !NOT_INSIDE.has(tool) && (tool !== 'clipboard' || server !== null) }));
    }
    if (tools.simctl) {
        backends.push(
            insideBackend(new IosSimulatorBackend(simctlInside(place), null, undefined, null, undefined, undefined, null, null), place, {
                input: false,
                keeps: (tool) => SIMULATOR_INSIDE.has(tool),
                screenshot: simulatorShotInside(place)
            })
        );
    }
    return backends;
}
