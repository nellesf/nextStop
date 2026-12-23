#!/usr/bin/env python3
"""Replay public nextStop scenarios in an isolated hosted XCTest build."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import tempfile
import uuid

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
FIXTURE = HERE / "ProfileRepositoryTests.swift"
CASES = json.loads((HERE / "scenarios.json").read_text())
BASE = ("A8Preferred", "A8McDonalds")
TEST = "ProfileRepositoryTests/testHistoricalSearches"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def build(work, destination, env):
    # Archive all iOS targets together, so no SwiftPM path points at the working tree.
    revision = git("rev-parse", "HEAD")
    with (work / "ios.tar").open("wb") as archive:
        subprocess.run(["git", "archive", revision, "ios"], cwd=ROOT, stdout=archive, check=True)
    subprocess.run(["tar", "-xf", "ios.tar"], cwd=work, check=True)
    shutil.copyfile(FIXTURE, work / "ios/NextStopAppTests" / FIXTURE.name)
    (work / "inputs.json").write_text(json.dumps({
        "commit": revision, "ios": git("rev-parse", revision + ":ios"),
        "fixture": hashlib.sha256(FIXTURE.read_bytes()).hexdigest(),
        "cases": hashlib.sha256((HERE / "scenarios.json").read_bytes()).hexdigest(),
        "destination": destination,
        "xcode": subprocess.check_output(["xcodebuild", "-version"], text=True).strip(),
    }, indent=2))
    with (work / "build.log").open("w") as log:
        subprocess.run([
            "xcodebuild", "-project", "ios/NextStop.xcodeproj", "-scheme", "NextStop-Staging",
            "-destination", destination, "-derivedDataPath", str(work / "derived"),
            "-skipPackageUpdates", "-disableAutomaticPackageResolution",
            "-parallel-testing-enabled", "NO", "-only-testing:NextStopAppTests/" + TEST,
            "CODE_SIGNING_ALLOWED=NO", "build-for-testing",
        ], cwd=work, env=env, stdout=log, stderr=subprocess.STDOUT, check=True)
    return work / "derived/Build/Products"


def plan(products, selected, live):
    original, = products.glob("NextStop-Staging_*.xctestrun")
    bundle = plistlib.loads(original.read_bytes())
    suite = bundle["NextStopAppTests"]
    env = suite["EnvironmentVariables"]
    if env.get("NEXTSTOP_BACKEND_ENVIRONMENT") != "staging":
        raise RuntimeError("The test suite must use the Staging preset")
    env["NEXTSTOP_STAGING_HOSTING"] = "cloud-run"
    env["NEXTSTOP_SCENARIOS"] = json.dumps([dict(name=n, **CASES[n]) for n in selected])
    env["NEXTSTOP_LIVE_TEST"] = "staging" if live else "offline"
    suite["OnlyTestIdentifiers"] = [TEST]
    suite["TestLanguage"] = "de"
    suite["TestRegion"] = "DE"
    path = products / "Historical.xctestrun"
    path.write_bytes(plistlib.dumps({
        k: v for k, v in bundle.items() if k in ("NextStopAppTests", "__xctestrun_metadata__")
    }))
    return path


def record(work, destination, path, env):
    """Persist each complete result as soon as the live view is stable."""
    journey = {}
    evidence = work / "journey.json"
    parks = []
    with (work / "test.log").open("w") as log, subprocess.Popen([
        "xcodebuild", "-xctestrun", str(path), "-destination", destination,
        "-parallel-testing-enabled", "NO", "-resultBundlePath", str(work / "results.xcresult"),
        "test-without-building",
    ], cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, errors="replace") as process:
        for line in process.stdout:
            log.write(line)
            log.flush()
            if not line.startswith("HISTORY "):
                continue
            _, name, event, *detail = line.strip().split(" ", 3)
            if event == "START":
                parks = []
                print("Starting", name, flush=True)
            elif event == "PARK":
                parks.append(json.loads(detail[0]))
            elif event == "END":
                summary = json.loads(detail[0])
                if name in journey or len(parks) != summary["rows"]:
                    raise ValueError(f"Duplicate or incomplete evidence for {name}")
                journey[name] = dict(parks=parks, **summary)
                pending = evidence.with_suffix(".partial")
                pending.write_text(json.dumps(journey, ensure_ascii=False, indent=2) + "\n")
                pending.replace(evidence)
                shown = sum(row["shown"] for row in parks)
                registered = sum(op["registered"] for row in parks for op in row["ops"])
                print(name, len(parks), "stops,", shown, "shown,", registered, "in candidate replies,",
                      summary["searchRequests"], "search requests,", summary["searchMs"], "ms", flush=True)
        return process.wait(), journey


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--simulator", required=True, type=uuid.UUID, help="Local iOS Simulator UDID")
    parser.add_argument("--live", action="store_true", help="Use real Staging and MapKit without occupancy reads")
    options = parser.add_mutually_exclusive_group()
    options.add_argument("--also", nargs="+", choices=list(CASES), default=[])
    options.add_argument("--all", action="store_true", help="Run the full historical set serially")
    args = parser.parse_args()
    selected = list(dict.fromkeys([*BASE, *(CASES if args.all or not args.live else args.also)]))
    destination = "platform=iOS Simulator,id=" + str(args.simulator).upper()
    env = {k: v for k, v in os.environ.items() if not k.startswith("NEXTSTOP_")}
    os.umask(0o077)
    work = Path(tempfile.mkdtemp(prefix="nextstop-history-")).resolve()
    print("Artifacts", work, flush=True)
    products = build(work, destination, env)
    path = plan(products, selected, args.live)
    code, journey = record(work, destination, path, env)
    if args.live and journey:
        audit = subprocess.run([
            "node", "--import", "tsx", "tests/historical-run.ts", "--static", str(work / "journey.json"),
            *([] if args.all else ["--only", *selected]),
        ], cwd=ROOT / "backend", env=env)
        code = code or audit.returncode
    if args.live and list(journey) != selected:
        raise SystemExit("Some requested scenarios were skipped or interrupted. Inspect test.log.")
    if not args.live and code == 0:
        if f"Validated {len(selected)} scenarios offline" not in (work / "test.log").read_text():
            raise SystemExit("Missing simulator validation. Inspect test.log.")
        print("Offline simulator validation only. No live search.")
    raise SystemExit(code)


if __name__ == "__main__":
    main()
