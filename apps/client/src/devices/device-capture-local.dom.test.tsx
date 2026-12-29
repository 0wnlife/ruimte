import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { REQUEST_SCHEMAS, type RequestType } from '@ruimte/contracts';
import { enterWorkspace } from '@/workspace/connections';
import { filesOnCanvas, phoneCanvas } from '../../testing/device-dom';
import { clickOn, mount, until, type Mounted } from '../../testing/dom';
import { button, everything } from '../../testing/dom-helpers';
import { answerDevices, FAKE_SIMULATOR, type FakeDevices } from '../../testing/fake-devices';
import { FakeMachine } from '../../testing/fake-machine';
import { FAKE_PROJECT, openFakeWorkspace, type FakeWorkspace } from '../../testing/fake-workspace';

const MAIN = phoneCanvas();

let here: FakeMachine;
let devices: FakeDevices;
let workspace: FakeWorkspace;
let page: Mounted;

async function openTools(): Promise<void> {
    workspace = await openFakeWorkspace(here, { views: [MAIN] }, { activeViewId: MAIN.id, views: {} });
    page = mount();
    await page.renderApp();
    await until(() => button('Device tools') !== null);
    await clickOn(button('Device tools'));
    await until(() => button('Place screenshot on canvas') !== null);
}

beforeEach(() => {
    here = new FakeMachine();
    devices = answerDevices(here);
});

afterEach(async () => {
    await page.unmount();
    workspace.close();
    devices.restore();
});

describe('a screenshot of a device on the machine of the project', () => {
    test('is kept apart from the passing captures before it goes on the canvas', async () => {
        here.answer('device.importCapture', () => ({ path: '/home/.ruimte/device-captures/placed/phone-2.png', width: 1206, height: 2622 }));
        await openTools();

        await clickOn(button('Place screenshot on canvas'));
        await until(() => filesOnCanvas().length > 0);

        expect(here.requests('device.importCapture')).toEqual([{ deviceId: FAKE_SIMULATOR.deviceId, data: btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47)) }]);
        expect(filesOnCanvas()).toEqual(['/home/.ruimte/device-captures/placed/phone-2.png']);
    });

    test('points at the capture itself on a machine that cannot keep one', async () => {
        here.answersOnly((Object.keys(REQUEST_SCHEMAS) as RequestType[]).filter((type) => type !== 'device.importCapture'));
        await openTools();

        await clickOn(button('Place screenshot on canvas'));
        await until(() => filesOnCanvas().length > 0);

        expect(filesOnCanvas()).toEqual([`/home/.ruimte/device-captures/${FAKE_SIMULATOR.deviceId}-1.png`]);
    });

    test('goes on no canvas once another project was opened while it was taken', async () => {
        await openTools();
        const views = [{ ...MAIN, id: 'next' }];
        here.answer('device.capture', async () => {
            const summary = { ...FAKE_PROJECT, projectId: 'project-next', name: 'Next' };
            here.answer(
                'project.open',
                () =>
                    ({
                        summary,
                        document: { version: 3, rev: 1, name: 'Next', color: FAKE_PROJECT.color, views },
                        local: { activeViewId: 'next', views: {} }
                    }) as never
            );
            await enterWorkspace('fake-machine', { projectId: 'project-next' });

            return { path: '/home/.ruimte/device-captures/phone-1.png', width: 1206, height: 2622 };
        });

        await clickOn(button('Place screenshot on canvas'));
        await until(() => here.requests('device.importCapture').length === 1);
        await until(() => everything().includes('Another project was opened meanwhile'));

        expect(filesOnCanvas()).toEqual([]);
    });
});
