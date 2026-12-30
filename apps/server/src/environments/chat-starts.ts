import type { BackendLaunch, ChatSpawnOptions, SpawnChatProcess } from '@adecore/agents/chat';
import { shownPath } from '@ruimte/contracts';
import type { InsideStarts } from './inside-starts.ts';
import type { PlacedStart } from './place-resolver.ts';
import type { PlaceLookup } from './placement.ts';
import { CHAT_ID_VARIABLE, withoutChatId, type StartOwner } from './start-owner.ts';

/* What a start of a chat asks about its project. */
export interface ChatStartPlaces {
    ownerOf(chatId: string): StartOwner;
    // Where a start runs now, asked again at every start.
    placeNow(start: PlacedStart): PlaceLookup;
    // What the environment of a start's project is called, ready or not; null for a project that runs on the machine.
    boundTitle(owner: StartOwner): string | null;
    /* Hears the environment a chat's CLI starts in, null for the machine. */
    started(chatId: string, environment: string | null): void;
}

/* A start of a chat, and which project's it is. */
interface ChatStart {
    launch: BackendLaunch;
    chat: StartingChat;
}

interface StartingChat {
    /* Absent for a launch that names no chat. */
    id: string | undefined;
    owner: StartOwner;
}

/*
 * The launch of a chat, made to start where its project runs. There is one method for each way an agent gets to its folder,
 * which a chat provider chooses from (`ChatPlaces` in `providers/chat-places.ts`).
 */
export class ChatStarts {
    private readonly places: ChatStartPlaces;
    private readonly starts: Pick<InsideStarts, 'chat'>;
    private readonly spawn: SpawnChatProcess;
    // The `spawn` of each launch whose CLI was started inside, for `startedInside`.
    private readonly spawnedInside = new WeakSet<SpawnChatProcess>();

    constructor(places: ChatStartPlaces, starts: Pick<InsideStarts, 'chat'>, spawn: SpawnChatProcess) {
        this.places = places;
        this.starts = starts;
        this.spawn = spawn;
    }

    /*
     * A chat whose CLI works in the folder its process starts in. Where it runs is decided at every start, since a project
     * may be bound after the launch was made: the launch's own `spawn` (a test's) or the real one, on the exec prefix, with
     * its variables on the first line of stdin. Composed after `withRuimteMcp`, whose server keeps its loopback address,
     * which the relay answers inside.
     */
    ofProcess(given: BackendLaunch): BackendLaunch {
        const { launch, chat } = this.chatStart(given);
        const base = launch.spawn ?? this.spawn;

        return { ...launch, spawn: (options) => this.spawnChat(chat, base, options) };
    }

    /*
     * A chat whose CLI hears its folder over its protocol, which nothing maps: it can only run where that folder has the
     * same path inside, or exists only there, which it is then told by its path inside. A folder beside it that has another path there is left out, since the agent would not find it.
     */
    ofProtocol(given: BackendLaunch): BackendLaunch {
        const { launch, chat } = this.chatStart(given);
        const { owner } = chat;
        const base = launch.spawn ?? this.spawn;
        const { cwd } = launch;
        const told = shownPath(cwd);
        const lookup = this.places.placeNow({ owner, cwd });
        const folders = lookup.kind === 'inside' ? launch.folders?.filter((folder) => lookup.placement.paths.toInside(folder) === folder) : launch.folders;
        const spawn: SpawnChatProcess = (given) => {
            // The launch carries the folder as the agent is told it, and a start is placed by how it goes by here.
            const options = given.cwd === told ? { ...given, cwd } : given;
            const now = this.places.placeNow({ owner, cwd: options.cwd });

            if (now.kind === 'inside') {
                if (now.cwd !== shownPath(options.cwd)) {
                    throw new Error(
                        `This agent is told its folder by its path on the machine, and ${now.placement.title} has it at ${now.cwd}. Mount it at ${options.cwd} there too, or use Claude Code in this project.`
                    );
                }
                this.spawnedInside.add(spawn);
            } else {
                this.spawnedInside.delete(spawn);
            }

            return this.spawnChat(chat, base, options);
        };

        return { ...launch, cwd: told, ...(folders === undefined ? {} : { folders }), spawn };
    }

    /* Whether the last CLI a launch of `ofProtocol` started runs inside, so a file it names is none of this machine's. */
    startedInside(spawn: SpawnChatProcess | undefined): boolean {
        return spawn !== undefined && this.spawnedInside.has(spawn);
    }

    /* A chat whose CLI keeps its settings and history in a folder of this machine that goes into no environment. */
    ofMachine(given: BackendLaunch): BackendLaunch {
        const { launch, chat } = this.chatStart(given);
        const base = launch.spawn ?? this.spawn;

        return {
            ...launch,
            spawn: (options) => {
                const title = this.places.boundTitle(chat.owner);

                if (title !== null) {
                    throw new Error(
                        `This agent keeps its settings and history on this machine, while this project runs in ${title}. Use Claude Code in this project.`
                    );
                }

                return this.spawnChat(chat, base, options);
            }
        };
    }

    /*
     * A chat that runs in the daemon itself, its commands and file tools included, so it can work only for a project that
     * runs on the machine. `check` throws why it cannot, and is asked again as it goes on, since a project may be bound
     * while its chat runs.
     */
    inDaemon(given: BackendLaunch): { launch: BackendLaunch; check(): void } {
        const {
            launch,
            chat: { owner }
        } = this.chatStart(given);

        return {
            launch,
            check: () => {
                const title = this.places.boundTitle(owner);

                if (title !== null) {
                    throw new Error(`runs its commands on this machine, while this project runs in ${title}. Use an agent that is installed there.`);
                }

                const lookup = this.places.placeNow({ owner, cwd: launch.cwd });

                if (lookup.kind === 'blocked') {
                    throw new Error(`cannot run here: ${lookup.reason}`);
                }
            }
        };
    }

    /* Whose chat it is, by the id the launch carries, which goes no further than here. */
    private chatStart(given: BackendLaunch): ChatStart {
        const { [CHAT_ID_VARIABLE]: chatId } = given.env;

        return {
            launch: { ...given, env: withoutChatId(given.env) },
            chat: { id: chatId, owner: chatId === undefined ? { kind: 'unknown' } : this.places.ownerOf(chatId) }
        };
    }

    private spawnChat({ id, owner }: StartingChat, base: SpawnChatProcess, options: ChatSpawnOptions): ReturnType<SpawnChatProcess> {
        const lookup = this.places.placeNow({ owner, cwd: options.cwd });

        if (lookup.kind === 'blocked') {
            throw new Error(lookup.reason);
        }
        if (id !== undefined) {
            this.places.started(id, lookup.kind === 'inside' ? lookup.placement.environment : null);
        }
        if (lookup.kind === 'machine') {
            return base(options);
        }

        return this.starts.chat(lookup, base, options);
    }
}
