"""Verify peer exchange through a private HTTPS relay in a loopback-only namespace."""

import argparse
import os
from pathlib import Path
import socket
import ssl
import subprocess
import tempfile

from isolated_relay import verified_exchange


def openssl(directory, *args):
    subprocess.run(["openssl", *args], cwd=directory, capture_output=True, check=True)


def make_certificates(directory, address="127.0.0.1"):
    openssl(directory, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
            "-subj", "/CN=Relay test root", "-keyout", "ca.key", "-out", "ca.pem")
    openssl(directory, "req", "-new", "-newkey", "rsa:2048", "-nodes",
            "-subj", "/CN=Relay", "-keyout", "default.key", "-out", "leaf.csr")
    (directory / "extensions").write_text(f"subjectAltName=IP:{address}\nextendedKeyUsage=serverAuth\n")
    openssl(directory, "x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
            "-CAcreateserial", "-days", "1", "-extfile", "extensions", "-out", "default.crt")
    openssl(directory, "x509", "-in", "ca.pem", "-outform", "DER", "-out", "root.der")


def exercise(directory, probe, authority, trusted, expected_error=None):
    # The TLS handshake exposes the rejection reason that the peer retries until timeout.
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    if trusted:
        context.load_verify_locations(directory / "ca.pem")
    with socket.create_connection((authority, 19091), timeout=5) as raw:
        try:
            with context.wrap_socket(raw, server_hostname=authority):
                if expected_error:
                    raise AssertionError("unexpected TLS acceptance")
        except ssl.SSLCertVerificationError as error:
            if not expected_error or expected_error not in error.verify_message:
                raise

    env = os.environ.copy()
    env.pop("ROVEWIRE_RELAY_CA_DER", None)
    if trusted:
        env["ROVEWIRE_RELAY_CA_DER"] = str(directory / "root.der")
    result = subprocess.run([probe, "relay", f"https://{authority}:19091"], env=env,
                            capture_output=True, text=True, timeout=45)
    if expected_error:
        if result.returncode != 1 or result.stdout or "relay exchange timed out" not in result.stderr:
            raise AssertionError(result)
    elif result.returncode or not verified_exchange(result.stdout.splitlines()):
        raise AssertionError(result)
    print(expected_error or "two verified peer replies via relay", flush=True)


def run(relay, probe, receipt_probe=None):
    if [name for _, name in socket.if_nameindex()] != ["lo"]:
        raise RuntimeError("requires a loopback-only network namespace")
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        make_certificates(directory)
        (directory / "relay.toml").write_text(
            'http_bind_addr="127.0.0.1:19090"\nenable_quic_addr_discovery=false\n'
            '[tls]\ncert_mode="Manual"\nhttps_bind_addr="0.0.0.0:19091"\n')
        with subprocess.Popen([relay, "-c", "relay.toml"], cwd=directory) as server:
            try:
                import time
                deadline = time.monotonic() + 10
                while True:
                    try:
                        with socket.create_connection(("127.0.0.1", 19091), timeout=1):
                            break
                    except ConnectionRefusedError:
                        if server.poll() is not None or time.monotonic() >= deadline:
                            raise
                        time.sleep(0.1)
                exercise(directory, probe, "127.0.0.1", True)
                if receipt_probe:
                    from restarted_requester import verify
                    from unittest.mock import patch
                    with patch.dict(os.environ, {"ROVEWIRE_RELAY_CA_DER": str(directory / "root.der")}):
                        for fail_task in (False, True):
                            verify(receipt_probe, "https://127.0.0.1:19091",
                                   fail_task=fail_task, task_record=True)
                            print(f"verified one start and recovered exit {17 if fail_task else 0}", flush=True)
                exercise(directory, probe, "127.0.0.2", True, "IP address mismatch")
                exercise(directory, probe, "127.0.0.1", False, "unable to get local issuer certificate")
            finally:
                server.terminate()
                server.wait(timeout=5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("relay", type=Path)
    parser.add_argument("probe", type=Path)
    parser.add_argument("--receipt-probe", type=Path, help="relayed_grants executable")
    args = parser.parse_args()
    run(args.relay.resolve(), args.probe.resolve(), args.receipt_probe)
