import { realpathSync } from 'node:fs';
import { insideOwnerOf, readInsideOnly } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import { errorText } from '../error-text.ts';
import type { EnvironmentBindings } from './bindings.ts';
import { insidePath } from './boot.ts';
import type { PlaceLookup, Placement } from './placement.ts';
import type { StartOwner } from './start-owner.ts';

/* Whose start it is, and the folder on the machine it starts in. */
export interface PlacedStart {
    owner: StartOwner;
    cwd: string;
}

/* What is known of the environments at the moment of a lookup. */
export interface KnownPlaces {
    prepared(projectId: string): Placement | undefined;
    /* Why a bound project is not ready, for the reason a refused start gives. */
    failure(projectId: string): string | undefined;
    title(environment: string): string;
    /* Whether a project of this machine lives inside an environment, which no binding says. */
    projectsInside(): boolean;
}

/*
 * Decides where a process runs: on the machine, inside a ready environment, or nowhere. The project that owns the start
 * decides, never the folder: a process inside can write in a folder it shares with the machine, its `.git` included, and
 * would otherwise choose where the next one runs. The folder only says where inside it starts. Whatever cannot be told
 * is blocked, never on the machine instead.
 */
export class PlaceResolver {
    private readonly bindings: EnvironmentBindings;
    private readonly known: KnownPlaces;

    constructor(bindings: EnvironmentBindings, known: KnownPlaces) {
        this.bindings = bindings;
        this.known = known;
    }

    placeNow(start: PlacedStart): PlaceLookup {
        const place = this.placeOf(start);
        const only = readInsideOnly(start.cwd);

        return place.kind === 'machine' && only !== null
            ? { kind: 'blocked', reason: `${only.path} exists only inside an environment, and this does not run in one.` }
            : place;
    }

    private placeOf({ owner, cwd }: PlacedStart): PlaceLookup {
        if (owner.kind === 'none') {
            return { kind: 'machine' };
        }
        if (this.bindings.unreadable !== null) {
            return { kind: 'blocked', reason: this.bindings.unreadable };
        }
        if (owner.kind === 'unknown') {
            return this.bindings.projects().length > 0 || this.known.projectsInside()
                ? {
                      kind: 'blocked',
                      reason: 'Ruimte cannot tell which project this belongs to, and a project on this machine runs in an environment. Save the project and start it again.'
                  }
                : { kind: 'machine' };
        }

        const environment = this.bindings.of(owner.projectId);

        return environment === null ? { kind: 'machine' } : this.placeBound(owner.projectId, this.known.title(environment), cwd);
    }

    /* Why nothing of a bound project runs inside now. */
    notReady(projectId: string): string {
        const environment = this.bindings.of(projectId);
        const title = environment === null ? 'an environment' : this.known.title(environment);
        const failure = this.known.failure(projectId);

        return failure === undefined ? `This project runs in ${title}, which is not ready. Start it from the Run menu.` : `${title} is not ready: ${failure}`;
    }

    private placeBound(projectId: string, title: string, cwd: string): PlaceLookup {
        const placement = this.known.prepared(projectId);

        if (placement === undefined) {
            return { kind: 'blocked', reason: this.notReady(projectId) };
        }

        const only = readInsideOnly(cwd);

        if (only !== null) {
            return only.owner === insideOwnerOf(projectKey(projectId))
                ? { kind: 'inside', placement, cwd: only.path }
                : { kind: 'blocked', reason: `${only.path} is inside the environment of another project.` };
        }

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

        return { kind: 'inside', placement, cwd: inside };
    }
}
