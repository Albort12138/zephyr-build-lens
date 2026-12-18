# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Review ranges and content identities, independent of the presentation host."""

import hashlib
import json
import re
import shlex
import subprocess
from datetime import UTC, datetime

from .build_commands import compile_arguments, make_dependencies, ninja_dependencies
from pathlib import Path

from . import __version__

VERSION = __version__
SCHEMA = "zephyr-device-preview/1"


def now():
    return datetime.now(UTC).isoformat()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def fingerprint(path):
    try:
        return digest(Path(path).read_bytes())
    except (OSError, IsADirectoryError):
        return None


def run(args, cwd=None, check=True):
    result = subprocess.run(args, cwd=cwd, capture_output=True, check=False)
    if check and result.returncode != 0:
        raise ValueError(
            result.stderr.decode(errors="replace").strip() or f"Command failed: {args}"
        )
    return result


def git(repo, *args, check=True):
    return run(["git", "--no-optional-locks", "-C", str(repo), *args], check=check)


def revision(repo, name):
    return git(repo, "rev-parse", "--verify", name + "^{commit}").stdout.decode().strip()


def read_cache(build):
    result = {}
    for line in (build / "CMakeCache.txt").read_text(encoding="utf-8").splitlines():
        match = re.match(r"([^/#][^:]*):[^=]*=(.*)", line)
        if match:
            result[match[1]] = match[2]
    return result


def parse_patch(patch):
    """Preserve both sides' hunk ranges, including deletions and renames."""
    files = []
    current = None
    for line in patch.splitlines():
        if line.startswith("diff --git "):
            names = shlex.split(line)
            old = names[2].removeprefix("a/") if len(names) == 4 else None
            new = names[3].removeprefix("b/") if len(names) == 4 else None
            for path in (old, new):
                if path and (Path(path).is_absolute() or ".." in Path(path).parts):
                    raise ValueError("Patch paths must stay inside the source workspace")
            current = {"old_path": old, "path": new, "hunks": []}
            files.append(current)
        elif line.startswith(("--- ", "+++ ")) and current is not None:
            path = line[4:].split("\t", 1)[0]
            if path.startswith('"'):
                raise ValueError("Quoted patch filenames are unsupported in v1")
            path = None if path == "/dev/null" else path.removeprefix("a/").removeprefix("b/")
            if path is not None and (Path(path).is_absolute() or ".." in Path(path).parts):
                raise ValueError("Patch paths must stay inside the source workspace")
            current["old_path" if line.startswith("---") else "path"] = path
        elif line.startswith("@@ ") and current is not None:
            match = re.match(r"@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)", line)
            if match:
                old, old_count, new, count, context = match.groups()
                current["hunks"].append(
                    {
                        "old_start": int(old),
                        "old_count": int(old_count or 1),
                        "start": int(new),
                        "count": int(count or 1),
                        "context": context.strip(),
                    }
                )
    for item in files:
        item["path"] = item["path"] or item["old_path"]
    # Binary-only / mode-only changes still have a file entry, supplied by git below.
    return files


