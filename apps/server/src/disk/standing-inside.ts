/* Whether a checkout stands at a path in an environment; `unknown` when the user processes run as may not look there. */
export type StandingInside = 'stands' | 'gone' | 'unknown';

/* The same by path, for those that were asked about. */
export type Standings = ReadonlyMap<string, StandingInside>;
