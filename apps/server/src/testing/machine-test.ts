import { afterAll as bunAfterAll, afterEach as bunAfterEach, beforeAll as bunBeforeAll, beforeEach as bunBeforeEach, test as bunTest } from 'bun:test';
import { onMachine } from '../git/executor.ts';

/*
 * `test` and its hooks for a file that calls the git modules on repositories of this machine, each body run as
 * `onMachine` would. Only for the tests of `git/` itself: a test of code that asks git should fail when that code
 * forgets to say where.
 */

type Body = (...args: unknown[]) => unknown;

/* The members of `test` that answer a `test` of their own instead of taking a body. */
const FACTORIES: ReadonlySet<PropertyKey> = new Set(['each', 'if', 'skipIf', 'todoIf', 'failingIf', 'concurrentIf', 'serialIf']);

function placed(args: readonly unknown[]): unknown[] {
    return args.map((arg) => (typeof arg === 'function' ? (...given: unknown[]): unknown => onMachine((): unknown => (arg as Body)(...given)) : arg));
}

function placedTest<T extends object>(register: T): T {
    return new Proxy(register, {
        apply: (target, self, args) => Reflect.apply(target as Body, self, placed(args)),
        get(target, name) {
            const member: unknown = Reflect.get(target, name, target);

            if (typeof member !== 'function') {
                return member;
            }

            return FACTORIES.has(name) ? (...args: unknown[]): unknown => placedTest(Reflect.apply(member, target, args) as object) : placedTest(member);
        }
    });
}

export const test = placedTest(bunTest);
export const beforeAll = placedTest(bunBeforeAll);
export const beforeEach = placedTest(bunBeforeEach);
export const afterEach = placedTest(bunAfterEach);
export const afterAll = placedTest(bunAfterAll);
