"""python3 tests/test_features.py  -- the policy editor, imported feeds, ASN feeds and the
snapshot the overview reads, run end to end against local directories. Nothing here touches
the network: storage is a directory, the repository is a directory, and fetching is faked."""
import contextlib
import datetime as dt
import importlib.util
import io
import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("edl", ROOT / ".github" / "edl" / "edl.py")
edl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(edl)
src = edl.src
failures = 0


def check(name, cond):
    global failures
    if not cond:
        failures += 1
        print("FAIL", name)


WEB = {}          # address -> text, or an Exception to raise


def fake_get(url, limit, dest=None):
    body = WEB.get(url)
    if body is None:
        raise src.SourceError("The server answered HTTP 404.")
    if isinstance(body, Exception):
        raise body
    if dest:
        Path(dest).write_text(body)
        return None
    return body


src.http_get = fake_get


def run(cmd, tmp, login, request, perm=None):
    """Run one command as the workflow would; returns (check output, what was printed)."""
    policy = edl.Policy.load()
    body = policy.data["marker"] + "\n```json\n" + json.dumps(request) + "\n```\n"
    event = tmp / "event.json"
    event.write_text(json.dumps({"issue": {"number": 7, "user": {"login": login}, "body": body}}))
    out = tmp / "out.txt"
    out.write_text("")
    os.environ.update(GITHUB_EVENT_PATH=str(event), GITHUB_OUTPUT=str(out), GITHUB_REPOSITORY="o/r",
                      EDL_DRY_RUN="1", EDL_LOCAL_DIR=str(tmp / "store"), EDL_REPO_DIR=str(tmp / "repo"),
                      EDL_CONTAINER="edl", EDL_BLOB_TEMP="temp.txt", EDL_BLOB_PERM="perm.txt",
                      EDL_BLOB_ISOLATION_INBOUND="isolationinbound.txt", EDL_BLOB_ISOLATION_OUTBOUND="isolationoutbound.txt",
                      EDL_ASN_REGISTRIES="https://registry.example/one,https://registry.example/two|https://mirror.example/two")
    os.environ["EDL_TEST_PERMISSION"] = perm or {"alice": "write", "carol": "admin"}.get(login, "none")
    said = io.StringIO()
    with contextlib.redirect_stdout(said):
        if cmd == "prune":
            edl.cmd_prune(policy)
        else:
            getattr(edl, "cmd_" + cmd)(policy)
    return out.read_text().strip(), said.getvalue()


def label(said):
    for line in said.splitlines():
        if "/labels " in line:
            return json.loads(line.split("/labels ", 1)[1])["labels"][0]
    return None


