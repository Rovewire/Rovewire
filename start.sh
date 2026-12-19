#!/bin/bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")"
runner=scripts/local-agents/run.sh
usage() {
  echo "Usage: ./start.sh [--no-open|--shortcut|status|stop|verify|verify-dsh|verify-pi|disable-pi|disable-pi2|disable-dsh]" >&2
  echo "Also accepts -status, --status, -stop and --stop." >&2
  exit 64
}
(( $# <= 1 )) || usage
case ${1:-start} in
  --shortcut) exec /bin/bash scripts/local-agents/create-shortcut.sh ;;
  status|-status|--status|stop|-stop|--stop)
    action=${1#-}
    /bin/bash "$runner" "${action#-}" && exit 0
    rc=$?
    if (( rc == 3 )); then echo "Rovewire is not running." >&2; fi
    exit "$rc" ;;
  verify|verify-dsh|verify-pi|disable-pi|disable-pi2|disable-dsh) exec /bin/bash "$runner" "$1" ;;
  start|--no-open) ;;
  *) usage ;;
esac

address=http://127.0.0.1:17860/
instance=$(/bin/bash "$runner" start)
echo "Rovewire $address"
if [[ ${1:-} == --no-open ]]; then exit 0; fi

# Use Windows interop only for checking localhost forwarding and opening the URL.
cd /mnt/c/Windows
./System32/WindowsPowerShell/v1.0/powershell.exe -NoLogo -NoProfile -NonInteractive -Command '
  $id = [Console]::ReadLine()
  $url = "http://127.0.0.1:17860/"
  $timer = [Diagnostics.Stopwatch]::StartNew()
  do {
    $state = $null
    try { $state = Invoke-RestMethod -Uri ($url + "status") -TimeoutSec 2 -MaximumRedirection 0 -ErrorAction Stop } catch {}
    if ($id -and $state.instance -eq $id -and $state.ready) {
      Start-Process -FilePath $url -WindowStyle Normal -ErrorAction Stop
      exit 0
    }
    [void][Threading.Tasks.Task]::Delay(250).Wait()
  } while ($timer.Elapsed.TotalSeconds -lt 10)
  throw "Check Windows port 17860 and WSL localhost forwarding. No matching service."
' <<< "$instance"
