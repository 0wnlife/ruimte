import { DeviceUnavailableSchema, type DeviceInfo, type DevicePlatform, type DeviceUnavailable } from '@ruimte/contracts';
import type { PlaceKey } from '../disk/place-key.ts';
import { realTimers, type Timers } from '../timers.ts';
import { DeviceError, deviceErrorOf } from './device-error.ts';
import { backendsInside, insideTag, type ScrcpyServerBytes } from './inside-backend.ts';
import type { InsideDevicePlace } from './inside-place.ts';
import { findDeviceTools } from './inside-tools.ts';
import type { DeviceBackend, InsideBackends, InsideSurvey } from './manager.ts';

/*
 * The devices of an instance of an environment a project lives in. A device SDK can be installed there (Android's
 * `adb` and `emulator`, or `xcrun simctl` on a Mac reached as an environment), so it is looked for on the login PATH
 * inside, the way the language servers of such a project are, and everything Ruimte asks of such a device runs there
 * through the instance's file guest: listing, starting, installing an app by its path inside, shots, input and the
 * tools beside them. Nothing is copied out of the project for it.
 */

/* How long a survey waits for one instance before it lists the rest without it. */
export const SURVEY_LIMIT_MS = 10_000;
/* How long after a look for the tooling failed the next one is taken, so an instance that cannot answer is not asked at every survey. */
export const LOOK_AGAIN_MS = 30_000;

interface PlaceList {
    devices: DeviceInfo[];
    unavailable: DeviceUnavailable[];
    answered: boolean;
}

/* A list of one instance under way, shared by every survey that comes meanwhile; `late` once it outlived the wait. */
interface Listing {
    list: Promise<PlaceList>;
    late: boolean;
}

/* What is kept of an instance for as long as it is ready. */
interface Found {
    place: InsideDevicePlace;
    look: Promise<readonly DeviceBackend[]>;
    /* What the look found, once it did. */
    backends: readonly DeviceBackend[];
    failedAt: number | null;
    listing: Listing | null;
}

export interface InsideDevicesOptions {
    /* The instances that are ready now and have a project open on this machine; nothing here makes one ready. */
    places(): InsideDevicePlace[];
    /* The screen server beside Ruimte, for the input only it gives a device inside; null where there is none. */
    scrcpyServer: ScrcpyServerBytes;
    timers?: Timers;
    now?: () => number;
}

function unavailableAs(platform: DevicePlatform, place: InsideDevicePlace, error: unknown): DeviceUnavailable {
    const { code, message } = deviceErrorOf(error);
    return { platform, code, message: `${place.title}: ${message}`.slice(0, DeviceUnavailableSchema.shape.message.maxLength ?? undefined) };
}

async function listOf(found: Found): Promise<PlaceList> {
    let backends: readonly DeviceBackend[];
    try {
        backends = await found.look;
    } catch (error) {
        return { devices: [], unavailable: [unavailableAs('android', found.place, error)], answered: false };
    }
    const lists = await Promise.allSettled(backends.map((backend) => backend.list()));
    return {
        devices: lists.flatMap((list) => (list.status === 'fulfilled' ? list.value : [])),
        unavailable: lists.flatMap((list, index) => (list.status === 'fulfilled' ? [] : [unavailableAs(backends[index]!.platform, found.place, list.reason)])),
        answered: lists.some((list) => list.status === 'fulfilled')
    };
}

/*
 * The device backends of every ready instance, looked for once per instance and its file guest: on first device use
 * after it got ready, and again once it got ready anew (`forget`). An instance without tooling has none, and is not
 * asked again until then; one whose look failed is asked again after a pause.
 */
export class InsideDevices implements InsideBackends {
    private readonly places: () => InsideDevicePlace[];
    private readonly scrcpyServer: ScrcpyServerBytes;
    private readonly timers: Timers;
    private readonly now: () => number;
    private readonly found = new Map<PlaceKey, Found>();
    private readonly goneListeners = new Set<(backendIds: ReadonlySet<string>) => void>();

    constructor(options: InsideDevicesOptions) {
        this.places = () => options.places();
        this.scrcpyServer = options.scrcpyServer;
        this.timers = options.timers ?? realTimers;
        this.now = options.now ?? (() => performance.now());
    }

