import { posix } from 'node:path';
import type { AgentKind, RoutineSkillsResult } from '@ruimte/contracts';
import { orUnseen } from '../disk/fs-error.ts';
import type { ProjectFs } from '../disk/project-fs.ts';

/*
 * The skills a project that lives inside an environment carries in its own folders, read through its `ProjectFs`, never
 * at the same path on the machine: `.claude/skills` (`.agents/skills` for Codex) in its folder and each folder above it
 * up to its repository's root, nearest first, as the CLIs look. A folder the guest does not reach ends the walk.
 */

// The CLIs look at most this many folders up; Codex finds a skill up to five folders below a root.
const MAX_LEVELS = 8;
const CODEX_DEPTH = 5;
// What one scan lists and reads, so a large tree inside costs a bounded number of guest calls.
const MAX_FOLDERS = 200;
const MAX_ENTRIES = 1000;
const HEAD_BYTES = 64 * 1024;
const MAX_DESCRIPTION = 1024;
type ChatSkill = RoutineSkillsResult['skills'][number];

const NAME = /^[A-Za-z][A-Za-z0-9_:-]*$/;
const DEPENDENCY_FOLDERS = new Set(['node_modules', 'vendor', 'target', 'dist', 'build', 'out', 'coverage', '__pycache__', 'venv']);

/* `name` and `description` of a SKILL.md front matter, a block scalar folded into one line. */
export function skillFields(text: string): { name?: string; description?: string } {
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    const fields: Record<string, string> = {};

    if (match === null) {
        return fields;
    }

    const lines = match[1]!.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
        const pair = /^(name|description):[ \t]*(.*)$/.exec(lines[i]!);

        if (pair === null) {
            continue;
        }

        let value = pair[2]!.trim();

        if (value === '' || /^[>|]-?$/.test(value)) {
            const parts: string[] = [];

            while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1]!)) {
                parts.push(lines[++i]!.trim());
            }
            value = parts.join(' ');
        }
        fields[pair[1]!] = /^(['"])([\s\S]*)\1$/.exec(value)?.[2] ?? value;
    }

    return fields;
}

async function projectDirs(fs: ProjectFs, folder: string): Promise<string[]> {
    const dirs: string[] = [];
    let current = posix.resolve(folder);

    while (dirs.length < MAX_LEVELS) {
        const here = await orUnseen(fs.stat(current));

        if (here?.kind !== 'directory') {
            break;
        }
        dirs.push(current);
        // Anything above a repository's root belongs to another project.
        if ((await orUnseen(fs.lstat(posix.join(current, '.git')))) !== null) {
            break;
        }

        const parent = posix.dirname(current);

        if (parent === current) {
            break;
        }
        current = parent;
    }

    return dirs;
}

async function skillHead(fs: ProjectFs, folder: string): Promise<string | null> {
    const file = posix.join(folder, 'SKILL.md');
    const info = await orUnseen(fs.stat(file));

    if (info?.kind !== 'file') {
        return null;
    }

    const bytes = await orUnseen(fs.read(file, { length: HEAD_BYTES }));

    return bytes === null ? null : new TextDecoder().decode(bytes);
}

/* The project skills of `provider` in a folder inside, by name, nearest root first. */
export async function insideSkills(fs: ProjectFs, provider: AgentKind, folder: string): Promise<ChatSkill[]> {
    const codex = provider === 'codex';
    const depth = codex ? CODEX_DEPTH : 1;
    const found = new Map<string, ChatSkill>();
    let listed = 0;
    let examined = 0;

    for (const dir of await projectDirs(fs, folder)) {
        let level = [posix.join(dir, codex ? '.agents' : '.claude', 'skills')];

        for (let below = 1; below <= depth && level.length > 0; below++) {
            const next: string[] = [];

            for (const parent of level) {
                if (listed >= MAX_FOLDERS || examined >= MAX_ENTRIES) {
                    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
                }
                listed++;

                const names = (await orUnseen(fs.names(parent))) ?? [];

                for (const { name: own } of names.filter(({ name, kind }) => !name.startsWith('.') && (kind === 'directory' || kind === 'symlink'))) {
                    if (examined >= MAX_ENTRIES) {
                        break;
                    }
                    examined++;

                    const head = await skillHead(fs, posix.join(parent, own));

                    if (head === null) {
                        if (below < depth && !DEPENDENCY_FOLDERS.has(own)) {
                            next.push(posix.join(parent, own));
                        }
                        continue;
                    }

                    const fields = skillFields(head);
                    const name = fields.name !== undefined && NAME.test(fields.name) ? fields.name : own;

                    if (NAME.test(name) && !found.has(name)) {
                        found.set(name, { name, description: (fields.description ?? '').slice(0, MAX_DESCRIPTION), source: 'project' });
                    }
                }
            }
            level = next;
        }
    }

    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}
