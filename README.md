# EDL Feed Console

A private GitHub Pages console for adding IP indicators to the Palo Alto external dynamic list (EDL) feeds stored in Azure Blob Storage. The page is hosted by GitHub Pages; the feeds are written by GitHub Actions workflows that sign in to Azure. [Setup](#setup) below walks through the Azure and GitHub configuration from start to finish, and [EDL-SETUP.md](EDL-SETUP.md) is the reference for how the pieces work and how to change them.

This copy ships with placeholders for the organization, resource names and address ranges.

Console: `https://<your-pages-site>/` once GitHub Pages is enabled (a private Pages site requires GitHub sign-in and read access to this repository)

The console follows the system light or dark setting; the button at the right of the header switches theme, and the choice is remembered in that browser.

## Feeds

| Feed | Blob | Expiry | Notes |
| --- | --- | --- | --- |
| Temporary IOC | `temporary.txt` | Chosen duration, 1 hour to 90 days | |
| Permanent IOC | `permanent.txt` | Never | Removed only by editing the blob |
| Isolation | `isolationinbound.txt`, `isolationoutbound.txt` | Chosen duration, 1 hour to 90 days | The organization's own ranges (placeholders `198.18.0.0/16` and `198.19.0.0/16`) are allowed here and in no other feed. Each request must tick Inbound, Outbound or both, and its entries go to the matching blob or blobs. Each blob is created on the first request that uses it. |

Every feed refuses entries that touch the never-block list in `docs/policy.json` (private, carrier-NAT, loopback and other special ranges, public DNS resolvers, and the organization's own ranges except in Isolation), and any range wider than /24 for IPv4 or /64 for IPv6.

## Connecting GitHub

Select **Connect GitHub** in the console header once per browser and paste a fine-grained personal access token limited to this repository with **Issues: Read and write** and **Contents: Read-only**. The token is stored only in that browser and sent only to api.github.com. While connected, requests are submitted automatically as you and their result is shown in the console. Without a connection the console opens a prefilled GitHub issue instead and you select **Create** there; the IOC viewer is not available.

## Submitting an indicator

1. Choose the feed and block duration, enter the indicators and a reason, then select **Review & submit**.
2. Select **Submit**. The console shows progress and the result, usually within a minute. Accepted entries are appended to the end of the feed blob.

You need write access to this repository. If any entry in a request is malformed or protected, the whole request is refused and nothing is written.

## IOC viewer

**IOC viewer** in the console header opens a scrollable table for each feed: indicator, reason, expiry, who added it, when, and the originating request. It can be filtered and downloaded as CSV.

The table is editable. Change a reason, change an indicator, remove a row, or add a row, then select **Save** to apply the changes to the feed. Added and changed indicators go through the same never-block validation as the request form, and added rows in expiring feeds get the default duration. Removing a row is always allowed, including for entries that were added to a blob by hand.

The viewer reads a snapshot that the workflows publish after every change and after each hourly cleanup, so a line edited directly in the blob appears within the hour.

## Expiry and purging

Entries in Temporary IOC and Isolation are removed automatically once their block duration has passed. The cleanup runs hourly, so an entry can remain for up to an hour past its expiry.

**Purge stale** in the console header runs the same cleanup immediately. It removes only entries that have already expired. Entries still inside their block duration, everything in the permanent feed, and entries added to a blob by hand are left alone.

## How a request is processed

1. The console validates entries in the browser and creates a GitHub issue as the connected user. It never holds an Azure credential.
2. The `EDL request` workflow checks the issue author's permission on this repository and validates every entry again.
3. The workflow signs in to Azure with a short-lived federated identity. No keys or secrets are stored in the repository.
4. The storage account only admits the organization's addresses, so the run adds a temporary network rule for its own IP, writes to the blob, and removes the rule.

## Setup

The page is served by GitHub Pages, but every write to the feeds is made by a GitHub Actions workflow that signs in to Azure. So the Azure side needs three things: an identity the workflow can sign in as, permission for that identity to write the feed blobs, and a network path from the runner to the storage account. The steps below set all of that up with the Azure CLI, then point the repository at it.

You need:

- Your own copy of this repository under your organization or account, with Actions and Issues enabled.
- Azure CLI, signed in (`az login`) to the tenant that holds the feed storage account.
- Owner, or Contributor plus User Access Administrator, on the resource group that holds the storage account (`edl-console-rg` below). The steps create role assignments.
- Admin access to the GitHub repository. The GitHub steps use the GitHub CLI (`gh`); each one can also be done in the repository's Settings.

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

Skip whatever already exists. These commands write to storage as you, so you need **Storage Blob Data Contributor** on the account yourself and must be on a network the storage account admits.

```bash
az storage container create --account-name $STORAGE -n $CONTAINER --auth-mode login
az storage container create --account-name $STORAGE -n $LEDGER --auth-mode login
```

```bash
: > empty.txt
az storage blob upload --account-name $STORAGE -c $CONTAINER -n temporary.txt -f empty.txt --auth-mode login
az storage blob upload --account-name $STORAGE -c $CONTAINER -n permanent.txt -f empty.txt --auth-mode login
```

The temporary and permanent blobs must exist before the first request: the workflow refuses to create them, so a mistyped name fails instead of writing to a file the firewall never reads. The two Isolation blobs and the ledger blob are created on first use.

### 5. Let the identity write the feeds

```bash
STORAGE_ID=$(az storage account show -g $RG -n $STORAGE --query id -o tsv)
```

```bash
az role assignment create --assignee-object-id $PRINCIPAL_ID --assignee-principal-type ServicePrincipal --role "Storage Blob Data Contributor" --scope "$STORAGE_ID/blobServices/default/containers/$CONTAINER"
az role assignment create --assignee-object-id $PRINCIPAL_ID --assignee-principal-type ServicePrincipal --role "Storage Blob Data Contributor" --scope "$STORAGE_ID/blobServices/default/containers/$LEDGER"
```

The role is granted on the two containers only, not the whole account.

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

Who may submit is decided by repository permission, set in `.github/edl/access.json`. As shipped, anyone with write access to the repository can use every feed.

### 8. Test

1. Run the cleanup workflow by hand. It signs in to Azure and reaches storage, and removes nothing unless an entry has expired:

   ```bash
   gh workflow run edl-prune.yml -R $REPO
   ```

   ```bash
   gh run watch -R $REPO
   ```

   With option A the log should show a perimeter rule being opened for the runner and removed again. A sign-in failure points to step 3, "lacks Storage Blob Data Contributor" to step 5, and "Cannot read perimeter rules" or a run that ends with storage still refusing the runner to step 6.
2. Open the console, select **Connect GitHub** and follow the prompts.
3. Submit one test indicator to the Temporary IOC feed with a 1 hour duration. The console should report it applied within about a minute, `temporary.txt` should contain it, and the **IOC viewer** should list it.
4. Remove it again in the IOC viewer, or let it expire.

Finally, point each Palo Alto EDL object at its blob's URL. How the firewall is admitted to the storage account is outside this repository.

## License

[MIT](LICENSE)
