# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Exercise distribution identity and payload checks through the public CLI."""

import io
import json
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest import mock
import zipfile
from pathlib import Path

CLI = Path(__file__).resolve().parents[2] / 'tools/release.py'


class ReleaseContract(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name) / 'repo'
        self.root.mkdir()
        self.output = self.root.parent / 'dist'
        self.output.mkdir()
        self.files = {
            'package.json': '{"version":"26.0.0"}',
            'extensions/vscode/package.json': json.dumps({
                'version': '26.0.0', 'name': 'zephyr-build-lens', 'publisher': 'fixture-publisher',
                'repository': {'url': 'https://github.com/fixture/zephyr-build-lens.git'},
            }),
            'extensions/vscode/src/extension.js': 'exports.activate = () => {};\n',
            'src/zephyr_build_lens/__init__.py': '__version__ = "26.0.0"\n',
        }
        # Archive entries use UTF-8/LF bytes; write identical source bytes on every OS.
        for name, data in self.files.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(data, encoding='utf-8', newline='\n')
        self.git('init')
        self.git('config', 'user.name', 'Fixture')
        self.git('config', 'user.email', 'fixture@example.invalid')
        self.git('config', 'core.autocrlf', 'false')
        self.git('add', '--', *self.files)
        self.git('-c', 'commit.gpgsign=false', 'commit', '-m', 'Fixture')
        self.git('tag', 'v26.0.0')
        self.commit = self.git('rev-parse', 'HEAD').strip()
        core = self.files['src/zephyr_build_lens/__init__.py'].encode()
        (self.output / 'extension').mkdir()
        self.vsix = self.output / 'extension/zephyr-build-lens-26.0.0-universal.vsix'
        with zipfile.ZipFile(self.vsix, 'w') as archive:
            archive.writestr('extension/package.json', self.files['extensions/vscode/package.json'])
            archive.writestr('extension/core/zephyr_build_lens/__init__.py', core)
            archive.writestr('extension/src/extension.js', self.files['extensions/vscode/src/extension.js'])
        with zipfile.ZipFile(self.output / 'zephyr_build_lens-26.0.0-py3-none-any.whl', 'w') as archive:
            archive.writestr('zephyr_build_lens/__init__.py', core)
        with tarfile.open(self.output / 'zephyr_build_lens-26.0.0.tar.gz', 'w:gz') as archive:
            member = tarfile.TarInfo('zephyr_build_lens-26.0.0/src/zephyr_build_lens/__init__.py')
            member.size = len(core)
            archive.addfile(member, io.BytesIO(core))

    def git(self, *args):
        return subprocess.check_output(['git', '-C', str(self.root), *args], stderr=subprocess.PIPE).decode()

    def run_cli(self, action, *args, success=True):
        command = [sys.executable, str(CLI), '--root', str(self.root), action,
                   '--publisher', 'fixture-publisher', '--repository', 'fixture/zephyr-build-lens',
                   '--ref', 'refs/tags/v26.0.0', *map(str, args)]
        result = subprocess.run(command, capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode == 0, success, result.stderr)
        return json.loads(result.stdout) if success else result.stderr

    def bundle(self):
        return self.run_cli('bundle', '--mode', 'release', '--directory', self.output)

    def verify(self, **kwargs):
        return self.run_cli('verify', '--directory', self.output, '--commit', self.commit, **kwargs)

    def test_tag_and_public_identity(self):
        self.assertEqual(self.run_cli('check')['commit'], self.commit)
        for args, expected in [
            (['--publisher', 'build-lens-local'], 'Publisher ID'),
            (['--publisher', ''], 'Publisher ID'),
            (['--ref', 'refs/heads/main'], 'version tag'),
        ]:
            with self.subTest(args=args):
                self.assertIn(expected, self.run_cli('check', *args, success=False))

    def test_version_and_dirty_checkout_rejected(self):
        path = self.root / 'package.json'
        path.write_text('{"version":"27.0.0"}', encoding='utf-8', newline='\n')
        self.assertIn('versions differ', self.run_cli('check', success=False))
        path.write_text(self.files['package.json'], encoding='utf-8', newline='\n')
        (self.root / 'untracked.txt').write_text('pending', encoding='utf-8', newline='\n')
        self.assertIn('uncommitted', self.run_cli('check', success=False))

    def test_roundtrip_has_exact_source_and_payloads(self):
        self.bundle()
        info = self.verify()
        self.assertFalse(info['dirty'])
        with zipfile.ZipFile(self.output / 'zephyr-build-lens-26.0.0-source.zip') as archive:
            self.assertEqual(set(archive.namelist()), {'zephyr-build-lens/' + n for n in self.files})
            for name, data in self.files.items():
                self.assertEqual(archive.read('zephyr-build-lens/' + name), data.encode())
        self.assertIn('already finalized', self.run_cli(
            'bundle', '--mode', 'release', '--directory', self.output, success=False))

    def test_tampered_distribution_rejected(self):
        self.bundle()
        with self.vsix.open('ab') as stream:
            stream.write(b'changed')
        self.assertIn('checksum mismatch', self.verify(success=False))

    def test_unlisted_files_rejected(self):
        self.bundle()
        (self.output / 'unexpected.txt').write_text('extra', encoding='utf-8', newline='\n')
        self.assertIn('unlisted files', self.verify(success=False))

    def test_payload_must_match_checkout(self):
        with zipfile.ZipFile(self.vsix, 'w') as archive:
            archive.writestr('extension/package.json', self.files['extensions/vscode/package.json'])
            archive.writestr('extension/core/zephyr_build_lens/__init__.py', b'old version')
        self.assertIn('VSIX core differs', self.run_cli(
            'bundle', '--mode', 'release', '--directory', self.output, success=False))

    def test_development_records_uncommitted_contents(self):
        path = self.root / 'package.json'
        path.write_text(self.files['package.json'] + '\n', encoding='utf-8', newline='\n')
        info = self.run_cli('bundle', '--mode', 'development', '--directory', self.output)
        self.assertTrue(info['dirty'])
        with zipfile.ZipFile(self.output / 'zephyr-build-lens-26.0.0-source.zip') as archive:
            self.assertEqual(archive.read('zephyr-build-lens/package.json'), path.read_bytes())


class FixtureTextModeContract(unittest.TestCase):
    def test_release_and_development_with_windows_text_defaults(self):
        # Emulate Windows text writes without changing native Path or subprocess behavior.
        # Explicit newline arguments must still take precedence, as on Windows itself.
        original = Path.write_text

        def windows_write_text(path, data, encoding=None, errors=None, newline=None):
            return original(path, data, encoding=encoding, errors=errors,
                            newline="\r\n" if newline is None else newline)

        for name in ("test_roundtrip_has_exact_source_and_payloads",
                     "test_development_records_uncommitted_contents"):
            with self.subTest(name=name), mock.patch.object(Path, "write_text", windows_write_text):
                case = ReleaseContract(name)
                try:
                    case.setUp()
                    getattr(case, name)()
                finally:
                    case.doCleanups()


if __name__ == '__main__':
    unittest.main()
