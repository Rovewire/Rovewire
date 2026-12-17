"""Verify every pinned R2 field graph. Run with --require-complete to gate rollout."""
import argparse
import hashlib
import json
import re
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent
INDEX = json.loads((ROOT / "index.json").read_text(encoding="utf8"))


def verify(source, meta):
    text = (ROOT / (source + ".json")).read_text(encoding="utf8")
    if hashlib.sha256(text.encode()).hexdigest() != meta["sha256_lf"]:
        raise ValueError(f"Snapshot changed for {source}")
    graph = json.loads(text)
    if graph["version"] != meta["version"] or graph["source"] != source:
        raise ValueError(f"Wrong source identity for {source}")
    counts = Counter()
    visited = set()
    stack = [node for _, _, node, _ in graph["roots"]]
    while stack:
        node = stack.pop()
        if node in visited:
            continue
        visited.add(node)
        for relation, key, presence, child, rule, typ, location in graph["edges"].get(node, []):
            if relation not in ("field", "items", "index", "or", "and"):
                raise ValueError(f"Unknown edge at {source}/{node}/{key}")
            if presence not in ("required", "optional", "branch"):
                raise ValueError(f"Missing presence at {source}/{node}/{key}")
            if not all(isinstance(v, str) for v in (key, child, typ, location, rule)):
                raise ValueError(f"Invalid field at {source}/{node}/{key}")
            counts[rule] += 1
            stack.append(child)
    if set(graph["edges"]) - visited or len(graph["roots"]) != meta["roots"]:
        raise ValueError(f"Unreachable nodes or missing roots in {source}")
    if dict(counts) != meta["dispositions"] or sum(counts.values()) != meta["edges"]:
        raise ValueError(f"Field register changed for {source}")
    return counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--require-complete", action="store_true")
    parser.add_argument("--paired-logs", nargs="+", type=Path, help="Check paired Gateway test logs against every executable direction")
    args = parser.parse_args()
    totals = Counter()
    print("snapshot roots edges restricted candidates unresolved")
    for source, meta in INDEX.items():
        counts = verify(source, meta)
        totals.update(counts)
        print(source, meta["roots"], meta["edges"], counts["restricted"],
              sum(v for k, v in counts.items() if k.startswith("Usage.tokens.")), counts["unresolved"])
    n = sum(meta["roots"] for meta in INDEX.values())
    if (len(INDEX), n, sum(totals.values())) != (10, 5461, 38178):
        raise ValueError("Pinned inventory mismatch")
    print(f"{n} roots, {sum(totals.values())} edges (audit only)")
    operations(args.require_complete, args.paired_logs)


def operations(complete, logs):
    spec = json.loads((ROOT.parent / "host-session-r2-request.schema.json").read_text())
    routes = json.loads((ROOT / "operations.json").read_text())
    inputs = {v["properties"]["op"]["const"]: list(v["properties"]["body"]["properties"])
              for v in spec["oneOf"]}
    if set(routes) != set(inputs) or set(routes) != set(spec["properties"]["op"]["enum"]):
        raise ValueError("Operation registry differs from the request schema")
    gateway = (ROOT.parents[2] / 'crates/gateway/src/transport/exchange.rs').read_text(encoding='utf8')
    features = gateway.split("fn features(", 1)[1].split("fn profile(", 1)[0]
    common, separate = features.split("if dsh {", 1)
    dsh, pi = separate.split("if !dsh {", 1)
    for host, segment in (("pi", pi), ("dsh", dsh)):
        enabled = {op for op in routes if f'"{op}"' in common + segment}
        declared = {op for op in routes if routes[op][host]}
        if enabled != declared:
            raise ValueError(f"Update the {host} operation index for {enabled ^ declared}")
    missing = []
    pending = []
    for op, route in routes.items():
        if route["input"] != inputs[op] or not route["output"]:
            raise ValueError(f"Invalid route contract for {op}")
        if not (route["dsh"] or route["pi"]):
            missing.append(op)
        for host in ("dsh", "pi"):
            if not route[host]:
                continue
            proof = route["evidence"].get(host, {})
            if not all(proof.get(k) for k in ("versions", "input", "output", "errors", "correlation", "effects", "run")):
                pending.append((op, host))
    print(f"{len(routes)-len(missing)}/{len(routes)} operations routed, {len(pending)} routed paths missing evidence entries")
    print("No route for " + ", ".join(missing))
    if logs:
        paired(routes, logs)
    if complete and (missing or pending):
        raise SystemExit("R2 rollout blocked by missing operation paths or evidence")


def paired(routes, logs):
    expected = {(host, INDEX[source]["version"]) for host, sources in
                (("pi", ("pi18", "pi110")), ("dsh", ("dsh3", "dsh5"))) for source in sources}
    seen = set()
    for path in logs:
        log = path.read_text(encoding="utf-8-sig")
        # One uncoloured Node spec or TAP run per file. A clean footer from
        # another run cannot vouch for a failed or skipped paired test.
        summary = {}
        for field in ("tests", "pass", "fail", "cancelled", "skipped", "todo"):
            counts = re.findall(rf"^(?:ℹ|#) {field} (\d+)$", log, re.M)
            if len(counts) != 1:
                raise ValueError(f"Expected one Node summary in {path.name} ({field})")
            summary[field] = int(counts[0])
        rows = re.findall(r"^(?:# )?R2 paths (pi|dsh) (\S+) (\S+)$", log, re.M)
        if not rows or len({host for host, _, _ in rows}) != len(rows):
            raise ValueError(f"Missing or duplicate paired coverage in {path.name}")
        if (summary["fail"] or summary["cancelled"] or summary["todo"]
                or summary["pass"] < len(rows)
                or summary["tests"] != summary["pass"] + summary["skipped"]):
            raise ValueError(f"Missing clean test summary in {path.name}")
        for host, version, paths in rows:
            target = "Pi" if host == "pi" else "DSH controller"
            title = f"R2 paired DSH requester to {target} through real Gateway"
            if not re.search(rf"^(?:✔ |ok \d+ - ){title}(?: \([^)]+\))?$", log, re.M):
                raise ValueError(f"No passing {host} paired test in {path.name}")
            want = {op for op, item in routes.items() if item[host]}
            got = set(paths.split(","))
            if want != got:
                raise ValueError(f"Missing or extra paths for {host} {version}: {want ^ got}")
            seen.add((host, version))
            print(f"Paired {host} {version} exercised {len(got)} paths")
    if seen != expected:
        raise ValueError(f"Unexpected or missing versions: {seen ^ expected}")


if __name__ == "__main__":
    main()
