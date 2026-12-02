"""Validate the public snapshot body received by the browser HTTPX probe."""

import argparse
from datetime import datetime
import json
import sys

from collect_sources import validate_report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--at-collection", action="store_true")
    args = parser.parse_args()
    snapshot = json.load(sys.stdin.buffer)
    now = datetime.fromisoformat(snapshot["generated_at"]) if args.at_collection else None
    summary = validate_report(snapshot, now=now, allow_carry_forward=True)

    # The collector has validated the original timestamp of every healthy row.
    records = snapshot["sources"].values()
    healthy = [row for row in records if row["status"] == "ok"]
    fallback = (snapshot.get("publication") or {}).get("mode") == "push-carry-forward"
    print(json.dumps({
        "public_only": snapshot["public_only"], "sources": summary["sources"],
        "healthy": summary["ok"], "fresh": summary["fresh_ok"],
        "eligible": summary["ok"] if fallback else summary["fresh_ok"], "fallback": fallback,
        "carried_forward": summary["carried_forward"], "retained_only": summary.get("retained_only", []),
        "kinds": sorted({row["kind"] for row in records}),
        "healthy_kinds": sorted({row["kind"] for row in healthy}),
        "sections": sorted({row["section"] for row in records}),
        "healthy_sections": sorted({row["section"] for row in healthy}),
    }))


if __name__ == "__main__":
    main()
