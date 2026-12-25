<p align="center">
  <img src="logo.svg" alt="Riglf logo" width="120">
</p>

<h1 align="center">Riglf</h1>

<p align="center">
  A local, browser-based editor for rigging and animating SVG artwork.
</p>

<p align="center">
  <img alt="Status: pre-release" src="https://img.shields.io/badge/status-pre--release-orange">
  <img alt="Node 24" src="https://img.shields.io/badge/node-24.x-339933">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue">
</p>

---

Riglf lets you import a vector illustration, draw a skeleton on top of it, bind the artwork to bones (rigidly or with smooth weighted deformation), and animate it on a timeline. Everything runs locally in your browser. No account, no upload, no server-side processing. The optional AI assistant is the one exception: it sends the open artboard to Claude or ChatGPT when you ask it something.

> 🚧 **Work in progress.** Riglf is in early development: expect bugs, missing features and breaking changes. Editing, rigging, animation, project save/load and the runtime player work today. The animated SVG / JSON exports are **not implemented yet**. See the [roadmap](roadmap.md).

## Features

- **Safe SVG import.** Files are parsed inertly and checked against an allowlist. Scripts, external references and unsupported features are blocked with clear diagnostics instead of being silently dropped.
- **Artwork editing.** Layer tree, move/rotate/scale, grouping, duplication, visibility and locking, multiple artboards, and undo/redo history.
- **Skeletons.** Draw and edit bone hierarchies in Setup mode, then pose them in Pose mode.
- **Two-bone IK.** Drag a hand or foot and the limb bends to follow, in the direction you choose.
- **Rigid binding.** Attach whole pieces of artwork to a bone so they follow it without distortion.
- **Weighted deformation.** Automatically weight filled shapes and strokes to several bones so they bend smoothly at joints.
- **Weight correction.** Fix weights by number, with a brush, or with smoothing.
- **Timeline animation.** Clips with transform and opacity keys, linear/stepped/cubic easing, a graph editor, auto-key, looping playback, and named clip events for the JSON player.
- **AI assistant.** Describe a change and Claude or ChatGPT prepares it with your own account: colors, new shapes, a skeleton or animation clips. Preview it live, switch single changes off, then apply or discard.
- **Projects and autosave.** Save and open editable `.riglf.json` projects. Work is checkpointed to IndexedDB and restored after a reload.

## Getting started

