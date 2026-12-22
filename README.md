# EDL Feed Console

A private GitHub Pages console for adding IP indicators to the Palo Alto external dynamic list (EDL) feeds stored in Azure Blob Storage. The page is hosted by GitHub Pages; the feeds are written by GitHub Actions workflows that sign in to Azure. [Setup](#setup) below walks through the Azure and GitHub configuration from start to finish, and [EDL-SETUP.md](EDL-SETUP.md) is the reference for how the pieces work and how to change them.

This copy ships with placeholders for the organization, resource names and address ranges.

The console opens on an **Overview** of the feeds. The header buttons lead to everything else: **Blocking** (the request form), **IOC viewer**, **Feed aggregator**, **BGP ASN**, **Purge stale**, and the policy version, which is also the way in to the policy editor for those allowed to change it.

Console: `https://<your-pages-site>/` once GitHub Pages is enabled (a private Pages site requires GitHub sign-in and read access to this repository)

The console follows the system light or dark setting; the button at the right of the header switches theme, and the choice is remembered in that browser.

## Feeds

| Feed | Blob | Expiry | Notes |
| --- | --- | --- | --- |
| Temporary IOC | `temporary.txt` | Chosen duration, 1 hour to 90 days | |
| Permanent IOC | `permanent.txt` | Never | Removed only by editing the blob |
| Perimeter | `perimeter.txt` | Never | A permanent inbound block at the perimeter, for hosts that should be reachable over VPN only; the firewall rule that uses the list decides what that means. The organization's own ranges are allowed here, as in Isolation. Needs a confirmation tick. |
| Isolation | `isolationinbound.txt`, `isolationoutbound.txt` | Chosen duration, 1 hour to 90 days, or permanent | Choosing **Permanent** as the duration keeps the entry until someone removes it, and asks for a confirmation tick. The organization's own ranges (placeholders `198.18.0.0/16` and `198.19.0.0/16`) are allowed here and in Perimeter, and in no other feed. Each request must tick Inbound, Outbound or both, and its entries go to the matching blob or blobs. Each blob is created on the first request that uses it. |

The Isolation form also has an **Allow basic services** checkbox. Ticking it lists the same addresses in `appexception.txt` as well, with the same expiry, reason and requester; they leave that list when the entry expires or is removed. A firewall rule can use the list to keep chosen applications reachable for isolated hosts. The console does not know what that rule allows: the **?** beside the checkbox shows a help text that is a placeholder until you change it in the policy editor, on the **Options** tab.

**One-time policy override.** The private ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) stay on the never-block list, and a request that contains one is refused as before. For Isolation only, the policy also lists them as ranges *one request may override*. When an entry on the Isolation form is refused by one of those ranges and nothing else, a **One-time policy override** checkbox appears under the form; it is not shown otherwise. Ticking it arms the override for that request: the entry is accepted, marked in amber, and the review dialog names it. The override switches itself off when the entries or the feed change and after the request is sent, so the next request starts without it. The server applies the same rule and refuses an override that no entry needs, one on a feed whose policy offers none, and anything on the never-block list that the feed does not list as overridable. An entry added this way is marked in the ledger, the request log and the IOC viewer. Who may use it is the `override` line in `.github/edl/access.json`; as shipped, write access, and raising it to `admin` limits the override to repository admins. Which ranges can be overridden, per feed, is edited in the policy editor on the **Feeds** tab; clear the list to switch the override off.

