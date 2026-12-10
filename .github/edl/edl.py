#!/usr/bin/env python3
"""EDL feed processor.

  edl.py check   authorize the issue author and validate the request (no Azure access)
  edl.py apply   check again, then write the entries to the feed blob
  edl.py prune   remove expired entries from the expiring feeds
  edl.py fail    comment on the issue that the run failed
  edl.py preflight   report whether the runner can reach the storage account

The issue body is untrusted input. It is only ever read from the event JSON
file and parsed here; nothing from it is passed through a shell.

This is the authoritative validator. docs/validate.js mirrors it for instant
feedback in the browser; both are tested against tests/vectors.json.
"""
import atexit
import base64
import datetime as dt
import hashlib
import ipaddress
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
POLICY_PATH = ROOT / "docs" / "policy.json"
ACCESS_PATH = ROOT / ".github" / "edl" / "access.json"
MAX_BODY = 60_000
MAX_EDIT_OPS = 300
STATE_BRANCH = os.environ.get("EDL_STATE_BRANCH", "edl-state")
STATE_PATH = "state.json"
V4_RE = re.compile(r"(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}")
PREFIX_RE = re.compile(r"0|[1-9]\d{0,2}")


# --------------------------------------------------------------------------- validation

class Policy:
    def __init__(self, data):
        self.data = data
        self.protected = [(ipaddress.ip_network(p["cidr"]), p["label"]) for p in data["protected"]]
        self.feeds = {f["id"]: f for f in data["feeds"]}
        # Per feed: protected ranges that do not apply to it (e.g. organization space for isolation).
        self.exempt = {f["id"]: {ipaddress.ip_network(c) for c in f.get("exempt", [])} for f in data["feeds"]}
        self.ttls = {t["hours"]: t["label"] for t in data["ttl_hours"]}

    @classmethod
    def load(cls):
        return cls(json.loads(POLICY_PATH.read_text()))

    def validate(self, raw, feed_id=None):
        """Return (True, canonical_value) or (False, code, message)."""
        exempt = self.exempt.get(feed_id, ())
        if not isinstance(raw, str):
            return (False, "syntax", "Not an IP address or CIDR")
        s = raw.strip().lower()
        if not s or len(s) > 64 or not re.fullmatch(r"[0-9a-f.:/]+", s):
            return (False, "syntax", "Not an IP address or CIDR")
        addr_s, sep, pfx_s = s.partition("/")
        bad = (False, "syntax", "Not a valid IP address or CIDR")
        if sep and not PREFIX_RE.fullmatch(pfx_s):
            return bad
        if ":" in addr_s:
            if "." in addr_s:
                return bad
        elif not V4_RE.fullmatch(addr_s):
            return bad
        try:
            addr = ipaddress.ip_address(addr_s)
        except ValueError:
            return bad
        bits = addr.max_prefixlen
        prefix = int(pfx_s) if sep else bits
        if prefix > bits:
            return bad
        if addr.version == 6 and not self.data.get("allow_ipv6", False):
            return (False, "ipv6_disabled", "IPv6 entries are not enabled")
        try:
            net = ipaddress.ip_network(f"{addr}/{prefix}", strict=True)
        except ValueError:
            fixed = ipaddress.ip_network(f"{addr}/{prefix}", strict=False)
            return (False, "hostbits", f"Host bits set; did you mean {fixed}?")
        minimum = self.data["min_prefix"]["v6" if addr.version == 6 else "v4"]
        if prefix < minimum:
            return (False, "too_broad", f"Range too broad; /{minimum} is the widest allowed")
        for pnet, label in self.protected:
            if pnet in exempt:
                continue
            if pnet.version == net.version and pnet.overlaps(net):
                return (False, "protected", f"Protected: {label}")
        return (True, str(net.network_address) if prefix == bits else str(net))


def canon_line(line):
    """Canonical form of an existing feed line, for duplicate detection and removal."""
    token = line.split("#", 1)[0].strip().split()
    if not token:
        return None
    try:
        net = ipaddress.ip_network(token[0], strict=False)
    except ValueError:
        return token[0].lower()
    return str(net.network_address) if net.prefixlen == net.max_prefixlen else str(net)


def feed_add(text, values):
    lines = text.splitlines()
    present = {canon_line(l) for l in lines}
    added = [v for v in values if v not in present]
    already = [v for v in values if v in present]
    if not added:
        return text, added, already
    return "\n".join(lines + added) + "\n", added, already


def feed_remove(text, values):
    drop = set(values)
    lines = text.splitlines()
    kept = [l for l in lines if canon_line(l) not in drop]
    removed = sorted(drop & {canon_line(l) for l in lines})
    if not removed:
        return text, removed
    return ("\n".join(kept) + "\n") if kept else "", removed


