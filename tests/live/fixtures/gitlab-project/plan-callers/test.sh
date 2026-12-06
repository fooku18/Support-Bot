#!/bin/sh
set -eu
test "$(sh bin/hello.sh bot)" = "hello, bot"
echo ok
