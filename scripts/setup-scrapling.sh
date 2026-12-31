#!/bin/sh
# Install Scrapling (with fetcher dependencies) into the project-local .venv.
set -eu
cd "$(dirname "$0")/.."
PYTHON_BIN="${PYTHON_BIN:-python3}"
if [ ! -x .venv/bin/python ]; then
  "$PYTHON_BIN" -m venv .venv
fi
.venv/bin/python -m pip install --upgrade pip
.venv/bin/python -m pip install "scrapling[fetchers]"
echo
echo "Scrapling installed in .venv."
echo "AO3Reader defaults to using Chrome if installed (AO3R_SCRAPLING_REAL_CHROME=1)."
echo "If you want Scrapling's bundled Chromium instead, run: .venv/bin/scrapling install"
echo "Verify with: node bin/ao3r.js setup"