# Resolve comparison endpoints once and save their identities plus exact patch bytes.
# Staged/index/commit targets are checked against current workspace content separately;
# a selected diff range is not automatically the source that produced the ELF.
def review_range(repo, scope, base=None, target=None, patch_path=None):
    if patch_path and scope != "patch":
        raise ValueError("--patch requires patch scope")
    if base and scope not in ("branch", "patch"):
        raise ValueError("--base is only valid for branch or patch scope")
    if target and scope not in ("commit", "branch"):
        raise ValueError("--target is only valid for commit or branch scope")
    head = revision(repo, "HEAD")
    baseline = None
    endpoint = None
    common = ["--no-ext-diff", "--no-textconv", "--no-renames", "--unified=3"]
    if scope == "patch":
        if patch_path is None:
            raise ValueError("--patch is required for patch scope")
        patch = Path(patch_path).read_text(encoding="utf-8")
        baseline = revision(repo, base) if base else None
    else:
        if scope == "uncommitted":
            baseline, args = head, ["HEAD"]
        elif scope == "unstaged":
            baseline, args = (
                "index-sha256:" + digest(git(repo, "ls-files", "--stage", "-z").stdout),
                [],
            )
        elif scope == "staged":
            baseline, endpoint, args = head, "index", ["--cached", "HEAD"]
        elif scope == "commit":
            endpoint = revision(repo, target or "HEAD")
            parent = git(repo, "rev-parse", endpoint + "^", check=False)
            baseline = (
                parent.stdout.decode().strip()
                if parent.returncode == 0
                else git(repo, "hash-object", "-t", "tree", "--stdin").stdout.decode().strip()
            )
            args = [baseline, endpoint]
        elif scope == "branch":
            if base is None:
                raise ValueError("--base is required for branch scope (merge-base semantics)")
            endpoint = revision(repo, target or "HEAD")
            baseline = (
                git(repo, "merge-base", revision(repo, base), endpoint).stdout.decode().strip()
            )
            args = [baseline, endpoint]
        else:
            raise ValueError(f"Unsupported review scope: {scope}")
        patch = git(repo, "diff", *common, *args).stdout.decode(errors="replace")
        if scope == "uncommitted":
            # git diff HEAD excludes untracked files, so add their new-file patches
            # explicitly. This broadens review scope, not proven build participation.
            for name in git(repo, "ls-files", "--others", "--exclude-standard", "-z").stdout.split(
                b"\0"
            ):
                if name:
                    path = name.decode()
                    body = git(
                        repo, "diff", "--no-index", *common, "--", "/dev/null", path, check=False
                    )
                    patch += body.stdout.decode(errors="replace")
    files = parse_patch(patch)
    if any(f["path"] is None for f in files):
        raise ValueError(
            "Binary/mode-only patches need text file headers in v1; use an explicit text patch"
        )
    matches = []
    for item in files:
        path = item["path"]
        actual = fingerprint(repo / path)
        if endpoint:
            ref = ":" + path if endpoint == "index" else endpoint + ":" + path
            blob = git(repo, "show", ref, check=False)
            expected = digest(blob.stdout) if blob.returncode == 0 else None
            matches.append(
                {
                    "path": path,
                    "expected": expected,
                    "workspace": actual,
                    "matches": expected == actual,
                }
            )
    return {
        "scope": scope,
        "baseline": baseline,
        "target": endpoint or "workspace",
        "requested_base": base,
        "patch_sha256": digest(patch.encode()),
        "files": files,
        "workspace_match": "unverified_patch"
        if scope == "patch"
        else (
            "mismatch" if any(not m["matches"] for m in matches) else "matches_observed_workspace"
        ),
        "target_checks": matches,
        "patch_postimage_check": (
            "context_matches_only"
            if git(
                repo, "apply", "--reverse", "--check", str(Path(patch_path).resolve()), check=False
            ).returncode
            == 0
            else "mismatch_or_inapplicable"
        )
        if scope == "patch"
        else None,
        "patch": patch,
    }


