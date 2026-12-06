# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Upload a verified distribution, resuming existing GitHub Releases without overwrites."""

import argparse
import json
import subprocess
from pathlib import Path
from urllib.parse import quote

from release import ROOT, sha, verify


def gh(*args, missing_ok=False):
    result = subprocess.run(["gh", *args], capture_output=True, check=False)
    if result.returncode:
        message = result.stderr.decode(errors="replace").strip()
        # Authentication and network errors must never be mistaken for an absent release.
        if missing_ok and "(HTTP 404)" in message:
            return None
        raise ValueError(message or f"gh exited with status {result.returncode}")
    return result.stdout


def publish(directory, info, dry_run=False):
    repository, tag = info["repository"], info["ref"].removeprefix("refs/tags/")
    remote_commit = gh("api", f"repos/{repository}/commits/{quote(tag, safe='')}",
                       "--jq", ".sha").decode().strip()
    if remote_commit != info["commit"]:
        raise ValueError("Remote release tag differs from distribution commit")
    endpoint = f"repos/{repository}/releases/tags/{quote(tag, safe='')}"
    raw = gh("api", endpoint, missing_ok=True)
    release = json.loads(raw) if raw is not None else None
    files = sorted(path for path in directory.rglob("*") if path.is_file())
    if len({path.name for path in files}) != len(files):
        raise ValueError("GitHub Release asset names must be unique")
    if release is not None and release["tag_name"] != tag:
        raise ValueError("GitHub Release tag differs from distribution")
    existing = {asset["name"]: asset for asset in release["assets"]} if release else {}
    pending, unchanged = [], []
    # Check every existing asset before uploading anything. Never use --clobber.
    for path in files:
        asset = existing.get(path.name)
        if asset is None:
            pending.append(path)
            continue
        digest = asset.get("digest")
        if not digest:
            data = gh("api", f"repos/{repository}/releases/assets/{asset['id']}",
                      "--header", "Accept: application/octet-stream")
            digest = "sha256:" + sha(data)
        if asset["state"] != "uploaded" or digest != "sha256:" + sha(path.read_bytes()):
            raise ValueError("Existing GitHub Release asset differs: " + path.name)
        unchanged.append(path.name)
    if pending and release and release.get("immutable"):
        raise ValueError("Existing GitHub Release is immutable; cannot add missing assets")
    if not dry_run:
        if release is None:
            # gh uploads these assets to a draft before publishing and locking it.
            gh("release", "create", tag, *(str(path) for path in pending),
               "--repo", repository, "--verify-tag", "--title",
               "Zephyr Build Lens " + info["version"], "--generate-notes")
        else:
            for path in pending:
                gh("release", "upload", tag, str(path), "--repo", repository)
    return {"tag": tag, "dry_run": dry_run, "create_release": release is None,
            "assets_to_upload": [path.name for path in pending], "unchanged_assets": unchanged}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--publisher", required=True)
    parser.add_argument("--repository", required=True)
    parser.add_argument("--ref", required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--dry-run", action="store_true", help="Verify and inspect; do not upload")
    args = parser.parse_args()
    try:
        directory = args.directory.resolve()
        info = verify(args.root.resolve(), directory, args.publisher, args.repository,
                      args.ref, args.commit)
        print(json.dumps(publish(directory, info, args.dry_run), indent=2))
    except (OSError, ValueError, KeyError) as error:
        parser.exit(1, f"Build Lens GitHub Release: {error}\n")


if __name__ == "__main__":
    main()
