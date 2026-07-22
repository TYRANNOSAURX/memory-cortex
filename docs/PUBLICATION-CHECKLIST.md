# Public repository publication checklist

Making source visible and publishing a supported package are separate release
events. This checklist can approve a public source preview while keeping npm,
binary, and general-availability claims closed.

## Source and history

- [ ] The working tree and every reachable Git revision pass Gitleaks.
- [ ] The working tree and every reachable Git revision pass TruffleHog with
      verification disabled so offline-looking tokens are still reviewed.
- [ ] The zero-trace scan passes with the maintainer's external private
      identifier denylist.
- [ ] No credential appears in commit metadata, tags, notes, stashes, artifacts,
      release attachments, issues, pull requests, or workflow logs.
- [ ] Generated application bundles and package tarballs are scanned separately.
- [ ] Git identities and signatures are treated as normal public contribution
      metadata, not application secrets.

## Documentation and claims

- [ ] README quickstarts work from a clean clone using only public instructions.
- [ ] Every relative Markdown link resolves.
- [ ] Screenshots contain synthetic data and are labeled as screenshots,
      concepts, or previews accurately.
- [ ] Connector and platform claims match recorded live evidence.
- [ ] The source-preview, npm, binary-signing, and support status are explicit.
- [ ] The canonical repository URL matches package metadata and issue links.

## Packages and supply chain

- [ ] Lockfile install, build, typecheck, tests, and formatting pass.
- [ ] Dependency audit reports no vulnerability at the configured threshold.
- [ ] License and SBOM gates pass.
- [ ] CLI and connector SDK tarballs are reproducible and contain only the
      reviewed allowlist.
- [ ] No install lifecycle script was added unexpectedly.
- [ ] GitHub Actions use least privilege and reviewed, immutable action versions.

## GitHub controls

- [ ] The intended owner and canonical repository slug are final.
- [ ] Default branch protection or a ruleset requires the full CI checks.
- [ ] Force pushes and branch deletion are blocked for the protected branch.
- [ ] Private vulnerability reporting is enabled and tested.
- [ ] Issue templates, contribution policy, code of conduct, and support policy
      point to working public channels.
- [ ] Discussions, Wiki, Projects, and forking are deliberately enabled or disabled.
- [ ] Repository description, topics, social preview, and license detection are verified.
- [ ] No deployment credential is stored in GitHub unless a reviewed workflow
      requires it.

## Live-installation separation

- [ ] Production MCP registrations and schedulers use a durable installed
      runtime, not the repository build tree.
- [ ] Production data, configuration, receipts, logs, and backups live outside
      the repository.
- [ ] Cloudflare and model-provider credentials are held only by the approved
      secret systems.
- [ ] A clean clone can be deleted without affecting a live installation.
- [ ] The update and rollback process has been rehearsed against a candidate installation.

## Publication decision

Record separate verdicts:

| Release surface | Verdict |
| --- | --- |
| Public source visibility | GO or NO-GO |
| npm CLI | GO or NO-GO |
| npm connector SDK | GO or NO-GO |
| macOS binary distribution | GO or NO-GO |
| Cloud quickstart support | GO or NO-GO |
| General availability/support | GO or NO-GO |

One green row never waives a red row.

## After visibility changes

1. Clone the public URL into a clean environment.
2. Repeat secret, history, dependency, license, package, and link checks.
3. Follow the README quickstart without local workspace knowledge.
4. Verify issues and private vulnerability reporting.
5. Confirm no private Actions logs or artifacts became public unexpectedly.
6. Record the exact publication commit and public-clone evidence.
