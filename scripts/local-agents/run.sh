#!/bin/bash
set -eu
umask 077
cd -- "$(dirname "$0")"
runtime=/home/17765/Rovewire/.temp/local-agents-final
mkdir -p "$runtime/home" "$runtime/tmp"
run=(/usr/bin/env -i PATH=/usr/bin:/bin HOME="$runtime/home" TMPDIR="$runtime/tmp" /usr/bin/node service.mjs)
case "${1:-status}" in
  serve) exec flock --nonblock --conflict-exit-code 75 --close "$runtime/service.lock" "${run[@]}" serve ;;
  start|status|stop|verify|verify-dsh|verify-pi|disable-pi|disable-pi2|disable-dsh) exec "${run[@]}" "${1:-status}" ;;
  *) exit 64 ;;
esac
