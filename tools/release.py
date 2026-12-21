# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Prepare and verify distributions; this tool never uploads or publishes anything."""

import argparse
import ast
import hashlib
import json
import os
import platform
import re
import subprocess
import tarfile
import zipfile
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]


def git(root, *args, optional=False):
    result = subprocess.run(["git", "-C", str(root), *args], capture_output=True, check=False)
    if result.returncode and not optional:
        raise ValueError(result.stderr.decode(errors="replace").strip())
    return result.stdout.decode().strip() if not result.returncode else None


def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def sha(data):
    return hashlib.sha256(data).hexdigest()


def version(root):
    extension = load(root / "extensions/vscode/package.json")["version"]
    tree = ast.parse((root / "src/zephyr_build_lens/__init__.py").read_text())
    python = next(ast.literal_eval(node.value) for node in tree.body
                  if isinstance(node, ast.Assign)
                  and any(isinstance(target, ast.Name) and target.id == "__version__"
                          for target in node.targets))
    if not re.fullmatch(r"\d+\.\d+\.\d+", extension):
        raise ValueError("Release version must have three numeric components")
    if python != extension or load(root / "package.json")["version"] != extension:
        raise ValueError("Python, extension and development package versions differ")
    return extension


def identity(publisher, repository):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]*", publisher or "") or publisher == "build-lens-local":
        raise ValueError("Set MARKETPLACE_PUBLISHER to your registered public Publisher ID")
    if not re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", repository or ""):
        raise ValueError("Repository must be OWNER/REPOSITORY")
    return "https://github.com/" + repository


def source_files(root):
    names = subprocess.check_output(["git", "-C", str(root), "ls-files", "-z"]).decode().split("\0")
    files = {}
    for name in sorted(filter(None, names)):
        path = root / name
        if path.is_symlink() or not path.resolve().is_relative_to(root):
            raise ValueError("Source archive cannot follow links outside tracked source: " + name)
        files[name] = path.read_bytes()
    if not files:
        raise ValueError("Stage source files before creating a distribution")
    return files


def check(root, publisher, repository, ref):
    url, current = identity(publisher, repository), version(root)
    if ref != "refs/tags/v" + current:
        raise ValueError("Select the matching version tag: refs/tags/v" + current)
    commit = git(root, "rev-parse", "HEAD")
    if git(root, "rev-parse", "--verify", ref + "^{commit}") != commit:
        raise ValueError("Release tag does not identify the checked-out commit")
    if git(root, "status", "--porcelain"):
        raise ValueError("Release source has uncommitted changes")
    return {"version": current, "publisher": publisher, "repository": url, "commit": commit}


def payloads(root, directory, current, publisher=None, repository=None):
    core = root / "src/zephyr_build_lens"
    runtime = {p.relative_to(core).as_posix(): p.read_bytes() for p in core.rglob("*")
               if p.is_file() and "__pycache__" not in p.parts}
    vsix = directory / f"extension/zephyr-build-lens-{current}-universal.vsix"
    wheel = directory / f"zephyr_build_lens-{current}-py3-none-any.whl"
    sdist = directory / f"zephyr_build_lens-{current}.tar.gz"
    with zipfile.ZipFile(vsix) as archive:
        manifest = json.loads(archive.read("extension/package.json"))
        if manifest["version"] != current or manifest["name"] != "zephyr-build-lens":
            raise ValueError("VSIX identity/version differs")
        if publisher and (manifest["publisher"] != publisher or
                          manifest.get("repository", {}).get("url") != repository + ".git"):
            raise ValueError("VSIX public identity differs from release configuration")
        for name, data in runtime.items():
            if archive.read("extension/core/zephyr_build_lens/" + name) != data:
                raise ValueError("VSIX core differs from source: " + name)
        adapter = root / "extensions/vscode/src"
        for path in [*adapter.glob("*.js"), *adapter.glob("*.css")]:
            if archive.read("extension/src/" + path.name) != path.read_bytes():
                raise ValueError("VSIX adapter differs from source: " + path.name)
    with zipfile.ZipFile(wheel) as archive:
        for name, data in runtime.items():
            if archive.read("zephyr_build_lens/" + name) != data:
                raise ValueError("Wheel core differs from source: " + name)
    with tarfile.open(sdist) as archive:
        for name, data in runtime.items():
            member = archive.extractfile(f"zephyr_build_lens-{current}/src/zephyr_build_lens/" + name)
            if member is None or member.read() != data:
                raise ValueError("Source distribution core differs: " + name)


