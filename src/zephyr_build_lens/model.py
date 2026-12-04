# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Join linked devices, built DTS and review evidence without guessing field impact."""

import re
import sys
from pathlib import Path


# Parse the build output using that source tree's dtlib implementation. Preprocessor
# line markers preserve final property locations; they do not reconstruct all earlier
# overrides from every included DTS/overlay file.
def tree_nodes(build, repo):
    from .evidence import read_cache

    cache = read_cache(build)

    def location(filename, line):
        path = Path(filename)
        if not path.is_absolute():
            roots = (build, Path(cache.get("APPLICATION_SOURCE_DIR", str(build))), repo)
            candidates = {str((root / path).resolve()) for root in roots if (root / path).is_file()}
            if len(candidates) == 1:
                filename = candidates.pop()
        return {"path": filename, "line": line}

    sys.path.insert(0, str(repo / "scripts/dts/python-devicetree/src"))
    from devicetree import dtlib

    header = (build / "zephyr/include/generated/zephyr/devicetree_generated.h").read_text(encoding="utf-8")
    ordinals = {
        path: int(ordinal)
        for ordinal, path in re.findall(r"^ \*\s+(\d+)\s+(/\S*)\s*$", header, re.M)
    }
    source = build / "zephyr/zephyr.dts.pre"
    if not source.exists():
        source = build / "zephyr/zephyr.dts"
    dt = dtlib.DT(str(source))
    nodes = []
    for node in dt.node_iter():
        compatible = node.props.get("compatible")
        status = node.props.get("status")
        locations = [location(node.filename, node.lineno)]
        locations += [location(prop.filename, prop.lineno) for prop in node.props.values()]
        nodes.append(
            {
                "path": node.path,
                "ordinal": ordinals.get(node.path),
                "labels": node.labels,
                "compatible": compatible.to_strings() if compatible else [],
                "status": status.to_string() if status else "okay",
                "sources": list({(loc["path"], loc["line"]): loc for loc in locations}.values()),
                "properties": {key: str(value) for key, value in node.props.items()},
                "property_details": {
                    key: {
                        "source": location(prop.filename, prop.lineno),
                        "type": prop.type.name,
                        "raw": prop.value.hex(),
                        "references": property_references(str(prop), dt),
                    }
                    for key, prop in node.props.items()
                },
            }
        )
    return nodes


def property_references(text, dt):
    """Resolve only reference tokens preserved by dtlib's canonical property rendering."""
    text = re.sub(r'"(?:\\.|[^"\\])*"', '""', text)
    result = []
    for match in re.finditer(r"&(?:\{([^}]+)\}|([A-Za-z_][A-Za-z_0-9]*))", text):
        target = dt.get_node(match[1]) if match[1] else dt.label2node.get(match[2])
        if target:
            result.append({"token": match[0], "path": target.path})
    return result


def walk(value):
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from walk(child)
    elif isinstance(value, list):
        for child in value:
            yield from walk(child)


def reachable(objects, roots, stop_devices=True):
    visited = set()
    pending = list(roots)
    while pending:
        name = pending.pop()
        if name in visited or name not in objects:
            continue
        visited.add(name)
        for value in walk(objects[name].get("value")):
            ref = value.get("ref")
            if ref and not (stop_devices and ref.startswith("__device_")):
                pending.append(ref)
    return visited


# Join ordinal device symbols to exact built-DTS node identities. Preserve DTS-only
# nodes with an explicit instantiation state instead of dropping them for lack of ELF.
# C object reachability and DTS ancestry remain different relationships.
def join_devices(graph, nodes):
    ordinals = {node["ordinal"]: node for node in nodes if node["ordinal"] is not None}
    instantiated = set()
    devices = []
    for name in graph["devices"]:
        match = re.fullmatch(r"__device_dts_ord_(\d+)", name)
        node = ordinals.get(int(match[1])) if match else None
        if node:
            instantiated.add(node["path"])
        value = graph["objects"][name].get("value", {})
        fields = value.get("fields", {})
        roots = [fields[key].get("ref") for key in ("config", "api", "ops") if key in fields]
        # Include callbacks nested under ops, but exclude mutable runtime data/state.
        refs = reachable(graph["objects"], [name])
        devices.append(
            {
                "id": node["path"] if node else name,
                "symbol": name,
                "node": node,
                "state": "instantiated",
                "config": fields.get("config"),
                "api": fields.get("api"),
                "objects": sorted(refs),
                "static_roots": [r for r in roots if r],
            }
        )
    for node in nodes:
        if node["path"] not in instantiated:
            devices.append(
                {
                    "id": node["path"],
                    "node": node,
                    "symbol": None,
                    "state": "disabled_in_built_dts"
                    if node["status"] not in ("okay", "ok")
                    else "not_instantiated_in_elf",
                    "objects": [],
                    "static_roots": [],
                    "config": None,
                    "api": None,
                }
            )
    return devices


