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
4. **Feeds.** `temp` (expires), `perm` (never expires, needs a confirmation tick in the page), `isolation` (expires; has two `targets`, inbound and outbound, each its own file; the request must tick at least one). A feed with `ttl` and `permanent_option` (Isolation, as shipped) also accepts `ttl_hours: null`: the entry is recorded with no expiry, exactly as in `perm`, and the page asks for the same confirmation tick. A request that leaves `ttl_hours` out is still refused, and `temp` never accepts `null`. `perimeter` is a second never-expiring feed with its own file (`perimeter.txt`) and the same exemptions as Isolation; what it means is decided by the firewall rule that reads it. A target marked `optional` (Isolation's `appexception`, shown as "Allow basic services", file `appexception.txt`) is an extra list the same entries can also go to: it is stored in the entry's `directions` like any target, so expiry and removal follow, but it never satisfies the "at least one" rule, and its `label` and `help` are the only things about a feed's targets the policy editor can change. A feed's `override` list names never-block ranges that one request may override there (Isolation: the RFC 1918 ranges). They are not exemptions: `validate(raw, feed)` still refuses them, and only `validate(raw, feed, override=True)` lets them through, in both validators and with vectors for it. A request asks with `"override": true`; the server refuses it when the feed lists nothing, when no entry needs it, and for everything else on the never-block list. Entries that needed it carry `override: true` in the ledger. The page offers the checkbox only when an entry is refused by an overridable range alone, and disarms it whenever the feed or the entries change and after sending: keep it hard to reach and impossible to leave on. Isolation `exempt`s the organization's own ranges so internal hosts can be listed there and nowhere else. Exemption is by exact match of a protected entry's CIDR, not by containment.
5. **The ledger** (`edl-ledger.json`) records every entry: who, when, reason, expiry, originating request and, for Isolation, directions. Expiry is driven by the ledger, never by parsing the feed file.
6. **Hand-added lines are respected.** A line someone put in a feed file by hand has no ledger record: it shows as `manual` in the viewer, is never removed by expiry, and can be removed in the viewer even if it is a protected address. Giving it a reason in the viewer adopts it with no expiry.
7. **A missing feed file is created empty, and an existing one is never replaced.** The cloud editions create every feed blob that is missing the first time something runs (a request, the scheduled run), with a conditional write so a blob that appears in the meantime is kept. Every later write is guarded by the blob's ETag. The price is that a mistyped blob name no longer fails: it makes a new blob, so setup and `deploy.sh` print the feed URLs to compare with the firewall's. (Until this change, Temporary and Permanent had to exist beforehand.)
8. **Writes are read-modify-write guarded by a version check** (blob ETag or file hash) and retried, so concurrent requests never lose entries.
9. **Request bodies are untrusted input.** They are parsed as JSON and validated field by field; they are never interpolated into a shell or a path.
10. **The page has a strict Content-Security-Policy**: no inline scripts or styles, same-origin connections only. New UI must work inside it (no inline `style=`, no inline handlers, build DOM with `textContent`, never `innerHTML` with data).
11. **Removing an entry is always allowed; adding one is always validated.** Viewer removals skip the never-block check; viewer additions do not. Rows cannot be added to Isolation from the viewer because they would have no direction.

## The page

`index.html`, `app.js`, `app.css`, `theme.js`, `validate.js`. No framework, no build step, no dependencies.

- Two views switched from the header: **Overview** (the main page: tiles, feeds table, live requests, service, accounts) and **Blocking** (everything below). Cards animate in when the view changes.
- Policy pill in the header: shows the active version; for someone who may edit (in this edition: anyone connected), hovering turns it into the way in to the policy editor.
- **Feed aggregator** (violet) and **BGP ASN** (lime) dialogs: feeds kept up to date without anyone submitting indicators.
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
| `.github/edl/edl.py` | Everything server-side: validation, authorization, blob access, ledger, expiry, just-in-time network access, the snapshot, stored feed sizes, source changes, and checking and merging policy pull requests. Commands: `check`, `apply`, `prune`, `fail`, `preflight`, `policy-pr`. |
| `.github/edl/sources.py` | Imported feeds and ASN feeds: settings, checks, fetching, registry parsing, screening, what is due. Pure: no storage, no GitHub. |
| `.github/edl/policy_edit.py` | Checks a policy sent by the editor and summarizes what changed. Pure. |
| `.github/edl/access.json` | Minimum repository permission per feed and for `purge` and `sources`; `"enabled": false` switches an entry off. No `policy` minimum: a policy change is a pull request. `"policy": {"enabled": false}` switches the editor off. |
| `.github/workflows/edl-policy.yml` | Runs `edl.py policy-pr` on `pull_request_target` for branches named `edl-policy/...`. |
| `deploy.sh`, `infra/main.bicep` | Interactive, re-runnable deployment of the Azure side and the repository settings. The template holds only what the script may create (storage, perimeter). |
| `.github/actions/edl/action.yml` | Composite action that runs one `edl.py` command and reports `retry=true` when storage never admitted the runner. |
| `.github/workflows/edl-request.yml` | Runs on a new issue carrying the marker `<!-- edl-request:v1 -->`. |
| `.github/workflows/edl-prune.yml` | Hourly (cron `7 * * * *`) and manual dispatch: expiry, then the imported and ASN feeds that are due, then the snapshot. |
| `tests/` | `test_edl.py`, `test_features.py`, `test_validate.js`, `vectors.json`. |
| `README.md` | What it is, how to use it, and the full step-by-step Azure and GitHub setup. |
| `EDL-SETUP.md` | Reference: how the pieces work and how to change them. |

### How a request flows

1. The page validates entries and creates a GitHub issue as the user, through a fine-grained personal access token the user pasted into **Connect GitHub** (stored in that browser only, sent only to api.github.com). Without a token it opens a prefilled new-issue page instead.
2. `edl-request.yml` runs. `edl.py check` reads the issue from the event file, checks the author's repository permission against `access.json` (`read`, `write`, `admin`; triage counts as read, maintain as write; a feed with no `min_permission` is admin-only) and validates every entry again.
3. `edl.py apply` signs in to Azure with the workflow's federated identity (GitHub OIDC token exchanged through `ClientAssertionCredential`; no secret exists anywhere), writes the feed blob and the ledger, comments the result on the issue, closes and labels it (`edl:applied`, `edl:rejected`, `edl:denied`).
4. After every change and every hourly prune the workflow commits `state.json` to the `edl-state` branch. The IOC viewer reads that snapshot through the GitHub API. Do not protect that branch against the workflow token.

### Overview, sources and the policy editor in this edition

This edition has no server process, so the features the local edition implements with a server are split between the page (reads) and the workflows (writes). Every write is still a request issue; nothing new can change anything without going through `checked_request()`.

**Request actions** (all in the same `{"v":1,...}` JSON block, parsed by `parse_request()` before any feed lookup):

| Action | Sent by | Authorized by `access.json` key | Applied by |
|---|---|---|---|
| (none) / `edit` / `purge` | request form, viewer, Purge stale | the feed id / `purge` | as before |
| `source` with `op` | aggregator and ASN dialogs | `sources` (write, as shipped) | `apply_source()` |
| `policy` | nobody any more | refused with a pointer to the editor | policy changes are pull requests, see below |

**Repository files.** `repo_get(path, branch)` / `repo_put(path, text, message, branch, sha)` read and commit one file through the contents API with the workflow token. `publish_state()` uses them for `state.json`; the policy workflow for `policy-history/` (`edl-state`) and to read `docs/policy.json` at a commit. Tests set `EDL_REPO_DIR`, which turns both into reads and writes under `<dir>/<branch or _default>/` (a commit is a directory named like its branch), and makes `Policy.load()` read the "committed" policy from there.

**Policy save (`cmd_policy_pr`, the `pr_*` helpers).** The page creates branch, commit and pull request with the user's token; `edl-policy.yml` runs `edl.py policy-pr` on `pull_request_target`. Design decisions, each deliberate:

- *Trigger.* `pull_request_target` gives a token that can merge and runs code from the default branch. The job checks out the default branch explicitly and never the head. Nothing from the pull request is executed; the proposed file is fetched by commit sha through the API and parsed as JSON. Head ref and file contents are read from the event file and the API, never interpolated into a shell. Keep it that way: no step that checks out, installs from or runs the pull request.
- *Scope.* Only head branches starting with `edl-policy/` are handled (`POLICY_BRANCH_PREFIX`; the job has the same `if`). Everything else is ignored, so hand-made pull requests keep their normal review.
- *Who.* Head repository must be this repository, and `GET /collaborators/{login}/permission` must say write or admin. On a public repository this is what stops a stranger: they cannot create a branch here, and a fork's pull request is closed with an explanation. `updated_by` is forced to the pull request's author.
- *What.* `pr_changed_files(base, sha)` (compare API) must be exactly `docs/policy.json`; version must be current + 1, where current is the default branch read at that moment; `policy_edit.check(new, current, Policy)` rebuilds the policy from a copy of the current one, so `repo`, `marker`, which feeds exist, `ttl` and `targets` cannot change.
- *No gap between check and merge.* Everything is checked at one commit sha and `pr_merge()` passes that sha, so GitHub refuses if the branch moved. If the file is valid but not in stored form, `pr_commit()` writes `policy_text(new)` to the branch and that new commit is checked again in full before it is merged.
- *Ending.* `pr_finish()` comments, closes when not merged, and deletes the branch (only branches with the prefix, only in this repository). Merge methods are tried squash, merge, rebase on HTTP 405. The workflow's `concurrency` group serializes saves; of two edits from the same version the second is closed as stale.
- *History* is unchanged: replaced and new version go to `policy-history/v<6 digits>.json` on `edl-state`, listed in `policy-history/index.json`, best effort. After the merge the workflow calls `POST /repos/{repo}/pages/builds` (needs `pages: write`); failure is a notice.
- A request issue with `action: policy` is refused by `parse_request()` with a pointer to the editor.

**Sources (`apply_source`, `refresh_sources`, `refresh_due`).** Settings and last results are `edl-sources.json` in the ledger container, changed only through `change_sources()` (ETag-guarded). Unlike the local edition there is no background thread: `import-add`, `import-refresh`, `asn-add` and `asn-refresh` fetch inside the request's own run, and `cmd_prune()` calls `refresh_due()` after expiry. That makes one hour the shortest interval; the page offers 1 h to 7 d and `sources.MIN_INTERVAL` is 60. `asn_time` is UTC here (runners have no meaningful local time). Imported and ASN blobs are created by `write_feed()` in `EDL_CONTAINER`. An import may not take a name used by any `EDL_BLOB_*` value or shaped like `as<digits>`. Removal calls `store.delete()`. Registry files are downloaded into a temporary directory and deleted as soon as they are parsed; nothing is cached between runs. `sources.http_get` is the one function that touches the network, and tests replace it.

**Snapshot (`extend_state`).** `state.json` gained `files` (every feed blob with kind `console`/`imported`/`asn` and entry count), `sources` (`sources.listing()`), `trends` + `trend_hours`, `feed_base` (`https://<account>.blob.core.windows.net/<container>/`) and `policy_version`. It is still committed only when something other than `generated_at` changed. An old snapshot without these keys still works: the page falls back to the policy's feeds.

**Stored feed sizes (`record_metrics`).** `edl-metrics.json` in the ledger container: `[epoch, {file: count}]`, appended when a count changed or six hours passed, capped at `METRICS_KEEP` (400). Thinned to about `TREND_POINTS` for the snapshot. There are no fetch counts in this edition: storage serves the feeds and the console never sees a fetch.

**Page.**

- `loadSnapshot()` is the single reader of `state.json`; the Overview, the IOC viewer and both source dialogs share it. `repoJson(path, branch)` reads any JSON file through the contents API.
- **Overview:** `feedStats()` computes entries, pending, expired, expiring in 24 hours and next expiry per file from the snapshot rows. `loadLive()` lists the repository's issues (`[EDL]` titles only) and `renderLive()` derives the request list, the accounts and the 24 hourly bars from that one list. Polling: snapshot every 60 s, issues every 30 s, only while the view is shown, the tab is visible and a token is connected. Nothing is stored. **No client IP addresses and no session list exist in this edition, and the page says so**: the owner asked for IPs and a session count, and this is the nearest honest equivalent. Do not fake them.
- `loadRun()` asks for the last `edl-prune.yml` run once; it needs Actions: Read-only on the token, which is optional, and the row is left out without it.
- **Permissions:** `loadAccess()` reads the account's permission from `GET /repos/{repo}` and the `sources` minimum from `.github/edl/access.json` through the API, and sets `me.can.sources`. `me.can.policy` is true for any connected token unless `access.json` has `"policy": {"enabled": false}`. It only decides what the page offers.
- **Policy:** `applyPolicy()` is the single place that puts a policy on the page. `init()` loads the published `policy.json`; once connected, `refreshPolicy()` reads `docs/policy.json` from the repository and applies it if the version differs, so the header pill follows a save at once even while Pages is a build behind. The editor (`pe`, `PTABS`, `renderEditor`) is the local edition's. `savePolicy()` does not go through `sendRequest()`: it creates the ref, puts the file (the draft with `version`, `updated_by`, `updated_at`, as `JSON.stringify(doc, null, 1)` plus a newline, base64 of the UTF-8 bytes), opens the pull request, polls `GET /pulls/{n}` until it is closed, shows the workflow's last comment, and on `merged` reloads the policy and the history. If anything fails before the pull request exists it deletes the branch it made. History is read from `policy-history/`.
- `sendRequest(title, body, fallbackUrl, onApplied, stepNames)`: `fallbackUrl` null means the request needs a connection (sources). `requestBody()` builds every issue body.
- CSS is the local edition's `app.css` minus the sign-in rules. Accents: `--agg` violet, `--asn` lime, `--pol` pink.

### Network access to storage (the hard part)

The design assumes the storage account sits inside an Azure network security perimeter that only admits the organization's addresses, so a GitHub-hosted runner is refused by default.

- **Just-in-time rule.** With `EDL_NSP_PROFILE_ID` set, each run adds an inbound access rule `gh-jit-<time>-<run>-<attempt>` for its own public IP, waits until storage accepts it (two clean probes), works, and deletes the rule at exit. Rules older than 30 minutes left by killed runs are deleted by the next run.
- **Same-region runners can never be admitted.** Storage ignores address rules for callers in its own Azure region. The action reads the runner's region from the instance metadata endpoint and, if it equals `EDL_STORAGE_REGION` (compared case-insensitively), hands over to a fresh runner immediately. If storage still refuses for two minutes, `edl.py` exits 75 and the job chain retries on a new runner. Each workflow is a chain of up to six jobs for this reason. An attempt that could not reach storage has written nothing.
- **Alternative:** `EDL_RUNNER_LABELS` (a JSON list) to run on a self-hosted or static-IP runner inside the admitted range, with `EDL_NSP_PROFILE_ID` unset. The prune job is skipped unless one of the two variables is set.
- The custom role for the identity can change any access rule on that profile; Azure cannot scope it to a rule-name prefix. This is documented and accepted.

### Edition-specific rules

- **No local administrator and no SAML here.** Identity is the GitHub account, and what it may do is its permission on the repository. Keep it that way.
- **Cache busting.** `docs/index.html` loads its stylesheet and three scripts with `?v=<number>`. Raise that number on all four whenever any of them changes. GitHub Pages lets browsers cache for ten minutes and a mixed old/new set breaks the page.
- `docs/policy.json` has a `repo` field (`YOUR-ORG/edl-console` as shipped) that the page uses to find the repository. It is a placeholder on purpose.
- Federated credential subject is `repo:ORG/REPO:environment:edl-feeds`. Some organizations issue an ID-stamped form (`repo:ORG@<org id>/REPO@<repo id>:environment:edl-feeds`) and reject the plain one; the README explains how to tell.
- Adding a feed needs: an entry in `docs/policy.json`, an `EDL_BLOB_<ID>` variable (or a default name in `FEED_BLOB_DEFAULTS`, as Perimeter and `appexception.txt` have), a line in both workflows' `env`, and an entry in `access.json`.
- The issue body is never interpolated into a shell. Keep it that way.

### Tests

```bash
python3 tests/test_edl.py
```

```bash
python3 tests/test_features.py
```

```bash
node tests/test_validate.js
```

`test_features.py` runs policy pull requests (refusals, the merge, the stored-form commit, a branch that moves, a merge the repository refuses, history), source changes, the scheduled refresh, the snapshot and the stored sizes end to end against two temporary directories (`EDL_LOCAL_DIR` for storage, `EDL_REPO_DIR` for the repository) with a fake `sources.http_get`; `edl.pr_log` records what was done to the pull request. Where `node` is not installed, the JavaScript vectors can be run with `osascript -l JavaScript` on macOS. `test_edl.py` runs the real commands against a temporary directory (`EDL_LOCAL_DIR`) with GitHub calls in dry-run (`EDL_DRY_RUN`), so it prints `[dry-run]` lines and one expected failure message before `py: all passed`; it also covers missing feed blobs being created by a request and by the scheduled run.

### What has and has not been verified

- Verified: both test suites; the page in a browser.
- Verified for the overview, sources and policy editor: `test_features.py`, `test_edl.py`, the JavaScript vectors (123 of 123), and `app.js` parsing. In a browser against a stand-in for api.github.com (a script that answered the page's calls from a snapshot produced by the real `edl.py`, and closed request issues the way the workflow does): the Overview unconnected and connected, tiles, feeds table with trends, request list, service and accounts cards; switching to Blocking with the cards animating; the red glow on a never-block chip; opening the editor from the header pill, a refused save with its message, a save to version 2 with the pill, the form's validation and the chips following at once, loading version 1 back and saving it as version 3; importing a feed, a duplicate being refused, following an AS number, setting the daily time; what a write-only and a read-only account are offered; both themes.
- Verified for pull-request policy saves, blob creation and `deploy.sh` (December 2026): both Python suites; `app.js` parsing; the three workflow files parsing as YAML; `az bicep build` of `infra/main.bicep` (it warns about `location` on perimeter child resources, as the Azure edition's template does). In a browser against a stand-in for api.github.com: the editor offered to a read-only account, GitHub refusing that account's branch with the token hint, a pull request the workflow closes with its reason shown and the pill unchanged, and a merged one with the pill and editor moving to version 2. `deploy.sh` under `/bin/bash` 3.2 with stand-ins for `az` and `gh` that record every call: a dry run makes no call at all; a first run creates everything; `--update` on top of it changes nothing but the script's own perimeter deployment; a run on a hand-made setup (existing storage in another resource group, existing perimeter, environment, Pages, an ID-stamped federated credential, a feed blob with content) adds only the missing pieces and leaves the blob as it was; switching the network choice removes the perimeter variables.
- One-time policy override: the tests and the vectors cover it in both validators, including its own permission. The page change is the same code as the local edition, where it was exercised in a browser; it was not opened in a browser in this edition.
- Perimeter and "Allow basic services": the tests cover them (the feed, the optional list written and removed with its entry, the editor changing only the option's name and help text). The page change is the same code as the local edition, where it was exercised in a browser; it was not opened in a browser in this edition, and the default blob names were not exercised in Azure.
- Permanent option on Isolation: the tests cover it (accepted with `ttl_hours: null`, refused when the duration is left out, refused for Temporary). The form change is the same code as the local edition, where it was exercised in a browser; it was not opened in a browser in this edition.
- **Not verified, because nothing here was run against GitHub or Azure:** the workflows themselves after this change; `edl-policy.yml` on a real pull request: the event fields `cmd_policy_pr` reads, the workflow token merging into a real default branch (with or without rules), the compare, contents, merge and ref-delete calls, and `pull_request_target` runs being allowed by the organization; whether that merge starts a Pages build by itself or needs the `pages/builds` call, and whether that call works for a site deployed from a branch; `pages: write` being accepted in the job permissions of a repository without Pages; blob delete and blob creation in the feed container under the documented role; a fetch of a real public list and of the real registry files from a GitHub-hosted runner, and how long the ASN rebuild takes there (the 20 minute limit is an estimate); the contents API returning `state.json` raw once it grows past 1 MB (the API documents raw up to 100 MB); the pill's hover state with a real pointer.
- `deploy.sh` has not been run against Azure or GitHub. Least certain: `az storage container-rm create` against an account inside an enforced perimeter, the `gh api` calls that create the environment with a branch policy, the jq expressions that read rulesets and branch protection, and creating an association for a storage account in another resource group than the perimeter.
- The step-by-step setup in the README was written from the code and its flags were checked against the installed `az` and `gh` CLIs, but the commands were not run against a live Azure subscription as written.
- The statement that private GitHub Pages needs GitHub Enterprise Cloud is from general knowledge, not checked against current GitHub documentation.

## Ideas that were considered and left out

Do not add these unprompted; ask first.

- Showing client IP addresses or firewall fetches in this edition (would need storage diagnostic logs and a way to read them from the page; the storage account's own logs are the place for it).
- Committing the snapshot every hour so the Overview can show the last run without Actions: Read-only (it would add 24 commits a day to `edl-state`).
- Adding or removing feeds from the policy editor (feed blobs, variables and the ledger are keyed by feed id).

- Per-user accounts or role management inside the local edition (it has one administrator plus SAML operators by design).
- Restricting SAML sign-in by group or attribute inside the console (assignment at the identity provider does this).
- A password on the local feed listener (firewalls can use one, but it was not asked for).
- Creating Azure storage, perimeters or Log Analytics workspaces from the templates and guides (they assume existing ones).
