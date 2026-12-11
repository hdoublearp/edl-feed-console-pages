"""Feeds the workflows keep up to date by themselves.

Two kinds, both written to the feed container as plain feed blobs:

  - imported feeds (the feed aggregator): a list published somewhere else, fetched
    again every so many hours and saved as <name>.txt;
  - ASN feeds (BGP ASN): the address blocks registered to the organization that holds
    an AS number, saved as as<number>.txt and rebuilt once a day.

ASN feeds come from the "delegated-extended" statistics files the five regional
internet registries publish every day (ARIN, RIPE NCC, APNIC, LACNIC, AFRINIC). Each
record carries an opaque ID for the organization holding it; an ASN feed is every
IPv4 and IPv6 block that shares the ID of the AS number's record. That is
registration data, not routing data: blocks the organization holds under another
registry account are missing, and so are blocks it announces but that are registered
to someone else.

This module does no storage and knows nothing about GitHub: edl.py keeps the settings
blob, calls the functions here to check a change or fetch a source, and writes the
results. Fetched text is untrusted: only lines that parse as an IP address or CIDR are
kept. The scheduled workflow runs hourly, so nothing here can be more frequent than
that.
"""
import collections
import datetime as dt
import hashlib
import ipaddress
import json
import os
import re
import socket
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

NAME_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,39}")
ASN_FILE_RE = re.compile(r"as\d+")
TIME_RE = re.compile(r"([01]\d|2[0-3]):[0-5]\d")
MIN_INTERVAL, MAX_INTERVAL = 60, 7 * 24 * 60          # minutes; the schedule is hourly
MAX_IMPORTS, MAX_ASNS = 50, 200
MAX_IMPORT_BYTES = 32 * 1024 * 1024
MAX_REGISTRY_BYTES = 256 * 1024 * 1024
MAX_ENTRIES = 500_000
TIMEOUT = 30
USER_AGENT = "edl-feed-console"
# One entry per registry: its own file first, then the copies other registries mirror,
# tried in that order when the one before cannot be reached.
REGISTRIES = [
    ("https://ftp.arin.net/pub/stats/arin/delegated-arin-extended-latest",
     "https://ftp.apnic.net/stats/arin/delegated-arin-extended-latest"),
    ("https://ftp.ripe.net/pub/stats/ripencc/delegated-ripencc-extended-latest",
     "https://ftp.apnic.net/stats/ripe-ncc/delegated-ripencc-extended-latest",
     "https://ftp.lacnic.net/pub/stats/ripencc/delegated-ripencc-extended-latest"),
    ("https://ftp.apnic.net/stats/apnic/delegated-apnic-extended-latest",
     "https://ftp.lacnic.net/pub/stats/apnic/delegated-apnic-extended-latest"),
    ("https://ftp.lacnic.net/pub/stats/lacnic/delegated-lacnic-extended-latest",
     "https://ftp.apnic.net/stats/lacnic/delegated-lacnic-extended-latest"),
    ("https://ftp.afrinic.net/pub/stats/afrinic/delegated-afrinic-extended-latest",
     "https://ftp.apnic.net/stats/afrinic/delegated-afrinic-extended-latest"),
]
OPS = ("import-add", "import-remove", "import-refresh", "asn-add", "asn-remove", "asn-refresh", "asn-time")


class SourceError(Exception):
    """A source was refused or could not be fetched; the message is shown to the user."""


# --------------------------------------------------------------------------- settings

def parse(text):
    try:
        cfg = json.loads(text) if text and text.strip() else {}
    except ValueError:
        cfg = {}
    if not isinstance(cfg, dict):
        cfg = {}
    cfg.setdefault("imports", [])
    cfg.setdefault("asns", [])
    cfg.setdefault("asn_time", "00:00")
    cfg.setdefault("asn_last_run", None)
    return cfg


def now_utc():
    return dt.datetime.now(dt.timezone.utc)


def stamp(when=None):
    return (when or now_utc()).astimezone(dt.timezone.utc).replace(microsecond=0).isoformat()


def when(text):
    try:
        return dt.datetime.fromisoformat(text) if text else None
    except (TypeError, ValueError):
        return None


def import_file(name):
    return name + ".txt"


def asn_file(asn):
    return f"as{asn}.txt"


