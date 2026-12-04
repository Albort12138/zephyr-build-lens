# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Exercise source selection against real dtlib merge output and saved object graphs."""

import copy
import os
import tempfile
import unittest
from pathlib import Path

from zephyr_build_lens.dts_preview import query_node
from zephyr_build_lens.evidence import fingerprint
from zephyr_build_lens.model import join_devices, tree_nodes


class NodePreviewContract(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.build = self.root / "build"
        (self.build / "zephyr/include/generated/zephyr").mkdir(parents=True)
        self.base = self.root / "soc.dtsi"
        self.overlay = self.root / "app.overlay"
        self.base.write_text('''/dts-v1/;
/ {
    soc {
        controller: controller@1000 {
            reg = <0x1000 0x100>;
            status = "okay";
            rail: rail {
                status = "disabled";
                regulator-min-microvolt = <700000>;
                removed-property;
            };
            unused: unused { status = "disabled"; };
        };
    };
    supply: regulator { compatible = "regulator-fixed"; };
};
''')
        self.overlay.write_text('''#include "soc.dtsi"
&rail {
    regulator-min-microvolt = <800000>;
    status = "okay";
    vin-supply = <&supply>;
    description = "braces { } and &unused are text";
    /delete-property/ removed-property;
};
''')
        (self.build / "zephyr/zephyr.dts.pre").write_text(
            f'# 1 "{self.base}"\n'
            + self.base.read_text()
            + f'# 2 "{self.overlay}"\n'
            + '\n'.join(self.overlay.read_text().splitlines()[1:])
        )
        paths = [
            "/",
            "/soc",
            "/soc/controller@1000",
            "/soc/controller@1000/rail",
            "/soc/controller@1000/unused",
            "/regulator",
        ]
        (self.build / "zephyr/include/generated/zephyr/devicetree_generated.h").write_text(
            '\n'.join(f" * {i} {path}" for i, path in enumerate(paths))
        )
        repo = Path(os.environ.get("ZEPHYR_BASE", Path(__file__).resolve().parents[2]))
        (self.build / "CMakeCache.txt").write_text(f"APPLICATION_SOURCE_DIR:PATH={self.root}\n")
        nodes = tree_nodes(self.build, repo)
        root = {"value": {"fields": {"config": {"ref": "cfg"}, "data": {"null": True}}}}
        graph = {
            "devices": ["__device_dts_ord_3"],
            "objects": {
                "__device_dts_ord_3": root,
                "cfg": {"value": {"kind": "struct", "fields": {}}},
            },
        }
        self.snapshot = {
            "id": "fixture",
            "devices": join_devices(graph, nodes),
            "objects": graph["objects"],
            "comparison": {"status": "unavailable"},
            "inputs": {
                "files": {
                    str(self.base): fingerprint(self.base),
                    str(self.overlay): fingerprint(self.overlay),
                }
            },
            "build": {"artifacts": {}, "source_correspondence": "unverified_legacy_build"},
        }

    def query(self, source, line, **kwargs):
        return query_node(self.snapshot, str(source), line, line, **kwargs)

    def test_overlay_properties_are_merged_and_have_final_sources(self):
        result = self.query(self.overlay, 3)
        self.assertEqual(result["selected_path"], "/soc/controller@1000/rail")
        node = result["devices"][0]["node"]
        self.assertEqual(
            node["properties"]["regulator-min-microvolt"], "regulator-min-microvolt = < 0xc3500 >;"
        )
        self.assertNotIn("removed-property", node["properties"])
        details = node["property_details"]
        self.assertEqual(details["status"]["source"], {"path": str(self.overlay), "line": 4})
        self.assertEqual(details["vin-supply"]["references"][0]["path"], "/regulator")
        self.assertEqual(details["description"]["references"], [])
        self.assertTrue(result["devices"][0]["data"]["null"])
        self.assertEqual(result["comparison"]["status"], "unavailable")

    def test_nested_selection_and_parent_keep_disabled_nodes(self):
        child = self.query(self.base, 8)
        self.assertEqual(child["selected_path"], "/soc/controller@1000/rail")
        result = self.query(self.base, 4)
        self.assertEqual(len(result["devices"]), 3)
        self.assertIn('regulator-min-microvolt = < 0xc3500 >;', result["merged_dts"])
        unused = next(d for d in result["devices"] if d["id"].endswith("/unused"))
        self.assertEqual(unused["state"], "disabled_in_built_dts")
        self.assertIn('status = "disabled";', result["merged_dts"])
        self.assertNotIn("/regulator", [d["id"] for d in result["devices"]])

    def test_path_reference_and_absent_node_are_explicit(self):
        source = self.root / "other.overlay"
        source.write_text('&{/soc/controller@1000} {\n status = "okay";\n};\n')
        result = self.query(source, 2)
        self.assertEqual(result["selected_path"], "/soc/controller@1000")
        self.assertTrue(any("不在快照" in w for w in result["warnings"]))
        source.write_text('/ { new_node { status = "okay"; }; };')
        result = self.query(source, 1, node_path="/new_node")
        self.assertEqual(result["node_state"], "absent_from_built_dts")
        self.assertEqual(result["devices"], [])

    def test_unknown_macro_generated_name_is_not_fuzzy_matched(self):
        source = self.root / "macro.overlay"
        source.write_text('&rail {\n NAME(1) { status = "okay"; };\n};')
        with self.assertRaisesRegex(ValueError, "Cannot resolve"):
            self.query(source, 2)
        source.write_text('&rail {\n status = "disabled";\n};')
        with self.assertRaisesRegex(ValueError, "unsaved"):
            self.query(source, 2, document_sha256="not-the-source-hash")

    def test_source_drift_and_old_snapshots_do_not_silently_gain_provenance(self):
        self.overlay.write_text(self.overlay.read_text().replace("800000", "900000"))
        result = self.query(self.overlay, 3)
        self.assertEqual(result["freshness"]["status"], "stale")
        self.assertIn("0xc3500", result["merged_dts"])
        old = copy.deepcopy(self.snapshot)
        for d in old["devices"]:
            d["node"].pop("property_details", None)
        result = query_node(old, self.overlay, 3, 3)
        self.assertTrue(any("旧快照" in w for w in result["warnings"]))
        with self.assertRaisesRegex(ValueError, "absolute normalized"):
            self.query(self.overlay, 3, node_path="/soc/../other")


if __name__ == "__main__":
    unittest.main()
