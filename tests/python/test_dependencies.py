# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Dependency contracts against two-pass linked objects and generated source."""

import os
import copy
import io
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest.mock import patch

from zephyr_build_lens.elf import Image
from zephyr_build_lens.model import join_devices


class DependencyContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        compiler = os.environ.get("DEVICE_PREVIEW_TEST_CC") or shutil.which("arm-zephyr-eabi-gcc")
        if not compiler:
            raise unittest.SkipTest("Set DEVICE_PREVIEW_TEST_CC to an ELF compiler")
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        cls.root = Path(cls.temp.name).resolve()
        (cls.root / "zephyr").mkdir()
        (cls.root / "driver.c").write_text('''
typedef short device_handle_t;
struct device { const device_handle_t *deps; };
__attribute__((weak)) const device_handle_t __devicedeps_dts_ord_115[9] = {115};
__attribute__((weak)) const device_handle_t __devicedeps_dts_ord_27[22] = {27};
#define DEVICE __attribute__((section(".devices"), aligned(sizeof(void *))))
DEVICE const struct device __device_dts_ord_115 = { __devicedeps_dts_ord_115 };
DEVICE const struct device __device_dts_ord_27 = { __devicedeps_dts_ord_27 };
DEVICE const struct device __device_dts_ord_117 = { 0 };
extern const struct device _device_list_start __attribute__((alias("__device_dts_ord_115")));
int main(void) { return __device_dts_ord_115.deps == 0; }
''')
        cls.generated = cls.root / "zephyr/device_deps.c"
        cls.generated.write_text('''
typedef short device_handle_t;
#define Z_DEVICE_DEPS_SEP (-32768)
#define Z_DEVICE_DEPS_ENDS 32767
extern const device_handle_t __devicedeps_dts_ord_115[5];
const device_handle_t __devicedeps_dts_ord_115[] = { 2, Z_DEVICE_DEPS_SEP, Z_DEVICE_DEPS_SEP, 3, Z_DEVICE_DEPS_ENDS };
extern const device_handle_t __devicedeps_dts_ord_27[8];
const device_handle_t __devicedeps_dts_ord_27[] = { Z_DEVICE_DEPS_SEP, Z_DEVICE_DEPS_SEP, 1, 0, 0, 0, 0, Z_DEVICE_DEPS_ENDS };
''')
        cls.elf = cls.root / "zephyr/zephyr.elf"
        subprocess.run([compiler, "-g", "-O0", "-nostdlib", "-Wl,-e,main", "-o",
                        str(cls.elf), str(cls.generated), str(cls.root / "driver.c")],
                       check=True, capture_output=True)

    def setUp(self):
        self.image = Image(self.elf)
        self.addCleanup(self.image.close)
        self.graph = self.image.extract()
        nodes = [{"ordinal": ordinal, "path": path, "status": "okay"}
                 for ordinal, path in [(115, "/spi"), (27, "/clock"), (117, "/spi/flash")]]
        self.devices = join_devices(self.graph, nodes)

    def attach(self):
        from zephyr_build_lens.dependencies import attach_dependencies

        attach_dependencies(self.image, self.graph, self.devices, self.root)
        return self.graph["objects"]["__devicedeps_dts_ord_115"]["dependencies"]

    def test_final_linked_array_wins_over_weak_pass1_dwarf(self):
        obj = self.graph["objects"]["__devicedeps_dts_ord_115"]
        self.assertEqual(obj["size"], 10)
        self.assertEqual(obj["value"].get("count"), 5)
        self.assertEqual([v["value"] for v in obj["value"]["items"]],
                         [2, -32768, -32768, 3, 32767])
        self.assertEqual(obj["source"]["path"], str(self.generated))

    def test_groups_resolve_handles_independently_of_dts_ordinals(self):
        deps = self.attach()
        self.assertEqual(deps["status"], "resolved")
        self.assertEqual(deps["generated_source"]["status"], "matched")
        required, injected, supported = deps["groups"]
        self.assertEqual(required["items"], [
            {"index": 0, "handle": 2, "device": "__device_dts_ord_27", "path": "/clock"}])
        self.assertEqual(injected["items"], [])
        self.assertEqual(supported["items"][0]["device"], "__device_dts_ord_117")
        self.assertEqual(supported["items"][0]["index"], 3)

    def test_injected_handles_null_slots_and_unknown_handles_stay_explicit(self):
        obj = self.graph["objects"]["__devicedeps_dts_ord_115"]
        obj["value"]["items"][2]["value"] = 3
        obj["value"]["items"].insert(3, {"kind": "scalar", "value": -32768})
        obj["value"]["count"] = 6
        obj["value"]["items"][-2]["value"] = 99
        deps = self.attach()
        self.assertEqual(deps["groups"][1]["items"][0]["path"], "/spi/flash")
        self.assertEqual(deps["groups"][2]["items"][0]["handle"], 99)
        self.assertNotIn("device", deps["groups"][2]["items"][0])
        self.assertEqual(deps["generated_source"]["status"], "mismatch")
        slots = self.graph["objects"]["__devicedeps_dts_ord_27"]["dependencies"]
        self.assertEqual(slots["groups"][2]["items"][1]["handle"], 0)

    def test_missing_source_retains_linked_groups_and_malformed_arrays_do_not_link(self):
        from zephyr_build_lens.dependencies import attach_dependencies

        with tempfile.TemporaryDirectory() as folder:
            attach_dependencies(self.image, self.graph, self.devices, Path(folder))
        deps = self.graph["objects"]["__devicedeps_dts_ord_115"]["dependencies"]
        self.assertEqual(deps["generated_source"]["status"], "missing")
        self.assertEqual(deps["groups"][0]["items"][0]["path"], "/clock")
        self.graph["objects"]["__devicedeps_dts_ord_115"]["value"]["items"].pop()
        deps = self.attach()
        self.assertEqual(deps["status"], "unresolved")
        self.assertEqual(deps["groups"], [])

    def test_no_device_area_anchor_does_not_guess_a_handle_mapping(self):
        from unittest.mock import patch

        table = self.image.elf.get_section_by_name(".symtab")
        original = self.image.elf.get_section_by_name
        self.image.elf.get_section_by_name = lambda name: (
            table if name == ".symtab" else original(name))
        with patch.object(table, "get_symbol_by_name", return_value=None):
            deps = self.attach()
        self.assertEqual(deps["groups"][0]["items"][0]["handle"], 2)
        self.assertNotIn("device", deps["groups"][0]["items"][0])

    def test_dynamic_dependencies_are_labeled_as_image_initializers(self):
        config = self.root / "zephyr/.config"
        try:
            config.write_text("CONFIG_DEVICE_DEPS=y\nCONFIG_DEVICE_DEPS_DYNAMIC=y\n")
            self.assertTrue(self.attach()["dynamic"])
        finally:
            config.unlink(missing_ok=True)

    def test_build_graph_receipt_stays_verified_and_noop_reuses_snapshot(self):
        from zephyr_build_lens import build_integration, cli
        from zephyr_build_lens.evidence import digest

        for generated in (True, False):
            with self.subTest(generated=generated), tempfile.TemporaryDirectory() as folder:
                build = Path(folder).resolve()
                (build / "zephyr").mkdir()
                shutil.copy2(self.elf, build / "zephyr/zephyr.elf")
                if generated:
                    shutil.copy2(self.generated, build / "zephyr/device_deps.c")
                (build / "CMakeCache.txt").write_text(
                    f"ZEPHYR_BASE:PATH={build}\nBOARD:STRING=fixture\n")
                review = {"scope": "patch", "patch": "", "patch_sha256": digest(b""),
                          "files": [], "baseline": "fixture", "workspace_match": "fixture"}

                def extract_in_process(command, **kwargs):
                    # Keep the process boundary in-process so only DTS/source discovery
                    # is substituted. Receipt production, extraction and reuse are real.
                    cli.extract(SimpleNamespace(
                        build_dir=str(build), source=None, scope="patch", base=None,
                        target=None, patch=None, baseline=None,
                        receipt=command[command.index("--receipt") + 1],
                        output=command[command.index("--output") + 1]))
                    return SimpleNamespace(returncode=0, stdout="", stderr="")

                with (
                    patch.object(build_integration, "module_settings", return_value={"scope": "patch"}),
                    patch.object(build_integration, "review_range", return_value=review),
                    patch.object(cli, "review_range", return_value=review),
                    patch.object(cli, "tree_nodes", return_value=[d["node"] for d in self.devices]),
                    patch.object(cli, "source_identity", return_value={"workspace": str(build)}),
                    patch.object(build_integration.subprocess, "run", side_effect=extract_in_process) as run,
                    redirect_stdout(io.StringIO()),
                ):
                    build_integration.capture(build)
                    build_integration.snapshot(build)
                    first = json.loads((build / "build-lens/latest.json").read_text())
                    saved = json.loads(Path(first["snapshot"]).read_text())
                    self.assertEqual(saved["build"]["source_correspondence"],
                                     "recorded_build_graph_observed_inputs_match")
                    build_integration.capture(build)
                    build_integration.snapshot(build)
                    second = json.loads((build / "build-lens/latest.json").read_text())
                    self.assertEqual(first["snapshot"], second["snapshot"])
                    self.assertEqual(run.call_count, 1)

    def test_devices_without_deps_keep_the_object_graph_unchanged(self):
        from zephyr_build_lens.dependencies import attach_dependencies

        for device in self.devices:
            self.graph["objects"][device["symbol"]]["value"]["fields"].pop("deps", None)
        before = copy.deepcopy(self.graph)
        attach_dependencies(self.image, self.graph, self.devices, self.root)
        self.assertEqual(self.graph, before)

    def test_optional_generated_source_creation_and_changes_invalidate_snapshot(self):
        from zephyr_build_lens.evidence import input_manifest, verify

        with tempfile.TemporaryDirectory() as folder:
            build = Path(folder).resolve()
            (build / "zephyr").mkdir()
            (build / "CMakeCache.txt").write_text(f"ZEPHYR_BASE:PATH={build}\n")
            snapshot = {"inputs": input_manifest(build, build),
                        "build": {"artifacts": {}, "source_correspondence": "unverified_legacy_build"}}
            self.assertEqual(verify(snapshot)["status"], "unchanged_since_extraction")
            generated = build / "zephyr/device_deps.c"
            generated.write_text("first generated array")
            self.assertIn(str(generated), verify(snapshot)["changed_inputs"])
            snapshot["inputs"] = input_manifest(build, build)
            generated.write_text("different generated array")
            self.assertIn(str(generated), verify(snapshot)["changed_inputs"])