def files(cfg):
    """Every feed blob name kept here."""
    return [import_file(i["name"]) for i in cfg["imports"]] + [asn_file(a["asn"]) for a in cfg["asns"]]


def listing(cfg):
    """The settings as the page shows them."""
    imports = []
    for i in cfg["imports"]:
        last = when(i.get("last_run"))
        imports.append({**i, "file": import_file(i["name"]), "busy": not last,
                        "next_run": stamp(last + dt.timedelta(minutes=i["interval"])) if last else None})
    asns = [{**a, "file": asn_file(a["asn"]), "busy": not a.get("last_run")} for a in cfg["asns"]]
    return {"imports": imports, "asns": asns, "asn_time": cfg["asn_time"], "asn_last_run": cfg["asn_last_run"],
            "asn_next_run": stamp(next_daily(cfg["asn_time"])),
            "limits": {"min_interval": MIN_INTERVAL, "max_interval": MAX_INTERVAL}}


# --------------------------------------------------------------------------- changes

def _label(value):
    if value in (None, ""):
        return ""
    if not isinstance(value, str) or len(value.strip()) > 80 or any(ord(c) < 32 for c in value):
        raise SourceError("The note must be at most 80 characters on one line.")
    return value.strip()


def check_url(url):
    if not isinstance(url, str) or not url.strip() or len(url) > 2000:
        raise SourceError("Give the feed's address (http:// or https://).")
    url = url.strip()
    try:
        parts = urllib.parse.urlsplit(url)
        host, _ = parts.hostname, parts.port
    except ValueError:
        raise SourceError("That is not a valid address.")
    if parts.scheme not in ("http", "https") or not host:
        raise SourceError("The address must start with http:// or https://.")
    if parts.username or parts.password:
        raise SourceError("Addresses with a user name or password in them are not accepted.")
    if any(ord(c) <= 32 for c in url):
        raise SourceError("That is not a valid address.")
    return url


def parse_asn(value):
    if isinstance(value, bool):
        raise SourceError("Give an AS number, such as AS64500.")
    if isinstance(value, int):
        n = value
    elif isinstance(value, str) and re.fullmatch(r"(as)?\s*\d{1,10}", value.strip().lower()):
        n = int(re.sub(r"\D", "", value))
    else:
        raise SourceError("Give an AS number, such as AS64500.")
    if not 1 <= n <= 4294967294:
        raise SourceError("AS numbers run from 1 to 4294967294.")
    return n


def clean(op, data):
    """Check one requested change without looking at the saved settings. Returns the
    cleaned values; duplicates and limits are checked when it is applied."""
    if op not in OPS or not isinstance(data, dict):
        raise SourceError("Unknown action.")
    if op.startswith("import-"):
        name = data.get("name")
        if not isinstance(name, str) or not NAME_RE.fullmatch(name.strip().lower()):
            raise SourceError("The name may use lower-case letters, digits and hyphens (at most 40), "
                              "and becomes the file name: my-feed is served as my-feed.txt.")
        name = name.strip().lower()
        if ASN_FILE_RE.fullmatch(name):
            raise SourceError("Names like as1000 are kept for BGP ASN feeds.")
        if op != "import-add":
            return {"name": name}
        interval = data.get("interval")
        if isinstance(interval, bool) or not isinstance(interval, int) or not MIN_INTERVAL <= interval <= MAX_INTERVAL:
            raise SourceError(f"The interval must be between {MIN_INTERVAL // 60} hour and 7 days.")
        return {"name": name, "url": check_url(data.get("url")), "interval": interval,
                "screen": data.get("screen") is not False, "label": _label(data.get("label"))}
    if op == "asn-add":
        return {"asn": parse_asn(data.get("asn")), "label": _label(data.get("label")), "screen": data.get("screen") is not False}
    if op == "asn-remove":
        return {"asn": parse_asn(data.get("asn"))}
    if op == "asn-time":
        value = data.get("time")
        if not isinstance(value, str) or not TIME_RE.fullmatch(value):
            raise SourceError("Give the time as HH:MM, for example 00:00.")
        return {"time": value}
    return {}


