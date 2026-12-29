import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
    deviceMatches,
    deviceReachable,
    DeviceUnavailableSchema,
    type DeviceAction,
    type DeviceInfo,
    type DeviceInput,
    type DeviceKind,
    type DeviceOpenResult,
    type DevicePlatform,
    type DevicePower,
    type DeviceReference,
    type DeviceSettings,
    type DeviceUnavailable,
    type DeviceVideoFormat,
    type LiveFrameHeader,
    type LiveStreamFrame
} from '@ruimte/contracts';
import { LiveSinks, type LiveEvent, type LiveSink } from '../client-sinks.ts';
import { devicePrefixOf } from '../disk/copy-out.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import { FrameFanout, streamKeyOf } from '../streams/frame-fanout.ts';
import { LiveStreamHub, type LiveFrameSource } from '../streams/live-stream.ts';
import { DeviceError, deviceErrorOf } from './device-error.ts';
import { DeviceFiles, NOTHING_KEPT, type DeviceFile, type HandedFiles, type KeepFiles } from './device-files.ts';
import { actionPaths, mapActionPaths } from './device-paths.ts';
import type { DeviceTree } from './device-tree.ts';

/* How long `device_start` waits for a device to finish starting, well within the MCP request's own limit. */
export const DEVICE_READY_WAIT_MS = 120_000;

export interface DeviceSource extends LiveFrameSource {
    input(input: DeviceInput): void | Promise<void>;
    /* A chord of USB HID keyboard usages, pressed in order and let go in reverse; absent on a source without a keyboard. */
    keys?(usages: readonly number[]): void | Promise<void>;
    /* Drops a gesture whose input is held back until the finger comes up; absent on a source that sends each phase as it comes. */
    cancel?(): void;
    /* Puts the text on the device's clipboard and pastes it where the focus is; absent on a source that cannot. */
    paste?(text: string): Promise<void>;
    /* The clipboard through the session, for a device whose clipboard only its screen server reaches. */
    readClipboard?(): Promise<string>;
    writeClipboard?(text: string): Promise<void>;
}

/* The keys and the clipboard of a device, through a session held for whoever types. */
export interface DeviceKeyboard {
    keys(usages: readonly number[]): Promise<void>;
    paste(text: string): Promise<void>;
}

/* USB HID keyboard usages (page 7) of the keys typing presses itself. */
const KEY_RETURN = 0x28;
const KEY_TAB = 0x2b;
export const KEY_V = 0x19;
export const KEY_LEFT_COMMAND = 0xe3;

/* The app reads the clipboard on its own time after a paste, so the next run waits before it writes the clipboard again. */
export const PASTE_SETTLE_MS = 150;

/*
 * Types text a run at a time, a newline as Return and a tab as Tab and every run between them pasted:
 * a key per character would follow the keyboard layout and could not type an accent or an emoji at all.
 */
export async function typeInRuns(text: string, press: (usage: number) => Promise<void>, paste: (run: string) => Promise<void>): Promise<void> {
    for (const part of text.replace(/\r\n?/g, '\n').split(/(\n|\t)/)) {
        if (part === '\n') {
            await press(KEY_RETURN);
        } else if (part === '\t') {
            await press(KEY_TAB);
        } else if (part !== '') {
            await paste(part);
        }
    }
}

