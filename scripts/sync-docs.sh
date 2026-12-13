#!/bin/sh
# GitHub Pages serves docs/index.html; frontend/index.html is the source.
# Run this after editing the frontend so the two never drift.
set -eu
cd "$(dirname "$0")/.."
cp frontend/index.html docs/index.html
echo "Synced frontend/index.html to docs/index.html"