# Hash observed compile dependencies, configuration inputs and requested review files.
# Missing metadata and negative include lookups remain coverage limitations. This is
# an observation of build inputs, not a complete dependency solver or hermetic proof.
def input_manifest(build, repo, review=None):
    """Observe compiler dependencies and config inputs without invoking a build."""
    build, repo = Path(build).resolve(), Path(repo).resolve()
    paths = set()
    missing = []
    cache = read_cache(build)
    app = Path(cache.get("APPLICATION_SOURCE_DIR", str(build)))

    def dependency(name):
        path = Path(name)
        if path.is_absolute():
            paths.add(str(path.resolve()))
            return
        candidates = {
            str((root / path).resolve()) for root in (build, app, repo) if (root / path).is_file()
        }
        if len(candidates) == 1:
            paths.update(candidates)
        else:
            missing.append(f"Unresolved relative dependency: {name}")

    dts_deps = build / "zephyr/zephyr.dts.d"
    if dts_deps.exists():
        paths.add(str(dts_deps))
        contents = dts_deps.read_text(encoding="utf-8").replace("\\\n", " ")
        for name in make_dependencies(contents):
            dependency(name)
    else:
        missing.append("zephyr.dts.d")
    for name in ("zephyr/kconfig/sources.txt", "zephyr/dts_bindings_used.txt"):
        metadata = build / name
        if metadata.exists():
            paths.add(str(metadata))
            for line in metadata.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    dependency(line.strip())
        else:
            missing.append(name)
    for key in (
        "CONF_FILE",
        "EXTRA_CONF_FILE",
        "OVERLAY_CONFIG",
        "DTC_OVERLAY_FILE",
        "EXTRA_DTC_OVERLAY_FILE",
    ):
        for name in cache.get(key, "").split(";"):
            if name.strip():
                dependency(name.strip())
    commands_path = build / "compile_commands.json"
    if commands_path.exists():
        for command in json.loads(commands_path.read_text(encoding="utf-8")):
            paths.add(str((Path(command["directory"]) / command["file"]).resolve()))
            compile_arguments(command, response_paths=paths)
    else:
        missing.append("compile_commands.json")
    if (build / "build.ninja").exists():
        deps = run(["ninja", "-C", str(build), "-t", "deps"], check=False)
        if deps.returncode == 0:
            for line in deps.stdout.decode(errors="replace").splitlines():
                if line.startswith("    "):
                    paths.add(str((build / line.strip()).resolve()))
        else:
            missing.append("ninja dependency database")
    else:
        missing.append("build.ninja")
    # CMake configuration dependencies include DTS, overlays, Kconfig, west metadata.
    ninja = build / "build.ninja"
    if ninja.exists():
        for line in ninja.read_text(encoding="utf-8").splitlines():
            if line.startswith("build build.ninja:"):
                for token in ninja_dependencies(line):
                    paths.add(str((build / token).resolve()))
    paths.update(
        str(build / p)
        for p in (
            "CMakeCache.txt",
            "compile_commands.json",
            "build.ninja",
            "zephyr/.config",
            "zephyr/zephyr.dts",
            "zephyr/zephyr.dts.pre",
            "zephyr/include/generated/zephyr/devicetree_generated.h",
        )
        if (build / p).exists()
    )
    # Optional generated source is an input to the preview, not a new receipt
    # artifact. Record absence too so later creation invalidates the snapshot.
    paths.add(str(build / "zephyr/device_deps.c"))
    build_inputs = sorted(paths)
    if review:
        paths.update(str(repo / f["path"]) for f in review["files"])
    observed = {path: fingerprint(path) for path in sorted(paths)}
    return {
        "files": observed,
        "build_input_paths": build_inputs,
        "sha256": digest(json.dumps(observed, sort_keys=True).encode()),
        "coverage": "compiler dependency database + compile sources + CMake inputs + review paths",
        "limitations": missing
        + ["Negative include lookups and files absent from dependency metadata are not covered"],
    }


# Record revision/status for source and discovered external repositories together
# with content hashes. A dirty build cannot be identified by commit SHA alone.
def source_identity(repo, manifest):
    roots = {repo}
    for path in manifest["files"]:
        if not Path(path).is_relative_to(repo):
            candidate = Path(path).parent
            # Avoid thousands of git processes; discover nearest repository markers directly.
            for parent in (candidate, *candidate.parents):
                if (parent / ".git").exists():
                    roots.add(parent)
                    break
    modules = []
    for root in sorted(roots):
        result = git(root, "rev-parse", "HEAD", check=False)
        if result.returncode == 0:
            status = git(root, "status", "--porcelain=v1", "-uno").stdout.decode(errors="replace")
            modules.append(
                {
                    "workspace": str(root),
                    "revision": result.stdout.decode().strip(),
                    "status": status,
                }
            )
    return {
        "workspace": str(repo),
        "revision": revision(repo, "HEAD"),
        "repositories": modules,
        "observed_content_sha256": manifest["sha256"],
    }


