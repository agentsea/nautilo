# Documentation

Nautilo's public documentation has two canonical homes:

- [Nautilo.ai documentation](https://nautilo.ai/docs) for users, operators,
  contributors, and architectural concepts;
- this repository for documentation that must stay versioned with the source,
  build, packaging, and release contracts.

No private repository is required to understand, build, test, contribute to,
operate, package, or release the public source tree.

## User and operator documentation

- [Install and connect](https://nautilo.ai/docs/use/install-and-connect)
- [First hour with Nautilo](https://nautilo.ai/docs/use/first-hour)
- [Choose a deployment](https://nautilo.ai/docs/operator/choose-a-deployment)
- [Local deployment](https://nautilo.ai/docs/operator/deploy/local)
- [Docker Compose deployment](https://nautilo.ai/docs/operator/deploy/docker-compose)
- [Linux server deployment](https://nautilo.ai/docs/operator/deploy/linux-server)
- [Security hardening](https://nautilo.ai/docs/operator/security-hardening)
- [Host kernel security](docs/host-kernel-security.md) — Ubuntu TCP patch checks,
  host updates, and the boundary between container and kernel maintenance.
- [Support](https://nautilo.ai/community/support)

## Contributor documentation

- [`DOCS.md`](DOCS.md) — canonical public documentation inventory
- [`README.md`](README.md) — project overview and source quick start
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — contribution and proposal workflow
- [Translations and localization](CONTRIBUTING.md#translations-and-localization) —
  language coverage, review, maintenance, and translated README conventions
- [`SECURITY.md`](SECURITY.md) — private vulnerability-reporting policy
- [`README.ai`](README.ai) — public AI-assistant and developer orientation
- [`AGENTS.md`](AGENTS.md) — repository working rules for coding agents
- [`docs/contributing/spec-template.md`](docs/contributing/spec-template.md) —
  public specification template
- [Build documentation](https://nautilo.ai/docs/build)
- [Local development](https://nautilo.ai/docs/build/development/local-development)
- [Windows x64 local source evaluation](docs/windows-local-evaluation.md) —
  prerequisites, first-owner flow, validation scope, and current blockers
- [Testing](https://nautilo.ai/docs/build/development/testing)

## GitHub contribution surfaces

- [Reproducible defect form](.github/ISSUE_TEMPLATE/01-reproducible-defect.yml)
- [Problem proposal form](.github/ISSUE_TEMPLATE/02-problem-proposal.yml)
- [Issue chooser configuration](.github/ISSUE_TEMPLATE/config.yml)
- [Implementation pull-request template](.github/pull_request_template.md)
- [Specification pull-request template](.github/PULL_REQUEST_TEMPLATE/specification.md)

## Versioned technical documentation

- [`docs/README.md`](docs/README.md) — technical documentation by topic and
  the boundary between source contracts and website guides
- [`docs/apply-patch-runtime-boundary.md`](docs/apply-patch-runtime-boundary.md)
- [`docs/crypto-browser-compatibility.md`](docs/crypto-browser-compatibility.md)
- [`docs/connected-web-browser-contract.md`](docs/connected-web-browser-contract.md)
- [`docs/bolter-connection-contract.md`](docs/bolter-connection-contract.md)
- [`docs/genie-application-bridge.md`](docs/genie-application-bridge.md)
- [Workspace HTML editor comments](docs/html-editor-comments.md)
- [`docs/officecli-provisioning.md`](docs/officecli-provisioning.md)
- [`docs/office-engines/README.md`](docs/office-engines/README.md)
- [`docs/security-research.md`](docs/security-research.md) — evidence completion,
  model-call repair, authority and source-card behavior.
- [`docs/progressive-tool-activation.md`](docs/progressive-tool-activation.md)
- [`docs/relay-host-ownership.md`](docs/relay-host-ownership.md) — relay
  transport, Desktop-session, CUA Host, fixed-handler, process-cache, and
  Electron-authority ownership.
- [`docs/server-provider-policy.md`](docs/server-provider-policy.md) — API, storage
  and runtime contract for server/personal provider funding.
- [`docs/background-authorization-transport.md`](docs/background-authorization-transport.md)
- [`docs/encryption-data-operation-ownership.md`](docs/encryption-data-operation-ownership.md)
- [`docs/mobile-time-and-workspace-sharing.md`](docs/mobile-time-and-workspace-sharing.md)
- [`docs/security-research-limits.md`](docs/security-research-limits.md)
- [`docs/quiet-events.md`](docs/quiet-events.md)
- [`docs/community-moderation.md`](docs/community-moderation.md) — admission,
  delegated person controls, and the repeatable moderation test loop.
- [`docs/video-generation-recovery.md`](docs/video-generation-recovery.md)
- [`docs/video-media-browser.md`](docs/video-media-browser.md)
- [`docs/contributing/ci.md`](docs/contributing/ci.md)

Office-engine maintenance, tests, and design references are indexed in the
[Office engines README](docs/office-engines/README.md). The
[Mobile document/media proposal](docs/contributing/proposals/mobile-document-media-save.md)
describes design scope and limitations, not store availability.

## Deployment and operations

- [`deploy/README.md`](deploy/README.md)
- [`deploy/compose-driver/README.md`](deploy/compose-driver/README.md)
- [`deploy/releases/qualification/README.md`](deploy/releases/qualification/README.md)
- [`ops/README.md`](ops/README.md)
- [`ops/runbooks/CONVENTIONS.md`](ops/runbooks/CONVENTIONS.md)

## Packaging and releases

- [`apps/desktop/README.md`](apps/desktop/README.md)
- [`apps/desktop/PACKAGE-MANIFEST.md`](apps/desktop/PACKAGE-MANIFEST.md)
- [`apps/desktop/PRODUCTION.md`](apps/desktop/PRODUCTION.md)
- [`apps/desktop/PACKAGING.md`](apps/desktop/PACKAGING.md)
- [`RELEASE.md`](RELEASE.md) — Desktop, server, CLI, Mobile, Host, and scanner channels
- [`apps/cli/RELEASING.md`](apps/cli/RELEASING.md)
- [`apps/mobile/README.md`](apps/mobile/README.md)
- [`apps/mobile/AGENTS.md`](apps/mobile/AGENTS.md)
- [`apps/mobile/releases/README.md`](apps/mobile/releases/README.md)
- [`apps/mobile/releases/ledger.json`](apps/mobile/releases/ledger.json)

## Project records

- [`CHANGELOG.md`](CHANGELOG.md)
- [`LICENSE`](LICENSE)
- [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
- [`ASSET_PROVENANCE.md`](ASSET_PROVENANCE.md)

Public problems and contribution guidance live at
[Nautilo.ai](https://nautilo.ai/community/problems). Public GitHub issues and
pull requests are the source of truth for work proposed against this repository.
