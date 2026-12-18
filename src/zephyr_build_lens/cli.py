# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Agent entry point: import an existing build, then open an immutable review report."""

import argparse
import json
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

# The extension and the installed CMake runtime invoke this file directly.
# Package imports also support normal `python -m` and console-script entry points.
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    __package__ = "zephyr_build_lens"

from .dts_preview import query_node
from .elf import Image
from .evidence import (
    BUILD_DETAILS,
    SCHEMA,
    VERSION,
    atomic_json,
    digest,
    fingerprint,
    input_manifest,
    now,
    read_cache,
    review_range,
    source_identity,
    verify,
)
from .model import associations, compare, join_devices, tree_nodes
from .dependencies import attach_dependencies
from .report import object_page, presentation, render, source_page
from .selection import query_selection


# Resolve source identity from the selected build cache, not the current shell cwd.
# An optional source argument asserts this identity; it cannot redirect an existing ELF.
def build_context(args):
    build = Path(args.build_dir).resolve()
    cache = read_cache(build)
    repo = Path(cache["ZEPHYR_BASE"]).resolve()
    if args.source and Path(args.source).resolve() != repo:
        raise ValueError("--source differs from the build's ZEPHYR_BASE; choose the correct build")
    return build, repo, cache


def artifacts(build):
    return {str(build / "zephyr/zephyr.elf"): fingerprint(build / "zephyr/zephyr.elf")}


