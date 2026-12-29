# Main canvases

A main canvas holds canvases and has no project; each canvas keeps the project attached to it. The machine stores which canvases stand together and where (`packages/contracts/src/main-canvas.ts`). This folder has its rules, its camera and its commands; `shell/MainCanvasPlane.tsx` draws it.

- What joining, leaving, moving and taking apart do is decided in `rules.ts`, which answers the changes of one save. Every change goes through `save` in `actions.ts`: one at a time, each on what the one before it left, and each a step for undo.
- Undo takes back only its own step. When someone else changed one of its main canvases since, it says so and changes nothing (`history.ts`).
- There is one camera (`camera.ts`), and every canvas on the main canvas looks through it, shifted by its place. Going to a node on a canvas so moves the whole main canvas.
- A frame goes around what its canvas holds and grows with it (`frames.ts`), so its size is never stored.
- `sync.ts` holds what is on screen against the machine's list. Which main canvas a project had open, and its camera, are this browser's (`shown.ts`).
- An auxiliary window shows no main canvas. A canvas that stands in one keeps its place here with the way to that window.
- In what a person reads, a canvas is removed from a main canvas and a main canvas is taken apart. Neither is ever called deleting, since every canvas stays.
