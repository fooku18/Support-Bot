#!/bin/sh
set -eu
. "$(dirname "$0")/../lib/greet.sh"
greet "${1:-world}"
