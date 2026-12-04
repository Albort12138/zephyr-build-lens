# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Standalone HTML presentation; no editor API or language model is required."""

import html
import json
import math
from pathlib import Path
from urllib.parse import quote


# Format target-width integer evidence in Python before JS Number can round 64-bit
# values. Keep raw/numeric evidence and add exact hex strings; negative typed values
# use two's complement plus a separate signed annotation.
def presentation(value, *, readable=False):
    """Format exact Python integers before a JavaScript consumer can round them."""
    # Also accept legacy Python-readable snapshots containing NaN/Infinity.
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)
    if isinstance(value, list):
        return [presentation(item, readable=readable) for item in value]
    if not isinstance(value, dict):
        return value
    result = {key: presentation(item, readable=readable) for key, item in value.items()}
    if value.get("kind") == "scalar" and type(value.get("value")) is int:
        number = value["value"]
        width = max(1, value.get("size", 0) * 2)
        bits = value.get("size", 0) * 8
        if number < 0 and bits:
            result["value_hex"] = f"0x{number % (1 << bits):0{width}x}"
            result["signed_value"] = str(number)
        else:
            result["value_hex"] = hex(number) if number < 0 else f"0x{number:0{width}x}"
        if readable:
            result["value"] = result["value_hex"]
    if "before_present" in value or "after_present" in value:
        for key in ("before", "after"):
            if type(value.get(key)) is int:
                result[key + "_hex"] = hex(value[key])
    return result


def source_page(path):
    lines = Path(path).read_text(errors="replace", encoding="utf-8").splitlines()
    body = "\n".join(
        f'<div id="L{i}"><a href="#L{i}">{i:5}</a> {html.escape(line)}</div>'
        for i, line in enumerate(lines, 1)
    )
    return (
        f'<!doctype html><meta charset="utf-8"><title>{html.escape(path)}</title>'
        '<style>body{background:#101a24;color:#e0e9f0;font:13px monospace}'
        'a{color:#6edbc5;text-decoration:none}div:target{background:#41514d}'
        'pre{line-height:1.6}</style>'
        f'<h3>{html.escape(path)}</h3>'
        '<p>Current source; may differ from build. Check freshness in Zephyr Build Lens.</p>'
        f'<pre>{body}</pre>'
    )


def render(snapshot):
    data = (
        json.dumps(presentation(snapshot), ensure_ascii=False, allow_nan=False)
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
    )
    template = (Path(__file__).parent / "resources/template.html").read_text(encoding="utf-8")
    return template.replace("__SNAPSHOT_DATA__", data)


def object_page(snapshot, name):
    from .model import walk

    obj = snapshot["objects"][name]
    refs = sorted({value["ref"] for value in walk(obj) if "ref" in value})
    links = ' · '.join(
        f'<a href="/object?name={quote(ref)}">{html.escape(ref)}</a>' for ref in refs
    )
    body = html.escape(json.dumps(presentation(obj, readable=True), indent=2,
                                  ensure_ascii=False, allow_nan=False))
    loc = obj.get("source")
    source = f'<a href="/source?path={quote(loc["path"])}#L{loc["line"]}">Source</a>' if loc else ''
    return (
        '<!doctype html><meta charset="utf-8"><style>'
        'body{background:#101820;color:#e3edf4;font:14px system-ui;padding:24px}'
        'a{color:#6edbc5}pre{white-space:pre-wrap;font:13px/1.6 monospace}</style>'
        f'<h1>{html.escape(name)}</h1><p>{source}</p><p>{links}</p>'
        '<p>Linked ELF initializer. Runtime state and the active union member are not inferred.</p>'
        f'<pre>{body}</pre>'
    )
