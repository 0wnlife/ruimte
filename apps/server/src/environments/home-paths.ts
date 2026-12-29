import { existsSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { isBelow, isWithin } from '@adecore/utils/path';
import { writtenOnTheWay } from '../disk/machine-start.ts';
import { realOfNearest } from '../disk/real-path.ts';
import type { HomeGroup, HomePath, HomeSettings } from './home-catalog.ts';

/* An item of the home folder as the person has it for the machine or one project. */
export interface OfferedItem {
    id: string;
    /* Null for a file or folder of the person's own. */
    group: HomeGroup | null;
    on: boolean;
    paths: readonly HomePath[];
    settings: readonly HomeSettings[];
}

/* Why a path that is on stays out: it leads to what is never copied, or through a folder a process inside can write, or that cannot be told. */
export interface PathRefusal {
    code: 'kept' | 'written' | 'untold';
    detail: string;
}

export interface JudgedPath {
    /* As it is handed over: `skip` also has what is off or refused below it. */
    path: HomePath;
    there: boolean;
    refusal: PathRefusal | null;
    copied: boolean;
    /* For a path of the person's own that is copied: the path of an item that is off and holds it. */
    within: string | null;
}

export interface JudgedItem extends Omit<OfferedItem, 'paths'> {
    paths: readonly JudgedPath[];
}

export interface HomePathsOptions {
    /* `$RUIMTE_HOME`, which is never copied: it holds the machine's own keys. */
    ruimteHome: string;
    /* The account folders, which have a place of their own on the list and whose history stays here. */
    accountFolders(): readonly string[];
}

/*
 * The one judge of a path of the home folder, for what is handed over and for the list a person reads, so the two never
 * say something else. Paths are compared as they were typed and as they really are, since either may be a link.
 */
export class HomePaths {
    private readonly options: HomePathsOptions;

    constructor(options: HomePathsOptions) {
        this.options = options;
    }

    async refusal(host: string): Promise<PathRefusal | null> {
        if (await this.isKept(host)) {
            return { code: 'kept', detail: host };
        }

        try {
            const written = await writtenOnTheWay(host);

            return written === null ? null : { code: 'written', detail: written };
        } catch {
            return { code: 'untold', detail: host };
        }
    }

    /* Whether a path holds, or lies in, what is never copied from here. */
    async isKept(host: string): Promise<boolean> {
        const kept = [this.options.ruimteHome, ...this.options.accountFolders()];
        const real = await realOfNearest(host);

        for (const folder of kept) {
            if (overlaps(resolve(folder), host) || overlaps(await realOfNearest(resolve(folder)), real)) {
                return true;
            }
        }

        return false;
    }

    /* Every item with what becomes of each of its paths, all of them judged together, since one may hold another. */
    async judge(items: readonly OfferedItem[]): Promise<JudgedItem[]> {
        const judged = await Promise.all(
            items.map(async (item) => ({
                item,
                paths: await Promise.all(
                    item.paths.map(async (path) => {
                        const there = existsSync(path.host);
                        const refusal = item.on && there ? await this.refusal(path.host) : null;

                        return { path, there, refusal, copied: item.on && there && refusal === null, places: await placesOf(path.host) };
                    })
                )
            }))
        );
        // What must not come along with a folder above it: an item that is off, one that is refused, and what any item leaves out.
        const barred = await Promise.all(
            judged.flatMap(({ item, paths }) =>
                paths.flatMap(({ path, refusal }) => [
                    ...(item.on && refusal === null ? [] : [placesOf(path.host)]),
                    ...path.skip.map((name) => placesOf(join(path.host, ...name.split('/'))))
                ])
            )
        );
        const off = judged.filter(({ item }) => !item.on).flatMap(({ paths }) => paths);
        const claims = judged.flatMap(({ item, paths }) =>
            paths.map(({ path, places, refusal }) => ({ at: path.at, places, comes: item.on && refusal === null }))
        );

        return await Promise.all(
            judged.map(async ({ item, paths }) => ({
                ...item,
                paths: await Promise.all(
                    paths.map(async ({ path, there, refusal, copied, places }) => {
                        const below = copied ? [...barred.flatMap((inner) => namesBelow(places, inner)), ...(await claimedBelow(path, claims))] : [];

                        return {
                            path: { ...path, skip: [...new Set([...path.skip, ...below])] },
                            there,
                            refusal,
                            copied,
                            within: copied && item.group === null ? (off.find((outer) => holds(outer.places, places))?.path.host ?? null) : null
                        };
                    })
                )
            }))
        );
    }
}

/* The place inside that an item of the list has, whether its own file there comes along or it stays out. */
interface Claim {
    at: string;
    places: readonly string[];
    comes: boolean;
}

/*
 * What of a folder would land where another item goes. An item may come from elsewhere, as `gh` does with `XDG_CONFIG_HOME`
 * set, and an older file at its usual place would then stand in for it inside. The very file that comes along may stay.
 */
async function claimedBelow({ host, at }: HomePath, claims: readonly Claim[]): Promise<string[]> {
    const names = await Promise.all(
        claims
            .filter((claim) => claim.at.startsWith(`${at}/`))
            .map(async ({ at: claimed, places, comes }) => {
                const name = claimed.slice(at.length + 1);

                return comes && places.includes(await realOfNearest(join(host, ...name.split('/')))) ? null : name;
            })
    );

    return names.filter((name) => name !== null);
}

function overlaps(left: string, right: string): boolean {
    return isWithin(left, right) || isWithin(right, left);
}

/* A path as typed, by the real folder it is in, and by where it leads itself. */
async function placesOf(host: string): Promise<string[]> {
    return [...new Set([host, join(await realOfNearest(dirname(host)), basename(host)), await realOfNearest(host)])];
}

/* What `inner` is called below `outer`, with `/`; more than one name when a link leads there too, none when it is not below. */
function namesBelow(outer: readonly string[], inner: readonly string[]): string[] {
    return outer.flatMap((folder) => inner.filter((place) => isBelow(folder, place)).map((place) => relative(folder, place).split(sep).join('/')));
}

function holds(outer: readonly string[], inner: readonly string[]): boolean {
    return outer.some((folder) => inner.some((place) => isWithin(folder, place)));
}
