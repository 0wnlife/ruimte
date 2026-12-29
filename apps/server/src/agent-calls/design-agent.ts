import { ToolRefusal } from '@adecore/agents/context';
import { DESIGN_FOLDERS, designFolderOf, freeDesignFolder, type ProjectView } from '@ruimte/contracts';
import { ProjectFsError } from '../disk/fs-error.ts';
import { hostFs } from '../disk/host-fs.ts';
import type { ProjectFs } from '../disk/project-fs.ts';

/* What of an `agent_start` call decides whether `design` may come along. */
interface DesignStart {
    terminal: boolean;
    view: boolean;
    beside: boolean;
    group: boolean;
    reads: boolean;
    machine: boolean;
    task: boolean;
    /* Whether Voice or an extension starts it, which has no thread to show the design's card in. */
    bounded: boolean;
    /* Whether the CLI runs as a chat here. */
    chat: boolean;
}

/*
 * Refuses `design` on any start but a hidden chat agent with a task on this machine, opened by an agent. A chat view
 * and a chat node on a canvas alike keep it hidden, since its design opens from the card in the opener's thread.
 */
export function refuseDesignStart(start: DesignStart): void {
    if (start.bounded) {
        throw new ToolRefusal(
            'design-needs-chat-opener',
            'design shows its pages in the thread of the chat that starts it, and you have none; start the agent without design'
        );
    }

    if (start.terminal || !start.chat) {
        throw new ToolRefusal(
            'design-needs-chat',
            'design makes a chat agent the designer, whose last answer names its pages; leave out terminal and pick a cli with a chat'
        );
    }

    const placing = (['view', 'beside', 'group', 'reads'] as const).filter((field) => start[field]);

    if (placing.length > 0) {
        throw new ToolRefusal(
            'design-off-canvas',
            `design starts a hidden agent, which stands on no canvas and opens from the card in your thread; leave out ${placing.join(' and ')}`
        );
    }

    if (start.machine) {
        throw new ToolRefusal('design-here', 'design works in a folder of this project where it lives; leave out machine');
    }

    if (!start.task) {
        throw new ToolRefusal('design-needs-task', 'design gives the agent a task, whose result names its pages; add task and prompt');
    }
}

/*
 * The folders of designs in one place, none when it is not there. A file in its place says nothing about which names are
 * free, unlike in `orAbsent`, so it fails as any other listing that could not be read.
 */
async function designFoldersIn(fs: ProjectFs, folder: string): Promise<string[]> {
    try {
        return (await fs.names(folder)).filter((entry) => entry.kind === 'directory').map((entry) => entry.name);
    } catch (e) {
        if (e instanceof ProjectFsError && e.code === 'not-found') {
            return [];
        }
        if (e instanceof ProjectFsError && e.code === 'not-a-directory') {
            // No refusal: the project is broken there, and nothing the agent asks differently helps.
            throw new Error(`${folder} is not a folder`, { cause: e });
        }
        throw e;
    }
}

/*
 * The folders of designs on disk on both sides, which a removed design leaves behind. Read on the file system the
 * project lives on, so a project inside an environment is listed there.
 */
async function designFoldersOnDisk(projectFolder: string, fs: ProjectFs): Promise<string[]> {
    const sides = await Promise.all(DESIGN_FOLDERS.map((side) => designFoldersIn(fs, fs.path.join(projectFolder, ...side.split('/')))));

    return sides.flat();
}

/*
 * The folder, relative to the project folder, a hidden design agent works in: a private design folder
 * named after its task that no design of the project, no other design agent and nothing on disk has.
 */
export async function freeAgentDesignFolder(
    projectFolder: string,
    views: readonly ProjectView[],
    agentFolders: readonly string[],
    name: string,
    fs: ProjectFs = hostFs
): Promise<string> {
    const onDisk = await designFoldersOnDisk(projectFolder, fs);
    const taken = agentFolders.map((folder) => folder.split('/').at(-1) ?? folder);

    return designFolderOf({ path: freeDesignFolder(views, name, [...onDisk, ...taken]) }, false);
}