def bundle(root, directory, mode, publisher, repository, ref):
    public = check(root, publisher, repository, ref) if mode == "release" else {}
    current = version(root)
    payloads(root, directory, current, publisher if public else None, public.get("repository"))
    if (directory / "SHA256SUMS").exists():
        raise ValueError("Distribution already finalized; use a fresh output directory")
    files = source_files(root)
    manifest = {name: sha(data) for name, data in files.items()}
    source = directory / f"zephyr-build-lens-{current}-source.zip"
    with zipfile.ZipFile(source, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            info = zipfile.ZipInfo("zephyr-build-lens/" + name)
            info.external_attr = (root / name).stat().st_mode << 16
            archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)
    info = {
        "schema": "zephyr-build-lens-distribution/1", "version": current, "mode": mode,
        "created_at": datetime.now(UTC).isoformat(), "commit": git(root, "rev-parse", "HEAD", optional=True),
        "dirty": bool(git(root, "status", "--porcelain")), "ref": ref,
        "publisher": publisher if public else "build-lens-local",
        "repository": repository or os.environ.get("GITHUB_REPOSITORY"),
        "source_sha256": sha(json.dumps(manifest, sort_keys=True).encode()),
        "run_id": os.environ.get("GITHUB_RUN_ID"), "run_attempt": os.environ.get("GITHUB_RUN_ATTEMPT"),
        "event": os.environ.get("GITHUB_EVENT_NAME"), "host": platform.system(),
        "python": platform.python_version(),
    }
    for name, value in (("source-manifest.json", manifest), ("build-info.json", info)):
        (directory / name).write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")
    artifacts = sorted(path for path in directory.rglob("*") if path.is_file())
    (directory / "SHA256SUMS").write_text("".join(
        sha(path.read_bytes()) + "  " + path.relative_to(directory).as_posix() + "\n"
        for path in artifacts), encoding="utf-8")
    return info


def verify(root, directory, publisher, repository, ref, commit):
    expected = check(root, publisher, repository, ref)
    info = load(directory / "build-info.json")
    if (info["mode"], info["version"], info["publisher"], info["repository"], info["commit"], info["ref"]) != (
        "release", expected["version"], publisher, repository, commit, ref
    ) or commit != expected["commit"] or info["dirty"]:
        raise ValueError("Distribution source/tag/public identity differs from this release")
    listed = set()
    for line in (directory / "SHA256SUMS").read_text().splitlines():
        checksum, name = line.split("  ", 1)
        path = PurePosixPath(name)
        if path.is_absolute() or ".." in path.parts or "\\" in name or name in listed:
            raise ValueError("Unsafe or duplicate checksum path")
        target = directory / name
        if not target.resolve().is_relative_to(directory) or sha(target.read_bytes()) != checksum:
            raise ValueError("Distribution checksum mismatch: " + name)
        listed.add(name)
    actual = {p.relative_to(directory).as_posix() for p in directory.rglob("*") if p.is_file()}
    if listed != actual - {"SHA256SUMS"}:
        raise ValueError("Distribution contains missing or unlisted files")
    manifest = {name: sha(data) for name, data in source_files(root).items()}
    if load(directory / "source-manifest.json") != manifest or info["source_sha256"] != sha(
        json.dumps(manifest, sort_keys=True).encode()
    ):
        raise ValueError("Distribution source manifest differs from checkout")
    with zipfile.ZipFile(directory / f"zephyr-build-lens-{expected['version']}-source.zip") as archive:
        archived = {name.removeprefix("zephyr-build-lens/"): sha(archive.read(name))
                    for name in archive.namelist()}
        if archived != manifest or len(archive.namelist()) != len(manifest):
            raise ValueError("Source ZIP differs from checkout")
    payloads(root, directory, expected["version"], publisher, expected["repository"])
    return info


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("check", "bundle", "verify"):
        child = commands.add_parser(action)
        child.add_argument("--publisher")
        child.add_argument("--repository")
        child.add_argument("--ref", default=os.environ.get("GITHUB_REF"))
        if action != "check":
            child.add_argument("--directory", type=Path, required=True)
        if action == "check":
            child.add_argument("--github-output", type=Path)
        if action == "bundle":
            child.add_argument("--mode", choices=("development", "release"), required=True)
        if action == "verify":
            child.add_argument("--commit", required=True)
    args = parser.parse_args()
    try:
        root = args.root.resolve()
        if args.action == "check":
            result = check(root, args.publisher, args.repository, args.ref)
            if args.github_output:
                with args.github_output.open("a", encoding="utf-8") as output:
                    output.write("version=" + result["version"] + "\n")
        elif args.action == "bundle":
            result = bundle(root, args.directory.resolve(), args.mode, args.publisher, args.repository, args.ref)
        else:
            result = verify(root, args.directory.resolve(), args.publisher, args.repository, args.ref, args.commit)
        print(json.dumps(result, indent=2))
    except (OSError, ValueError, KeyError, StopIteration, zipfile.BadZipFile, tarfile.TarError) as error:
        parser.exit(1, f"Build Lens distribution: {error}\n")


if __name__ == "__main__":
    main()
