# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Exercise reuse through real compiler preprocessing, including hidden source changes."""

import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from zephyr_build_lens import macro_trace
from zephyr_build_lens.selection import macro_definitions, without_comments


class TraceReuseContract(unittest.TestCase):
    def setUp(self):
        compiler = os.environ.get("DEVICE_PREVIEW_TEST_CC") or shutil.which("gcc")
        if compiler is None:
            self.skipTest("Set DEVICE_PREVIEW_TEST_CC to GCC")
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.source = self.root / "driver.c"
        self.header = self.root / "values.h"
        self.source.write_text(
            '#define MAKE(n) static int cfg = VALUE + (n);\n#include "values.h"\n'
        )
        self.header.write_text("#define VALUE 3\n#define A 0\n#define B 0\nMAKE(A)\n")
        self.command = [compiler, "-E", "-dD", str(self.source), "-o", "-"]
        self.environment = dict(os.environ)
        self.cache = self.root / "cache"

    def query(self):
        text = self.source.read_text()
        macro = next(item for item in macro_definitions(text)[0] if item["name"] == "MAKE")
        baseline, _ = macro_trace.expansion_records(
            macro_trace.run(self.command, self.root, self.environment), self.root
        )
        return macro_trace.trace_expansions(
            self.command,
            self.root,
            self.environment,
            self.source,
            macro,
            baseline,
            macro_trace.macro_segments(without_comments(text), macro),
            cache_directory=self.cache,
        )

    def test_repeat_reuses_verified_trace_but_still_runs_both_current_preprocessors(self):
        with patch("zephyr_build_lens.macro_trace.run", wraps=macro_trace.run) as compiler:
            first = self.query()
            self.assertEqual(compiler.call_count, 3)
            second = self.query()
            self.assertEqual(compiler.call_count, 5)
        self.assertEqual(first[:2], second[:2])
        self.assertFalse(first[2]["cache_hit"])
        self.assertTrue(second[2]["cache_hit"])
        self.assertTrue(second[2]["tokens_match"])

    def test_header_change_with_identical_emitted_tokens_invalidates_argument_mapping(self):
        first = self.query()
        self.header.write_text(self.header.read_text().replace("MAKE(A)", "MAKE(B)"))
        second = self.query()
        self.assertEqual(first[0], second[0], "Expanded C is deliberately identical")
        self.assertNotEqual(first[1][0]["arguments"], second[1][0]["arguments"])
        self.assertFalse(second[2]["cache_hit"])

    def test_value_compiler_options_and_environment_changes_invalidate(self):
        self.query()
        self.header.write_text(self.header.read_text().replace("VALUE 3", "VALUE 4"))
        self.assertFalse(self.query()[2]["cache_hit"])
        self.command.insert(1, "-std=c11")
        self.assertFalse(self.query()[2]["cache_hit"])
        self.environment["BUILD_LENS_TEST_CONTEXT"] = "changed"
        self.assertFalse(self.query()[2]["cache_hit"])

    def test_corrupt_or_unwritable_cache_falls_back_to_verified_compiler_result(self):
        self.query()
        for entry in self.cache.glob("*.json"):
            entry.write_text("{broken")
        self.assertFalse(self.query()[2]["cache_hit"])
        self.cache = self.root / "not-a-directory"
        self.cache.write_text("read-only-like location")
        self.assertTrue(self.query()[2]["tokens_match"])
        self.assertFalse(self.query()[2]["cache_hit"])


if __name__ == "__main__":
    unittest.main()
