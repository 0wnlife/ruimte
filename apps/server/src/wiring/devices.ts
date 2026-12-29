import { resolve } from 'node:path';
import type { Area } from '../area.ts';
import { BrowserDriver } from '../browser/drive.ts';
import { BrowserManager } from '../browser/manager.ts';
import { BrowserPages } from '../browser/pages.ts';
import { ComputerUse } from '../computer/computer-use.ts';
import { ComputerHelper, locateHelperApp } from '../computer/helper.ts';
import type { ComputerUseStore } from '../computer/store.ts';
import { DeviceDriver } from '../devices/agent-driver.ts';
import { AndroidBackend } from '../devices/android.ts';
import { DeviceControl } from '../devices/control.ts';
import { DeviceError } from '../devices/device-error.ts';
import { DeviceFiles, type HandedPaths } from '../devices/device-files.ts';
import { DeviceWatch } from '../devices/device-watch.ts';
import { createDeviceHelperLauncher } from '../devices/helper-source.ts';
import { InsideDevices } from '../devices/inside-devices.ts';
import { copySharedForDevice } from '../devices/inside-files.ts';
import { pathInside, type InsideDevicePlace, type InsideWork } from '../devices/inside-place.ts';
import { createPhysicalBatteryReader, IosPhysicalBackend } from '../devices/ios-physical.ts';
import { IosSimulatorBackend } from '../devices/ios-simulator.ts';
import { DeviceManager } from '../devices/manager.ts';
import { createPhysicalStreamSourceFactory, physicalStreamHelperPath } from '../devices/physical-stream-source.ts';
import { ScrcpyServerFile, scrcpyServerDirectory } from '../devices/scrcpy-server.ts';
import { adbScrcpyHost, ScrcpySource } from '../devices/scrcpy-source.ts';
import { realCameraHost, SimulatorCamera, simctlWithEnv } from '../devices/simulator-camera.ts';
import { createTreeLauncher, SimulatorTreeReader } from '../devices/simulator-tree.ts';
import type { MachineHome } from '../disk/machine-home.ts';
import { projectOfKey, type PlaceKey } from '../disk/place-key.ts';
import type { Environments } from '../environments/environments.ts';
import type { Placement } from '../environments/placement.ts';
import type { InsideCopies } from '../fs/inside-copies.ts';
import { refuseClosed } from '../fs/inside-lookup.ts';
import type { NodeLifecycle } from '../node-lifecycle.ts';
import { LiveStreamHub } from '../streams/live-stream.ts';
import { VisualRenderer } from '../visuals/renderer.ts';
import type { DaemonBundles } from './bundles.ts';
import type { Later } from './later.ts';
import type { DaemonRuntime } from './runtime.ts';
import type { DaemonSeams } from './seams.ts';

/* What lets agents operate this machine's apps; made before the providers, since its helper starts beside their files. */
export function createComputer(
    runtime: DaemonRuntime,
    store: ComputerUseStore,
    lifecycle: NodeLifecycle,
    later: Later<Pick<DaemonBundles, 'agents' | 'projects'>>
): ComputerUse {
    const { config } = runtime;
    const computer = new ComputerUse({
        home: config.home,
        store,
        helper: new ComputerHelper({
            home: config.home,
            appPath: locateHelperApp({ platform: process.platform, compiled: runtime.compiled, execPath: process.execPath, sourceDir: runtime.sourceDir })
        }),
        // A grant for this time ends with the shell or the CLI conversation it was given to.
        runOf: (id) => {
            const session = later.agents().sessions.get(id);
            if (session && !session.exited) {
                return `terminal:${session.hookToken}`;
            }
            const chat = later.agents().chats.get(id);
            return chat ? `chat:${chat.info.agentSessionId ?? id}` : null;
        },
        describe: async (id) => {
            const projects = later.projects().store;
            const place = projects.index.locate(id);
            const project = place === null ? undefined : (await projects.known()).find((known) => known.projectId === place.projectId);
            return {
                surface: later.agents().sessions.get(id) ? 'terminal' : 'chat',
                nodeTitle: projects.index.titleFor(id),
                projectId: place?.projectId ?? null,
                projectName: project?.name ?? null,
                color: project?.color ?? null
            };
        }
    });
    computer.follow(lifecycle);
    return computer;
}

