# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Join final device handles to linked devices, retaining generated-source evidence."""

import re
from pathlib import Path

SEP = -32768
ENDS = 32767
GROUPS = ("required", "injected", "supported")


def _handles(image, graph, devices):
    table = image.elf.get_section_by_name(".symtab")
    anchors = table.get_symbol_by_name("_device_list_start") or []
    if len(anchors) != 1:
        return {}
    start = anchors[0]["st_value"]
    result = {}
    sizes = {graph["objects"][d["symbol"]]["size"] for d in devices if d.get("symbol")}
    if len(sizes) != 1:
        return {}
    for device in devices:
        obj = graph["objects"].get(device.get("symbol"), {})
        size = obj.get("size", 0)
        address = int(obj.get("address", "0"), 16)
        if not size or address < start or (address - start) % size:
            continue
        handle = 1 + (address - start) // size
        if handle in result or not 0 < handle < ENDS:
            return {}  # Ambiguous device layouts cannot establish a handle map.
        result[handle] = device
    return result


def _source(text, path, name, values):
    if text is None:
        return {"status": "missing"}
    match = re.search(r"\b" + re.escape(name) + r"\s*\[\s*\]\s*=\s*\{([^}]*)\}\s*;", text)
    if not match:
        return {"status": "missing"}
    magic = {"Z_DEVICE_DEPS_SEP": SEP, "Z_DEVICE_DEPS_ENDS": ENDS, "DEVICE_HANDLE_NULL": 0}
    tokens = [token.strip() for token in match[1].split(",") if token.strip()]
    try:
        generated = [magic[token] if token in magic else int(token, 0) for token in tokens]
    except ValueError:
        generated = None
    return {"status": "matched" if generated == values else "mismatch",
            "source": {"path": str(path), "line": text[:match.start()].count("\n") + 1},
            "declaration": match[0]}


def attach_dependencies(image, graph, devices, build):
    """Annotate deps targets; ELF values own groups, generated C only corroborates them.

    Handles index the linked device array (one-based), never devicetree ordinals.
    Only a complete two-separator/terminator sequence permits semantic links.
    """
    build = Path(build)
    path = build / "zephyr/device_deps.c"
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        text = None
    config = build / "zephyr/.config"
    dynamic = config.exists() and re.search(
        r"^CONFIG_DEVICE_DEPS_DYNAMIC=y$", config.read_text(), re.M)
    handles = _handles(image, graph, devices)
    targets = {graph["objects"].get(d.get("symbol"), {}).get("value", {}).get("fields", {})
               .get("deps", {}).get("ref") for d in devices}
    for name in targets - {None}:
        obj = graph["objects"].get(name)
        if obj is None:
            continue
        value = obj.get("value", {})
        items = value.get("items", [])
        values = [item.get("value") for item in items]
        deps = {"status": "unresolved", "groups": [], "dynamic": bool(dynamic),
                "generated_source": _source(text, path, name, values)}
        obj["dependencies"] = deps
        if (value.get("kind") != "array" or value.get("unresolved")
                or any(type(v) is not int for v in values) or not values
                or value.get("count") != len(values) or values[-1] != ENDS
                or values.count(SEP) != 2 or ENDS in values[:-1]
                or any(v < 0 and v != SEP for v in values)):
            deps["diagnostic"] = "Incomplete or invalid linked dependency array"
            continue
        groups = [{"kind": kind, "items": []} for kind in GROUPS]
        group = 0
        for index, handle in enumerate(values[:-1]):
            if handle == SEP:
                group += 1
                continue
            entry = {"index": index, "handle": handle}
            device = handles.get(handle)
            if device:
                entry["device"] = device["symbol"]
                if device.get("node"):
                    entry["path"] = device["node"]["path"]
            groups[group]["items"].append(entry)
        deps.update(status="resolved", groups=groups)
