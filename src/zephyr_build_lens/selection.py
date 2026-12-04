# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Resolve editor selections using compiler expansion sites and linked declarations."""

import json
import os
import re
from pathlib import Path

from .build_commands import compile_arguments, compiler_name
from .evidence import VERSION, fingerprint, preview_identity, verify
from .macro_trace import (
    IDENTIFIER,
    TOKENS,
    declaration_spans,
    expansion_records,
    field_value,
    function_spans,
    initializer_field,
    macro_segments,
    run,
    trace_expansions,
)


def without_comments(text):
    pattern = r'/\*.*?\*/|//[^\n]*|"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\''
    return re.sub(
        pattern,
        lambda m: re.sub(r"[^\n]", " ", m[0]) if m[0].startswith(("/*", "//")) else m[0],
        text,
        flags=re.S,
    )


def macro_definitions(text):
    lines = without_comments(text).splitlines()
    # Conditional branches and #undef/redefinition can repeat a name. A source
    # position selects the definition; preprocessing decides whether it is active.
    definitions = []
    occupied = set()
    index = 0
    while index < len(lines):
        start = index
        line = lines[index]
        if re.match(r"\s*#\s*define\s+", line):
            while line.rstrip().endswith("\\") and index + 1 < len(lines):
                index += 1
                line = line.rstrip()[:-1] + lines[index]
            match = re.match(r"\s*#\s*define\s+(" + IDENTIFIER + r")(\([^)]*\))?(.*)", line)
            if match:
                name, params, body = match.groups()
                definitions.append({
                    "name": name,
                    "start": start + 1,
                    "end": index + 1,
                    "params": re.findall(IDENTIFIER, params or ""),
                    "body": body,
                })
                occupied.update(range(start + 1, index + 2))
        index += 1
    return definitions, occupied


def source_path_key(source):
    """Compare source identities without rewriting compiler arguments."""
    resolved = str(Path(source).resolve())
    # Preserve directory-name case, including Windows case-sensitive directories.
    if os.name == "nt":
        return re.sub(r"^[a-z]:", lambda match: match[0].upper(), resolved, flags=re.I)
    return resolved


# Reuse the actual compilation database, expanding response files first. Remove
# object/dependency output options and request preprocessing only. A header needs
# a real translation unit; the core does not invent a standalone compile context.
def preprocess_command(build, source, translation_unit=None):
    commands = json.loads((build / "compile_commands.json").read_text(encoding="utf-8"))
    target = source_path_key(translation_unit or source)
    matches = [
        entry
        for entry in commands
        if source_path_key(Path(entry["directory"]) / entry["file"]) == target
    ]
    if len(matches) != 1:
        raise ValueError(
            "Select one compiled C source/translation unit; headers need --translation-unit\n"
            f"Selected source: {target}\nCompile command matches: {len(matches)}"
        )
    entry = matches[0]
    argv = compile_arguments(entry)
    if not re.search(r"(?:gcc|clang|cc)(?:-[0-9.]+)?$", compiler_name(argv[0])):
        raise ValueError(
            "Compiler wrappers are unsupported; use a direct GCC/Clang compile command"
        )
    args, index = [argv[0]], 1
    while index < len(argv):
        arg = argv[index]
        if arg in ("-o", "--output", "-MF", "-MT", "-MQ", "-MJ"):
            if index + 1 >= len(argv):
                raise ValueError("Missing compiler output option argument")
            index += 2
            continue
        if arg in ("-c", "-S", "-E", "-MD", "-MMD", "-MP", "-MG", "-M", "-MM", "-P"):
            index += 1
            continue
        if arg.startswith(("-MF", "-MT", "-MQ", "-MJ", "-save-temps", "-fdump-", "-Wp,-M", "--output=")):
            index += 1
            continue
        if arg.startswith("-o"):
            index += 1
            continue
        args.append(arg)
        index += 1
    args.extend(("-E", "-dD", "-o", "-"))
    return args, entry["directory"]


def declared_symbols(text, candidates):
    return {span["object"] for span in declaration_spans(TOKENS.findall(text), candidates)}


