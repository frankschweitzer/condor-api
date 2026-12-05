#!/bin/sh
# Starts the Auth emulator from the repo's firebase.json (mounted read-only at
# /config/firebase.json), with every host rewritten to 0.0.0.0 so the ports
# published by Compose reach it. Outside the container the ports stay as
# firebase.json has them.
set -eu

node -e '
  const fs = require("node:fs");
  const config = JSON.parse(fs.readFileSync("/config/firebase.json", "utf8"));
  for (const emulator of Object.values(config.emulators ?? {})) {
    if (emulator && typeof emulator === "object" && "host" in emulator) emulator.host = "0.0.0.0";
  }
  fs.writeFileSync("firebase.json", JSON.stringify(config, null, 2));
'

# Keep accounts across restarts in the /data volume. The export goes to a
# subdirectory because the emulator replaces its export directory, and a mount
# point can't be replaced. Import only once an export exists.
set -- --export-on-exit /data/export "$@"
if [ -f /data/export/firebase-export-metadata.json ]; then
  set -- --import /data/export "$@"
fi

exec firebase emulators:start --only auth --project "$FIREBASE_PROJECT_ID" "$@"
