import { describe, expect, test } from 'bun:test';
import { DesignPageError } from '@ruimte/contracts';
import { freeAgentDesignFolder } from '../agent-calls/design-agent.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { assembleDesignPage, designAgentFolder, designPageById, designPageByPath, type DesignProject } from './design-page.ts';

const FOLDER = '/workspaces/atlas';
const AGENT_FOLDER = '.ruimte/private/designs/onboarding';

function insideProject(fs: FakeProjectFs): DesignProject {
    return { folder: FOLDER, views: [], shared: [], agents: [{ id: 'agent-1', folder: AGENT_FOLDER }], fs };
}

describe('a design of a project inside an environment', () => {
    test('a page of a hidden design agent is built from the files inside, its stylesheet carried along', async () => {
        const fs = new FakeProjectFs({ place: placeInside({ environment: 'dev', instance: 'box' }) }).seed({
            [`${FOLDER}/${AGENT_FOLDER}/index.html`]: '<html><head><link rel="stylesheet" href="style.css"></head><body>Hi</body></html>',
            [`${FOLDER}/${AGENT_FOLDER}/style.css`]: 'body { color: red; }'
        });
        const project = insideProject(fs);

        expect(designAgentFolder(project, 'agent-1')).toBe(`${FOLDER}/${AGENT_FOLDER}`);
        const html = await assembleDesignPage(FOLDER, designPageById(project, 'agent-1', 'index.html'), fs);

        expect(html).toContain('Hi');
        expect(html).toContain(`data:text/css;base64,${Buffer.from('body { color: red; }').toString('base64')}`);
    });

    test('a page named by its path inside is found in its design folder', () => {
        const project = insideProject(new FakeProjectFs({ place: placeInside({ environment: 'dev', instance: 'box' }) }));

        expect(designPageByPath(project, `${AGENT_FOLDER}/index.html`)).toEqual({ folder: `${FOLDER}/${AGENT_FOLDER}`, file: 'index.html' });
        expect(designPageByPath(project, '/elsewhere/index.html')).toBeNull();
    });

    test('a page that is not there inside is missing, whatever the machine has at the same path', async () => {
        const fs = new FakeProjectFs({ place: placeInside({ environment: 'dev', instance: 'box' }) }).seed({
            [`${FOLDER}/${AGENT_FOLDER}/other.html`]: '<p>x</p>'
        });
        const project = insideProject(fs);
        const failure = await assembleDesignPage(FOLDER, designPageById(project, 'agent-1', 'index.html'), fs).catch((e: unknown) => e);

        expect(failure).toBeInstanceOf(DesignPageError);
        expect((failure as DesignPageError).failure).toEqual({ kind: 'missing', name: 'index.html' });
    });

    test('a design agent folder is picked past the design folders inside', async () => {
        const fs = new FakeProjectFs({ place: placeInside({ environment: 'dev', instance: 'box' }) }).seed({
            [`${FOLDER}/.ruimte/private/designs/onboarding/index.html`]: 'x',
            [`${FOLDER}/.ruimte/designs/onboarding-2/index.html`]: 'x'
        });

        expect(await freeAgentDesignFolder(FOLDER, [], [], 'Onboarding', fs)).toBe('.ruimte/private/designs/onboarding-3');
    });
});