# Bind one source macro selection to a saved object graph. Current emitted tokens
# establish declaration/invocation order; saved ELF bytes supply field values.
# Source drift or unverified correspondence lowers the precision rather than hiding it.
def query_selection(snapshot, source, start, end, document_sha256=None, translation_unit=None):
    source = Path(source).resolve()
    if start < 1 or end < start:
        raise ValueError("Selection line numbers must be one-based and ordered")
    text = source.read_text(encoding="utf-8")
    definitions, _ = macro_definitions(text)
    selected = [
        item for item in definitions if item["start"] <= end and item["end"] >= start
    ]
    if len(selected) != 1:
        raise ValueError("Select exactly one #define, or put the cursor within its continued body")
    macro = selected[0]
    state = verify(snapshot)
    result = {
        "schema": "zephyr-device-selection/1",
        "tool_version": VERSION,
        "snapshot_id": snapshot["id"],
        "identity": preview_identity(snapshot),
        "selection": {"file": str(source), "start": start, "end": end, "macro": macro},
        "build": snapshot["build"],
        "freshness": state,
        "comparison": snapshot["comparison"],
        "devices": [],
        "objects": snapshot["objects"],
        "all_devices": snapshot["devices"],
        "expansions": [],
        "invocations": [],
        "generated_objects": [],
        "warnings": [],
        "precision": "compiler_instrumented_emitted_tokens",
        "data_semantics": "ELF initializer only; mutable data is not live runtime state",
    }
    if document_sha256 and document_sha256 != fingerprint(source):
        raise ValueError("Editor has unsaved changes; save it before requesting compiler expansion")
    if state.get("build_graph_state") not in (None, "elf_target_completed"):
        result["warnings"].append(
            "Latest build has not published a snapshot; it may be running or failed. "
            "Showing the previous result."
        )
    if state["status"] == "stale":
        result["warnings"].append(
            "快照已过期：当前源码或构建与保存快照不同。字段仍来自保存的 ELF。"
        )
    if snapshot["build"]["source_correspondence"] not in (
        "recorded_success_observed_inputs_match", "recorded_build_graph_observed_inputs_match"
    ):
        result["warnings"].append("构建时源码一致性未验证：当前宏展开与旧 ELF 的关系属于候选关联。")
        result["precision"] = "current_expansion_to_historical_elf_candidate"
    before = fingerprint(source)
    command, directory = preprocess_command(
        Path(snapshot["build"]["directory"]), source, translation_unit
    )
    env = dict(os.environ)
    env.pop("DEPENDENCIES_OUTPUT", None)
    env.pop("SUNPRO_DEPENDENCIES", None)
    baseline, _ = expansion_records(run(command, directory, env), directory)
    parts = macro_segments(without_comments(text), macro)
    cache_directory = Path(snapshot["build"]["directory"]) / "build-lens/cache/macro-trace"
    try:
        tokens, calls, trace = trace_expansions(
            command,
            directory,
            env,
            source,
            macro,
            baseline,
            parts,
            cache_directory=cache_directory,
        )
    except ValueError:
        tokens, calls, trace = trace_expansions(
            command, directory, env, source, macro, baseline, cache_directory=cache_directory
        )
        parts = []
        result["warnings"].append("细分源码关联未通过 token 校验，仅保留整体宏关联。")
    result["source_segments"] = [{**part, "symbols": []} for part in parts]
    result["selection"]["macro"]["source_text"] = "".join(
        text.splitlines(keepends=True)[macro["start"] - 1 : macro["end"]]
    )
    if before != fingerprint(source):
        raise ValueError("Selected source changed during preprocessing; retry")
    result["macro_trace"] = trace
    if not trace["definition_active"]:
        result["warnings"].append("所选宏定义未进入本次预处理条件分支。")
    spans = declaration_spans(tokens, set(snapshot["objects"]))
    functions = function_spans(tokens)
    function_info = {}

    def collect_functions(value):
        if isinstance(value, dict):
            if value.get("kind") == "function" and value.get("symbol"):
                function_info[value["symbol"]] = value
            for child in value.values():
                collect_functions(child)
        elif isinstance(value, list):
            for child in value:
                collect_functions(child)

    collect_functions(snapshot["objects"])
    # Build the inverse object-to-device relation. Shared API/descriptor symbols
    # can legitimately map one macro expansion to several device instances.
    owners = {}
    for device in snapshot["devices"]:
        for symbol in device["objects"]:
            owners.setdefault(symbol, []).append(device["id"])
    matched_devices = set()
    generated = set()
    for call in calls:
        objects = list(
            dict.fromkeys(
                span["object"]
                for span in spans
                if call["start"] <= span["start"] and span["end"] <= call["end"]
            )
        )
        ordered = [
            {"symbol": span["object"], "kind": "object", **span}
            for span in spans
            if span["object"] in objects
        ]
        ordered += [
            span
            for span in functions
            if call["start"] <= span["start"] and span["end"] <= call["end"]
        ]
        ordered.sort(key=lambda item: item["start"])
        sequence = []
        for span in ordered:
            if not (call["start"] <= span["start"] and span["end"] <= call["end"]):
                continue
            part = next(
                (
                    p
                    for p in call.get("segments", [])
                    if p["start"] <= span["start"] and span["end"] <= p["end"]
                ),
                None,
            )
            origin = parts[part["id"]] if part else None
            sequence.append(
                {
                    "symbol": span["symbol"],
                    "kind": span["kind"],
                    "expanded": " ".join(tokens[span["start"] : span["end"]]),
                    "source_range": {
                        "path": str(source),
                        "start": origin["start"],
                        "end": origin["end"],
                    }
                    if origin
                    else None,
                    "function": function_info.get(span["symbol"])
                    if span["kind"] == "function"
                    else None,
                }
            )
            if origin:
                result["source_segments"][origin["id"]]["symbols"].append(span["symbol"])
        call["declaration_sequence"] = sequence
        call["segments"] = [
            {
                "source": {
                    "path": str(source),
                    "start": parts[p["id"]]["start"],
                    "end": parts[p["id"]]["end"],
                },
                "text": parts[p["id"]]["text"],
                "expanded": " ".join(tokens[p["start"] : p["end"]]),
                "entries": [
                    entry
                    for entry in sequence
                    if entry["source_range"]
                    and entry["source_range"]["start"] == parts[p["id"]]["start"]
                ],
            }
            for p in call.get("segments", [])
        ]
        call["generated_objects"] = objects
        call["devices"] = sorted({device for name in objects for device in owners.get(name, [])})
        generated.update(objects)
        # Some macros emit initializer fragments rather than whole devices. Associate
        # these with their enclosing saved object/field when the token context supports it.
        enclosing = [
            span
            for span in spans
            if span["initializer"] is not None
            and span["initializer"] <= call["start"]
            and call["end"] <= span["end"]
        ]
        if enclosing:
            span = min(enclosing, key=lambda item: item["end"] - item["start"])
            path = initializer_field(tokens[span["initializer"] : call["start"]])
            value = (
                field_value(snapshot["objects"][span["object"]].get("value", {}), path)
                if path
                else None
            )
            call["context"] = {
                "kind": "initializer",
                "object": span["object"],
                "field": path,
                "elf_value": value,
            }
            call["devices"] = sorted(set(call["devices"]) | set(owners.get(span["object"], [])))
        else:
            since = call["start"] - 1
            while since >= 0 and tokens[since] not in (";", "}"):
                since -= 1
            previous = tokens[since + 1 : call["start"]]
            call["context"] = {
                "kind": "static_assert" if "_Static_assert" in previous else "expression"
            }
        call["kind"] = "declarations" if objects else call["context"]["kind"]
        matched_devices.update(call["devices"])
        result["expansions"].append(
            {
                "source": call["source"],
                "declarations": objects,
                "text": call["expanded"],
            }
        )
        call.pop("start")
        call.pop("end")
    result["invocations"] = calls
    result["generated_objects"] = sorted(generated)
    result["kind"] = "declarations" if generated else "expression" if calls else "not_expanded"
    for device in snapshot["devices"]:
        if device["id"] not in matched_devices:
            continue
        item = dict(device)
        root = snapshot["objects"].get(device["symbol"], {})
        fields = root.get("value", {}).get("fields", {})
        item["data"] = fields.get("data")
        item["matched_declarations"] = sorted(set(device["objects"]) & generated)
        result["devices"].append(item)
    if trace["definition_active"] and not calls:
        result["warnings"].append(
            "所选宏没有输出可追踪的 C token；条件指令中的使用不在追踪范围内。"
        )
    result["freshness"] = verify(snapshot)
    if result["freshness"]["status"] == "stale":
        result["precision"] = "current_expansion_to_stale_snapshot_candidate"
        if state["status"] != "stale":
            result["warnings"].append(
                "预处理期间发现快照输入变化；ELF 字段与当前展开仅作候选关联。"
            )
    result["compiler"] = {
        "command": command,
        "directory": directory,
        "source_sha256": before,
        "semantics": "Preprocessor only; current source expansion, no compilation/linking",
    }
    result["coverage"] = (
        "Per-invocation emitted tokens, checked against uninstrumented preprocessing; "
        "initializer fields require explicit C designators; directive-only uses are not traced"
    )
    return result
