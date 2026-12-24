"""Verify same-pose proof and recompute the historical strict presentation audit."""
import argparse
import json
from pathlib import Path
import score


def proof(path):
    value = json.loads(path.read_text())
    panes = value["proofTwo"]
    assert len(panes) == value["windowCount"]
    count = 0
    for pane in panes:
        cand, ref = pane["candidate"], pane["ref"]
        assert len(cand) == len(ref) == 8 and not pane["wrong"]
        assert len({c["sha"] for c in cand}) == 8
        for c, r in zip(cand, ref):
            assert c["pose"] == r["pose"]
            assert c["inkCamera"] == r["inkCamera"]
            assert c["sha"] == r["sha"]
            assert c["dpr"] == r["dpr"] == 2
            assert c["usesGPU"] and not r["usesGPU"]
            assert c["directMode"] == "guarded" and c["directCapability"] == "witness pass"
            assert c["fusedProducer"] and c["arithmetic"] == "dominance-guarded-v1"
            count += 1
    print(f"{path.name}: {count}/{count} exact RGBA witnesses (not presentation timing)")


def summary(data):
    for v in data["views"]:
        print(
            f"  pane {v['view']}: {v['input']['trustedDelivered']}/288 trusted, "
            f"{v['upperBoundFreshTimestamps']}/288 upper-bound fresh feedback, "
            f"{v['observedFreshUpperBoundIntervalsMs']['p95']} ms p95; "
            f"{data['result']}"
        )


def recorded(directory):
    expected = {
        "eager": {"control": [24.999, 25.0], "candidate": [16.667, 16.667]},
        "compound-quiet": {"control": [16.667, 16.667], "candidate": [16.667, 16.667]},
    }
    for name, arms in expected.items():
        proof(directory / f"{name}-proof.json")
        for arm, expected_p95 in arms.items():
            actual = score.audit(directory / f"{name}-{arm}.json", directory / f"{name}-control.json")
            saved = json.loads((directory / f"{name}-{arm}.audit.json").read_text())
            # Paths differ from the publication working directory. Every
            # underlying check and presentation metric must reproduce.
            assert actual["views"] == saved["views"]
            assert actual["result"] == saved["result"] == "FAIL_NECESSARY_GATES"
            assert [v["observedFreshUpperBoundIntervalsMs"]["p95"] for v in actual["views"]] == expected_p95
            print(f"{name}/{arm}:")
            summary(actual)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("operation", choices=["proof", "summary", "recorded"])
    p.add_argument("paths", nargs="*", type=Path)
    args = p.parse_args()
    if args.operation == "proof":
        proof(args.paths[0])
    elif args.operation == "summary":
        for path in args.paths:
            print(path.name)
            summary(json.loads(path.read_text()))
    else:
        recorded(args.paths[0] if args.paths else Path(__file__).parent / "results")
