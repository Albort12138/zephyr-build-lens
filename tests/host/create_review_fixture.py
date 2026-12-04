# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Create an isolated linked ELF for native diff/editor integration testing."""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))
from zephyr_build_lens.elf import Image  # noqa: E402
from zephyr_build_lens.evidence import fingerprint  # noqa: E402
from zephyr_build_lens.model import join_devices  # noqa: E402

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--output', required=True)
args = parser.parse_args()
root = Path(args.output).resolve()
root.mkdir(parents=True, exist_ok=False)
build = root / 'build'
build.mkdir(exist_ok=True)
source = root / 'driver.c'
source.write_text('''struct device;
struct ops { int (*init)(const struct device *); };
struct config { int min_uv; const struct device *const *children; };
struct data { int enabled; };
struct device { const struct config *config; struct data *data; struct ops ops; };
extern const struct device __device_dts_ord_2;
#define CHILD(n) static const struct config child_config_##n = { 800000, 0 }; \\
 static struct data child_data_##n; \\
 const struct device __device_dts_ord_##n = { &child_config_##n, &child_data_##n, { 0 } };
#define PMU_POWERCON_PARENT_DEFINE(inst) \\
 static int pmu_powercon_parent_init_##inst(const struct device *dev) \\
 { \\
  return dev->config->min_uv; \\
 } \\
 static const struct device *const pmu_powercon_children_##inst[] = { &__device_dts_ord_2 }; \\
 _Static_assert(sizeof(pmu_powercon_children_##inst) != 0, "children"); \\
 static const struct config pmu_powercon_parent_config_##inst = { \\
  .min_uv = -1, \\
  .children = pmu_powercon_children_##inst, \\
 }; \\
 const struct device __device_dts_ord_1 = { &pmu_powercon_parent_config_##inst, \\
  0, { pmu_powercon_parent_init_##inst } }; \\
 CHILD(2)
PMU_POWERCON_PARENT_DEFINE(0)
int main(void) { return 0; }
''')
(root / 'before.c').write_text(source.read_text().replace('.min_uv = -1,', '.min_uv = 100,'))
cc = os.environ.get('DEVICE_PREVIEW_TEST_CC') or shutil.which('arm-zephyr-eabi-gcc')
if not cc:
    raise SystemExit('Set DEVICE_PREVIEW_TEST_CC to an ELF-producing compiler')
command = [
    cc,
    '-g',
    '-O0',
    '-nostdlib',
    '-Wl,-e,main',
    '-o',
    str(build / 'zephyr.elf'),
    str(source),
]
started = datetime.now(UTC).isoformat()
subprocess.run(command, check=True, capture_output=True)
finished = datetime.now(UTC).isoformat()
image = Image(build / 'zephyr.elf')
graph = image.extract()
image.close()
nodes = [
    {
        'path': path,
        'ordinal': ordinal,
        'status': 'okay',
        'labels': [label],
        'sources': [],
        'properties': {},
        'compatible': [],
    }
    for path, ordinal, label in [('/pmu', 1, 'pmu_powercon'), ('/pmu/ldo0v8', 2, 'ldo0v8')]
]
config = {
    'APPLICATION_SOURCE_DIR': str(root),
    'Python3_EXECUTABLE': sys.executable,
    'CMAKE_C_COMPILER': cc,
    'ZEPHYR_TOOLCHAIN_VARIANT': 'zephyr',
}
(build / 'CMakeCache.txt').write_text(
    '\n'.join(key + ':STRING=' + value for key, value in config.items())
)
(build / 'compile_commands.json').write_text(
    json.dumps(
        [
            {
                'directory': str(root),
                'file': str(source),
                'arguments': [cc, '-g', '-O0', '-c', str(source), '-o', str(build / 'driver.o')],
            }
        ]
    )
)
snapshot = {
    'schema': 'zephyr-device-preview/1',
    'tool': {'version': '0.6.0'},
    'created_at': finished,
    'source': {'workspace': str(root), 'revision': 'isolated-test-fixture'},
    'review': {'scope': 'patch', 'baseline': 'isolated fixture'},
    'devices': join_devices(graph, nodes),
    'objects': graph['objects'],
    'inputs': {'files': {str(source): fingerprint(source)}},
    'build': {
        'board': 'isolated-test-fixture',
        'directory': str(build),
        'configuration': config,
        'source_correspondence': 'isolated_compiler_fixture',
        'artifacts': {str(build / 'zephyr.elf'): fingerprint(build / 'zephyr.elf')},
        'elf_observed_mtime_ns': (build / 'zephyr.elf').stat().st_mtime_ns,
        'receipt': {
            'started_at': started,
            'finished_at': finished,
            'command': command,
            'exit_code': 0,
        },
    },
    'comparison': {'status': 'unavailable'},
}
snapshot['id'] = hashlib.sha256(json.dumps(snapshot, sort_keys=True).encode()).hexdigest()
(root / 'snapshot.json').write_text(json.dumps(snapshot, indent=2))
print(root)
