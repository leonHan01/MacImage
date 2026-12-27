#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ -f "$script_dir/app.asar" ]; then
    runtime="$script_dir/../MacOS/LeonImage"
    entry="$script_dir/app.asar/web/server.js"
else
    runtime="$script_dir/../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
    entry="$script_dir/../web/server.js"
fi

unset LEON_WEB_PORT
ELECTRON_RUN_AS_NODE=1 exec "$runtime" "$entry"
