# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Trace emitted macro tokens without changing workspace sources or compiling."""

import json
import re
import shutil
import subprocess
import uuid
from pathlib import Path

from .evidence import fingerprint
from .trace_cache import TraceCache

IDENTIFIER = r"[A-Za-z_][A-Za-z_0-9]*"
TOKENS = re.compile(
    r'(?:u8|u|U|L)?"(?:\\.|[^"\\])*"|(?:u|U|L)?\'(?:\\.|[^\'\\])*\'|'
    + IDENTIFIER
    + r"|(?:[0-9]|\.[0-9])(?:[eEpP][+-]|[A-Za-z_0-9.])*"
    + r"|##|<<=?|>>=?|<=|>=|==|!=|&&|\|\||->|\+\+|--|\.\.\.|[+*/%&|^=-]=|%:%:|<:|:>|<%|%>|%:|\S"
)


def expansion_records(text, directory):
    filename, number = "", 0
    records = []
    active = set()
    # Header line markers repeat thousands of times. Resolve each spelling once
    # within this preprocessor stream; a later query must resolve symlinks anew.
    filenames = {}
    marker_pattern = re.compile(r'^#\s+(\d+)\s+("(?:\\.|[^"\\\n])*")')
    define_pattern = re.compile(r"#define\s+(" + IDENTIFIER + r")")
    undef_pattern = re.compile(r"#undef\s+(" + IDENTIFIER + r")")
    for line in text.splitlines():
        marker = marker_pattern.match(line)
        if marker:
            number = int(marker[1])
            name = json.loads(marker[2])
            if name not in filenames:
                filenames[name] = (
                    str((Path(directory) / name).resolve()) if not name.startswith("<") else name
                )
            filename = filenames[name]
            continue
        define = define_pattern.match(line)
        undef = undef_pattern.match(line)
        if define:
            active.add(define[1])
        elif undef:
            active.discard(undef[1])
        elif line.strip() and not line.startswith("#"):
            records.append({"file": filename, "line": number, "text": line})
        number += 1
    return records, active


def run(command, directory, env, contents=None):
    process = subprocess.run(
        command, cwd=directory, env=env, input=contents, capture_output=True, timeout=60
    )
    if process.returncode != 0:
        raise ValueError(
            "Macro preprocessing failed; no build was run:\n"
            + process.stderr.decode(errors="replace")[-6000:]
        )
    # GCC directives-only output retains CRLF from source text. Windows text
    # output can add a second CR, which splitlines would count as an extra line.
    # Normalize at this boundary, before either line tracking or a second pass.
    return re.sub(r"\r+\n", "\n", process.stdout.decode(errors="replace"))


# Recognize conservative complete replacement-list segments while retaining source
# line positions. This is a bounded token parser, not a complete C/C++ syntax tree.
def macro_segments(text, macro):
    """Split a replacement list only at complete top-level C/macro boundaries."""
    lines = text.splitlines(keepends=True)
    raw = "".join(lines[macro["start"] - 1 : macro["end"]])
    head = re.match(r"\s*#\s*define\s+" + re.escape(macro["name"]) + r"(?:\([^)]*\))?", raw)
    raw = " " * head.end() + raw[head.end() :]
    raw = re.sub(r"\\(?=\r?\n)", " ", raw)
    matches = list(TOKENS.finditer(raw))
    parts, begin, depth = [], 0, 0
    for i, token in enumerate(matches):
        value = token[0]
        depth += (value in ("{", "(", "[")) - (value in ("}", ")", "]"))
        next_token = matches[i + 1][0] if i + 1 < len(matches) else None
        simple_call = i > begin + 1 and matches[begin + 1][0] == "("
        end = depth == 0 and (
            value == ";"
            or value == "}"
            and next_token != ";"
            or value == ")"
            and simple_call
            and next_token != ";"
        )
        if end or i == len(matches) - 1:
            first, last = matches[begin], token
            parts.append(
                {
                    "id": len(parts),
                    "token_start": begin,
                    "token_end": i + 1,
                    "start": macro["start"] + raw.count("\n", 0, first.start()),
                    "end": macro["start"] + raw.count("\n", 0, last.end()),
                    "text": raw[first.start() : last.end()],
                }
            )
            begin = i + 1
    return parts


def function_spans(tokens):
    """Find emitted function definitions, excluding calls and declarations without bodies."""
    result, depth, boundary = [], 0, 0
    for i, token in enumerate(tokens):
        if depth == 0 and token == "(" and i > 0 and re.fullmatch(IDENTIFIER, tokens[i - 1]):
            stop, level = i + 1, 1
            while stop < len(tokens) and level:
                level += (tokens[stop] == "(") - (tokens[stop] == ")")
                stop += 1
            while stop < len(tokens) and tokens[stop] == "__attribute__":
                stop += 1
                level = 0
                while stop < len(tokens):
                    level += (tokens[stop] == "(") - (tokens[stop] == ")")
                    stop += 1
                    if level == 0:
                        break
            if stop < len(tokens) and tokens[stop] == "{" and "=" not in tokens[boundary:i]:
                end, level = stop + 1, 1
                while end < len(tokens) and level:
                    level += (tokens[end] == "{") - (tokens[end] == "}")
                    end += 1
                if level == 0:
                    result.append(
                        {"symbol": tokens[i - 1], "start": boundary, "end": end, "kind": "function"}
                    )
        depth += (token in ("{", "(", "[")) - (token in ("}", ")", "]"))
        if depth == 0 and token in (";", "}"):
            boundary = i + 1
    return result


