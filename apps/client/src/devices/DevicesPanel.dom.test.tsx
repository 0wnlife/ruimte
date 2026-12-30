import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { DeviceInfo, DeviceUnavailable } from '@ruimte/contracts';
import { act } from 'react';
import { useUi } from '@/state/ui';
import { clickOn, mount, until, type Mounted } from '../../testing/dom';
import { button, buttonWithText } from '../../testing/dom-helpers';
import { answerDevices, FAKE_EMULATOR, FAKE_PHONE, FAKE_SIMULATOR, type FakeDevices } from '../../testing/fake-devices';
import { FakeMachine } from '../../testing/fake-machine';
import { FAKE_PROJECT, openFakeWorkspace, type FakeWorkspace } from '../../testing/fake-workspace';
import { emptyCanvas } from '../../testing/project-fixtures';

const MAIN = emptyCanvas();

let machine: FakeMachine;
let devices: FakeDevices;
let workspace: FakeWorkspace | null = null;
let page: Mounted | null = null;

async function showPanel(list: readonly DeviceInfo[], unavailable: DeviceUnavailable[] = []): Promise<void> {
    machine = new FakeMachine();
    devices = answerDevices(machine, list);
    machine.answer('device.list', () => ({ devices: [...list], unavailable }));
    workspace = await openFakeWorkspace(machine, { views: [MAIN] }, { activeViewId: MAIN.id, views: {} });
    page = mount();
    await page.renderApp();
    await act(async () => useUi.getState().setPanel({ open: true, kind: 'devices' }));
    await until(() => document.body.textContent?.includes(list[0].name) === true);
}

function rowOf(name: string): HTMLElement {
    const label = [...document.body.querySelectorAll<HTMLElement>('button, span')].find((element) => element.textContent === name);
    const row = label?.parentElement;
    if (!row) {
        throw new Error(`no row for ${name}`);
    }

    return row;
}

beforeEach(() => {
    workspace = null;
    page = null;
});

afterEach(async () => {
    await act(async () => useUi.getState().setPanel({ open: false, kind: 'devices' }));
    await page?.unmount();
    workspace?.close();
    devices.restore();
});

describe('a row of the devices panel', () => {
    test('opens the device from the row itself', async () => {
        await showPanel([FAKE_SIMULATOR]);
        await clickOn(buttonWithText(FAKE_SIMULATOR.name));
        await until(() => button('Back to devices') !== null);
    });

    test('shows the version, and starts a device that is off', async () => {
        const off: DeviceInfo = { ...FAKE_EMULATOR, state: 'shutdown' };
        await showPanel([off]);
        expect(rowOf(off.name).textContent).toContain(off.runtime);
        await clickOn(button('Start device'));
        await until(() => machine.requests('device.boot').length === 1);
    });

    test('keeps the reason a device cannot be used in view, and says nothing of a version then', async () => {
        const phone: DeviceInfo = { ...FAKE_PHONE, reason: 'unauthorized' };
        await showPanel([phone]);
        const row = rowOf(phone.name);
        expect(row.querySelector('span:not(.sr-only).text-text-muted')?.textContent).toBe('Allow USB debugging on the device');
        expect(row.textContent).not.toContain(phone.runtime);
    });

    test('shows a spinner while a device changes state', async () => {
        const changing: DeviceInfo = { ...FAKE_EMULATOR, state: 'transitioning' };
        await showPanel([changing]);
        expect(rowOf(changing.name).querySelector('.animate-spin')).not.toBeNull();
    });
});

describe('the devices inside an environment', () => {
    const inside: DeviceInfo = {
        ...FAKE_EMULATOR,
        state: 'shutdown',
        deviceId: 'inside-74b9d00cd9f9:Pixel_8',
        backendId: 'android-inside-74b9d00cd9f9',
        name: 'Pixel 8 inside',
        inside: { environment: 'dev', title: 'Dev box', projects: [FAKE_PROJECT.projectId] },
        capabilities: { ...FAKE_EMULATOR.capabilities, stream: false }
    };

    test('of another project are none of the devices of this one', async () => {
        await showPanel([
            { ...FAKE_EMULATOR, state: 'shutdown' },
            { ...inside, inside: { environment: 'dev', title: 'Dev box', projects: ['project-borealis'] } }
        ]);

        expect(document.body.textContent).toContain(FAKE_EMULATOR.name);
        expect(document.body.textContent).not.toContain(inside.name);
    });

    test('that could not be asked are told of in their own project alone', async () => {
        const failed = (title: string, projectId: string) => ({
            platform: 'android' as const,
            code: 'device-environment-unavailable',
            message: `${title}: its devices did not answer in time`,
            inside: { environment: 'dev', title, projects: [projectId] }
        });
        await showPanel([FAKE_EMULATOR], [failed('Dev box', FAKE_PROJECT.projectId), failed('Borealis box', 'project-borealis')]);

        expect(document.body.textContent).toContain('Dev box: its devices did not answer in time');
        expect(document.body.textContent).not.toContain('Borealis box');
    });

    test('stand in a group of their own, named with the environment, beside the devices of the machine', async () => {
        await showPanel([{ ...FAKE_EMULATOR, state: 'shutdown' }, inside]);
        expect(document.body.textContent).toContain('Android emulators in Dev box');
        expect(rowOf(inside.name)).not.toBeNull();

        await clickOn(rowOf(inside.name).querySelector<HTMLElement>('button[aria-label="Start device"]')!);
        await until(() => machine.requests('device.boot').length === 1);
        expect(machine.requests('device.boot')[0]).toMatchObject({ backendId: inside.backendId, deviceId: inside.deviceId });
    });
});