export interface DeviceBackend {
    readonly id: string;
    readonly platform: DevicePlatform;
    /* The kinds of device this backend finds; absent finds both, so a lookup cannot skip it. */
    readonly kinds?: readonly DeviceKind[];
    list(): Promise<DeviceInfo[]>;
    boot?(deviceId: string): Promise<DeviceInfo>;
    /* Waits until a started device has finished starting and can be operated; absent on a backend that cannot tell. */
    ready?(deviceId: string): Promise<DeviceInfo>;
    shutdown?(deviceId: string): Promise<DeviceInfo>;
    detail?(deviceId: string): Promise<DeviceSettings>;
    /*
     * `session` is the device's open source, for an action that goes through it; null while nobody has the device open.
     * `keep` is for an action whose files are read on after it.
     */
    action?(deviceId: string, action: DeviceAction, session: DeviceSource | null, keep: KeepFiles): Promise<DeviceSettings>;
    createSource?(deviceId: string): DeviceSource;
    /* A png of the screen as it is now, at the device's own resolution. */
    screenshot?(deviceId: string): Promise<Uint8Array>;
    /* Records the screen into `file`, one recording per device at a time. */
    startRecording?(deviceId: string, file: string): Promise<void>;
    /* Ends the recording, or takes the one that ended on its own, once its file is whole; answers that file. */
    stopRecording?(deviceId: string): Promise<string>;
    /* The clipboard without a session; a backend without it goes through the device's open source. */
    readClipboard?(deviceId: string): Promise<string>;
    writeClipboard?(deviceId: string, text: string): Promise<void>;
    /*
     * Types text into whatever has the focus on the device, a newline as Return and a tab as Tab.
     * `keyboard` holds a session and answers its keys, for a backend that types through them.
     */
    type?(deviceId: string, text: string, keyboard: () => Promise<DeviceKeyboard>): Promise<void>;
    tree?(deviceId: string): Promise<DeviceTree>;
    closeTree?(deviceId: string): void;
    /* A phone's own battery; null for a device without one of its own, such as a simulator. */
    power?(deviceId: string): Promise<DevicePower | null>;
    /* Ends what runs beside the sessions (recordings, camera helpers, tree readers), for a daemon that stops. */
    closeAll?(): void;
}

/* The devices inside the environments that were asked, as one survey found them. */
export interface InsideSurvey {
    devices: DeviceInfo[];
    unavailable: DeviceUnavailable[];
    /* Whether any of them has devices to ask for and answered. */
    answered: boolean;
}

/* The backends that come and go with the environments projects run in (`inside-devices.ts`). */
export interface InsideBackends {
    /* The devices inside every environment that is ready. */
    survey(): Promise<InsideSurvey>;
    /* Those inside the environment of one project alone, so a slow one of another project holds nobody up. */
    surveyOf(projectId: string): Promise<InsideSurvey>;
    /* Why nothing inside the environment of a project can be asked now; null when it can, and for one that runs on the machine. */
    refusal(projectId: string): string | null;
    /* The backends inside the environment of a project; none when it runs in another one, and it rejects with the reason while that cannot be asked. */
    of(projectId: string, environment: string): Promise<readonly DeviceBackend[]>;
    /* A backend found before, without looking again. */
    known(backendId: string): DeviceBackend | undefined;
    /* The same, looking inside when that was not done yet, such as after a restart. */
    resolve(backendId: string): Promise<DeviceBackend | undefined>;
    /* Told the backends that ended, since what they reach is gone. */
    onGone(listener: (backendIds: ReadonlySet<string>) => void): void;
    closeAll(): void;
}

const NONE_INSIDE: InsideSurvey = { devices: [], unavailable: [], answered: false };

/* A manager of the machine's own devices alone. */
export const NOTHING_INSIDE: InsideBackends = {
    survey: async () => NONE_INSIDE,
    surveyOf: async () => NONE_INSIDE,
    refusal: () => null,
    of: async () => [],
    known: () => undefined,
    resolve: async () => undefined,
    onGone: () => undefined,
    closeAll: () => undefined
};

/* A manager without rules or copies of its own, for one that hands a device what it is given. */
function anyFile(): DeviceFiles {
    return new DeviceFiles({ refuse: async () => undefined, copy: async () => null }, { devicePrefix: devicePrefixOf(''), hold: () => () => undefined });
}

interface DeviceSession {
    clients: Set<string>;
    /* The daemon's own holders, each a viewer of the stream, since input only reaches a running source. */
    holds: Map<string, Promise<() => void>>;
    info: DeviceInfo;
    source: DeviceSource;
    streamId: string;
    unregister: () => void;
}

/* As many as `DeviceListResultSchema` takes. */
const UNAVAILABLE_MAX = 16;

