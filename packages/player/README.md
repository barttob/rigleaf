# @rigleaf/player

Plays animations made in [Rigleaf](../../README.md) on a canvas: clips, crossfades, layers, state machines and artwork that reacts to the pointer.

- No runtime dependencies and no framework. About 53 KB with gzip.
- TypeScript declarations included.
- A thin React component in `@rigleaf/player/react`, with React 18 or later as an optional peer.

[Install](#install) · [Plain HTML](#plain-html) · [React](#react) · [State machines](#state-machines) · [Layers](#layers) · [Bones](#bones) · [API](#api) · [Behavior](#behavior)

## Install

The package is not on npm yet. Build it from the Rigleaf repository:

```sh
npm ci
npm run package:player
```

This writes `packages/player/dist/` (minified ES modules) and `packages/player/types/`.

**Without a bundler,** copy the whole `dist/` folder next to your page, for example as `rigleaf-player/`. `index.js` loads a file from `dist/chunks/`, so copying it alone is not enough.

**With a bundler,** pack it and install the archive in your app:

```sh
cd packages/player
npm pack
cd /path/to/your-app
npm install /path/to/rigleaf/packages/player/rigleaf-player-0.1.0.tgz
```

### Get an animation

In the editor, choose **Export → Interactive JSON**. This downloads `<project>.rigleaf-runtime.json` with every artboard and clip. The player cannot open the editable project that **Save** downloads (`.rigleaf.json`).

The file has `format: "rigleaf-runtime"` and version 1, 2 or 3; the player reads all three. See the [JSON Schema](../../schemas/rigleaf-runtime.schema.json) and the [format description](../../DEVELOPMENT.md#runtime-asset-compiler-step-14).

## Plain HTML

```html
<style>
  .stage { position: relative; width: 480px; height: 360px; }
  .stage > * { position: absolute; inset: 0; width: 100%; height: 100%; }
  .stage[data-ready] img { visibility: hidden; }
</style>
<div class="stage">
  <img src="arm-poster.svg" alt="">
  <canvas id="arm" role="img" aria-label="A bending arm"></canvas>
</div>
<script type="module">
  import { AnimationPlayer } from './rigleaf-player/index.js';

  const canvas = document.getElementById('arm');
  const player = await AnimationPlayer.load({ canvas, src: 'arm.rigleaf-runtime.json', clip: 'Bend' });
  canvas.parentElement.dataset.ready = '';
</script>
```

Serve the page over HTTP; browsers block modules and `fetch` on `file://` pages. The poster, also from the Export window, shows until the first frame is drawn and stays if loading fails.

From there, control it with the player:

```js
player.crossFade('Raise', { duration: 0.2 });
player.setBoneRotation('forearm', 15);     // degrees; null returns it to the animation
const off = player.on('clipEvent', e => console.log(e.clip, e.time, e.name));

off();              // stop listening
player.destroy();   // when the canvas goes away
```

## React

```tsx
import { RigleafPlayer } from '@rigleaf/player/react';

export function Arm() {
  return (
    <RigleafPlayer
      src="/arm.rigleaf-runtime.json"
      clip="Bend"
      poster="/arm-poster.svg"
      label="A bending arm"
      style={{ width: 480, height: 360 }}
      onLoad={player => player.on('loop', e => console.log(e.clip))}
      onError={error => console.error(error)}
    />
  );
}
```

It takes every option of `AnimationPlayer.load` except `canvas` and `signal`, plus `className`, `style`, `label`, `poster`, `onLoad` and `onError`.

- It loads on mount and again when `src`, `source`, `asset` or `artboard` changes. Unmounting cancels a load in progress and destroys the player, also under StrictMode.
- `clip`, `loop`, `speed` and `fit` update the live player. Other options are read when it loads.
- Leave out `clip` to run the artboard's state machine. Setting `clip` later leaves the state machine.
- `onLoad` receives the `AnimationPlayer` for everything else: inputs, crossfades, layers, bones and events.
- `onError` receives loading errors and errors during playback. The poster stays visible when loading fails.

## State machines

An artboard can have a state machine that decides which clip plays. It runs when `load` gets no `clip`, and the page only sends inputs, by the names given in the editor:

```js
const player = await AnimationPlayer.load({ canvas, src: 'hero.rigleaf-runtime.json' });
player.setInput('walking', true);             // on/off input
button.onclick = () => player.fire('jump');   // trigger
player.on('stateChange', e => console.log(e.from, '→', e.state));
```

- Each state sets its own clip and looping, so the `loop` option does not apply. `player.inputs` lists the inputs with their current values.
- A trigger acts only if a current state has a transition for it at that moment; it is not remembered. An on/off input keeps its value and also counts when a state is entered later.
- “Clip ends” means the last frame of a play-once clip, or the end of a round of a looping one.
- A state machine can have layers with states of their own, which react to the same inputs. `player.state` is the main state, `player.stateOf('Face')` a layer's, and `stateChange` names the layer (null for the main states).
- Choosing a clip yourself (`play(clip)`, `setClip`, `crossFade`) leaves the state machine: `state` becomes null, and inputs throw until `resetStateMachine()` starts it over.
- While paused, also under reduced motion, inputs switch without moving: a play-once state shows its last frame and passes on to the state that follows it.

### Pointer actions

The file can include actions that send inputs when someone hovers, presses or clicks a layer; the page needs no code for them. Listen to `input` to react as well:

```js
player.on('input', e => { if (e.input === 'open') openMenu(); });
```

- The `input` event also follows `fire` and `setInput`, and comes before the state change it causes.
- Pointer events must reach the canvas, so do not cover it. Scrolling by touch keeps working, and the canvas shows a pointer cursor over layers that can be pressed.
- The keyboard cannot reach these layers. Offer a regular button for anything important.

### Placed artboards

An artboard can show other artboards of the file.

- One that plays a clip follows playing time instead of the main clip, so it runs on through loops, clip changes and the end of a clip that plays once. `seek` moves it along and `setSpeed` applies to it. Its `clipEvent` markers are not sent.
- One that runs its own state machine keeps doing so whatever this artboard plays, with its own pointer actions. Control it through inputs of this artboard that were connected to it in the editor. Its `input` and `stateChange` events are not sent, `seek` does not move it, and `resetStateMachine()` restarts it. While it waits for inputs, `playing` stays true after a clip that plays once.

The [Kitchen friends page](../../examples/kitchen/index.html) shows all of this together. Run `npm run player` in the repository and open <http://127.0.0.1:2138/examples/kitchen/>.

## Layers

Play several clips at once, for example blinking while walking:

```js
player.play('Walk');
player.playLayer('Blink', { loop: true });
player.playLayer('Wave');                      // once, then fades out
player.stopLayer('Blink');
```

- A layer replaces only the channels its clip animates; later layers go on top, also above the layers of a state machine. Rotation and scale keys with a pivot turn around wherever the clips below have moved that pivot.
- `playLayer` starts playback, like `crossFade`. Playing a clip that is already a layer starts it again.
- Layers stay when you change the main clip, and keep the player going after a main clip that plays once.
- `clipEvent` markers of a layer are sent too, with the layer's clip ID. `loop`, `animationEnd` and `crossFadeEnd` are about the main clip only.

## Bones

Override a bone to aim a head at the pointer or bend an arm with a slider:

```js
player.setBoneRotation('head', 15);
player.setBoneOverride('hand-target', { x: 120, y: 80 });
player.setBoneOverride('hand-target', null);
```

- **Precedence, per bone property:** bone override > layers, topmost first > crossfade blend > clip track > rest default. Properties you leave out stay animated.
- Overrides move attached and bending artwork exactly like the animation does. Artwork itself cannot be overridden.
- Two-bone IK is solved after overrides, so the limb reaches for a target you move. Rotation has no effect on bones moved entirely by IK; move the IK target instead, or set `ikMix` to 0 on the limb's lower bone to return the limb to its rotations.

## API

### Loading

`AnimationPlayer.load(options)` draws the first frame and resolves to the player.

| Option | Default | Meaning |
| --- | --- | --- |
| `canvas` | required | The canvas to draw on. |
| `src`, `source` or `asset` | one required | URL to fetch, JSON text, or the result of `decodeRuntimeAsset`. |
| `artboard` | the first | Artboard ID, not its name. |
| `clip` | see right | Clip ID or name. Without it, the state machine runs; an artboard without one plays its first clip, or shows its rest pose if it has no clips. |
| `autoplay` | `true` | Start playing. Ignored when reduced motion applies. |
| `loop` | `true` | Repeat the clip. |
| `speed` | `1` | Playback speed, above 0. |
| `fit` | `'contain'` | `'contain'`, `'cover'`, `'fill'`, or `'none'` for one artboard unit per CSS pixel. |
| `pixelRatio` | the screen's | Device pixels per CSS pixel. |
| `background` | `null` | CSS color behind the artwork; null is transparent. |
| `reducedMotion` | `'respect'` | `'ignore'` plays regardless of the visitor's setting. |
| `signal` | none | `AbortSignal` that cancels loading. |

It rejects with a message that says what is wrong, such as `Could not load animation …: HTTP 404`, `Invalid animation asset: …` or `Unknown clip …; available: …`, and leaves nothing half drawn.

### Playback

| Member | Behavior |
| --- | --- |
| `play(clip?, { loop? })` | Plays, or switches to `clip` from time 0. Without a clip, a finished play-once clip starts again. |
| `pause()` | Stops the clock on the current frame. |
| `seek(seconds)` | Moves the main clip. Loops wrap to `[0, duration)`, play-once clamps. Cancels a crossfade. |
| `setClip(clip)` | Switches clip from time 0 and stays playing or paused. |
| `crossFade(clip, { duration = 0.25, loop? })` | Starts `clip` at time 0, blends from the current pose over `duration` seconds and plays. |
| `playLayer(clip, { loop = false, fade = 0.25 })` | Plays another clip on top; see [Layers](#layers). |
| `stopLayer(clip?, { fade = 0.25 })` | Fades out one layer, or without a clip every layer started with `playLayer`. |
| `setSpeed(speed)`, `setLoop(loop)`, `setFit(fit)` | Change these options while it runs. |
| `resize(width?, height?)` | Sets the CSS size when given. Size and pixel ratio changes are otherwise followed automatically. |
| `destroy()` | Stops playback, removes all listeners and observers and clears the canvas. Safe to repeat; other methods throw afterwards. |

Clips can be given by ID or name. Where `loop` is left out, the current setting stays.

### Inputs and bones

| Member | Behavior |
| --- | --- |
| `fire(trigger)` | Fires a trigger. Returns false when no transition is waiting for it. |
| `setInput(input, on)` | Turns an on/off input on or off. |
| `resetStateMachine()` | Starts the state machine over, also after a clip was chosen by hand. |
| `setBoneOverride(bone, values)` | `values` has any of `x`, `y`, `rotation` (degrees), `scaleX`, `scaleY` and `ikMix` (0–1, on the lower bone of an IK limb), as absolute values relative to the parent bone. It replaces the bone's earlier override; null removes it. |
| `setBoneRotation(bone, degrees)` | Overrides rotation only; null returns it to the animation. |
| `clearBoneOverrides()` | Removes all overrides. |

Bones can be given by ID or name.

### Events

`player.on(type, handler)` returns a function that stops listening. Every event has `type`, `clip` (ID, or null for the rest pose) and `time` in seconds.

| Event | Sent when | Also carries |
| --- | --- | --- |
| `play`, `pause` | Playback starts or is paused | |
| `loop` | The main clip starts another round | |
| `animationEnd` | A play-once clip reached its last frame | |
| `crossFadeEnd` | A crossfade finished | |
| `clipEvent` | Playback crosses a marker; `time` is the marker's | `name` |
| `stateChange` | The state machine entered a state | `state`, `from`, `layer` |
| `input` | A trigger fired or an on/off input changed | `input`, `value` (null for a trigger) |
| `error` | A frame could not be drawn; playback pauses | `error` |

Autoplay starts before `load` resolves, so check `player.playing` instead of waiting for a first `play`. Errors thrown by handlers, and `error` events nobody listens to, go to `reportError`.

### Read-only state

| Property | Value |
| --- | --- |
| `clips`, `bones`, `inputs` | What the artboard contains |
| `clip`, `time`, `duration`, `loop`, `speed`, `fit`, `pixelRatio` | Current clip ID, times in seconds, and settings |
| `playing`, `suspended`, `crossFading` | Playing was requested; the canvas is offscreen or the page hidden; a crossfade is running |
| `state`, `stateOf(layer)` | Current state names, or null when no state machine is running |
| `layers` | IDs of clips started with `playLayer`, bottom to top, until they have faded out |
| `prefersReducedMotion` | Reduced motion applies to this player |
| `asset`, `artboard` | The loaded file and artboard |

The package also exports `decodeRuntimeAsset`, `RUNTIME_FORMAT`, `RUNTIME_VERSION` and the types `PlayerOptions`, `PlayerEvent`, `PlayerEventMap`, `BoneOverride`, `Fit`, `StateInput`, `ClipEvent`, `RuntimeAsset` and `RuntimeArtboard`. Decode once to share a file between several players:

```js
import { AnimationPlayer, decodeRuntimeAsset } from '@rigleaf/player';

const asset = decodeRuntimeAsset(await (await fetch('hero.rigleaf-runtime.json')).text());
const players = await Promise.all(canvases.map(canvas => AnimationPlayer.load({ canvas, asset })));
```

## Behavior

### Reduced motion

By default, when the visitor prefers reduced motion, the player does not start by itself and shows the first frame. If the setting is turned on during playback, it pauses. Your own calls to `play()`, `crossFade()` and `playLayer()` still play, so check `player.prefersReducedMotion` before making them.

### Hidden and offscreen

While the canvas is out of view or the page is hidden, time stands still: `playing` stays true and `suspended` becomes true. Playback continues from the same frame. A single step is at most 0.1 seconds, so a long task never makes the animation jump ahead. `seek` and bone overrides still redraw.

### Crossfades

The outgoing clip keeps running during the fade. Interrupting a fade holds the pose shown at that moment and blends on from there. Rotations blend by value, so full turns are kept. When one scale is mirrored, sizes blend and the flip happens halfway. Colors mix, and draw order switches halfway.

### Clip markers

Playing forward sends markers in time order. Starting a clip includes markers at time 0; a loop sends those at the end, then those at the start. If one step spans several loops, each marker is sent at most once. Seeking sends none. During a crossfade they come from the incoming clip.

## Limits

- The player shows one artboard per canvas. There is no data binding, and artwork colors, text and shapes cannot be changed from the page.
- It is tested in Playwright's Chromium, Firefox and WebKit, with emulated phones. Safari itself and physical phones have not been verified. See the [recorded results](../../DEVELOPMENT.md#compatibility-and-fidelity-step-20) and [measured performance](../../DEVELOPMENT.md#measured-performance).

## Examples

`npm run player` in the repository serves them on port 2138.

| Example | Address |
| --- | --- |
| [Kitchen friends](../../examples/kitchen/index.html): state machines, pointer actions and placed artboards | `/examples/kitchen/` |
| [Plain HTML](../../examples/html/index.html): crossfades, a bone override and events | `/examples/html/` |
| [React](../../examples/react/main.ts) | `/examples/react/` |
