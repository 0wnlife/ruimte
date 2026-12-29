import { instanceKey, projectKey, type PlaceKey } from '../disk/place-key.ts';
import type { EnvironmentBindings } from './bindings.ts';
import type { InsideLocation } from './location.ts';

/* A project that lives inside an instance, as the registry holds it. */
export interface LocatedProject {
    projectId: string;
    location: InsideLocation;
    // Its path inside.
    folder: string;
}

/*
 * What is made ready, started and stopped as one: a folder of the machine bound to an environment, or an instance of an
 * environment, which every project that lives in it shares.
 */
export type Unit =
    | { kind: 'bound'; key: PlaceKey; environment: string; projectId: string }
    | { kind: 'instance'; key: PlaceKey; environment: string; location: InsideLocation };

/* Which unit each project of this machine runs in, by where it lives and else by what a person bound it to. */
export class EnvironmentUnits {
    private readonly bindings: EnvironmentBindings;
    private readonly located: () => readonly LocatedProject[];

    /* `located` is read at every lookup, so a project that opens, moves or goes counts at once. */
    constructor(bindings: EnvironmentBindings, located: () => readonly LocatedProject[]) {
        this.bindings = bindings;
        this.located = located;
    }

    /* The project's unit; null for one that runs on the machine. */
    of(projectId: string): Unit | null {
        const location = this.locationOf(projectId);

        if (location !== null) {
            return this.at(location);
        }

        const environment = this.bindings.of(projectId);

        return environment === null ? null : { kind: 'bound', key: projectKey(projectId), environment, projectId };
    }

    at(location: InsideLocation): Extract<Unit, { kind: 'instance' }> {
        return { kind: 'instance', key: instanceKey(location.environment, location.instance), environment: location.environment, location };
    }

    /* The instance a project lives in; null for a folder on the machine. */
    locationOf(projectId: string): InsideLocation | null {
        return this.located().find((project) => project.projectId === projectId)?.location ?? null;
    }

    hasProjectsInside(): boolean {
        return this.located().length > 0;
    }

    /* The projects that live in an instance. */
    livingIn(key: PlaceKey): LocatedProject[] {
        return this.located().filter(({ location }) => instanceKey(location.environment, location.instance) === key);
    }

    all(): Unit[] {
        const units = new Map<PlaceKey, Unit>();

        for (const projectId of [...this.bindings.projects(), ...this.located().map((project) => project.projectId)]) {
            const unit = this.of(projectId);

            if (unit !== null) {
                units.set(unit.key, unit);
            }
        }

        return [...units.values()];
    }

    /* Whether the unit is still what its project runs in, which a bind made while something was under way changes. */
    isCurrent(unit: Unit): boolean {
        return unit.kind === 'instance' || this.of(unit.projectId)?.environment === unit.environment;
    }
}