/* The pages, devices and apps an agent or a person can see and operate through this machine. */
export interface DevicesBundle {
    computer: ComputerUse;
    liveStreams: LiveStreamHub;
    browsers: BrowserManager;
    /* The pages the clients draw themselves, which this machine can only reach by asking them. */
    browserPages: BrowserPages;
    browserDriver: BrowserDriver;
    /* Visuals are rendered in children with a Chrome of their own, never in the browsers, whose profile holds a person's cookies. */
    visualRenderer: VisualRenderer;
    devices: DeviceManager;
    deviceControl: DeviceControl;
    deviceWatch: DeviceWatch;
    deviceDriver: DeviceDriver;
}

type DeviceEnvironments = Pick<Environments, 'placeNow' | 'ready' | 'work'>;

/*
 * What a device of this machine may be handed, and the copy it reads instead of a file a process inside an environment could
 * swap for a link after the path was judged.
 */
export function devicePaths(environments: { work: Pick<Environments['work'], 'sharedAt'> }, machineHome: Pick<MachineHome, 'refuse'>): HandedPaths {
    return {
        refuse: (path) => refuseClosed(machineHome, path),
        copy: async (path) => {
            const shared = await environments.work.sharedAt(path);

            return shared === null ? null : await copySharedForDevice(shared, (real) => machineHome.refuse(real));
        }
    };
}

/* The projects that are open on this machine, with their folders on it. */
interface OpenProjects {
    openProjectIds(): string[];
    index: { folderOf(projectId: string): string | null };
}

/* A project's way into its environment now; null while that is not ready, and for one that runs on the machine. */
function workInside(environments: DeviceEnvironments, projects: OpenProjects, projectId: string): InsideWork | null {
    const lookup = environments.work.now(projectId);
    const folder = projects.index.folderOf(projectId);

    return lookup.kind === 'ready' && lookup.fs.place.kind === 'mounted' && folder !== null ? { fs: lookup.fs, folder } : null;
}

/*
 * The places projects that are open here run in and that are ready now, each once: where their devices are looked for. The
 * prefix every program inside is started with tells one place from another, since the same prefix always leads to the same
 * place. Nothing here makes an environment ready, let alone starts one. `refuse` rejects a path of the machine no device
 * may be handed.
 */
export function readyInsidePlaces(environments: DeviceEnvironments, projects: OpenProjects, refuse: (path: string) => Promise<void>): InsideDevicePlace[] {
    const placementOf = (projectId: string): Placement | null => {
        const inside = workInside(environments, projects, projectId);
        const lookup = inside === null ? null : environments.placeNow({ owner: { kind: 'project', projectId }, cwd: inside.folder });

        return lookup?.kind === 'inside' ? lookup.placement : null;
    };
    const keyOf = ({ environment, pipe }: Placement): string => JSON.stringify([environment, pipe]);
    const projectsIn = (key: string): string[] =>
        projects.openProjectIds().filter((projectId) => {
            const placement = placementOf(projectId);

            return placement !== null && keyOf(placement) === key;
        });
    const worksIn = (key: string): InsideWork[] => projectsIn(key).flatMap((projectId) => workInside(environments, projects, projectId) ?? []);
    const places = new Map<string, InsideDevicePlace>();

    for (const projectId of projects.openProjectIds()) {
        const placement = placementOf(projectId);
        const key = placement === null ? null : keyOf(placement);

        if (placement === null || key === null || places.has(key)) {
            continue;
        }

        const { environment, title, path: loginPath } = placement;
        places.set(key, {
            key,
            environment,
            title,
            loginPath,
            projects: () => projectsIn(key),
            work: () => {
                const [work] = worksIn(key);

                if (work === undefined) {
                    throw new DeviceError('device-environment-unavailable', `No project is open inside ${title}, so its devices are out of reach`);
                }

                return work;
            },
            toInside: (path) => pathInside(worksIn(key), path, title, refuse)
        });
    }

    return [...places.values()];
}

/* Why the devices inside the environment of a project cannot be asked now; null when they can, and for one that runs on the machine. */
export function insideRefusal(environments: DeviceEnvironments, projects: OpenProjects, projectId: string): string | null {
    const lookup = environments.work.now(projectId);

    if (lookup.kind === 'not-ready') {
        return lookup.reason;
    }

    return lookup.fs.place.kind === 'machine' || projects.openProjectIds().includes(projectId)
        ? null
        : 'The project is not open on this machine, so the devices of its environment are out of reach';
}

