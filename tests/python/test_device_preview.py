# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Contract tests using a real linked ELF and isolated Git repositories."""

import copy
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from zephyr_build_lens.cli import record_build
from zephyr_build_lens.elf import Image
from zephyr_build_lens.evidence import (
    SCHEMA,
    fingerprint,
    git,
    input_manifest,
    parse_patch,
    preview_identity,
    review_range,
    verify,
)
from zephyr_build_lens.model import associations, compare, join_devices, semantic_fields
from zephyr_build_lens.report import presentation, render


class PresentationContract(unittest.TestCase):
    def test_legacy_build_metadata_requires_matching_saved_cache_hash(self):
        with tempfile.TemporaryDirectory() as folder:
            build = Path(folder)
            cache = build / "CMakeCache.txt"
            cache.write_text("APPLICATION_SOURCE_DIR:PATH=/samples/hello_world\n")
            snapshot = {
                "build": {"directory": str(build)},
                "inputs": {"files": {str(cache): fingerprint(cache)}},
            }
            identity = preview_identity(snapshot)
            self.assertEqual(identity["application"], "/samples/hello_world")
            self.assertEqual(
                identity["configuration_origin"], "legacy_cache_matches_saved_content_hash"
            )
            self.assertIsNone(identity["build_finished_at"])
            cache.write_text("APPLICATION_SOURCE_DIR:PATH=/samples/different\n")
            self.assertIsNone(preview_identity(snapshot)["application"])

    def test_integer_precision_width_and_non_integer_values(self):
        original = {
            "fields": [
                {"kind": "scalar", "size": 8, "value": 0xFEDCBA9876543210},
                {"kind": "scalar", "size": 4, "value": -1},
                {"kind": "scalar", "size": 4, "value": 1.0},
                {"kind": "scalar", "size": 1, "value": True},
            ],
            "line": 10,
        }
        result = presentation(original)
        self.assertEqual(result["fields"][0]["value_hex"], "0xfedcba9876543210")
        self.assertEqual(result["fields"][1]["value_hex"], "0xffffffff")
        self.assertNotIn("value_hex", result["fields"][2])
        self.assertNotIn("value_hex", result["fields"][3])
        self.assertEqual(result["line"], 10)
        self.assertNotIn("value_hex", original["fields"][0])
        self.assertEqual(
            presentation(original, readable=True)["fields"][0]["value"], "0xfedcba9876543210"
        )
        self.assertEqual(
            presentation({"before_present": True, "before": 6291456})["before_hex"], "0x600000"
        )