/* What a client that names no formats draws, since it predates H.264. */
const FORMATS_BEFORE_H264: readonly DeviceVideoFormat[] = ['jpeg', 'hevc'];

export class DeviceManager {
    readonly streams: LiveStreamHub;
    private readonly backends: Map<string, DeviceBackend>;
    private readonly inside: InsideBackends;
    private readonly sessions = new Map<string, DeviceSession>();
    private readonly sinks = new LiveSinks();
    private readonly frames: FrameFanout;
    private readonly files: DeviceFiles;

    constructor(backends: DeviceBackend[], streams = new LiveStreamHub(), files: DeviceFiles = anyFile(), inside: InsideBackends = NOTHING_INSIDE) {
        this.backends = new Map(backends.map((backend) => [backend.id, backend]));
        this.inside = inside;
        inside.onGone((backendIds) => this.destroyOf(backendIds));
        this.streams = streams;
        this.frames = new FrameFanout(streams, this.sinks);
        this.files = files;
    }

    subscribe(clientId: string, sink: LiveSink): () => void {
        return this.sinks.subscribe(clientId, sink);
    }

    async list(): Promise<DeviceInfo[]> {
        return (await this.survey()).devices;
    }

    /*
     * The devices the agents of a project reach, those inside its environment first. While that cannot be asked, or did not
     * answer in full, it fails with the reason, since what is left would pass for all there are.
     */
    async listFor(projectId: string): Promise<DeviceInfo[]> {
        this.requireInside(projectId);
        const inside = this.inside.surveyOf(projectId).then((survey) => {
            if (survey.unavailable.length > 0) {
                throw new DeviceError('device-environment-unavailable', survey.unavailable.map(({ message }) => message).join('; '));
            }

            return survey;
        });
        const survey = await this.surveyWith(inside);
        // Again, since what an environment that went meanwhile did not answer is in no list and no failure.
        this.requireInside(projectId);
        const devices = survey.devices.filter((device) => deviceReachable(device, projectId));

        return [...devices.filter((device) => device.inside !== undefined), ...devices.filter((device) => device.inside === undefined)];
    }

    private requireInside(projectId: string): void {
        const refusal = this.inside.refusal(projectId);
        if (refusal !== null) {
            throw new DeviceError('device-environment-unavailable', refusal);
        }
    }

    async survey(): Promise<{ devices: DeviceInfo[]; unavailable: DeviceUnavailable[] }> {
        return await this.surveyWith(this.inside.survey());
    }

    /* The machine's devices with those inside the environments `asked` answers for. */
    private async surveyWith(asked: Promise<InsideSurvey>): Promise<{ devices: DeviceInfo[]; unavailable: DeviceUnavailable[] }> {
        const backends = [...this.backends.values()];
        const [inside, results] = await Promise.all([asked, Promise.allSettled(backends.map((backend) => backend.list()))]);
        // The machine's own first, which the sort keeps for two of one name and runtime: a client from before `inside` takes the first that matches.
        const devices = [...results.flatMap((result) => (result.status === 'fulfilled' ? result.value : [])), ...inside.devices];
        const failure = results.find((result) => result.status === 'rejected');
        const nothingInside = !inside.answered && inside.unavailable.length === 0;
        if (failure?.status === 'rejected' && nothingInside && results.every((result) => result.status === 'rejected')) {
            throw failure.reason;
        }
        const unavailable = results.flatMap((result, index): DeviceUnavailable[] => {
            if (result.status === 'fulfilled') {
                return [];
            }

            const error = deviceErrorOf(result.reason);
            // A tool can write pages to stderr. Its diagnostics must fit beside the devices that answered.
            const message = error.message.slice(0, DeviceUnavailableSchema.shape.message.maxLength ?? undefined);

            return [{ platform: backends[index]!.platform, code: error.code, message }];
        });

        return {
            devices: devices.sort((left, right) => left.name.localeCompare(right.name) || left.runtime.localeCompare(right.runtime)),
            unavailable: [...unavailable, ...inside.unavailable].slice(0, UNAVAILABLE_MAX)
        };
    }