def apply(cfg, op, data, user, taken=()):
    """Apply a cleaned change to the settings in place. Returns a summary. `taken` is
    the names of the console's own feed blobs, which an import may not use."""
    if op == "import-add":
        name = data["name"]
        if import_file(name) in taken:
            raise SourceError(f"{import_file(name)} is already the name of one of the console's own feeds.")
        if any(i["name"] == name for i in cfg["imports"]):
            raise SourceError(f"There is already an imported feed called {name}.")
        if len(cfg["imports"]) >= MAX_IMPORTS:
            raise SourceError(f"At most {MAX_IMPORTS} feeds can be imported.")
        cfg["imports"].append({**data, "added_by": user, "added_at": stamp(), "last_run": None, "last_ok": None,
                               "count": 0, "skipped": {}, "error": ""})
        return {"file": import_file(name), "url": data["url"], "interval": data["interval"], "screen": data["screen"]}
    if op in ("import-remove", "import-refresh"):
        name = data["name"]
        if not any(i["name"] == name for i in cfg["imports"]):
            raise SourceError("There is no imported feed with that name.")
        if op == "import-remove":
            cfg["imports"] = [i for i in cfg["imports"] if i["name"] != name]
        return {"file": import_file(name)}
    if op == "asn-add":
        asn = data["asn"]
        if any(a["asn"] == asn for a in cfg["asns"]):
            raise SourceError(f"There is already a feed for AS{asn}.")
        if len(cfg["asns"]) >= MAX_ASNS:
            raise SourceError(f"At most {MAX_ASNS} AS numbers can be followed.")
        cfg["asns"].append({**data, "added_by": user, "added_at": stamp(), "last_run": None, "last_ok": None,
                            "count": 0, "skipped": {}, "error": "", "registry": ""})
        return {"file": asn_file(asn), "asn": asn, "screen": data["screen"]}
    if op == "asn-remove":
        asn = data["asn"]
        if not any(a["asn"] == asn for a in cfg["asns"]):
            raise SourceError("There is no feed for that AS number.")
        cfg["asns"] = [a for a in cfg["asns"] if a["asn"] != asn]
        return {"file": asn_file(asn), "asn": asn}
    if op == "asn-time":
        cfg["asn_time"] = data["time"]
        return {"time": data["time"]}
    return {}       # asn-refresh changes nothing in the settings


# --------------------------------------------------------------------------- fetching

def allow_local():
    return os.environ.get("EDL_SOURCES_ALLOW_LOCAL") == "1"


def check_destination(url):
    """Refuse addresses on the runner itself and link-local ones (cloud metadata
    services live there), so the fetcher cannot be pointed at services only the runner
    can reach. Private networks are allowed: a self-hosted runner may import an
    internal feed."""
    parts = urllib.parse.urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise SourceError("Only http:// and https:// addresses can be fetched.")
    if allow_local():
        return
    try:
        infos = socket.getaddrinfo(parts.hostname, parts.port or (443 if parts.scheme == "https" else 80),
                                   type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError) as e:
        raise SourceError(f"Could not find {parts.hostname}: {e}")
    for info in infos:
        ip = ipaddress.ip_address(info[4][0].split("%", 1)[0])
        ip = getattr(ip, "ipv4_mapped", None) or ip
        if ip.is_loopback or ip.is_link_local or ip.is_unspecified or ip.is_multicast:
            raise SourceError(f"{parts.hostname} is an address on the runner itself or a link-local one; those are not fetched.")


class _Redirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        check_destination(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def http_get(url, limit, dest=None):
    """Fetch url. Returns the text, or with dest writes the body to that path. Tests replace this."""
    check_destination(url)
    opener = urllib.request.build_opener(_Redirects)
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "text/plain, */*"})
    try:
        with opener.open(req, timeout=TIMEOUT) as res:
            out = open(dest, "wb") if dest else None
            chunks, total = [], 0
            try:
                while True:
                    chunk = res.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > limit:
                        raise SourceError(f"The file is larger than {limit // (1024 * 1024)} MB.")
                    out.write(chunk) if out else chunks.append(chunk)
            finally:
                if out:
                    out.close()
    except urllib.error.HTTPError as e:
        raise SourceError(f"The server answered HTTP {e.code}.")
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise SourceError(f"Could not fetch it: {getattr(e, 'reason', e)}")
    return None if dest else b"".join(chunks).decode("utf-8", "replace")


# --------------------------------------------------------------------------- screening

