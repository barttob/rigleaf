# @riglf/player

Framework-independent canvas player for Riglf runtime assets (`format: "riglf-runtime"`, versions 1 to 3). The schema is in the repository's `DEVELOPMENT.md`. The core has no runtime dependencies. React is an optional peer of the `@riglf/player/react` wrapper.

Build from the repository root with `npm run package:player`. That writes `dist/` (minified ESM; `index.js` and `react.js` share one chunk) and `types/` (declarations), and typechecks `examples/` against the built package.

## Plain HTML

```html
<div style="width:480px;height:360px;position:relative">
  <img src="poster.svg" alt="Arm" style="position:absolute;inset:0;width:100%;height:100%">
  <canvas id="arm" style="position:absolute;inset:0;width:100%;height:100%"></canvas>
</div>
<script type="module">
  import { AnimationPlayer } from './riglf-player/index.js';
  const player = await AnimationPlayer.load({ canvas: document.getElementById('arm'), src: '/arm.riglf.json', fit: 'contain' });
  player.play('Bend', { loop: true });
  player.crossFade('Raise', { duration: 0.2 });
  player.setBoneRotation('forearm', 15);          // degrees; null returns it to the animation
  const off = player.on('clipEvent', e => console.log(e.clip, e.time, e.name));
  // later: off(); player.destroy();
</script>
```

Build the package and copy the full `packages/player/dist/` directory as `riglf-player/` beside the HTML. Serve it over HTTP with the asset and poster. Bundled applications can import from `@riglf/player`. See `examples/html/index.html` for a complete page.

## React

```ts
import { RiglfPlayer } from '@riglf/player/react';

<RiglfPlayer src="/arm.riglf.json" clip="Bend" loop speed={1} fit="contain" poster="/arm-poster.svg"
  label="Arm" style={{ width: 480, height: 360 }}
  onLoad={player => player.on('loop', e => console.log(e))} onError={e => console.error(e)} />
```

The wrapper loads on mount and whenever `src`/`source`/`asset`/`artboard` change. An in-flight load is aborted on change or unmount, and the player is destroyed on unmount (StrictMode-safe). `clip`, `loop`, `speed` and `fit` update the live player. Everything else (crossfade, overrides, events) goes through the `AnimationPlayer` passed to `onLoad`. See `examples/react/main.ts`.

## API

| Member | Behavior |
| --- | --- |
| `AnimationPlayer.load(options)` | Exactly one of `src`, `source` or `asset`. Rejects with `Could not load animation …` or `Invalid animation asset: <path>: …` and draws nothing. Options: `artboard`, `clip` (ID or name), `autoplay` (true), `loop` (true), `speed`, `fit` (`contain`/`cover`/`fill`/`none`), `pixelRatio`, `background` (null = transparent), `reducedMotion` (`'respect'`/`'ignore'`), `signal`. |
| `play(clip?, { loop? })`, `pause()`, `seek(seconds)` | `play` switches clip from time 0 when given. Absolute seconds: loops wrap to `[0,duration)`, play-once clamps. `play(clip)` and `seek` cancel a crossfade. |
| `setClip(clip)` | Selects a clip by ID or name. A different clip starts at time 0 and keeps the current play or pause state. |
| `crossFade(clip, { duration = 0.25, loop? })` | Starts `clip` at time 0 and blends from the current pose over `duration` seconds. The outgoing clip keeps running. An interrupted fade uses the displayed blend as a fixed outgoing pose. Rotations blend in unwrapped radians. When scale signs differ, magnitudes blend and the sign changes at the midpoint. |
| `setBoneOverride(bone, { x?, y?, rotation?, scaleX?, scaleY?, ikMix? } \| null)`, `setBoneRotation(bone, degrees \| null)`, `clearBoneOverrides()` | `bone` is an ID or name. Values are absolute bone-local (rotation in degrees). Omitted properties stay animated. Rotation has no effect on bones moved entirely by IK; override `x` and `y` of the IK target instead. `ikMix` (0–1) needs the lower bone of an IK limb. |
| `on(type, handler) → unsubscribe` | `play`, `pause`, `loop`, `animationEnd`, `crossFadeEnd`, `clipEvent`, `stateChange`, `input`, `error`. A `stateChange` carries `{ type, state, from, layer, clip, time }`. An `input` carries `{ type, input, value, clip, time }`; `value` is null for a trigger. A `clipEvent` carries `{ type, clip, time, name }`. Its time is the authored marker time. Handler exceptions go to `reportError`. |
| `playLayer(clip, { loop = false, fade = 0.25 })`, `stopLayer(clip?, { fade = 0.25 })` | Plays another clip over the main one; see Layers. `stopLayer` without a clip stops every layer started this way. |
| `fire(trigger) → boolean`, `setInput(input, on)`, `resetStateMachine()` | State machine inputs by name; see below. `fire` returns false when no transition is waiting for the trigger. |
| `setSpeed`, `setLoop`, `setFit`, `resize(w?, h?)` | `resize` sets the CSS size when given; size and `devicePixelRatio` changes are otherwise observed. |
| `destroy()` | Idempotent. Stops playback and removes all observers, listeners and subscribers, frees scratch canvases and clears the canvas. Later calls throw. |
| `clips`, `bones`, `inputs`, `state`, `stateOf(layer)`, `layers`, `clip`, `time`, `duration`, `playing`, `suspended`, `crossFading`, `speed`, `loop`, `fit`, `pixelRatio`, `prefersReducedMotion` | Read-only state. |