with tempfile.TemporaryDirectory() as d:
    tmp = Path(d)
    store = tmp / "store" / "edl"
    store.mkdir(parents=True)
    (store / "temp.txt").write_text("45.155.205.233\n")
    (store / "perm.txt").write_text("")
    repo = tmp / "repo"
    saved = repo / "_default" / "docs" / "policy.json"
    state_dir = repo / "edl-state"
    os.environ["EDL_REPO_DIR"] = str(repo)
    shipped = json.loads((ROOT / "docs" / "policy.json").read_text())
    state = lambda: json.loads((state_dir / "state.json").read_text())

    # The checker: an option's name and help text can change; which lists a feed has cannot.
    _sent = json.loads(json.dumps(shipped))
    for _f in _sent["feeds"]:
        if _f.get("targets"):
            _f["targets"] = [{**t, "label": "Keep basics", "help": " Web and DNS stay open. ", "optional": False} if t.get("optional")
                             else {**t, "label": "Sideways"} for t in _f["targets"]] + [{"id": "extra", "label": "Extra", "optional": True}]
    _t = {t["id"]: t for t in next(f for f in edl.policy_edit.check(_sent, shipped, edl.Policy)["feeds"] if f["id"] == "isolation")["targets"]}
    check("policy: an option's name and help text can change, nothing else about a feed's lists",
          list(_t) == ["inbound", "outbound", "appexception"] and _t["inbound"]["label"] == "Inbound"
          and _t["appexception"] == {"id": "appexception", "label": "Keep basics", "optional": True, "help": "Web and DNS stay open."})

    # The checker and the one-time override list.
    def _with_override(ranges, exempt=None):
        sent = json.loads(json.dumps(shipped))
        for f in sent["feeds"]:
            if f["id"] == "isolation":
                f["override"] = ranges
                if exempt is not None:
                    f["exempt"] = exempt
        try:
            return {f["id"]: f.get("override") for f in edl.policy_edit.check(sent, shipped, edl.Policy)["feeds"]}
        except edl.policy_edit.PolicyError as e:
            return str(e)
    check("policy: the override list is kept for every feed, even empty",
          _with_override(["192.168.0.0/16"]) == {"temp": [], "perm": [], "perimeter": [], "isolation": ["192.168.0.0/16"]}
          and _with_override([])["isolation"] == [])
    check("policy: an overridable range must be on the never-block list", "not on the never-block list" in _with_override(["45.0.0.0/24"]))
    check("policy: a range cannot be both allowed and overridable", "cannot also need an override" in _with_override(["10.0.0.0/8"], exempt=["10.0.0.0/8"]))

    # ---------------------------------------------------------------- policy editor
    # A save is a pull request from a branch in this repository that changes docs/policy.json
    # only. Here a commit is a directory under the repository directory, named like its branch.
    v0 = shipped["version"]
    saved.parent.mkdir(parents=True, exist_ok=True)
    saved.write_text(json.dumps(shipped, indent=1) + "\n")
    edited = json.loads(json.dumps(shipped))
    edited["protected"].append({"group": "Partners", "cidr": "192.0.2.77", "label": " Partner VPN "})
    edited["max_entries"] = 123
    edited["feeds"] = edited["feeds"][:1]        # which feeds exist is not the editor's to change
    edited["version"] = v0 + 1
    edited["updated_by"] = "someone-else"        # the workflow records who opened the pull request

    def policy_pr(login, files, branch="edl-policy/v-test", perm=None, fork=False, base="main"):
        """Open a pull request whose branch holds these files; returns (what was printed, what was done)."""
        head = repo / branch
        if head.exists():
            import shutil
            shutil.rmtree(head)
        for path, text in files.items():
            (head / path).parent.mkdir(parents=True, exist_ok=True)
            (head / path).write_text(text if isinstance(text, str) else json.dumps(text))
        event = tmp / "event.json"
        event.write_text(json.dumps({"repository": {"default_branch": "main"}, "pull_request": {
            "number": 12, "user": {"login": login}, "base": {"ref": base},
            "head": {"ref": branch, "sha": branch, "repo": {"full_name": "stranger/r" if fork else "o/r"}}}}))
        os.environ.update(GITHUB_EVENT_PATH=str(event), GITHUB_REPOSITORY="o/r", EDL_DRY_RUN="1", EDL_REPO_DIR=str(repo))
        os.environ["EDL_TEST_PERMISSION"] = perm or {"alice": "write", "carol": "admin"}.get(login, "none")
        del edl.pr_log[:]
        said = io.StringIO()
        with contextlib.redirect_stdout(said):
            edl.cmd_policy_pr(edl.Policy.load())
        return said.getvalue(), list(edl.pr_log)

    live = lambda: json.loads(saved.read_text())
    refused = lambda log: [e[0] for e in log] == ["closed"]
    rules = json.loads(edl.ACCESS_PATH.read_text())
    check("shipped access rules: no policy entry, sources need write", "policy" not in rules and rules["sources"] == {"min_permission": "write"})
    check("a request issue can no longer change the policy",
          run("check", tmp, "carol", {"v": 1, "action": "policy", "base_version": v0, "policy": edited})[0] == "proceed=false")

    said, log = policy_pr("alice", {"docs/policy.json": edited}, branch="feature/x")
    check("other pull requests are left alone", log == [] and "ignoring" in said)
    said, log = policy_pr("mallory", {"docs/policy.json": edited}, fork=True, perm="admin")
    check("pull request from a fork refused", refused(log) and "branch in this repository" in log[0][2] and "git/refs" not in said)
    check("pull request without write access refused", refused(policy_pr("mallory", {"docs/policy.json": edited}, perm="read")[1]))
    check("pull request to another branch refused", refused(policy_pr("alice", {"docs/policy.json": edited}, base="dev")[1]))
    said, log = policy_pr("alice", {"docs/policy.json": edited, ".github/workflows/x.yml": "on: push\n"})
    check("pull request touching another file refused", refused(log) and ".github/workflows/x.yml" in log[0][2])
    check("pull request touching only another file refused", refused(policy_pr("alice", {"docs/app.js": "x"})[1]))
    check("pull request with no change refused", refused(policy_pr("alice", {"docs/policy.json": saved.read_text()})[1]))
    check("not JSON refused", refused(policy_pr("alice", {"docs/policy.json": "{nope"})[1]))
    check("wrong version refused", refused(policy_pr("alice", {"docs/policy.json": {**edited, "version": v0 + 5}})[1])
          and refused(policy_pr("alice", {"docs/policy.json": {**edited, "version": v0}})[1]))
    bad = json.loads(json.dumps(edited))
    bad["protected"][0]["cidr"] = "not-an-address"
    said, log = policy_pr("alice", {"docs/policy.json": bad})
    check("invalid range refused with the reason", refused(log) and "not-an-address" in log[0][2])
    off = tmp / "access.json"
    off.write_text(json.dumps({**rules, "policy": {"enabled": False}}))
    shipped_access, edl.ACCESS_PATH = edl.ACCESS_PATH, off
    check("editor switched off refuses everyone", refused(policy_pr("carol", {"docs/policy.json": edited})[1]))
    edl.ACCESS_PATH = shipped_access
    check("refusals changed nothing", live() == shipped and not (state_dir / "policy-history").exists())
    check("a refused pull request is closed and its branch removed", "PATCH /repos/o/r/pulls/12" in said and "DELETE /repos/o/r/git/refs/heads/edl-policy/v-test" in said)

    said, log = policy_pr("alice", {"docs/policy.json": edited})
    new = live()
    check("a writer's valid pull request is merged", [e[0] for e in log] == ["merged", "done"] and "PATCH /repos/o/r/pulls/12" not in said)
    check("the merged branch is removed", "DELETE /repos/o/r/git/refs/heads/edl-policy/v-test" in said)
    check("save bumps the version and records who opened it", new.get("version") == v0 + 1 and new.get("updated_by") == "alice")
    check("what is merged is the checked form", saved.read_text() == edl.policy_text(new) and new["protected"][-1]["label"] == "Partner VPN")
    check("save keeps the edit", new.get("max_entries") == 123 and any(p["cidr"] == "192.0.2.77" for p in new.get("protected", [])))
    check("save cannot drop feeds", [f["id"] for f in new.get("feeds", [])] == [f["id"] for f in shipped["feeds"]])
    check("save keeps what the editor does not offer", new.get("repo") == shipped["repo"] and new.get("marker") == shipped["marker"])
    index = json.loads((state_dir / "policy-history" / "index.json").read_text())
    check("history lists both versions, newest first", [r["version"] for r in index] == [v0 + 1, v0])
    kept = json.loads((state_dir / "policy-history" / f"v{v0:06d}.json").read_text())
    check("history keeps the replaced version whole", kept["policy"] == shipped)
    kept = json.loads((state_dir / "policy-history" / f"v{v0 + 1:06d}.json").read_text())
    check("history keeps the new version with its author", kept["policy"] == new and kept["saved_by"] == "alice")

    check("new version is what requests are checked against",
          run("check", tmp, "alice", {"v": 1, "feed": "temp", "ttl_hours": 24, "category": "c2", "source": "siem", "ticket": "",
                                      "reason": "test", "entries": ["192.0.2.77"]})[0] == "proceed=false")
    check("a second save from the old version is refused", refused(policy_pr("carol", {"docs/policy.json": edited})[1]) and live()["version"] == v0 + 1)

    # The branch moving between the check and the merge: the stored-form commit fails, nothing merges.
    real_commit = edl.pr_commit
    edl.pr_commit = lambda *a: None
    check("a branch that moves while being checked is refused",
          refused(policy_pr("alice", {"docs/policy.json": {**edited, "version": v0 + 2}})[1]) and live()["version"] == v0 + 1)
    edl.pr_commit = real_commit
    real_merge = edl.pr_merge
    edl.pr_merge = lambda *a: False
    check("a merge the repository refuses closes the pull request", refused(policy_pr("alice", {"docs/policy.json": {**edited, "version": v0 + 2}})[1]))
    edl.pr_merge = real_merge

    said, log = policy_pr("carol", {"docs/policy.json": edl.policy_text({**shipped, "version": v0 + 2, "updated_by": "carol", "updated_at": "2026-01-02T03:04:05Z"})})
    now = live()
    check("restoring an old version makes a new one", now["version"] == v0 + 2 and now["max_entries"] == shipped["max_entries"]
          and len(now["protected"]) == len(shipped["protected"]) and now["updated_at"] == "2026-01-02T03:04:05Z")

    # ---------------------------------------------------------------- imported feeds
    WEB["https://feeds.example/bad.txt"] = "# comment\n45.9.148.3\n45.9.148.3\n198.18.1.1\n10.0.0.0/8\n45.155.206.0/24 ; note\nnot an ip\n"
    add = {"v": 1, "action": "source", "op": "import-add", "name": "threat-one", "url": "https://feeds.example/bad.txt",
           "interval": 60, "label": "Test feed", "screen": True}
    check("reader may not import", run("check", tmp, "mallory", add, perm="read")[0] == "proceed=false")
    check("writer may import", run("check", tmp, "alice", add)[0] == "proceed=true")
    for name, change in (("bad name", {"name": "Bad Name!"}), ("asn-like name", {"name": "as1000"}),
                         ("short interval", {"interval": 5}), ("ftp address", {"url": "ftp://feeds.example/x"}),
                         ("credentials in address", {"url": "https://u:p@feeds.example/x"}), ("unknown op", {"op": "import-explode"})):
        check(f"import refused: {name}", run("check", tmp, "alice", {**add, **change})[0] == "proceed=false")
    check("own feed name refused", label(run("apply", tmp, "alice", {**add, "name": "temp"})[1]) == "edl:rejected")

    _, said = run("apply", tmp, "alice", add)
    feed = store / "threat-one.txt"
    check("import is labelled applied", label(said) == "edl:applied")
    check("import fetched at once, screened and de-duplicated",
          feed.exists() and feed.read_text() == "45.9.148.3\n45.155.206.0/24\n")
    cfg = json.loads((store / "edl-sources.json").read_text())
    check("import recorded", cfg["imports"][0]["count"] == 2 and cfg["imports"][0]["added_by"] == "alice"
          and sum(cfg["imports"][0]["skipped"].values()) >= 3)
    check("duplicate import refused", label(run("apply", tmp, "alice", add)[1]) == "edl:rejected")
    snap = state()
    row = next(f for f in snap["files"] if f["file"] == "threat-one.txt")
    check("snapshot lists the imported feed", row["kind"] == "imported" and row["entries"] == 2)
    check("snapshot lists the console's feeds",
          next(f for f in snap["files"] if f["file"] == "temp.txt")["kind"] == "console" and len([f for f in snap["files"] if f["kind"] == "console"]) == 6)
    check("snapshot carries the source settings", snap["sources"]["imports"][0]["name"] == "threat-one" and snap["sources"]["asn_time"] == "00:00")

    # Not due yet: the hourly run leaves it alone. Due: it is fetched again.
    WEB["https://feeds.example/bad.txt"] = "45.9.148.9\n"
    run("prune", tmp, "", {})
    check("not fetched before its interval", feed.read_text() == "45.9.148.3\n45.155.206.0/24\n")
    cfg = json.loads((store / "edl-sources.json").read_text())
    cfg["imports"][0]["last_run"] = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=55)).isoformat()
    (store / "edl-sources.json").write_text(json.dumps(cfg))
    run("prune", tmp, "", {})
    check("fetched by the scheduled run once due", feed.read_text() == "45.9.148.9\n")
    check("snapshot follows", next(f for f in state()["files"] if f["file"] == "threat-one.txt")["entries"] == 1)

    # A failing source keeps its last good list and records why.
    WEB["https://feeds.example/bad.txt"] = src.SourceError("The server answered HTTP 503.")
    _, said = run("apply", tmp, "alice", {"v": 1, "action": "source", "op": "import-refresh", "name": "threat-one"})
    cfg = json.loads((store / "edl-sources.json").read_text())
    check("failed fetch keeps the list", feed.read_text() == "45.9.148.9\n" and "503" in cfg["imports"][0]["error"])
    WEB["https://feeds.example/bad.txt"] = "<html>nothing here</html>\n"
    run("apply", tmp, "alice", {"v": 1, "action": "source", "op": "import-refresh", "name": "threat-one"})
    check("an answer with no addresses keeps the list", feed.read_text() == "45.9.148.9\n")
    check("refresh of an unknown feed refused",
          label(run("apply", tmp, "alice", {"v": 1, "action": "source", "op": "import-refresh", "name": "nope"})[1]) == "edl:rejected")

    # ---------------------------------------------------------------- ASN feeds
    WEB["https://registry.example/one"] = (
        "2|arin|20260101|5|19700101|20260101|+0000\n"
        "arin|US|asn|64500|1|20200101|assigned|ORG-A\n"
        "arin|US|ipv4|45.140.0.0|768|20200101|assigned|ORG-A\n"
        "arin|US|ipv4|198.18.0.0|256|20200101|assigned|ORG-A\n"
        "arin|US|ipv6|2a0e:b107::|32|20200101|allocated|ORG-A\n"
        "arin|US|ipv4|45.150.0.0|256|20200101|assigned|ORG-B\n"
        "arin|US|ipv4|45.160.0.0|256|20200101|reserved|ORG-A\n")
    WEB["https://mirror.example/two"] = (
        "ripencc|NL|asn|64510|4|20200101|allocated|ORG-R\n"
        "ripencc|NL|ipv4|45.170.0.0|256|20200101|allocated|ORG-R\n")
    asn = {"v": 1, "action": "source", "op": "asn-add", "asn": "AS64500", "label": "Example network"}
    check("bad AS number refused", run("check", tmp, "alice", {**asn, "asn": "ASabc"})[0] == "proceed=false")
    check("AS number out of range refused", run("check", tmp, "alice", {**asn, "asn": 4294967295})[0] == "proceed=false")
    _, said = run("apply", tmp, "alice", asn)
    built = store / "as64500.txt"
    check("ASN feed is labelled applied", label(said) == "edl:applied")
    check("ASN feed built from the organization's blocks, screened",
          built.exists() and built.read_text() == "45.140.0.0/23\n45.140.2.0/24\n2a0e:b107::/32\n")
    run("apply", tmp, "alice", {**asn, "asn": 64512})
    check("AS number inside a block of several is found through a mirror", (store / "as64512.txt").read_text() == "45.170.0.0/24\n")
    _, said = run("apply", tmp, "alice", {**asn, "asn": 65000})
    cfg = json.loads((store / "edl-sources.json").read_text())
    check("unknown AS number gives an empty feed and says why",
          (store / "as65000.txt").read_text() == "" and "No registry" in next(a for a in cfg["asns"] if a["asn"] == 65000)["error"])
    check("duplicate AS number refused", label(run("apply", tmp, "alice", asn)[1]) == "edl:rejected")

    _, said = run("apply", tmp, "alice", {"v": 1, "action": "source", "op": "asn-time", "time": "03:30"})
    check("daily time saved", json.loads((store / "edl-sources.json").read_text())["asn_time"] == "03:30" and label(said) == "edl:applied")
    check("bad daily time refused", run("check", tmp, "alice", {"v": 1, "action": "source", "op": "asn-time", "time": "25:00"})[0] == "proceed=false")

    # The daily rebuild: runs once after the time has come round, not again the same day.
    WEB["https://registry.example/one"] += "arin|US|ipv4|45.141.0.0|256|20200101|assigned|ORG-A\n"
    cfg = json.loads((store / "edl-sources.json").read_text())
    cfg["asn_last_run"] = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=2)).isoformat()
    (store / "edl-sources.json").write_text(json.dumps(cfg))
    run("prune", tmp, "", {})
    check("daily rebuild picks up new blocks", "45.141.0.0/24" in built.read_text())
    WEB["https://registry.example/one"] += "arin|US|ipv4|45.142.0.0|256|20200101|assigned|ORG-A\n"
    run("prune", tmp, "", {})
    check("no second rebuild the same day", "45.142.0.0/24" not in built.read_text())
    _, said = run("apply", tmp, "alice", {"v": 1, "action": "source", "op": "asn-refresh"})
    check("rebuild on request", "45.142.0.0/24" in built.read_text() and label(said) == "edl:applied")

    # All registries unreachable: lists are kept.
    kept_web, before = dict(WEB), built.read_text()
    for k in list(WEB):
        if "registry" in k or "mirror" in k:
            del WEB[k]
    run("apply", tmp, "alice", {"v": 1, "action": "source", "op": "asn-refresh"})
    cfg = json.loads((store / "edl-sources.json").read_text())
    check("unreachable registries keep the lists", built.read_text() == before and "Not updated" in cfg["asns"][0]["error"])
    WEB.update(kept_web)

    snap = state()
    check("snapshot lists ASN feeds", [f["file"] for f in snap["files"] if f["kind"] == "asn"] == ["as64500.txt", "as64512.txt", "as65000.txt"])
    check("snapshot has a trend per feed", set(snap["trends"]) >= {"temp.txt", "threat-one.txt", "as64500.txt"}
          and snap["trends"]["threat-one.txt"][-1] == 1 and snap["trends"]["as64500.txt"][0] is None)

    # ---------------------------------------------------------------- removal
    _, said = run("apply", tmp, "alice", {"v": 1, "action": "source", "op": "asn-remove", "asn": 64512})
    check("ASN feed removed with its blob", not (store / "as64512.txt").exists() and label(said) == "edl:applied")
    run("apply", tmp, "alice", {"v": 1, "action": "source", "op": "import-remove", "name": "threat-one"})
    check("imported feed removed with its blob", not feed.exists())
    check("console feeds are not touched", (store / "temp.txt").read_text() == "45.155.205.233\n")
    check("snapshot drops removed feeds", not [f for f in state()["files"] if f["file"] in ("as64512.txt", "threat-one.txt")])

    # ---------------------------------------------------------------- stored metrics
    samples = lambda: json.loads((store / "edl-metrics.json").read_text())["samples"]
    n = len(samples())
    run("prune", tmp, "", {})
    check("no new sample when nothing changed", len(samples()) == n)
    raw = json.loads((store / "edl-metrics.json").read_text())
    raw["samples"][-1][0] -= 7 * 3600
    (store / "edl-metrics.json").write_text(json.dumps(raw))
    run("prune", tmp, "", {})
    check("a sample is stored after six quiet hours", len(samples()) == n + 1)
    raw = {"samples": [[i, {"temp.txt": i}] for i in range(1000)]}
    (store / "edl-metrics.json").write_text(json.dumps(raw))
    run("prune", tmp, "", {})
    check("samples are capped", len(samples()) == edl.METRICS_KEEP)
    snap = state()
    check("trend is thinned and ends on the newest", len(snap["trends"]["temp.txt"]) <= 2 * edl.TREND_POINTS and snap["trends"]["temp.txt"][-1] == 1)
    before = (state_dir / "state.json").read_text()
    run("prune", tmp, "", {})
    check("unchanged snapshot is not committed again", (state_dir / "state.json").read_text() == before)

# ---------------------------------------------------------------- pure checks
try:
    src.check_destination("http://127.0.0.1/feed.txt")
    check("loopback destination refused", False)
except src.SourceError:
    pass
at = dt.datetime(2026, 12, 10, 12, 0, tzinfo=dt.timezone.utc)
cfg = src.parse(json.dumps({"asns": [{"asn": 1, "last_run": "x"}], "asn_time": "13:00", "asn_last_run": "2026-12-09T13:07:00+00:00"}))
check("daily time not reached yet", src.asns_due(cfg, at) == ([], False))
check("daily time reached", src.asns_due(cfg, at + dt.timedelta(hours=1, minutes=7)) == ([1], True))

print("FAILED" if failures else "features: all passed")
sys.exit(1 if failures else 0)