    async boot(backendId: string, platform: DevicePlatform, deviceId: string): Promise<DeviceInfo> {
        const backend = await this.resolve(backendId, platform);
        if (!backend.boot) {
            throw new DeviceError('device-action-unavailable', 'This device cannot be started by Ruimte');
        }
        return backend.boot(deviceId);
    }

    /* The device once it can be operated; null from a backend that cannot tell when that is. */
    async ready(backendId: string, platform: DevicePlatform, deviceId: string): Promise<DeviceInfo | null> {
        const backend = await this.resolve(backendId, platform);

        return backend.ready ? backend.ready(deviceId) : null;
    }

    async shutdown(backendId: string, platform: DevicePlatform, deviceId: string): Promise<DeviceInfo> {
        const backend = await this.resolve(backendId, platform);
        if (!backend.shutdown) {
            throw new DeviceError('device-action-unavailable', 'This device cannot be shut down by Ruimte');
        }
        this.destroy(sessionKey(backendId, deviceId));
        backend.closeTree?.(deviceId);
        return backend.shutdown(deviceId);
    }

    async detail(backendId: string, platform: DevicePlatform, deviceId: string): Promise<DeviceSettings> {
        const backend = await this.resolve(backendId, platform);
        if (!backend.detail) {
            throw new DeviceError('device-tools-unavailable', 'This device has no tools in Ruimte');
        }
        return backend.detail(deviceId);
    }

    /* Read only and never refused: a device that cannot say, for whatever reason, has an unknown battery. */
    async power(backendId: string, platform: DevicePlatform, deviceId: string): Promise<DevicePower | null> {
        try {
            return (await (await this.resolve(backendId, platform)).power?.(deviceId)) ?? null;
        } catch {
            return null;
        }
    }

    async action(action: DeviceAction): Promise<DeviceSettings> {
        const backend = await this.resolve(action.backendId, action.platform);
        if (!backend.action) {
            throw new DeviceError('device-tools-unavailable', 'This device has no tools in Ruimte');
        }
        for (const path of actionPaths(action)) {
            await this.checkPath(path, backend);
        }
        if (action.action === 'erase') {
            // An erased device shows nothing of before, so nobody keeps watching it.
            this.destroy(sessionKey(action.backendId, action.deviceId));
            backend.closeTree?.(action.deviceId);
        }
        const act = (handed: DeviceAction, keep: KeepFiles): Promise<DeviceSettings> =>
            backend.action!(action.deviceId, handed, this.sessions.get(sessionKey(action.backendId, action.deviceId))?.source ?? null, keep);

        // A device inside reads its files there, by their path there.
        return this.backends.has(backend.id) ? await this.withFiles(action, act) : await act(action, NOTHING_KEPT);
    }

    /* What a device of this machine reads for these files, for an agent whose files were judged where they are. */
    hand(files: readonly DeviceFile[]): Promise<HandedFiles> {
        return this.files.hand(files);
    }

    /* The action with a copy in the place of every path that something else could stand at by the time the device reads it. */
    private async withFiles(action: DeviceAction, act: (handed: DeviceAction, keep: KeepFiles) => Promise<DeviceSettings>): Promise<DeviceSettings> {
        const paths = [...new Set(actionPaths(action))];
        const handed = await this.files.hand(paths.map((path) => ({ path, inside: null })));

        try {
            return await act(
                mapActionPaths(action, (path) => handed.paths[paths.indexOf(path)]!),
                () => handed.keep()
            );
        } finally {
            await handed.done();
        }
    }

