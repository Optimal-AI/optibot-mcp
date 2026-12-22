# Changelog

## [Unreleased]

### Added

- The review tools explain a refusal for a low Agent Credits balance: "Review not started. You reached the limit of reviews included in your plan. Add Agent Credits to continue or contact billing.", with a link to the billing page. Before, the tools said the plan does not include code reviews.
- The review tools other than `review_agent` return the error's HTTP status and code as structured content next to the error text.
- `trigger_security_scan` returns `kind: "subscription_required"` when the organization has no active subscription, instead of an Agent Credits message with an unknown balance.

### Changed

- `review_agent` stops when its context step is refused for a low balance, so one refused review no longer counts as two.
- `review_agent` shows the same Agent Credits message and link when a review that was accepted and retried is then refused for a low balance.
- Scan refusals say "Agent Credits" instead of "AI credits". A billing link the service sends is shown only when it is an https link on the Optibot host; otherwise the tools show the default billing page.
- The missing-context resubmit line says "This counts as one more review."

## [1.7.0] - 2026-10-16

### Added

- `review_agent` runs a context step before reviewing a change of 200 or more changed lines. The step asks Optibot which other files in the repository the review will need, reads them from the working copy, and sends them with the review, so the reviewer rarely reports missing context. The step and the review count as one review. The tool names the files before it reads them and reports what the step did in `meta.scout`. It reads only files git tracks, and it skips files git ignores, files inside `.git`, binary files, files with credential-like names, and files whose content looks like a key or token. Pass `scout: false` to turn the step off. A backend without the step reviews as before.

### Changed

- `review_agent` output describes a review's `meta` as `mode` and `durationMs`, in both the rendered text and the declared output schema.
- `get_status` reports an authentication error when the service rejects the key, instead of a partial status.
- Scan pricing output shows prices only.
- Updated dependencies; `npm audit` reports no known advisories.
- Smaller published package.

### Security

- The minimum `@modelcontextprotocol/sdk` is now 1.32.1. Earlier versions carry a published advisory.
- `review_agent` does not send files inside `.git`, including through a symlink. The diagnostics file is refused the same way.
- `review_agent` does not send related files that your repository ignores, credential files such as `.envrc` and Terraform variable files, or files whose content contains a private key or an API token. Each skipped file is named in the result.

### Fixed

- `review_agent` and `review_local_changes` review new files that git does not ignore as part of the change. Before, a new file reached the reviewer only as context, and a change made only of new files returned "No changes to review." A new file whose content contains a private key or an API token is not sent.
- `get_security_scan` on an unknown scan id suggests `list_security_scans`.
- Tool descriptions describe what each tool does rather than how the service works.
- Review progress notifications strip control characters from the tool name and file path or search pattern they show.

### Documentation

- Clarified and condensed the README and this changelog.

## [1.6.0] - 2026-09-16

### Added

- New `review_agent` tool: an agent-mode review of uncommitted local changes for a coding-agent host that already holds the working copy. It returns structured findings (severity, category, confidence, file and line range), a summary, and an overall pass/fail. Pass `relatedPaths` to attach context files the diff does not include, and `diagnosticsPath` to attach a local `tsc` or `eslint` run. When a review reports missing context, call the tool again with those paths in `relatedPaths`.
- The review is submitted and then waited for, so no single request has to stay open for the whole review.
- `review_agent` returns the review as structured data as well as markdown. The tool declares an output schema mirroring the review response, so a host reads findings, severities and the pass/fail verdict as JSON instead of parsing headings. This raises the minimum `@modelcontextprotocol/sdk` to 1.11.4, the first release with `registerTool`.
- The tool reports progress while it waits. An agent review can run for minutes, and a silent tool call reads to a host as a hung one; each poll emits a notification, which also refreshes the timeout of a host that resets it on activity.
- A review that cannot finish says which of two things happened — the diff was too large for the reviewer to read, or the service stopped a review that ran too long — instead of passing the server's error text through.

### Changed

- Finding ids are documented as labels within one response rather than as stable keys. Match a finding on its file, line range, and category instead.
- `review_agent` no longer asks the host to classify findings as signal or noise. The Optibot skill dropped that self-report, and the two hosts now say the same thing about the same review.
- Every suggested fix is labelled as something to confirm with the user before applying. It is model output derived from the reviewed code, which the service treats as untrusted, and the consumer here can edit files unattended.
- The MCP registry manifest (`server.json`) carries the package version.

