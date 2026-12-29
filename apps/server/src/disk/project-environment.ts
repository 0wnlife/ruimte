/*
 * That nobody can tell where a project runs, since the file that says which project runs in which environment does not
 * read. A case of its own: it is not the machine, no environment, and nothing a person's yes can count for.
 */
export class UnknownEnvironment {
    readonly reason: string;

    constructor(reason: string) {
        this.reason = reason;
    }
}

/* The environment a project runs in, by its id; null for the machine. */
export type ProjectEnvironment = string | null | UnknownEnvironment;