Every feed refuses entries that touch the never-block list in `docs/policy.json` (private, carrier-NAT, loopback and other special ranges, public DNS resolvers, and the organization's own ranges except in Isolation and Perimeter), and any range wider than /24 for IPv4 or /64 for IPv6.

## Connecting GitHub

Select **Connect GitHub** in the console header once per browser and paste a fine-grained personal access token limited to this repository with **Issues: Read and write** and **Contents: Read-only**. To save policy changes from the policy editor it needs **Contents: Read and write** and **Pull requests: Read and write** instead. **Actions: Read-only** is optional; with it the Overview also shows when the scheduled workflow last ran. The token is stored only in that browser and sent only to api.github.com. While connected, requests are submitted automatically as you and their result is shown in the console. Without a connection the console opens a prefilled GitHub issue for block requests and purges instead and you select **Create** there; the Overview, the IOC viewer, the feed aggregator, BGP ASN and the policy editor need a connection.

## Overview

The first page. It shows, for the repository the console belongs to:

- **Tiles:** how many feeds there are, how many entries they hold, how many entries are pending expiration, how many expire in the next 24 hours, how many GitHub accounts were active, and how many requests were made in the last 24 hours.
- **Feeds:** one row per feed file with its kind (Console, Imported, ASN), entries, entries pending expiration, the next expiry, when it last changed, and a trend line of its size.
- **Live requests:** the most recent requests with the account that made them, what they asked for, how they ended and how long the workflow took. It refreshes every 30 seconds while the page is in front; **Pause** holds the list still.
- **Service:** the repository, who is connected and with what access, the active policy version and who saved it, when the snapshot last changed, and how much of the hourly GitHub API allowance is left.
- **Accounts:** the account connected in this browser and the accounts behind the recent requests.

Two things the other editions show are not available here, because this edition has no server of its own. Client IP addresses are not shown: GitHub Pages does not give them to the page, so requests are listed by GitHub account. Fetches of the feeds by firewalls are not shown: the storage account serves those, and its own logs are the place to look. Nothing on this page is stored by the console except the trend, which the workflows keep in `edl-metrics.json` next to the ledger (a sample whenever a feed's size changes and at least every six hours, about 400 samples).

## Submitting an indicator

Select **Blocking** in the header.

1. Choose the feed and block duration, enter the indicators and a reason, then select **Review & submit**.
2. Select **Submit**. The console shows progress and the result, usually within a minute. Accepted entries are appended to the end of the feed blob.

You need write access to this repository. If any entry in a request is malformed or protected, the whole request is refused and nothing is written.

## IOC viewer

**IOC viewer** in the console header opens a scrollable table for each feed: indicator, reason, expiry, who added it, when, and the originating request. It can be filtered and downloaded as CSV.

The table is editable. Change a reason, change an indicator, remove a row, or add a row, then select **Save** to apply the changes to the feed. Added and changed indicators go through the same never-block validation as the request form, and added rows in expiring feeds get the default duration. Removing a row is always allowed, including for entries that were added to a blob by hand.

The viewer reads a snapshot that the workflows publish after every change and after each hourly cleanup, so a line edited directly in the blob appears within the hour.

## Expiry and purging

Entries in Temporary IOC and Isolation are removed automatically once their block duration has passed. Isolation entries added as **Permanent** have no duration and stay until removed in the IOC viewer. The cleanup runs hourly, so an entry can remain for up to an hour past its expiry. The same hourly run fetches the imported feeds that are due and, once a day, rebuilds the ASN feeds.

**Purge stale** in the console header runs the same cleanup immediately. It removes only entries that have already expired. Entries still inside their block duration, everything in the permanent feed, and entries added to a blob by hand are left alone.

## Feed aggregator

**Feed aggregator** in the header imports a list published somewhere else. Give it a name, the list's address and how often to fetch it (1 hour to 7 days). The workflow fetches the list at once, keeps only IP addresses and CIDR ranges, leaves out anything on the never-block list unless you untick that option, and writes the result to `<name>.txt` in the feed container. After that the scheduled workflow fetches it again whenever the interval has passed. The scheduled workflow runs once an hour, so one hour is the shortest interval. If a fetch fails, or the answer contains nothing that looks like an address, the last good copy stays in place and the dialog shows why. Removing an import deletes its blob.

## BGP ASN feeds

**BGP ASN** in the header follows an autonomous system. For each AS number the workflow builds `as<number>.txt` (for example `as64500.txt`) from the statistics files the five regional internet registries publish (ARIN, RIPE NCC, APNIC, LACNIC, AFRINIC): the address blocks registered to the organization that holds the AS number. The feeds are rebuilt once a day by the first scheduled run at or after the time you set (UTC, midnight by default), and **Rebuild all now** does it at once. This is registration data, not the routing table: blocks the organization holds under a different registry account, or announces on someone else's behalf, are not included.

Imported and ASN feeds are not checked against the widest-range limit, since published lists and registry blocks are often wider than /24. Changing either list needs write access to the repository, as shipped.

## Policy editor

The policy version in the header shows which version of the never-block policy is active. Once GitHub is connected, hovering it turns it into **Edit policy**; the same editor opens from **Edit policy** on the never-block card under **Blocking**. The editor is offered to everyone who is connected, because a save does not write anything by itself: it opens a pull request.

The editor is a set of tables, edited in place like the IOC viewer: the never-block list, the limits, block durations, categories, sources, feed names, the name and help text of the **Allow basic services** checkbox (the **Options** tab), and earlier versions. There is no JSON to write. Every version is kept, and **Versions** loads an earlier one into the editor so it can be saved as the newest. Which feeds exist cannot be changed from the editor.

**Save** does three things as you, with your token: it creates a branch named `edl-policy/...`, commits the next version of `docs/policy.json` to it, and opens a pull request. The `EDL policy change` workflow then checks the pull request and settles it without anyone having to look at it:

- If it comes from an account with write access to the repository, changes `docs/policy.json` and nothing else, is exactly one version on from the current policy, and passes the same checks every request is validated with, the workflow merges it, keeps both versions in the history, removes the branch, and the pull request ends closed as merged. The header shows the new version as soon as that has happened.
- Otherwise the workflow comments the reason on the pull request, closes it without merging and removes the branch, and the console shows the reason. The policy is unchanged.

So who can change the policy is decided by GitHub: creating the branch already needs write access to the repository, and the workflow checks the author's permission again before merging. A pull request from a fork, or from an account that can only read, is closed with an explanation. The pull request is the record of who changed what.

If two people edit at once, the second pull request is closed because it no longer follows the current version, and nothing is lost: reload and repeat the change.

## How a request is processed

1. The console validates entries in the browser and creates a GitHub issue as the connected user. It never holds an Azure credential.
2. The `EDL request` workflow checks the issue author's permission on this repository and validates every entry again.
3. The workflow signs in to Azure with a short-lived federated identity. No keys or secrets are stored in the repository.
4. The storage account only admits the organization's addresses, so the run adds a temporary network rule for its own IP, writes to the blob, and removes the rule.

## Setup

The page is served by GitHub Pages, but every write to the feeds is made by a GitHub Actions workflow that signs in to Azure. So the Azure side needs three things: an identity the workflow can sign in as, permission for that identity to write the feed blobs, and a network path from the runner to the storage account. `deploy.sh` sets all of that up and points the repository at it. The numbered steps after it do the same by hand, and are the reference for what the script does.

### Deploy with the script

```bash
./deploy.sh
```

It asks for the names (your copy of the repository, subscription, resource group, storage account, containers, how the workflow reaches storage), shows the plan, and waits for a yes. Then it creates what is missing: the resource group, the storage account with its two containers, optionally a network security perimeter with the storage account inside it and a rule for the ranges your firewall fetches from, the managed identity with its GitHub federated credential, the role assignments, the `edl-feeds` environment limited to the default branch, the repository variables, and GitHub Pages from `/docs`. It finishes with the console's address, the feed URLs and the few things left for you.

```bash
./deploy.sh --dry-run
```

prints every command without looking anything up or running anything.

**Running it again, or on top of a setup that already exists.** The script looks for each piece before creating it and reuses what it finds, so it can be run on a deployment made earlier by the script or by hand:

- A storage account that exists is used as it is. None of its settings are changed, whether the script created it earlier or you brought it. The same goes for an existing container (including whether it can be read without credentials), the `edl-feeds` environment and the Pages site.
- Feed blobs are never overwritten or emptied. The script uploads an empty `temporary.txt` and `permanent.txt` only where they are missing, and if it cannot reach storage from where you are it leaves that to the workflow, which creates a missing feed blob the first time it runs.
- An identity, federated credential, role definition or role assignment that is already there is kept. A federated credential for the `edl-feeds` environment with a different subject (the ID-stamped form some organizations need, see step 3) is left alone.
- Repository variables are set to match your answers; one that already has the right value is not touched.
- If you answered that the script should create the perimeter, a later run brings its profile, the rule for your firewall's ranges and the storage association in line with your answers. A perimeter you said already exists is never changed; the script only gives the identity its permission on the profile.

Answers are saved in `.deploy.env` (names and choices only, nothing secret, not committed) and offered as defaults next time. To apply the saved answers again without being asked anything, for example after pulling a new version of this repository:

```bash
./deploy.sh --update
```

A value given in the environment wins over a saved one, so `EDL_FEED_READER_CIDRS="203.0.113.0/24, 198.51.100.7" ./deploy.sh --update` changes the ranges and nothing else.

The script needs the Azure CLI and the GitHub CLI, both signed in, with the rights listed below. It does not edit `docs/policy.json` for you: set `repo` and your organization's ranges as described in step 7.

### By hand

The same setup with the Azure CLI and the GitHub CLI, one step at a time.

You need:

- Your own copy of this repository under your organization or account, with Actions and Issues enabled.
- Azure CLI, signed in (`az login`) to the tenant that holds the feed storage account.
- Owner, or Contributor plus User Access Administrator, on the resource group that holds the storage account (`edl-console-rg` below). The steps create role assignments.
- Admin access to the GitHub repository, and the GitHub CLI signed in (`gh auth login`). Each GitHub step can also be done in the repository's Settings.

The names used below (`edl-console-rg`, `edl-console-identity`, `edl-console-nsp`, `edl-console-nsp-profile`, `ioc`, `edl-ledger`) are placeholders. Substitute your own.

### 1. Sign in and set names

```bash
az login
```

```bash
SUB=<subscription id>
RG=edl-console-rg
STORAGE=<feed storage account name>
CONTAINER=ioc
LEDGER=edl-ledger
IDENT=edl-console-identity
REPO=YOUR-ORG/edl-console
az account set --subscription $SUB
```

`CONTAINER` is the container the firewall reads the feeds from. `LEDGER` is a second, private container for the record of who added what; it holds usernames and reasons, so keep it separate from a container the firewall or anyone else can read. `REPO` is your copy of this repository.

### 2. Create the workflow's identity

```bash
az identity create -g $RG -n $IDENT
```

```bash
CLIENT_ID=$(az identity show -g $RG -n $IDENT --query clientId -o tsv)
PRINCIPAL_ID=$(az identity show -g $RG -n $IDENT --query principalId -o tsv)
TENANT_ID=$(az account show --query tenantId -o tsv)
```

This is a user-assigned managed identity. It has no password, key or secret, and nothing in this setup creates one.

### 3. Let GitHub Actions sign in as it

```bash
az identity federated-credential create -g $RG --identity-name $IDENT --name github-edl-feeds --issuer https://token.actions.githubusercontent.com --subject "repo:$REPO:environment:edl-feeds" --audiences api://AzureADTokenExchange
```

Azure will now accept a sign-in from a workflow run in this repository's `edl-feeds` environment, and from nowhere else. The subject is case-sensitive and must match exactly.

Some organizations issue an ID-stamped subject instead (`repo:ORG@<org id>/REPO@<repo id>:environment:edl-feeds`), and the plain form is then rejected. If the first workflow run fails to sign in saying no matching federated identity record was found, the error message shows the subject GitHub presented. Remove the credential and create it again with that subject:

```bash
az identity federated-credential delete -g $RG --identity-name $IDENT --name github-edl-feeds
```

### 4. Create the containers and feed blobs

Skip whatever already exists. The blob commands write to storage as you, so you need **Storage Blob Data Contributor** on the account yourself and must be on a network the storage account admits. They are optional: see below.

```bash
az storage container create --account-name $STORAGE -n $CONTAINER --auth-mode login
az storage container create --account-name $STORAGE -n $LEDGER --auth-mode login
```

```bash
: > empty.txt
az storage blob upload --account-name $STORAGE -c $CONTAINER -n temporary.txt -f empty.txt --auth-mode login
az storage blob upload --account-name $STORAGE -c $CONTAINER -n permanent.txt -f empty.txt --auth-mode login
```

Uploading the two empty blobs only makes the feed URLs answer before the first request. The workflow creates any feed blob that is missing, empty, the first time it runs (a request or the hourly run), and creates the Isolation blobs and the ledger blob the same way. It never replaces a blob that exists. Because of that, check the `EDL_BLOB_*` variables in step 7 against the URLs the firewall reads: a mistyped name now produces a new blob instead of an error.

### 5. Let the identity write the feeds

```bash
STORAGE_ID=$(az storage account show -g $RG -n $STORAGE --query id -o tsv)
```

```bash
az role assignment create --assignee-object-id $PRINCIPAL_ID --assignee-principal-type ServicePrincipal --role "Storage Blob Data Contributor" --scope "$STORAGE_ID/blobServices/default/containers/$CONTAINER"
az role assignment create --assignee-object-id $PRINCIPAL_ID --assignee-principal-type ServicePrincipal --role "Storage Blob Data Contributor" --scope "$STORAGE_ID/blobServices/default/containers/$LEDGER"
```

The role is granted on the two containers only, not the whole account. Storage Blob Data Contributor includes deleting blobs, which removing an imported or ASN feed needs. If you use a custom role instead, it must allow read, write and delete on blobs in the feed container.

**Check the permission.** List what the identity holds:

```bash
az role assignment list --assignee-object-id $PRINCIPAL_ID --all --query "[].{role:roleDefinitionName, scope:scope}" -o table
```

There should be a `Storage Blob Data Contributor` row for each of the two containers. For a custom role, confirm it carries the delete action:

```bash
az role definition list --name "<role name>" --query "[0].permissions[0].dataActions" -o tsv
```

The list must include `Microsoft.Storage/storageAccounts/blobServices/containers/blobs/delete`, along with `read` and `write`.

What goes wrong without it: adding entries, expiry, imports and ASN rebuilds all work, because they only read and write. Removing an imported feed or an AS number is the one action that deletes a blob. Without the delete action that run fails with `AuthorizationPermissionMismatch` from storage, the feed stays in the console's list, and its blob stays in the container.

Two storage settings affect what a delete does:

- **Blob soft delete.** If it is on for the account, a removed feed's blob is kept, hidden, for the retention period and can be restored. The firewall gets "not found" for it straight away either way. Nothing needs changing.
- **An immutability policy or legal hold on the feed container** refuses deletes and overwrites whatever the role says. The console cannot work on such a container; use one without them.

Imported feeds and ASN feeds are written to the feed container (`$CONTAINER`) under the names shown in the console. Their settings (`edl-sources.json`) and the stored feed sizes (`edl-metrics.json`) go next to the ledger, in `$LEDGER`. None of these needs creating beforehand.

### 6. Open a network path to storage

Which of these applies depends on how the storage account is protected.

**A. The account is in a network security perimeter (the default design).** Each run adds an inbound rule for its own public IP to the perimeter profile, does its work and removes the rule. The identity needs permission to manage access rules on that one profile:

```bash
NSP=edl-console-nsp
PROFILE=edl-console-nsp-profile
PROFILE_ID=/subscriptions/$SUB/resourceGroups/$RG/providers/Microsoft.Network/networkSecurityPerimeters/$NSP/profiles/$PROFILE
```

```bash
cat > edl-nsp-role.json <<EOF
{
  "Name": "EDL perimeter access-rule operator",
  "Description": "Read, add and remove access rules on a network security perimeter profile.",
  "Actions": [
    "Microsoft.Network/networkSecurityPerimeters/profiles/accessRules/read",
    "Microsoft.Network/networkSecurityPerimeters/profiles/accessRules/write",
    "Microsoft.Network/networkSecurityPerimeters/profiles/accessRules/delete"
  ],
  "AssignableScopes": ["/subscriptions/$SUB/resourceGroups/$RG"]
}
EOF
```

```bash
az role definition create --role-definition @edl-nsp-role.json
```

```bash
az role assignment create --assignee-object-id $PRINCIPAL_ID --assignee-principal-type ServicePrincipal --role "EDL perimeter access-rule operator" --scope $PROFILE_ID
```

A new role definition can take a few minutes to become assignable; if the assignment says the role does not exist, wait and repeat it. Be aware of what this grants: the identity can change any access rule on that profile, not only its own. Azure cannot limit the permission to a rule-name prefix.

Storage ignores address rules for callers in its own Azure region, so a runner that lands there can never be admitted. Step 7 records the account's region so such a run hands over to a fresh runner straight away.

**B. The account accepts connections from any network.** Nothing to do in Azure. In step 7, leave `EDL_NSP_PROFILE_ID` unset and set `EDL_RUNNER_LABELS` to `["ubuntu-latest"]`.

**C. The account is restricted some other way** (storage firewall rules, private endpoint). The just-in-time rule does not apply. Run the workflows on a self-hosted runner inside the admitted network, or a GitHub-hosted larger runner with a static IP that you have admitted. In step 7, leave `EDL_NSP_PROFILE_ID` unset and set `EDL_RUNNER_LABELS` to that runner's labels, for example `["self-hosted","edl"]`. The runner needs only `python3` (3.9+, with `venv`) and `git`.

### 7. Configure the repository

Create the environment the federated credential names:

```bash
gh api -X PUT repos/$REPO/environments/edl-feeds
```

Then in Settings → Environments → `edl-feeds`, limit deployment branches to the default branch, so only workflow code on that branch can sign in to Azure.

Set the repository variables. None of them is a secret:

```bash
gh variable set AZURE_CLIENT_ID -R $REPO -b "$CLIENT_ID"
gh variable set AZURE_TENANT_ID -R $REPO -b "$TENANT_ID"
gh variable set AZURE_STORAGE_ACCOUNT -R $REPO -b "$STORAGE"
gh variable set EDL_CONTAINER -R $REPO -b "$CONTAINER"
gh variable set EDL_LEDGER_CONTAINER -R $REPO -b "$LEDGER"
gh variable set EDL_BLOB_TEMP -R $REPO -b temporary.txt
gh variable set EDL_BLOB_PERM -R $REPO -b permanent.txt
gh variable set EDL_BLOB_ISOLATION_INBOUND -R $REPO -b isolationinbound.txt
gh variable set EDL_BLOB_ISOLATION_OUTBOUND -R $REPO -b isolationoutbound.txt
gh variable set EDL_BLOB_PERIMETER -R $REPO -b perimeter.txt
gh variable set EDL_BLOB_ISOLATION_APPEXCEPTION -R $REPO -b appexception.txt
```

For option A in step 6, add:

```bash
gh variable set EDL_NSP_PROFILE_ID -R $REPO -b "$PROFILE_ID"
gh variable set EDL_STORAGE_REGION -R $REPO -b "$(az storage account show -g $RG -n $STORAGE --query location -o tsv)"
```

For options B and C, add instead (with your runner's labels):

```bash
gh variable set EDL_RUNNER_LABELS -R $REPO -b '["ubuntu-latest"]'
```

Edit `docs/policy.json` and commit the change to the default branch:

- Set `repo` to your `ORG/REPO`. The console uses it to find the repository.
- Replace the two `Organization (placeholder)` ranges under `protected`, and the matching `exempt` list on the Isolation feed, with your organization's public ranges. More on this in [EDL-SETUP.md](EDL-SETUP.md).

Turn on GitHub Pages from the `docs` folder:

```bash
gh api -X POST repos/$REPO/pages -f 'source[branch]=main' -f 'source[path]=/docs'
```

In Settings → Pages, set the visibility to **Private** if your plan offers it (GitHub Enterprise Cloud), so only people with read access to the repository can open the console. On other plans the page is public. It holds no credential and cannot write anything by itself, but it does show your never-block list.

Who may do what is decided by repository permission, set in `.github/edl/access.json`. As shipped, anyone with write access to the repository can use every feed and change the imported and ASN feeds. The policy has no entry there: a policy change is a pull request, which needs write access to open and is merged only for an author with write access.

The policy editor works through pull requests that the `EDL policy change` workflow merges, and the IOC viewer and Overview by letting the other two workflows commit to the `edl-state` branch. Each workflow asks for the permission it needs. Three repository settings can get in the way:

- **Branch protection or a ruleset on the default branch.** A rule that requires an approving review or a status check before merging also stops the workflow's merge: the pull request is closed with a note saying so and the policy is unchanged. Either add GitHub Actions to the ruleset's bypass list, or leave the rule as it is, switch the editor off with `"policy": { "enabled": false }` in `access.json`, and keep changing `docs/policy.json` by reviewed pull request. A rule that only blocks direct pushes and force pushes does not get in the way. More in [EDL-SETUP.md](EDL-SETUP.md#branch-protection-and-the-policy-editor). `deploy.sh` reports such rules; it does not change them.
- **Merge methods.** The workflow squashes, and falls back to a merge commit or a rebase if squashing is switched off. At least one must be allowed, which is GitHub's default.
- **An organization policy that makes the workflow token read-only** and forbids workflows from raising it. The snapshot and the policy editor both need it lifted for this repository.

The scheduled workflow fetches imported lists and the registries' files from the internet. A GitHub-hosted runner can do that as it is; a self-hosted runner needs outbound HTTPS.

### 8. Test

1. Run the cleanup workflow by hand. It signs in to Azure and reaches storage, and removes nothing unless an entry has expired:

   ```bash
   gh workflow run edl-prune.yml -R $REPO
   ```

   ```bash
   gh run watch -R $REPO
   ```

   With option A the log should show a perimeter rule being opened for the runner and removed again. A sign-in failure points to step 3, "lacks Storage Blob Data Contributor" to step 5 (as does `AuthorizationPermissionMismatch` when removing an imported or ASN feed), and "Cannot read perimeter rules" or a run that ends with storage still refusing the runner to step 6.
2. Open the console, select **Connect GitHub** and follow the prompts.
3. Submit one test indicator to the Temporary IOC feed with a 1 hour duration. The console should report it applied within about a minute, `temporary.txt` should contain it, and the **IOC viewer** should list it.
4. Remove it again in the IOC viewer, or let it expire.
5. Open **Feed aggregator**, import any small public list of IP addresses with a 24 hour interval, and check that `<name>.txt` appears in the feed container and on the Overview. Remove it again, and check that the blob is gone.
6. With a token that has Contents and Pull requests set to Read and write, hover the policy version in the header, open the editor, change a description on the never-block list and select **Save**. A pull request named `[EDL] Policy · version 2` should appear, be merged by the `EDL policy change` workflow within about a minute and end closed, with its branch gone; the header should show the next version. If the pull request is closed with a note that it could not be merged, see the branch protection point in step 7.

Finally, point each Palo Alto EDL object at its blob's URL. How the firewall is admitted to the storage account is outside this repository.

## License

[MIT](LICENSE)
