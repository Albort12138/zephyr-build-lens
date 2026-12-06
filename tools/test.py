# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Run portable checks, or the full compiler/Zephyr-backed regression suite."""

import argparse
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--portable", action="store_true", help="No compiler or Zephyr checkout")
    parser.add_argument("--compiler", help="Direct GCC executable producing ELF (full suite)")
    parser.add_argument("--zephyr", type=Path, help="Zephyr source checkout (full suite)")
    args = parser.parse_args()
    environment = dict(os.environ)
    environment["PYTHONPATH"] = os.pathsep.join(filter(None, [
        str(ROOT / "src"), str(ROOT / "tests/python"), environment.get("PYTHONPATH"),
    ]))
    if args.portable:
        suite = ["test_release", "test_release_upload", "test_build_integration", "test_cross_platform", "test_macro_trace",
                 "test_device_preview.ReviewContract", "test_device_preview.PresentationContract"]
        command = [sys.executable, "-m", "unittest", "-v", *suite]
    else:
        compiler = args.compiler or environment.get("DEVICE_PREVIEW_TEST_CC")
        zephyr = args.zephyr or environment.get("ZEPHYR_BASE")
        if not compiler or not zephyr:
            parser.error("Full checks need --compiler GCC and --zephyr SOURCE, or their environment variables")
        if not (Path(zephyr) / "scripts/dts/python-devicetree/src/devicetree/dtlib.py").is_file():
            parser.error("--zephyr does not contain Zephyr's devicetree parser")
        resolved = shutil.which(compiler) or compiler
        environment.update(DEVICE_PREVIEW_TEST_CC=str(Path(resolved).resolve()),
                           ZEPHYR_BASE=str(Path(zephyr).resolve()))
        command = [sys.executable, "-m", "unittest", "discover", "-s", "tests/python", "-v"]
    subprocess.run(command, cwd=ROOT, env=environment, check=True)
    node = shutil.which("node")
    if not node:
        parser.error("Node.js 22+ is required for the VS Code adapter tests")
    # Explicit filenames work on both POSIX shells and Windows without glob expansion.
    scripts = sorted(str(path) for path in (ROOT / "tests/vscode").glob("*.test.js"))
    subprocess.run([node, "--test", *scripts], cwd=ROOT, env=environment, check=True)


if __name__ == "__main__":
    main()
