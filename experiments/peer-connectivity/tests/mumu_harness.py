"""Shared MuMu x86_64 target helpers for the R0 cross-device fixtures.

The emulator host is shared with other agents, so every ADB call addresses one
serial explicitly and the fixtures only remove the reverse tunnels they created.
"""

import json
import os
from pathlib import Path
import shlex
import socket
import subprocess
import sys
import tempfile
import time

from private_relay_tls import make_certificates


ADB_SERIAL = os.environ.get("ROVEWIRE_ADB_SERIAL", "127.0.0.1:16672")
DEVICE_DIR = os.environ.get("ROVEWIRE_DEVICE_DIR", "/data/local/tmp/rovewire-r0-p2")
# Assigned P2 port range 19100-19199. The relay terminates TLS in the Linux worker,
# the gateway fronts the relay and the emulator reaches both through ADB reverse.
RELAY_PORT = 19101
GATEWAY_PORT = 19102
METRICS_PORT = 19103
PLAIN_PORT = 19104


def adb(*arguments, input=None, timeout=180, check=True):
    """Run one ADB command against the assigned serial."""
    result = subprocess.run(
        ["adb", "-s", ADB_SERIAL, *map(str, arguments)],
        input=input, capture_output=True, timeout=timeout,
    )
    if check and result.returncode:
        raise RuntimeError(
            f"adb {' '.join(map(str, arguments))} failed: "
            f"{result.stderr.decode(errors='replace').strip()}")
    return result


def shell(command, *, input=None, timeout=180, check=True):
    return adb("shell", command, input=input, timeout=timeout, check=check)


def push(local, remote):
    adb("push", str(local), str(remote))


def device_paths():
    # The stream fixture derives its gate and go files from the marker path.
    marker = f"{DEVICE_DIR}/stream-ready"
    return {
        "dir": DEVICE_DIR,
        "probe": f"{DEVICE_DIR}/peer-connectivity",
        "ca": f"{DEVICE_DIR}/relay-root.der",
        "marker": marker,
        "gate": f"{marker}.gate",
        "go": f"{marker}.go",
    }


def install_probe(probe, ca_der):
    """Copy the Android binary and the private relay root to the device."""
    paths = device_paths()
    shell(f"mkdir -p {paths['dir']}")
    push(probe, paths["probe"])
    push(ca_der, paths["ca"])
    shell(f"chmod 755 {paths['probe']}")
    return paths


def remove_probe():
    shell(f"rm -rf {DEVICE_DIR}", check=False)


def push_bytes(paths, data, name):
    """Place a small blob on the device; ADB does not forward host pipes to the guest."""
    with tempfile.NamedTemporaryFile(delete=False) as handle:
        handle.write(data)
        local = Path(handle.name)
    try:
        remote = f"{paths['dir']}/{name}"
        push(local, remote)
        return remote
    finally:
        local.unlink()


def install_binary(paths, binary, name):
    """Push one probe executable under a distinct name in the device directory."""
    remote = f"{paths['dir']}/{name}"
    push(binary, remote)
    shell(f"chmod 755 {remote}")
    return remote


def build_command(paths, arguments, stdin_file=None, program="peer-connectivity"):
    """Command line that runs the probe with the private relay root configured."""
    command = (f"cd {shlex.quote(paths['dir'])} && "
               f"ROVEWIRE_RELAY_CA_DER={shlex.quote(paths['ca'])} "
               f"./{shlex.quote(program)} {shlex.join(map(str, arguments))}")
    if stdin_file is not None:
        command += f" < {shlex.quote(stdin_file)}"
    return command


def run_probe(paths, arguments, *, stdin_file=None, timeout=180):
    return shell(build_command(paths, arguments, stdin_file), timeout=timeout, check=False)