class ReviewContract(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.repo = Path(self.temp.name).resolve()
        git(self.repo, "init", "-q")
        git(self.repo, "config", "user.name", "Preview Test")
        git(self.repo, "config", "user.email", "preview@example.invalid")
        self.path = self.repo / "driver.c"
        self.path.write_text("int voltage = 800000;\n")
        git(self.repo, "add", "driver.c")
        git(self.repo, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture baseline")

    def test_staged_range_is_not_workspace_range(self):
        self.path.write_text("int voltage = 825000;\n")
        git(self.repo, "add", "driver.c")
        self.path.write_text("int voltage = 850000;\n")
        staged = review_range(self.repo, "staged")
        current = review_range(self.repo, "uncommitted")
        self.assertEqual(staged["workspace_match"], "mismatch")
        self.assertIn("+int voltage = 825000;", staged["patch"])
        self.assertIn("+int voltage = 850000;", current["patch"])
        self.assertNotEqual(staged["patch_sha256"], current["patch_sha256"])

    def test_staleness_uses_content_even_when_timestamp_is_restored(self):
        original = self.path.stat()
        snapshot = {
            "inputs": {"files": {str(self.path): fingerprint(self.path)}},
            "build": {"artifacts": {}, "source_correspondence": "unverified_legacy_build"},
        }
        self.path.write_text("int voltage = 900000;\n")
        os.utime(self.path, ns=(original.st_atime_ns, original.st_mtime_ns))
        self.assertEqual(verify(snapshot)["status"], "stale")

    def test_index_change_invalidates_review_without_source_change(self):
        self.path.write_text("int voltage = 825000;\n")
        review = review_range(self.repo, "staged")
        snapshot = {
            "source": {"workspace": str(self.repo)},
            "review": review,
            "inputs": {"files": {str(self.path): fingerprint(self.path)}},
            "build": {"artifacts": {}, "source_correspondence": "unverified_legacy_build"},
        }
        git(self.repo, "add", "driver.c")
        self.assertTrue(verify(snapshot)["review_changed"])

    def test_root_commit_and_branch_are_distinct_explicit_scopes(self):
        root = review_range(self.repo, "commit")
        self.assertIn("driver.c", root["patch"])
        with self.assertRaises(ValueError):
            review_range(self.repo, "branch")
        branch = review_range(self.repo, "branch", base="HEAD")
        self.assertEqual(branch["files"], [])

    def test_deleted_file_and_unsafe_patch_path(self):
        self.path.unlink()
        review = review_range(self.repo, "uncommitted")
        self.assertEqual(review["files"][0]["path"], "driver.c")
        self.assertEqual(review["files"][0]["hunks"][0]["count"], 0)
        with self.assertRaises(ValueError):
            parse_patch("diff --git a/x b/x\n--- a/x\n+++ b/../../secret\n")

    def test_untracked_file_is_in_uncommitted_scope(self):
        (self.repo / "added.h").write_text("#define ENABLE 1\n")
        review = review_range(self.repo, "uncommitted")
        self.assertEqual(review["files"][0]["path"], "added.h")

    def test_scope_flags_cannot_be_silently_mixed(self):
        with self.assertRaises(ValueError):
            review_range(self.repo, "staged", base="HEAD")
        with self.assertRaises(ValueError):
            review_range(self.repo, "uncommitted", target="HEAD")

    def test_failed_build_receipt_keeps_previous_successful_artifact(self):
        build = self.repo / "build"
        (build / "zephyr").mkdir(parents=True)
        (build / "CMakeCache.txt").write_text(f"ZEPHYR_BASE:PATH={self.repo}\nBOARD:STRING=test\n")
        artifact = build / "zephyr/zephyr.elf"
        artifact.write_bytes(b"previous successful artifact")
        receipt = self.repo / "attempt.json"
        args = SimpleNamespace(
            build_dir=str(build),
            source=None,
            receipt=str(receipt),
            command=[sys.executable, "-c", "raise SystemExit(7)"],
        )
        self.assertEqual(record_build(args), 7)
        self.assertEqual(artifact.read_bytes(), b"previous successful artifact")
        self.assertEqual(json.loads(receipt.read_text())["exit_code"], 7)

    def test_binary_or_mode_change_keeps_file_level_scope(self):
        patch = "diff --git a/driver.c b/driver.c\nold mode 100644\nnew mode 100755\n"
        self.assertEqual(parse_patch(patch)[0]["path"], "driver.c")

    def test_overlay_and_kconfig_inputs_are_observed_without_review_paths(self):
        build = self.repo / "build"
        (build / "zephyr/kconfig").mkdir(parents=True)
        (build / "CMakeCache.txt").write_text(
            f"ZEPHYR_BASE:PATH={self.repo}\nAPPLICATION_SOURCE_DIR:PATH={self.repo}\n"
        )
        overlay = self.repo / "board.overlay"
        overlay.write_text("/* overlay */\n")
        (build / "zephyr/zephyr.dts.d").write_text("empty.o: board.overlay\n")
        (build / "zephyr/kconfig/sources.txt").write_text(str(self.path) + "\n")
        manifest = input_manifest(build, self.repo)
        self.assertIn(str(overlay), manifest["build_input_paths"])
        self.assertIn(str(self.path), manifest["build_input_paths"])
        overlay.write_text("/* updated overlay */\n")
        snapshot = {
            "inputs": manifest,
            "build": {"artifacts": {}, "source_correspondence": "unverified_legacy_build"},
        }
        self.assertEqual(verify(snapshot)["changed_inputs"], [str(overlay)])


class LinkedImageContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        compiler = os.environ.get("DEVICE_PREVIEW_TEST_CC")
        if compiler is None:
            compiler = shutil.which("arm-zephyr-eabi-gcc") or shutil.which("gcc")
        if compiler is None:
            raise unittest.SkipTest("Set DEVICE_PREVIEW_TEST_CC to a compiler producing ELF/DWARF")
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        cls.root = Path(cls.temp.name)
        source = cls.root / "driver.c"
        source.write_text('''
struct desc { int id; int min_uv; };
struct config { const struct desc *desc; int voltage; union { int low; unsigned high; } mode; };
struct api { int (*enable)(void); };
struct device { const char *name; const void *config; const void *api; };
static const struct desc output = { 3, 800000 };
static int enable(void) { return 7; }
static const struct config cfg = { &output, 825000, { .low = -2 } };
static const struct api ops = { enable };
const struct device __device_dts_ord_1 = { "rail", &cfg, &ops };
int main(void) { return __device_dts_ord_1.config == 0; }
''')
        cls.elf = cls.root / "fixture.elf"
        cls.compiler = compiler
        command = [
            compiler,
            "-g",
            "-O0",
            "-nostdlib",
            "-Wl,-e,main",
            "-o",
            str(cls.elf),
            str(source),
        ]
        result = subprocess.run(command, capture_output=True, check=False)
        if result.returncode != 0 or cls.elf.read_bytes()[:4] != b"\x7fELF":
            raise unittest.SkipTest("Compiler does not produce ELF; use an ELF cross compiler")
        image = Image(cls.elf)
        try:
            cls.graph = image.extract()
        finally:
            image.close()
        node = {
            "path": "/regulator",
            "ordinal": 1,
            "compatible": ["test,regulator"],
            "status": "okay",
            "sources": [],
            "properties": {},
        }
        disabled = {
            "path": "/disabled",
            "ordinal": 2,
            "compatible": ["test,regulator"],
            "status": "disabled",
            "sources": [{"path": str(source), "line": 1}],
            "properties": {},
        }
        cls.devices = join_devices(cls.graph, [node, disabled])
        cls.snapshot = {
            "schema": SCHEMA,
            "build": {"board": "test"},
            "source": {},
            "objects": cls.graph["objects"],
            "devices": cls.devices,
        }

    def test_actual_config_and_descriptor_values_and_union_views(self):
        self.assertEqual(self.graph["devices"], ["__device_dts_ord_1"])
        cfg = self.graph["objects"]["cfg"]["value"]
        self.assertEqual(cfg["fields"]["voltage"]["value"], 825000)
        self.assertEqual(cfg["fields"]["desc"]["ref"], "output")
        self.assertEqual(
            self.graph["objects"]["output"]["value"]["fields"]["min_uv"]["value"], 800000
        )
        self.assertEqual(cfg["fields"]["mode"]["kind"], "union")
        self.assertEqual(cfg["fields"]["mode"]["fields"]["low"]["value"], -2)
        self.assertEqual(cfg["fields"]["mode"]["fields"]["high"]["value"], 4294967294)

    def test_multiple_anonymous_members_preserve_all_linked_fields(self):
        source = self.root / "anonymous.c"
        source.write_text('''
struct config {
    struct { int first; };
    struct { int second; };
    union { int signed_view; unsigned unsigned_view; };
};
struct device { const void *config; };
static const struct config cfg = { .first = 17, .second = 34, .signed_view = -1 };
const struct device __device_dts_ord_1 = { &cfg };
int main(void) { return 0; }
''')
        output = self.root / "anonymous.elf"
        subprocess.run([self.compiler, "-g", "-O0", "-nostdlib", "-Wl,-e,main",
                        str(source), "-o", str(output)], check=True, capture_output=True)
        image = Image(output)
        try:
            graph = image.extract()
        finally:
            image.close()
        members = graph["objects"]["cfg"]["value"]["fields"]
        values = {name: field["value"] for member in members.values()
                  for name, field in member["fields"].items()}
        self.assertEqual(values, {"first": 17, "second": 34,
                                  "signed_view": -1, "unsigned_view": 4294967295})

    def test_nonfinite_elf_floats_have_lossless_json_representations(self):
        source = self.root / "float.c"
        source.write_text('''
struct config { float nan_value, positive, negative, finite; };
struct device { const void *config; };
static const struct config cfg = {
    __builtin_nanf(""), __builtin_inff(), -__builtin_inff(), 3.5f
};
const struct device __device_dts_ord_1 = { &cfg };
int main(void) { return 0; }
''')
        output = self.root / "float.elf"
        subprocess.run([self.compiler, "-g", "-O0", "-nostdlib", "-Wl,-e,main",
                        str(source), "-o", str(output)], check=True, capture_output=True)
        image = Image(output)
        try:
            graph = image.extract()
        finally:
            image.close()
        # Strict JSON matches the JavaScript consumer, unlike Python's default encoder.
        decoded = json.loads(json.dumps(graph, allow_nan=False))
        fields = decoded["objects"]["cfg"]["value"]["fields"]
        self.assertEqual([fields[name]["value"] for name in
                          ("nan_value", "positive", "negative", "finite")],
                         ["nan", "inf", "-inf", 3.5])
        self.assertEqual(fields["positive"]["raw"], "0000807f")
        # Old Python-readable snapshots can contain bare nonfinite JSON numbers.
        legacy = {"kind": "scalar", "value": float("nan"), "raw": "0000c07f"}
        self.assertEqual(json.loads(json.dumps(presentation(legacy), allow_nan=False))["value"],
                         "nan")

    def test_behavior_and_disabled_node_associations_survive(self):
        review = {"files": [{"path": "driver.c", "hunks": []}]}
        result = associations(self.devices, self.graph["objects"], review, self.root, {"files": {}})
        self.assertEqual({d["device"] for d in result[0]["devices"]}, {"/regulator", "/disabled"})
        reasons = result[0]["devices"][0]["reasons"]
        self.assertIn("referenced_function_implementation", {r["kind"] for r in reasons})
        self.assertTrue(all(r["precision"] == "file" for r in reasons))

    def test_missing_baseline_is_not_an_empty_field_diff(self):
        result = compare(self.snapshot, None)
        self.assertEqual(result["status"], "unavailable")

    def test_relink_addresses_do_not_create_static_field_changes(self):
        moved = copy.deepcopy(self.snapshot)
        for obj in moved["objects"].values():
            obj["address"] = "0x1234"
        self.assertEqual(
            semantic_fields(self.snapshot, self.devices[0]),
            semantic_fields(moved, moved["devices"][0]),
        )
        self.assertEqual(compare(moved, self.snapshot)["devices"]["/regulator"]["fields"], [])

    def test_field_changes_use_actual_values_and_reject_other_board(self):
        changed = copy.deepcopy(self.snapshot)
        source = self.root / "changed.c"
        source.write_text((self.root / "driver.c").read_text().replace("825000", "850000"))
        image_path = self.root / "changed.elf"
        subprocess.run(
            [
                self.compiler,
                "-g",
                "-O0",
                "-nostdlib",
                "-Wl,-e,main",
                "-o",
                str(image_path),
                str(source),
            ],
            check=True,
            capture_output=True,
        )
        image = Image(image_path)
        try:
            graph = image.extract()
        finally:
            image.close()
        changed["objects"] = graph["objects"]
        changed["devices"] = join_devices(graph, [device["node"] for device in self.devices])
        diff = compare(changed, self.snapshot)["devices"]["/regulator"]["fields"]
        self.assertEqual(len(diff), 1)
        self.assertEqual((diff[0]["before"], diff[0]["after"]), (825000, 850000))
        changed["build"]["board"] = "another-board"
        with self.assertRaises(ValueError):
            compare(changed, self.snapshot)

    def test_embedded_json_cannot_close_script_element(self):
        sample = copy.deepcopy(self.snapshot)
        sample["source"]["workspace"] = "</script><script>bad()</script>"
        self.assertNotIn("<script>bad()", render(sample))


if __name__ == "__main__":
    unittest.main()