# Instrument only the selected definition in an in-memory directives-only stream.
# Unique marker tokens delimit invocations and optionally source segments. Original
# workspace files are never edited, and unsupported boundaries are rejected.
def instrument(text, directory, source, macro, begin, end, parts=()):
    """Mark only the selected active definition, retaining its original replacement tokens."""
    filename, number, count = "", 0, 0
    output = []
    params = macro["params"]
    filenames = {}
    marker_pattern = re.compile(r'^#\s+(\d+)\s+("(?:\\.|[^"\\\n])*")')
    definition_pattern = re.compile(
        r"(#define\s+" + re.escape(macro["name"]) + r")(\([^)]*\))?(.*)"
    )
    for line in text.splitlines(keepends=True):
        marker = marker_pattern.match(line)
        if marker:
            name = json.loads(marker[2])
            if name not in filenames:
                filenames[name] = str((Path(directory) / name).resolve())
            filename = filenames[name]
            number = int(marker[1])
            output.append(line)
            continue
        match = definition_pattern.match(line)
        if match and filename == str(source) and number == macro["start"]:
            if "..." in (match[2] or ""):
                raise ValueError("Variadic macro tracing is unsupported; no broad fallback is used")
            arguments = ", ".join("#" + param for param in params)
            body = match[3]
            if parts:
                body_tokens = TOKENS.findall(body)
                marked = []
                for part in parts:
                    marked.extend(
                        [
                            f"{begin}_PART_{part['id']}",
                            *body_tokens[part["token_start"] : part["token_end"]],
                            f"{end}_PART_{part['id']}",
                        ]
                    )
                body = " ".join(marked)
            line = f"{match[1]}{match[2] or ''} {begin}({arguments}) {body} {end}\n"
            count += 1
        output.append(line)
        number += 1
    if count > 1:
        raise ValueError("Selected definition appears repeatedly; macro provenance is ambiguous")
    return "".join(output), count


# Keep GCC include/conditional choices, instrument the selected macro, then expand
# the marked stream. Remove all markers and require exact equality with uninstrumented
# preprocessing tokens before accepting invocation or segment associations.
def trace_expansions(
    command, directory, env, source, macro, baseline, parts=(), *, cache_directory=None
):
    directives = run([*command, "-fdirectives-only"], directory, env)
    # Both compiler passes above remain current on every request. Expanded tokens alone
    # cannot identify invocation arguments: two different helper macros can emit the same
    # C. Include the directives-only stream, selected definition and segment positions too.
    compiler = shutil.which(command[0], path=env.get("PATH"))
    compiler_hash = fingerprint(compiler) if compiler else None
    cache = None
    if cache_directory is not None and compiler_hash:
        cache = TraceCache(
            cache_directory,
            source,
            macro["name"],
            {
                "command": command,
                "directory": str(Path(directory).resolve()),
                "source": str(source),
                "macro": macro,
                "parts": parts,
                "baseline": baseline,
                "directives": directives,
                "environment": env,
                "compiler": compiler_hash,
                "implementation": fingerprint(__file__),
                "cache_implementation": fingerprint(Path(__file__).with_name("trace_cache.py")),
            },
        )
        saved = cache.get()
        if saved is not None:
            return saved
    prefix = "Z_DEVICE_PREVIEW_" + uuid.uuid4().hex
    begin, end = prefix + "_BEGIN", prefix + "_END"
    marked, count = instrument(directives, directory, source, macro, begin, end, parts)
    if count == 0:
        return [], [], {"tokens_match": None, "definition_active": False}
    # GCC's documented two-pass directives-only mode retains actual include and conditional choices.
    # Prefix maps must also apply to contextual __FILE__ expansion in the second pass.
    options = [
        arg
        for arg in command
        if arg.startswith(
            (
                "-fmacro-prefix-map=",
                "-ffile-prefix-map=",
                "-std=",
                "-fexec-charset=",
            )
        )
    ]
    traced = run(
        [
            command[0],
            *options,
            "-E",
            "-fpreprocessed",
            "-fdirectives-only",
            "-x",
            "c",
            "-",
            "-o",
            "-",
        ],
        directory,
        env,
        marked.encode(),
    )
    records, _ = expansion_records(traced, directory)
    tokens, locations = [], []
    for record in records:
        parts = TOKENS.findall(record["text"])
        tokens.extend(parts)
        locations.extend([{"path": record["file"], "line": record["line"]}] * len(parts))
    clean, calls, stack = [], [], []
    index = 0
    while index < len(tokens):
        token = tokens[index]
        if token.startswith(begin + "_PART_"):
            part_id = int(token.removeprefix(begin + "_PART_"))
            if not stack:
                raise ValueError("Source segment outside macro invocation")
            stack[-1].setdefault("segments", []).append({"id": part_id, "start": len(clean)})
            index += 1
        elif token.startswith(end + "_PART_"):
            part_id = int(token.removeprefix(end + "_PART_"))
            segment = next(p for p in reversed(stack[-1]["segments"]) if p["id"] == part_id)
            segment["end"] = len(clean)
            index += 1
        elif token == begin:
            stop = index + 2
            while stop < len(tokens) and tokens[stop] != ")":
                stop += 1
            values = [json.loads(value) for value in tokens[index + 2 : stop] if value != ","]
            if len(values) != len(macro["params"]) or stop == len(tokens):
                raise ValueError("Macro trace argument boundary is unsupported")
            call = {
                "id": len(calls),
                "arguments": dict(zip(macro["params"], values, strict=True)),
                "source": locations[index],
                "start": len(clean),
            }
            calls.append(call)
            stack.append(call)
            index = stop + 1
        elif token == end:
            if not stack:
                raise ValueError("Unbalanced macro trace")
            stack.pop()["end"] = len(clean)
            index += 1
        else:
            clean.append(token)
            index += 1
    # Marker insertion is trustworthy only if it did not alter actual C tokens.
    # This equality is stronger than finding similarly named symbols in source text.
    original = TOKENS.findall("\n".join(record["text"] for record in baseline))
    if stack or clean != original:
        raise ValueError(
            "Macro tracing changed preprocessing tokens; refusing an uncertain association"
        )
    for call in calls:
        call["expanded"] = " ".join(clean[call["start"] : call["end"]])
    result = (
        clean,
        calls,
        {
            "tokens_match": True,
            "definition_active": True,
            "method": "gcc_directives_only_instrumentation",
            "source_segments_verified": bool(parts),
            "cache_hit": False,
            "coverage": "Emitted C tokens; conditional/directive-only uses are outside "
            "trace coverage",
        },
    )
    if cache is not None:
        cache.put(result)
    return result