def device_process(paths, arguments, stdin_file=None, program="peer-connectivity"):
    """Start a device probe process whose standard output the caller reads."""
    return subprocess.Popen(
        ["adb", "-s", ADB_SERIAL, "shell",
         build_command(paths, arguments, stdin_file, program)],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def reverse(device_port, host_port):
    adb("reverse", f"tcp:{device_port}", f"tcp:{host_port}")


def remove_reverse(device_port):
    """Remove only this fixture's reverse tunnel; never clear the shared table."""
    adb("reverse", "--remove", f"tcp:{device_port}", check=False)


def wait_for_port(port, *, host="127.0.0.1", timeout=15.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with socket.create_connection((host, port), timeout=1):
                return
        except OSError:
            time.sleep(0.05)
    raise TimeoutError(f"{host}:{port} did not accept a connection")


def require_free_port(port):
    with socket.socket() as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind(("", port))
        except OSError as error:
            raise RuntimeError(f"port {port} is already in use") from error


class PrivateTlsRelay:
    """Self-hosted HTTPS relay using a private certificate authority."""

    def __init__(self, binary, directory, port=RELAY_PORT):
        self.binary = Path(binary).resolve()
        self.directory = Path(directory)
        self.port = port
        self.process = None

    @property
    def url(self):
        return f"https://127.0.0.1:{self.port}"

    @property
    def root_der(self):
        return self.directory / "root.der"

    def counters(self):
        """Return the relay byte counters exposed by the metrics endpoint."""
        import urllib.request
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(f"http://127.0.0.1:{METRICS_PORT}/metrics", timeout=2) as response:
            lines = response.read().decode().splitlines()
        values = {}
        for line in lines:
            fields = line.split()
            if fields and fields[0] in ("relayserver_bytes_sent_total",
                                        "relayserver_bytes_recv_total"):
                values[fields[0]] = int(fields[1])
        return values

    def start(self):
        self.directory.mkdir(parents=True, exist_ok=True)
        make_certificates(self.directory)
        (self.directory / "relay.toml").write_text(
            f'http_bind_addr="127.0.0.1:{PLAIN_PORT}"\n'
            "enable_quic_addr_discovery=false\n"
            f'enable_metrics=true\nmetrics_bind_addr="127.0.0.1:{METRICS_PORT}"\n'
            '[tls]\ncert_mode="Manual"\n'
            f'https_bind_addr="0.0.0.0:{self.port}"\n')
        self.log = (self.directory / "relay.log").open("w")
        self.process = subprocess.Popen(
            [str(self.binary), "-c", "relay.toml"], cwd=self.directory,
            stdout=self.log, stderr=subprocess.STDOUT)
        wait_for_port(self.port)
        return self

    def stop(self):
        if self.process is None:
            return
        self.process.terminate()
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=5)
        self.process = None
        self.log.close()


def fault_gateway_script():
    """Locate the P1 read-only fault gateway without vendoring it here."""
    path = os.environ.get("ROVEWIRE_FAULT_GATEWAY")
    if not path:
        raise RuntimeError("set ROVEWIRE_FAULT_GATEWAY to the fault gateway script")
    script = Path(path).resolve()
    if not script.is_file():
        raise RuntimeError(f"fault gateway script not found: {script}")
    return script


class FaultGateway:
    """Local proxy in front of the relay that injects a named fault profile."""

    def __init__(self, upstream_port, directory, *, profile, seed,
                 listen_port=GATEWAY_PORT):
        self.upstream_port = upstream_port
        self.listen_port = listen_port
        self.profile = profile
        self.seed = seed
        self.directory = Path(directory)
        self.telemetry_file = self.directory / "telemetry.json"
        self.process = None

    def start(self):
        self.directory.mkdir(parents=True, exist_ok=True)
        self.stdout = (self.directory / "gateway.out").open("w")
        self.stderr = (self.directory / "gateway.err").open("w")
        self.process = subprocess.Popen(
            [sys.executable, "-B", str(fault_gateway_script()),
             "--listen", f"0.0.0.0:{self.listen_port}",
             "--upstream", f"127.0.0.1:{self.upstream_port}",
             "--profile", self.profile, "--seed", str(self.seed),
             "--telemetry-file", str(self.telemetry_file),
             "--log-level", os.environ.get("ROVEWIRE_FAULT_GATEWAY_LOG", "warning")],
            stdout=self.stdout, stderr=self.stderr)
        self._wait_for_listener()
        return self

    def _wait_for_listener(self, timeout=20.0):
        deadline = time.monotonic() + timeout
        banner = f"fault-gateway listening on 0.0.0.0:{self.listen_port}"
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError(
                    f"fault gateway exited: {(self.directory / 'gateway.err').read_text()}")
            if banner in (self.directory / "gateway.err").read_text():
                wait_for_port(self.listen_port, host="127.0.0.1")
                return
            time.sleep(0.05)
        raise TimeoutError("fault gateway did not report its listener")

    def stop(self):
        """Stop the gateway and return its final telemetry document."""
        if self.process is None:
            return {}
        self.process.terminate()
        try:
            self.process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=5)
        self.process = None
        self.stdout.close()
        self.stderr.close()
        if self.telemetry_file.is_file():
            return json.loads(self.telemetry_file.read_text())
        return {}
