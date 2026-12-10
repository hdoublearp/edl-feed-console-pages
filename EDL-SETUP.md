# EDL Feed Console: setup

## How it works

1. `docs/` is the GitHub Pages site. It validates entries in the browser and opens a prefilled issue in this repo. Users are identified by the GitHub org account they are already signed in with; the page holds no token and no Azure credential.
2. `.github/workflows/edl-request.yml` runs when the issue is opened. `edl.py` checks the author's permission on this repository against `.github/edl/access.json`, re-validates every entry against `docs/policy.json`, and only then signs in to Azure with the workflow's federated identity and appends to the feed blob. The result is commented on the issue, which is then closed and labelled (`edl:applied`, `edl:rejected`, `edl:denied`).
3. `.github/workflows/edl-prune.yml` runs hourly and removes expired entries from the Temporary IOC and Isolation feeds, using a ledger blob (`edl-ledger.json`) that records who added what, when, and until when.

If any entry in a request is malformed or protected, the whole request is refused and nothing is written.

## One-time setup

The README has a [step-by-step walkthrough](README.md#setup) with the Azure CLI and GitHub CLI commands for everything in this section. What follows is the summary.

**Azure**

- Create an app registration (or user-assigned managed identity) for the workflow.
- Add a federated credential: issuer `https://token.actions.githubusercontent.com`, subject `repo:YOUR-ORG/edl-console:environment:edl-feeds` (some organizations issue an ID-stamped subject, `repo:YOUR-ORG@<ORG_ID>/edl-console@<REPO_ID>:environment:edl-feeds`, and reject the plain form; if sign-in fails with a subject mismatch, copy the subject from the error), audience `api://AzureADTokenExchange`.
- Grant it **Storage Blob Data Contributor** on the feed container (and the ledger container if separate). Nobody else needs write access.
- The feed blobs must already exist. The workflow refuses to create one, so a mistyped blob name fails instead of silently writing to a file the firewall does not read. The exception is a feed marked `create_if_missing` in `docs/policy.json` (Isolation), which is created on its first request.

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
  | `EDL_LEDGER_CONTAINER` | optional; a private container for the ledger (defaults to `EDL_CONTAINER`) |
  | `EDL_LEDGER_BLOB` | optional; defaults to `edl-ledger.json` |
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
  "purge": { "min_permission": "write" }
}
```

A request is applied only if GitHub reports the issue author's permission on this repository as at least `min_permission` (`read`, `write` or `admin`; triage counts as read, maintain as write). Access is therefore managed entirely through the repo's collaborators and teams. A feed with no `min_permission` is admin-only. `purge` controls who may use the console's **Purge stale** button.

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

- Protect the default branch and add a CODEOWNERS rule for `.github/` and `docs/policy.json`. Anyone who can push to those can change who is authorized and what is protected.
- Pin `actions/checkout` in the workflows to a commit SHA.
- If the ledger shares the feed container and that container is readable by the firewall or anonymously, set `EDL_LEDGER_CONTAINER` to a private one; the ledger contains usernames and reasons.
- GitHub pauses scheduled workflows after 60 days without repo activity; if pruning stops, re-enable it from the Actions tab.

## Console connection and viewer snapshot

The console needs a GitHub token in the browser to submit requests without a manual step and to read the viewer snapshot. Each user creates a fine-grained personal access token with the organization as resource owner, limited to this repository, with **Issues: Read and write** and **Contents: Read-only**. If the organization requires approval for fine-grained tokens, an owner has to approve it. The request is still authorized by the token owner's permission on the repository, so a token grants nothing its owner lacks.

The workflows commit `state.json` to the `edl-state` branch after every change and each hourly cleanup. It lists what each blob holds, joined with the reason, expiry and requester from the ledger. Anyone with read access to the repository can read it. Do not protect that branch against the workflow token.

Viewer edits arrive as an `edit` request carrying indicators to remove, rows to add and reasons to change. Removals are not checked against the never-block list; additions are.

## Feeds

Feeds are defined in `docs/policy.json`. Each has an `id`, whether it expires (`ttl`), and optionally `exempt`: protected ranges that do not apply to that feed. Isolation exempts the organization's own ranges (placeholders `198.18.0.0/16` and `198.19.0.0/16`) so internal hosts can be listed there; every other protection still applies to it. A new feed also needs an `EDL_BLOB_<ID>` variable, a line in both workflows' `env`, and an entry in `access.json`.

A feed can carry `targets` instead of a blob of its own. Isolation has two, Inbound and Outbound, shown as checkboxes on the request form; a request must tick at least one, and its entries are written to each ticked target's blob, named by `EDL_BLOB_<FEED>_<TARGET>` and created on first use. The choice is stored on the ledger entry as `directions` and shown in the viewer's **Listed in** column. An entry leaves both blobs when it expires or is removed in the viewer. Rows cannot be added to such a feed from the viewer, since they would have no direction. Other feeds have no targets, and a request naming one for them is refused.

The console's **Purge stale** button opens a purge request, which runs the hourly cleanup immediately. It removes only entries past their expiry from the expiring feeds.

## Changing the page

GitHub Pages lets browsers cache files for ten minutes. `docs/index.html` loads its stylesheet and scripts with a `?v=` number; raise that number on all four whenever any of them changes, otherwise a browser can pair the new page with a cached old stylesheet or script.

## Changing the rules

Edit `docs/policy.json`: protected ranges, widest allowed prefix (`min_prefix`), duration options, dropdown values, `max_entries`. The page and the workflow both read this file.

## Tests

```bash
python3 tests/test_edl.py
```

```bash
node tests/test_validate.js
```

Both validators run against `tests/vectors.json`. Entries added to a feed by hand are never pruned, because they have no ledger record.