### Fixed

- With no daily review cap, the review counter is omitted, and `get_status` says `No daily limit.`
- Error messages from the service reach the host intact.
- Related-context files are only read from inside the repository.
- The server reports its package version to the host.

## [1.5.0] - 2026-08-12

### Changed

- Trial and global review-limit messages now show the used count alongside the limit ("used 30 of 30 code reviews") when the backend reports it, instead of only the limit. When the used count is absent or invalid, the previous limit-only phrasing is preserved.

## [1.4.0] - 2026-05-20

### Added

- Requests identify the MCP server and its version to the service.

## [1.3.2] - 2026-05-08

### Packaging

- The published npm package now includes `CHANGELOG.md` and `SECURITY.md` so version history and the disclosure policy are available offline alongside the install.
- README links the changelog and security policy.

## [1.3.1] - 2026-05-07

### Security & reliability

- Security hardening across the server.
- Backend responses are sanitized before being returned in tool results, so the host AI only sees clean text.
- Per-review aggregate upload size is now capped (default 25 MB) so large or vendored repos don't send unnecessary data over the wire.
- Refreshed transitive dependencies; `npm audit` is clean.
- CI workflow uses pinned action versions and least-privilege permissions; Dependabot is enabled for npm and GitHub Actions.

### Reliability

- Progress notifications no longer disrupt the server when a host configuration doesn't accept them — the capability is now advertised explicitly and notification delivery is best-effort.
- `get_status` cleanly omits the review-quota section when the backend response doesn't include those fields, instead of rendering placeholders.

### Documentation

- README highlights that `create_api_key` and `setup_ci` output appears in your AI host's conversation transcript, with guidance on rotating the key after copying it into your CI secret store.
- New `SECURITY.md` describes how to report security issues privately.

## [1.3.0] - 2026-04-30

### Added — Guided CI onboarding

- **`setup_ci`** — recommended starting point for any "set up Optibot in CI" workflow. Mints a long-lived API key bound to the active organization and returns a copy-ready export line for your CI secret store. Refuses to run inside CI runners.
- `check_auth` and `login` now reference `setup_ci` so AI hosts route CI questions correctly.
- `create_api_key` results include the export line for direct callers.

### Removed

- `get_profile` — functionality is covered by `check_auth` (auth source + active org) and `get_status` (review quota).

## [1.2.0] - 2026-04-21

### Added — Feature parity with the Optibot CLI

- **Organization management:** `list_organizations`, `get_current_organization`, `switch_organization` — list, inspect, and rescope the active org.
- **Security scans (8 tools):** `trigger_security_scan`, `list_security_scans`, `get_security_scan`, `get_security_usage`, `get_security_pricing`, `list_scannable_repos`, `get_security_config`, `update_security_config`. Live progress notifications during a scan; configurable timeout with a "still running" handoff for long jobs.
- **`get_status`** — consolidated status view: auth method, active organization, and daily review quota in a single call.
- **Onboarding support** in `login` — when an account requires onboarding, the tool surfaces the setup URL instead of silently failing.

### Changed

- Sign-in moved to a unified authentication flow.
- The active organization is not stored separately from the login.

### Security

- All server-provided strings (org names, error messages, scan reports, etc.) are sanitized before being returned in tool results.

## [1.1.0] - 2026-03-18

### Security

- Files commonly used to hold secrets (`.env*`, `*.pem`, `*.key`, credentials, etc.) are skipped when uploading code for review, with a logged notice.
- `OPTIBOT_API_URL` must use HTTPS; non-HTTPS values are rejected.
- Source maps are excluded from the published package.

### Changed

- Minimum Node.js version raised to `>=22.0.0` (Active LTS).

## [1.0.0] - 2026-03-11

### Added

- MCP server with 10 tools for AI-powered code reviews.
- Review tools: `review_local_changes`, `review_branch`, `review_diff_file`.
- Authentication: `login`, `logout`, `check_auth`, `get_profile`.
- API key management: `create_api_key`, `list_api_keys`, `delete_api_key`.
- Real-time review progress notifications.
- Support for Claude Desktop, Cursor, Windsurf, and Claude Code.
