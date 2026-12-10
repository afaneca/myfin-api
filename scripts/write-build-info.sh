#!/bin/sh
# Writes build-info.json with the current commit and date so the API can report
# exactly which build is running. Run from the repo root after pulling and
# before (re)starting the API.
set -e
cd "$(dirname "$0")/.."
printf '{"commit":"%s","date":"%s"}\n' "$(git rev-parse --short HEAD)" "$(date -u +%F)" > build-info.json
echo "build-info.json: $(cat build-info.json)"
