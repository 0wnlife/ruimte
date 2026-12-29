/*
 * The modification time a client is told and hands back with a save, in whole milliseconds. One conversion for every
 * file system: a file read on the machine may be saved through the environment that shares its folder, and the other way
 * around, so two that round differently would refuse a save of a file nobody changed. A `ProjectFs` therefore passes the
 * time on as the system tells it.
 */
export function mtimeOf(stats: { mtimeMs: number }): number {
    return Math.round(stats.mtimeMs);
}