# Import one existing build into a new immutable report directory. Review evidence,
# ELF types/values, final DTS and build provenance are collected independently, then
# joined. No build command or baseline checkout is executed by this function.
def extract(args):
    build, repo, cache = build_context(args)
    output = Path(args.output).resolve()
    if output.exists():
        raise ValueError(
            "Output already exists; use a new directory to preserve successful snapshots"
        )
    review = review_range(repo, args.scope, args.base, args.target, args.patch)
    # Read the ELF identity before parsing and verify again before publication. A build
    # that replaces artifacts during extraction must not yield a mixed-state snapshot.
    before_artifacts = artifacts(build)
    if None in before_artifacts.values():
        raise ValueError("No linked zephyr/zephyr.elf in the selected build directory")
    inputs = input_manifest(build, repo, review)
    image = Image(build / "zephyr/zephyr.elf")
    try:
        graph = image.extract()
        if not graph["devices"]:
            raise ValueError(
                "No typed Zephyr devices found; stripped/LTO/hashed identifiers may be unsupported"
            )
        nodes = tree_nodes(build, repo)
        devices = join_devices(graph, nodes)
        attach_dependencies(image, graph, devices, build)
    finally:
        image.close()
    receipt = json.loads(Path(args.receipt).read_text(encoding="utf-8")) if args.receipt else None
    # Treat absent receipts conservatively. Current source hashes or ELF timestamps
    # cannot establish which earlier dirty workspace generated an existing image.
    correspondence = "unverified_legacy_build"
    if receipt:
        if receipt["build_directory"] != str(build):
            raise ValueError("Build receipt belongs to another build directory")
        if receipt["exit_code"] != 0:
            correspondence = "previous_artifact_after_failed_build"
        elif receipt["artifacts"] == before_artifacts:
            recorded = receipt["inputs"]["files"]
            matches = all(
                recorded.get(path) == inputs["files"][path] for path in inputs["build_input_paths"]
            )
            if matches and receipt["stable_observed_inputs"]:
                correspondence = (
                    "recorded_build_graph_observed_inputs_match"
                    if receipt.get("kind") == "build_graph"
                    else "recorded_success_observed_inputs_match"
                )
            else:
                correspondence = (
                    "build_graph_inputs_incomplete_or_changed"
                    if receipt.get("kind") == "build_graph"
                    else "receipt_source_mismatch"
                )
        else:
            correspondence = "receipt_elf_mismatch"
    snapshot = {
        "schema": SCHEMA,
        "tool": {
            "name": "zephyr-build-lens",
            "version": VERSION,
            "implementation_sha256": digest(
                b"".join(
                    (Path(__file__).parent / name).read_bytes()
                    for name in (
                        "cli.py",
                        "elf.py",
                        "dependencies.py",
                        "evidence.py",
                        "model.py",
                        "report.py",
                        "selection.py",
                        "dts_preview.py",
                        "macro_trace.py",
                        "trace_cache.py",
                        "build_commands.py",
                        "build_integration.py",
                        "resources/template.html",
                    )
                )
            ),
        },
        "created_at": now(),
        "source": source_identity(repo, inputs),
        "inputs": inputs,
        "build": {
            "directory": str(build),
            "board": cache.get("BOARD"),
            "configuration": {key: cache[key] for key in BUILD_DETAILS if key in cache},
            "config_sha256": fingerprint(build / "zephyr/.config"),
            "overlays": {k: v for k, v in cache.items() if "OVERLAY" in k},
            "artifacts": before_artifacts,
            "elf_observed_mtime_ns": (build / "zephyr/zephyr.elf").stat().st_mtime_ns,
            "elf_time_semantics": "Filesystem metadata only, not proof of source correspondence",
            "source_correspondence": correspondence,
            "receipt": receipt,
            "receipt_path": str(Path(args.receipt).resolve()) if args.receipt else None,
        },
        "review": {k: v for k, v in review.items() if k != "patch"},
        "devices": devices,
        "objects": graph["objects"],
        "unresolved_objects": graph["unresolved_objects"],
        "associations": associations(devices, graph["objects"], review, repo, inputs),
    }
    baseline = (
        presentation(json.loads(Path(args.baseline).read_text(encoding="utf-8")))
        if args.baseline else None
    )
    snapshot["comparison"] = compare(snapshot, baseline)
    status = verify(snapshot)
    if status["status"] == "stale":
        raise ValueError(
            "Inputs or ELF changed during extraction; retry after the build/source is stable"
        )
    snapshot["freshness_at_extraction"] = status
    snapshot["id"] = digest(json.dumps(snapshot, sort_keys=True).encode())
    output.mkdir(parents=True)
    atomic_json(output / "snapshot.json", snapshot)
    atomic_json(
        output / "associations.json",
        {
            "schema": SCHEMA,
            "snapshot_id": snapshot["id"],
            "review": snapshot["review"],
            "files": snapshot["associations"],
        },
    )
    (output / "review.patch").write_text(review["patch"], encoding="utf-8")
    (output / "index.html").write_text(render(snapshot), encoding="utf-8")
    (output / "report.md").write_text(markdown_report(snapshot, output), encoding="utf-8")
    print(
        json.dumps(
            {
                "snapshot": str(output / "snapshot.json"),
                "report": str(output / "report.md"),
                "preview": str(output / "index.html"),
                "source_correspondence": correspondence,
                "instantiated": sum(d["state"] == "instantiated" for d in devices),
                "associated": len(
                    {d["device"] for a in snapshot["associations"] for d in a["devices"]}
                ),
            },
            indent=2,
        )
    )


def markdown_report(snapshot, output):
    build, review = snapshot["build"], snapshot["review"]
    lines = [
        "# Zephyr Build Lens",
        "",
        f"Snapshot: `{snapshot['id']}`",
        "",
        f"Board: `{build['board']}`",
        f"Build: `{build['directory']}`",
        "",
        f"Review scope: `{review['scope']}`; baseline: `{review['baseline']}`",
        "",
        f"Source/build evidence: **{build['source_correspondence']}**. "
        f"Workspace/range: **{review['workspace_match']}**.",
        "",
        f"Comparison: **{snapshot['comparison']['status']}** — {snapshot['comparison']['message']}",
        "",
        "No static field difference does not establish absence of behavior impact or risk.",
        "",
        "Live freshness requires serve or verify. Exported reports cannot observe source changes.",
        "",
        f"[Raw snapshot]({output / 'snapshot.json'})",
        "",
        "## Changed files",
        "",
    ]
    for association in snapshot["associations"]:
        source = Path(snapshot["source"]["workspace"]) / association["file"]
        lines += [
            f"### [{association['file']}]({source})",
            "",
            association["coverage"],
            "",
            association["limitation"],
            "",
        ]
        for match in association["devices"]:
            reasons = ", ".join(sorted({reason["kind"] for reason in match["reasons"]}))
            lines.append(f"- `{match['device']}` — {reasons}")
        lines.append("")
    return "\n".join(lines)