Requirements: [Node.js](https://nodejs.org/) 24.x and npm.

```sh
git clone https://github.com/barttob/riglf.git riglf
cd riglf
npm ci
npm run dev
```

Open <http://127.0.0.1:2137/editor/> in a Chromium-based browser.

## Quick tour

1. Click **Import SVG** and choose a file, for example `fixtures/weighted-arm.svg`.
2. Switch to **Setup** and draw bones over the artwork.
3. Select artwork and bind it to bones, either rigidly or with automatic weights.
4. Switch to **Pose** and drag bones to check the deformation. Correct weights in Setup if needed.
5. Switch to **Animate**, move bones on the canvas to create keys, and press play.
6. Click **Save project** to download a `.riglf.json` file. **Open project** loads it back.

### Ask AI

**Ask AI** in the top bar uses the official command-line programs of your own accounts. Install the one you want:

- Claude: `npm install -g @anthropic-ai/claude-code`
- ChatGPT: `npm install -g @openai/codex`

Then open **Ask AI**, click **Sign in**, and describe what you want. It works only with `npm run dev`, not in the Docker image or another static copy. Each request sends the artboard's SVG, pictures of it and the conversation to the service you selected, and counts toward your plan's limits.

Useful shortcuts: **V** / **R** / **S** select, rotate and scale. **F** fits the view. **H** or Space-drag pans. **Ctrl/Cmd+Z** undoes.

## Supported SVG

Riglf imports paths and basic shapes, nested groups and transforms, solid fills and strokes, both fill rules, group opacity, local clip paths and linear gradients.

Import is **blocked** for radial gradients, masks, filters, images, text, patterns, `<symbol>`, nested `<svg>`, embedded animation and scripts. Simple `<style>` class rules and `<use>` references within the file are supported. Dashed strokes and clipped shapes can be imported but not weight-deformed.

Both exports (JSON player and baked SVG) support solid paint, opacity, static linear gradients and local clip paths. The per-feature matrix and the recorded Chromium, Firefox and WebKit results are in [DEVELOPMENT.md](DEVELOPMENT.md#compatibility-and-fidelity-step-20).

## Development

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the editor at `http://127.0.0.1:2137/editor/` |
| `npm run proof` | Start the deformation proof page on port 2136 |
| `npm run typecheck` | Strict TypeScript check |
| `npm test` | Unit tests (`node:test`) |
| `npm run test:browser` | Browser tests with Playwright |
| `npm run player` | Serve the standalone player and examples on port 2138 |
| `npm run package:player` | Build `packages/player/dist` and `types` |
| `npm run ai` | Inspect, rig or animate from the command line (see [ai/RIGGING.md](ai/RIGGING.md)) |
| `npm run demo:assets` | Regenerate `examples/assets/` (arm demos) |
| `npm run demo:kitchen` | Regenerate the example project in `examples/kitchen/` |
| `npm run check` | Typecheck, unit tests and browser tests |

Browser tests need Chromium, Firefox and WebKit once: `npx playwright install chromium firefox webkit`.

### Project layout

```
editor/      Workspace HTML and CSS theme
src/
  import/    Sanitizing SVG importer
  scene/     Normalized scene model
  editor/    Workspace UI, stage, document and history
  rig/       Skeletons, skinning, rigid and weighted binding
  geometry/  Contour sampling and SVG serialization
  animation/ Clip evaluation and preview frames
  project/   Project file codec and autosave
  render/    WebGL contour renderer
  math/      Affine math
tests/       Unit and browser tests
fixtures/    Sample SVG files
```

## Documentation

- [DEVELOPMENT.md](DEVELOPMENT.md): detailed behavior, coordinate contracts, limits and test methods
- [ai/ASSISTANT.md](ai/ASSISTANT.md): what the built-in assistant is told, including every change it can make
- [ai/RIGGING.md](ai/RIGGING.md) and [ai/ANIMATION.md](ai/ANIMATION.md): instructions to give an AI assistant so it can rig and animate an SVG into a project you open here
- [docs.md](docs.md): product requirements
- [roadmap.md](roadmap.md): planned steps and exit criteria
- [AGENTS.md](AGENTS.md): guidelines for contributors and coding agents
- [schemas/](schemas/): JSON Schemas for `riglf-project` (v2, legacy v1) and `riglf-runtime` (v1–v3); the codecs stay authoritative
- [packages/player/README.md](packages/player/README.md): player API
- [examples/kitchen/](examples/kitchen/): five original characters and a scene that uses them, as SVG artwork, editable project, player asset and web page. **Open example** in the editor opens it; `npm run player` serves the page at `/examples/kitchen/`
- [examples/](examples/): plain HTML, React and no-JavaScript SVG examples; `examples/assets/` holds the editable demo projects, runtime JSON, baked SVGs and poster (`npm run demo:assets` regenerates them)

## Roadmap

- [x] SVG import, artwork editing, history
- [x] Skeletons, rigid and weighted binding, weight correction
- [x] Timeline animation
- [x] Project files and autosave
- [x] Runtime asset compilation
- [x] Standalone player, `@riglf/player` package and React wrapper
- [x] Fixed-rate animated SVG baker and posters (library API)
- [x] Animated SVG and JSON exports from the editor (Export window)
- [x] Adaptive SVG sampling within an error tolerance
- [x] Cross-browser compatibility matrix (Chromium, Firefox, WebKit)
- [x] Release: measured performance budgets, JSON schemas, demo assets, end-to-end acceptance

## Built with

[TypeScript](https://www.typescriptlang.org/), [earcut](https://github.com/mapbox/earcut) for triangulation, [Clipper](https://sourceforge.net/projects/jsclipper/) for stroke outlines, [Inter](https://rsms.me/inter/) for the editor's type, [esbuild](https://esbuild.github.io/) and [Playwright](https://playwright.dev/). The editor uses plain DOM modules, no UI framework; React is only an optional peer of the `@riglf/player/react` wrapper (and a dev dependency for its example).

## License

Released under the [MIT License](LICENSE).
