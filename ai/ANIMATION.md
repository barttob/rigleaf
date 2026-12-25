# Animate a rigged Rigleaf project

Instructions for an AI assistant. Goal: add animation clips to a rigged `.rigleaf.json` project that the user then opens, previews and edits in the Rigleaf editor.

You write a short **animation recipe** (JSON). A command adds its clips to the project and draws the frames for you to check. Never write or edit a `.rigleaf.json` file by hand.

The project can come from [RIGGING.md](RIGGING.md) or be one the user saved from the editor. If you only have an SVG, rig it first.

## Steps

Run everything from the Rigleaf repository folder.

1. **Inspect the project.**

   ```sh
   npm run ai -- inspect art.rigleaf.json
   ```

   This prints the layers, bones and existing clips, and writes `art.inspect.png` with the skeleton over a coordinate grid. Look at it to see which way each bone points. Bones marked `IK` and `IK target` are animated differently; see [IK limbs](#ik-limbs). It also writes `art.layers-1.png` (and `-2`, …), with one picture per shape and its name.

   If the project has several artboards, `inspect` shows the active one: the one that was open when the project was saved.

2. **Write the recipe**, for example `art.animation.json`. The format is below.

3. **Build.** Write to a new file, so the input stays untouched.

   ```sh
   npm run ai -- animate art.rigleaf.json art.animation.json art-animated.rigleaf.json
   ```

   If the recipe has mistakes, the command lists them and writes nothing. Otherwise it writes the project and one picture per clip, such as `art-animated.Walk.png`, with 12 evenly spaced frames. Add `--frames 24` to see a fast motion in more detail.

4. **Check the frames** and the printed warnings. Fix the recipe and rebuild with `--force` until the motion reads clearly.

5. **Tell the user** to open `art-animated.rigleaf.json` in the editor with **Open**, where they can play and edit every key.

A clip with the same name on that artboard is **replaced** completely, including keys that a recipe cannot describe, such as colors. All other clips, the rig, the artwork and the state machine are kept. If the user has edited a clip in the editor, do not reuse its name unless they ask you to replace it.

If you cannot run commands, ask the user to run step 1 and give you its text and picture. Then write the recipe and ask them to run step 3.

## Recipe format

A complete working example is [examples/ada.animation.json](examples/ada.animation.json).

```json
{
  "clips": [
    {
      "name": "Nod",
      "duration": 1.2,
      "loop": true,
      "bones": {
        "head": { "rotate": [[0, 0], [0.4, 12, "out"], [1.2, 0]] },
        "root": { "move": [[0, [0, 0]], [0.6, [0, 4]], [1.2, [0, 0]]] }
      },
      "layers": {
        "eye-left": { "scale": [[0, 1], [0.5, 1], [0.58, [1, 0.1]], [0.66, 1], [1.2, 1]] }
      },
      "events": [{ "time": 0.4, "name": "nod" }]
    }
  ]
}
```

| Clip field | Meaning |
| --- | --- |
| `name` | Clip name. Unique on its artboard. |
| `duration` | Length in seconds. |
| `loop` | `true` (default) if it repeats, `false` if it plays once. Used for loop warnings, and the first clip's value sets the editor's loop button. |
| `bones` | Bone name → motions. |
| `layers` | Layer name → motions. |
| `events` | Optional named moments for the JSON player, in time order. |

Add `"artboard": "Name"` next to `clips` to animate an artboard other than the active one.

### Keys

Every motion is a list of keys: `[time, value]` or `[time, value, easing]`. Times are seconds, in increasing order, within the duration. Before the first key and after the last one, the value holds.

**Values are offsets from the drawn rest pose**, not from the previous key. `0` always means "as drawn".

| Motion | Value | Rest | Notes |
| --- | --- | --- | --- |
| `rotate` | degrees | `0` | Positive is clockwise on screen. 360 is a full turn. |
| `move` | `[x, y]` in drawing units | `[0, 0]` | Positive x is right, **positive y is down**. |
| `scale` | number or `[x, y]` | `1` | For a bone, x is along the bone and y is across it. Never 0. |
| `opacity` | 0 to 1 | as drawn | Layers only. This is the actual opacity, not an offset. |
| `ikBlend` | 0 to 1 | the rig's blend | Lower bone of an IK limb only. The actual blend, not an offset. |

Children follow their parents: turning an upper arm also carries the forearm and hand. `move` directions are measured in the rest pose and turn with the parent when the parent turns. `scale` on a bone does not resize its children.

A layer rotates and scales around its centre. Set `"pivot": [x, y]` in the layer's entry, in `inspect` coordinates, to use another point:

```json
"mouth": { "pivot": [240, 170], "scale": [[0, 1], [0.2, [1, 0.4]], [0.4, 1]] }
```

A recipe cannot animate colors, draw order or shape keys, and cannot create state machines. The user can add those in the editor.

### Easing

The easing of a key shapes the motion **from that key to the next**.

| Easing | Use |
| --- | --- |
| none (default) | Moves on through the key and slows down only where the motion turns around, holds or ends. Most body motion, and every key in the middle of a movement. |
| `smooth` | Comes to a full stop at both keys. Only for poses that should visibly rest. |
| `linear` | Constant speed. Spins and conveyor motion. |
| `in` | Starts slowly, ends fast. Falling, winding into a hit. |
| `out` | Starts fast, ends gently. Reaching a pose quickly. |
| `overshoot` | Passes the target and settles back. |
| `anticipate` | Pulls back a little before moving. |
| `hold` | Jumps at the next key. Blinks, swapped shapes. |
| `[x1, y1, x2, y2]` | Custom curve, as in CSS `cubic-bezier`. x within 0 to 1, y within -1 to 2. |

Do not use `overshoot`, `anticipate` or y values outside 0 to 1 on a scale that goes near 0. On `opacity` and `ikBlend`, overshoot is flattened.

## IK limbs

If `inspect` says a bone uses IK, that bone and its parent turn by themselves so the limb's tip reaches the target.

- **Move the target**, not the limb: `"left-foot-target": { "move": [[0, [0, 0]], [0.3, [20, -15]], [0.6, [40, 0]]] }`.
- `rotate` on the two limb bones does nothing at full IK. The command warns about it. The foot or hand below them can still be rotated.
- A target without a parent stays where it is when the body moves. That keeps feet planted. For the whole character to travel or jump, move the root **and** the targets.
- The limb cannot stretch. If the target is too far away the limb goes straight and the tip falls short, and the command warns. Lower the root or bring the target closer.
- **Keep feet level.** How depends on what the shoe is attached to, which `inspect` prints:
  - Attached to the **target**: it stays level by itself. `rotate` the target to lift the heel or toe. Keep the target within reach and `ikBlend` at 1, or the shoe comes off the leg.
  - Attached to a **foot bone**: it tilts with the shin. Give the foot bone `rotate` keys at the same times as the target's keys, turning it back by the tilt you see in the frames. If the shoe looks turned 20° clockwise, add -20. A foot that is tilted at the start of the clip needs this on its first key too. Rebuild and check the frames between the keys as well.
- To rotate a limb freely for part of a clip, key `ikBlend` on its **lower** bone to 0, and back to 1 when the target should take over. Allow about 0.2 s for each change.
- A walk in place: each target slides back along the ground at `linear` speed, then lifts and swings forward. The two feet are half a cycle apart.

## Which way does it turn?

Check which way the bone points from its `start` to its `end`, then:

| Bone points | Positive rotation swings the tip | Negative rotation swings the tip |
| --- | --- | --- |
| Down (hanging arm, leg) | left | right |
| Up (spine, neck, head) | right | left |
| Right | down | up |
| Left | up | down |

So a character facing right swings a leg forward with a **negative** angle, and bends a knee backward with a **positive** shin angle. Mirrored limbs need opposite signs to look symmetrical.

## Making it look good

- Decide the 2 to 4 key poses first, then add the parts that react.
- Let motion travel through the body: root first, then spine, head, upper arm, forearm, hand. Delay each by about 0.05 to 0.15 s.
- Before a big action, move slightly the opposite way for about 0.1 to 0.25 s. After it, settle for 0.2 to 0.4 s.
- Keep the motion inside the drawing area: whatever leaves it is cut off, and the command warns about it. Compare the box of the moving part with the drawing area before you choose a distance. Where there is little room above, as for a character that fills the picture, make a jump read through a deep crouch, stretch, tucked feet and the shadow, and lift only as far as there is room.
- Never let the whole body stop dead. Keep a small motion in the spine or head.
- Move limbs with `rotate`. Use `move` on the root for steps, bounces and jumps, and on IK targets for planted or stepping feet.
- **Loops:** the first and last key of every motion must have the same value, or the loop jumps. The command warns about this. Offset different parts by moving their middle keys, not their ends.

Starting values. Adjust them to the character:

| Clip | Duration | Motion |
| --- | --- | --- |
| Idle | 2.5 to 4 s, loop | Spine 1 to 2°, head 2 to 3°, arms 3 to 5°, one or two blinks |
| Walk | 0.9 to 1.2 s, loop | With IK legs, move the foot targets. Otherwise thighs ±25° in opposition, shins 0 to 45° with one bend per step, arms ±20° opposite to the legs, root bounces twice |
| Run | 0.5 to 0.7 s, loop | Thighs ±40°, shins up to 90°, body leaning 8 to 12° |
| Jump | 1.2 to 1.6 s, once | Crouch 0.25 s, stretch up with `out`, fall with `in`, squash on landing |
| Wave | 2 to 2.5 s, once | Raise the arm in 0.4 s, 3 forearm swings of 40°, lower it |
| Blink | 0.15 to 0.2 s | Eye group `scale` from 1 to `[1, 0.1]` and back |

## Checklist for the frames

- Each key pose is clear in at least one frame.
- Limbs turn the intended way, and knees and elbows bend the natural way.
- No part leaves its joint, and nothing leaves the picture by accident.
- Planted feet stay level and do not slide, and IK limbs do not snap straight.
- For a loop, the first and last frame match.
- No "folds over itself" warnings. If there are, turn that joint less at the reported time, or share the bend with the next bone.

If a joint looks wrong at every angle, the rig is the problem. For a project built from a recipe, fix it with [RIGGING.md](RIGGING.md), rebuild it, then run the animation recipe again. For a project the user saved from the editor, ask them to fix the rig there, so their work is not lost.
