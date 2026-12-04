# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Locate a source DTS block by exact path/label in an immutable build snapshot."""

import re
from pathlib import Path

from .evidence import VERSION, fingerprint, preview_identity, verify
from .selection import without_comments

TOKENS = re.compile(r'"(?:\\.|[^"\\])*"|&\{[^}]+\}|[{};]')
LABEL = r"[A-Za-z_][A-Za-z_0-9]*"
NAME = r"[A-Za-z_0-9,._+@-]+"
HEADER = re.compile(rf"(?:(?:{LABEL}):\s*)*(/|&\{{[^}}]+\}}|&{LABEL}|{NAME})")


# Locate lexical source blocks through exact paths/unique labels from the snapshot.
# The source block identifies a node; final properties still come from built DTS.
def source_blocks(text, nodes):
    """Read lexical block identity only; never evaluate DTS properties or C macros."""
    labels = {}
    for node in nodes.values():
        for label in node.get("labels", []):
            labels.setdefault(label, set()).add(node["path"])
    clean = without_comments(text)
    # Includes/defines do not establish lexical containment. Keep their line positions.
    clean = re.sub(
        r"^[ \t]*#(?:include|define|undef|if\w*|else|elif|endif|pragma|line|error|warning)\b"
        r"(?:[^\n]*\\\n)*[^\n]*",
        lambda match: re.sub(r"[^\n]", " ", match[0]),
        clean,
        flags=re.M,
    )
    stack, blocks = [], []
    boundary = 0
    for token in TOKENS.finditer(clean):
        if token[0] == "{":
            header = clean[boundary : token.start()].strip()
            header = re.sub(r"^/omit-if-no-ref/\s*", "", header)
            match = HEADER.fullmatch(header)
            path = None
            if match:
                name = match[1]
                if name.startswith("&{"):
                    path = name[2:-1]
                elif name.startswith("&"):
                    targets = labels.get(name[1:], set())
                    if len(targets) == 1:
                        path = next(iter(targets))
                elif name == "/":
                    path = "/"
                elif stack and stack[-1]["path"]:
                    path = stack[-1]["path"].rstrip("/") + "/" + name
            first = (
                boundary
                + len(clean[boundary : token.start()])
                - len(clean[boundary : token.start()].lstrip())
            )
            block = {
                "path": path,
                "header": header,
                "start": clean.count("\n", 0, first) + 1,
                "depth": len(stack),
            }
            stack.append(block)
            boundary = token.end()
        elif token[0] == "}":
            if not stack:
                raise ValueError("Unbalanced DTS source; save a complete node before previewing")
            block = stack.pop()
            block["end"] = clean.count("\n", 0, token.end()) + 1
            blocks.append(block)
            boundary = token.end()
        elif token[0] == ";":
            boundary = token.end()
    if stack:
        raise ValueError("Unbalanced DTS source; save a complete node before previewing")
    return blocks


def merged_subtree(nodes, path):
    """Render saved properties and containment; source declarations are not re-evaluated."""
    children = {}
    for name in nodes:
        if name != "/":
            children.setdefault(name.rsplit("/", 1)[0] or "/", []).append(name)

    def render(name, depth):
        node = nodes[name]
        indent = "\t" * depth
        label = "".join(label + ": " for label in node.get("labels", []))
        lines = [indent + label + (name.rsplit("/", 1)[-1] or "/") + " {"]
        for prop in node.get("properties", {}).values():
            lines.extend(indent + "\t" + line for line in prop.splitlines())
        for child in children.get(name, []):
            lines.extend(render(child, depth + 1))
        lines.append(indent + "};")
        return lines

    return "\n".join(render(path, 0)) if path in nodes else ""


