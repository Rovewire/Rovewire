#!/bin/bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")"
runner=scripts/local-agents/run.sh
usage() {
  echo "Usage: ./start.sh [build|build-controller|start|status|stop|verify|verify-dsh|verify-pi|disable-pi|disable-pi2|disable-dsh]" >&2
  echo "Also accepts -status, --status, -stop and --stop." >&2
  exit 64
}
(( $# <= 1 )) || usage
case ${1:-start} in
  build|build-controller)
    target=()
    if [[ $1 == build-controller ]]; then
      target=(--target=lib/controller.dart --output=build/controller)
    fi
    cd apps/web
    flutter --no-version-check pub get --enforce-lockfile
    exec flutter --no-version-check build web --release --no-pub --no-web-resources-cdn "${target[@]}" ;;
  status|-status|--status|stop|-stop|--stop)
    action=${1#-}
    /bin/bash "$runner" "${action#-}" && exit 0
    rc=$?
    if (( rc == 3 )); then echo "Rovewire is not running." >&2; fi
    exit "$rc" ;;
  verify|verify-dsh|verify-pi|disable-pi|disable-pi2|disable-dsh) exec /bin/bash "$runner" "$1" ;;
  start) exec /bin/bash "$runner" start ;;
  *) usage ;;
esac
