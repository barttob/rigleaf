# Rig an SVG for Rigleaf

Instructions for an AI assistant. Goal: turn an SVG into a rigged `.rigleaf.json` project that the user opens in the Rigleaf editor.

You write a short **rig recipe** (JSON). A command turns it into the project and draws pictures for you to check. Never write or edit a `.rigleaf.json` file by hand: it holds thousands of computed numbers.

To animate afterwards, read [ANIMATION.md](ANIMATION.md).

## Steps

Run everything from the Rigleaf repository folder. First time only: `npm ci` and `npx playwright install chromium`.

1. **Inspect the artwork.**

   ```sh
   npm run ai -- inspect path/to/art.svg
   ```

   This prints every layer with its position, and writes two kinds of picture next to the SVG:
   - `art.inspect.png`: the artwork under a coordinate grid. Read joint positions from it.
   - `art.layers-1.png` (and `-2`, …): one picture per shape, with its name. Use it when names like `path42` say nothing.

   Look at the pictures. Do not guess what a layer is from its name alone.

2. **Write the recipe**, for example `art.rig.json`. The format is below.

3. **Build the project.**

   ```sh
   npm run ai -- rig path/to/art.svg art.rig.json art.rigleaf.json
   ```

   If the recipe has mistakes, the command lists them and writes nothing. Otherwise it writes `art.rigleaf.json` and `art.rig.png`, which shows the skeleton, every bone turned 30° clockwise with IK off, and every IK limb with its target moved closer.

4. **Check `art.rig.png`** against the checklist below. Fix the recipe and rebuild with `--force` until every picture is right.

5. **Tell the user** to open `art.rigleaf.json` in the editor with **Open**, and mention any warnings that remain.

`--force` replaces the output file. Use it only on files you built yourself, never on a project the user has saved from the editor: rebuilding starts from the SVG and drops all clips and manual edits.

If you cannot run commands, ask the user to run step 1 and give you its text and pictures. Then write the recipe and ask them to run step 3.

## Recipe format

A complete working example is [examples/ada.rig.json](examples/ada.rig.json), made for `test_assets/characters/02-ada-soft-sleeves.svg`.

```json
{
  "name": "Robot",
  "bones": [
    { "name": "body", "parent": null, "start": [200, 300], "end": [200, 180] },
    { "name": "head", "parent": "body", "start": [200, 170], "end": [200, 90] },
    { "name": "upper-arm", "parent": "body", "start": [250, 190], "end": [290, 250] },
    { "name": "forearm", "parent": "upper-arm", "start": [290, 250], "end": [300, 320] }
  ],
  "ik": [
    { "bone": "forearm", "target": "hand-target", "bend": "counterclockwise" }
  ],
  "attach": [
    { "bone": "body", "layers": ["torso"] },
    { "bone": "head", "layers": ["face", "hat"] }
  ],
  "bend": [
    { "bones": ["upper-arm", "forearm"], "layers": ["arm"] }
  ],
  "still": ["shadow"]
}
```