    async open(
        backendId: string,
        platform: DevicePlatform,
        deviceId: string,
        clientId: string,
        stream: 'http' | 'events' = 'http',
        formats: readonly DeviceVideoFormat[] = FORMATS_BEFORE_H264,
        binary = false
    ): Promise<DeviceOpenResult> {
        const key = sessionKey(backendId, deviceId);
        const session = await this.sessionFor(backendId, platform, deviceId, formats);
        session.clients.add(clientId);
        try {
            if (stream === 'events') {
                await this.startFrameEvents(session, clientId, binary);
            } else {
                this.frames.stop(key, clientId);
            }
        } catch (error) {
            // The client may have left and opened the device again since, and that newer session is not this failure's to end.
            if (this.sessions.get(key) === session) {
                this.leave(key, clientId);
            }
            throw error;
        }
        return { ...session.info, streamId: session.streamId };
    }

    /*
     * A session the daemon keeps for a holder of its own, such as an agent, whether or not a client
     * has the device open; a client that opens it too shares the one session and sees the input live.
     */
    async hold(backendId: string, platform: DevicePlatform, deviceId: string, holderId: string): Promise<DeviceInfo> {
        const key = sessionKey(backendId, deviceId);
        const session = await this.sessionFor(backendId, platform, deviceId, null);
        let holding = session.holds.get(holderId);
        if (!holding) {
            session.clients.add(holderId);
            const subscribed = this.streams.subscribe(session.streamId, () => undefined);
            holding = subscribed;
            session.holds.set(holderId, subscribed);
            subscribed.catch(() => {
                if (session.holds.get(holderId) === subscribed) {
                    session.holds.delete(holderId);
                    this.leave(key, holderId);
                }
            });
        }
        try {
            await holding;
        } catch (error) {
            throw deviceErrorOf(error);
        }
        return session.info;
    }

    release(backendId: string, deviceId: string, holderId: string): void {
        const key = sessionKey(backendId, deviceId);
        const session = this.sessions.get(key);
        const holding = session?.holds.get(holderId);
        if (!session || !holding) {
            return;
        }
        session.holds.delete(holderId);
        void holding.then(
            (unsubscribe) => unsubscribe(),
            () => undefined
        );
        this.leave(key, holderId);
    }

    /*
     * The device a reference of a project points at, asking only the backends that could have it; null when none has it,
     * and for a device inside when the reference is of no project here. A device of the machine never stands in for one
     * inside, not even while its environment cannot be asked.
     */
    async find(reference: DeviceReference, projectId: string | null): Promise<DeviceInfo | null> {
        if (reference.inside !== undefined && projectId === null) {
            return null;
        }
        const possible =
            reference.inside === undefined || projectId === null ? [...this.backends.values()] : await this.inside.of(projectId, reference.inside.environment);
        const backends = possible.filter(
            (backend) => backend.platform === reference.platform && (backend.kinds === undefined || backend.kinds.includes(reference.kind))
        );
        const results = await Promise.allSettled(backends.map((backend) => backend.list()));
        const devices = results.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
        const found = devices.find((device) => deviceMatches(device, reference, projectId));
        if (found) {
            return found;
        }
        const failure = results.find((result) => result.status === 'rejected');
        if (failure?.status === 'rejected') {
            throw deviceErrorOf(failure.reason);
        }
        return null;
    }

    async screenshot(backendId: string, platform: DevicePlatform, deviceId: string): Promise<Uint8Array> {
        const backend = await this.resolve(backendId, platform);
        const take = backend.screenshot?.bind(backend);
        if (!take) {
            throw new DeviceError('device-capture-unavailable', 'This device cannot be photographed by Ruimte');
        }
        return this.guarded(() => take(deviceId));
    }

    async startRecording(backendId: string, platform: DevicePlatform, deviceId: string, file: string): Promise<void> {
        const backend = await this.resolve(backendId, platform);
        const start = backend.startRecording?.bind(backend);
        if (!start) {
            throw new DeviceError('device-action-unavailable', 'This device cannot be recorded by Ruimte');
        }
        await this.guarded(() => start(deviceId, file));
    }

    async stopRecording(backendId: string, platform: DevicePlatform, deviceId: string): Promise<string> {
        const backend = await this.resolve(backendId, platform);
        const stop = backend.stopRecording?.bind(backend);
        if (!stop) {
            throw new DeviceError('device-action-unavailable', 'This device cannot be recorded by Ruimte');
        }
        return this.guarded(() => stop(deviceId));
    }