# Recognize emitted declaration spans only for known saved object symbols. Matching
# a source name by similarity is not sufficient evidence that the object was linked.
def declaration_spans(tokens, candidates):
    spans = []
    for index, token in enumerate(tokens):
        if token not in candidates or index == 0:
            continue
        previous = tokens[index - 1]
        if previous in ("&", "=", ".", "(", ",", "{", "return"):
            continue
        if not re.fullmatch(IDENTIFIER, previous) and previous not in ("*", ")"):
            continue
        after = index + 1
        while after < len(tokens):
            if tokens[after] == "__attribute__":
                after += 1
            if after < len(tokens) and tokens[after] in ("[", "("):
                opening = tokens[after]
                closing = "]" if opening == "[" else ")"
                depth = 1
                after += 1
                while after < len(tokens) and depth:
                    depth += (tokens[after] == opening) - (tokens[after] == closing)
                    after += 1
                continue
            break
        if after >= len(tokens) or tokens[after] not in ("=", ";"):
            continue
        stop, depth = after, 0
        while stop < len(tokens):
            current = tokens[stop]
            depth += (current in ("{", "(", "[")) - (current in ("}", ")", "]"))
            if current == ";" and depth == 0:
                break
            stop += 1
        spans.append(
            {
                "object": token,
                "start": index,
                "end": stop + 1,
                "initializer": after + 1 if tokens[after] == "=" else None,
            }
        )
    return spans


# Recover supported designated-initializer paths around a macro use. Unknown or
# ambiguous forms stay unresolved; this does not implement general C evaluation.
def initializer_field(tokens):
    """Follow explicit C field designators only; positional/array initialization stays unclaimed."""
    frames = []
    field, pending = [], []
    parens, brackets = 0, 0
    index = 0
    while index < len(tokens):
        token = tokens[index]
        if token == "[":
            brackets += 1
        elif token == "]":
            brackets -= 1
        if brackets or token == "]":
            index += 1
            continue
        if (
            token == "."
            and (pending or not field)
            and index + 1 < len(tokens)
            and re.fullmatch(IDENTIFIER, tokens[index + 1])
        ):
            pending.append(tokens[index + 1])
            index += 2
            continue
        if token == "=" and pending:
            field, pending = pending, []
        elif token == "{":
            frames.append((field, parens))
            field, pending = [], []
        elif token == "}":
            if not frames:
                return []
            field, _ = frames.pop()
            pending = []
        elif token == "(":
            parens += 1
        elif token == ")":
            parens -= 1
        elif token == "," and frames and parens == frames[-1][1]:
            field, pending = [], []
        index += 1
    return [name for path, _ in frames for name in path] + field if frames and not brackets else []


def field_value(value, path):
    if not path:
        return value
    fields = value.get("fields", {})
    if path[0] in fields:
        return field_value(fields[path[0]], path[1:])
    matches = [
        field_value(child, path) for key, child in fields.items() if key.startswith("<anonymous")
    ]
    matches = [match for match in matches if match is not None]
    return matches[0] if len(matches) == 1 else None