# This explicit wrapper observes a whole child command and can record its exit code.
# It requires a configured build so input discovery is possible before execution.
# A graph receipt has narrower coverage and must not be described as whole-west success.
def record_build(args):
    build, repo, _ = build_context(args)
    command = args.command
    if command and command[0] == "--":
        command = command[1:]
    if not command:
        raise ValueError("Provide the actual build command after --")
    before = input_manifest(build, repo)
    started = now()
    result = subprocess.run(command, check=False)
    after = input_manifest(build, repo)
    external = {
        p: value for p, value in after["files"].items() if not Path(p).is_relative_to(build)
    }
    stable = all(before["files"].get(p) == value for p, value in external.items())
    receipt = {
        "schema": SCHEMA,
        "tool_version": VERSION,
        "build_directory": str(build),
        "command": command,
        "started_at": started,
        "finished_at": now(),
        "exit_code": result.returncode,
        "inputs": after,
        "artifacts": artifacts(build),
        "stable_observed_inputs": stable,
        "source": source_identity(repo, after),
        "coverage": "Successful command and stable observed inputs; no hermetic-build guarantee",
    }
    atomic_json(args.receipt, receipt)
    return result.returncode


# Combine content freshness with the latest observable build attempt. A failed or
# unfinished attempt does not delete or replace the previous successful snapshot.
def live_status(snapshot):
    status = verify(snapshot)
    path = snapshot["build"].get("receipt_path")
    if path and Path(path).exists():
        attempt = json.loads(Path(path).read_text(encoding="utf-8"))
        if attempt["exit_code"] != 0:
            status["latest_build_attempt"] = (
                "failed; displayed artifact does not represent current changes"
            )
    graph_status = (snapshot["build"].get("receipt") or {}).get("status_path")
    if graph_status and Path(graph_status).exists():
        attempt = json.loads(Path(graph_status).read_text(encoding="utf-8"))
        status["build_graph_state"] = attempt.get("state")
        if attempt.get("state") != "elf_target_completed":
            status["latest_build_attempt"] = (
                "Build graph started but did not publish a snapshot; may be running or failed. "
                "The displayed snapshot is the previous result."
            )
    return status


def serve(args):
    directory = Path(args.directory).resolve()
    snapshot = json.loads((directory / "snapshot.json").read_text(encoding="utf-8"))
    allowed = set(snapshot["inputs"]["files"])
    for obj in snapshot["objects"].values():
        if obj.get("source"):
            allowed.add(obj["source"]["path"])
    from .model import walk

    for value in walk(snapshot["objects"]):
        if value.get("source"):
            allowed.add(value["source"]["path"])

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.headers.get("Host") not in (
                f"127.0.0.1:{self.server.server_port}",
                f"localhost:{self.server.server_port}",
            ):
                self.send_error(403)
                return
            route = urlparse(self.path)
            if route.path in ("/", "/index.html"):
                body, mime = (directory / "index.html").read_bytes(), "text/html; charset=utf-8"
            elif route.path == "/snapshot.json":
                body, mime = (directory / "snapshot.json").read_bytes(), "application/json"
            elif route.path == "/status":
                body, mime = json.dumps(live_status(snapshot)).encode(), "application/json"
            elif route.path == "/object":
                name = parse_qs(route.query).get("name", [""])[0]
                if name not in snapshot["objects"]:
                    self.send_error(404)
                    return
                body, mime = object_page(snapshot, name).encode(), "text/html; charset=utf-8"
            elif route.path == "/source":
                path = parse_qs(route.query).get("path", [""])[0]
                if (
                    path not in allowed
                    or not Path(path).is_file()
                    or Path(path).stat().st_size > 2_000_000
                ):
                    self.send_error(404)
                    return
                body, mime = source_page(path).encode(), "text/html; charset=utf-8"
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
                "connect-src 'self'; frame-ancestors 'none'",
            )
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, fmt, *values):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"Zephyr Build Lens: http://127.0.0.1:{server.server_port}/", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