    /*
     * Reads the device clipboard, or writes `text` to it and with `paste` presses paste too; answers
     * what the clipboard holds after. A device whose backend has no clipboard of its own needs to be open.
     */
    async clipboard(backendId: string, platform: DevicePlatform, deviceId: string, clientId: string, text?: string, paste = false): Promise<string> {
        const backend = await this.resolve(backendId, platform);
        const session = this.sessions.get(sessionKey(backendId, deviceId));
        const source = session?.clients.has(clientId) ? session.source : null;
        return this.guarded(async () => {
            if (text === undefined) {
                return backend.readClipboard ? backend.readClipboard(deviceId) : clipboardOf(source).readClipboard();
            }
            if (paste) {
                await this.pasteInto(backend, deviceId, source, text);
            } else if (backend.writeClipboard) {
                await backend.writeClipboard(deviceId, text);
            } else {
                await clipboardOf(source).writeClipboard(text);
            }
            return text;
        });
    }

    detach(backendId: string, deviceId: string, clientId: string): void {
        this.leave(sessionKey(backendId, deviceId), clientId);
    }

    detachAll(clientId: string): void {
        for (const key of [...this.sessions.keys()]) {
            this.leave(key, clientId);
        }
    }

    /* For a client that dropped frames of the video while its link was behind. */
    requestKeyFrame(backendId: string, deviceId: string): void {
        const session = this.sessions.get(sessionKey(backendId, deviceId));
        if (session) {
            this.streams.requestKeyFrame(session.streamId);
        }
    }

    /* For a client that lost the picture of a screen that stands still, or was not yet reading when it came. */
    resendFrame(backendId: string, deviceId: string, clientId: string): void {
        this.frames.resend(sessionKey(backendId, deviceId), clientId);
    }

    async input(backendId: string, deviceId: string, clientId: string, input: DeviceInput): Promise<void> {
        const { source } = this.openFor(backendId, deviceId, clientId);
        await this.guarded(async () => source.input(input));
    }

    /*
     * Ends a pointer gesture that must not go on: one the device has not felt yet is dropped, and otherwise the finger
     * comes up where it got to, since it would stay on the glass.
     */
    async abandonPointer(backendId: string, deviceId: string, clientId: string, at: { x: number; y: number }): Promise<void> {
        const { source } = this.openFor(backendId, deviceId, clientId);
        await this.guarded(async () => (source.cancel ? source.cancel() : source.input({ kind: 'pointer', phase: 'up', ...at })));
    }

    async keys(backendId: string, deviceId: string, clientId: string, usages: readonly number[]): Promise<void> {
        const { source } = this.openFor(backendId, deviceId, clientId);
        const keys = source.keys?.bind(source);
        if (!keys) {
            throw new DeviceError('device-input-unavailable', 'This device takes no keys from Ruimte');
        }
        await this.guarded(async () => keys(usages));
    }

    async paste(backendId: string, deviceId: string, clientId: string, text: string): Promise<void> {
        const { source } = this.openFor(backendId, deviceId, clientId);
        const paste = source.paste?.bind(source);
        if (!paste) {
            throw new DeviceError('device-input-unavailable', 'This device takes no pasted text from Ruimte');
        }
        await this.guarded(() => paste(text));
    }

    private openFor(backendId: string, deviceId: string, clientId: string): DeviceSession {
        const session = this.sessions.get(sessionKey(backendId, deviceId));
        if (!session || !session.clients.has(clientId)) {
            throw new DeviceError('device-not-open', 'Open the device before sending input');
        }
        return session;
    }

    /* Whether Ruimte types on this device; a backend that types through keys needs the device to take input. */
    canType(device: DeviceInfo): boolean {
        return this.known(device.backendId)?.type !== undefined && device.capabilities.input;
    }

