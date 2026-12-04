# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Build the macOS Quick Look presentation helper for a local VSIX package."""

import argparse
import json
import plistlib
import shutil
import subprocess
import tempfile
from pathlib import Path


# Compile Swift separately for arm64 and x86_64, merge with lipo, create the .app
# metadata and apply a local ad-hoc signature. This is packaging of the optional
# macOS view only; Python parsing and the portable Hover do not run inside this binary.
def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path, help="Destination .app bundle")
    parser.add_argument("--arch", choices=["universal", "arm64", "x86_64"], default="universal")
    args = parser.parse_args()
    bundle = args.output.resolve()
    if bundle.suffix != ".app":
        parser.error("--output must name an .app bundle")
    contents = bundle / "Contents"
    executable = contents / "MacOS" / "zephyr-build-lens-quicklook"
    executable.parent.mkdir(parents=True, exist_ok=True)
    arches = ("arm64", "x86_64") if args.arch == "universal" else (args.arch,)
    with tempfile.TemporaryDirectory(prefix="lens-native-") as temporary:
        products = []
        for arch in arches:
            product = Path(temporary) / arch
            subprocess.run(
                [
                    "/usr/bin/xcrun", "swiftc", "-O", "-target", f"{arch}-apple-macosx13.0",
                    "-module-cache-path", str(Path(temporary) / f"cache-{arch}"),
                    "-framework", "AppKit", "-framework", "WebKit",
                    str(Path(__file__).with_name("Preview.swift")), "-o", str(product),
                ],
                check=True,
            )
            products.append(product)
        if len(products) == 2:
            subprocess.run(["/usr/bin/lipo", "-create", *map(str, products), "-output",
                            str(executable)], check=True)
        else:
            shutil.copyfile(products[0], executable)
        executable.chmod(0o755)
    # The optional helper uses the same release version as the VS Code package.
    manifest = json.loads((Path(__file__).resolve().parents[2] / "extensions/vscode/package.json").read_text())
    info = {
        "CFBundleIdentifier": "local.zephyr-build-lens.quicklook",
        "CFBundleName": "Zephyr Build Lens Quick Look",
        "CFBundleExecutable": executable.name,
        "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": manifest["version"],
        "NSHumanReadableCopyright": "Copyright (c) 2026 " + manifest["author"]["name"]
        + " <" + manifest["author"]["email"] + ">",
        "LSUIElement": True,
        "LSMinimumSystemVersion": "13.0",
        "NSHighResolutionCapable": True,
    }
    with (contents / "Info.plist").open("wb") as stream:
        plistlib.dump(info, stream)
    subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", str(bundle)], check=True)
    print(bundle)


if __name__ == "__main__":
    main()