# Join the selected node/subtree to final DTS and linked objects. An explicit path
# resolves ambiguity but is not proof that a source block participated in the build.
# Keep disabled, absent and non-instantiated states distinct from field values.
def query_node(snapshot, source, start, end, document_sha256=None, node_path=None):
    source = Path(source).resolve()
    if start < 1 or end < start:
        raise ValueError("Selection line numbers must be one-based and ordered")
    before = fingerprint(source)
    if document_sha256 and before != document_sha256:
        raise ValueError("Editor has unsaved changes; save it before selecting a DTS node")
    text = source.read_text(encoding="utf-8")
    nodes = {d["node"]["path"]: d["node"] for d in snapshot["devices"] if d.get("node")}
    if node_path:
        selected = {"path": node_path, "start": start, "end": end, "header": node_path}
    else:
        blocks = source_blocks(text, nodes)
        candidates = [b for b in blocks if b["start"] <= start and end <= b["end"]]
        if not candidates:
            raise ValueError("Put the cursor inside one DTS node or pass --node-path explicitly")
        selected = max(candidates, key=lambda block: block["depth"])
        if sum(b["start"] == selected["start"] for b in candidates) > 1:
            raise ValueError("Several nested nodes share this source line; pass --node-path")
        if (
            any(b["depth"] > selected["depth"] and start <= b["start"] <= end for b in blocks)
            and start != selected["start"]
        ):
            raise ValueError("Selection spans several DTS nodes; select one node")
        if selected["path"] is None:
            raise ValueError("Cannot resolve this DTS block exactly; pass --node-path explicitly")
    path = selected["path"]
    if not path.startswith("/") or "//" in path or any(p in (".", "..") for p in path.split("/")):
        raise ValueError("DTS node path must be an absolute normalized path")
    related = [
        dict(d)
        for d in snapshot["devices"]
        if d.get("node") and (d["id"] == path or d["id"].startswith(path.rstrip("/") + "/"))
    ]
    for device in related:
        fields = (
            snapshot["objects"].get(device.get("symbol"), {}).get("value", {}).get("fields", {})
        )
        device["data"] = fields.get("data")
    state = verify(snapshot)
    warnings = [
        "选区按路径或 label 定位；最终属性与 C 字段来自保存的构建，不代表当前源码块已生效。"
    ]
    if node_path:
        warnings.append("节点由显式路径选择；未证明当前选区对应此节点。")
    if state.get("build_graph_state") not in (None, "elf_target_completed"):
        warnings.append(
            "Latest build has not published a snapshot; it may be running or failed. "
            "Showing the previous result."
        )
    if state["status"] == "stale":
        warnings.append("快照已过期：当前源码或构建已变化。显示的仍是保存的构建结果。")
    if snapshot["build"]["source_correspondence"] not in (
        "recorded_success_observed_inputs_match", "recorded_build_graph_observed_inputs_match"
    ):
        warnings.append("构建时源码一致性未验证；此结果不能证明当前工作区产生了该 ELF。")
    if str(source) not in snapshot["inputs"]["files"]:
        warnings.append("所选文件不在快照记录的输入中；仅按节点身份查阅，未确认它参与了构建。")
    if path not in nodes:
        warnings.append(
            "该节点未出现在保存的 DTS 中；可能是新增、已删除或属于其他构建，不能推断禁用原因。"
        )
    if path in nodes and "property_details" not in nodes[path]:
        warnings.append("旧快照未保存逐属性位置；可查看节点来源列表，重新提取可补充最终属性来源。")
    if before != fingerprint(source):
        raise ValueError("Selected source changed while locating the node; retry")
    return {
        "schema": "zephyr-device-selection/1",
        "tool_version": VERSION,
        "snapshot_id": snapshot["id"],
        "identity": preview_identity(snapshot),
        "kind": "dts_node",
        "selection": {"file": str(source), "start": start, "end": end, "node": selected},
        "selected_path": path,
        "build": snapshot["build"],
        "freshness": state,
        "comparison": snapshot["comparison"],
        "devices": related,
        "all_devices": snapshot["devices"],
        "objects": snapshot["objects"],
        "warnings": warnings,
        "expansions": [],
        "invocations": [],
        "generated_objects": [],
        "precision": "explicit_node_path_to_saved_build"
        if node_path
        else "lexical_node_identity_to_saved_build",
        "node_state": "present_in_built_dts" if path in nodes else "absent_from_built_dts",
        "merged_dts": merged_subtree(nodes, path),
        "coverage": "Exact lexical path/label lookup; saved final properties, not overlay history. "
        "Macro-generated node names need an explicit path. No build or preprocessing.",
        "data_semantics": "ELF initializer only; mutable data is not live runtime state",
    }
