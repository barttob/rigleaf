<div align="center">

<img src="logo.svg" alt="" width="88">

# Rigleaf

**Bring SVG artwork to life.**

Rig it with bones, animate it on a timeline, and ship it as interactive JSON or a self-contained animated SVG.<br>
All in your browser, with your files on your machine.

[Get started](#get-started) · [Features](#features) · [Put it on a page](#put-it-on-a-page) · [Documentation](#documentation)

<img alt="Status: pre-release" src="https://img.shields.io/badge/status-pre--release-00b52c?style=flat-square&labelColor=16181b">
<img alt="TypeScript: strict" src="https://img.shields.io/badge/TypeScript-strict-00b52c?style=flat-square&labelColor=16181b">
<a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-00b52c?style=flat-square&labelColor=16181b"></a>

<br>

<img src=".github/readme/editor.png" alt="The Rigleaf editor in Animate mode: an alarm clock with its skeleton on the canvas, and the keys of its walk clip on the timeline below" width="100%">

<br><br>

<picture><source media="(prefers-reduced-motion: reduce)" srcset="examples/kitchen/teapot-poster.svg"><img src=".github/readme/teapot.svg" alt="A teapot whistling" width="23%"></picture>
<picture><source media="(prefers-reduced-motion: reduce)" srcset="examples/kitchen/clock-poster.svg"><img src=".github/readme/clock.svg" alt="An alarm clock walking" width="23%"></picture>
<picture><source media="(prefers-reduced-motion: reduce)" srcset="examples/kitchen/flower-poster.svg"><img src=".github/readme/flower.svg" alt="A potted flower dancing" width="23%"></picture>
<picture><source media="(prefers-reduced-motion: reduce)" srcset="examples/kitchen/toaster-poster.svg"><img src=".github/readme/toaster.svg" alt="A toaster popping its toast" width="23%"></picture>

<sub>These four are Rigleaf exports: plain SVG files, no JavaScript. Open them in the editor with <b>Open example</b>.</sub>

</div>

## Get started

You need [Node.js](https://nodejs.org/) 24 and npm.

```sh
git clone https://github.com/barttob/rigleaf.git
cd rigleaf
npm ci
npm run dev
```

Open <http://127.0.0.1:2137/editor/> and choose **Open example** to explore a finished project, or **Import SVG** to start with your own artwork.

<details>
<summary><b>Run it with Docker instead</b></summary>

<br>

```sh
docker build -t rigleaf .
docker run --rm -p 127.0.0.1:8080:80 rigleaf
```

Open <http://127.0.0.1:8080/editor/>. The AI assistant needs `npm run dev` and is not available in the image.

</details>

### Your first animation

1. **Import** an SVG, for example [`fixtures/weighted-arm.svg`](fixtures/weighted-arm.svg).
2. **Setup:** draw bones over the artwork, then bind it, rigidly or with weights.
3. **Pose:** drag the bones to see how it bends.
4. **Animate:** move the playhead, move a bone, and Rigleaf records the key. Press **Space** to play.
5. **Export** for the web, and **Save** the editable project.

Press **?** in the editor for every keyboard shortcut.

## Features

### Rig

- **Bones and IK.** Draw a skeleton on the artwork. Drag a hand or foot and the limb follows.
- **Bends that hold their shape.** Automatic weights curve fills and strokes smoothly around joints. Refine them by number or with a brush.
- **Rigid attachments.** Pin whole pieces to a bone without distorting them.

### Animate

- **A full timeline.** Clips, auto-key, a graph editor, custom easing and named events.
- **More than movement.** Key colors, opacity and draw order, and reshape outlines with shape keys.
- **State machines.** Connect clips with triggers, on/off inputs and crossfades. Layers play clips together, such as blinking while walking.
- **Pointer actions.** Let artwork respond to hovers, presses and clicks.
- **Components.** Place one artboard inside another and reuse it. Edit the original and every copy follows.

### Create

- **Artwork tools.** Edit points, layers, groups and transforms across multiple artboards, with undo throughout.
- **Ask AI.** Describe a change and Claude or ChatGPT prepares it. Preview the result, then apply it or discard it.
- **Safe import.** Scripts and external references never run or load. Anything unsupported is reported, not silently dropped.
- **Autosave and project files.** Work saves itself in your browser, and projects download as a single `.rigleaf.json` file.

## Put it on a page

| | Interactive JSON | Animated SVG |
| --- | --- | --- |
| **Best for** | Characters and UI that react | Illustrations, READMEs, simple loops |
| **Needs JavaScript** | Yes, the Rigleaf player | No |
| **Contains** | Every artboard and clip | One clip |
| **State machines, pointer actions, events** | Yes | No |
| **Reduced motion** | Built in | Static poster, included in the embed code |

### Player

`@rigleaf/player` draws to a canvas and has no runtime dependencies or framework requirement.

```js
import { AnimationPlayer } from '@rigleaf/player';

const player = await AnimationPlayer.load({
  canvas: document.querySelector('canvas'),
  src: '/hero.rigleaf-runtime.json',
});

// With a state machine, the page only sends inputs. These names are yours.
player.setInput('walking', true);
player.fire('jump');
```

A React component is available from `@rigleaf/player/react`. The package is not on npm yet: build it with `npm run package:player`. The [player guide](packages/player/README.md) covers setup and the full API.

To see it running, start `npm run player` and open <http://127.0.0.1:2138/examples/kitchen/>.

### Animated SVG

```html
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="hero-poster.svg">
  <img src="hero.svg" alt="A waving character">
</picture>
```

The Export window previews the file, shows its size and accuracy, and gives you this snippet to copy.

## Ask AI

The assistant uses your own Claude or ChatGPT account through its official command-line program. Install one:

```sh
npm install -g @anthropic-ai/claude-code   # Claude
npm install -g @openai/codex               # ChatGPT
```

Then open **Ask AI** in the editor and sign in.

> [!NOTE]
> This is the only feature that sends your work anywhere. Each request sends the open artboard, pictures of it and the conversation to the service you chose, and counts toward your plan's limits.

Prefer to work from a terminal? AI agents can also rig and animate with `npm run ai`. Point them to the [rigging](ai/RIGGING.md) and [animation](ai/ANIMATION.md) guides.

## SVG support

| Supported | Blocked, with a report |
| --- | --- |
| Paths, basic shapes, groups and transforms | Text and images |
| Solid colors and linear gradients | Radial gradients and patterns |
| Strokes, dashes, opacity and both fill rules | Masks and filters |
| Local clip paths, `<use>` and simple `<style>` rules | Scripts, external references and existing animation |

Dashed and clipped artwork can be attached to a bone but not bent with weights. See the [full compatibility matrix](DEVELOPMENT.md#compatibility-and-fidelity-step-20).

## Project status

Rigleaf is a **pre-release**. The whole path from import to export works, but expect rough edges and breaking changes, and keep saved copies of projects you care about.

Exports and the player are tested in Chromium, Firefox and WebKit. Safari itself and physical phones have not been verified yet. See the [known limitations](DEVELOPMENT.md#known-limitations).

## Documentation

| | |
| --- | --- |
| [Player guide](packages/player/README.md) | Embedding, React and the full API |
| [Examples](examples/) | Kitchen friends, plain HTML, React and SVG without JavaScript |
| [Development guide](DEVELOPMENT.md) | How everything behaves, file formats, limits and measurements |
| [JSON Schemas](schemas/) | Project and player file formats |
| [AI rigging](ai/RIGGING.md) · [AI animation](ai/ANIMATION.md) | Instructions to hand to an AI agent |
| [Requirements](docs.md) · [Roadmap](roadmap.md) | What Rigleaf aims to be, and the steps to get there |

## Development

```sh
npx playwright install chromium firefox webkit   # once, for browser tests
npm run check                                    # types, unit tests and browser tests
```

<details>
<summary><b>All commands</b></summary>

<br>

| Command | What it does |
| --- | --- |
| `npm run dev` | Editor on port 2137 |
| `npm run player` | Player and examples on port 2138 |
| `npm run proof` | Deformation proof page on port 2136 |
| `npm run device-test` | Player test page for phones on your network |
| `npm run typecheck` | Strict TypeScript check |
| `npm test` | Unit tests |
| `npm run test:browser` | Browser tests |
| `npm run test:import` | Types and importer tests |
| `npm run test:editor` | Types and editor tests |
| `npm run package:player` | Build the `@rigleaf/player` package |
| `npm run ai` | Inspect, rig and animate from the command line |
| `npm run demo:assets` | Rebuild `examples/assets/` |
| `npm run demo:kitchen` | Rebuild the example project |

</details>

<details>
<summary><b>Project layout</b></summary>

<br>

```
editor/            Editor page and theme
src/
  editor/          Workspace, stage, document and history
  import/          Safe SVG importer
  scene/           Artwork model and components
  rig/             Skeletons, IK, binding and weights
  geometry/        Outlines, deformation and path editing
  animation/       Clips, layers and state machines
  ai/              Assistant changes and recipes
  project/         Project files and autosave
  runtime/         Player file format
  player/          Canvas player and React wrapper
  export/          Animated SVG and posters
packages/player/   The @rigleaf/player package
examples/          Example project and pages
schemas/           JSON Schemas
tests/             Unit and browser tests
```

</details>

Contributors and coding agents should start with [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE). Built with [earcut](https://github.com/mapbox/earcut), [Clipper](https://sourceforge.net/projects/jsclipper/) and [Inter](https://rsms.me/inter/).
