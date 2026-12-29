import { beforeEach, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectCanvasView, ProjectContent } from '@ruimte/contracts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { PlacedStore, placementsOf, withPlacements, withoutPlacements } from './placed-store.ts';

const newHome = tempHomes('ruimte-placed-');
let home: string;

beforeEach(async () => {
    home = await newHome();
});

function node(id: string, runsIn?: ProjectCanvasView['nodes'][number]['runsIn']): ProjectCanvasView['nodes'][number] {
    return { id, kind: 'terminal', title: id, x: 0, y: 0, w: 100, h: 100, ...(runsIn === undefined ? {} : { runsIn }) };
}

function content(...nodes: ProjectCanvasView['nodes']): ProjectContent {
    return { name: 'repo', color: '#7c74ff', views: [{ kind: 'canvas', id: 'main', name: 'main', nodes, texts: [], edges: [], layouts: [] }] };
}

test('a binding set by a save is answered, kept across a restart, and written under the home', async () => {
    const store = new PlacedStore(home);
    await store.bind('p1', new Map([['n1', 'q']]), new Set(['n1', 'n2']));
    expect(store.projectOf('p1', 'n1')).toBe('q');
    expect(store.projectOf('p1', 'n2')).toBeNull();
    expect(JSON.parse(await readFile(join(home, 'placed', 'p1.json'), 'utf8'))).toMatchObject({ nodes: { n1: 'q' } });

    const restarted = new PlacedStore(home);
    await restarted.load();
    expect(restarted.projectOf('p1', 'n1')).toBe('q');
});

test('a save that names nothing keeps the binding, null takes it back, and a node that left takes it along', async () => {
    const store = new PlacedStore(home);
    await store.bind(
        'p1',
        new Map([
            ['n1', 'q'],
            ['n2', 'q']
        ]),
        new Set(['n1', 'n2'])
    );
    await store.bind('p1', new Map(), new Set(['n1', 'n2']));
    expect(store.nodesOf('p1')).toEqual({ n1: 'q', n2: 'q' });
    await store.bind('p1', new Map([['n1', null]]), new Set(['n1', 'n2']));
    expect(store.nodesOf('p1')).toEqual({ n2: 'q' });
    await store.prune('p1', new Set(['n1']));
    expect(store.nodesOf('p1')).toEqual({});
    await expect(readFile(join(home, 'placed', 'p1.json'), 'utf8')).rejects.toThrow();
});

test('a project named for a node the document does not hold binds nothing, and a key a newer daemon wrote survives', async () => {
    const store = new PlacedStore(home);
    await store.bind('p1', new Map([['ghost', 'q']]), new Set(['n1']));
    expect(store.nodesOf('p1')).toEqual({});
    await store.bind('p1', new Map([['n1', 'q']]), new Set(['n1']));
    const path = join(home, 'placed', 'p1.json');
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), future: true }));
    const reread = new PlacedStore(home);
    await reread.load();
    await reread.bind('p1', new Map([['n2', 'r']]), new Set(['n1', 'n2']));
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ future: true, nodes: { n1: 'q', n2: 'r' } });
});

test('the wire form names the project of a placed node and drops any other, and the daemon form names none', () => {
    const wire = withPlacements(content(node('n1'), node('n2', { projectId: 'stale' })), { n1: 'q' }, (projectId) => ({ projectId, name: 'Q' }));
    expect(placementsOf(wire)).toEqual(new Map([['n1', 'q']]));
    expect(placementsOf(withoutPlacements(wire)).size).toBe(0);
    expect(placementsOf(content(node('n1', null)))).toEqual(new Map([['n1', null]]));
});
