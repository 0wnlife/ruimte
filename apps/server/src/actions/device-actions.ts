import { CodedError } from '@adecore/agents';
import { ToolRefusal } from '@adecore/agents/context';
import type { ActionHandlers, ActionInput } from '@ruimte/actions';
import { deviceButtons, deviceOf, deviceReferenceOf, isCanvasView, type DeviceInfo, type DeviceReference } from '@ruimte/contracts';
import { field, orNote, type AgentHost } from '../agent-calls/host.ts';
import { checkDevicePath } from '../agent-calls/project-paths.ts';
import { callerFilesOf, onProjectFs } from '../agent-calls/project-place.ts';
import { refuseOtherMachine } from '../canvas/remote-node.ts';
import type { DeviceActionBody } from '../devices/agent-driver.ts';
import type { DeviceDriveHost } from '../devices/agent-host.ts';
import { copyOutForDevice, type CopiedOut } from '../devices/inside-files.ts';
import { locationKey } from '../environments/location.ts';
import type { ServerActionContext } from './context.ts';

const NO_DEVICES = 'This machine has no simulator, emulator or phone right now; the person brings one';

/* What an id an agent gave names: the device a node or a view points at, or one of this machine by its id, null when this machine lacks it now. */
interface DeviceTarget {
    reference: DeviceReference;
    device: DeviceInfo | null;
}

function driverOf(host: AgentHost): DeviceDriveHost {
    if (!host.devices) {
        throw new ToolRefusal('unavailable', 'This machine has no devices to operate');
    }
    return host.devices;
}

/* One device of this machine as device list prints it, by the id every other device action takes; one inside an environment says which. */
export function machineDeviceLine({
    inside,
    ...device
}: Pick<DeviceInfo, 'deviceId' | 'name' | 'platform' | 'kind' | 'runtime' | 'state'> & { inside?: string }): string {
    return `device\t${device.deviceId}\t${field(device.name)}\t${device.platform}\t${device.kind}\t${field(device.runtime)}\t${device.state}${inside === undefined ? '' : `\tinside ${field(inside)}`}`;
}

/* The key of the instance of an environment a device lives in; null for one of the machine. */
function placeOfDevice(device: DeviceInfo): string | null {
    return device.inside === undefined ? null : locationKey(device.inside);
}

/*
 * The instance the caller's effective project lives in (`callerFilesOf`); null on the machine. One that is not ready
 * fails with its reason, since taking the caller for one on the machine would hand it the machine's devices.
 */
function callerPlace({ host, place }: ServerActionContext, caller: string): string | null {
    const { key } = callerFilesOf(host.projects, caller, place).fs;
    return key === 'machine' ? null : key;
}

/*
 * The devices an agent reaches: the machine's, and those inside the instance its project lives in, which come first.
 * A device inside another instance is not one of its devices.
 */
function devicesFor(devices: readonly DeviceInfo[], place: string | null): DeviceInfo[] {
    const visible = devices.filter((device) => device.inside === undefined || placeOfDevice(device) === place);
    return [...visible.filter((device) => device.inside !== undefined), ...visible.filter((device) => device.inside === undefined)];
}

async function listedDevice(driver: DeviceDriveHost, deviceId: string, place: string | null): Promise<DeviceInfo> {
    const devices = devicesFor(await driver.list(), place);
    const device = devices.find((candidate) => candidate.deviceId === deviceId);

    if (!device) {
        throw new ToolRefusal(
            'unknown-device',
            `${deviceId} is not a device of this machine right now`,
            orNote(
                devices.map((candidate) => machineDeviceLine({ ...candidate, inside: candidate.inside?.title })),
                NO_DEVICES
            )
        );
    }

    return device;
}

/*
 * The device an agent names, by the id `device_list` gives it or by a device node or view of its project,
 * with no line: the device is a sandbox of its own, and one agent at a time holds it. Work another
 * machine gave drives no device here, and a node bound to another machine is that machine's.
 */
async function targetOf({ host, place }: ServerActionContext, caller: string, id: string): Promise<DeviceTarget> {
    const content = await host.projects.read(place.projectId);
    const canvases = content.views.filter(isCanvasView);
    const callerCanvas = canvases.find((view) => view.nodes.some((candidate) => candidate.id === caller));

    if (callerCanvas?.hidden === true || host.untrusted.fromPeer(caller)) {
        throw new ToolRefusal('peer-no-device', 'Work another machine gave this one drives no device here');
    }

    const driver = driverOf(host);
    const node = canvases.flatMap((view) => view.nodes).find((candidate) => candidate.id === id);

    if (node !== undefined) {
        refuseOtherMachine(host, id);

        if (node.kind !== 'device') {
            throw new ToolRefusal('not-a-device', `${id} is a ${node.kind} node, and only a device node has a device to operate`, [
                'see\tdevice_list\tthe devices of this machine, by the id every device tool takes'
            ]);
        }

        const reference = deviceOf(node);

        if (reference === undefined) {
            throw new ToolRefusal('no-device', `${id} points at no device yet; a person picks one on the node`);
        }

        return { reference, device: await driver.find(reference, callerPlace({ host, place }, caller)) };
    }

    const view = content.views.find((candidate) => candidate.id === id);

    if (view?.kind === 'device') {
        const reference = deviceOf(view);

        return { reference, device: await driver.find(reference, callerPlace({ host, place }, caller)) };
    }

    const device = await listedDevice(driver, id, callerPlace({ host, place }, caller));

    return { reference: deviceReferenceOf(device), device };
}

