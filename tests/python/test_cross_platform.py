# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>

"""Portable compiler invocation contracts; fixtures never execute the named Windows tools."""

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from zephyr_build_lens.macro_trace import expansion_records
from zephyr_build_lens.selection import preprocess_command


class PortableCompilationDatabase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="lens space-")
        self.addCleanup(self.temp.cleanup)
        self.build = Path(self.temp.name).resolve()
        self.source = self.build / "driver.c"
        self.source.write_text("#define DEVICE(n) n\n", encoding="utf-8")

    def command(self, **options):
        entry = {"file": str(self.source), "directory": str(self.build), **options}
        (self.build / "compile_commands.json").write_text(json.dumps([entry]), encoding="utf-8")
        return preprocess_command(self.build, self.source)[0]

    def test_windows_executable_and_argument_array_preserve_paths_and_defines(self):
        compiler = r"C:\Program Files\Zephyr SDK\bin\arm-zephyr-eabi-gcc.exe"
        argv = [compiler, '-DNAME="hello world"', "-I", r"C:\repo space\include",
                "-c", str(self.source), "-o", str(self.build / "driver.obj")]
        result = self.command(arguments=argv)
        self.assertEqual(result[0], compiler)
        self.assertIn(argv[1], result)
        self.assertIn(argv[3], result)
        self.assertNotIn("-c", result)
        self.assertNotIn(str(self.build / "driver.obj"), result)
        self.assertEqual(result[-4:], ["-E", "-dD", "-o", "-"])

    def test_response_files_remove_output_side_effects_before_preprocessing(self):
        output = self.build / "keep.obj"
        output.write_bytes(b"existing")
        rsp = self.build / "flags.rsp"
        rsp.write_text('-DVALUE=7 -MD -MF "deps file.d" -o "keep.obj"', encoding="utf-8")
        result = self.command(arguments=["arm-zephyr-eabi-gcc", "@flags.rsp", "-c", str(self.source)])
        self.assertIn("-DVALUE=7", result)
        for arg in ("@flags.rsp", "-MD", "-MF", "deps file.d", "keep.obj"):
            self.assertNotIn(arg, result)
        self.assertEqual(output.read_bytes(), b"existing")

    def test_recursive_response_file_is_rejected(self):
        (self.build / "cycle.rsp").write_text("@cycle.rsp", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "[Cc]yclic|[Rr]ecursive"):
            self.command(arguments=["gcc", "@cycle.rsp", str(self.source)])

    def test_escaped_windows_line_markers_decode_to_real_path(self):
        filename = r"C:\repo space\driver.c"
        text = f'# 12 {json.dumps(filename)}\nint generated;\n'
        records, _ = expansion_records(text, self.build)
        expected = str((self.build / filename).resolve())
        self.assertEqual(records[0]["file"], expected)
        self.assertEqual(records[0]["line"], 12)

class PortableArgvContract(unittest.TestCase):
    def test_windows_command_roundtrips_spaces_quotes_and_backslashes(self):
        from zephyr_build_lens.build_commands import compile_arguments

        arguments = [r"C:\Program Files\SDK\bin\arm-zephyr-eabi-gcc.exe",
                     r"-IC:\workspace space\include", '-DNAME="hello world"', "",
                     "C:\\trailing space\\", 'embedded\\"quote', "-DUNICODE=设备"]
        entry = {"directory": ".", "command": subprocess.list2cmdline(arguments)}
        self.assertEqual(compile_arguments(entry, windows=True), arguments)
        entry["arguments"] = ["gcc", "explicit.c"]
        self.assertEqual(compile_arguments(entry, windows=True), entry["arguments"])

    def test_make_depfile_preserves_drive_letters_spaces_and_backslashes(self):
        from zephyr_build_lens.build_commands import make_dependencies

        text = 'C:/build/zephyr.dts: C:/repo\\ space/board.dts \\\n C:\\modules\\hal.h\n'
        self.assertEqual(make_dependencies(text), ['C:/repo space/board.dts', r'C:\modules\hal.h'])

    def test_ninja_inputs_decode_spaces_drive_colons_and_literal_dollars(self):
        from zephyr_build_lens.build_commands import ninja_dependencies

        line = "build build.ninja: RERUN_CMAKE | C$:/repo$ space/CMakeLists.txt literal$$.h $var"
        self.assertEqual(ninja_dependencies(line), ["C:/repo space/CMakeLists.txt", "literal$.h"])

    def test_response_file_changes_are_in_the_snapshot_input_manifest(self):
        from zephyr_build_lens.evidence import input_manifest, verify

        with tempfile.TemporaryDirectory() as folder:
            build = Path(folder)
            (build / "CMakeCache.txt").write_text("", encoding="utf-8")
            rsp = build / "flags.rsp"
            rsp.write_text("-DCONFIG=1", encoding="utf-8")
            (build / "compile_commands.json").write_text(json.dumps([{
                "directory": str(build), "file": "driver.c", "arguments": ["gcc", "@flags.rsp"]
            }]), encoding="utf-8")
            manifest = input_manifest(build, build)
            self.assertIn(str(rsp.resolve()), manifest["files"])
            rsp.write_text("-DCONFIG=2", encoding="utf-8")
            snapshot = {"inputs": manifest, "build": {"artifacts": {}, "source_correspondence": "test"}}
            self.assertIn(str(rsp.resolve()), verify(snapshot)["changed_inputs"])


class WindowsTranslationUnitIdentity(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.build = Path(temporary.name)

    def resolve(self, sources, selected):
        import ntpath
        from types import SimpleNamespace
        from unittest.mock import patch

        class WindowsPath:
            def __init__(self, value):
                self.value = ntpath.normpath(str(value))

            def __truediv__(self, value):
                return WindowsPath(ntpath.join(self.value, str(value)))

            def resolve(self):
                return self

            def __str__(self):
                return self.value

        entries = [{"file": source, "directory": "C:/repo", "arguments": [
            "C:/SDK/arm-zephyr-eabi-gcc.exe", "-c", source, "-o", "driver.obj",
        ]} for source in sources]
        (self.build / "compile_commands.json").write_text(json.dumps(entries), encoding="utf-8")
        with (
            patch("zephyr_build_lens.selection.Path", WindowsPath),
            patch("zephyr_build_lens.selection.os", SimpleNamespace(name="nt")),
        ):
            return preprocess_command(self.build, selected)

    def test_drive_alias_matches_exactly_one_compiled_source(self):
        command, directory = self.resolve(["c:/repo/driver.c"], "C:/repo/driver.c")
        self.assertIn("c:/repo/driver.c", command, "Original compiler arguments remain unchanged")
        self.assertEqual(directory, "C:/repo")

    def test_drive_alias_does_not_hide_duplicate_compile_entries(self):
        with self.assertRaisesRegex(ValueError, "exactly|one compiled"):
            self.resolve(["c:/repo/driver.c", "C:/repo/driver.c"], "C:/repo/driver.c")

    def test_distinct_drive_and_directory_case_are_not_merged(self):
        for source in ("D:/repo/driver.c", "C:/Repo/driver.c"):
            with self.subTest(source=source), self.assertRaisesRegex(ValueError, "one compiled"):
                self.resolve([source], "C:/repo/driver.c")


if __name__ == "__main__":
    unittest.main()
