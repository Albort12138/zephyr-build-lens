# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Preprocessor marker handling remains bounded when headers are visited repeatedly."""

import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from zephyr_build_lens.macro_trace import expansion_records, instrument, run


class CompilerOutputNewlines(unittest.TestCase):
    def test_windows_retained_crlf_does_not_shift_selected_definition(self):
        source = Path(__file__).resolve().parent / "driver.c"
        for newline in ("\n", "\r\n", "\r\r\n"):
            with self.subTest(newline=repr(newline)):
                # directives-only retains source CRLF, and Windows text output
                # can add another CR. There are still 494 source lines here.
                stream = f'# 1 {json.dumps(str(source))}\r\n'
                stream += ("/* source comment */" + newline) * 312
                stream += "\r\n" * 182
                stream += "#define GPIO_MCUX_LPC(n) int device_##n;\r\n"
                stream += "GPIO_MCUX_LPC(0)\r\n"
                completed = subprocess.CompletedProcess(
                    ["gcc"], 0, stream.encode(), b""
                )
                with patch("zephyr_build_lens.macro_trace.subprocess.run", return_value=completed):
                    text = run(["gcc"], source.parent, {})
                records, active = expansion_records(text, source.parent)
                self.assertIn("GPIO_MCUX_LPC", active)
                invocation = next(
                    row for row in records if row["text"] == "GPIO_MCUX_LPC(0)"
                )
                self.assertEqual(invocation["line"], 496)
                marked, count = instrument(
                    text,
                    source.parent,
                    source,
                    {"name": "GPIO_MCUX_LPC", "params": ["n"], "start": 495},
                    "BEGIN",
                    "END",
                )
                self.assertEqual(count, 1)
                self.assertIn("BEGIN(#n)", marked)

    def test_escaped_c_string_contents_are_preserved(self):
        stream = b'const char *value = "\\r\\n";\r\r\n'
        completed = subprocess.CompletedProcess(["gcc"], 0, stream, b"")
        with patch("zephyr_build_lens.macro_trace.subprocess.run", return_value=completed):
            self.assertEqual(run(["gcc"], ".", {}), 'const char *value = "\\r\\n";\n')


class MarkerContract(unittest.TestCase):
    def test_repeated_header_markers_resolve_once_per_stream(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            source = root / 'driver.c'
            text = '# 1 "driver.c"\n#define DEVICE(n) int value_##n;\n'
            text += ('# 1 "shared.h"\nint shared;\n' * 100)
            resolve = Path.resolve
            with patch.object(Path, 'resolve', autospec=True, side_effect=resolve) as lookups:
                records, active = expansion_records(text, root)
                self.assertEqual(len(records), 100)
                self.assertEqual(records[0], {'file': str(root / 'shared.h'), 'line': 1, 'text': 'int shared;'})
                self.assertEqual(active, {'DEVICE'})
                self.assertLessEqual(lookups.call_count, 2)
            with patch.object(Path, 'resolve', autospec=True, side_effect=resolve) as lookups:
                marked, count = instrument(text, root, source,
                    {'name': 'DEVICE', 'params': ['n'], 'start': 1}, 'BEGIN', 'END')
                self.assertEqual(count, 1)
                self.assertRegex(marked, r'#define DEVICE\(n\) BEGIN\(#n\)\s+int value_##n; END')
                self.assertLessEqual(lookups.call_count, 2)

    def test_path_resolution_is_not_cached_across_queries(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            first, second = root / 'first.h', root / 'second.h'
            first.touch()
            second.touch()
            link = root / 'shared.h'
            try:
                link.symlink_to(first)
            except (OSError, NotImplementedError) as error:
                if isinstance(error, NotImplementedError) or getattr(error, "winerror", None) == 1314:
                    self.skipTest("This host cannot create the symlink required by this test")
                raise
            text = '# 1 "shared.h"\nint value;\n'
            self.assertEqual(expansion_records(text, root)[0][0]['file'], str(first))
            link.unlink()
            link.symlink_to(second)
            self.assertEqual(expansion_records(text, root)[0][0]['file'], str(second))
