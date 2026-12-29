import { expect, test } from 'bun:test';
import { mayMessage, type TalkPlace, type TalkTies } from './talk-rule.ts';

const NONE: TalkTies = { related: false, answers: false, pointedAt: false, reachesAll: false };

const loose: TalkPlace = { projectId: 'shop', canvasId: null, mainCanvas: null };
const elsewhere: TalkPlace = { projectId: 'api', canvasId: null, mainCanvas: null };
const chats: TalkPlace = { projectId: 'chats', canvasId: null, mainCanvas: null };
const alone: TalkPlace = { projectId: 'shop', canvasId: 'alone', mainCanvas: null };
// Two projects made from one template hold a canvas of the same id.
const twin: TalkPlace = { projectId: 'api', canvasId: 'alone', mainCanvas: null };
const childA: TalkPlace = { projectId: 'shop', canvasId: 'a', mainCanvas: { id: 'm', itself: false } };
const childB: TalkPlace = { projectId: 'shop', canvasId: 'b', mainCanvas: { id: 'm', itself: false } };
const childC: TalkPlace = { projectId: 'api', canvasId: 'c', mainCanvas: { id: 'm', itself: false } };
// What a person put on the main canvas itself, which Chats keeps.
const itself: TalkPlace = { projectId: 'chats', canvasId: 'ground', mainCanvas: { id: 'm', itself: true } };
const otherItself: TalkPlace = { projectId: 'chats', canvasId: 'other-ground', mainCanvas: { id: 'other', itself: true } };

/* By itself, with a `#`, and while agents may reach all open projects. */
function opened(from: TalkPlace, to: TalkPlace): boolean[] {
    return [NONE, { ...NONE, pointedAt: true }, { ...NONE, reachesAll: true }].map((ties) => mayMessage(from, to, ties));
}

const ALWAYS = [true, true, true];
const ONCE_OPENED = [false, true, true];
const NEVER = [false, false, false];

test.each<[string, TalkPlace, TalkPlace, boolean[]]>([
    ['on one canvas', alone, alone, ALWAYS],
    ['from a canvas to a chat of its own', alone, loose, NEVER],
    ['from a canvas to another canvas', alone, childA, NEVER],
    ['from a canvas to one of the same id in another project', alone, twin, NEVER],
    ['from a canvas to Chats', alone, chats, NEVER],
    ['between canvases of one main canvas', childA, childB, ONCE_OPENED],
    ['between canvases of one main canvas in two projects', childA, childC, ONCE_OPENED],
    ['from a main canvas to a chat outside it', childA, loose, NEVER],
    ['on one main canvas itself', itself, itself, ALWAYS],
    ['from a main canvas itself to its canvases', itself, childA, ALWAYS],
    ['from a main canvas itself to a canvas outside it', itself, alone, NEVER],
    ['from a main canvas itself to a chat of a project', itself, loose, NEVER],
    ['from a main canvas itself to Chats', itself, chats, NEVER],
    ['from a main canvas itself to another one', itself, otherItself, NEVER],
    ['from a canvas to its main canvas itself', childA, itself, ONCE_OPENED],
    ['from a canvas to another main canvas itself', childA, otherItself, NEVER],
    ['from Chats to a main canvas itself', chats, itself, ONCE_OPENED],
    ['from a loose chat to a main canvas itself', loose, itself, ONCE_OPENED],
    ['from a loose chat into its project', loose, childA, ALWAYS],
    ['from a loose chat to another project', loose, elsewhere, ONCE_OPENED],
    ['from a loose chat to Chats', loose, chats, ONCE_OPENED],
    ['within Chats', chats, chats, ALWAYS],
    ['from Chats to a project', chats, childA, ONCE_OPENED]
])('who may message whom: %s', (_name, from, to, expected) => {
    expect(opened(from, to)).toEqual(expected);
});

test('an answer and an agent and the one it started pass wherever they stand', () => {
    expect(mayMessage(alone, chats, { ...NONE, answers: true })).toBe(true);
    expect(mayMessage(chats, alone, { ...NONE, related: true })).toBe(true);
});