# --------------------------------------------------------------------------- storage

class Conflict(Exception):
    pass


def azure_credential():
    """Federated sign-in: present the workflow run's GitHub OIDC token to Entra.
    Nothing long-lived is stored anywhere, and the runner needs no Azure CLI."""
    url = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL")
    bearer = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN")
    if not (url and bearer):
        from azure.identity import DefaultAzureCredential
        return DefaultAzureCredential()
    from azure.identity import ClientAssertionCredential

    def github_oidc_token():
        req = urllib.request.Request(url + "&audience=api%3A%2F%2FAzureADTokenExchange",
                                     headers={"Authorization": f"Bearer {bearer}"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read())["value"]

    return ClientAssertionCredential(os.environ["AZURE_TENANT_ID"], os.environ["AZURE_CLIENT_ID"], github_oidc_token)


class AzureStore:
    """Blob access through the workflow's federated identity (no keys, no SAS)."""

    def __init__(self):
        from azure.storage.blob import BlobServiceClient
        account = os.environ["AZURE_STORAGE_ACCOUNT"]
        self.credential = azure_credential()
        self.svc = BlobServiceClient(f"https://{account}.blob.core.windows.net", credential=self.credential)

    def wait_until_reachable(self, container, name, timeout=120):
        """Block until the storage account accepts this runner (two clean probes in a row)."""
        from azure.core.exceptions import HttpResponseError, ResourceNotFoundError
        deadline, streak, last = time.time() + timeout, 0, ""
        while time.time() < deadline:
            try:
                self.svc.get_blob_client(container, name).get_blob_properties()
                streak += 1
            except ResourceNotFoundError:
                streak += 1
            except HttpResponseError as e:
                if e.status_code != 403:
                    raise
                if e.error_code == "AuthorizationPermissionMismatch":
                    raise SystemExit("The workflow identity lacks Storage Blob Data Contributor on this container.")
                streak, last = 0, str(e.error_code)
            if streak >= 2:
                return
            time.sleep(3 if streak else 10)
        print(f"::error::Storage still refused this runner after {timeout}s (last error: {last}). "
              "The just-in-time perimeter rule did not take effect for it.")
        sys.exit(EXIT_UNREACHABLE)

    def read(self, container, name):
        from azure.core.exceptions import ResourceNotFoundError
        try:
            dl = self.svc.get_blob_client(container, name).download_blob()
        except ResourceNotFoundError:
            return None, None
        return dl.readall().decode("utf-8"), dl.properties.etag

    def write(self, container, name, text, etag, content_type):
        from azure.core import MatchConditions
        from azure.core.exceptions import ResourceExistsError, ResourceModifiedError
        from azure.storage.blob import ContentSettings
        kwargs = {"content_settings": ContentSettings(content_type=content_type)}
        if etag is None:
            kwargs["overwrite"] = False
        else:
            kwargs.update(overwrite=True, etag=etag, match_condition=MatchConditions.IfNotModified)
        try:
            self.svc.get_blob_client(container, name).upload_blob(text.encode("utf-8"), **kwargs)
        except (ResourceExistsError, ResourceModifiedError) as e:
            raise Conflict() from e


class LocalStore:
    """Directory-backed store for tests (EDL_LOCAL_DIR)."""

    def __init__(self, root):
        self.root = Path(root)

    def read(self, container, name):
        p = self.root / container / name
        if not p.exists():
            return None, None
        data = p.read_text()
        return data, hashlib.sha1(data.encode()).hexdigest()

    def write(self, container, name, text, etag, content_type):
        if self.read(container, name)[1] != etag:
            raise Conflict()
        p = self.root / container / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)


# ---- just-in-time network access
#
# The storage account only admits the organization's addresses. When EDL_NSP_PROFILE_ID is
# set, a run adds an inbound rule for its own public IP to that network security
# perimeter profile, does its work, and removes the rule again on exit. Rules
# left behind by a run that was killed are removed by the next run.

ARM = "https://management.azure.com"
NSP_API = "2024-07-01"
# Exit status when storage never admitted this runner. Nothing has been written by then, so the
# workflow retries on a fresh runner.
EXIT_UNREACHABLE = 75
JIT_PREFIX = "gh-jit-"
JIT_STALE_SECONDS = 1800


