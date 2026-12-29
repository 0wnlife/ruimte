import { createStore, type StoreApi } from 'zustand';
import { createCameraSlice, type CameraSlice } from '@/canvas-model/camera-slice';
import { unionOf, type Camera, type Point } from '@/canvas-model/math';
import { canvasKeyOf, frameOfMember } from '@/main-canvas/members';
import type { CanvasRef } from '@/main-canvas/rules';
import type { CanvasState } from '@/state/canvas';
import { currentEndpointId } from '@/state/current-endpoint';
import { useDocument } from '@/state/document';
import { mainCanvasesOf, useMainCanvases } from '@/state/main-canvases';

export interface PlaneState extends CameraSlice {
    /* Where a canvas stands while a person drags its frame, until the machine answers the new place; by `canvasKeyOf`. */
    held: Readonly<Record<string, Point>>;
    hold(canvas: CanvasRef, at: Point): void;
    /* Lets go of the place `at`, unless another drag holds the canvas somewhere else by now. */
    release(canvas: CanvasRef, at: Point): void;
}

/*
 * The camera of each main canvas this window showed, so going back to one finds it where a person left it. The canvases
 * on it look through this one camera, each shifted by its place (`linkCamera`).
 */
const planes = new Map<string, StoreApi<PlaneState>>();

function createPlane(id: string): StoreApi<PlaneState> {
    return createStore<PlaneState>((set, get) => ({
        ...createCameraSlice<PlaneState>(set, get, {
            boundsOfAll: () => {
                const mainCanvas = mainCanvasesOf(useMainCanvases.getState(), currentEndpointId()).find((candidate) => candidate.id === id);

                return mainCanvas === undefined ? null : unionOf(mainCanvas.members.map(frameOfMember));
            },
            boundsOfSelection: () => null
        }),
        held: {},
        hold(canvas, at) {
            set({ held: { ...get().held, [canvasKeyOf(canvas)]: at } });
        },
        release(canvas, at) {
            const { [canvasKeyOf(canvas)]: standing, ...held } = get().held;

            if (standing === at) {
                set({ held });
            }
        }
    }));
}

export function planeOf(id: string): StoreApi<PlaneState> {
    let plane = planes.get(id);

    if (plane === undefined) {
        plane = createPlane(id);
        planes.set(id, plane);
    }

    return plane;
}

/* Whether this window showed the main canvas before, so its camera stands somewhere a person chose. */
export function hasPlane(id: string): boolean {
    return planes.has(id);
}

/* Lets go of the camera of every other main canvas. */
export function keepPlanes(ids: ReadonlySet<string>): void {
    for (const id of [...planes.keys()]) {
        if (!ids.has(id)) {
            planes.delete(id);
        }
    }
}

/* The main canvas the zoom and undo commands act on: the one on screen while no canvas on it has the focus. */
export function focusedPlane(): StoreApi<PlaneState> | null {
    const { plane } = useDocument.getState();

    return plane !== null && plane.focused === null ? planeOf(plane.id) : null;
}

/* The camera of a canvas that stands at `at` on the main canvas, and the way back. */
export function cameraOn(plane: Camera, at: Point): Camera {
    return { x: plane.x + at.x * plane.zoom, y: plane.y + at.y * plane.zoom, zoom: plane.zoom };
}

export function cameraUnder(canvas: Camera, at: Point): Camera {
    return { x: canvas.x - at.x * canvas.zoom, y: canvas.y - at.y * canvas.zoom, zoom: canvas.zoom };
}

/*
 * Keeps a canvas and its main canvas on one camera, both ways: going to a node on the canvas moves the whole main canvas.
 * A camera the canvas still waits to restore is of its own cell, so it is dropped; a node it was asked to go to is not.
 */
export function linkCamera(plane: StoreApi<PlaneState>, canvas: StoreApi<CanvasState>, at: Point): () => void {
    let following = false;

    const follow = (): void => {
        const { pendingCamera } = canvas.getState();
        following = true;

        try {
            canvas.setState({
                camera: cameraOn(plane.getState().camera, at),
                ...(pendingCamera !== null && pendingCamera.kind !== 'node' ? { pendingCamera: null } : {})
            });
        } finally {
            following = false;
        }
    };

    follow();

    const offs = [
        plane.subscribe((state, before) => {
            if (state.camera !== before.camera) {
                follow();
            }
        }),
        canvas.subscribe((state, before) => {
            if (!following && state.camera !== before.camera) {
                plane.getState().setCamera(cameraUnder(state.camera, at));
            }
        })
    ];

    return () => {
        for (const off of offs) {
            off();
        }
    };
}
