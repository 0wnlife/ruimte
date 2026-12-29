import { afterEach, expect, test } from 'bun:test';
import { cameraOn, cameraUnder, forgetPlanes, linkCamera, planeOf } from '@/main-canvas/camera';
import { createCanvasStore } from '@/state/canvas';

afterEach(forgetPlanes);

test('a canvas looks through the camera of its main canvas, shifted by its place', () => {
    const plane = { x: 10, y: 20, zoom: 0.5 };

    expect(cameraOn(plane, { x: 100, y: -40 })).toEqual({ x: 60, y: 0, zoom: 0.5 });
    expect(cameraUnder(cameraOn(plane, { x: 100, y: -40 }), { x: 100, y: -40 })).toEqual(plane);
});

test('moving one canvas on a main canvas moves the main canvas and every other canvas on it', () => {
    const plane = planeOf('main');
    const shop = createCanvasStore();
    const api = createCanvasStore();
    plane.getState().setCamera({ x: 0, y: 0, zoom: 1 });
    const offs = [linkCamera(plane, shop, { x: 0, y: 0 }), linkCamera(plane, api, { x: 1000, y: 0 })];

    expect(api.getState().camera).toEqual({ x: 1000, y: 0, zoom: 1 });

    api.getState().setCamera({ x: 200, y: 50, zoom: 0.5 });

    expect(plane.getState().camera).toEqual({ x: -300, y: 50, zoom: 0.5 });
    expect(shop.getState().camera).toEqual({ x: -300, y: 50, zoom: 0.5 });
    expect(api.getState().camera).toEqual({ x: 200, y: 50, zoom: 0.5 });

    for (const off of offs) {
        off();
    }

    plane.getState().panBy(10, 0);
    expect(api.getState().camera.x).toBe(200);
});

test('a canvas on a main canvas drops the camera of its own cell, and keeps a node it was asked to go to', () => {
    const plane = planeOf('main');
    const waiting = createCanvasStore();
    const going = createCanvasStore();
    waiting.setState({ pendingCamera: { kind: 'fit' } });
    going.setState({ pendingCamera: { kind: 'node', id: 'chat' } });
    linkCamera(plane, waiting, { x: 0, y: 0 });
    linkCamera(plane, going, { x: 0, y: 0 });

    expect(waiting.getState().pendingCamera).toBeNull();
    expect(going.getState().pendingCamera).toEqual({ kind: 'node', id: 'chat' });
});
