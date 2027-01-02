#!/usr/bin/env bash
# Rebuilds the 3D world's models (#437): `npm run build:assets`.
# Blender is taken from $BLENDER, else from PATH, else from where macOS has it.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$here/../../src/assets/world"
blender="${BLENDER:-$(command -v blender || true)}"
if [ -z "$blender" ] && [ -x /Applications/Blender.app/Contents/MacOS/Blender ]; then
  blender=/Applications/Blender.app/Contents/MacOS/Blender
fi
if [ -z "$blender" ]; then
  echo "Blender is not found: install it, or set BLENDER to its program." >&2
  exit 1
fi
mkdir -p "$out"
# Blender ends well even when its script fails, unless told otherwise.
# A file a style: the script builds the models of the style its file is named for.
for style in natural cyberpunk cartoon; do
  "$blender" -b --factory-startup --python-exit-code 1 -P "$here/build.py" -- "$out/$style.glb"
done
# The rider and the bike (#470): one for every style, in parts the app moves. On one thread: the evening of
# the hips' skin adds up otherwise on more, in the last digits, and the file would differ by the computer.
"$blender" -b -t 1 --factory-startup --python-exit-code 1 -P "$here/rider.py" -- "$out/rider.glb"