def arm(credential, method, path, body=None):
    token = credential.get_token(f"{ARM}/.default").token
    req = urllib.request.Request(
        f"{ARM}{path}?api-version={NSP_API}", method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read()
            return r.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        return e.code, {"error": e.read().decode("utf-8", "replace")[:500]}


def runner_public_ip():
    for url in ("https://api.ipify.org", "https://checkip.amazonaws.com", "https://ifconfig.me/ip"):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "curl/8"})
            with urllib.request.urlopen(req, timeout=10) as r:
                ip = ipaddress.ip_address(r.read().decode().strip())
        except (OSError, ValueError):
            continue
        if ip.version == 4 and ip.is_global:
            return str(ip)
    raise SystemExit("Could not determine this runner's public IPv4 address.")


def runner_region():
    """Azure region of a GitHub-hosted runner, for the log only. Best effort."""
    try:
        req = urllib.request.Request(
            "http://169.254.169.254/metadata/instance/compute/location?api-version=2021-02-01&format=text",
            headers={"Metadata": "true"})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=3) as r:
            return re.sub(r"[^\w-]", "", r.read(64).decode("ascii", "replace")) or "unknown"
    except (OSError, ValueError):
        return "unknown"


def stale_jit_rules(rules, now):
    """Names of leftover just-in-time rules old enough that their run must be over."""
    out = []
    for rule in rules:
        m = re.fullmatch(re.escape(JIT_PREFIX) + r"(\d+)-[\w-]+", rule.get("name", ""))
        if m and now - int(m.group(1)) > JIT_STALE_SECONDS:
            out.append(rule["name"])
    return out


def open_network_window(credential, profile):
    status, data = arm(credential, "GET", f"{profile}/accessRules")
    if status != 200:
        raise SystemExit(f"Cannot read perimeter rules (HTTP {status}): {data.get('error', '')}")
    rules = data.get("value", [])
    for name in stale_jit_rules(rules, time.time()):
        print(f"Removing stale just-in-time rule {name}.")
        arm(credential, "DELETE", f"{profile}/accessRules/{name}")

    ip = runner_public_ip()
    name = f"{JIT_PREFIX}{int(time.time())}-{os.environ.get('GITHUB_RUN_ID', 'local')}-{os.environ.get('GITHUB_RUN_ATTEMPT', '1')}"
    body = {"properties": {"direction": "Inbound", "addressPrefixes": [f"{ip}/32"]}}
    location = next((r["location"] for r in rules if r.get("location")), None)
    if location:
        body["location"] = location
    status, data = arm(credential, "PUT", f"{profile}/accessRules/{name}", body)
    if status not in (200, 201):
        raise SystemExit(f"Cannot add the just-in-time perimeter rule (HTTP {status}): {data.get('error', '')}")
    print(f"Opened perimeter rule {name} for this runner ({ip}, region {runner_region()}).", flush=True)

    def close():
        status, _ = arm(credential, "DELETE", f"{profile}/accessRules/{name}")
        if status in (200, 202, 204):
            print(f"Removed perimeter rule {name}.")
        else:
            print(f"::warning::Could not remove perimeter rule {name} (HTTP {status}); the next run will clean it up.")
    atexit.register(close)


def get_store():
    local = os.environ.get("EDL_LOCAL_DIR")
    if local:
        return LocalStore(local)
    store = AzureStore()
    profile = os.environ.get("EDL_NSP_PROFILE_ID", "").strip().rstrip("/")
    if profile:
        open_network_window(store.credential, profile)
        store.wait_until_reachable(*feed_location("temp"))
    return store


def update_blob(store, container, name, fn, content_type, must_exist):
    """Read-modify-write guarded by the blob ETag, so concurrent runs never lose entries."""
    for _ in range(8):
        text, etag = store.read(container, name)
        if text is None:
            if must_exist:
                raise SystemExit(f"Blob {container}/{name} does not exist; refusing to create a feed.")
            text = ""
        new_text, result = fn(text)
        if new_text == text:
            return result
        try:
            store.write(container, name, new_text, etag, content_type)
            return result
        except Conflict:
            continue
    raise SystemExit(f"Could not update {container}/{name}: too many concurrent writers.")


def feed_location(feed_id, target=None):
    key = f"EDL_BLOB_{feed_id.upper()}" + (f"_{target.upper()}" if target else "")
    return os.environ["EDL_CONTAINER"], os.environ[key]


