# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>

"""Package one universal VSIX with an optional, dual-architecture macOS surface."""

import argparse
import json
import re
import shutil
import struct
import subprocess
import tempfile
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree


# The universal VSIX includes one optional macOS helper with two CPU slices. Read
# the Mach-O fat header rather than assuming a filename or host CPU proves coverage.
def check_native_helper(bundle):
    binary = bundle / "Contents/MacOS/zephyr-build-lens-quicklook"
    data = binary.read_bytes()
    if data[:4] != b"\xca\xfe\xba\xbe":
        raise ValueError("The universal VSIX needs a macOS helper containing arm64 and x86_64")
    count = struct.unpack_from(">I", data, 4)[0]
    arches = {struct.unpack_from(">I", data, 8 + index * 20)[0] for index in range(count)}
    if not {0x01000007, 0x0100000C}.issubset(arches):
        raise ValueError("The macOS helper is missing arm64 or x86_64")


# Assemble a clean temporary extension directory, invoke official vsce, then inspect
# the resulting ZIP metadata/payload before copying the final VSIX to a new directory.
# Source checkout layout differs from installed core/ and must be transformed here.
def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path, help="New VSIX output directory")
    parser.add_argument("--native-helper", type=Path, help="Existing signed universal .app; macOS builds it when omitted")
    parser.add_argument("--publisher", help="Marketplace publisher ID for the assembled package")
    parser.add_argument("--repository", help="Public HTTPS GitHub repository URL")
    parser.add_argument("--development", action="store_true", help="Allow local identity and missing public repository")
    parser.add_argument(
        "--vsce", type=Path, help="Installed @vscode/vsce CLI; defaults to repository node_modules"
    )
    args = parser.parse_args()
    repository = Path(__file__).resolve().parents[1]
    root = repository / "extensions/vscode"
    vsce = args.vsce or repository / "node_modules/@vscode/vsce/vsce"
    output = args.output.resolve()
    if output.exists():
        parser.error("Output already exists; use a new directory")
    manifest = json.loads((root / "package.json").read_text(encoding="utf-8"))
    if args.publisher:
        manifest["publisher"] = args.publisher
    if args.repository:
        if not re.fullmatch(r"https://github\.com/[A-Za-z0-9-]+/[A-Za-z0-9_.-]+/?", args.repository):
            parser.error("--repository must be https://github.com/OWNER/REPOSITORY")
        url = args.repository.rstrip("/").removesuffix(".git")
        manifest.update(repository={"type": "git", "url": url + ".git"},
                        homepage=url, bugs={"url": url + "/issues"})
    if not args.development and (manifest["publisher"] == "build-lens-local" or not manifest.get("repository")):
        parser.error("Public packages need --publisher and --repository. Local testing uses --development.")
    if not vsce.is_file():
        parser.error("vsce is missing; run npm ci at the repository root")
    with tempfile.TemporaryDirectory(prefix="lens-package-") as temporary:
        stage = Path(temporary)
        shutil.copytree(root / "src", stage / "src")
        for filename in root.glob("package*.json"):
            shutil.copy2(filename, stage / filename.name)
        shutil.copy2(root / "README.md", stage / "README.md")
        shutil.copy2(root / "PLATFORMS.md", stage / "PLATFORMS.md")
        for name in ("LICENSE", "COPYRIGHT", "CHANGELOG.md", "THIRD_PARTY_NOTICES.md"):
            shutil.copy2(repository / name, stage / name)
        (stage / "package.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        for folder in ("assets", "l10n"):
            shutil.copytree(root / folder, stage / folder)
        # Only runtime Python modules are shipped; test_*.py stays in the source checkout.
        # The Python interpreter and third-party packages are not bundled into the VSIX.
        core = stage / "core/zephyr_build_lens"
        shutil.copytree(repository / "src/zephyr_build_lens", core,
                        ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        native = stage / "native/Zephyr Build Lens Quick Look.app"
        if args.native_helper:
            check_native_helper(args.native_helper)
            shutil.copytree(args.native_helper, native)
        else:
            if sys.platform != "darwin":
                parser.error("The universal helper is built on macOS. Use a CI-produced helper with --native-helper on other hosts.")
            subprocess.run([sys.executable, str(repository / "native/macos/build.py"),
                            "--output", str(native), "--arch", "universal"], check=True)
            check_native_helper(native)
        content_options = []
        if manifest.get("homepage"):
            content_options = ["--baseContentUrl", manifest["homepage"] + "/blob/main/extensions/vscode/",
                               "--baseImagesUrl", manifest["homepage"] + "/raw/main/extensions/vscode/"]
        # Do not pass --target: the same package installs on every desktop platform.
        artifact = stage / f"zephyr-build-lens-{manifest['version']}-universal.vsix"
        subprocess.run(
            ["node", str(vsce.resolve()), "package", "--no-dependencies",
             *(["--allow-missing-repository"] if args.development else []), *content_options, "--out", str(artifact)],
            cwd=stage, check=True,
        )
        # VSIX is a ZIP container with an extension manifest and extension/ payload.
        # Inspect the actual archive rather than trusting only a successful packager exit.
        with zipfile.ZipFile(artifact) as archive:
            xml = ElementTree.fromstring(archive.read("extension.vsixmanifest"))
            identity = next(node for node in xml.iter() if node.tag.endswith("}Identity"))
            if "TargetPlatform" in identity.attrib:
                raise ValueError("Unexpected platform restriction in universal VSIX")
            packaged = json.loads(archive.read("extension/package.json"))
            if packaged["version"] != manifest["version"]:
                raise ValueError("Packaged extension version differs")
            archive.getinfo("extension/core/zephyr_build_lens/resources/template.html")
            archive.getinfo("extension/core/zephyr_build_lens/zephyr/CMakeLists.txt")
            archive.getinfo("extension/core/zephyr_build_lens/build_commands.py")
            archive.getinfo("extension/core/zephyr_build_lens/trace_cache.py")
            archive.getinfo("extension/src/path-identity.js")
            archive.getinfo("extension/src/panel.css")
            helper_name = (
                "extension/native/Zephyr Build Lens Quick Look.app/Contents/MacOS/"
                "zephyr-build-lens-quicklook"
            )
            info = archive.getinfo(helper_name)
            if not (info.external_attr >> 16) & 0o111:
                raise ValueError("Packaged macOS helper has lost executable permission")
        output.mkdir(parents=True)
        target = output / artifact.name
        shutil.copy2(artifact, target)
        print(target)


if __name__ == "__main__":
    main()
