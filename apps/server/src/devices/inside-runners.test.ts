import { describe, expect, test } from 'bun:test';
import { ProjectFsError } from '../disk/fs-error.ts';
import type { SpawnResult } from '../disk/project-fs.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { bytesInside } from './inside-runners.ts';
import { INSIDE_FOLDER, insidePlaceOn } from './inside-test-helpers.ts';

const MIB = 1024 * 1024;

function shotOf(size: number): Promise<{ exitCode: number; stdout: Uint8Array; stderr: string }> {
    const answer: SpawnResult = { code: 0, stdout: new Uint8Array(size), stderr: '' };
    return bytesInside(insidePlaceOn(new FakeProjectFs({ spawn: () => answer }).seed({ [`${INSIDE_FOLDER}/README.md`]: '' })))('adb', [
        'exec-out',
        'screencap',
        '-p'
    ]);
}

describe('a command inside whose output is bytes', () => {
    test('hands back a shot larger than what a call carries on its own', async () => {
        const shot = await shotOf(3 * MIB);
        expect([shot.exitCode, shot.stdout.byteLength]).toEqual([0, 3 * MIB]);
    });

    test('fails with the reason when it prints too much, as a command that ran', async () => {
        const shot = await shotOf(65 * MIB);
        expect([shot.exitCode, shot.stdout.byteLength]).toEqual([1, 0]);
        expect(shot.stderr).not.toBe('');
    });

    test('a guest that ended is thrown, never read as a command that failed', async () => {
        const ended = new ProjectFsError('ended', 'the file guest ended');
        const fs = new FakeProjectFs({
            spawn: () => {
                throw ended;
            }
        }).seed({ [`${INSIDE_FOLDER}/README.md`]: '' });
        await expect(bytesInside(insidePlaceOn(fs))('adb', [])).rejects.toBe(ended);
    });
});
