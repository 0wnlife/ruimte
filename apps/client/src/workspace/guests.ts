import { messageOf } from '@adecore/ui';
import { isRecentProject, type MainCanvas } from '@ruimte/contracts';
import i18next from 'i18next';
import { create, useStore } from 'zustand';
import { openGuestId } from '@/clients/project/open-projects';
import { defaultDocumentStore } from '@/state/document';
import { mainCanvasesOf, useMainCanvases } from '@/state/main-canvases';
import { defaultProjectStore } from '@/state/project';
import { useProjectList } from '@/state/project-list';
import { toastFailure } from '@/state/toasts';
import { defaultWorkspaceStores } from '@/state/workspace';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { openGuest, provideGuestProjects, type Guest } from '@/workspace/connections';

/* How a project beside the window's own stands. One that is not here is closed, gone, or not on the main canvas. */
export type GuestState = { kind: 'opening' } | { kind: 'open'; stores: WorkspaceStores } | { kind: 'failed'; reason: string };

interface GuestsState {
    /* By project, all on the machine of the window's own project: a main canvas is kept by one machine. */
    byProject: Readonly<Record<string, GuestState>>;
}

export const useGuests = create<GuestsState>(() => ({ byProject: {} }));

/* One project beside the window's own, from the moment it is asked for until it is let go of. */
interface Stay {
    endpointId: string;
    opened: Promise<Guest | null>;
}

const stays = new Map<string, Stay>();
/* What is on its way out, which a new open of the same project waits for: both write one file. */
const leaving = new Map<string, Promise<void>>();

function setGuest(projectId: string, state: GuestState | null): void {
    const { [projectId]: _before, ...others } = useGuests.getState().byProject;
    useGuests.setState({ byProject: state === null ? others : { ...others, [projectId]: state } });
}

/* The id counts as open for as long as the guest does, so no window clears away what is kept under it. */
async function openAsGuest(endpointId: string, projectId: string): Promise<Guest> {
    const { id, close } = openGuestId();

    try {
        const guest = await openGuest(endpointId, projectId, id);

        return {
            stores: guest.stores,
            leave: () => guest.leave().finally(close),
            close: async () => {
                await guest.close();
                close();
            }
        };
    } catch (e) {
        close();
        throw e;
    }
}

/*
 * Opens a project beside the window's own, also one that was closed, which then does what opening it from the list does.
 * One that did not open is tried again.
 */
export function openMemberProject(endpointId: string, projectId: string): void {
    if (stays.has(projectId) && useGuests.getState().byProject[projectId]?.kind !== 'failed') {
        return;
    }

    const stay: Stay = { endpointId, opened: Promise.resolve(null) };
    const isHere = (): boolean => stays.get(projectId) === stay;
    const open = async (): Promise<Guest | null> => {
        await leaving.get(projectId);

        if (!isHere()) {
            return null;
        }

        try {
            const guest = await openAsGuest(endpointId, projectId);

            if (isHere()) {
                setGuest(projectId, { kind: 'open', stores: guest.stores });
            }

            return guest;
        } catch (e) {
            if (isHere()) {
                setGuest(projectId, { kind: 'failed', reason: messageOf(e, i18next.t('project:error.openFailed')) });
            }

            return null;
        }
    };

    stays.set(projectId, stay);
    setGuest(projectId, { kind: 'opening' });
    stay.opened = open();
}

/* The projects something needs open here before they stand on the main canvas on screen, by how many ask. */
const held = new Map<string, number>();

/* Looks again at which projects belong beside the window's own; `startGuests` fills it. */
let lookAgain = (): void => undefined;

/* How many ask that nothing opens for now, since the window is on its way to another project. */
let paused = 0;

function pause(): () => void {
    paused += 1;
    let over = false;

    return () => {
        if (!over) {
            over = true;
            paused -= 1;
            lookAgain();
        }
    };
}

/*
 * Opens a project beside the window's own before a canvas of it joins a main canvas, and keeps it until the answer is called.
 * A closed one stays closed.
 */
export async function holdMemberProject(endpointId: string, projectId: string): Promise<() => void> {
    if (!isInUse(endpointId, projectId)) {
        return () => undefined;
    }

    held.set(projectId, (held.get(projectId) ?? 0) + 1);
    openMemberProject(endpointId, projectId);
    await stays.get(projectId)?.opened;

    return () => {
        const others = (held.get(projectId) ?? 1) - 1;

        if (others === 0) {
            held.delete(projectId);
        } else {
            held.set(projectId, others);
        }

        lookAgain();
    };
}

/* The projects that are closing, so nothing lets go of one or opens it again before that is through. */
const closing = new Map<string, Promise<boolean>>();

/* Lets go of a project, once an open still on its way is done. */
async function leaveProject(projectId: string): Promise<void> {
    await closing.get(projectId);
    const stay = stays.get(projectId);

    if (stay === undefined) {
        await leaving.get(projectId);

        return;
    }

    stays.delete(projectId);
    setGuest(projectId, null);
    const left = stay.opened
        .then((guest) => guest?.leave())
        .catch((e: unknown) => toastFailure(i18next.t('project:error.projectNotSaved'), e))
        .finally(() => {
            if (leaving.get(projectId) === left) {
                leaving.delete(projectId);
            }
        });
    leaving.set(projectId, left);
    await left;
}

/* Whether a project is open here beside the window's own. */
function isMemberProject(endpointId: string, projectId: string): boolean {
    return stays.get(projectId)?.endpointId === endpointId;
}

/*
 * Closes the project of a canvas on the main canvas, which stays and shows how to open it again. False when what it holds
 * could not be saved: it then stays open with those edits on screen.
 */
