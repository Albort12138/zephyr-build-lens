# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Select macro definitions against a compiled multi-instance fixture."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from zephyr_build_lens.elf import Image
from zephyr_build_lens.evidence import fingerprint
from zephyr_build_lens.model import join_devices
from zephyr_build_lens.selection import (
    declared_symbols,
    macro_definitions,
    preprocess_command,
    query_selection,
)


class MacroSelectionContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        compiler = os.environ.get("DEVICE_PREVIEW_TEST_CC") or shutil.which("arm-zephyr-eabi-gcc")
        if compiler is None:
            raise unittest.SkipTest("Set DEVICE_PREVIEW_TEST_CC to an ELF compiler")
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        cls.root = Path(cls.temp.name).resolve()
        cls.build = cls.root / "build"
        cls.build.mkdir()
        cls.source = cls.root / "driver.c"
        (cls.root / "device.h").write_text("""
struct config { int voltage; const int *modes; unsigned int pwm_mask, pwm_value;
 int (*init)(void); };
struct data { int enabled; };
struct device { const void *config; void *data; const void *api; };
#define DEVICE(n, c, d) const struct device __device_dts_ord_##n = { c, d, 0 };
""")
        cls.source.write_text("""#include "device.h"
#define PWM_MASK(n) ((n) << 4)
#define PWM_VALUE(n) (n)
#define PWM(n, op) PWM_ ## op(n)
#define CHILD(n) \\
    static const struct config cfg_##n = { .voltage = 825000, \\
        .modes = (const int[]){ 1, 2 }, \\
        .pwm_mask = PWM(n, MASK), .pwm_value = PWM(n, VALUE) }; \\
    static struct data data_##n; \\
    DEVICE(n, &cfg_##n, &data_##n)
#define PARENT(n) \\
    static int pmu_powercon_parent_init_0(void) { return 0; } \\
    static const struct config parent_cfg_##n = { .voltage = 100, \\
        .init = pmu_powercon_parent_init_0 }; \\
    DEVICE(n, &parent_cfg_##n, 0) \\
    CHILD(2) CHILD(3)
#define OTHER(n) \\
    static const struct config other_cfg_##n = { 3300000 }; \\
    DEVICE(n, &other_cfg_##n, 0)
#define IGNORE(x) 0
#if 0
#define INACTIVE(n) static const struct config inactive_##n = { 1 };
#endif
PARENT(1)
OTHER(4)
static int ignored = IGNORE(PARENT(5));
int main(void) { return ignored; }
""")
        cls.elf = cls.build / "fixture.elf"
        subprocess.run(
            [
                compiler,
                "-g",
                "-O0",
                "-nostdlib",
                "-Wl,-e,main",
                "-o",
                str(cls.elf),
                str(cls.source),
            ],
            capture_output=True,
            check=True,
        )
        image = Image(cls.elf)
        try:
            graph = image.extract()
        finally:
            image.close()
        nodes = [
            {
                "path": f"/rail{n}",
                "ordinal": n,
                "status": "okay",
                "sources": [],
                "compatible": [],
                "labels": [],
            }
            for n in range(1, 5)
        ]
        cls.snapshot = {
            "id": "compiled-fixture",
            "objects": graph["objects"],
            "devices": join_devices(graph, nodes),
            "inputs": {"files": {str(cls.source): fingerprint(cls.source)}},
            "build": {
                "board": "fixture",
                "directory": str(cls.build),
                "source_correspondence": "unverified_legacy_build",
                "artifacts": {str(cls.elf): fingerprint(cls.elf)},
            },
            "comparison": {"status": "unavailable"},
        }
        cls.object_path, cls.dep_path = cls.build / "driver.obj", cls.build / "driver.d"
        cls.object_path.write_bytes(b"existing object")
        cls.dep_path.write_bytes(b"existing dependencies")
        cls.command = {
            "directory": str(cls.root),
            "file": str(cls.source),
            "arguments": [
                compiler,
                "-g",
                "-O0",
                "-c",
                str(cls.source),
                "-o",
                str(cls.object_path),
                "-MD",
                "-MF",
                str(cls.dep_path),
            ],
        }
        (cls.build / "compile_commands.json").write_text(json.dumps([cls.command]))

    def query(self, name):
        definitions, _ = macro_definitions(self.source.read_text())
        definition = next(item for item in definitions if item["name"] == name)
        return query_selection(self.snapshot, self.source, definition["start"], definition["end"])

    def test_parent_selection_includes_nested_instances_but_not_other_macro(self):
        result = self.query("PARENT")
        self.assertEqual({d["id"] for d in result["devices"]}, {"/rail1", "/rail2", "/rail3"})
        self.assertTrue(result["expansions"])
        self.assertIn("candidate", result["precision"])

    def test_macro_sequence_includes_functions_in_compiler_order(self):
        result = self.query("PARENT")
        sequence = result["invocations"][0].get("declaration_sequence", [])
        names = [entry["symbol"] for entry in sequence]
        self.assertTrue(names, "Macro preview needs an ordered declaration sequence")
        self.assertEqual(
            names[:3], ["pmu_powercon_parent_init_0", "parent_cfg_1", "__device_dts_ord_1"]
        )
        self.assertEqual(sequence[0]["kind"], "function")
        self.assertIn("return 0", sequence[0]["expanded"])
        self.assertTrue(result["source_segments"])
        self.assertTrue(any(part["symbols"] for part in result["source_segments"]))

    def test_expression_macro_exposes_each_call_and_its_elf_field(self):
        result = self.query("PWM")
        self.assertEqual({d["id"] for d in result["devices"]}, {"/rail2", "/rail3"})
        self.assertEqual(len(result["invocations"]), 4)
        mask = next(
            call for call in result["invocations"] if call["arguments"] == {"n": "2", "op": "MASK"}
        )
        self.assertEqual(mask["generated_objects"], [])
        self.assertEqual(mask["context"]["object"], "cfg_2")
        self.assertEqual(mask["context"]["field"], ["pwm_mask"])
        self.assertEqual(mask["context"]["elf_value"]["value"], 32)
        self.assertTrue(result["macro_trace"]["tokens_match"])

    def test_child_selection_excludes_parent_and_unrelated_devices(self):
        result = self.query("CHILD")
        self.assertEqual({d["id"] for d in result["devices"]}, {"/rail2", "/rail3"})
        self.assertTrue(all(d["data"].get("ref") for d in result["devices"]))

    def test_generator_exposes_config_data_and_device_for_each_instance(self):
        result = self.query("CHILD")
        self.assertEqual(len(result["invocations"]), 2)
        child = next(call for call in result["invocations"] if call["arguments"] == {"n": "2"})
        self.assertEqual(set(child["generated_objects"]), {"cfg_2", "data_2", "__device_dts_ord_2"})
        self.assertEqual(child["devices"], ["/rail2"])

    def test_macro_used_before_undef_still_has_output(self):
        original = self.source.read_text()
        try:
            self.source.write_text(original + "\n#undef PWM\n")
            self.assertEqual(len(self.query("PWM")["invocations"]), 4)
        finally:
            self.source.write_text(original)

    def test_changed_preprocessing_semantics_rejects_association(self):
        original = self.source.read_text()
        try:
            self.source.write_text(original + "\nconst char *base_file = __BASE_FILE__;\n")
            with self.assertRaisesRegex(ValueError, "changed preprocessing tokens"):
                self.query("PWM")
        finally:
            self.source.write_text(original)

    def test_other_macro_has_a_different_instance_set(self):
        self.assertEqual([d["id"] for d in self.query("OTHER")["devices"]], ["/rail4"])

    def test_inactive_macro_is_not_claimed_to_generate_devices(self):
        result = self.query("INACTIVE")
        self.assertEqual(result["devices"], [])
        self.assertGreaterEqual(len(result["warnings"]), 1)

    def test_conditional_same_name_definitions_use_the_selected_source_position(self):
        original = self.source.read_text()
        conditional = original.replace("#define OTHER(n)", "#if 1\n#define OTHER(n)")
        conditional = conditional.replace(
            "#define IGNORE(x)", "#else\n#define OTHER(n) unused\n#endif\n#define IGNORE(x)"
        )
        try:
            self.source.write_text(conditional)
            lines = [line for line, text in enumerate(conditional.splitlines(), 1)
                     if text.startswith("#define OTHER(n)")]
            active = query_selection(self.snapshot, self.source, lines[0], lines[0])
            self.assertEqual([d["id"] for d in active["devices"]], ["/rail4"])
            self.assertTrue(active["macro_trace"]["tokens_match"])
            inactive = query_selection(self.snapshot, self.source, lines[1], lines[1])
            self.assertEqual(inactive["devices"], [])
            self.assertFalse(inactive["macro_trace"]["definition_active"])
        finally:
            self.source.write_text(original)

    def test_preprocessing_does_not_overwrite_object_or_dependency_files(self):
        self.query("PARENT")
        self.assertEqual(self.object_path.read_bytes(), b"existing object")
        self.assertEqual(self.dep_path.read_bytes(), b"existing dependencies")
        argv, _ = preprocess_command(self.build, self.source)
        self.assertNotIn("-c", argv)
        self.assertNotIn("-MD", argv)
        self.assertEqual(argv[-4:], ["-E", "-dD", "-o", "-"])

    def test_real_preprocessor_response_file_retains_values_without_writing_outputs(self):
        response = self.build / "preview flags.rsp"
        response.write_text('-MD -MF "never-write.d" -o "never-write.obj" -DPREVIEW=1',
                            encoding="utf-8")
        database = self.build / "compile_commands.json"
        original = database.read_bytes()
        entry = dict(self.command)
        entry["arguments"] = [self.command["arguments"][0], "@" + str(response),
                              "-g", "-O0", "-c", str(self.source)]
        database.write_text(json.dumps([entry]), encoding="utf-8")
        try:
            result = self.query("PARENT")
            self.assertEqual({d["id"] for d in result["devices"]}, {"/rail1", "/rail2", "/rail3"})
            self.assertTrue(result["macro_trace"]["tokens_match"])
            self.assertFalse((self.root / "never-write.d").exists())
            self.assertFalse((self.root / "never-write.obj").exists())
        finally:
            database.write_bytes(original)

    def test_cli_json_protocol_remains_utf8_with_an_ascii_terminal(self):
        saved = self.build / "protocol-snapshot.json"
        saved.write_text(json.dumps({**self.snapshot, "schema": "zephyr-device-preview/1"}),
                         encoding="utf-8")
        macro = next(item for item in macro_definitions(self.source.read_text())[0]
                     if item["name"] == "PARENT")
        result = subprocess.run(
            [sys.executable, str(Path(__file__).resolve().parents[2] / "src/zephyr_build_lens/cli.py"), "selection",
             "--snapshot", str(saved), "--file", str(self.source),
             "--start-line", str(macro["start"]), "--end-line", str(macro["end"])],
            env={**os.environ, "PYTHONUTF8": "0", "PYTHONIOENCODING": "ascii"},
            capture_output=True, check=True,
        )
        model = json.loads(result.stdout.decode("utf-8"))
        self.assertEqual(len(model["devices"]), 3)
        self.assertTrue(model["warnings"])

    def test_unsaved_editor_and_multiple_macro_selections_are_rejected(self):
        definitions, _ = macro_definitions(self.source.read_text())
        child = next(item for item in definitions if item["name"] == "CHILD")
        with self.assertRaisesRegex(ValueError, "unsaved"):
            query_selection(
                self.snapshot,
                self.source,
                child["start"],
                child["end"],
                document_sha256="different",
            )
        with self.assertRaisesRegex(ValueError, "exactly one"):
            query_selection(self.snapshot, self.source, child["start"], next(item["end"] for item in definitions if item["name"] == "OTHER"))

    def test_references_are_not_mistaken_for_generated_declarations(self):
        candidates = {"cfg_1", "data_1", "__device_dts_ord_1"}
        text = (
            "static const struct device *ptr[] = { &__device_dts_ord_1 }; "
            "int fn(void) { return cfg_1; }"
        )
        self.assertEqual(declared_symbols(text, candidates), set())

    def test_header_macro_uses_an_explicit_translation_unit(self):
        header = self.root / "device.h"
        definitions, _ = macro_definitions(header.read_text())
        definition = next(item for item in definitions if item["name"] == "DEVICE")
        result = query_selection(
            self.snapshot,
            header,
            definition["start"],
            definition["end"],
            translation_unit=self.source,
        )
        self.assertEqual(
            {d["id"] for d in result["devices"]},
            {"/rail1", "/rail2", "/rail3", "/rail4"},
        )


if __name__ == "__main__":
    unittest.main()
