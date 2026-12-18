#!/bin/sh
# The executable is checked in; the per-test script is read only as data.
# Source it so argv, $0, stdin, and the process ID match a direct shell script.
. "$0.body"
