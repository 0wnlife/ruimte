/* Where one end of a message stands. Chats is a project like any other here: the chats without a project share it. */
export interface TalkPlace {
    projectId: string;
    /* The canvas it stands on; null for a view of its own. */
    canvasId: string | null;
    /* The main canvas that canvas stands on; null for none. `itself` for what a person put on the main canvas itself, on none of its canvases. */
    mainCanvas: { id: string; itself: boolean } | null;
}

/* What ties the sender to this one receiver, wherever either stands. */
export interface TalkTies {
    /* One of the two started the other. */
    related: boolean;
    /* The receiver sent the sender a message before. */
    answers: boolean;
    /* A person pointed the sender at the receiver with `#`. */
    pointedAt: boolean;
    /* The machine lets agents reach all open projects. */
    reachesAll: boolean;
}

function onOneCanvas(from: TalkPlace, to: TalkPlace): boolean {
    return from.canvasId !== null && from.canvasId === to.canvasId && from.projectId === to.projectId;
}

export function onOneMainCanvas(from: TalkPlace, to: TalkPlace): boolean {
    return from.mainCanvas !== null && from.mainCanvas.id === to.mainCanvas?.id;
}

/* Whether an agent may send another one a message. The one place that says so; every way to message another agent asks it. */
export function mayMessage(from: TalkPlace, to: TalkPlace, ties: TalkTies): boolean {
    if (ties.related || ties.answers) {
        return true;
    }

    const opened = ties.pointedAt || ties.reachesAll;

    if (from.canvasId !== null) {
        return onOneCanvas(from, to) || (onOneMainCanvas(from, to) && (opened || from.mainCanvas?.itself === true));
    }

    // What stands on a main canvas itself is kept in Chats, but is no chat there.
    return (from.projectId === to.projectId && to.mainCanvas?.itself !== true) || opened;
}
