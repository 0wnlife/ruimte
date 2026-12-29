import { RunsInsideError } from '../disk/machine-start.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import { gitExecutorOn, MACHINE_GIT, onGit, type GitExecutor } from './executor.ts';

/*
 * Where git runs for a folder of this machine whose project the caller does not name: here, or inside the environment that
 * can write the folder. The environments answer it (`WorkPlaces.at`); without them everything runs here.
 */
type PlaceOf = (folder: string) => Promise<FsLookup>;

const known = new Set<PlaceOf>();

/* Has every such call of this process ask `placeOf`, until the answer is called. */
export function provideFolderPlaces(placeOf: PlaceOf): () => void {
    known.add(placeOf);

    return () => {
        known.delete(placeOf);
    };
}

/* Git in a place that was looked up. One that is not ready throws why, as a refused start does: neither runs here instead. */
export function gitAt(lookup: FsLookup): GitExecutor {
    if (lookup.kind === 'not-ready') {
        throw new RunsInsideError('runs-inside', lookup.reason);
    }

    return gitExecutorOn(lookup.fs);
}

/* Runs `work`, and the git in it, where what is done in `folder` runs. */
export async function inFolder<T>(folder: string, work: () => Promise<T>): Promise<T> {
    for (const placeOf of known) {
        const git = gitAt(await placeOf(folder));

        if (git.fs.place.kind !== 'machine') {
            return await onGit(git, work);
        }
    }

    return await onGit(MACHINE_GIT, work);
}

/* A method without an argument would pass for one that takes a folder, so it is left out by its parameters. */
type FolderMethod<Service> = {
    [Name in keyof Service]: Service[Name] extends (folder: string, ...rest: never[]) => Promise<unknown>
        ? Parameters<Service[Name]> extends []
            ? never
            : Name
        : never;
}[keyof Service];

type AsyncMethod<Service> = {
    [Name in keyof Service]: Service[Name] extends (...asked: never[]) => Promise<unknown> ? Name : never;
}[keyof Service];

type FolderOf<Service> = {
    [Name in keyof Service]?: Service[Name] extends (asked: infer Asked, ...rest: never[]) => Promise<unknown> ? (asked: Asked) => string : never;
};

/* Where each method of a service runs. */
interface FolderMethods<Service, Placed, Found extends keyof Service, Here> {
    /* These take a folder first, and run where what is done in it runs. */
    byFolder: readonly Placed[];
    /* The same for one that takes something its folder is found in. */
    folderOf?: Pick<FolderOf<Service>, Found>;
    /* These run on the machine, whatever they are asked. */
    onMachine?: readonly Here[];
}

/* Asks for the asynchronous methods that were not named, so one added later cannot run on the machine without a word. */
type EveryOne<Unnamed> = [Unnamed] extends [never] ? unknown : { unnamed: Unnamed };

/*
 * A git service for who holds it without ever naming a place. Every asynchronous method is named here with where it runs;
 * the others only answer from what is known, on the machine.
 */
export function folderService<
    Service extends object,
    const Placed extends FolderMethod<Service> = never,
    const Found extends AsyncMethod<Service> = never,
    const Here extends AsyncMethod<Service> = never
>(service: Service, methods: FolderMethods<Service, Placed, Found, Here> & EveryOne<Exclude<AsyncMethod<Service>, Placed | Here | Found>>): Service {
    const { byFolder, folderOf }: FolderMethods<Service, Placed, Found, Here> = methods;
    const asked = new Map<PropertyKey, (first: never) => string>([
        ...byFolder.map((name) => [name, (folder: string) => folder] as const),
        ...(Object.entries(folderOf ?? {}) as [string, (first: never) => string][])
    ]);

    return new Proxy(service, {
        get(target, name) {
            const member: unknown = Reflect.get(target, name, target);

            if (typeof member !== 'function') {
                return member;
            }

            const folder = asked.get(name);

            return (...args: unknown[]): unknown => {
                const ask = (): unknown => Reflect.apply(member, target, args);

                return folder === undefined ? onGit(MACHINE_GIT, ask) : inFolder(folder(args[0] as never), ask as () => Promise<unknown>);
            };
        }
    });
}
