import type { AgentMode, AgentStatus, ChatSummary, Json, MachineActionName, MachineInput, MachineOutput, NodeRef, ProjectRef, Result, ViewRef } from './client';

export type {
    AgentMode,
    AgentStatus,
    ChatSummary,
    ExtensionErrorCode,
    Json,
    MachineActionName,
    MachineActions,
    MachineInput,
    MachineOutput,
    NodeRef,
    ProjectRef,
    Result,
    ViewRef
} from './client';

/** What the client can call. The default export of `server/index.ts`. A method that throws reaches the client as `failed`, with its message. */
export function defineServer<Api extends Record<string, (...args: never[]) => Promise<unknown>>>(api: Api): Api;

/** The machine's events `server/` can follow, with what each says. */
export interface ServerEvents {
    /** A chat changed what it is doing. Needs `chats.read`. */
    'chat.status': { chat: ChatSummary };
    /** Something new in a chat's thread; `chats.read` reads it. Needs `chats.read`. */
    'chat.event': { chatId: string };
    /** The agent in a terminal changed what it is doing. Needs `terminals.read`. */
    'session.status': { nodeId: string; status: AgentStatus };
}

/** Follows a machine event, behind its permission; any other name is refused. Set `"autostart": true` to follow them with no client open. */
export function onEvent<Name extends keyof ServerEvents>(name: Name, listener: (event: ServerEvents[Name]) => void): () => void;

/** Says something to every client of this machine, where `useServerEvent(name)` hears `payload`, or undefined without one. */
export function emit<Payload>(name: string, payload?: Payload): void;

/** What an agent reads of a node along a line, also with no client open. */
export function defineNodeContext<Data>(nodeType: string, read: (node: { data: Data }) => Promise<{ text: string }[]> | { text: string }[]): void;

/**
 * Needs `agents.tools`. Any agent Ruimte starts on this machine can then find it with `tool_list` and call it with `tool_run`.
 * Having it starts `server/` with the machine, since an agent can only find what is running. It answers in text. Type `Input`
 * after `parameters`, a JSON Schema.
 */
export function defineAgentTool<Input extends object = { [key: string]: Json | undefined }>(tool: {
    id: string;
    description: string;
    parameters?: object;
    run(input: Input, context: { caller: string }): string | Promise<string>;
}): void;

/** A project an environment is asked about, and the folder it is in on this machine. */
export interface EnvironmentTarget {
    project: ProjectRef;
    folder: string;
    /**
     * The config folders of the agent CLIs' accounts on this machine, as Ruimte manages them: `host` on this machine, and
     * `inside` the POSIX path Ruimte chose for it, the same for the same folder at every call, such as
     * `/ruimte/accounts/claude-1a2b3c4d5e6f`. An environment makes each `host` available at its `inside`, with a copy at
     * every start or with a mount, and lists those that are there in `mounts`, so a CLI there signs in as that account does
     * here; Ruimte points the CLI at it. One left out is not used, and the CLIs inside use their own sign-in. Absent from a
     * machine before this field.
     */
    shares?: { host: string; inside: string }[];
    /**
     * What else of this machine the person chose to have inside, such as their git settings and SSH keys. Only at `start`,
     * `restart` and `rebuild`, and only for an environment with `copiesHome`.
     */
    home?: EnvironmentHomeCopy[];
}

/** A file or folder of the person's home folder to copy into an environment. */
export interface EnvironmentHomeCopy {
    /** What it belongs to, such as `git`; one of these may be more than one file. */
    item: string;
    /** The file or folder on this machine. It was there when Ruimte asked. */
    host: string;
    /** Where it goes in the home folder of the user inside, with `/`, such as `.config/git`. */
    at: string;
    /** What stays out of a folder, relative to `host`, with `/`, at any depth. Also what the person turned off that lies in it. */
    skip: string[];
}

/** A folder of this machine that is inside, and where. */
export interface EnvironmentMount {
    host: string;
    inside: string;
    /**
     * Set when nothing inside can change the folder on this machine: `copy` for a copy of it, `read-only` for a mount that
     * cannot be written. Without it Ruimte counts the folder as one a process inside can change, and starts no git, language
     * server or other command of its own there on this machine. The project's own folder always counts.
     */
    as?: 'copy' | 'read-only';
}

/** Where an environment is. `unknown` when it cannot tell; a throw from `status` shows as `failed` with its message. */
export type EnvironmentState = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed' | 'unknown';

/**
 * Needs `environments.provide`. A place where a project's terminals and agents run instead of on this machine, such as a
 * container. A person binds a project to it in Ruimte, and from then on every terminal, terminal agent and chat of that
 * project starts through `exec`, in the folder `mounts` shows for it, or does not start while it is not running. Ruimte
 * itself hands the variables over without putting them on a command line, reaches the machine from inside, puts its
 * hooks in the CLIs' folders there and stops what it started. Having it starts `server/` with the machine.
 *
 * The project's folder has to be shared with the inside (`mounts`), since agents work on its files there. Inside,
 * Ruimte needs a POSIX `sh` with `base64`, `mktemp`, `cat`, `rm`, `mkdir`, `dirname`, `cp`, `mv`, `tr` and `sleep`;
 * `curl` for the agents' status hooks; and, unless `network` is `host`, `node` or `bun` for its way back to the machine.
 * It checks for them once the environment runs, and shows the environment as failed with what is missing.
 *
 * A throw from `start`, `stop`, `restart`, `rebuild` or `remove` shows as `failed`, with its message. `start` and `rebuild` may take minutes.
 */
