# The 3D world's models

The trees and houses of the 3D ride view (#433) are built, not drawn by hand:
`build.py` makes every one of them in Blender, by rule, and writes them as one
binary glTF file a style, into `src/assets/world/`. The built file is committed,
so nobody needs Blender to build the app.

## Rebuilding

```sh
npm run build:assets
```

It needs Blender 4.2 or later (it was written against 5.2 and tried on no other): on `PATH`, at the
usual place on macOS, or named by `BLENDER=/path/to/blender`. The same script
gives the same files byte for byte; a diff in a `.glb` after a rebuild means
the script or Blender's exporter changed. (The rider is built on one thread,
`-t 1`: on more, its points come out a few thousandths of a millimetre apart,
by how many the computer has.) A file is a style's: `build.py` is
run once a style, and builds the models of the style its file is named for.

## What a model must be

- One object a model, named `<kind>_<variant>`, and `<kind>_<variant>_far` for
  the plainer one drawn far from the camera. No dots in a name: three.js takes
  them out.
- A unit is a metre. The model stands on the ground at its own origin.
- A house's long side lies along X (Blender's), its ridge too. Its `_far`
  model is the plinth, the walls and the roof alone, with no eaves: the app
  takes the house's size from it, and how far its plinth reaches under the
  ground.
- Colours are in the faces' corners (the `Color` attribute). No textures, no
  materials: the file stays small, and the app needs no decoder for it.