def canonical(net):
    return str(net.network_address) if net.prefixlen == net.max_prefixlen else str(net)


def screen(net, policy):
    """Why an entry is left out of a feed kept here, or None. Unlike a block request
    there is no limit on how broad a range may be: registry blocks and published lists
    are routinely wider than a person should type in. What still applies is the
    never-block list, and the IPv6 switch."""
    if net.version == 6 and not policy.data.get("allow_ipv6", False):
        return "ipv6_disabled"
    for pnet, _ in policy.protected:
        if pnet.version == net.version and pnet.overlaps(net):
            return "protected"
    return None


def parse_feed(text, policy, screened):
    """(entries, skipped counts) from a published list: one address, CIDR or a-b range
    per line, anything after it ignored, # ; and // comments ignored."""
    out, seen, skipped = [], set(), collections.Counter()
    for line in text.splitlines():
        s = line.strip().lstrip("﻿")
        if not s or s[0] in "#;" or s.startswith("//"):
            continue
        token = re.split(r"[\s,;#|]", s, 1)[0].strip("\"'")
        try:
            if "-" in token:
                a, b = (ipaddress.ip_address(p) for p in token.split("-", 1))
                nets = list(ipaddress.summarize_address_range(a, b))
                if len(nets) > 64:
                    raise ValueError("range does not fit a few CIDRs")
            else:
                nets = [ipaddress.ip_network(token, strict=False)]
        except (ValueError, TypeError):
            skipped["syntax"] += 1
            continue
        for net in nets:
            why = screen(net, policy) if screened else None
            if why:
                skipped[why] += 1
                continue
            value = canonical(net)
            if value in seen:
                continue
            if len(out) >= MAX_ENTRIES:
                skipped["too_many"] += 1
                continue
            seen.add(value)
            out.append(value)
    return out, dict(skipped)


def fetch_import(imp, policy):
    """Fetch one imported feed. Returns (entries, result): entries is None when the
    previous blob must be kept; result is what to record on the source."""
    result = {"last_run": stamp(), "error": ""}
    try:
        text = http_get(imp["url"], MAX_IMPORT_BYTES)
        entries, skipped = parse_feed(text, policy, imp.get("screen", True))
        if not entries and skipped.get("syntax"):
            raise SourceError("Nothing in the answer looks like an IP address or CIDR; the previous list was kept.")
        result.update(last_ok=result["last_run"], count=len(entries), skipped=skipped)
        return entries, result
    except SourceError as e:
        result["error"] = str(e)
    except Exception as e:  # never let one source stop the others
        result["error"] = f"{type(e).__name__}: {str(e)[:200]}"
    return None, result


# --------------------------------------------------------------------------- ASN feeds

def registries():
    """[[address, mirror, ...], ...]. EDL_ASN_REGISTRIES replaces the built-in list:
    entries separated by commas, an entry's mirrors by |."""
    custom = [[u.strip() for u in entry.split("|") if u.strip()]
              for entry in os.environ.get("EDL_ASN_REGISTRIES", "").split(",") if entry.strip()]
    return custom or [list(r) for r in REGISTRIES]


def read_registry(path, wanted):
    """{asn: (registry, [networks])} for the wanted AS numbers found in one
    delegated-extended file. Two passes: the AS records give the organization IDs,
    then every address block with one of those IDs is collected."""
    ids = {}
    with open(path, encoding="ascii", errors="replace") as f:
        for line in f:
            p = line.rstrip("\n").split("|")
            if len(p) < 8 or p[2] != "asn" or p[6] not in ("allocated", "assigned"):
                continue
            try:
                start, count = int(p[3]), int(p[4])
            except ValueError:
                continue
            hits = [start] if count == 1 else [a for a in wanted if start <= a < start + count]
            for asn in hits:
                if asn in wanted:
                    ids.setdefault((p[0], p[7]), set()).add(asn)
    found = {asn: (key[0], []) for key, asns in ids.items() for asn in asns}
    if not ids:
        return found
    with open(path, encoding="ascii", errors="replace") as f:
        for line in f:
            p = line.rstrip("\n").split("|")
            if len(p) < 8 or p[2] not in ("ipv4", "ipv6") or p[6] not in ("allocated", "assigned"):
                continue
            asns = ids.get((p[0], p[7]))
            if not asns:
                continue
            try:
                if p[2] == "ipv4":   # start address and a count of addresses, not always one CIDR
                    first = ipaddress.IPv4Address(p[3])
                    nets = list(ipaddress.summarize_address_range(first, first + int(p[4]) - 1))
                else:                # start address and a prefix length
                    nets = [ipaddress.ip_network(f"{p[3]}/{int(p[4])}", strict=False)]
            except ValueError:
                continue
            for asn in asns:
                found[asn][1].extend(nets)
    return found