# Use recorded DWARF declarations/referenced functions and built-DTS source paths.
# Current associations are file-level evidence. Shared inputs add broad candidates;
# none of these matches claims that a specific patch line caused a field value.
def associations(devices, objects, review, repo, inputs):
    result = []
    for changed in review["files"]:
        target = str((repo / changed["path"]).resolve())
        matches = []
        for device in devices:
            reasons = []
            for name in device["objects"]:
                obj = objects[name]
                sources = []
                if obj.get("source"):
                    sources.append((obj["source"], name, "linked_object_declaration"))
                for value in walk(obj.get("value")):
                    if value.get("kind") == "function" and value.get("source"):
                        sources.append(
                            (
                                value["source"],
                                value.get("symbol"),
                                "referenced_function_implementation",
                            )
                        )
                for loc, symbol, kind in sources:
                    if loc and str(Path(loc["path"]).resolve()) == target:
                        reasons.append(
                            {
                                "kind": kind,
                                "symbol": symbol,
                                "source": loc,
                                "precision": "file",
                                "evidence": "DWARF file association; field impact unknown",
                            }
                        )
            if device["node"]:
                for loc in device["node"]["sources"]:
                    if str(Path(loc["path"]).resolve()) == target:
                        reasons.append(
                            {
                                "kind": "built_dts_node_or_property",
                                "source": loc,
                                "precision": "file",
                                "evidence": "Built-DTS location; includes non-instantiated nodes",
                            }
                        )
            if reasons:
                unique = {str(reason): reason for reason in reasons}
                matches.append({"device": device["id"], "reasons": list(unique.values())})
        participates = target in inputs.get("build_input_paths", inputs["files"])
        broad = participates and (
            Path(target).suffix in (".h", ".hpp", ".overlay", ".dts", ".dtsi", ".conf", ".yaml")
            or "Kconfig" in Path(target).name
            or Path(target).name == "CMakeLists.txt"
        )
        result.append(
            {
                "file": changed["path"],
                "hunks": changed["hunks"],
                "observed_build_input": participates,
                "devices": matches,
                "coverage": "file-level DWARF and built-DTS evidence; not complete impact analysis",
                "broader_candidates": [d["id"] for d in devices if d["state"] == "instantiated"]
                if broad
                else [],
                "limitation": "Shared input: linked devices are candidates; field impact unproven"
                if broad
                else (
                    "No association found; this does not establish absence of impact"
                    if not matches
                    else "Behavior can change without static config changes"
                ),
            }
        )
    return result


# Build comparable config/API field paths and normalize references to device IDs.
# Link addresses and source line movement are not semantic field changes. Mutable
# data initializers and function-body differences are outside this comparison.
def semantic_fields(snapshot, device):
    """Stable field paths; ignore link addresses, runtime state and source line movement."""
    output = {}
    objects = snapshot["objects"]

    def visit(value, path, seen):
        if not isinstance(value, dict):
            return
        if "unresolved" in value:
            output[path + ".<unresolved>"] = value["unresolved"]
        if "type" in value:
            output[path + ".<type>"] = value["type"]
        kind = value.get("kind")
        if kind == "scalar":
            output[path] = value["value"]
        elif kind in ("pointer", "function"):
            if value.get("null"):
                output[path] = None
            elif "symbol" in value:
                symbol = value["symbol"]
                target_device = next(
                    (d["id"] for d in snapshot["devices"] if d["symbol"] == symbol), None
                )
                output[path] = {"symbol": target_device or symbol, "offset": value.get("offset", 0)}
                if value.get("ref") and symbol not in seen and not target_device:
                    visit(
                        objects.get(symbol, {}).get("value"), path + "->" + symbol, seen | {symbol}
                    )
            else:
                output[path] = {"unresolved_address": value.get("address")}
        for key, child in value.get("fields", {}).items():
            visit(child, path + "." + key, seen)
        for index, child in enumerate(value.get("items", [])):
            visit(child, f"{path}[{index}]", seen)

    visit(device.get("config"), "config", set())
    visit(device.get("api"), "api", set())
    return output


# Require an explicitly supplied compatible snapshot. Missing baseline is its own
# state, never an empty snapshot meaning all fields were added. Differences between
# artifacts are observations; causation still depends on matching build provenance.
def compare(snapshot, baseline):
    if baseline is None:
        return {
            "status": "unavailable",
            "message": "无可用基线 / No baseline snapshot",
            "devices": {},
        }
    if baseline.get("schema") != snapshot["schema"]:
        raise ValueError("Baseline schema is incompatible")
    if baseline["build"]["board"] != snapshot["build"]["board"]:
        raise ValueError("Baseline board differs; choose a matching build explicitly")
    previous = {device["id"]: device for device in baseline["devices"]}
    current = {device["id"]: device for device in snapshot["devices"]}
    changes = {}
    for key in sorted(previous.keys() | current.keys()):
        before, after = previous.get(key), current.get(key)
        if before is None or after is None:
            changes[key] = {"state": "added" if before is None else "removed", "fields": []}
            continue
        old, new = semantic_fields(baseline, before), semantic_fields(snapshot, after)
        fields = [
            {
                "path": name,
                "before_present": name in old,
                "before": old.get(name),
                "after_present": name in new,
                "after": new.get(name),
            }
            for name in sorted(old.keys() | new.keys())
            if old.get(name) != new.get(name) or (name in old) != (name in new)
        ]
        changes[key] = {
            "state": after["state"],
            "previous_state": before["state"],
            "fields": fields,
        }
    return {
        "status": "artifact_comparison",
        "message": "Artifact differences; patch attribution requires matching build provenance",
        "baseline_source": baseline["source"],
        "baseline_build": baseline["build"],
        "devices": changes,
    }
