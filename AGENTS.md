# AGENTS.md

Read this before changing anything. It records what this project is, how it was designed, the rules that hold it together, and what has and has not been verified, so you can pick up where the previous work stopped.

## What this is

EDL Feed Console: a web console that lets security staff add IP indicators (addresses and CIDR ranges) to Palo Alto external dynamic list (EDL) feeds. An EDL feed is a plain text file, one entry per line, that a firewall fetches from a URL on a schedule. The console's job is to make adding to those files safe: every entry is validated against a never-block policy, every change is recorded, and temporary entries expire by themselves.

There are three editions of the same console, in three repositories owned by the same person. They share the page, the validator, the policy format, the feed and ledger formats and the test vectors. They differ in where they run, who the user is, and where the files live.

| Edition | Repository | Runs as | Users are identified by | Feeds stored in |
|---|---|---|---|---|
| Pages | `hdoublearp/edl-feed-console-pages` | Static page on GitHub Pages + GitHub Actions workflows | GitHub account (issue author's repository permission) | Azure Blob Storage |
| Azure | `hdoublearp/edl-feed-console-azure` | Azure Function App (Python) | Microsoft Entra ID sign-in, app roles | Azure Blob Storage |
| Local | `hdoublearp/edl-feed-console-local` | One Python program, standard library only | Optional: local administrator with TOTP, optional SAML | Local files |

**This repository is the Pages edition.**

## Rules that apply to all three editions

These are the invariants. Do not break them without the owner asking for it.

1. **Two validators, one truth.** The Python validator is authoritative and runs on the server side. `validate.js` mirrors it in the browser for instant feedback only. Both are tested against the same `tests/vectors.json`. Any change to validation goes into both, plus new vectors, in the same change.
2. **A request is all or nothing.** If any entry is malformed or protected, the whole request is refused and nothing is written.
3. **The never-block list lives in `policy.json`** and is read by both the page and the server. It holds special ranges, RFC 1918, RFC 6598, public DNS resolvers, and the organization's own ranges. Ranges wider than /24 (IPv4) or /64 (IPv6) are refused (`min_prefix`).
4. **Feeds.** `temp` (expires), `perm` (never expires, needs a confirmation tick in the page), `isolation` (expires; has two `targets`, inbound and outbound, each its own file; the request must tick at least one). Isolation `exempt`s the organization's own ranges so internal hosts can be listed there and nowhere else. Exemption is by exact match of a protected entry's CIDR, not by containment.
5. **The ledger** (`edl-ledger.json`) records every entry: who, when, reason, expiry, originating request and, for Isolation, directions. Expiry is driven by the ledger, never by parsing the feed file.
6. **Hand-added lines are respected.** A line someone put in a feed file by hand has no ledger record: it shows as `manual` in the viewer, is never removed by expiry, and can be removed in the viewer even if it is a protected address. Giving it a reason in the viewer adopts it with no expiry.
7. **Feed files that must already exist are never created by a request** (Temporary and Permanent in the cloud editions), so a mistyped name fails instead of writing to a file the firewall never reads. Isolation target files are created on first use.
8. **Writes are read-modify-write guarded by a version check** (blob ETag or file hash) and retried, so concurrent requests never lose entries.
9. **Request bodies are untrusted input.** They are parsed as JSON and validated field by field; they are never interpolated into a shell or a path.
10. **The page has a strict Content-Security-Policy**: no inline scripts or styles, same-origin connections only. New UI must work inside it (no inline `style=`, no inline handlers, build DOM with `textContent`, never `innerHTML` with data).
11. **Removing an entry is always allowed; adding one is always validated.** Viewer removals skip the never-block check; viewer additions do not. Rows cannot be added to Isolation from the viewer because they would have no direction.

## The page

`index.html`, `app.js`, `app.css`, `theme.js`, `validate.js`. No framework, no build step, no dependencies.

- Request form: feed, duration, category, source, ticket, reason, a textarea of indicators. Pasted text is tokenized and de-fanged (`[.]`, `(.)`, `[dot]`, `[:]`).
- Live results list under the textarea: accepted, rejected with the reason, duplicates.
- Never-block policy panel: every protected entry as a chip, grouped. Chips exempt for the selected feed are green (`chip--exempt`). **A chip glows red (`chip--hit`) while an entered indicator is refused because of it**: `validate()` returns `match` (the policy entry's `cidr`) on a `protected` failure and `runValidation()` toggles the class.
- IOC viewer dialog: one tab per feed, editable table, filter, CSV download, Save sends one `edit` request.
- Purge stale: runs expiry now. Light/dark theme follows the system, with a toggle remembered in `localStorage`.

When you change the page, change it in all three repositories unless the change is edition-specific. `validate.js` and `tests/vectors.json` logic must stay identical across editions (the vectors differ only in which placeholder organization ranges they use).

## Placeholders, and what must never be committed

These repositories are public and were prepared for sharing. They contain no real organization names, tenant or subscription IDs, storage account names, host names, people, or address ranges, and they must stay that way.

- Placeholder naming scheme for Azure resources: `edl-console-rg` (resource group), `edl-console-nsp` (network security perimeter), `edl-console-nsp-profile`, `edl-console-identity`, `<SUBSCRIPTION_ID>`, `YOUR-ORG/edl-console`.
- Organization ranges in `docs/policy.json` are placeholders: `198.18.0.0/16` and `198.19.0.0/16`, the two halves of the RFC 2544 benchmarking block. They replace the `198.18.0.0/15` benchmarking entry, which an adopter should add back when putting in real ranges. `tests/vectors.json` and `tests/test_edl.py` use these addresses.
- Never commit a data folder, a ledger, an audit record, a feed with real indicators, a token, a certificate or a key. If the owner gives you real values to test with, keep them out of the repository.
- Commits are authored as `hdoublearp` with that account's GitHub noreply address. Do not put a personal or work email in history.
- License: MIT, copyright `hdoublearp`.

## How to work here

- Run the tests before and after every change (commands below). Add a test for anything you add.
- Prefer verifying in a real browser over reasoning about the page. Say plainly what you could not verify.
- Keep the README accurate in the same change. The READMEs are written for someone setting the console up cold: plain sentences, exact commands, no internal shorthand.
- Do not add dependencies or a build step to the page.
- Commit and push only when the owner asks.

## This edition: GitHub Pages + GitHub Actions

### Layout

| Path | Contents |
|---|---|
| `docs/` | The GitHub Pages site (page, `policy.json`). |
| `.github/edl/edl.py` | Everything server-side: validation, authorization, blob access, ledger, expiry, just-in-time network access, viewer snapshot. Commands: `check`, `apply`, `prune`, `fail`, `preflight`. |
| `.github/edl/access.json` | Minimum repository permission per feed and for purge. |
| `.github/actions/edl/action.yml` | Composite action that runs one `edl.py` command and reports `retry=true` when storage never admitted the runner. |
| `.github/workflows/edl-request.yml` | Runs on a new issue carrying the marker `<!-- edl-request:v1 -->`. |
| `.github/workflows/edl-prune.yml` | Hourly expiry (cron `7 * * * *`) and manual dispatch. |
| `tests/` | `test_edl.py`, `test_validate.js`, `vectors.json`. |
| `README.md` | What it is, how to use it, and the full step-by-step Azure and GitHub setup. |
| `EDL-SETUP.md` | Reference: how the pieces work and how to change them. |

### How a request flows

1. The page validates entries and creates a GitHub issue as the user, through a fine-grained personal access token the user pasted into **Connect GitHub** (stored in that browser only, sent only to api.github.com). Without a token it opens a prefilled new-issue page instead.
2. `edl-request.yml` runs. `edl.py check` reads the issue from the event file, checks the author's repository permission against `access.json` (`read`, `write`, `admin`; triage counts as read, maintain as write; a feed with no `min_permission` is admin-only) and validates every entry again.
3. `edl.py apply` signs in to Azure with the workflow's federated identity (GitHub OIDC token exchanged through `ClientAssertionCredential`; no secret exists anywhere), writes the feed blob and the ledger, comments the result on the issue, closes and labels it (`edl:applied`, `edl:rejected`, `edl:denied`).
4. After every change and every hourly prune the workflow commits `state.json` to the `edl-state` branch. The IOC viewer reads that snapshot through the GitHub API. Do not protect that branch against the workflow token.

### Network access to storage (the hard part)

The design assumes the storage account sits inside an Azure network security perimeter that only admits the organization's addresses, so a GitHub-hosted runner is refused by default.

- **Just-in-time rule.** With `EDL_NSP_PROFILE_ID` set, each run adds an inbound access rule `gh-jit-<time>-<run>-<attempt>` for its own public IP, waits until storage accepts it (two clean probes), works, and deletes the rule at exit. Rules older than 30 minutes left by killed runs are deleted by the next run.
- **Same-region runners can never be admitted.** Storage ignores address rules for callers in its own Azure region. The action reads the runner's region from the instance metadata endpoint and, if it equals `EDL_STORAGE_REGION` (compared case-insensitively), hands over to a fresh runner immediately. If storage still refuses for two minutes, `edl.py` exits 75 and the job chain retries on a new runner. Each workflow is a chain of up to six jobs for this reason. An attempt that could not reach storage has written nothing.
- **Alternative:** `EDL_RUNNER_LABELS` (a JSON list) to run on a self-hosted or static-IP runner inside the admitted range, with `EDL_NSP_PROFILE_ID` unset. The prune job is skipped unless one of the two variables is set.
- The custom role for the identity can change any access rule on that profile; Azure cannot scope it to a rule-name prefix. This is documented and accepted.

### Edition-specific rules

- **Cache busting.** `docs/index.html` loads its stylesheet and three scripts with `?v=<number>`. Raise that number on all four whenever any of them changes. GitHub Pages lets browsers cache for ten minutes and a mixed old/new set breaks the page.
- `docs/policy.json` has a `repo` field (`YOUR-ORG/edl-console` as shipped) that the page uses to find the repository. It is a placeholder on purpose.
- Federated credential subject is `repo:ORG/REPO:environment:edl-feeds`. Some organizations issue an ID-stamped form (`repo:ORG@<org id>/REPO@<repo id>:environment:edl-feeds`) and reject the plain one; the README explains how to tell.
- Adding a feed needs: an entry in `docs/policy.json`, an `EDL_BLOB_<ID>` variable, a line in both workflows' `env`, and an entry in `access.json`.
- The issue body is never interpolated into a shell. Keep it that way.

### Tests

```bash
python3 tests/test_edl.py
```

```bash
node tests/test_validate.js
```

`test_edl.py` runs the real commands against a temporary directory (`EDL_LOCAL_DIR`) with GitHub calls in dry-run (`EDL_DRY_RUN`), so it prints `[dry-run]` lines and one expected failure message before `py: all passed`.

### What has and has not been verified

- Verified: both test suites; the page in a browser.
- The step-by-step setup in the README was written from the code and its flags were checked against the installed `az` and `gh` CLIs, but the commands were not run against a live Azure subscription as written.
- The statement that private GitHub Pages needs GitHub Enterprise Cloud is from general knowledge, not checked against current GitHub documentation.

## Ideas that were considered and left out

Do not add these unprompted; ask first.

- Per-user accounts or role management inside the local edition (it has one administrator plus SAML operators by design).
- Restricting SAML sign-in by group or attribute inside the console (assignment at the identity provider does this).
- A password on the local feed listener (firewalls can use one, but it was not asked for).
- Creating Azure storage, perimeters or Log Analytics workspaces from the templates and guides (they assume existing ones).
