# SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
# SPDX-License-Identifier: Apache-2.0

"""Exercise release recovery through a stateful GitHub CLI double, without publishing."""

import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

TOOLS = Path(__file__).resolve().parents[2] / "tools"
with mock.patch.object(sys, "path", [str(TOOLS), *sys.path]):
    spec = importlib.util.spec_from_file_location("publish_github_release", TOOLS / "publish_github_release.py")
    publisher = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(publisher)


class GitHubReleaseUploadContract(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        (self.directory / "extension").mkdir()
        (self.directory / "extension/lens.vsix").write_bytes(b"verified VSIX")
        (self.directory / "SHA256SUMS").write_bytes(b"checksums")
        self.info = {"repository": "fixture/lens", "ref": "refs/tags/v26.0.1",
                     "version": "26.0.1", "commit": "a" * 40}
        self.remote_commit = self.info["commit"]
        self.release = {"tag_name": "v26.0.1", "assets": [], "immutable": False}
        self.immutable_new_releases = False
        self.calls = []
        self.failure = None
        self.payloads = {}
        patch = mock.patch.object(publisher.subprocess, "run", side_effect=self.github)
        patch.start()
        self.addCleanup(patch.stop)

    def github(self, command, **kwargs):
        self.calls.append(command)
        args = command[1:]
        output, error, code = b"", b"", 0
        if args[0] == "api" and "/commits/" in args[1]:
            output = self.remote_commit.encode()
        elif args[0] == "api" and "/releases/tags/" in args[1]:
            if self.failure:
                error, code = self.failure, 1
            elif self.release is None:
                error, code = b"gh: Not Found (HTTP 404)", 1
            else:
                output = json.dumps(self.release).encode()
        elif args[:2] == ["release", "create"]:
            if self.release is not None:
                error, code = b"a release with the same tag name already exists: v26.0.1", 1
            else:
                self.release = {"tag_name": args[2], "assets": []}
                # gh creates a draft, uploads initial assets, then publishes it.
                for filename in args[3:args.index("--repo")]:
                    path = Path(filename)
                    self.asset(path.name, path.read_bytes())
                self.release["immutable"] = self.immutable_new_releases
        elif args[:2] == ["release", "upload"]:
            if self.release.get("immutable"):
                error, code = b"HTTP 422: release is immutable", 1
            else:
                path = Path(args[3])
                self.asset(path.name, path.read_bytes())
        elif args[0] == "api" and "/releases/assets/" in args[1]:
            output = self.payloads[int(args[1].rsplit("/", 1)[1])]
        else:
            self.fail("Unexpected GitHub command: " + repr(command))
        return subprocess.CompletedProcess(command, code, output, error)

    def asset(self, name, data, digest=True):
        identity = len(self.release["assets"]) + 1
        self.payloads[identity] = data
        self.release["assets"].append({"id": identity, "name": name, "state": "uploaded",
                                      "digest": "sha256:" + publisher.sha(data) if digest else None})

    def mutations(self):
        return [call for call in self.calls if call[1] == "release"]

    def test_existing_empty_release_gets_assets_without_create(self):
        publisher.publish(self.directory, self.info)
        self.assertEqual({asset["name"] for asset in self.release["assets"]}, {"lens.vsix", "SHA256SUMS"})
        self.assertTrue(all(call[2] == "upload" for call in self.mutations()))

    def test_absent_release_is_created_with_initial_assets(self):
        self.release = None
        publisher.publish(self.directory, self.info)
        self.assertEqual(self.mutations()[0][2], "create")
        self.assertIn("--verify-tag", self.mutations()[0])
        self.assertEqual(len(self.release["assets"]), 2)
        self.assertEqual(len(self.mutations()), 1)

    def test_new_immutable_release_has_all_assets_before_publication(self):
        self.release = None
        self.immutable_new_releases = True
        publisher.publish(self.directory, self.info)
        self.assertTrue(self.release["immutable"])
        self.assertEqual({asset["name"] for asset in self.release["assets"]},
                         {"lens.vsix", "SHA256SUMS"})
        self.assertEqual(len(self.mutations()), 1)
        self.assertEqual(self.mutations()[0][2], "create")
        self.calls.clear()
        result = publisher.publish(self.directory, self.info)
        self.assertEqual(result["assets_to_upload"], [])
        self.assertEqual(set(result["unchanged_assets"]), {"lens.vsix", "SHA256SUMS"})
        self.assertEqual(self.mutations(), [])

    def test_complete_retry_does_not_mutate(self):
        publisher.publish(self.directory, self.info)
        self.calls.clear()
        result = publisher.publish(self.directory, self.info)
        self.assertEqual(result["assets_to_upload"], [])
        self.assertEqual(self.mutations(), [])

    def test_partial_retry_only_uploads_missing_asset(self):
        self.asset("lens.vsix", b"verified VSIX", digest=False)
        publisher.publish(self.directory, self.info)
        self.assertEqual([Path(call[4]).name for call in self.mutations()], ["SHA256SUMS"])

    def test_conflict_stops_before_any_upload(self):
        self.asset("lens.vsix", b"other package")
        with self.assertRaisesRegex(ValueError, "asset differs: lens.vsix"):
            publisher.publish(self.directory, self.info)
        self.assertEqual(self.mutations(), [])

    def test_auth_or_network_failure_does_not_create_release(self):
        for failure in (b"HTTP 403: denied", b"TLS connection failed"):
            with self.subTest(failure=failure):
                self.failure = failure
                with self.assertRaises(ValueError):
                    publisher.publish(self.directory, self.info)
                self.assertEqual(self.mutations(), [])

    def test_dry_run_leaves_existing_and_absent_release_untouched(self):
        for release in (self.release, None):
            with self.subTest(release=release):
                self.release = release
                result = publisher.publish(self.directory, self.info, dry_run=True)
                self.assertEqual(len(result["assets_to_upload"]), 2)
                self.assertEqual(self.mutations(), [])

    def test_immutable_release_with_missing_assets_is_rejected(self):
        self.release["immutable"] = True
        with self.assertRaisesRegex(ValueError, "immutable"):
            publisher.publish(self.directory, self.info)
        self.assertEqual(self.mutations(), [])

    def test_moved_remote_tag_is_rejected_before_upload(self):
        self.remote_commit = "b" * 40
        with self.assertRaisesRegex(ValueError, "tag differs"):
            publisher.publish(self.directory, self.info)
        self.assertEqual(self.mutations(), [])

    def test_invalid_distribution_stops_before_any_github_request(self):
        arguments = ["publish_github_release.py", "--directory", str(self.directory),
                     "--publisher", "fixture", "--repository", "fixture/lens",
                     "--ref", self.info["ref"], "--commit", self.info["commit"]]
        with mock.patch.object(sys, "argv", arguments), \
                mock.patch.object(publisher, "verify", side_effect=ValueError("checksum mismatch")), \
                mock.patch.object(sys, "stderr", io.StringIO()), \
                self.assertRaises(SystemExit) as error:
            publisher.main()
        self.assertEqual(error.exception.code, 1)
        self.assertEqual(self.calls, [])


if __name__ == "__main__":
    unittest.main()