# CLI boundary: accept explicit arguments; query commands emit UTF-8 JSON on stdout.
# Diagnostics/staleness use nonzero status. record-build retains child command output.
def main():
    # The CLI protocol is UTF-8 independently of the host terminal locale.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", action="version", version=VERSION)
    commands = parser.add_subparsers(dest="action", required=True)
    extract_parser = commands.add_parser("extract", help="Read an existing build; never rebuild")
    extract_parser.add_argument(
        "--scope",
        required=True,
        choices=["uncommitted", "unstaged", "staged", "commit", "branch", "patch"],
    )
    extract_parser.add_argument("--base")
    extract_parser.add_argument("--target")
    extract_parser.add_argument("--patch")
    extract_parser.add_argument(
        "--baseline", help="Baseline snapshot.json from an existing isolated build"
    )
    extract_parser.add_argument("--output", required=True)
    extract_parser.add_argument("--receipt", help="Optional record-build receipt")
    record_parser = commands.add_parser(
        "record-build", help="Optional explicit build wrapper; extractor stays build-free"
    )
    record_parser.add_argument("--receipt", required=True)
    record_parser.add_argument("command", nargs=argparse.REMAINDER)
    for child in (extract_parser, record_parser):
        child.add_argument("--build-dir", required=True)
        child.add_argument("--source", help="Assert the expected source workspace")
    verify_parser = commands.add_parser("verify")
    verify_parser.add_argument("snapshot")
    serve_parser = commands.add_parser("serve")
    serve_parser.add_argument("directory")
    serve_parser.add_argument("--port", type=int, default=0)
    selection_parser = commands.add_parser("selection", help="Resolve an editor #define selection")
    selection_parser.add_argument("--snapshot", required=True)
    selection_parser.add_argument("--file", required=True)
    selection_parser.add_argument("--start-line", type=int, required=True)
    selection_parser.add_argument("--end-line", type=int, required=True)
    selection_parser.add_argument("--document-sha256")
    selection_parser.add_argument("--translation-unit")
    selection_parser.add_argument("--node-path", help="Explicit final DTS path for a DTS selection")
    args = parser.parse_args()
    try:
        if args.action == "extract":
            extract(args)
        elif args.action == "record-build":
            return record_build(args)
        elif args.action == "verify":
            state = live_status(json.loads(Path(args.snapshot).read_text(encoding="utf-8")))
            print(json.dumps(state, indent=2))
            return 2 if state["status"] == "stale" else 0
        elif args.action == "selection":
            snapshot = json.loads(Path(args.snapshot).read_text(encoding="utf-8"))
            if snapshot.get("schema") != SCHEMA:
                raise ValueError("Unsupported snapshot schema")
            is_dts = Path(args.file).suffix.lower() in (".dts", ".dtsi", ".overlay")
            if args.node_path and not is_dts:
                raise ValueError("--node-path requires a DTS, DTSI or overlay file")
            query = query_node if is_dts else query_selection
            extra = args.node_path if is_dts else args.translation_unit
            print(
                json.dumps(
                    presentation(
                        query(
                            snapshot,
                            args.file,
                            args.start_line,
                            args.end_line,
                            args.document_sha256,
                            extra,
                        )
                    ),
                    ensure_ascii=False,
                    allow_nan=False,
                )
            )
        else:
            serve(args)
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Zephyr Build Lens: {error}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
