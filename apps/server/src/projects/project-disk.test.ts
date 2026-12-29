import { expect, test } from 'bun:test';
import { FakeWatch } from '@adecore/agents/testing';
import { MAX_WATCH_PATHS } from '../disk/project-fs.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { watchSeamsOf } from './project-disk.ts';

const DIR = '/workspaces/app/.ruimte';

function watched() {
    const fs = new FakeProjectFs({ place: placeInside({ environment: 'docker/container', instance: 'box' }) }).seed({ [`${DIR}/project.json`]: '{}' });
    const names: Array<string | null> = [];
    const errors: Error[] = [];
    const watcher = watchSeamsOf(fs, new FakeWatch()).watch(DIR, { recursive: true }, (_event, name) => names.push(name as string | null));

    watcher.on('error', (error) => errors.push(error));

    return { fs, names, errors, watcher };
}

test('a watch inside an environment names what changed, and nothing when there was too much to name', () => {
    const { fs, names } = watched();

    fs.touch(`${DIR}/project.json`);
    expect(names).toEqual(['project.json']);
    fs.touch(...Array.from({ length: MAX_WATCH_PATHS + 1 }, (_, index) => `${DIR}/${index}.json`));
    expect(names).toEqual(['project.json', null]);
});

test('a watch that ends with its environment fails like one of the machine, and one that was closed says nothing', () => {
    const ended = watched();

    ended.fs.endWatches();
    expect(ended.errors.map((error) => error.message)).toEqual(['the environment ended']);

    const closed = watched();

    closed.watcher.close();
    closed.fs.endWatches();
    expect(closed.errors).toEqual([]);
});
