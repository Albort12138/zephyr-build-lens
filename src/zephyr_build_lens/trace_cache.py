# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Bounded, disposable storage for traces of identical compiler preprocessing inputs."""

import contextlib
import hashlib
import json
import tempfile
from pathlib import Path


def content_hash(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()


class TraceCache:
    """Reuse only token-validated traces; storage failures behave as cache misses."""

    max_entry_bytes = 32 * 1024 * 1024

    def __init__(self, directory, source, macro, inputs):
        self.directory = Path(directory)
        # One slot per selected definition avoids retaining every revision of a macro.
        self.path = self.directory / (content_hash([str(source), macro]) + ".json")
        self.key = content_hash(inputs)

    def get(self):
        try:
            if self.path.stat().st_size > self.max_entry_bytes:
                return None
            entry = json.loads(self.path.read_text(encoding="utf-8"))
            payload = entry["payload"]
            if (
                entry["schema"] == "zephyr-build-lens-trace-cache/1"
                and entry["key"] == self.key
                and entry["payload_sha256"] == content_hash(payload)
                and len(payload) == 3
                and isinstance(payload[0], list)
                and all(isinstance(token, str) for token in payload[0])
                and isinstance(payload[1], list)
                and all(isinstance(call, dict) for call in payload[1])
                and payload[2].get("tokens_match") is True
            ):
                payload[2]["cache_hit"] = True
                payload[2]["cache_validation"] = "identical_current_preprocessor_inputs"
                return tuple(payload)
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            pass
        return None

    def put(self, payload):
        if payload[2].get("tokens_match") is not True:
            return
        temporary = None
        try:
            value = json.dumps(
                {
                    "schema": "zephyr-build-lens-trace-cache/1",
                    "key": self.key,
                    "payload_sha256": content_hash(payload),
                    "payload": payload,
                },
                ensure_ascii=False,
            ).encode("utf-8")
            if len(value) > self.max_entry_bytes:
                return
            self.directory.mkdir(parents=True, exist_ok=True)
            # Independent processes must not share a fixed .tmp filename.
            with tempfile.NamedTemporaryFile(
                dir=self.directory, suffix=".tmp", delete=False
            ) as out:
                temporary = Path(out.name)
                out.write(value)
            temporary.replace(self.path)
            # Timestamps choose eviction order only; they never establish input identity.
            entries = sorted(self.directory.glob("*.json"), key=lambda path: path.stat().st_mtime)
            size = sum(path.stat().st_size for path in entries)
            while len(entries) > 8 or size > 64 * 1024 * 1024:
                oldest = entries.pop(0)
                size -= oldest.stat().st_size
                oldest.unlink()
        except OSError:
            pass
        finally:
            if temporary is not None:
                with contextlib.suppress(OSError):
                    temporary.unlink(missing_ok=True)