    async survey(): Promise<InsideSurvey> {
        const places = this.places();
        const keys = new Set(places.map((place) => place.key));
        for (const key of [...this.found.keys()]) {
            if (!keys.has(key)) {
                this.forget(key);
            }
        }
        const lists = await Promise.all(places.map((place) => this.list(this.lookIn(place))));
        return {
            devices: lists.flatMap((list) => list.devices),
            unavailable: lists.flatMap((list) => list.unavailable),
            answered: lists.some((list) => list.answered)
        };
    }

    async at(key: PlaceKey): Promise<readonly DeviceBackend[]> {
        const place = this.places().find((candidate) => candidate.key === key);
        if (place === undefined) {
            this.forget(key);
            throw new DeviceError('device-environment-unavailable', 'The environment this device lives in is not ready, or has no project open here');
        }
        return this.lookIn(place).look;
    }

    known(backendId: string): DeviceBackend | undefined {
        for (const { backends } of this.found.values()) {
            const backend = backends.find((candidate) => candidate.id === backendId);
            if (backend !== undefined) {
                return backend;
            }
        }
        return undefined;
    }

    async resolve(backendId: string): Promise<DeviceBackend | undefined> {
        const place = this.places().find((candidate) => backendId.endsWith(insideTag(candidate.key)));
        return place === undefined ? undefined : (await this.at(place.key)).find((backend) => backend.id === backendId);
    }

    onGone(listener: (backendIds: ReadonlySet<string>) => void): void {
        this.goneListeners.add(listener);
    }

    /* The instance's readiness changed: what was made for it ends, and its tooling is looked for again at the next use. */
    forget(key: PlaceKey): void {
        const found = this.found.get(key);
        if (found === undefined) {
            return;
        }
        this.found.delete(key);
        this.end(found);
    }

    closeAll(): void {
        for (const key of [...this.found.keys()]) {
            this.forget(key);
        }
    }

    private end({ backends }: Found): void {
        for (const backend of backends) {
            backend.closeAll?.();
        }
        const ids = new Set(backends.map((backend) => backend.id));
        for (const listener of this.goneListeners) {
            listener(ids);
        }
    }

    private lookIn(place: InsideDevicePlace): Found {
        const known = this.found.get(place.key);
        if (known !== undefined) {
            const sameGuest = known.place.fs === place.fs;
            if (sameGuest && (known.failedAt === null || this.now() - known.failedAt < LOOK_AGAIN_MS)) {
                return known;
            }
            this.forget(place.key);
        }
        const found: Found = { place, look: this.look(place), backends: [], failedAt: null, listing: null };
        this.found.set(place.key, found);
        found.look.then(
            (backends) => {
                found.backends = backends;
                // The instance went while it was looked in.
                if (this.found.get(place.key) !== found) {
                    this.end(found);
                }
            },
            () => {
                found.failedAt = this.now();
            }
        );
        return found;
    }

    private async look(place: InsideDevicePlace): Promise<readonly DeviceBackend[]> {
        return backendsInside(place, await findDeviceTools(place), this.scrcpyServer);
    }

    /* The devices of one instance; one that does not answer in time is reported, and at once for as long as it still does not. */
    private list(found: Found): Promise<PlaceList> {
        const listing = found.listing ?? this.startListing(found);
        const slow: PlaceList = {
            devices: [],
            unavailable: [unavailableAs('android', found.place, new DeviceError('device-environment-unavailable', 'its devices did not answer in time'))],
            answered: false
        };
        if (listing.late) {
            return Promise.resolve(slow);
        }
        return new Promise((resolve) => {
            const stop = this.timers.set(() => {
                listing.late = true;
                resolve(slow);
            }, SURVEY_LIMIT_MS);
            void listing.list.then((list) => {
                stop();
                resolve(list);
            });
        });
    }

    private startListing(found: Found): Listing {
        const listing: Listing = { list: listOf(found), late: false };
        found.listing = listing;
        void listing.list.then(() => {
            found.listing = null;
        });
        return listing;
    }
}
