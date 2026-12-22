#!/bin/bash
# Run the same four checks on a trusted build and a public download.
set -euo pipefail
version=${1:?Expected an Glint version}
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ -c /dev/fuse && -r /dev/fuse && -w /dev/fuse ]] || {
  echo "Runner lacks usable /dev/fuse. Mounted launch remains untested." >&2
  exit 1
}
script=$(cd "$(dirname "$0")" && pwd)/check-linux-launch.js
prefix="Glint-$version-linux-x64"
work=$(mktemp -d "$RUNNER_TEMP/Glint launch.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
cp -- "$prefix.AppImage" "$work/"
tar -xzf "$prefix.tar.gz" -C "$work"
failed=0
for mode in relaunch x11; do
  for program in "$prefix/glint" "$prefix.AppImage"; do
    xvfb-run -a node "$script" "$work/$program" "$mode" || failed=1
  done
done
exit "$failed"
