# EDL Feed Console: setup

## How it works

1. `docs/` is the GitHub Pages site. It validates entries in the browser and opens a prefilled issue in this repo. Users are identified by the GitHub org account they are already signed in with; the page holds no token and no Azure credential.
2. `.github/workflows/edl-request.yml` runs when the issue is opened. `edl.py` checks the author's permission on this repository against `.github/edl/access.json`, re-validates every entry against `docs/policy.json`, and only then signs in to Azure with the workflow's federated identity and appends to the feed blob. The result is commented on the issue, which is then closed and labelled (`edl:applied`, `edl:rejected`, `edl:denied`).
3. `.github/workflows/edl-prune.yml` runs hourly and removes expired entries from the Temporary IOC and Isolation feeds, using a ledger blob (`edl-ledger.json`) that records who added what, when, and until when. The same run then fetches the imported feeds whose interval has passed, rebuilds the ASN feeds if their daily time has come round, and publishes the snapshot the console reads.
4. Two more kinds of request go through the same issue-and-workflow path: an `edit` from the IOC viewer and a `source` change from the feed aggregator or BGP ASN dialog. A policy change takes a different path: the policy editor opens a pull request, and `.github/workflows/edl-policy.yml` checks it and merges or closes it (see [below](#overview-imported-feeds-asn-feeds-and-the-policy-editor)).

If any entry in a request is malformed or protected, the whole request is refused and nothing is written.

## One-time setup

`./deploy.sh` does everything in this section except editing `docs/policy.json`, and can be run again on an existing setup (`./deploy.sh --update` re-applies the saved answers without asking). The README describes it and has a [step-by-step walkthrough](README.md#setup) of the same setup by hand. What follows is the summary.

**Azure**

- Create an app registration (or user-assigned managed identity) for the workflow.
- Add a federated credential: issuer `https://token.actions.githubusercontent.com`, subject `repo:YOUR-ORG/edl-console:environment:edl-feeds` (some organizations issue an ID-stamped subject, `repo:YOUR-ORG@<ORG_ID>/edl-console@<REPO_ID>:environment:edl-feeds`, and reject the plain form; if sign-in fails with a subject mismatch, copy the subject from the error), audience `api://AzureADTokenExchange`.
- Grant it **Storage Blob Data Contributor** on the feed container (and the ledger container if separate). Nobody else needs write access. The role includes blob delete, which removing an imported or ASN feed uses; a custom role must allow read, write and delete on blobs. Step 5 of the README's setup shows how to check what the identity holds and what a missing delete permission looks like.
- The feed blobs do not have to exist. The workflow creates each missing one, empty, the first time it runs, and never replaces one that is there. Make sure the `EDL_BLOB_*` variables name the blobs the firewall reads: a mistyped name creates a new blob instead of failing.

**GitHub repo**

- Set `repo` in `docs/policy.json` to this repository's `ORG/REPO` (shipped as `YOUR-ORG/edl-console`).
- Replace the two `Organization (placeholder)` ranges in `protected`, and the matching `exempt` list on the Isolation feed, with your organization's public ranges. The placeholders are the two halves of the RFC 2544 benchmarking block `198.18.0.0/15`; when you replace them, add `198.18.0.0/15` back under `Unspecified & special`, and update the vectors in `tests/vectors.json` and `tests/test_edl.py` that use those addresses.
- Settings → Environments → create `edl-feeds`, restricted to the default branch.
- Settings → Secrets and variables → Actions → Variables:

  | Variable | Value |
  | --- | --- |
  | `AZURE_CLIENT_ID` | app registration client ID |
  | `AZURE_TENANT_ID` | tenant ID |
  | `AZURE_STORAGE_ACCOUNT` | storage account name |
  | `EDL_CONTAINER` | container holding the feeds |
  | `EDL_BLOB_TEMP` | temporary IOC blob name |
  | `EDL_BLOB_PERM` | permanent IOC blob name |
  | `EDL_BLOB_ISOLATION_INBOUND` | isolation inbound blob name |
  | `EDL_BLOB_ISOLATION_OUTBOUND` | isolation outbound blob name |
  | `EDL_BLOB_PERIMETER` | optional; perimeter blob name, `perimeter.txt` when unset |
  | `EDL_BLOB_ISOLATION_APPEXCEPTION` | optional; blob for Isolation's "Allow basic services" list, `appexception.txt` when unset |
  | `EDL_LEDGER_CONTAINER` | optional; a private container for the ledger (defaults to `EDL_CONTAINER`) |
  | `EDL_LEDGER_BLOB` | optional; defaults to `edl-ledger.json` |
  | `EDL_SOURCES_BLOB`, `EDL_METRICS_BLOB` | not needed; the settings of the imported and ASN feeds and the stored feed sizes are `edl-sources.json` and `edl-metrics.json` in the ledger container. To rename them, add the variable and a line for it in both workflows' `env` |
  | `EDL_STORAGE_REGION` | Azure region of the storage account, e.g. `eastus`; runners in it are skipped (see below) |
  | `EDL_NSP_PROFILE_ID` | resource ID of the perimeter profile, for just-in-time network access (see below) |
  | `EDL_RUNNER_LABELS` | optional; JSON list of runner labels (see below) |

- Settings → Pages → deploy from branch `main`, folder `/docs`, visibility **Private** (only people with read access to the repo can open the site).
- Make sure Issues are enabled.

**Who can submit** (`.github/edl/access.json`)

```json
{
  "temp": { "min_permission": "write" },
  "perm": { "min_permission": "write" },
  "isolation": { "min_permission": "write" },
  "purge": { "min_permission": "write" },
  "sources": { "min_permission": "write" },
  "override": { "min_permission": "write" }
}
```

A request is applied only if GitHub reports the issue author's permission on this repository as at least `min_permission` (`read`, `write` or `admin`; triage counts as read, maintain as write). Access is therefore managed entirely through the repo's collaborators and teams. A feed with no `min_permission` is admin-only. `purge` controls who may use the console's **Purge stale** button, and `sources` who may change the imported and ASN feeds. Adding `"enabled": false` to an entry switches it off for everyone. The policy editor has no minimum here, because a save is a pull request: GitHub decides who can open one from a branch of this repository (write access), and the workflow merges only for an author with write access. `"policy": { "enabled": false }` switches the editor off; every policy pull request is then closed. The console reads this file to decide what to offer, and the workflow checks every request against it again.

`override` is the one-time policy override: a request that uses it needs this permission as well as the feed's. Set it to `admin` to keep the override to repository admins, or add `"enabled": false` to switch it off for everyone.

## Network access to the storage account

The examples use placeholder names: resource group `edl-console-rg`, perimeter `edl-console-nsp`, profile `edl-console-nsp-profile`, workflow identity `edl-console-identity`, and `<SUBSCRIPTION_ID>`. Substitute your own.

The storage account is inside the network security perimeter `edl-console-nsp`, which only admits the organization's address space, so a GitHub-hosted runner is refused by default. Two ways to let the workflows in:

**Just-in-time rule (default).** With the repository variable `EDL_NSP_PROFILE_ID` set to the perimeter profile's resource ID, each run adds an inbound rule named `gh-jit-<time>-<run>` for its own public IP, waits until storage accepts it, does its work, and deletes the rule. A rule left behind by a killed run is deleted by the next run once it is 30 minutes old. Writes still require the workflow's Entra identity; the rule only opens the network path for one address.

This needs the workflow identity to be able to manage access rules on that one profile. Create a role limited to exactly that and assign it at the profile:

```bash
az role definition create --role-definition '{"Name":"EDL perimeter access-rule operator","Description":"Read, add and remove access rules on a network security perimeter profile.","Actions":["Microsoft.Network/networkSecurityPerimeters/profiles/accessRules/read","Microsoft.Network/networkSecurityPerimeters/profiles/accessRules/write","Microsoft.Network/networkSecurityPerimeters/profiles/accessRules/delete"],"AssignableScopes":["/subscriptions/<SUBSCRIPTION_ID>/resourceGroups/edl-console-rg"]}'
```

```bash
az role assignment create --assignee-object-id "$(az identity show --subscription <SUBSCRIPTION_ID> -g edl-console-rg -n edl-console-identity --query principalId -o tsv)" --assignee-principal-type ServicePrincipal --role "EDL perimeter access-rule operator" --scope /subscriptions/<SUBSCRIPTION_ID>/resourceGroups/edl-console-rg/providers/Microsoft.Network/networkSecurityPerimeters/edl-console-nsp/profiles/edl-console-nsp-profile
```

Be aware of what that grants: the identity can change any access rule on that profile, including the organization and firewall-management rules, not only its own. Azure cannot scope the permission to a rule-name prefix.

A runner in the storage account's own Azure region is never admitted: storage ignores address rules for callers in its region and keeps answering 403. Set `EDL_STORAGE_REGION` to that region (for example `eastus`); a run that lands on such a runner hands over to a fresh one within seconds, before doing anything, for up to six attempts. If storage still refuses a runner for two minutes for any other reason, the run also moves on, having written nothing. Each attempt logs the runner's address and region next to the rule name.

**Runner inside the admitted range (alternative).** Set `EDL_RUNNER_LABELS` to a JSON list of labels, for example `["self-hosted","edl"]` for a self-hosted runner on the organization's network or the name of a GitHub-hosted larger runner with a static IP that has been added to the perimeter. Leave `EDL_NSP_PROFILE_ID` unset in that case. The runner needs only `python3` (3.9+, with `venv`) and `git`.

## Hardening worth doing

- Protect the default branch and add a CODEOWNERS rule for `.github/`. Anyone who can push there can change who is authorized and what the workflows do. For `docs/policy.json` there is a choice between two ways of working, described under [Branch protection and the policy editor](#branch-protection-and-the-policy-editor).
- Pin `actions/checkout` in the workflows to a commit SHA.
- If the ledger shares the feed container and that container is readable by the firewall or anonymously, set `EDL_LEDGER_CONTAINER` to a private one; the ledger contains usernames and reasons.
- GitHub pauses scheduled workflows after 60 days without repo activity; if pruning stops, re-enable it from the Actions tab.

## Overview, imported feeds, ASN feeds and the policy editor

**Overview.** The page has no server to ask, so it reads two things through the connected account: the snapshot (`state.json` on `edl-state`, once a minute while the Overview is in front) and the repository's most recent issues (every 30 seconds). From the snapshot it works out each feed file's entries, how many are pending expiration and when the next one is due. From the issues it lists the requests, the accounts behind them and the requests per hour. It cannot show client IP addresses or firewall fetches; GitHub Pages and the storage account do not pass those to the page. The trend column is the one stored figure: `edl-metrics.json` in the ledger container holds a sample of every feed's size whenever a size changes and at least every six hours, about 400 samples.

**Imported feeds (Feed aggregator).** A `source` request with `op` `import-add`, `import-remove` or `import-refresh`. Settings and last results live in `edl-sources.json` in the ledger container. A fetch accepts http and https addresses without credentials, refuses loopback and link-local destinations (checked again on every redirect), reads at most 32 MB, keeps IP addresses and CIDR ranges, drops duplicates, and leaves out anything that touches the never-block list unless the import was added with that option off. The widest-range limit is not applied. A failed fetch, or an answer with lines but no addresses, keeps the last good blob and records the reason. Blob names are `<name>.txt` in the feed container; a name already used by one of the `EDL_BLOB_*` variables, or shaped like `as<digits>`, is refused. Intervals are checked by the hourly run, with ten minutes of slack so an hourly feed is not skipped when a run starts a little early.

**ASN feeds (BGP ASN).** `asn-add`, `asn-remove`, `asn-refresh` and `asn-time`. For the AS numbers followed, the run downloads the five registries' `delegated-extended` files (each with mirrors, tried in order), finds the organization that holds each AS number, and collects every IPv4 and IPv6 block allocated or assigned to that organization. The files are tens of megabytes, which is why the scheduled jobs have a 20 minute limit. The daily rebuild happens on the first hourly run at or after the set time (UTC). If no registry can be reached, the feeds keep their contents; an AS number no registry lists gets an empty feed and a note.

**Policy editor.** The editor is offered to every connected account. A save is made with the user's own token: a branch `edl-policy/v<next>-<login>-<stamp>` off the default branch, one commit that replaces `docs/policy.json` with the edited policy as the next version, and a pull request. `.github/workflows/edl-policy.yml` runs on `pull_request_target` for branches with that prefix and `edl.py policy-pr` settles the pull request:

1. The head branch must be in this repository (a fork is refused), the base must be the default branch, and GitHub must report the author's permission as write or higher.
2. The commit may differ from the default branch in `docs/policy.json` and nothing else.
3. The file must be the current version plus one and pass `policy_edit.check`, the same checks the validator needs. Everything the editor does not offer (which feeds exist, whether they expire, their targets, `repo`, `marker`) is taken from the current policy, and `updated_by` is set to the pull request's author whatever the file says.
4. If the file is valid but not byte for byte what the workflow would store, the workflow commits the stored form to the branch and checks that commit again.
5. It merges exactly the commit it checked (GitHub refuses the merge if the branch has moved), keeps the replaced and the new version on the `edl-state` branch as `policy-history/v<6 digits>.json` with `policy-history/index.json` listing them, comments a summary, and deletes the branch. The pull request ends closed as merged.

Anything else ends with a comment giving the reason, the pull request closed unmerged and the branch deleted. The console follows the pull request and shows either the new version or that reason.

**Why `pull_request_target`, and why that is safe here.** The workflow needs a token that can merge, which a `pull_request` run does not reliably have. `pull_request_target` runs the workflow file and `edl.py` from the default branch, never from the pull request, and the job checks out the default branch only. The proposed policy is fetched through the API by commit and parsed as JSON; nothing from the pull request is executed, and its branch name and contents never reach a shell. The job has no Azure identity and does not use the `edl-feeds` environment. Do not add a step to that workflow that checks out or runs the pull request's code. Pull requests whose branch does not start with `edl-policy/` are ignored entirely, so ordinary reviewed pull requests, including ones that change `docs/policy.json` by hand, work as they always did.

After the merge the workflow asks GitHub Pages for a new build. Until that build is out, the published `policy.json` is one version behind; a connected console reads the file from the repository instead, so it is never behind. A request is always checked against the policy in the commit its workflow run checked out.

## Branch protection and the policy editor

The policy workflow merges with the repository's own workflow token, so rules on the default branch apply to it like to anyone else.

- **No rules, or rules that only block direct pushes, force pushes and deletion:** nothing to do. The merge is a pull request merge, so "require a pull request before merging" with zero required approvals is satisfied.
- **Required approving reviews, required status checks, or required code owner review:** the merge is refused. The pull request is closed with a comment that says so, and the policy is unchanged. Choose one:
  - Use a ruleset (Settings → Rules → Rulesets) instead of classic branch protection and add **GitHub Actions** to its bypass list. Workflows on the default branch can then merge, which for this repository means the three EDL workflows; pushing a workflow file there still needs a reviewed pull request.
  - Keep the rules without a bypass and switch the editor off with `"policy": { "enabled": false }` in `.github/edl/access.json`. Policy changes are then ordinary reviewed pull requests against `docs/policy.json`.
- **"Automatically delete head branches"** can be on or off; the workflow deletes the branch itself.
- **Merge methods:** the workflow tries squash, then merge commit, then rebase. At least one must be allowed.

`deploy.sh` looks at the default branch's rules and tells you if one of them will stop the merge. It does not change rules or bypass lists: that is a decision about who may change the repository, and it stays with an administrator.

Who can get a policy merged is everyone with write access to the repository, the same people who can use the feeds as shipped. To keep policy changes to fewer people than that, use the second option above and a CODEOWNERS rule for `docs/policy.json`.

## Console connection and viewer snapshot

The console needs a GitHub token in the browser to submit requests without a manual step and to read the viewer snapshot. Each user creates a fine-grained personal access token with the organization as resource owner, limited to this repository, with **Issues: Read and write** and **Contents: Read-only** (and optionally **Actions: Read-only**, which lets the Overview show the last scheduled run). Someone who saves policy changes needs **Contents: Read and write** and **Pull requests: Read and write**, to create the branch, the commit and the pull request. If the organization requires approval for fine-grained tokens, an owner has to approve it. The request is still authorized by the token owner's permission on the repository, so a token grants nothing its owner lacks.

The workflows commit `state.json` to the `edl-state` branch after every change and each hourly cleanup. It lists what each blob holds, joined with the reason, expiry and requester from the ledger, plus every feed file with its size, the settings of the imported and ASN feeds, and the trend. It is committed only when something in it changed. Anyone with read access to the repository can read it. Do not protect that branch against the workflow token.

Viewer edits arrive as an `edit` request carrying indicators to remove, rows to add and reasons to change. Removals are not checked against the never-block list; additions are.

## Feeds

Feeds are defined in `docs/policy.json`. Each has an `id`, whether it expires (`ttl`), and optionally `exempt`: protected ranges that do not apply to that feed. Isolation exempts the organization's own ranges (placeholders `198.18.0.0/16` and `198.19.0.0/16`) so internal hosts can be listed there; every other protection still applies to it. A new feed also needs an `EDL_BLOB_<ID>` variable, a line in both workflows' `env`, and an entry in `access.json`.

A feed that expires can also carry `"permanent_option": true`, as Isolation does. Its duration list on the request form then ends with **Permanent**; such a request sends `ttl_hours: null`, needs the confirmation tick, and its entries have no expiry. Remove the key to take the choice away.

A feed can list never-block ranges under `"override"`, as Isolation lists the private ranges. They stay protected, but a request that carries `"override": true` may contain entries inside them; each such entry is recorded in the ledger with `"override": true`. The list must name never-block rows exactly, cannot repeat a range the feed already exempts, and is edited in the policy editor. A request that asks for the override without needing it is refused.

A target can be marked `"optional": true`, as Isolation's `appexception` is. It is then an extra checkbox on the request form rather than one of the required choices: ticking it lists the same entries in that target's blob too (`EDL_BLOB_ISOLATION_APPEXCEPTION`, `appexception.txt` when the variable is unset), with the same expiry, and it never satisfies the "tick at least one" rule by itself. Its `label` is the checkbox's name and its `help` the text shown beside it; both can be changed in the policy editor.

The Perimeter feed (`EDL_BLOB_PERIMETER`, `perimeter.txt` when unset) never expires and exempts the organization's own ranges, like Isolation. A deployment set up before these two blobs existed needs no new variable; the workflow creates them on its next run.

A feed can carry `targets` instead of a blob of its own. Isolation has two, Inbound and Outbound, shown as checkboxes on the request form; a request must tick at least one, and its entries are written to each ticked target's blob, named by `EDL_BLOB_<FEED>_<TARGET>` and created on first use. The choice is stored on the ledger entry as `directions` and shown in the viewer's **Listed in** column. An entry leaves both blobs when it expires or is removed in the viewer. Rows cannot be added to such a feed from the viewer, since they would have no direction. Other feeds have no targets, and a request naming one for them is refused.

The console's **Purge stale** button opens a purge request, which runs the hourly cleanup immediately. It removes only entries past their expiry from the expiring feeds.

## Changing the page

GitHub Pages lets browsers cache files for ten minutes. `docs/index.html` loads its stylesheet and scripts with a `?v=` number; raise that number on all four whenever any of them changes, otherwise a browser can pair the new page with a cached old stylesheet or script.

## Changing the rules

Use the policy editor in the console, or edit `docs/policy.json` directly: protected ranges, widest allowed prefix (`min_prefix`), duration options, dropdown values, `max_entries`. The page and the workflow both read this file. If you edit it by hand, raise `version` by one so the editor's history stays in order, and use a branch name that does not start with `edl-policy/` so the pull request is left for people to review. Adding or removing a feed is always done by hand (see Feeds above).

## Tests

```bash
python3 tests/test_edl.py
```

```bash
python3 tests/test_features.py
```

```bash
node tests/test_validate.js
```

`test_features.py` covers the policy editor, imported feeds, ASN feeds, the snapshot and the stored trend, with fetching faked. Both validators run against `tests/vectors.json`. Entries added to a feed by hand are never pruned, because they have no ledger record.