def sync_targets(store, feed, ips):
    """A feed with targets (Isolation: inbound / outbound) has no blob of its own; each request
    names the target blobs its entries go to. Bring those blobs in line with the ledger for
    these indicators: present where an active entry asks for that target, absent otherwise.
    Returns {target: [indicators now listed there]}."""
    targets = [t["id"] for t in feed.get("targets", [])]
    ips = sorted(set(ips))
    if not targets or not ips:
        return {t: [] for t in targets}
    now = dt.datetime.now(dt.timezone.utc)

    def wanted(ledger):
        out = {t: set() for t in targets}
        for e in ledger["entries"]:
            if e["feed"] != feed["id"] or e.get("removed_at") or e["ip"] not in ips:
                continue
            if e.get("expires_at") and dt.datetime.fromisoformat(e["expires_at"]) <= now:
                continue
            for t in e.get("directions") or []:
                if t in out:
                    out[t].add(e["ip"])
        return out
    want = update_ledger(store, wanted)
    for t in targets:
        def change(text, t=t):
            text, _ = feed_remove(text, [ip for ip in ips if ip not in want[t]])
            text, _, _ = feed_add(text, [ip for ip in ips if ip in want[t]])
            return text, None
        update_blob(store, *feed_location(feed["id"], t), change, "text/plain; charset=utf-8", must_exist=False)
    return {t: sorted(want[t]) for t in targets}


def target_members(store, feed):
    """{target: set of indicators in that target's blob}, in target order."""
    out = {}
    for t in feed.get("targets", []):
        text, _ = store.read(*feed_location(feed["id"], t["id"]))
        out[t["id"]] = [ip for ip in dict.fromkeys(canon_line(l) for l in (text or "").splitlines()) if ip]
    return out


def ledger_location():
    return (os.environ.get("EDL_LEDGER_CONTAINER") or os.environ["EDL_CONTAINER"],
            os.environ.get("EDL_LEDGER_BLOB") or "edl-ledger.json")


def update_ledger(store, fn):
    def wrapped(text):
        ledger = json.loads(text) if text.strip() else {"version": 1, "entries": []}
        result = fn(ledger)
        return json.dumps(ledger, indent=1) + "\n", result
    container, name = ledger_location()
    return update_blob(store, container, name, wrapped, "application/json", must_exist=False)


# --------------------------------------------------------------------------- GitHub

