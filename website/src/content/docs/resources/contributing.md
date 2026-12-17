---
title: Contributing
description: How to contribute to Scope, propose changes, and follow the project's contribution and licensing policies.
---

Contributions aren't limited to new workers. Documentation improvements,
reproducible bug reports, evaluation examples, tests, and accessibility fixes
are useful ways to get involved.

## Before you start

Search [existing issues](https://github.com/microsoft/scope/issues) before
reporting a bug or proposing a feature. For larger changes, open an issue to
discuss the approach before implementation. Include reproduction steps and
relevant versions in bug reports, and remove credentials and sensitive run
content from logs.

Set up your environment with
[Local development](/getting-started/local-development/), then use the
[Development guide](/resources/development/) to find the relevant components
and architecture references. Read
[CONTRIBUTING.md](https://github.com/microsoft/scope/blob/main/CONTRIBUTING.md)
for coding conventions, testing requirements, and the pull request process.

Several ways to run Scope locally are available: Docker Compose (recommended),
native processes, and an experimental devcontainer with native and Kind modes.
The devcontainer requires a privileged, disposable environment; its Kind mode has
been tested in GitHub Codespaces, including browser sign-in. See
[Choose how to run Scope](https://github.com/microsoft/scope/blob/main/CONTRIBUTING.md#choose-how-to-run-scope)
for a comparison and the
[devcontainer documentation](https://github.com/microsoft/scope/blob/main/docs/architecture/devcontainer.md)
for details.

## Pull requests

Open pull requests against `microsoft/scope`, including when working from a
fork. Target `main` unless your change belongs to a maintainer's
[integration branch](https://github.com/microsoft/scope/blob/main/CONTRIBUTING.md#integration-branches).
Keep changes focused, include appropriate tests, and update
affected documentation. See
[Reviewing and merging community contributions](https://github.com/microsoft/scope/blob/main/CONTRIBUTING.md#reviewing-and-merging-community-contributions)
for what to expect during review, including acknowledgement and follow-up
timelines.

Most contributions require the
[Microsoft Contributor License Agreement](https://cla.opensource.microsoft.com).
The CLA bot will determine whether you need to sign and guide you through it.

Everyone participating in the project is expected to follow the
[Code of Conduct](https://github.com/microsoft/scope/blob/main/CODE_OF_CONDUCT.md).

For usage questions and private vulnerability reporting, see
[Support and security](/resources/support/).

## License and trademarks

Scope is licensed under the
[MIT License](https://github.com/microsoft/scope/blob/main/LICENSE).
Third-party attributions are in
[NOTICE](https://github.com/microsoft/scope/blob/main/NOTICE); contributors
changing dependencies should follow the
[notice maintenance instructions](https://github.com/microsoft/scope/blob/main/CONTRIBUTING.md#third-party-notices).

This project may contain trademarks or logos for projects, products, or
services. Authorized use of Microsoft trademarks or logos must follow
[Microsoft's Trademark and Brand Guidelines](https://www.microsoft.com/en-us/legal/intellectualproperty/trademarks/usage/general).
Use of Microsoft trademarks or logos in modified versions of this project
must not cause confusion or imply Microsoft sponsorship. Any use of
third-party trademarks or logos is subject to those parties' policies.
