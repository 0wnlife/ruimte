import { isGroundView, type ProjectView } from '@ruimte/contracts';

/*
 * The mark on a canvas that holds the nodes of a main canvas itself (`isGroundView`) hides it from every list, so it counts
 * only where this machine set it: in Chats, on a canvas that had it already.
 */

export function withoutGroundMark(view: ProjectView): ProjectView {
    if (!isGroundView(view)) {
        return view;
    }

    const { mainCanvas: _mark, ...rest } = view;

    return rest;
}

/* The views as they are, or without the marks a project file outside Chats holds. */
export function withoutGroundMarks<T extends { views: ProjectView[] }>(content: T): T {
    return content.views.some(isGroundView) ? { ...content, views: content.views.map(withoutGroundMark) } : content;
}

/*
 * What a client saves, with the marks the machine has. A client that kept a document from before the main canvas ended
 * would bring its canvas back hidden, with nothing left to reach it by; now that is an ordinary canvas in Chats.
 */
export function withKeptGroundMarks<T extends { views: ProjectView[] }>(content: T, before: readonly ProjectView[]): T {
    const marks = new Map(before.filter(isGroundView).map((view) => [view.id, view.mainCanvas]));
    const isKept = (view: ProjectView): boolean => view.kind !== 'canvas' || view.mainCanvas === marks.get(view.id);

    if (content.views.every(isKept)) {
        return content;
    }

    return {
        ...content,
        views: content.views.map((view) => {
            const mark = marks.get(view.id);

            return isKept(view) || view.kind !== 'canvas' ? view : mark === undefined ? withoutGroundMark(view) : { ...view, mainCanvas: mark };
        })
    };
}