/* An agent's call takes the device for it; an extension a person installed holds no claim. */
function claim({ host, extension }: ServerActionContext, caller: string, device: DeviceInfo): void {
    if (extension !== true) {
        driverOf(host).claim(caller, device);
    }
}

function missing(reference: DeviceReference): ToolRefusal {
    return new ToolRefusal('device-missing', `This machine has no ${reference.name} (${reference.runtime}) right now`, [
        'note\tA phone that is unplugged or a simulator that was removed is not there to be found; the person brings it back'
    ]);
}

/* The device an id names on this machine now, claimed for the caller, refused when it is not here or not running. */
async function bootedDevice(context: ServerActionContext, caller: string, id: string): Promise<DeviceInfo> {
    const { reference, device } = await targetOf(context, caller, id);

    if (device === null) {
        throw missing(reference);
    }

    if (device.state !== 'booted') {
        throw new ToolRefusal(
            'device-not-booted',
            `${device.name} is not running${device.state === 'transitioning' ? ' yet: it is starting or stopping' : ''}`,
            [
                device.kind === 'physical'
                    ? 'note\tRuimte starts no phone: ask the person to turn it on and unlock it, then call again'
                    : 'see\tdevice_start\tstarts it, then call again'
            ]
        );
    }

    claim(context, caller, device);

    return device;
}

/* The device a new device node shows, by the id device list gives it, as the node keeps it. */
export async function machineDevice(context: ServerActionContext, caller: string, deviceId: string): Promise<DeviceReference> {
    return deviceReferenceOf(await listedDevice(driverOf(context.host), deviceId, callerPlace(context, caller)));
}

/*
 * Paths an agent hands a device: inside the project folder, one of its worktrees, the caller's own chat folders or the
 * system's temporary ones. A device of the machine reads its disk, so for a project inside an environment each path is
 * judged there and copied out to a temporary folder of the machine first (`copyOutForDevice`), which `act` reads and
 * which goes once it is done. A device inside that instance reads there, so the path judged there goes as it is.
 */
async function withDevicePaths<T>(
    { host, place }: ServerActionContext,
    caller: string,
    device: DeviceInfo,
    paths: readonly string[],
    act: (checked: string[]) => Promise<T>
): Promise<T> {
    const files = callerFilesOf(host.projects, caller, place);
    const worktreePaths = (folder: string): Promise<string[]> => host.checkouts.paths(folder);
    const inside = placeOfDevice(device);
    if (inside !== null) {
        if (files.fs.key !== inside) {
            throw new ToolRefusal('device-elsewhere', `${device.name} lives inside ${device.inside!.title}, and takes files only from a project there`);
        }
        return await act(await Promise.all(paths.map((path) => onProjectFs(files.fs, () => checkDevicePath(files.folder, path, worktreePaths, [], files.fs)))));
    }
    if (files.fs.key === 'machine') {
        return await act(await Promise.all(paths.map((path) => checkDevicePath(files.folder, path, worktreePaths, driverOf(host).pathFolders(caller)))));
    }
    const copies: CopiedOut[] = [];
    try {
        for (const path of paths) {
            const real = await onProjectFs(files.fs, () => checkDevicePath(files.folder, path, worktreePaths, [], files.fs));
            copies.push(await copyOutForDevice(files.fs, real));
        }
        return await act(copies.map((copy) => copy.path));
    } finally {
        await Promise.all(copies.map((copy) => copy.remove()));
    }
}

