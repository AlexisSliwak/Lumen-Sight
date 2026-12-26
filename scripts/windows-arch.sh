#!/usr/bin/env bash
# Git Bash can start without Windows processor variables. Prefer the runner's
# native architecture, then the host CPU reported to an emulated process.
set -euo pipefail
arch=${RUNNER_ARCH:-${PROCESSOR_ARCHITEW6432:-${PROCESSOR_ARCHITECTURE:-}}}
case "${arch:-$(uname -m)}" in
  ARM64|arm64|aarch64) echo arm64 ;;
  X64|AMD64|x64|x86_64) echo x64 ;;
  *) echo 'Use an ARM64 or x64 Windows host.' >&2; exit 1 ;;
esac