def _registry_file(urls, folder):
    """Download one registry's file into folder, trying its mirrors in turn.
    Returns (path or None, error text)."""
    tail = re.sub(r"[^a-z0-9.-]", "_", urllib.parse.urlsplit(urls[0]).path.rsplit("/", 1)[-1].lower())[:60] or "registry"
    path = Path(folder) / f"{hashlib.sha1(urls[0].encode()).hexdigest()[:8]}-{tail}"
    problems = []
    for url in urls:
        try:
            http_get(url, MAX_REGISTRY_BYTES, path)
            with open(path, "rb") as f:
                if b"|" not in f.read(4096):
                    raise SourceError("The file is not in the registries' delegated-extended format.")
            return path, ""
        except SourceError as e:
            problems.append(f"{urllib.parse.urlsplit(url).hostname}: {e}")
    if path.exists():
        path.unlink()
    return None, "; ".join(problems)


def build_asns(asns, policy, folder):
    """Build the given ASN feeds from freshly downloaded registry files.
    Returns {asn: (entries, result)}; entries is None when the previous blob must be kept."""
    wanted = {a["asn"] for a in asns}
    ran, found, problems = stamp(), {}, []
    if wanted:
        for urls in registries():
            path, problem = _registry_file(urls, folder)
            if problem:
                problems.append(problem)
            if path is None:
                continue
            try:
                found.update(read_registry(path, wanted - set(found)))
            except OSError as e:
                problems.append(f"{path.name}: {e}")
            finally:
                path.unlink()       # tens of megabytes each; the runner needs none of them again
    out = {}
    for a in asns:
        asn, res = a["asn"], {"last_run": ran, "error": ""}
        if asn in found:
            registry, nets = found[asn]
            skipped, entries = collections.Counter(), []
            for net in sorted(set(nets), key=lambda n: (n.version, n.network_address, n.prefixlen)):
                why = screen(net, policy) if a.get("screen", True) else None
                if why:
                    skipped[why] += 1
                else:
                    entries.append(canonical(net))
            res.update(last_ok=ran, count=len(entries), skipped=dict(skipped), registry=registry)
            out[asn] = (entries, res)
        elif problems:
            res["error"] = "Not updated; the previous list was kept. " + "; ".join(problems)
            out[asn] = (None, res)
        else:
            res.update(count=0, skipped={}, registry="",
                       error="No registry lists this AS number as allocated or assigned; the feed is empty.")
            out[asn] = ([], res)
    return out


# --------------------------------------------------------------------------- what is due

def last_daily(at, now=None):
    """The most recent moment the daily time (HH:MM, UTC) came round."""
    now = now or now_utc()
    h, m = (int(x) for x in at.split(":"))
    due = now.replace(hour=h, minute=m, second=0, microsecond=0)
    return due if due <= now else due - dt.timedelta(days=1)


def next_daily(at, now=None):
    return last_daily(at, now) + dt.timedelta(days=1)


def imports_due(cfg, now=None):
    """Names of imported feeds whose interval has passed. A scheduled run that starts
    a few minutes early still counts, so an hourly feed is not skipped every other hour."""
    now = now or now_utc()
    slack = dt.timedelta(minutes=10)
    out = []
    for imp in cfg["imports"]:
        last = when(imp.get("last_run"))
        if not last or now - last >= dt.timedelta(minutes=imp["interval"]) - slack:
            out.append(imp["name"])
    return out


def asns_due(cfg, now=None):
    """(AS numbers to rebuild, whether this is the daily rebuild)."""
    if not cfg["asns"]:
        return [], False
    last = when(cfg.get("asn_last_run"))
    if not last or last < last_daily(cfg["asn_time"], now or now_utc()):
        return [a["asn"] for a in cfg["asns"]], True
    return [a["asn"] for a in cfg["asns"] if not a.get("last_run")], False