def gh(method, path, body=None, token=None):
    if os.environ.get("EDL_DRY_RUN"):
        print(f"[dry-run] {method} {path} {json.dumps(body) if body else ''}")
        return 200, {}
    req = urllib.request.Request(
        os.environ.get("GITHUB_API_URL", "https://api.github.com") + path,
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={
            "Authorization": f"Bearer {token or os.environ['GITHUB_TOKEN']}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "edl-feed-processor",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
            return r.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        return e.code, {}


def respond(number, label, message, reason):
    repo = os.environ["GITHUB_REPOSITORY"]
    base = f"/repos/{repo}/issues/{number}"
    gh("POST", f"{base}/comments", {"body": message})
    gh("POST", f"{base}/labels", {"labels": [label]})
    gh("PATCH", base, {"state": "closed", "state_reason": reason})


PERMISSION_RANK = {"none": 0, "read": 1, "write": 2, "admin": 3}


def authorize(login, feed_id):
    """Fail closed: allowed only if GitHub reports the author's permission on this
    repository as at least the feed's min_permission (triage counts as read,
    maintain as write)."""
    access = json.loads(ACCESS_PATH.read_text()).get(feed_id, {})
    needed = PERMISSION_RANK.get(access.get("min_permission"), PERMISSION_RANK["admin"])
    if os.environ.get("EDL_TEST_PERMISSION") is not None:  # tests only
        have = os.environ["EDL_TEST_PERMISSION"]
    else:
        status, data = gh("GET", f"/repos/{os.environ['GITHUB_REPOSITORY']}/collaborators/{login}/permission")
        have = data.get("permission") if status == 200 else None
    return PERMISSION_RANK.get(have, 0) >= max(needed, 1)


# --------------------------------------------------------------------------- request handling

class Rejected(Exception):
    def __init__(self, label, message):
        self.label, self.message = label, message


def parse_request(body, policy):
    if len(body) > MAX_BODY:
        raise Rejected("edl:rejected", "Request body is too large.")
    m = re.search(r"```json\s*\n(.*?)\n```", body, re.S)
    if not m:
        raise Rejected("edl:rejected", "No request block found. Submit requests from the EDL Feed Console.")
    try:
        req = json.loads(m.group(1))
    except ValueError:
        raise Rejected("edl:rejected", "The request block is not valid JSON.")
    if not isinstance(req, dict) or req.get("v") != 1:
        raise Rejected("edl:rejected", "Unsupported request format.")
    if req.get("action") == "purge":
        return {"action": "purge"}

    feed = policy.feeds.get(req.get("feed")) if isinstance(req.get("feed"), str) else None
    if not feed:
        raise Rejected("edl:rejected", "Unknown feed.")
    if req.get("action") == "edit":
        return parse_edit(req, feed, policy)
    ttl = req.get("ttl_hours")
    if feed["ttl"]:
        if isinstance(ttl, bool) or not isinstance(ttl, int) or ttl not in policy.ttls:
            raise Rejected("edl:rejected", "Block duration is not one of the allowed values.")
    else:
        ttl = None

    def text(key, limit, required=False):
        v = req.get(key, "")
        if not isinstance(v, str) or len(v) > limit or (required and not v.strip()):
            raise Rejected("edl:rejected", f"Field `{key}` is missing or too long.")
        return " ".join(v.split())

    def choice(key, options):
        v = req.get(key)
        if v not in {o["id"] for o in options}:
            raise Rejected("edl:rejected", f"Field `{key}` is not one of the allowed values.")
        return v

    entries = req.get("entries")
    limit = policy.data["max_entries"]
    if not isinstance(entries, list) or not 1 <= len(entries) <= limit:
        raise Rejected("edl:rejected", f"A request must carry between 1 and {limit} entries.")

    values, errors = [], []
    for e in entries:
        res = policy.validate(e, feed["id"])
        if res[0]:
            if res[1] not in values:
                values.append(res[1])
        else:
            shown = re.sub(r"[^0-9A-Za-z.:/\[\]]", "?", str(e))[:60]
            errors.append(f"- `{shown}`: {res[2]}")
    if errors:
        raise Rejected("edl:rejected",
                       "Nothing was written. These entries violate the never-block policy or are malformed:\n\n"
                       + "\n".join(errors))
    allowed = [t["id"] for t in feed.get("targets", [])]
    directions = req.get("directions", [])
    if (not isinstance(directions, list) or any(not isinstance(d, str) for d in directions)
            or any(d not in allowed for d in directions)):
        raise Rejected("edl:rejected", "Field `directions` names something this feed does not have.")
    if allowed and not directions:
        raise Rejected("edl:rejected", "Choose at least one of: " + ", ".join(t["label"] for t in feed["targets"]) + ".")
    return {
        "action": "add", "feed": feed, "ttl_hours": ttl, "values": values,
        "directions": [t for t in allowed if t in directions],
        "reason": text("reason", policy.data["max_reason_length"], required=True),
        "ticket": text("ticket", 60),
        "category": choice("category", policy.data["categories"]),
        "source": choice("source", policy.data["sources"]),
    }


def parse_edit(req, feed, policy):
    """A viewer edit: indicators to remove, indicators to add, and reasons to change."""
    limit = policy.data["max_reason_length"]

    def reason_of(v, required):
        if not isinstance(v, str) or len(v) > limit or (required and not v.strip()):
            raise Rejected("edl:rejected", "Every added row needs a reason, and reasons must fit the length limit.")
        return " ".join(v.split())

    def existing(v):
        # Names a line already in the feed. Not checked against the never-block policy,
        # so a protected address that got in by hand can still be removed.
        if not isinstance(v, str) or not re.fullmatch(r"[0-9A-Za-z.:/_-]{1,64}", v.strip()):
            raise Rejected("edl:rejected", "The edit names a malformed indicator.")
        return canon_line(v.strip())

    def items(key):
        v = req.get(key, [])
        if not isinstance(v, list):
            raise Rejected("edl:rejected", f"Field `{key}` must be a list.")
        return v

    remove = list(dict.fromkeys(existing(v) for v in items("remove")))
    add, reasons, errors = {}, {}, []
    if feed.get("targets") and items("add"):
        raise Rejected("edl:rejected", f"Rows cannot be added to the {feed['label']} feed from the viewer, "
                       "because each entry needs a direction. Use the request form.")
    for item in items("add"):
        if not isinstance(item, dict):
            raise Rejected("edl:rejected", "Malformed added row.")
        res = policy.validate(item.get("ip"), feed["id"])
        if res[0]:
            add[res[1]] = reason_of(item.get("reason"), required=True)
        else:
            shown = re.sub(r"[^0-9A-Za-z.:/\[\]]", "?", str(item.get("ip")))[:60]
            errors.append(f"- `{shown}`: {res[2]}")
    for item in items("reasons"):
        if not isinstance(item, dict):
            raise Rejected("edl:rejected", "Malformed reason change.")
        reasons[existing(item.get("ip"))] = reason_of(item.get("reason"), required=False)
    if errors:
        raise Rejected("edl:rejected",
                       "Nothing was changed. These added rows violate the never-block policy or are malformed:\n\n"
                       + "\n".join(errors))
    if not 1 <= len(remove) + len(add) + len(reasons) <= MAX_EDIT_OPS:
        raise Rejected("edl:rejected", f"An edit must carry between 1 and {MAX_EDIT_OPS} changes.")
    return {"action": "edit", "feed": feed, "remove": remove, "add": add, "reasons": reasons}


def load_issue():
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    issue = event["issue"]
    return issue["number"], issue["user"]["login"], issue.get("body") or ""


def checked_request(policy):
    """Parse, validate and authorize. Responds on the issue and returns None when refused."""
    number, login, body = load_issue()
    if policy.data["marker"] not in body:
        print("Not an EDL request; ignoring.")
        return None
    try:
        req = parse_request(body, policy)
        if req["action"] == "purge":
            if not authorize(login, "purge"):
                raise Rejected("edl:denied", f"@{login} is not authorized to purge stale entries. Nothing was changed.")
        elif not authorize(login, req["feed"]["id"]):
            raise Rejected("edl:denied",
                           f"@{login} is not authorized to change the **{req['feed']['label']}** feed. "
                           "Nothing was written.")
    except Rejected as r:
        print(f"Refused: {r.label}")
        respond(number, r.label, f"### Request refused\n\n{r.message}", "not_planned")
        return None
    return number, login, req


def cmd_check(policy):
    ok = checked_request(policy) is not None
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a") as f:
            f.write(f"proceed={'true' if ok else 'false'}\n")


def cmd_apply(policy):
    checked = checked_request(policy)
    if not checked:
        return
    number, login, req = checked
    if req["action"] == "edit":
        store = get_store()
        apply_edit(store, policy, number, login, req)
        publish_state(store, policy)
        return
    if req["action"] == "purge":
        store = get_store()
        removed = prune(store, policy)
        lines = ["### Stale entries purged", "", f"- **Requested by:** @{login}"]
        if not removed:
            lines.append("- Nothing had expired, so no feed was changed.")
        for feed_id, values in removed.items():
            lines += ["", f"**{policy.feeds[feed_id]['label']}**: {len(values)} removed", "", "```", *values, "```"]
        lines += ["", "Only entries past their block duration are removed. Active and permanent entries are untouched."]
        respond(number, "edl:purged", "\n".join(lines), "completed")
        publish_state(store, policy)
        return
    feed, values = req["feed"], req["values"]
    now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
    expires = now + dt.timedelta(hours=req["ttl_hours"]) if req["ttl_hours"] else None
    store = get_store()

    # Ledger first: if the feed write then fails, the worst case is a harmless expiry of an absent entry.
    def record(ledger):
        for v in values:
            ledger["entries"].append({
                "ip": v, "feed": feed["id"], "added_by": login, "added_at": now.isoformat(),
                "expires_at": expires.isoformat() if expires else None, "removed_at": None,
                "issue": number, "reason": req["reason"], "ticket": req["ticket"],
                "category": req["category"], "source": req["source"],
                **({"directions": req["directions"]} if feed.get("targets") else {}),
            })
    update_ledger(store, record)

    if feed.get("targets"):
        sync_targets(store, feed, values)
        added, already = values, []
        labels = [t["label"] for t in feed["targets"] if t["id"] in req["directions"]]
        lines = [f"### Applied to the {feed['label']} feed", "",
                 f"- **Requested by:** @{login}",
                 f"- **Listed in:** {', '.join(labels)}",
                 f"- **Entries:** {len(values)}"]
    else:
        container, blob = feed_location(feed["id"])
        added, already = update_blob(
            store, container, blob,
            lambda text: (lambda r: (r[0], (r[1], r[2])))(feed_add(text, values)),
            "text/plain; charset=utf-8", must_exist=not feed.get("create_if_missing"))
        lines = [f"### Applied to the {feed['label']} feed", "",
                 f"- **Requested by:** @{login}",
                 f"- **Added:** {len(added)}"]
    if already:
        lines.append(f"- **Already present:** {len(already)}"
                     + (" (expiry extended)" if expires else ""))
    lines.append(f"- **Expires:** {expires.strftime('%Y-%m-%d %H:%M UTC')}" if expires
                 else "- **Expires:** never (permanent)")
    lines += ["", "```", *values, "```"]
    respond(number, "edl:applied", "\n".join(lines), "completed")
    print(f"Applied {len(added)} new, {len(already)} existing to {feed['id']}.")
    publish_state(store, policy)


def apply_edit(store, policy, number, login, req):
    feed, remove, add, reasons = req["feed"], req["remove"], req["add"], req["reasons"]
    now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
    expires = now + dt.timedelta(hours=policy.data["default_ttl_hours"]) if feed["ttl"] else None

    def entry(ip, reason, expires_at, **extra):
        return {"ip": ip, "feed": feed["id"], "added_by": login, "added_at": now.isoformat(),
                "expires_at": expires_at, "removed_at": None, "issue": number, "reason": reason,
                "ticket": "", "category": "other", "source": "other", **extra}

    members = target_members(store, feed)

    def record(ledger):
        active = [e for e in ledger["entries"] if e["feed"] == feed["id"] and not e.get("removed_at")]
        for e in active:
            if e["ip"] in remove:
                e["removed_at"], e["removed_by"] = now.isoformat(), login
        for ip, reason in reasons.items():
            hits = [e for e in active if e["ip"] == ip and not e.get("removed_at")]
            for e in hits:
                e["reason"], e["reason_edited_by"] = reason, login
            if not hits and ip not in remove:
                # A line added to the blob by hand: start tracking it, with no expiry.
                where = {"directions": [t for t in members if ip in members[t]]} if members else {}
                ledger["entries"].append(entry(ip, reason, None, adopted=True, **where))
        for ip, reason in add.items():
            ledger["entries"].append(entry(ip, reason, expires.isoformat() if expires else None))
    update_ledger(store, record)

    def change(text):
        text, removed = feed_remove(text, remove)
        text, added, already = feed_add(text, list(add))
        return text, (removed, added, already)
    if members:
        sync_targets(store, feed, remove)
        removed = [ip for ip in remove if any(ip in members[t] for t in members)]
        added, already = [], []
    else:
        container, blob = feed_location(feed["id"])
        removed, added, already = update_blob(store, container, blob, change, "text/plain; charset=utf-8",
                                              must_exist=not feed.get("create_if_missing"))

    lines = [f"### {feed['label']} feed edited", "", f"- **Edited by:** @{login}",
             f"- **Removed:** {len(removed)}", f"- **Added:** {len(added)}",
             f"- **Reasons changed:** {len(reasons)}"]
    if already:
        lines.append(f"- **Already present:** {len(already)}")
    if added and expires:
        lines.append(f"- **New rows expire:** {expires.strftime('%Y-%m-%d %H:%M UTC')}")
    for title, values in (("Removed", removed), ("Added", added)):
        if values:
            lines += ["", f"**{title}**", "", "```", *values, "```"]
    respond(number, "edl:edited", "\n".join(lines), "completed")
    print(f"Edited {feed['id']}: {len(removed)} removed, {len(added)} added, {len(reasons)} reasons changed.")


def build_state(store, policy):
    """What each feed blob holds right now, joined with the ledger's reason and expiry."""
    text, _ = store.read(*ledger_location())
    ledger = json.loads(text) if text and text.strip() else {"entries": []}
    latest = {}
    for e in ledger["entries"]:
        if e.get("removed_at"):
            continue
        key = (e["feed"], e["ip"])
        cur = latest.get(key)
        if cur is None:
            latest[key] = dict(e)
            continue
        # Newest request supplies the details; the entry lives until its furthest expiry.
        never = cur.get("expires_at") is None or e.get("expires_at") is None
        furthest = None if never else max(cur["expires_at"], e["expires_at"])
        latest[key] = {**e, "expires_at": furthest}
    feeds = {}
    for f in policy.data["feeds"]:
        members = target_members(store, f)
        if members:
            lines = [ip for t in members for ip in members[t]]
        else:
            lines = (store.read(*feed_location(f["id"]))[0] or "").splitlines()
        rows, seen = [], set()
        for line in lines:
            ip = canon_line(line)
            if not ip or ip in seen:
                continue
            seen.add(ip)
            e = latest.get((f["id"], ip), {})
            rows.append({"ip": ip, "reason": e.get("reason", ""), "added_by": e.get("added_by", ""),
                         "added_at": e.get("added_at"), "expires_at": e.get("expires_at"),
                         "issue": e.get("issue"), "tracked": bool(e),
                         **({"directions": [t for t in members if ip in members[t]]} if members else {})})
        feeds[f["id"]] = rows
    return {"version": 1, "generated_at": dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat(),
            "feeds": feeds}


def publish_state(store, policy):
    """Commit the snapshot the console's viewer reads. Never fails the run."""
    try:
        state = build_state(store, policy)
        path = f"/repos/{os.environ['GITHUB_REPOSITORY']}/contents/{STATE_PATH}"
        for _ in range(3):
            status, cur = gh("GET", f"{path}?ref={STATE_BRANCH}")
            sha = cur.get("sha") if status == 200 else None
            if sha and cur.get("content"):
                try:
                    if json.loads(base64.b64decode(cur["content"]))["feeds"] == state["feeds"]:
                        print("Feed snapshot unchanged.")
                        return
                except (ValueError, KeyError):
                    pass
            body = {"message": "Update feed snapshot", "branch": STATE_BRANCH,
                    "content": base64.b64encode((json.dumps(state, indent=1) + "\n").encode()).decode()}
            if sha:
                body["sha"] = sha
            status, _ = gh("PUT", path, body)
            if status in (200, 201):
                print("Feed snapshot published.")
                return
        print(f"::warning::Could not publish the feed snapshot to {STATE_BRANCH} (HTTP {status}).")
    except Exception as e:  # the feed write already succeeded; the viewer is just stale
        print(f"::warning::Could not publish the feed snapshot: {e}")


def prune(store, policy):
    """Remove entries past their expiry from every expiring feed. Returns {feed_id: [removed]}."""
    now = dt.datetime.now(dt.timezone.utc)
    expiring = [f["id"] for f in policy.data["feeds"] if f["ttl"]]

    def active_and_expired(ledger):
        active, expired = set(), []
        for e in ledger["entries"]:
            if e["feed"] not in expiring or e.get("removed_at") or not e.get("expires_at"):
                continue
            if dt.datetime.fromisoformat(e["expires_at"]) <= now:
                expired.append(e)
            else:
                active.add((e["feed"], e["ip"]))
        return active, expired

    touched = set()

    def mark(ledger):
        active, expired = active_and_expired(ledger)
        touched.update((e["feed"], e["ip"]) for e in expired)
        for e in expired:
            e["removed_at"] = now.replace(microsecond=0).isoformat()
        return sorted({(e["feed"], e["ip"]) for e in expired} - active)

    to_remove = update_ledger(store, mark)
    result = {}
    for feed_id in expiring:
        values = [ip for f, ip in to_remove if f == feed_id]
        # A feed with targets lives only in its target blobs; an expired entry may also have been
        # the only one asking for a target while another request still covers the indicator.
        if policy.feeds[feed_id].get("targets"):
            sync_targets(store, policy.feeds[feed_id], [ip for f, ip in touched if f == feed_id])
            if values:
                result[feed_id] = values
            continue
        if not values:
            continue
        container, blob = feed_location(feed_id)
        must_exist = not policy.feeds[feed_id].get("create_if_missing")
        removed = update_blob(store, container, blob, lambda t: feed_remove(t, values),
                              "text/plain; charset=utf-8", must_exist)
        # A request may have renewed one of these while we were removing it; put those back.
        renewed = update_ledger(store, lambda ledger: sorted(
            ip for f, ip in active_and_expired(ledger)[0] if f == feed_id and ip in values))
        if renewed:
            update_blob(store, container, blob, lambda t: (lambda r: (r[0], r[1]))(feed_add(t, renewed)),
                        "text/plain; charset=utf-8", must_exist)
        gone = [v for v in removed if v not in renewed]
        if gone:
            result[feed_id] = gone
    return result


def cmd_prune(policy):
    store = get_store()
    removed = prune(store, policy)
    if not removed:
        print("Nothing to prune.")
    for feed_id, values in removed.items():
        print(f"Pruned {len(values)} expired entr{'y' if len(values) == 1 else 'ies'} from {feed_id}.")
    publish_state(store, policy)


def cmd_fail(policy):
    number, _, body = load_issue()
    if policy.data["marker"] not in body:
        return
    run = f"{os.environ.get('GITHUB_SERVER_URL', 'https://github.com')}/{os.environ['GITHUB_REPOSITORY']}/actions/runs/{os.environ.get('GITHUB_RUN_ID', '')}"
    gh("POST", f"/repos/{os.environ['GITHUB_REPOSITORY']}/issues/{number}/comments",
       {"body": "### Request failed\n\nThe workflow hit an error before finishing, so the feed may not have "
                f"been updated. See {run}."})


def cmd_preflight(policy):
    """Report whether this runner's network can reach the storage account at all."""
    account, (container, blob) = os.environ["AZURE_STORAGE_ACCOUNT"], feed_location("temp")
    try:
        with urllib.request.urlopen(f"https://{account}.blob.core.windows.net/{container}/{blob}", timeout=20) as r:
            print(f"Storage reachable from this runner (HTTP {r.status}).")
    except urllib.error.HTTPError as e:
        print(f"::warning::Storage answered HTTP {e.code} to this runner. If the account only admits the organization's "
              "address space, this job must run on a self-hosted runner inside it.")
    except OSError as e:
        print(f"::warning::Storage not reachable from this runner: {e}")


def main():
    commands = {"check": cmd_check, "apply": cmd_apply, "prune": cmd_prune,
                "fail": cmd_fail, "preflight": cmd_preflight}
    if len(sys.argv) != 2 or sys.argv[1] not in commands:
        raise SystemExit(__doc__)
    commands[sys.argv[1]](Policy.load())


if __name__ == "__main__":
    main()