    async type(backendId: string, platform: DevicePlatform, deviceId: string, text: string, keyboard: () => Promise<DeviceKeyboard>): Promise<void> {
        const backend = await this.resolve(backendId, platform);
        const type = backend.type?.bind(backend);
        if (!type) {
            throw new DeviceError('device-input-unavailable', 'Ruimte cannot type on this device');
        }
        await this.guarded(() => type(deviceId, text, keyboard));
    }

    canTree(device: DeviceInfo): boolean {
        return this.known(device.backendId)?.tree !== undefined;
    }

    async tree(backendId: string, platform: DevicePlatform, deviceId: string): Promise<DeviceTree> {
        const backend = await this.resolve(backendId, platform);
        const read = backend.tree?.bind(backend);
        if (!read) {
            throw new DeviceError('device-tree-unavailable', 'Ruimte cannot read the accessibility tree of this device');
        }
        return this.guarded(() => read(deviceId));
    }

    closeTree(backendId: string, deviceId: string): void {
        this.known(backendId)?.closeTree?.(deviceId);
    }

    closeAll(): void {
        for (const key of [...this.sessions.keys()]) {
            this.destroy(key);
        }
        for (const backend of this.backends.values()) {
            backend.closeAll?.();
        }
        this.inside.closeAll();
    }

    private async checkPath(path: string, backend: DeviceBackend): Promise<void> {
        if (!isAbsolute(path)) {
            throw new DeviceError('device-path-refused', `${path} is not a path on this machine: name it from the root`);
        }
        const only = readInsideOnly(path);
        if (only !== null && this.backends.has(backend.id)) {
            throw new DeviceError(
                'device-path-refused',
                `${only.path} exists only inside an environment, and a device of this machine reads this machine's files`
            );
        }
        try {
            await this.files.refuse(path);
        } catch (error) {
            throw new DeviceError('device-path-refused', error instanceof Error ? error.message : `${path} is not handed to a device`);
        }
    }

    /* A paste goes through the source when it pastes itself, and otherwise sets the clipboard and presses the paste chord. */
    private async pasteInto(backend: DeviceBackend, deviceId: string, source: DeviceSource | null, text: string): Promise<void> {
        if (source?.paste) {
            await source.paste(text);
            return;
        }
        if (!backend.writeClipboard || !source?.keys) {
            throw new DeviceError('device-not-open', 'Open the device before pasting into it');
        }
        await backend.writeClipboard(deviceId, text);
        await source.keys([KEY_LEFT_COMMAND, KEY_V]);
    }

    /* The running session of a device, or a new one; `formats` is what the client that asks can draw, null for a holder that draws nothing. */
    private async sessionFor(
        backendId: string,
        platform: DevicePlatform,
        deviceId: string,
        formats: readonly DeviceVideoFormat[] | null
    ): Promise<DeviceSession> {
        const key = sessionKey(backendId, deviceId);
        const joined = (session: DeviceSession): DeviceSession => {
            if (formats !== null) {
                requireFormat(session.source, formats);
            }
            return session;
        };
        const running = this.sessions.get(key);
        if (running) {
            return joined(running);
        }
        const backend = await this.resolve(backendId, platform);
        if (!backend.createSource) {
            throw new DeviceError('device-capture-unavailable', 'Device capture is not installed on this machine');
        }
        const device = (await backend.list()).find((candidate) => candidate.deviceId === deviceId);
        if (!device) {
            throw new DeviceError('device-not-found', 'The device is no longer available');
        }
        if (device.state !== 'booted') {
            throw new DeviceError('device-not-booted', 'Start the device before opening it');
        }
        if (this.known(backendId) !== backend) {
            throw new DeviceError('device-not-found', 'The environment this device lives in went away while it was opened');
        }
        // Another open may have made the session while this one listed the devices.
        const raced = this.sessions.get(key);
        if (raced) {
            return joined(raced);
        }
        let source: DeviceSource;
        try {
            source = backend.createSource(deviceId);
        } catch (error) {
            throw deviceErrorOf(error);
        }
        if (formats !== null) {
            requireFormat(source, formats);
        }
        const streamId = `device:${randomUUID()}`;
        const session: DeviceSession = { clients: new Set(), holds: new Map(), info: device, source, streamId, unregister: () => undefined };
        session.unregister = this.streams.register(streamId, source);
        this.sessions.set(key, session);
        return session;
    }