/* What device set asks for, one action per thing it changes, in the order a person would set them. */
function setBodies(input: ActionInput<'device.set'>): DeviceActionBody[] {
    const bodies: DeviceActionBody[] = [];
    if (input.appearance) {
        bodies.push({ action: 'setAppearance', value: input.appearance });
    }
    if (input.textSize) {
        bodies.push({ action: 'setTextSize', value: input.textSize });
    }
    if (input.statusBar) {
        bodies.push({ action: 'setStatusBar', value: input.statusBar });
    }
    if (input.battery != null) {
        bodies.push({ action: 'setBattery', level: input.battery, charging: input.charging ?? false });
    } else if (input.charging != null) {
        throw new ToolRefusal('bad-arguments', 'charging goes with battery, the level it charges at');
    }
    const { latitude, longitude } = input;
    const located = latitude != null && longitude != null;
    if (located && input.clearLocation) {
        throw new ToolRefusal('bad-arguments', 'A device takes location or clear_location, not both');
    }
    if (located) {
        bodies.push({ action: 'setLocation', latitude, longitude });
    } else if (input.clearLocation) {
        bodies.push({ action: 'clearLocation' });
    }
    if (bodies.length === 0) {
        throw new ToolRefusal('bad-arguments', 'device_set needs something to change', [
            'note\tappearance, text_size, status_bar, battery with charging, location or clear_location'
        ]);
    }
    return bodies;
}