export function closeMemberProject(projectId: string): Promise<boolean> {
    const ran = closing.get(projectId) ?? closeStay(projectId).finally(() => closing.delete(projectId));
    closing.set(projectId, ran);

    return ran;
}

async function closeStay(projectId: string): Promise<boolean> {
    const stay = stays.get(projectId);

    if (stay === undefined) {
        await leaving.get(projectId);

        return true;
    }

    const guest = await stay.opened;

    try {
        await guest?.close();
    } catch (e) {
        toastFailure(i18next.t('project:error.projectNotSaved'), e);

        return false;
    }

    if (stays.get(projectId) === stay) {
        stays.delete(projectId);
        setGuest(projectId, null);
    }

    return true;
}

async function leaveAll(): Promise<void> {
    await Promise.all([...stays.keys()].map(leaveProject));
    await Promise.all(leaving.values());
}

function mainCanvasOnScreen(endpointId: string): MainCanvas | undefined {
    const { plane } = defaultDocumentStore.getState();

    return plane === null ? undefined : mainCanvasesOf(useMainCanvases.getState(), endpointId).find(({ id }) => id === plane.id);
}

/* The projects of the canvases on the main canvas on screen, the window's own left out. */
function projectsOnScreen(endpointId: string, own: string): Set<string> {
    const mainCanvas = mainCanvasOnScreen(endpointId);
    const ground = mainCanvas?.ground;
    const projectIds = [...(mainCanvas?.members ?? []), ...(ground === undefined ? [] : [ground])].map(({ projectId }) => projectId);

    return new Set(projectIds.filter((projectId) => projectId !== own));
}

/*
 * Whether showing a project starts nothing a person did not ask for: one in use on its machine. The project that holds what
 * stands on a main canvas itself is no project a person opens or closes there, so it always is.
 */
function isInUse(endpointId: string, projectId: string): boolean {
    if (mainCanvasesOf(useMainCanvases.getState(), endpointId).some(({ ground }) => ground?.projectId === projectId)) {
        return true;
    }

    return useProjectList
        .getState()
        .projects.some(
            ({ endpointId: machine, summary }) => machine === endpointId && summary.projectId === projectId && summary.available && !isRecentProject(summary)
        );
}

/* What a component draws of the project of a canvas: its stores once it is open here, else why it is not. */
export type MemberPlace = GuestState | { kind: 'closed' } | { kind: 'gone' };

const OWN: MemberPlace = { kind: 'open', stores: defaultWorkspaceStores };
const OPENING: MemberPlace = { kind: 'opening' };
const CLOSED: MemberPlace = { kind: 'closed' };
const GONE: MemberPlace = { kind: 'gone' };

/* Where the project of a canvas stands, on the machine of the window's own project. */
export function useMemberPlace(projectId: string): MemberPlace {
    const endpointId = useStore(defaultProjectStore, (state) => state.currentEndpointId);
    const own = useStore(defaultProjectStore, (state) => state.current?.projectId === projectId);
    const guest = useGuests((state) => state.byProject[projectId]);
    const summary = useProjectList((state) => state.projects.find((row) => row.endpointId === endpointId && row.summary.projectId === projectId)?.summary);

    if (own) {
        return OWN;
    }

    if (guest !== undefined) {
        return guest;
    }

    if (summary === undefined || !summary.available) {
        return GONE;
    }

    return isRecentProject(summary) ? CLOSED : OPENING;
}

/*
 * Keeps the projects of the canvases on the main canvas on screen open beside the window's own. A closed one waits for the
 * person, and one that leaves the screen is let go of without closing it.
 */
export function startGuests(): () => void {
    let queued = false;
    let stopped = false;

    const follow = (): void => {
        queued = false;
        const { current, currentEndpointId, switching } = defaultProjectStore.getState();

        if (stopped || switching || paused > 0) {
            return;
        }

        const standing = current === null || currentEndpointId === null ? new Set<string>() : projectsOnScreen(currentEndpointId, current.projectId);

        for (const projectId of held.keys()) {
            if (projectId !== current?.projectId) {
                standing.add(projectId);
            }
        }

        for (const [projectId, { endpointId }] of [...stays]) {
            // One a person just asked for still reads as closed until it is open, and one that failed says why.
            const settled = useGuests.getState().byProject[projectId]?.kind === 'open';

            if (endpointId !== currentEndpointId || !standing.has(projectId) || (settled && !isInUse(endpointId, projectId))) {
                void leaveProject(projectId);
            }
        }

        for (const projectId of standing) {
            if (currentEndpointId !== null && !stays.has(projectId) && isInUse(currentEndpointId, projectId)) {
                openMemberProject(currentEndpointId, projectId);
            }
        }
    };

    /* Once per change and after it: a project that opens reaches the document before the project store. */
    const followSoon = (): void => {
        if (!queued) {
            queued = true;
            queueMicrotask(follow);
        }
    };

    provideGuestProjects({ leaveAll, pause, has: isMemberProject, close: closeMemberProject });
    lookAgain = followSoon;
    followSoon();

    const offs = [
        defaultDocumentStore.subscribe((state, before) => {
            if (state.plane?.id !== before.plane?.id) {
                followSoon();
            }
        }),
        defaultProjectStore.subscribe((state, before) => {
            if (
                state.current?.projectId !== before.current?.projectId ||
                state.currentEndpointId !== before.currentEndpointId ||
                state.switching !== before.switching
            ) {
                followSoon();
            }
        }),
        useMainCanvases.subscribe(followSoon),
        useProjectList.subscribe(followSoon)
    ];

    return () => {
        stopped = true;

        for (const off of offs) {
            off();
        }

        provideGuestProjects(null);
        lookAgain = () => undefined;
        void leaveAll();
    };
}
