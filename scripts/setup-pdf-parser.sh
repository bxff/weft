#!/bin/sh
# Install qpdf's Python bindings for a relay running outside the Docker image.
set -eu
cd "$(dirname "$0")/../apps/cloud"
if python3 -I -c 'import pikepdf' 2>/dev/null; then exit 0; fi
python3 -m venv .pdf-venv
.pdf-venv/bin/python3 -m pip install --only-binary=:all: 'pikepdf==10.13.0.post1'
