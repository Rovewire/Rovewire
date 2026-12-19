"""Verify every pinned R3 field graph. Run with --require-complete to gate rollout."""
from schema import OPS, documents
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
    parser.add_argument("--require-r3-core", action="store_true")
    args = parser.parse_args()
    totals = Counter()
    print("snapshot roots edges restricted candidates unresolved")
    for source, meta in INDEX.items():
        counts = verify(source, meta)
        totals.update(counts)
        print(source, meta["roots"], meta["edges"], counts["restricted"],
              sum(v for k, v in counts.items() if k.startswith("Usage.tokens.")), counts["unresolved"])
    n = sum(meta["roots"] for meta in INDEX.values())
    expected = json.loads((ROOT / "inventory.json").read_text())
    actual = {k: [v["version"], v["roots"], v["edges"], v["source_snapshot_digest"]]
              for k, v in INDEX.items()}
    if actual != expected:
        raise ValueError("Pinned inventory mismatch")
    print(f"{n} roots, {sum(totals.values())} edges (audit only)")
    for path, expected in documents():
        if json.loads(path.read_text()) != expected:
            raise ValueError(f"Schema drift in {path.name}")
    from fixtures import examples
    if json.loads((ROOT / "contract-fixtures.json").read_text()) != list(examples()):
        raise ValueError("Stale cross-language vector corpus")
    if len(OPS) != 51 or {k for k in OPS if OPS[k]["kind"] == "P"} != {"history.revert", "workspace.restore"}:
        raise ValueError("Unexpected operation set")
    required = {(op, h) for op, row in OPS.items() for h, v in row["hosts"].items() if v in ("1", "S")}
    missing = [op for op, row in OPS.items() if not any(v != "0" for v in row["hosts"].values())]
    print(f"{len(OPS)} contracts, {len(required)} required directions, deferred: {missing}")
    if args.paired_logs:
        paired(OPS, args.paired_logs)
    elif args.require_r3_core or args.require_complete:
        raise SystemExit("Missing paired Gateway evidence")
    if args.require_complete and (missing or totals["unresolved"]):
        raise SystemExit("Unimplemented operations or unresolved field dispositions")


def paired(routes, logs):
    expected = {(host, INDEX[source]["version"]) for host, sources in
                (("pi", ("pi18", "pi110")), ("dsh", ("dsh3", "dsh5")),
                 ("codex", ("codex179",))) for source in sources}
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
        rows = re.findall(r"^(?:# )?R3 paths (pi|dsh|codex) (\S+) (\S+)$", log, re.M)
        if not rows or len({host for host, _, _ in rows}) != len(rows):
            raise ValueError(f"Missing or duplicate paired coverage in {path.name}")
        if (summary["skipped"] or summary["fail"] or summary["cancelled"] or summary["todo"]
                or summary["pass"] < len(rows)
                or summary["tests"] != summary["pass"] + summary["skipped"]):
            raise ValueError(f"Missing clean test summary in {path.name}")
        for host, version, paths in rows:
            target = {"pi": "Pi", "dsh": "DSH controller", "codex": "Codex"}[host]
            title = f"R3 paired requester to {target} through real Gateway"
            if not re.search(rf"^(?:✔ |ok \d+ - ){title}(?: \([^)]+\))?$", log, re.M):
                raise ValueError(f"No passing {host} paired test in {path.name}")
            want = {op for op, item in routes.items() if item["hosts"][host] in ("1", "S")}
            got = set(paths.split(","))
            if want != got:
                raise ValueError(f"Missing or extra paths for {host} {version}: {want ^ got}")
            if (host, version) in seen:
                raise ValueError("Duplicate paired version")
            effects = re.findall(rf"^(?:# )?R3 evidence {host} (\S+) (\S+) (\S+)$", log, re.M)
            observed = {op for op, correlation, effect in effects
                        if correlation == "matched" and effect in ("read", "admitted", "applied")}
            if observed != want:
                raise ValueError(f"Missing correlated effects for {host}: {want ^ observed}")
            seen.add((host, version))
            print(f"Paired {host} {version} exercised {len(got)} paths")
    if seen != expected:
        raise ValueError(f"Unexpected or missing versions: {seen ^ expected}")


if __name__ == "__main__":
    main()
