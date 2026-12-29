declare const placeKey: unique symbol;

/*
 * What names one place inside an environment that is ready or not, such as a project bound to one. A type of its own
 * and never a bare string, so the id of a project and the key of an instance cannot stand in for each other. It lives in
 * a low folder, since a place on disk carries it as the id of its environment. Every kind of place has its own
 * constructor here, whose prefix keeps the kinds apart.
 */
export type PlaceKey = string & { readonly [placeKey]: true };

const PROJECT = 'project:';

/* The place of a project that runs in the environment it is bound to. */
export function projectKey(projectId: string): PlaceKey {
    return `${PROJECT}${projectId}` as PlaceKey;
}

/* The project a place is of; null for a place of another kind. */
export function projectOfKey(key: PlaceKey): string | null {
    return key.startsWith(PROJECT) ? key.slice(PROJECT.length) : null;
}