export function defineEnvironment(environment: {
    id: string;
    title: string;
    description?: string;
    /**
     * `host` when processes inside share this machine's loopback (a container on the host network); `isolated` by default.
     * A function decides it per project, asked each time the environment becomes ready.
     */
    network?: 'isolated' | 'host' | ((target: EnvironmentTarget) => 'isolated' | 'host' | Promise<'isolated' | 'host'>);
    /**
     * Set when `exec` hands the rest of the command line to a shell as one string, as `ssh host` does: Ruimte then
     * quotes the command it runs inside into one argument. Without it each argument has to reach inside as it is, as
     * `docker exec`, `podman exec` and `kubectl exec` do.
     */
    joinsArguments?: boolean;
    /**
     * Set when `start` copies what `target.home` lists into the home folder inside. Without it Ruimte sends no `home`, and
     * tells the person that this environment copies only the agent accounts. Nothing of it is written back, a link in it is
     * followed only to something else that is listed, and what could not be copied goes in the `notice` of `status`.
     */
    copiesHome?: boolean;
    /** Whether it fits a project, such as one with `.devcontainer/devcontainer.json`, so Ruimte offers it first. */
    detect?(target: EnvironmentTarget): boolean | Promise<boolean>;
    /**
     * `detail` says why it does not run. `notice` is for while it runs: what the person should know all the same, such as
     * what could not be copied, shown in Run, Environment. Ruimte asks again each time it needs the state and shows the
     * notice of the last answer, up to 2000 characters, only in the app on the machine itself.
     */
    status(target: EnvironmentTarget): Promise<{ state: EnvironmentState; detail?: string; notice?: string }>;
    start(target: EnvironmentTarget): Promise<void>;
    stop(target: EnvironmentTarget): Promise<void>;
    /** Stop, then start, when absent. */
    restart?(target: EnvironmentTarget): Promise<void>;
    /**
     * Recreates it from its configuration, discarding what is inside, such as a container built again from its image or
     * `devcontainer.json`, and leaves it running. Without it Ruimte offers no rebuild. Ruimte asks the person first. May take minutes, as `start` may.
     */
    rebuild?(target: EnvironmentTarget): Promise<void>;
    /**
     * Deletes what `start` created, such as the container and what is inside it, and leaves it stopped; its configuration
     * stays, so the next `start` creates it again. Without it Ruimte offers no removal. Ruimte asks the person first.
     */
    remove?(target: EnvironmentTarget): Promise<void>;
    /**
     * The command that runs a program inside, which Ruimte puts in front of `sh -c ...`, such as
     * `['docker', 'exec', '-i', '-t', 'my-container']`. With `tty` the program gets a terminal; without it stdin and stdout are pipes.
     */
    exec(target: EnvironmentTarget, options: { tty: boolean }): string[] | Promise<string[]>;
    /** The folders of this machine that are inside, and where, an account folder also as a copy. The project's folder has to be among them. */
    mounts(target: EnvironmentTarget): EnvironmentMount[] | Promise<EnvironmentMount[]>;
}): void;

/** Needs the permission `clock`. Runs on this process's own clock: `every` is like 30s, 5m or 1h, of at least 10 seconds and at most 596 hours. */
export function schedule(task: { id: string; every: string; run(): void | Promise<void> }): void;

export const agents: {
    /** Needs `agents.run`. One hidden prompt on a CLI of the person, with the answer whole. */
    run(options: { prompt: string; context?: string[]; provider?: string }): Promise<Result<{ text: string }>>;
    /**
     * Needs `agents.start`. A chat a person sees: on the canvas `view`, beside `near`, or a view of its own in the sidebar without one.
     * It starts in `mode`, or without one in the CLI's own default, and the person changes it from there.
     * With `folder` instead of `project` it works in the project this machine knows in that folder, as a view of that project, or answers `not-found`. With `hidden` it stays out of the sidebar, for a chat the client draws with `Chat`, except under "Needs you" while it waits on the person.
     */
    start(
        options: ({ project: ProjectRef; folder?: undefined } | { folder: string; project?: undefined }) & {
            view?: ViewRef;
            near?: NodeRef[];
            prompt?: string;
            provider?: string;
            title?: string;
            mode?: AgentMode;
            hidden?: boolean;
        }
    ): Promise<Result<NodeRef>>;
};

/** `list` and `read` need `chats.read`, `send` needs `chats.send`. */
export const chats: {
    list(): Promise<Result<ChatSummary[]>>;
    /** The thread as text, as an agent reads it. */
    read(chatId: string): Promise<Result<string>>;
    /** Wakes the chat. At most 20 messages per chat per hour, past which it answers `limit`. */
    send(chatId: string, text: string): Promise<Result<void>>;
};

export const storage: {
    get<Value>(key: string): Promise<Value | undefined>;
    set<Value>(key: string, value: Value): Promise<void>;
    delete(key: string): Promise<void>;
};

/** Kept readable only by the person who runs the machine. */
export const secrets: {
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
};

export const machine: {
    platform: string;
    dataFolder: string;
    /** An action of the machine in a project, such as `launch.start`, within what your manifest asks for. */
    run<Name extends MachineActionName>(project: ProjectRef, action: Name, input: MachineInput<Name>): Promise<Result<MachineOutput<Name>>>;
};

/**
 * Needs `languages.servers`. Adds a server, listed in Settings like one a person added, and started without asking: installing the extension
 * was the approval. Calling it again with the same name changes it, and removing the extension removes it unless a person edited it.
 */
export function defineLanguageServer(server: {
    name: string;
    command: string;
    args?: string[];
    env?: Record<string, string>;
    languages: string[];
    patterns: string[];
}): Promise<Result<void>>;

export const log: {
    info(message: string): void;
    /** `error` is what a `catch` caught, of any shape. */
    error(message: string, error?: unknown): void;
};
