import { realpathSync } from 'node:fs';
import type { PlaceKey } from '../disk/place-key.ts';
import { errorText } from '../error-text.ts';
import type { EnvironmentBindings } from './bindings.ts';
import { hostPath, insidePath } from './boot.ts';
import type { LivesInside, PlaceLookup, Placement } from './placement.ts';
import type { StartOwner } from './start-owner.ts';
import type { EnvironmentUnits, Unit } from './units.ts';

/* Whose start it is, and the folder it starts in: one on the machine, or a path inside for a project that lives there. */
export interface PlacedStart {
    owner: StartOwner;
    cwd: string;
}

/* A folder as another place has it: at a path there, nowhere there, or not to be told now. */
export type SeenFolder = { kind: 'at'; path: string } | { kind: 'elsewhere' } | { kind: 'unknown' };

/* What is known of the environments at the moment of a lookup. */
export interface KnownPlaces {
    prepared(key: PlaceKey): Placement | undefined;
    /* Why an environment is not ready, for the reason a refused start gives. */
    failure(key: PlaceKey): string | undefined;
    title(environment: string): string;
    /* How a start of a project that lives in a ready instance runs there, or the folder of the project that is not there. */
    livesAt(key: PlaceKey, projectId: string): LivesInside | { missing: string };
}

/*
 * Decides where a process runs: on the machine, inside a ready environment, or nowhere. The project that owns the start
 * decides, never the folder: a process inside can write in a folder it shares with the machine, its `.git` included, and
 * would otherwise choose where the next one runs. The folder only says where inside it starts. Whatever cannot be told
 * is blocked, never on the machine instead.
 */
export class PlaceResolver {
    private readonly bindings: EnvironmentBindings;
    private readonly units: EnvironmentUnits;
    private readonly known: KnownPlaces;

    constructor(bindings: EnvironmentBindings, units: EnvironmentUnits, known: KnownPlaces) {
        this.bindings = bindings;
        this.units = units;
        this.known = known;
    }

    /* Why nothing starts in a unit that is not ready. */
    notReady(unit: Unit): string {
        const title = this.known.title(unit.environment);
        const failure = this.known.failure(unit.key);

        if (failure !== undefined) {
            return `${title} is not ready: ${failure}`;
        }

        return unit.kind === 'bound'
            ? `This project runs in ${title}, which is not ready. Start it from the Run menu.`
            : `This project lives in ${title}, which is not ready. Start it first.`;
    }

    /*
     * The folder of a process that runs already, as `place` has it: the machine (null), or an instance projects live in.
     * The same path in two places is two folders, unless a mount shows one in the other.
     */
    folderAt({ owner, cwd }: PlacedStart, place: PlaceKey | null): SeenFolder {
        const unit = owner.kind === 'project' ? this.units.of(owner.projectId) : null;
        const home = unit?.kind === 'instance' ? unit.key : null;

        if (owner.kind === 'unknown' && this.units.hasProjectsInside()) {
            return { kind: 'unknown' };
        }
        if (home === place) {
            return { kind: 'at', path: cwd };
        }

        // Mounts lead between the machine and an instance; from one instance to another nothing does.
        const mounts = home === null || place === null ? this.known.prepared((home ?? place)!)?.mounts : [];

        if (mounts === undefined) {
            return { kind: 'unknown' };
        }

        const path = home === null ? insidePath(cwd, mounts) : hostPath(cwd, mounts);

        return path === null ? { kind: 'elsewhere' } : { kind: 'at', path };
    }

    placeNow({ owner, cwd }: PlacedStart): PlaceLookup {
        if (owner.kind === 'none') {
            return { kind: 'machine' };
        }

        const unit = owner.kind === 'project' ? this.units.of(owner.projectId) : null;

        // Where a project lives is no binding, so it holds whatever the file of the bindings says.
        if (owner.kind === 'project' && unit?.kind === 'instance') {
            return this.placeLiving(unit, owner.projectId, cwd);
        }
        if (this.bindings.unreadable !== null) {
            return { kind: 'blocked', reason: this.bindings.unreadable };
        }
        if (owner.kind === 'unknown') {
            return this.bindings.projects().length > 0 || this.units.hasProjectsInside()
                ? {
                      kind: 'blocked',
                      reason: 'Ruimte cannot tell which project this belongs to, and a project on this machine runs in an environment. Save the project and start it again.'
                  }
                : { kind: 'machine' };
        }

        return unit === null ? { kind: 'machine' } : this.placeBound(unit, cwd);
    }

    private placeLiving(unit: Unit, projectId: string, cwd: string): PlaceLookup {
        const placement = this.known.prepared(unit.key);

        if (placement === undefined) {
            return { kind: 'blocked', reason: this.notReady(unit) };
        }

        const lives = this.known.livesAt(unit.key, projectId);

        return 'missing' in lives
            ? { kind: 'blocked', reason: `${lives.missing} is not inside ${placement.title}` }
            : { kind: 'inside', placement, cwd, lives };
    }

    private placeBound(unit: Unit, cwd: string): PlaceLookup {
        const placement = this.known.prepared(unit.key);

        if (placement === undefined) {
            return { kind: 'blocked', reason: this.notReady(unit) };
        }

        const title = this.known.title(unit.environment);

        let real: string;

        try {
            real = realpathSync(cwd);
        } catch (e) {
            return { kind: 'blocked', reason: `Ruimte cannot tell where ${cwd} is inside ${title}: ${errorText(e)}` };
        }

        const inside = insidePath(real, placement.mounts);

        if (inside === null) {
            return {
                kind: 'blocked',
                reason: `${cwd} is not shared with ${title}. A worktree of this project runs there only when ${title} mounts the worktree folder too.`
            };
        }

        return { kind: 'inside', placement, cwd: inside, lives: null };
    }
}
