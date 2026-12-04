# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Workspace registration and build-graph snapshot lifecycle; no shell interception."""

import argparse
import contextlib
import importlib.util
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path

# The extension and the installed CMake runtime invoke this file directly.
# Package imports also support normal `python -m` and console-script entry points.
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    __package__ = "zephyr_build_lens"

from .evidence import (
    SCHEMA,
    VERSION,
    atomic_json,
    digest,
    fingerprint,
    input_manifest,
    now,
    read_cache,
    review_range,
    verify,
)


def load(path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


@contextlib.contextmanager
# Serialize workspace registration/index writers using an exclusive lock file.
# Do not delete an existing lock automatically: another build may own it. A timeout
# exposes an interrupted/busy workspace instead of risking a lost update.
def locked(directory):
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    lock = directory / ".lock"
    deadline = time.monotonic() + 10
    while True:
        try:
            fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            break
        except FileExistsError:
            if time.monotonic() >= deadline:
                raise ValueError(f"Build Lens is busy, or interrupted: inspect {lock}") from None
            time.sleep(0.05)
    try:
        os.close(fd)
        yield
    finally:
        lock.unlink()


def merged_modules(value, module=None, remove=()):
    removed = {str(Path(p).resolve()) for p in remove}
    result = []
    for item in value.split(";"):
        if item and str(Path(item).resolve()) not in removed and item not in result:
            result.append(item)
    if module and str(module) not in result:
        result.append(str(module))
    return ";".join(result)


# west stores cmake-args as a shell-splittable string; convert it to argv first.
# Retain unrelated options and the last effective assignment of each module cache
# variable, then remove only registered runtimes and append the requested module.
def module_arguments(text, module=None, remove=()):
    """Preserve unrelated argv and the last assignment of each CMake cache variable."""
    args = shlex.split(text or "")
    found = {}
    retained = []
    normalized = []
    iterator = iter(args)
    for arg in iterator:
        if arg == "-D":
            arg += next(iterator, "")
        normalized.append(arg)
    for arg in normalized:
        match = re.fullmatch(r"-D(EXTRA_ZEPHYR_MODULES|ZEPHYR_EXTRA_MODULES)(?::[^=]+)?=(.*)", arg)
        if match:
            found[match[1]] = match[2]
        else:
            retained.append(arg)
    for key, value in found.items():
        value = merged_modules(value, remove=remove)
        if key == "EXTRA_ZEPHYR_MODULES" and module:
            value = merged_modules(value, module)
        if value:
            retained.append(f"-D{key}={value}")
    if module and "EXTRA_ZEPHYR_MODULES" not in found:
        retained.append(f"-DEXTRA_ZEPHYR_MODULES={module}")
    return shlex.join(retained)


def workspace(source):
    """Use west's workspace discovery, including ZEPHYR_BASE for detached worktrees."""
    from west.util import west_topdir

    try:
        return Path(west_topdir(start=source)).resolve()
    except Exception:
        # west itself uses ZEPHYR_BASE when cwd is outside its workspace.
        base = os.environ.get("ZEPHYR_BASE")
        if base:
            return Path(west_topdir(start=base)).resolve()
        raise ValueError("No west workspace found. Select its directory explicitly.") from None


def config_at(topdir):
    from west.configuration import Configuration

    override = os.environ.get("WEST_CONFIG_LOCAL")
    expected = Path(topdir) / ".west/config"
    if override and Path(override).resolve() != expected.resolve():
        raise ValueError(
            "WEST_CONFIG_LOCAL points outside the selected workspace; "
            "use the matching workspace environment"
        )
    return Configuration(topdir=topdir)


def runtime_payload(core):
    # Ship package resources with their import layout. The stable runtime also
    # exposes zephyr/ at its root for Zephyr module discovery.
    files = [
        (f"core/zephyr_build_lens/{p.name}", p.read_bytes())
        for p in sorted(core.glob("*.py"))
    ]
    files.append(("core/zephyr_build_lens/resources/template.html",
                  (core / "resources/template.html").read_bytes()))
    module = core / "zephyr"
    if not module.exists():
        module = core.parents[1] / "zephyr"
    files += [
        ("zephyr/" + p.relative_to(module).as_posix(), p.read_bytes())
        for p in sorted(module.rglob("*")) if p.is_file()
    ]
    return files


# Copy core/module/settings to a content-addressed workspace directory. Its lifetime
# is independent of the installed VSIX, so uninstalling/upgrading an editor extension
# does not invalidate paths already cached in build systems.
def install_runtime(state_dir, topdir):
    if sys.version_info < (3, 12) or importlib.util.find_spec("elftools") is None:
        raise ValueError("Use Python 3.12+ with pyelftools in the Zephyr environment")
    core = Path(__file__).resolve().parent
    payload = runtime_payload(core)
    settings = {"python": sys.executable, "workspace": str(topdir), "scope": "uncommitted"}
    identity = digest(
        json.dumps(settings, sort_keys=True).encode()
        + b"".join(name.encode() + data for name, data in payload)
    )[:20]
    target = state_dir / "runtime" / identity
    if target.exists():
        return target
    stage = state_dir / ("install-" + uuid.uuid4().hex)
    for name, data in payload:
        destination = stage / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(data)
    atomic_json(stage / "settings.json", settings)
    target.parent.mkdir(parents=True, exist_ok=True)
    stage.rename(target)
    return target


def configured_build(build, source):
    """Validate an image cache before modifying workspace registration or build rules."""
    try:
        cache = read_cache(build)
    except FileNotFoundError:
        raise ValueError(
            f"{build} is not a configured Zephyr build directory: CMakeCache.txt is missing. "
            "Use the directory passed to west build -d, not a snapshot/report folder. "
            "Omit --build-dir to enable future builds only."
        ) from None
    if not cache.get("ZEPHYR_BASE"):
        raise ValueError(
            f"{build} is not a Zephyr image build. Choose the image/domain directory "
            "whose CMakeCache.txt contains ZEPHYR_BASE."
        )
    if Path(cache["ZEPHYR_BASE"]).resolve() != source:
        raise ValueError("Selected build belongs to another source workspace")
    return cache


# Preserve this build's cached extra modules and assert its source workspace before
# reconfiguration. --cmake-only updates rules without compiling/linking. Configuration
# can fail after registration was saved, so diagnostics must expose that partial result.
def configure_build(build, source, topdir, module, remove):
    cache = configured_build(build, source)
    extra = merged_modules(cache.get("EXTRA_ZEPHYR_MODULES", ""), module, remove)
    alias = merged_modules(cache.get("ZEPHYR_EXTRA_MODULES", ""), remove=remove)
    command = [
        sys.executable,
        "-m",
        "west",
        "build",
        "-d",
        str(build),
        "--cmake-only",
        "--",
        f"-DEXTRA_ZEPHYR_MODULES={extra}",
        f"-DZEPHYR_EXTRA_MODULES={alias}",
    ]
    env = {**os.environ, "ZEPHYR_BASE": str(source), "PYTHONUTF8": "1"}
    result = subprocess.run(
        command,
        cwd=topdir,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if result.returncode:
        raise ValueError(
            "Workspace registration saved, but CMake configuration failed:\n"
            + result.stdout[-6000:]
            + result.stderr[-6000:]
        )
    return command


# Own the enable/disable transaction: validate identity, lock, back up local config,
# merge module arguments, save registration, then reconfigure requested known builds.
# No global west config or unrelated user module is intentionally replaced.
def register(args):
    try:
        from west.configuration import ConfigFile
    except ImportError:
        raise ValueError("west is missing. Choose the Zephyr Python environment.") from None

    source = Path(args.source).resolve()
    topdir = Path(args.workspace).resolve() if args.workspace else workspace(source)
    if not (topdir / ".west/config").is_file():
        raise ValueError("Selected directory is not a west workspace")
    build = Path(args.build_dir).resolve() if args.build_dir else None
    if build:
        configured_build(build, source)
    state_dir = topdir / ".west/build-lens"
    with locked(state_dir):
        config = config_at(topdir)
        original = config.get("build.cmake-args", default="")
        state = load(state_dir / "registration.json", {})
        installed = state.get("runtimes", [])
        module = install_runtime(state_dir, topdir) if args.action == "enable" else None
        updated = module_arguments(original, module, installed)
        backup = state_dir / ("config-before-" + uuid.uuid4().hex + ".ini")
        shutil.copy2(topdir / ".west/config", backup)
        config.set("build.cmake-args", updated, ConfigFile.LOCAL)
        builds = state.get("builds", {})
        if build:
            builds[str(build)] = str(source)
        state = {
            "schema": "zephyr-build-lens-registration/1",
            "enabled": bool(module),
            "workspace": str(topdir),
            "module": str(module) if module else None,
            "runtimes": list(dict.fromkeys(installed + ([str(module)] if module else []))),
            "builds": builds,
            "updated_at": now(),
            "config_backup": str(backup),
            "scope": "uncommitted",
            "cmake_args": updated,
        }
        atomic_json(state_dir / "registration.json", state)
    configured = []
    targets = {str(build): str(source)} if build else {}
    if args.action == "disable":
        targets = builds
    for directory, repo in targets.items():
        if (Path(directory) / "CMakeCache.txt").exists():
            configured.append(
                configure_build(Path(directory), Path(repo), topdir, module, installed)
            )
    return {
        **state,
        "configured": configured,
        "message": "No compile or link was run. The next normal build updates snapshots.",
    }


def module_settings():
    return load(Path(__file__).resolve().parents[2] / "settings.json", {})


# This runs from a build-graph dependency before dependent compilation. Record the
# currently observable inputs and leave an unfinished state until snapshot publication.
# If compilation fails later, the prior successful latest/index pointers remain intact.
def capture(build):
    build = Path(build).resolve()
    source = Path(read_cache(build)["ZEPHYR_BASE"]).resolve()
    inputs = input_manifest(build, source)
    state = {
        "state": "started_or_unfinished",
        "build_directory": str(build),
        "source_workspace": str(source),
        "started_at": now(),
        "inputs": inputs,
        "attempt_id": uuid.uuid4().hex,
        "coverage": "Build-graph observation; not the exit status of the whole west command",
    }
    atomic_json(build / "build-lens/status.json", state)
    print("Build Lens: captured observed inputs")


# Publish one source/build-specific route under the workspace lock. Also register
# a newly discovered build so disable can reconfigure it later. Index entries route
# previews; they are not substitutes for the snapshot's full provenance.
def update_index(settings, entry):
    if not settings.get("workspace"):
        return
    directory = Path(settings["workspace"]) / ".west/build-lens"
    with locked(directory):
        index = load(
            directory / "index.json", {"schema": "zephyr-build-lens-index/1", "builds": {}}
        )
        index["builds"][entry["build_directory"]] = entry
        atomic_json(directory / "index.json", index)
        registration = load(directory / "registration.json")
        if registration:
            registration["builds"][entry["build_directory"]] = entry["source_workspace"]
            atomic_json(directory / "registration.json", registration)


# This ALL target runs after final ELF dependencies, including on no-op builds.
# Reuse a still-valid immutable report or create a new receipt/report, then publish
# latest/index. Completion of this target is not the whole west/sysbuild exit status.
def snapshot(build):
    build = Path(build).resolve()
    root = build / "build-lens"
    settings = module_settings()
    before = load(root / "status.json")
    if not before or before["state"] != "started_or_unfinished":
        raise ValueError("Build input capture did not run; snapshot was not published")
    source = Path(read_cache(build)["ZEPHYR_BASE"]).resolve()
    after = input_manifest(build, source)
    # Generated files inside the build may legitimately change during compilation.
    # Stability checks use external observed inputs; newly discovered dependencies
    # absent from the pre-build manifest conservatively prevent a strong claim.
    external = {
        p: value for p, value in after["files"].items() if not Path(p).is_relative_to(build)
    }
    stable = all(before["inputs"]["files"].get(p) == value for p, value in external.items())
    scope = settings.get("scope", "uncommitted")
    review = review_range(source, scope)
    previous = load(root / "latest.json", {})
    saved = load(previous.get("snapshot", "")) if previous.get("snapshot") else None
    # No-op builds retain the immutable snapshot and only refresh attempt status.
    if (
        saved
        and saved["review"]["scope"] == scope
        and saved["review"]["patch_sha256"] == review["patch_sha256"]
        and verify(saved)["status"] == "unchanged_since_extraction"
        and (
            not stable
            or saved["build"]["source_correspondence"]
            == "recorded_build_graph_observed_inputs_match"
        )
    ):
        entry = previous
        print("Build Lens: snapshot unchanged: " + entry["snapshot"])
    else:
        output = root / "snapshots" / (now().replace(":", "-") + "-" + uuid.uuid4().hex[:8])
        receipt_path = root / "receipts" / (before["attempt_id"] + ".json")
        receipt = {
            "schema": SCHEMA,
            "tool_version": VERSION,
            "kind": "build_graph",
            "build_directory": str(build),
            "command": None,
            "started_at": before["started_at"],
            "finished_at": now(),
            "exit_code": 0,
            "inputs": after,
            "artifacts": {
                str(build / "zephyr/zephyr.elf"): fingerprint(build / "zephyr/zephyr.elf")
            },
            "stable_observed_inputs": stable,
            "coverage": "ELF target dependencies completed; whole west/sysbuild exit unobserved",
            "status_path": str(root / "status.json"),
        }
        atomic_json(receipt_path, receipt)
        command = [
            sys.executable,
            str(Path(__file__).with_name("cli.py")),
            "extract",
            "--build-dir",
            str(build),
            "--scope",
            scope,
            "--receipt",
            str(receipt_path),
            "--output",
            str(output),
        ]
        result = subprocess.run(
            command, capture_output=True, text=True, encoding="utf-8", errors="replace", check=False
        )
        if result.returncode:
            raise ValueError(result.stderr.strip() or result.stdout.strip())
        generated = json.loads((output / "snapshot.json").read_text(encoding="utf-8"))
        entry = {
            "snapshot": str(output / "snapshot.json"),
            "snapshot_id": generated["id"],
            "build_directory": str(build),
            "source_workspace": str(source),
            "board": generated["build"]["board"],
            "application": generated["build"]["configuration"].get("APPLICATION_SOURCE_DIR"),
            "scope": scope,
            "created_at": generated["created_at"],
            "status_path": str(root / "status.json"),
        }
        print("Build Lens: snapshot: " + entry["snapshot"])
    # Publish only complete reports; failed extraction retains the previous successful index.
    atomic_json(root / "latest.json", entry)
    update_index(settings, entry)
    atomic_json(
        root / "status.json",
        {
            **before,
            "inputs": None,
            "state": "elf_target_completed",
            "finished_at": now(),
            "snapshot": entry["snapshot"],
        },
    )
    return entry


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("enable", "disable"):
        child = commands.add_parser(action)
        child.add_argument("--source", required=True)
        child.add_argument("--workspace")
        child.add_argument("--build-dir")
    for action in ("capture", "snapshot"):
        commands.add_parser(action).add_argument("--build-dir", required=True)
    args = parser.parse_args()
    try:
        if args.action in ("enable", "disable"):
            print(json.dumps(register(args), indent=2))
        elif args.action == "capture":
            capture(args.build_dir)
        else:
            snapshot(args.build_dir)
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as error:
        if args.action == "snapshot":
            status = load(Path(args.build_dir) / "build-lens/status.json", {})
            atomic_json(
                Path(args.build_dir) / "build-lens/status.json",
                {**status, "inputs": None, "state": "snapshot_failed", "error": str(error)},
            )
        parser.exit(1, f"Build Lens: {error}\n")


if __name__ == "__main__":
    main()
