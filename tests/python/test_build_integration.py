# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Workspace registration contracts, with actual west local configuration files."""

import json
import shlex
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from zephyr_build_lens.build_integration import config_at, merged_modules, module_arguments, register
from west.configuration import ConfigFile


class RegistrationContract(unittest.TestCase):
    def test_external_local_config_override_is_rejected_without_writes(self):
        with (
            patch.dict("os.environ", {"WEST_CONFIG_LOCAL": "/another/workspace/config"}),
            self.assertRaisesRegex(ValueError, "outside the selected workspace"),
        ):
            config_at("/selected/workspace")

    def test_existing_modules_arguments_and_quoting_survive_enable_and_remove(self):
        original = shlex.join(
            [
                '-DOTHER=hello world',
                '-DEXTRA_ZEPHYR_MODULES:STRING=/a;/b',
                '-DZEPHYR_EXTRA_MODULES=/alias',
                '-GNinja',
            ]
        )
        enabled = module_arguments(original, '/module with spaces')
        args = shlex.split(enabled)
        self.assertIn('-DOTHER=hello world', args)
        self.assertIn('-DEXTRA_ZEPHYR_MODULES=/a;/b;/module with spaces', args)
        self.assertIn('-DZEPHYR_EXTRA_MODULES=/alias', args)
        self.assertIn('-GNinja', args)
        self.assertEqual(module_arguments(enabled, '/module with spaces'), enabled)
        removed = shlex.split(module_arguments(enabled, remove=['/module with spaces']))
        self.assertIn('-DEXTRA_ZEPHYR_MODULES=/a;/b', removed)
        self.assertNotIn('-DEXTRA_ZEPHYR_MODULES=', removed)

    def test_windows_forward_slash_paths_and_last_cache_assignment(self):
        original = shlex.join(
            [
                '-DEXTRA_ZEPHYR_MODULES=C:/old',
                '-DEXTRA_ZEPHYR_MODULES=C:/Program Files/module;D:/other',
            ]
        )
        args = shlex.split(module_arguments(original, 'C:/lens runtime'))
        self.assertEqual(
            args, ['-DEXTRA_ZEPHYR_MODULES=C:/Program Files/module;D:/other;C:/lens runtime']
        )
        self.assertEqual(merged_modules('/a;/b;/a', '/b', ['/b']), '/a;/b')

    def test_registration_is_local_idempotent_and_preserves_later_user_edits(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / '.west').mkdir()
            (root / '.west/config').write_text(
                '[manifest]\npath = zephyr\n\n[build]\ncmake-args = -DKEEP=original\n'
            )
            args = SimpleNamespace(
                action='enable', source=str(root), workspace=str(root), build_dir=None
            )
            first = register(args)
            second = register(args)
            self.assertEqual(first['module'], second['module'])
            effective = config_at(root).get('build.cmake-args')
            self.assertEqual(
                len([a for a in shlex.split(effective) if a.startswith('-DEXTRA_ZEPHYR_MODULES=')]),
                1,
            )
            self.assertIn('-DKEEP=original', shlex.split(effective))
            config_at(root).set('build.cmake-args', effective + ' -DLATER=added', ConfigFile.LOCAL)
            args.action = 'disable'
            disabled = register(args)
            final = shlex.split(config_at(root).get('build.cmake-args'))
            self.assertEqual(final, ['-DKEEP=original', '-DLATER=added'])
            self.assertFalse(disabled['enabled'])
            self.assertTrue((Path(first['module']) / 'zephyr/module.yml').is_file())
            self.assertTrue((Path(first['module']) / 'core/zephyr_build_lens/cli.py').is_file())
            self.assertTrue(Path(first['config_backup']).is_file())
            self.assertEqual(
                json.loads((Path(first['module']) / 'settings.json').read_text())['scope'],
                'uncommitted',
            )

    def test_installed_runtime_runs_outside_source_with_package_resources(self):
        from zephyr_build_lens.build_integration import install_runtime, runtime_payload

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            target = install_runtime(root / "state", root)
            environment = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}
            package = target / "core/zephyr_build_lens"
            for script, arguments in [("cli.py", ["--version"]), ("build_integration.py", ["--help"])]:
                result = subprocess.run([sys.executable, str(package / script), *arguments],
                                        cwd=root, env=environment, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue(result.stdout.strip())
            from importlib.util import find_spec
            core = Path(find_spec("zephyr_build_lens").origin).parent
            before = runtime_payload(core)
            after = runtime_payload(package)
            self.assertEqual(dict(before), dict(after), "Runtime can reinstall itself without source checkout")
            self.assertTrue((package / "resources/template.html").is_file())
            self.assertIn("core/zephyr_build_lens/build_integration.py",
                          (target / "zephyr/CMakeLists.txt").read_text())

    def test_invalid_builds_are_rejected_before_registration_or_subprocess(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / '.west').mkdir()
            config = root / '.west/config'
            config.write_text('[manifest]\npath = zephyr\n')
            before = config.read_bytes()
            build = root / 'reports'
            build.mkdir()
            for cache_text, message in [
                (None, 'not a configured Zephyr build directory'),
                ('BOARD:STRING=test\n', 'not a Zephyr image build'),
            ]:
                with self.subTest(cache=cache_text):
                    if cache_text is not None:
                        (build / 'CMakeCache.txt').write_text(cache_text)
                    with (
                        patch('zephyr_build_lens.build_integration.subprocess.run') as run,
                        patch('zephyr_build_lens.build_integration.install_runtime') as install,
                        self.assertRaisesRegex(ValueError, message),
                    ):
                        register(SimpleNamespace(
                            action='enable', source=str(root), workspace=str(root),
                            build_dir=str(build),
                        ))
                    run.assert_not_called()
                    install.assert_not_called()
                    self.assertEqual(config.read_bytes(), before)
                    self.assertFalse((root / '.west/build-lens').exists())

    def test_wrong_source_build_is_rejected_before_workspace_config_changes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / '.west').mkdir()
            config = root / '.west/config'
            config.write_text('[manifest]\npath = zephyr\n')
            before = config.read_bytes()
            build = root / 'build'
            build.mkdir()
            (build / 'CMakeCache.txt').write_text('ZEPHYR_BASE:PATH=/other/source\n')
            with self.assertRaisesRegex(ValueError, 'another source'):
                register(
                    SimpleNamespace(
                        action='enable', source=str(root), workspace=str(root), build_dir=str(build)
                    )
                )
            self.assertEqual(config.read_bytes(), before)


if __name__ == '__main__':
    unittest.main()
