# EDL Feed Console

A private GitHub Pages console for adding IP indicators to the Palo Alto external dynamic list (EDL) feeds stored in Azure Blob Storage. Setup and configuration details are in [EDL-SETUP.md](EDL-SETUP.md).

This copy ships with placeholders. Before use, set `repo` in `docs/policy.json` to your `ORG/REPO`, replace the example organization ranges there with your own, and follow the setup guide.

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

## License

[MIT](LICENSE)