- The fourth part of a corner's colour says what the face is: 1 is solid,
  0.5 a leaf or a needle (`leaf=True` in `build.py`). The app repaints the
  leaves by the season, takes them off the broadleaves in winter and lays
  snow on the conifers' (#438); a palm's it leaves as they are the year
  round (#516). A model with no such mark has no leaves.
  0.25 is a face that glows (`glow=True`, #440): in a style that has a `glow`
  the app draws it in its own colour whatever the light, and tints it as it
  tints a leaf, so what glows is white and its tint is the neon's colour.
- No compression (Draco, meshopt): their decoders are WebAssembly, which the
  app's content security policy does not let run. At under 500 kB a file there
  is little to gain by it.

## A style

A style is a file in `src/components/training/world/styles/`: the sky, the
light, the fog, the palette, and the names of its models in its `.glb`. A new
style is a new JSON file there, and a new function in `build.py` if it has
models of its own (and its name in `STYLES` there and in `build.sh`). No other
code changes, but for the rider to pick it: its name in `LOOKS` in
`RideMap.tsx` and in the dictionaries.

A style may have a line drawn round its models and the rider (`ink`: its
colour and its width, metres; the cartoon style has). The app makes it of the
models themselves: nothing in the file is for it. What a model must be for it:
no sheet seen from both sides along its outline (a flat roof's parapet has a
thickness, `parapet` in `house`), for a sheet's two sides push the line
against each other. The line is drawn near the camera only, where the models
are in detail, and comes with the detail; a house stretched to its building
has its line stretched with it.

A style's models stand where the natural ones stand: the placement is not a
style's. So a style's houses are of the natural houses' sizes and floors (the
cyberpunk style's neon blocks are), and what it has for a conifer and for a
broadleaf is about as tall as those.

A style's houses may be others by region (`models.regions`): each region is a
name, the boxes it lies in (south, north, west, east, degrees), how high a
course must lie there on average if that matters (`above`, metres), and its
houses' names. A course has the houses of the first region that holds its
middle, else the style's `houses`. The boxes are rough on purpose: nothing is
asked of the network to know where a course is.

A town's blocks (`models.town`) are of anywhere, after the region's houses:
which model a building is drawn as is a matter of its size, but a block is for
no building lower than `from`, metres. A map gives 4 m for one floor, 8 m for
two, 11 m for three, and 5 m where it knows no height: with `from` at 9, a
block stands on three floors and more.

A building that no model fits (longer than 30 m, an L, a yard) is drawn by
rule (#483): walls on its outline with rows of windows, a coping, a flat roof.
The windows are no shapes: the walls' material draws them, and a style says
what they look like in `buildings.windows`: the `glass` by day, and the lights
(`lit`) that a `share` of them have at night. Where the map knows no height
such a building is as high as its kind: a deep one is a hall of one high
floor, a long one in a town a house of three to five floors, anything else as
low as the map guessed. What a model fits is never made higher: a barn stays
a barn.

In `build.py` one function, `house`, makes them all: the roof's kind (gable,
hip, flat), its pitch and how far it reaches over the walls, the floors, the
walls' colours, shutters, a balcony, shop windows.

A style's trees may be others by place too (`models.groves`, #516): each grove
is a name, the boxes it lies in, and the kinds that grow there with their
models. Palms are the first kind (`palm`, with `below`: no palm stands higher
over the sea than that, metres). A course has the trees of the first grove
that holds its middle. Which of the trees there are palms is not a style's:
the world makes palms of the trees of a town and a park and of open ground by
the sea's shore, and of none in a wood. A style that names no palms has the
same trees there as anywhere. The boxes are rough: between the 35th parallels
a town on a plain far from any sea has palms too, as long as it lies low.

In `build.py` the function `palm` makes them: a bare trunk with a bend in it
and a head of fronds that arch out and hang. Its fronds are leaves, and the
app leaves them on it the year round. Near, a frond is a closed body (a ridge
above, a flat face below, an end at the trunk), every face turned outward:
the line a style draws round its models is their hull, and a sheet of two
sides, or a face turned inward, is swallowed by it. Far away it is a sheet.

What a style cannot add is a kind of thing: there are three kinds of tree and
houses, and a cypress or a lamp post is new code. A conifer or a broadleaf the
style names no model for is drawn by rule; a palm it names none for is a
broadleaf.

## Licences

`src/assets/world/LICENSES.md` has a row for every file: where it comes from
and under what licence. Everything so far is made by `build.py` and `rider.py`
from nothing, but the rider's body (see below).
A model taken from a pack goes in only with its row there.

## The rider

`rider.py` makes the rider and the road bike (#470), one for every style, into
`src/assets/world/rider.glb`. The bike is in parts, each an object whose origin
is the joint it turns about (the wheel, the cranks, a pedal; the frame stands
still), and the app puts them together and moves them
(`src/components/training/world/riderParts.ts`). The measures of the bike and
of the leg are in both, and a test holds them together: change one, change the
other.

The rider is one body on a skeleton (#562): a corner follows one bone, or at a
joint the two that meet in it, so a knee bends with no seam. The skeleton is
the app's to know:

- its bones, by name: `pelvis`, `spine`, `chest`, `neck`, `head`, and a side
  (`_R`, `_L`) `upper_arm`, `forearm`, `hand`, `thigh`, `shin`, `foot`;
- the app turns the legs' (`thigh`, `shin`, `foot`) with the cranks, and, as
  the rider stands out of the saddle, the `pelvis`, the `spine`, the `neck`
  and the arms': a body without one of these is not read, nor one whose
  leg's or arm's bones do not hang one from another, or whose `spine` does
  not hang from the `pelvis`. The `chest` goes with the `spine`, and the
  `neck` and the arms hang from it;
- the hands rest on the bars: the app keeps them where they rest, and bends
  the elbows to the side they rest bent to;
- the legs rest, both, as the right leg is with the cranks `REST` radians on
  from the top: the knee bent midway between its most and its least. The app
  turns a bone from how it rests, so the body must be drawn as its bones rest;
- a corner follows four bones at most.

The body is a human's, not drawn here (#562): `human.py` makes it with MPFB,
the MakeHuman add-on for Blender, into `assets/world/human.glb`, a bare human
standing on a skeleton of its own. The add-on's base mesh, shapes and rigs are
CC0; the add-on itself is GPL, a tool only, and neither it nor its archive is
kept here. `human.glb` is kept, so building the rider needs no add-on. To make
the human anew, install MPFB into Blender, enable it, and run

    blender -b --python-exit-code 1 -P assets/world/human.py -- assets/world/human.glb

(without `--factory-startup`: the add-on is to be loaded). The human is made
with the add-on's marks of the joints (`detailed_helpers`): the skeleton is
fitted to this body by them, and without them every bone is put where an
average human has it, a hand's breadth outside this one's fingers. `human.py`
fails if a finger's bone is not in its finger.

`rider.py` reads the human, grows it to the rider's measures, makes its seat and
the backs of its thighs fuller (the `…_FULLER` numbers), cuts the kit into its
skin and paints it, seats it by turning its bones, closes its hands round the
hoods, and gives its skin to the rider's few bones: the fingers are closed
once, there, and the app has no bones for them. Where the skin goes
over from the hips to a thigh it is evened, held off the joint, filled where it
is a furrow still, and the bones' shares eased, so the fold of a seated hip does
not show as the thigh turns (the `HIP_…` numbers, each told of in the script).

The closed hand's measures (`FIST`: where its hollow is from the wrist, and
which way that runs) are in both the script and the app, as the bike's are:
the app puts the hands round the drops by them, and the script fails if the
hand it closed is not as they say.

The budget: the rider and the bike together stay under 40 000 triangles, and
the file uncompressed (see above).

A colour's fourth part says whose the colour is: 1 the model's own, 0.5 the
rider's kit, 0.25 the frame's paint. Those two are white in the file (grey for
a darker trim), and the app paints them.

To look at it without the app:

    blender -b -t 1 --factory-startup -P assets/world/rider.py -- /tmp/rider.glb --preview /tmp/rider.png 0.9

renders the rider put together, the cranks 0.9 radians on, from four sides:
`/tmp/rider-side.png`, `-behind`, `-ahead` and `-head`.