**Precedence, per bone property:** bone override > layers, topmost first > crossfade blend > clip track > rest default. Overrides apply after blending and before skinning, so they affect weighted and rigidly attached art exactly like animation. Artwork tracks cannot be overridden.

**Inverse kinematics:** Version 3 assets can include two-bone IK. It is solved after overrides, so moving a target with `setBoneOverride` makes the limb reach for it. An `ikMix` override of 0 on the limb's lower bone returns the limb to its rotations.

**Color and draw order:** Version 3 assets can also animate solid fill and stroke colors and the order of sibling layers. A crossfade mixes colors and switches draw order halfway.

**Layers:** Several clips can play at once, for example blinking while walking:

```js
player.play('Walk');
player.playLayer('Blink', { loop: true });
player.playLayer('Wave');                      // once, then fades out
player.stopLayer('Blink');
```

- A layer replaces only the channels its clip animates; later layers go on top. Rotation and scale keys with a pivot turn around wherever the clips below have moved that pivot.
- `playLayer` starts playback, like `crossFade`. Playing a clip that is already a layer starts it again. `player.layers` lists the clip IDs until they have faded out.
- Layers stay when you change the main clip, and keep the player going after a main clip that plays once.
- `clipEvent` markers of a layer are sent too, with the layer's clip ID. `loop`, `animationEnd` and `crossFadeEnd` are about the main clip only.

**Placed artboards:** Version 3 artboards can show other artboards of the asset, each playing its own clip. They follow playing time instead of the main clip, so they run on through its loops, a clip change and the end of a clip that plays once. `seek` moves them along, `setSpeed` applies to them, and their `clipEvent` markers are not sent.

A placed artboard can also run its own state machine, with its own pointer actions, whatever this artboard plays. It is controlled through inputs of this artboard connected to it in the editor, so `fire` and `setInput` reach it too. Its `input` and `stateChange` events are not sent, `seek` does not move it, and `resetStateMachine()` restarts it. While one is waiting for inputs, `playing` stays true after a clip that plays once.

**State machines:** Version 3 assets can include a state machine per artboard. It runs when `load` gets no `clip`, and the page only sends inputs:

```js
const player = await AnimationPlayer.load({ canvas, src: '/hero.riglf.json' });
player.setInput('walking', true);             // on/off input
button.onclick = () => player.fire('jump');   // trigger
player.on('stateChange', e => console.log(e.from, '→', e.state));
```

- `examples/kitchen/index.html` is a complete page: buttons and clicks on the characters change their states, and one scene passes its inputs on to the characters placed in it.
- A state machine can have layers with states of their own, which react to the same inputs. `player.state` is the main state, `player.stateOf('Face')` a layer's, and `stateChange` names the layer (null for the main states). Clips from `playLayer` go above them.
- Each state sets its own clip and looping, so `load`'s `loop` option does not apply. `player.inputs` lists the inputs with their current values.
- A trigger acts only if the current state has a transition for it at that moment; it is not remembered. An on/off input keeps its value and also counts when a state is entered later.
- “Clip ends” means the last frame of a play-once clip, or the end of a round of a looping one.
- The asset can include pointer actions, which send inputs when someone hovers, presses or clicks a layer; the page needs no code for them. Listen to `input` to react as well, for example `player.on('input', e => { if (e.input === 'open') openMenu(); })`. The event also follows `fire` and `setInput`, and comes before the state change it causes.
- Pointer actions need events to reach the canvas, so do not cover it. They leave scrolling by touch alone and set the canvas's `cursor` over clickable layers. The keyboard cannot reach them: offer a regular button for anything important.
- Choosing a clip yourself (`play(clip)`, `setClip`, `crossFade`) leaves the state machine: `state` becomes null, and inputs throw until `resetStateMachine()` starts it over.
- While paused, also under reduced motion, inputs switch without moving: a play-once state shows its last frame and passes on to the state that follows it.

**Clip markers:** Assets from version 2 on can include named markers. Forward playback emits markers as their times are crossed, in time order. Starting or restarting a clip includes its zero-time markers. A loop emits end markers and then start markers at the wrap. If one render step spans several loops, each marker is delivered at most once that frame. Seeking emits no markers. During a crossfade, markers come from the incoming clip.

**Hidden and offscreen:** when the canvas leaves the viewport (`IntersectionObserver`) or the page is hidden, the clock is suspended. `playing` stays true, `suspended` becomes true, and time does not advance; playback resumes from the same time. A single frame step is capped at 0.1 s, so long tasks do not jump ahead. `seek` and overrides still redraw while suspended.

**Reduced motion:** with `reducedMotion: 'respect'` (the default), `prefers-reduced-motion: reduce` suppresses autoplay; the first frame of the selected clip is drawn statically. Switching the preference on while playing pauses. Explicit `play()`/`crossFade()` calls are the application's decision and still run. `'ignore'` disables both behaviors.

**Poster fallback:** put an exported poster under the canvas and hide it once `load` resolves, as the HTML example does with `data-ready`. The React wrapper supports this through its `poster` prop.

Data binding and artwork overrides remain outside the player API.
