<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Packaging and publication

Target version: 26.0.1. License: Apache-2.0. Author: Albort Xue <albort.yao.xue@gmail.com>.
The checkout retains the local test identity `build-lens-local.zephyr-build-lens`.
Public identity is supplied when assembling a release. Packaging never publishes by itself.

## Automatic test packages

Every branch push, pull request and manual **Test packages** run calls the reusable tests workflow.
Portable checks run on Windows, Linux and macOS; linked ELF fixtures run on Linux. Only after all
checks pass does a macOS job build the universal VSIX, Python wheel and source distributions.
The macOS helper contains arm64 and x86_64 slices; the VSIX has no platform target restriction.

In GitHub, open **Actions → Test packages → successful run → Artifacts**. Download the artifact
named `zephyr-build-lens-COMMIT-RUN-ATTEMPT`, unzip it, and install
`extension/zephyr-build-lens-26.0.1-universal.vsix` with **Install from VSIX** or:

```sh
code --install-extension path/to/extension/zephyr-build-lens-26.0.1-universal.vsix --force
```

Each artifact includes `build-info.json` (commit/run/time), `source-manifest.json` (source hashes),
`SHA256SUMS`, a full tracked-source ZIP, and Python distributions. Artifacts expire after 30 days.
Artifact downloads require GitHub access; see the
[GitHub artifact guide](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts).
These packages use the local Publisher ID. They do not update the Marketplace installation.
PR packages contain the revision checked out by Actions, usually the PR merge revision;
`build-info.json` records the actual commit rather than assuming the PR head.

## Local reproduction

Install Python 3.12+, Node.js 22+, development dependencies, and the locked packager:

```sh
python -m pip install -e ".[dev]"
npm ci
python tools/test.py --portable
python tools/test.py --compiler /path/to/gcc --zephyr /path/to/zephyr
python -m build
python tools/package_extension.py --development --output dist/extension
python tools/release.py bundle --directory dist --mode development
```

Use a fresh `dist` output for each distribution. The bundler refuses to overwrite a finalized
`SHA256SUMS`. Stage new source files before bundling: the source ZIP includes tracked/indexed paths
with their current worktree contents. Development bundles may be dirty and explicitly record it.
Public release bundles require a clean checkout and a matching version tag. On Linux/Windows,
provide a prebuilt universal helper via `--native-helper`; automatic packaging builds it on macOS.

## One-time public setup

1. Create the intended public GitHub repository under the maintainer's account. Review the initial
   source, copyright, fixtures and documentation before uploading. Configure the actual remote and
   default branch. None of these tools creates or pushes a repository.
2. Create a Publisher through [Marketplace management](https://marketplace.visualstudio.com/manage).
   Its Publisher ID becomes part of the permanent extension ID. A display name is a separate field.
3. In the GitHub repository, add **Settings → Secrets and variables → Actions → Variables**:
   `MARKETPLACE_PUBLISHER` = that registered Publisher ID. It is not a credential.
4. In the Publisher's Trusted Publishing configuration, authorize the exact GitHub owner,
   repository and workflow filename **`release.yml`**. Leave Environment empty for the supplied
   workflow, which does not declare a GitHub Environment. If adding an Environment later, configure
   exactly the same value on both sides.
5. Ensure repository policies allow Actions and the workflow's declared permissions. Only the
   Marketplace job requests `id-token: write`; only the GitHub Release job requests `contents: write`.

The locked `@vscode/vsce` 4.1.1 supports `publish --oidc`. No Marketplace PAT is stored in this
workflow. Follow the [official publishing guide](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)
for Trusted Publishing setup. The Azure DevOps global PAT retirement was postponed to January 27,
2027, according to the [updated Microsoft announcement](https://devblogs.microsoft.com/devops/retirement-of-global-personal-access-tokens-in-azure-devops/);
older documentation may still show December 1, 2026. OIDC avoids depending on that migration.

## Release flow

Version 26.0.0 is the initial public release. This update targets 26.0.1.
Every subsequent Marketplace release requires a new version; do not reuse an existing version tag.
Update the Python `__version__`, extension manifest, development `package.json` and npm lockfile
consistently. `preview: true` affects the listing and is separate from the pre-release update channel.

For a public package rehearsal, assemble locally with the actual identities; this does not publish:

```sh
python tools/package_extension.py --publisher YOUR-PUBLISHER \
  --repository https://github.com/YOUR-OWNER/zephyr-build-lens --output dist/extension
```

When ready to publish, commit the reviewed source, create `v26.0.1` at that commit, and push the tag
to the actual remote. **Pushing a `v*` tag triggers publication.** The Release workflow validates
Publisher configuration, tag/version agreement and clean source, runs all tests, builds once,
then downloads and verifies those exact bytes before `vsce publish --oidc --packagePath ...`.
After Marketplace publication succeeds, it creates a GitHub Release with the same VSIX, Python
packages, source ZIP, manifests and checksums. The assembled manifest derives repository/homepage/
Issues links from `github.repository`; public assembly rejects the local Publisher identity.

The workflow can also be run manually on an existing version tag. With **publish unchecked** it
only creates the public package artifact; checking it publishes to both services. Running it on a
branch fails preflight. For a first remote rehearsal without publishing on tag push, temporarily
restrict the release trigger to `workflow_dispatch` in the reviewed source before uploading a tag.

A Marketplace success followed by a GitHub Release failure is a partial release. Re-run only the
failed GitHub Release job while the artifact is retained; do not re-publish the same Marketplace
version. The GitHub upload step reuses an existing release, preserves its notes, and uploads only
missing assets. Existing assets must have identical SHA-256 digests; conflicting assets stop the
upload without overwriting anything. A partially uploaded release can therefore be resumed.
For a new release, initial assets are passed to `gh release create` so the CLI uploads them to a
draft before publishing. This also supports repositories with release immutability enabled.
An already published immutable release cannot accept missing assets; the uploader reports that
condition instead of attempting to modify it.

When recovering a tag whose workflow still uses unconditional `gh release create`, re-running that
old job uses the old code and will fail again. Download the original run's package artifact and use
the fixed uploader with a separate clean checkout of the original tag:

```sh
python tools/publish_github_release.py --root /path/to/clean-tag-checkout \
  --directory /path/to/original-artifact --publisher YOUR-PUBLISHER \
  --repository YOUR-OWNER/zephyr-build-lens --ref refs/tags/v26.0.1 \
  --commit ORIGINAL-TAG-COMMIT --dry-run
```

The dry run verifies the entire distribution and checks existing release assets without uploading.
Remove `--dry-run` only when ready to add the missing assets. Do not rebuild the original artifact,
move the tag, delete the existing release, or rerun Marketplace publication to recover this step.

A rejection by Marketplace requires reading its job error and correcting the actual
identity, policy or package issue. Missing Publisher configuration stops before tests/package/upload.

Uninstall the local test extension before testing the public identity to avoid two Hover providers.
The public and local extension IDs differ. Manual upload through Marketplace management remains
available; it is a separate action from creating a GitHub Release.

## Validation boundaries

Local automation checks do not prove GitHub-hosted runners, Marketplace authorization, OIDC token
exchange or real Windows Agents Changes mouse interaction. Record first remote run URLs and actual
publication results after public setup. See [validation evidence](validation.md).