export const deviceActions: ActionHandlers<ServerActionContext> = {
    'device.list': async (_input, { actor, context }) => {
        const devices = devicesFor(await driverOf(context.host).list(), callerPlace(context, actor.id));
        return {
            output: {
                devices: devices.map(({ deviceId, platform, kind, name, runtime, state, inside }) => ({
                    deviceId,
                    platform,
                    kind,
                    name,
                    runtime,
                    state,
                    ...(inside === undefined ? {} : { inside: inside.title })
                }))
            }
        };
    },
    'device.start': async ({ nodeId: id }, { actor, context }) => {
        const { reference, device } = await targetOf(context, actor.id, id);

        if (device === null) {
            throw missing(reference);
        }

        if (device.kind === 'physical') {
            throw new ToolRefusal('device-not-startable', `${device.name} is a phone, and Ruimte starts only a simulator or an emulator`, [
                'note\tAsk the person to turn it on and unlock it, then call again'
            ]);
        }

        if (!device.capabilities.boot) {
            throw new ToolRefusal('device-not-startable', `Ruimte cannot start ${device.name} on this machine`);
        }

        claim(context, actor.id, device);
        const started = await driverOf(context.host).start(device);

        return { output: { nodeId: id, device: started.device.name, state: started.device.state, ready: started.ready } };
    },
    'device.inspect': async ({ nodeId, find }, { actor, context }) => {
        const { reference, device } = await targetOf(context, actor.id, nodeId);
        const driver = driverOf(context.host);
        if (device === null) {
            return {
                output: {
                    nodeId,
                    deviceId: null,
                    device: reference,
                    present: false,
                    state: null,
                    screen: null,
                    buttons: [],
                    can: { shot: false, input: false, type: false, launch: false, tree: false },
                    power: null,
                    tree: null,
                    treeError: null
                }
            };
        }
        claim(context, actor.id, device);
        const can = driver.abilities(device);
        let tree: Awaited<ReturnType<DeviceDriveHost['tree']>> | null = null;
        let treeError: string | null = null;
        if (can.tree) {
            try {
                tree = await driver.tree(actor.id, device, find ?? null);
            } catch (error) {
                // The rest of the state still holds, so a tree that would not come is said, not refused.
                if (!(error instanceof CodedError)) {
                    throw error;
                }
                treeError = error.message;
            }
        }
        return {
            output: {
                nodeId,
                deviceId: device.deviceId,
                device: reference,
                present: true,
                state: device.state,
                screen: driver.screen(device),
                buttons: deviceButtons(device),
                can,
                power: await driver.power(device),
                tree:
                    tree === null
                        ? null
                        : {
                              ...tree,
                              elements: tree.elements.map(({ parent: _parent, ...element }) => element)
                          },
                treeError
            }
        };
    },
    'device.screenshot': async ({ nodeId }, { actor, context }) => {
        const device = await bootedDevice(context, actor.id, nodeId);
        const shot = await driverOf(context.host).shot(actor.id, device, nodeId);
        return { output: { nodeId, ...shot } };
    },
    'device.tap': async ({ nodeId, x, y, element }, { actor, context }) => {
        const handle = element ?? null;
        const pixel = x == null || y == null ? null : { x, y };
        if (handle === null ? pixel === null : (x ?? y ?? null) !== null) {
            throw new ToolRefusal('bad-arguments', 'A tap takes either an element of the last state or a pixel of the last shot as x and y', [
                'see\tdevice_state\tnumbers the elements',
                'see\tdevice_shot\ttakes a picture to count pixels in'
            ]);
        }
        const device = await bootedDevice(context, actor.id, nodeId);
        const driver = driverOf(context.host);
        if (handle !== null) {
            await driver.tapElement(actor.id, device, handle);
        } else if (pixel !== null) {
            await driver.tap(actor.id, device, pixel);
        }
        return { output: { nodeId, device: device.name } };
    },
    'device.swipe': async ({ nodeId, fromX, fromY, toX, toY, ms }, { actor, context }) => {
        const device = await bootedDevice(context, actor.id, nodeId);
        await driverOf(context.host).swipe(actor.id, device, { x: fromX, y: fromY }, { x: toX, y: toY }, ms ?? undefined);
        return { output: { nodeId, device: device.name } };
    },
    'device.button': async ({ nodeId, button }, { actor, context }) => {
        const device = await bootedDevice(context, actor.id, nodeId);
        const buttons = deviceButtons(device);
        const named = buttons.find((candidate) => candidate === button);
        if (named === undefined) {
            throw new ToolRefusal(
                'unknown-button',
                `${device.name} has no ${button} button`,
                orNote(
                    buttons.map((candidate) => `button\t${candidate}`),
                    `${device.name} announces no buttons`
                )
            );
        }
        await driverOf(context.host).button(actor.id, device, named);
        return { output: { nodeId, device: device.name } };
    },
    'device.type': async ({ nodeId, text }, { actor, context }) => {
        const device = await bootedDevice(context, actor.id, nodeId);
        await driverOf(context.host).type(actor.id, device, text);
        return { output: { nodeId, device: device.name } };
    },
    'device.set': async (input, { actor, context }) => {
        const bodies = setBodies(input);
        const device = await bootedDevice(context, actor.id, input.nodeId);
        await driverOf(context.host).act(actor.id, device, 'set', bodies);
        return { output: { nodeId: input.nodeId, device: device.name } };
    },
    'device.open': async ({ nodeId, url }, { actor, context }) => {
        const device = await bootedDevice(context, actor.id, nodeId);
        await driverOf(context.host).act(actor.id, device, 'open', [{ action: 'openUrl', url }]);
        return { output: { nodeId, device: device.name } };
    },
    'device.permission': async ({ nodeId, app, decision, permission }, { actor, context }) => {
        const device = await bootedDevice(context, actor.id, nodeId);
        await driverOf(context.host).act(actor.id, device, 'permission', [
            permission ? { action: 'setPermission', appId: app, permission, decision } : { action: 'setAllPermissions', appId: app, decision }
        ]);
        return { output: { nodeId, device: device.name } };
    },
    'device.push': async ({ nodeId, app, payload }, { actor, context }) => {
        const device = await bootedDevice(context, actor.id, nodeId);
        await driverOf(context.host).act(actor.id, device, 'push', [{ action: 'sendPush', appId: app, payload }]);
        return { output: { nodeId, device: device.name } };
    },
    'device.biometric': async ({ nodeId, event, sensor }, { actor, context }) => {
        const device = await bootedDevice(context, actor.id, nodeId);
        await driverOf(context.host).act(actor.id, device, 'biometric', [
            { action: 'biometric', event, sensor: sensor ?? (device.platform === 'ios' ? 'face' : 'finger') }
        ]);
        return { output: { nodeId, device: device.name } };
    },
    'device.clipboard': async ({ nodeId, text }, { actor, context }) => {
        const device = await bootedDevice(context, actor.id, nodeId);
        const held = await driverOf(context.host).clipboard(actor.id, device, text ?? null);
        return { output: { nodeId, device: device.name, text: held } };
    },
    'device.record': async ({ nodeId, seconds }, { actor, context }) => {
        const device = await bootedDevice(context, actor.id, nodeId);
        const path = await driverOf(context.host).record(actor.id, device, seconds, nodeId);
        return { output: { nodeId, device: device.name, path } };
    },
    'device.install': async ({ nodeId, path }, { actor, context }) => {
        const device = await bootedDevice(context, actor.id, nodeId);
        await withDevicePaths(context, actor.id, device, [path], ([checked]) =>
            driverOf(context.host).act(actor.id, device, 'install', [{ action: 'installApp', path: checked! }])
        );
        return { output: { nodeId, device: device.name } };
    },
    'device.media': async ({ nodeId, paths }, { actor, context }) => {
        const device = await bootedDevice(context, actor.id, nodeId);
        await withDevicePaths(context, actor.id, device, paths, (checked) =>
            driverOf(context.host).act(actor.id, device, 'media', [{ action: 'addMedia', paths: checked }])
        );
        return { output: { nodeId, device: device.name } };
    },
    'device.terminate': async ({ nodeId, app }, { actor, context }) => {
        const device = await bootedDevice(context, actor.id, nodeId);
        await driverOf(context.host).act(actor.id, device, 'terminate', [{ action: 'terminateApp', appId: app }]);
        return { output: { nodeId, device: device.name } };
    },
    'device.launch': async ({ nodeId, app }, { actor, context }) => {
        const device = await bootedDevice(context, actor.id, nodeId);
        const driver = driverOf(context.host);
        if (!driver.abilities(device).launch) {
            throw new ToolRefusal('device-action-unavailable', `Ruimte cannot open an app on ${device.name}`);
        }
        await driver.launch(actor.id, device, app);
        return { output: { nodeId, device: device.name } };
    }
};
