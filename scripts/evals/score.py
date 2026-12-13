#!/usr/bin/env python3
"""Score eval reports, or the recorded results, as one table of setups.

  score.py --record RUN evals/runs/RUN/*.jsonl   append the run to evals/results.tsv and print it
  score.py [RUN_PREFIX ...]                      print evals/results.tsv: the latest run of each
                                                 setup, or every run matching a prefix

A row per scenario holds its pass count; the ALL row holds the setup's latency
over every turn and the model's mean cost per turn (the judge is not counted).
"""
import csv
import json
import os
import statistics
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
RESULTS = os.path.join(ROOT, "evals", "results.tsv")
FIELDS = ["run", "setup", "model", "effort", "experience", "scenario", "passes", "valid", "voids",
          "median_s", "p90_s", "turns", "cost_usd_per_turn"]


def effort(setup):
    for line in open(os.path.join(ROOT, "evals", "models.tsv")):
        cells = line.rstrip("\n").split("\t")
        if cells[0] == setup:
            return cells[3]
    return ""


def latency(turns):
    ms = sorted(t["turn_ms"] for t in turns)
    costs = [t.get("cost_usd") for t in turns]
    known = [c for c in costs if c is not None]
    return {
        "median_s": f"{statistics.median(ms) / 1000:.1f}" if ms else "",
        "p90_s": f"{ms[max(int(len(ms) * 0.9) - 1, 0)] / 1000:.1f}" if ms else "",
        "turns": len(ms),
        # A turn without a reported cost leaves the mean unknown rather than low.
        "cost_usd_per_turn": f"{statistics.mean(known):.5f}" if known and len(known) == len(costs) else "",
    }


def rows_from_reports(run, paths):
    rows = []
    for path in paths:
        setup = os.path.basename(path).removesuffix(".jsonl")
        reports = [json.loads(line) for line in open(path) if line.strip()]
        if not reports:
            continue
        base = {"run": run, "setup": setup, "model": reports[0]["model"], "effort": effort(setup),
                "experience": reports[0]["experience"]}
        for r in reports:
            rows.append({**base, "scenario": r["scenario"], "passes": r["passes"], "valid": r["valid"],
                         "voids": r["voids"], **latency(r["timings"])})
        every = [t for r in reports for t in r["timings"]]
        rows.append({**base, "scenario": "ALL", "passes": sum(r["passes"] for r in reports),
                     "valid": sum(r["valid"] for r in reports), "voids": sum(r["voids"] for r in reports),
                     **latency(every)})
    return rows


def show(rows):
    columns = sorted({(r["run"], r["setup"]) for r in rows})
    cell = {(r["run"], r["setup"], r["scenario"]): r for r in rows}
    scenarios = sorted({r["scenario"] for r in rows} - {"ALL"})
    print("scenario".ljust(40) + "".join(setup[:16].rjust(17) for _, setup in columns))
    for s in scenarios:
        print(s[:39].ljust(40) + "".join(
            (f"{cell[(run, setup, s)]['passes']}/{cell[(run, setup, s)]['valid']}" if (run, setup, s) in cell else "-").rjust(17)
            for run, setup in columns))
    print()
    for run, setup in columns:
        a = cell.get((run, setup, "ALL"))
        if a:
            passes, valid = int(a["passes"]), int(a["valid"])
            cost = f"${float(a['cost_usd_per_turn']):.4f}/turn" if a["cost_usd_per_turn"] else "cost unknown"
            print(f"{setup} ({run}): {passes}/{valid} passed ({100 * passes / max(valid, 1):.0f}%), {a['voids']} void; "
                  f"median {a['median_s']}s, p90 {a['p90_s']}s; {cost}")


if __name__ == "__main__":
    args = sys.argv[1:]
    if args[:1] == ["--record"]:
        rows = rows_from_reports(args[1], args[2:])
        new = not os.path.exists(RESULTS)
        with open(RESULTS, "a", newline="") as f:
            writer = csv.DictWriter(f, FIELDS, delimiter="\t")
            if new:
                writer.writeheader()
            writer.writerows(rows)
        show(rows)
    else:
        rows = list(csv.DictReader(open(RESULTS), delimiter="\t"))
        if args:
            rows = [r for r in rows if any(r["run"].startswith(p) for p in args)]
        else:
            latest = {}
            for r in rows:
                latest[r["setup"]] = max(latest.get(r["setup"], ""), r["run"])
            rows = [r for r in rows if r["run"] == latest[r["setup"]]]
        show(rows)
