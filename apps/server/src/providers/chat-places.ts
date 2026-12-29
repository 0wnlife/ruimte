import type { BackendLaunch, SpawnChatProcess } from '@adecore/agents/chat';
import type { LaunchDecorator } from '@adecore/agents/providers';
import { withRuimteMcp } from '../ruimte-mcp.ts';

/*
 * What the daemon adds to every launch of a chat: Ruimte's MCP server and where its project runs it. Each provider takes
 * the one that fits how its agent gets to its folder, where the provider is built, so a new one has to choose.
 */
export interface ChatPlaces {
    // A CLI that works in the folder its process starts in.
    ofProcess: LaunchDecorator;
    // A CLI that is told its folder over its protocol, by the path it has on the machine.
    ofProtocol: LaunchDecorator;
    // A CLI whose settings and history are in a folder of this machine no environment is given, so it runs only for a project here.
    ofMachine: LaunchDecorator;
    // Whether the CLI this launch's `spawn` started runs inside an environment, where a file it names is not one of this machine.
    startedInside(spawn: SpawnChatProcess | undefined): boolean;
    /*
     * An agent that runs in the daemon, its commands and file tools included. `check` throws why it cannot work for this
     * chat's project, a sentence without its subject, and is asked at the start and again as the chat goes on.
     */
    inDaemon(launch: BackendLaunch): { launch: BackendLaunch; check(): void };
}

/* A daemon where every chat runs on the machine. */
export const MACHINE_PLACES: ChatPlaces = {
    ofProcess: withRuimteMcp,
    ofProtocol: withRuimteMcp,
    ofMachine: withRuimteMcp,
    startedInside: () => false,
    inDaemon: (launch) => ({ launch: withRuimteMcp(launch), check: () => undefined })
};