| Field | Meaning |
| --- | --- |
| `name` | Project name. |
| `bones` | The skeleton. `start` is the joint the bone turns around, `end` is its tip. |
| `ik` | Limbs steered by a target at their tip. Optional; see [IK limbs](#ik-limbs). |
| `attach` | Layers that follow one bone as solid pieces. |
| `bend` | Layers that bend smoothly across two or more bones. |
| `still` | Layers that should not move, such as a background. Optional; it only silences the warning. |

**Coordinates** are `[x, y]` as printed by `inspect`: x grows to the right, **y grows downward**.

**Layer names** are the first column printed by `inspect`. Copy them exactly. Listing a group covers everything inside it. A layer listed on its own overrides the group around it, so you can attach `head` and still bend `ponytail` inside it. List each layer only once.

Optional fields of a `bend` entry:

| Field | Meaning |
| --- | --- |
| `smooth` | 0 to 1. How far a bend spreads around the joint. Default 0.5. Use about 0.2 for a sharp elbow and 0.8 for a tail. |
| `detail` | 1 to 128. Distance between points on the outline. Leave it out unless a message asks for a different spacing. |

## Placing bones

- Start with one **root** bone at the hips or the centre of mass. Every other bone descends from it, so moving the root moves the whole character.
- Usual order for a character: `root` → `spine` → `neck` → `head`; `spine` → each upper arm → forearm → hand; `root` → each thigh → shin → foot.
- Put each `start` exactly where the part should turn: the centre of the shoulder, elbow, hip, knee or wrist. This matters more than anything else.
- Keep a bone in the middle of its limb, halfway between the two outlines.
- Within a limb, start each bone where its parent ends. A shoulder or hip may start away from its parent's end.
- For a tail, hair, rope or tentacle, use a chain of 3 to 6 bones of similar length.
- Name bones by body part, with `left` or `right` as seen **on screen**. Names must be unique; animation refers to them.
- Do not add bones for parts that never move on their own. Eyes, mouths and blinks can be animated as layers without bones.
- At most 256 bones.

## IK limbs

With IK you move a **target**, and the two bones of a limb turn by themselves so its tip reaches it. A foot stays planted while the body moves.

- Use it for **legs** of any character that walks, crouches or bounces, and for hands that hold or lean on something.
- Skip it for arms that swing or wave freely, and for tails and hair. Rotation is simpler there. An IK limb can still be rotated in a clip by lowering its blend.

Each `ik` entry adds one new target bone at the limb's tip:

| Field | Meaning |
| --- | --- |
| `bone` | The **lower** bone of the limb: shin or forearm. Its parent is the other bone that moves. Not the foot or hand. |
| `target` | Name for the new target bone. Default `"<bone> target"`. Do not list it under `bones`. |
| `bend` | `"clockwise"` or `"counterclockwise"`: which way the lower bone turns from the upper one, on screen. Default: the way the limb is drawn, or clockwise if it is drawn straight. |
| `parent` | Bone the target follows. Default none, so it stays put when the body moves. It cannot be one of the limb's own bones or anything attached below them. |
| `blend` | 0 to 1. 1 (default) is full IK, 0 uses the bones' own rotation. |

Choosing `bend` for limbs that hang down:

| Limb | Middle joint points to | `bend` |
| --- | --- | --- |
| Knee, character facing right | right | `clockwise` |
| Knee, character facing left | left | `counterclockwise` |
| Elbow, character facing right | left | `counterclockwise` |
| Elbow, character facing left | right | `clockwise` |

For a character facing the viewer, point each knee or elbow outward: `counterclockwise` for the limb on the left of the screen, `clockwise` for the one on the right.

Place the knee or elbow joint slightly toward the side it bends, even if the limb is drawn straight. A drawing that bends the other way than `bend` makes the limb jump at rest, and the command warns about it.

### Keeping a foot level

A foot bone below the shin tilts whenever the shin turns, because the target sets the foot's position, not its angle. Choose one:

- **Attach the shoe to the target**, for feet that stay on the ground or take steps: `{ "bone": "left-foot-target", "layers": ["left-shoe"] }`. The shoe stays level by itself, and rotating the target tilts it. Leave out the foot bone.
- **Attach the shoe to a foot bone below the shin**, if the leg will also be animated with `ikBlend` below 1 or reach for targets it cannot touch. The foot then needs its own rotation keys to stay level; see [ANIMATION.md](ANIMATION.md#ik-limbs).

With the first choice, the shoe comes off the leg whenever the shin does not reach the target. So in the "+30°" pictures, which have IK off, a shoe left behind by its leg is expected. Check it in the "moved closer" pictures instead.

## Attach or bend?

| Artwork | Use |
| --- | --- |
| Head, face, hat, shoe, hand, eye, button, armour plate | `attach` |
| Upper arm and forearm drawn as **separate** shapes | `attach` each to its own bone |
| Whole arm or leg drawn as **one** shape | `bend` with that limb's bones |
| Tail, hair strand, scarf, tentacle | `bend` with its chain |
| Torso | `attach` to the spine; `bend` only if there are two or more spine bones and it must flex |

- Everything that belongs to the character must follow a bone: also the face, every eye, cheek and brow, and the feet. A part left out stays behind as soon as the skeleton moves. `still` is only for the background and the ground shadow.
- In `bend`, list only the bones of that limb. Adding the spine to an arm makes the body drag the arm's outline.
- Small details lying on a bending limb, such as a cuff or a watch, should be attached to the nearest bone.
- Clipped layers and dashed outlines cannot bend. Attach them.
- Hidden layers cannot be attached on their own. Attach the visible group around them.

## Checklist for `art.rig.png`

- Every joint dot sits on the joint, and every bone runs inside its part.
- Turning a bone moves everything that belongs to it, and nothing else.
- No part is left behind: eyes stay on the head, hands stay on the arms. The only exception is a shoe or hand attached to an IK target.
- No gap opens at the shoulder, hip or neck. If one does, move the bone's `start` further inside the body.
- Bent limbs stay smooth, without spikes or creases.
- In each "moved closer" picture, the knee or elbow points to the correct side.

| Problem | Fix |
| --- | --- |
| Part swings around the wrong point | Move the bone's `start` to the real joint. |
| Part stays behind | It is missing from the recipe. The command also warns about it. |
| Limb pinches at the joint | Centre the joint between both outlines, then raise `smooth`. |
| Knee or elbow points to the wrong side | Switch `bend`, and move the middle joint slightly to that side. |
| Neighbouring part stretches | Remove unrelated bones from that `bend` entry. |
| "folds over itself" warning at 30° | Same fixes as pinching. Fine if the joint will never turn that far. |
| Limb is one shape with the torso | It cannot move cleanly. Tell the user which parts to separate in the SVG. |

## If the SVG is refused

`inspect` lists what cannot be imported and how to fix it. Common causes are text, images, masks, filters, radial gradients, patterns and scripts. Save a corrected **copy** of the SVG and use that. Never change the user's original. If a fix would visibly change the artwork, tell the user first.
