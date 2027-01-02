# The 3D world's models: where each comes from, and its licence

| File            | Made by                                                | From                    | Licence                               |
| --------------- | ------------------------------------------------------ | ----------------------- | ------------------------------------- |
| `natural.glb`   | `assets/world/build.py`, run by `npm run build:assets` | Nothing but that script | The repository's own (see `/LICENSE`) |
| `cyberpunk.glb` | `assets/world/build.py`, run by `npm run build:assets` | Nothing but that script | The repository's own (see `/LICENSE`) |
| `cartoon.glb`   | `assets/world/build.py`, run by `npm run build:assets` | Nothing but that script | The repository's own (see `/LICENSE`) |
| `rider.glb`     | `assets/world/rider.py`, run by `npm run build:assets` | That script, and the rider's body: `assets/world/human.glb` | The repository's own (see `/LICENSE`); the body CC0 |

All are built: change the script and build it again, do
not edit the files. No model, texture or other file of anyone else's goes into
them, but the one below.

The rider's body, `assets/world/human.glb`, is made by `assets/world/human.py`
with MPFB, the MakeHuman add-on for Blender, from the MakeHuman base mesh, its shapes and its `game_engine` rig: the
MakeHuman team's, CC0 1.0. The add-on itself is GPL-3.0: it is a tool, and
neither it nor any of its code is in this repository or in the models.

A file taken from a pack goes in only with a row of its own here: the pack,
its author, where it was taken from, and its licence (CC0 or one as free).
