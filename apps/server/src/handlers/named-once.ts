import type { RequestType } from '@ruimte/contracts';
import type { Dispatcher } from '../dispatcher.ts';
import type { InsidePlaces } from '../fs/inside-place.ts';

const PATH_FIELDS = ['path', 'to', 'cwd', 'folder', 'within', 'repo'] as const;

type Paths = Partial<Record<(typeof PATH_FIELDS)[number], string>> & { paths?: readonly string[] };

/*
 * The dispatcher with every path of a payload in its own spelling (`InsidePlaces.ownPathOf`), before a handler judges any. A
 * name that is no such path, as that of a file in a checkout or of a branch, stays as it is.
 */
export function namedOnce(dispatcher: Pick<Dispatcher, 'register'>, places: Pick<InsidePlaces, 'ownPathOf'>): Pick<Dispatcher, 'register'> {
    return {
        register<T extends RequestType>(
            type: T,
            handler: Parameters<typeof dispatcher.register<T>>[1],
            options?: Parameters<typeof dispatcher.register<T>>[2]
        ) {
            dispatcher.register(
                type,
                async (payload, client) => {
                    const asked = (payload ?? {}) as Paths;
                    const named: Paths = {};

                    for (const field of PATH_FIELDS) {
                        if (asked[field] !== undefined) {
                            named[field] = await places.ownPathOf(asked[field]);
                        }
                    }
                    if (asked.paths !== undefined) {
                        named.paths = await Promise.all(asked.paths.map((path) => places.ownPathOf(path)));
                    }

                    return await handler(Object.assign({}, payload, named), client);
                },
                options
            );
        }
    };
}