# Recompute saved content identities and the selected live review range. Unchanged
# since extraction is a freshness statement; it does not retroactively verify a legacy
# ELF. Build-graph attempt state is reported as a separate dimension.
def verify(snapshot):
    changes = [
        path for path, value in snapshot["inputs"]["files"].items() if fingerprint(path) != value
    ]
    artifacts = [
        path for path, value in snapshot["build"]["artifacts"].items() if fingerprint(path) != value
    ]
    review_changed = False
    review = snapshot.get("review")
    if review and review["scope"] != "patch":
        repo = Path(snapshot["source"]["workspace"])
        try:
            current = review_range(
                repo,
                review["scope"],
                review.get("requested_base"),
                None if review["target"] in ("workspace", "index") else review["target"],
            )
            review_changed = (
                current["patch_sha256"] != review["patch_sha256"]
                or current["baseline"] != review["baseline"]
            )
        except ValueError:
            review_changed = True
    graph_status = (snapshot["build"].get("receipt") or {}).get("status_path")
    graph_state = None
    if graph_status:
        try:
            graph_state = json.loads(Path(graph_status).read_text(encoding="utf-8")).get("state")
        except (OSError, ValueError):
            graph_state = "unavailable"
    return {
        "build_graph_state": graph_state,
        "status": "stale"
        if changes or artifacts or review_changed
        else "unchanged_since_extraction",
        "review_changed": review_changed,
        "changed_inputs": changes,
        "changed_artifacts": artifacts,
        "build_source_correspondence": snapshot["build"]["source_correspondence"],
        "checked_at": now(),
    }


# Write beside the destination, then rename, so readers do not observe partial JSON.
# This gives a single-file publication step; callers still own multi-file/index locking.
def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, indent=2, ensure_ascii=False, allow_nan=False) + "\n",
                         encoding="utf-8")
    temporary.replace(path)


BUILD_DETAILS = (
    "Python3_EXECUTABLE",
    "_Python3_EXECUTABLE",
    "PYTHON_EXECUTABLE",
    "APPLICATION_SOURCE_DIR",
    "CMAKE_HOME_DIRECTORY",
    "BOARD",
    "CACHED_BOARD",
    "BOARD_QUALIFIERS",
    "ZEPHYR_TOOLCHAIN_VARIANT",
    "ZEPHYR_SDK_INSTALL_DIR",
    "CMAKE_C_COMPILER",
    "CMAKE_BUILD_TYPE",
    "CMAKE_GENERATOR",
    "SYSBUILD",
    "DOMAIN",
)


def preview_identity(snapshot):
    """Keep recorded metadata separate from hash-checked legacy-cache supplementation."""
    build = dict(snapshot["build"])
    details = build.get("configuration", {})
    origin = "saved_in_snapshot" if details else "unavailable"
    if not details and build.get("directory"):
        cache = Path(build["directory"]) / "CMakeCache.txt"
        recorded = snapshot.get("inputs", {}).get("files", {}).get(str(cache))
        if recorded is not None and fingerprint(cache) == recorded:
            try:
                values = read_cache(cache.parent)
                details = {key: values[key] for key in BUILD_DETAILS if key in values}
                origin = "legacy_cache_matches_saved_content_hash"
            except OSError:
                pass
    return {
        "snapshot_created_at": snapshot.get("created_at"),
        "snapshot_tool": snapshot.get("tool"),
        "source": snapshot.get("source"),
        "review": snapshot.get("review"),
        "application": details.get("APPLICATION_SOURCE_DIR") or details.get("CMAKE_HOME_DIRECTORY"),
        "configuration": details,
        "configuration_origin": origin,
        "build_started_at": (build.get("receipt") or {}).get("started_at"),
        "build_finished_at": (build.get("receipt") or {}).get("finished_at"),
        "build_command": (build.get("receipt") or {}).get("command"),
    }
