/* Whether a checkout stands at a path in an environment; `unknown` when the user processes run as may not look there. */
export type StandingInside = 'stands' | 'gone' | 'unknown';

/* The same by path. One that is not in it was not answered for, which is no `unknown`. */
export type Standings = ReadonlyMap<string, StandingInside>;