export function wireDevices(
    runtime: DaemonRuntime,
    computer: ComputerUse,
    lifecycle: NodeLifecycle,
    machineHome: MachineHome,
    seams: Pick<DaemonSeams, 'visualLauncher'>,
    { environments, projects, copies }: { environments: DeviceEnvironments; projects: OpenProjects; copies: Pick<InsideCopies, 'hold'> }
): DevicesBundle {
    const { config, compiled, sourceDir } = runtime;
    const liveStreams = new LiveStreamHub();
    const browsers = BrowserManager.withBun(config.home, liveStreams);
    const browserPages = new BrowserPages();
    const browserDriver = new BrowserDriver(config.home, browsers, browserPages);
    const deviceHelperCommand = compiled ? [process.execPath, 'device-helper'] : [process.execPath, resolve(sourceDir, 'main.ts'), 'device-helper'];
    const visualRenderer = new VisualRenderer(seams.visualLauncher);
    const deviceBridge = physicalStreamHelperPath(compiled, process.execPath, resolve(sourceDir, '../..'));
    const physicalStreamSource = createPhysicalStreamSourceFactory(deviceBridge);
    const treeLauncher = createTreeLauncher(deviceBridge);
    // A development checkout fetches the pinned screen server on first use; a build carries it.
    const scrcpyServer = new ScrcpyServerFile(scrcpyServerDirectory(compiled, process.execPath, resolve(sourceDir, '..')), !compiled);
    const android = new AndroidBackend({
        createSource: scrcpyServer.available ? (adb, serial) => new ScrcpySource(adbScrcpyHost(adb, serial), () => scrcpyServer.path()) : null
    });
    const insideDevices = new InsideDevices({
        places: () => readyInsidePlaces(environments, projects, (path) => machineHome.refuse(path)),
        refusal: (projectId) => insideRefusal(environments, projects, projectId),
        scrcpyServer: scrcpyServer.available ? async () => await Bun.file(await scrcpyServer.path()).bytes() : null
    });
    // Looked for again once an environment got ready anew or a project moved to another, so what was found never outlives what it was found in.
    const forget = (key: PlaceKey): void => {
        const projectId = projectOfKey(key);

        if (projectId !== null) {
            insideDevices.forget(projectId);
        }
    };
    environments.ready.onReadyChange(forget);
    environments.work.onMove(forget);
    const devices = new DeviceManager(
        process.platform === 'darwin'
            ? [
                  new IosSimulatorBackend(
                      undefined,
                      createDeviceHelperLauncher(deviceHelperCommand),
                      undefined,
                      treeLauncher === null ? null : (udid) => new SimulatorTreeReader(udid, treeLauncher),
                      undefined,
                      undefined,
                      new SimulatorCamera(config.home, realCameraHost, simctlWithEnv)
                  ),
                  new IosPhysicalBackend(undefined, undefined, physicalStreamSource, createPhysicalBatteryReader(deviceBridge)),
                  android
              ]
            : process.platform === 'linux'
              ? [android]
              : [],
        liveStreams,
        new DeviceFiles(devicePaths(environments, machineHome), (folder) => copies.hold(folder)),
        insideDevices
    );
    const deviceControl = new DeviceControl();
    const deviceWatch = new DeviceWatch(devices);
    const deviceDriver = new DeviceDriver({ home: config.home, manager: devices, gate: deviceControl });
    deviceDriver.follow(lifecycle);
    return {
        computer,
        liveStreams,
        browsers,
        browserPages,
        browserDriver,
        visualRenderer,
        devices,
        deviceControl,
        deviceWatch,
        deviceDriver
    };
}

/* What an agent claims of a device and the renderer of visuals belong to no request; they go between the browsers and the devices. */
export function devicesLifecycle({ visualRenderer, deviceDriver }: DevicesBundle): Area {
    return {
        name: 'device claims',
        stop: [
            { phase: 'end', label: 'Stopping visual previews', run: () => visualRenderer.stop() },
            { phase: 'end', label: 'Releasing devices', run: () => deviceDriver.releaseAll() }
        ]
    };
}
