import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';

interface ConfiguredHook {
    command?: string;
    events: string[];
    enabled: boolean;
}

const FALSE_WORDS = new Set(['false', 'no', 'off', '0']);

/*
 * The hooks git's configuration names (`hook.<name>.command` with `hook.<name>.event`, Git 2.54 and later), from
 * `git config -z --get-regexp`. The last command wins, as git takes it, and a hook turned off with
 * `hook.<name>.enabled` runs nothing.
 */
export function configuredHooks(output: string): Map<string, ConfiguredHook> {
    const hooks = new Map<string, ConfiguredHook>();

    for (const entry of output.split('\0')) {
        const newline = entry.indexOf('\n');
        const key = newline === -1 ? entry : entry.slice(0, newline);
        const value = newline === -1 ? '' : entry.slice(newline + 1);
        const dot = key.lastIndexOf('.');

        if (!key.startsWith('hook.') || dot <= 'hook.'.length) {
            continue;
        }

        const name = key.slice('hook.'.length, dot);
        const variable = key.slice(dot + 1).toLowerCase();
        const hook = hooks.get(name) ?? { events: [], enabled: true };

        if (variable === 'command') {
            hook.command = value;
        } else if (variable === 'event') {
            hook.events.push(value);
        } else if (variable === 'enabled') {
            hook.enabled = !FALSE_WORDS.has(value.trim().toLowerCase());
        }

        hooks.set(name, hook);
    }

    return hooks;
}

// Git for Windows runs a hook file without an executable bit, so there only being a file counts.
export async function runnable(path: string): Promise<boolean> {
    try {
        if (!(await stat(path)).isFile()) {
            return false;
        }

        if (process.platform !== 'win32') {
            await access(path, constants.X_OK);
        }

        return true;
    } catch {
        return false;
    }
}
