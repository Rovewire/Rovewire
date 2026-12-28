#!/bin/bash
set -eu
umask 077
if [[ "$#" == 3 && "$2" == --adapter-integration ]]; then
  ROVEWIRE_ADAPTER_INTEGRATION=$(realpath "$3")
elif (( $# > 1 )); then exit 64
fi
cd -- "$(dirname "$0")"
repo_root=$(cd -- ../.. && pwd)
runtime="${ROVEWIRE_LOCAL_STATE:-$repo_root/.local-agents}"
mkdir -p "$runtime/home" "$runtime/tmp"
env_args=(PATH=/usr/bin:/bin HOME="$runtime/home" TMPDIR="$runtime/tmp" ROVEWIRE_LOCAL_STATE="$runtime")
for var in ROVEWIRE_WEB_ROOT ROVEWIRE_ADAPTER_INTEGRATION ROVEWIRE_COMMON ROVEWIRE_CODEX_INSTALLATION ROVEWIRE_CLAUDE_CODE_INSTALLATION ROVEWIRE_ANTIGRAVITY_INSTALLATION ROVEWIRE_LOCAL_ARTIFACTS ROVEWIRE_ADAPTER_PACKAGES ROVEWIRE_GATEWAY_BIN ROVEWIRE_DSH_BIN ROVEWIRE_LOCAL_PROVIDER ROVEWIRE_LOCAL_MODEL ROVEWIRE_LOCAL_BASE_URL; do
  if [[ -n "${!var:-}" ]]; then env_args+=("$var=${!var}"); fi
done
if [[ -v ROVEWIRE_LOCAL_IMAGE_INPUT ]]; then
  image_input=0
  if [[ "$ROVEWIRE_LOCAL_IMAGE_INPUT" == 1 ]]; then image_input=1; fi
  env_args+=("ROVEWIRE_LOCAL_IMAGE_INPUT=$image_input")
fi
run=(/usr/bin/env -i "${env_args[@]}" /usr/bin/node service.mjs)
if [[ -n "${ROVEWIRE_CLAUDE_CODE_INSTALLATION:-}" && ( "${1:-}" == start || "${1:-}" == serve ) ]]; then
  # Keep provider settings out of process arguments, including the flock command.
  while IFS= read -r name; do
    case "$name" in
      ANTHROPIC_BASE_URL|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_MODEL) ;;
      *) export -n "$name" ;;
    esac
  done < <(compgen -e)
  export "${env_args[@]}"
  run=(/usr/bin/node service.mjs)
fi
case "${1:-status}" in
  serve) exec flock --nonblock --conflict-exit-code 75 --close "$runtime/service.lock" "${run[@]}" serve ;;
  start|status|stop|verify|verify-dsh|verify-pi|disable-pi|disable-pi2|disable-dsh) exec "${run[@]}" "${1:-status}" ;;
  *) exit 64 ;;
esac