    /* One client or holder out; the source keeps producing frames while it is registered, so the last one leaving ends the session. */
    private leave(key: string, clientId: string): void {
        const session = this.sessions.get(key);
        if (!session) {
            return;
        }
        session.clients.delete(clientId);
        this.frames.stop(key, clientId);
        if (session.clients.size === 0) {
            this.destroy(key);
        }
    }

    private known(backendId: string): DeviceBackend | undefined {
        return this.backends.get(backendId) ?? this.inside.known(backendId);
    }

    private async resolve(backendId: string, platform: DevicePlatform): Promise<DeviceBackend> {
        const backend = this.backends.get(backendId) ?? (await this.inside.resolve(backendId));
        if (!backend || backend.platform !== platform) {
            throw new DeviceError('platform-unavailable', `${platform === 'ios' ? 'iOS' : 'Android'} devices are not available on this machine`);
        }
        return backend;
    }

    private async startFrameEvents(session: DeviceSession, clientId: string, binary: boolean): Promise<void> {
        const key = sessionKey(session.info.backendId, session.info.deviceId);
        const events = (frame: LiveStreamFrame): LiveEvent =>
            binary
                ? { event: 'device.frame', payload: frameHeader(session.info, frame), bytes: frame.data }
                : { event: 'device.frame', payload: { ...frameHeader(session.info, frame), data: Buffer.from(frame.data).toString('base64') } };
        await this.guarded(() => this.frames.start(key, session.streamId, clientId, events));
    }

    private destroyOf(backendIds: ReadonlySet<string>): void {
        for (const [key, session] of [...this.sessions]) {
            if (backendIds.has(session.info.backendId)) {
                this.destroy(key);
            }
        }
    }

    private destroy(key: string): void {
        const session = this.sessions.get(key);
        if (!session) {
            return;
        }
        this.sessions.delete(key);
        this.frames.stopAll(key);
        session.unregister();
    }

    /* Runs work of a backend or a source, its failure in the words and codes a client knows. */
    private async guarded<T>(work: () => Promise<T>): Promise<T> {
        try {
            return await work();
        } catch (error) {
            throw deviceErrorOf(error);
        }
    }
}

function sessionKey(backendId: string, deviceId: string): string {
    return streamKeyOf(backendId, deviceId);
}

/* The clipboard of an open source, for a backend that has none of its own. */
function clipboardOf(source: DeviceSource | null): Required<Pick<DeviceSource, 'readClipboard' | 'writeClipboard'>> {
    if (source === null) {
        throw new DeviceError('device-not-open', 'Open the device before using its clipboard');
    }
    const { readClipboard, writeClipboard } = source;
    if (!readClipboard || !writeClipboard) {
        throw new DeviceError('device-action-unavailable', 'This device has no clipboard Ruimte reaches');
    }
    return { readClipboard: () => readClipboard.call(source), writeClipboard: (text) => writeClipboard.call(source, text) };
}

function requireFormat(source: DeviceSource, formats: readonly DeviceVideoFormat[]): void {
    if (!formats.includes(source.format ?? 'jpeg')) {
        throw new DeviceError('device-format-unsupported', 'Update Ruimte on this device to show it');
    }
}

function frameHeader(device: DeviceInfo, frame: LiveStreamFrame): LiveFrameHeader<'device.frame'> {
    return {
        deviceId: device.deviceId,
        backendId: device.backendId,
        platform: device.platform,
        sequence: frame.sequence,
        width: frame.width,
        height: frame.height,
        ...(frame.format ? { format: frame.format } : {}),
        ...(frame.keyFrame !== undefined ? { keyFrame: frame.keyFrame } : {})
    };
}
