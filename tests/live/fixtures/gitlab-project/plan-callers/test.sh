#!/bin/sh
set -eu
test "$(sh bin/hello.sh lumi)" = "hello, lumi"
echo ok
