"""python3 tests/test_edl.py  -- validator vectors plus an end-to-end run against a local directory."""
import datetime as dt
import importlib.util
import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("edl", ROOT / ".github" / "edl" / "edl.py")
edl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(edl)

policy = edl.Policy.load()
failures = 0


def check(name, cond):
    global failures
    if not cond:
        failures += 1
        print("FAIL", name)


vectors = json.loads((ROOT / "tests" / "vectors.json").read_text())
for raw, want, *feed in vectors:
    res = policy.validate(raw, *feed)
    check(f"vector {raw!r}: want {want}, got {res[1]}", res[1] == want)
print(f"py vectors: {len(vectors)} checked")


def run(cmd, tmp, login, request, body=None, perm=None):
    body = body if body is not None else policy.data["marker"] + "\n```json\n" + json.dumps(request) + "\n```\n"
    event = tmp / "event.json"
    event.write_text(json.dumps({"issue": {"number": 7, "user": {"login": login}, "body": body}}))
    out = tmp / "out.txt"
    out.write_text("")
    os.environ.update(GITHUB_EVENT_PATH=str(event), GITHUB_OUTPUT=str(out), GITHUB_REPOSITORY="o/r",
                      EDL_DRY_RUN="1", EDL_LOCAL_DIR=str(tmp / "store"), EDL_CONTAINER="edl",
                      EDL_BLOB_TEMP="temp.txt", EDL_BLOB_PERM="perm.txt",
                      EDL_BLOB_ISOLATION_INBOUND="isolationinbound.txt", EDL_BLOB_ISOLATION_OUTBOUND="isolationoutbound.txt")
    os.environ["EDL_TEST_PERMISSION"] = perm or {"alice": "write", "carol": "admin"}.get(login, "none")
    getattr(edl, "cmd_" + cmd)(policy)
    return out.read_text().strip()


with tempfile.TemporaryDirectory() as d:
    tmp = Path(d)
    store = tmp / "store" / "edl"
    store.mkdir(parents=True)
    (store / "temp.txt").write_text("198.51.100.7\n45.9.148.3/32  # old\n")
    (store / "perm.txt").write_text("")
    access = tmp / "access.json"
    ACCESS = {"temp": {"min_permission": "write"}, "perm": {"min_permission": "admin"}, "perimeter": {"min_permission": "write"}, "override": {"min_permission": "write"},
              "isolation": {"min_permission": "write"}, "purge": {"min_permission": "write"}}
    access.write_text(json.dumps(ACCESS))
    edl.ACCESS_PATH = access
    base = {"v": 1, "feed": "temp", "ttl_hours": 24, "category": "c2", "source": "siem", "ticket": "", "reason": "test"}
    temp = lambda: (store / "temp.txt").read_text()

    one = {**base, "entries": ["45.155.205.233"]}
    check("writer proceeds", run("check", tmp, "alice", one, perm="write") == "proceed=true")
    check("admin proceeds", run("check", tmp, "alice", one, perm="admin") == "proceed=true")
    check("reader denied", run("check", tmp, "mallory", one, perm="read") == "proceed=false")
    check("non-collaborator denied", run("check", tmp, "mallory", one, perm="none") == "proceed=false")
    check("unknown permission denied", run("check", tmp, "mallory", one, perm="owner?") == "proceed=false")
    check("writer denied on admin-only feed", run("check", tmp, "alice", {**one, "feed": "perm", "ttl_hours": None}, perm="write") == "proceed=false")
    edl.ACCESS_PATH.write_text(json.dumps({"temp": {}, "perm": {}}))
    check("missing min_permission means admin only", run("check", tmp, "alice", one, perm="write") == "proceed=false")
    edl.ACCESS_PATH.write_text(json.dumps({"temp": {"min_permission": "none"}, "perm": {"min_permission": "admin"}}))
    check("min_permission none still needs repo access", run("check", tmp, "mallory", one, perm="none") == "proceed=false")
    edl.ACCESS_PATH.write_text(json.dumps(ACCESS))
    check("protected entry refuses whole request", run("check", tmp, "alice", {**base, "entries": ["45.155.205.233", "198.18.1.1"]}) == "proceed=false")
    check("bad ttl refused", run("check", tmp, "alice", {**base, "ttl_hours": 99999, "entries": ["45.155.205.233"]}) == "proceed=false")
    check("non-json refused", run("check", tmp, "alice", None, body=policy.data["marker"] + "\n```json\n{oops\n```\n") == "proceed=false")
    check("unmarked issue ignored", run("check", tmp, "alice", None, body="hello") == "proceed=false")
    check("nothing written by check", temp() == "198.51.100.7\n45.9.148.3/32  # old\n")

    run("apply", tmp, "mallory", {**base, "entries": ["45.155.205.233"]})
    check("denied apply writes nothing", "45.155.205.233" not in temp())

    run("apply", tmp, "alice", {**base, "entries": ["45.155.205.233", "45.9.148.3", "45.155.206.0/24", "45.155.205.233"]})
    check("apply appends, keeps existing lines, skips duplicates",
          temp() == "198.51.100.7\n45.9.148.3/32  # old\n45.155.205.233\n45.155.206.0/24\n")
    ledger_path = store / "edl-ledger.json"
    ledger = json.loads(ledger_path.read_text())
    check("ledger records 3 entries", len(ledger["entries"]) == 3 and ledger["entries"][0]["added_by"] == "alice")

    run("apply", tmp, "carol", {**base, "feed": "perm", "ttl_hours": None, "entries": ["185.220.101.4"]})
    check("perm apply", (store / "perm.txt").read_text() == "185.220.101.4\n")

    edl.cmd_prune(policy)
    check("prune keeps unexpired", "45.155.205.233" in temp())

    # Expire the first request, then renew one of its IPs: only the un-renewed ones should go.
    past = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=1)).isoformat()
    ledger = json.loads(ledger_path.read_text())
    for e in ledger["entries"]:
        if e["feed"] == "temp":
            e["expires_at"] = past
    ledger_path.write_text(json.dumps(ledger))
    run("apply", tmp, "alice", {**base, "ttl_hours": 1, "entries": ["45.155.206.0/24"]})
    edl.cmd_prune(policy)
    check("prune removes expired, keeps renewed and untracked", temp() == "198.51.100.7\n45.155.206.0/24\n")
    check("perm untouched by prune", (store / "perm.txt").read_text() == "185.220.101.4\n")
    edl.cmd_prune(policy)
    check("prune is idempotent", temp() == "198.51.100.7\n45.155.206.0/24\n")

    # Isolation: organization addresses allowed there and nowhere else. It has no blob of its own:
    # every entry goes to the inbound list, the outbound list or both, created on first use.
    def blob(name):
        f = store / name
        return f.read_text() if f.exists() else ""
    iso = {**base, "feed": "isolation", "ttl_hours": 1, "directions": ["inbound"]}
    PURGE = policy.data["marker"] + "\n```json\n" + json.dumps({"v": 1, "action": "purge"}) + "\n```\n"
    check("organization IP refused on temp", run("check", tmp, "alice", {**base, "entries": ["198.18.4.20"]}) == "proceed=false")
    check("organization IP accepted on isolation", run("check", tmp, "alice", {**iso, "entries": ["198.18.4.20"]}) == "proceed=true")
    check("private IP refused on isolation", run("check", tmp, "alice", {**iso, "entries": ["10.1.2.3"]}) == "proceed=false")
    check("isolation can be permanent", run("check", tmp, "alice", {**iso, "ttl_hours": None, "entries": ["45.155.1.7"]}) == "proceed=true")
    check("isolation without a duration is refused", run("check", tmp, "alice", {k: v for k, v in {**iso, "entries": ["45.155.1.7"]}.items() if k != "ttl_hours"}) == "proceed=false")
    check("temporary cannot be permanent", run("check", tmp, "alice", {**base, "ttl_hours": None, "entries": ["45.155.1.7"]}) == "proceed=false")
    check("isolation needs a direction",
          run("check", tmp, "alice", {**iso, "directions": [], "entries": ["198.18.4.20"]}) == "proceed=false"
          and run("check", tmp, "alice", {k: v for k, v in iso.items() if k != "directions"} | {"entries": ["198.18.4.20"]}) == "proceed=false")
    check("unknown direction refused",
          run("check", tmp, "alice", {**iso, "directions": ["sideways"], "entries": ["198.19.7.7"]}) == "proceed=false")
    check("directions refused on a feed without them",
          run("check", tmp, "alice", {**base, "directions": ["inbound"], "entries": ["45.9.9.9"]}) == "proceed=false")
    check("isolation blobs absent before first use", not blob("isolationinbound.txt") and not blob("isolationoutbound.txt"))
    run("apply", tmp, "alice", {**iso, "entries": ["198.18.4.20", "198.19.9.9"]})
    check("inbound blob created", blob("isolationinbound.txt") == "198.18.4.20\n198.19.9.9\n")
    check("outbound untouched by an inbound request", blob("isolationoutbound.txt") == "")
    check("no single isolation blob is written", not (store / "isolation.txt").exists())

    # Purge: only entries past their expiry go; active, permanent and hand-added entries stay.
    check("purge needs write", run("check", tmp, "mallory", None, body=PURGE, perm="read") == "proceed=false")
    check("purge authorized", run("check", tmp, "alice", None, body=PURGE) == "proceed=true")
    run("apply", tmp, "alice", None, body=PURGE)
    check("purge leaves unexpired entries", blob("isolationinbound.txt") == "198.18.4.20\n198.19.9.9\n")
    ledger = json.loads(ledger_path.read_text())
    for e in ledger["entries"]:
        if e["ip"] == "198.19.9.9":
            e["expires_at"] = past
    ledger_path.write_text(json.dumps(ledger))
    before_temp, before_perm = temp(), (store / "perm.txt").read_text()
    run("apply", tmp, "alice", None, body=PURGE)
    check("purge removes only the stale isolation entry", blob("isolationinbound.txt") == "198.18.4.20\n")
    check("purge leaves other feeds alone", temp() == before_temp and (store / "perm.txt").read_text() == before_perm)

    # Viewer edits: remove, add (validated), change reasons; then the snapshot the viewer reads.
    def edit(feed, **ops):
        return policy.data["marker"] + "\n```json\n" + json.dumps({"v": 1, "action": "edit", "feed": feed, **ops}) + "\n```\n"
    (store / "perm.txt").write_text("185.220.101.4\n10.9.9.9\n203.0.113.50\n")
    check("edit needs feed permission", run("check", tmp, "alice", None, body=edit("perm", remove=["10.9.9.9"])) == "proceed=false")
    check("edit with protected add refused", run("check", tmp, "carol", None, body=edit("perm", add=[{"ip": "8.8.8.8", "reason": "x"}])) == "proceed=false")
    check("edit add needs a reason", run("check", tmp, "carol", None, body=edit("perm", add=[{"ip": "45.1.2.3", "reason": " "}])) == "proceed=false")
    check("empty edit refused", run("check", tmp, "carol", None, body=edit("perm")) == "proceed=false")
    check("malformed remove refused", run("check", tmp, "carol", None, body=edit("perm", remove=["1.2.3.4; rm"])) == "proceed=false")
    run("apply", tmp, "carol", None, body=edit(
        "perm", remove=["10.9.9.9", "203.0.113.50/32"], add=[{"ip": "45.1.2.3", "reason": "new row"}],
        reasons=[{"ip": "185.220.101.4", "reason": "tor exit, confirmed"}]))
    check("edit removes protected hand-added lines and adds the new row",
          (store / "perm.txt").read_text() == "185.220.101.4\n45.1.2.3\n")
    state = edl.build_state(edl.get_store(), policy)
    rows = {r["ip"]: r for r in state["feeds"]["perm"]}
    check("snapshot lists blob contents with reasons",
          list(rows) == ["185.220.101.4", "45.1.2.3"] and rows["185.220.101.4"]["reason"] == "tor exit, confirmed"
          and rows["45.1.2.3"]["reason"] == "new row" and rows["45.1.2.3"]["added_by"] == "carol")
    check("snapshot marks hand-added lines untracked",
          [r["tracked"] for r in state["feeds"]["temp"]] == [False, True] and state["feeds"]["temp"][0]["reason"] == "")
    run("apply", tmp, "alice", None, body=edit("temp", reasons=[{"ip": "198.51.100.7", "reason": "legacy entry"}]))
    state = edl.build_state(edl.get_store(), policy)
    check("reason on a hand-added line adopts it without expiry",
          state["feeds"]["temp"][0] | {} == {**state["feeds"]["temp"][0], "reason": "legacy entry", "tracked": True, "expires_at": None})
    edl.cmd_prune(policy)
    check("adopted line is never pruned", "198.51.100.7" in temp())
    check("viewer cannot add rows to isolation",
          run("check", tmp, "alice", None, body=edit("isolation", add=[{"ip": "198.19.1.1", "reason": "x"}])) == "proceed=false")

    # Isolation directions end to end.
    run("apply", tmp, "alice", {**iso, "directions": ["outbound", "inbound"], "entries": ["198.19.7.7"]})
    run("apply", tmp, "alice", {**iso, "directions": ["inbound"], "entries": ["198.19.7.8"]})
    run("apply", tmp, "alice", {**iso, "directions": ["outbound"], "entries": ["198.19.7.9"]})
    check("inbound blob holds the inbound ones", blob("isolationinbound.txt") == "198.18.4.20\n198.19.7.7\n198.19.7.8\n")
    check("outbound blob holds the outbound ones", blob("isolationoutbound.txt") == "198.19.7.7\n198.19.7.9\n")
    ledger = json.loads(ledger_path.read_text())
    by_ip = {e["ip"]: e for e in ledger["entries"]}
    check("ledger records directions", by_ip["198.19.7.7"]["directions"] == ["inbound", "outbound"]
          and by_ip["198.19.7.9"]["directions"] == ["outbound"])
    check("ledger has no directions outside isolation",
          all("directions" not in e for e in ledger["entries"] if e["feed"] != "isolation"))
    state = edl.build_state(edl.get_store(), policy)
    rows = {r["ip"]: r for r in state["feeds"]["isolation"]}
    check("snapshot lists each isolation entry once, with directions",
          len(rows) == len(state["feeds"]["isolation"]) == 4
          and rows["198.19.7.7"]["directions"] == ["inbound", "outbound"] and rows["198.19.7.7"]["reason"] == "test"
          and rows["198.19.7.8"]["directions"] == ["inbound"] and rows["198.19.7.9"]["directions"] == ["outbound"])
    check("snapshot has no directions on other feeds", all("directions" not in r for r in state["feeds"]["temp"]))
    # A line put into a target blob by hand: a reason adopts it where it is; removal takes it out.
    (store / "isolationoutbound.txt").write_text(blob("isolationoutbound.txt") + "198.19.50.50\n")
    run("apply", tmp, "alice", None, body=edit("isolation", reasons=[{"ip": "198.19.50.50", "reason": "legacy"}]))
    check("adopting a hand-added line keeps it in its list", "198.19.50.50" in blob("isolationoutbound.txt")
          and "198.19.50.50" not in blob("isolationinbound.txt"))
    run("apply", tmp, "alice", None, body=edit("isolation", remove=["198.19.7.8", "198.19.50.50"]))
    check("viewer removal clears both lists",
          blob("isolationinbound.txt") == "198.18.4.20\n198.19.7.7\n" and blob("isolationoutbound.txt") == "198.19.7.7\n198.19.7.9\n")
    ledger = json.loads(ledger_path.read_text())
    for e in ledger["entries"]:
        if e["ip"] == "198.19.7.7":
            e["expires_at"] = past
    ledger_path.write_text(json.dumps(ledger))
    edl.cmd_prune(policy)
    check("expiry clears both lists",
          blob("isolationinbound.txt") == "198.18.4.20\n" and blob("isolationoutbound.txt") == "198.19.7.9\n")

    # One-time policy override: private ranges into Isolation, only when the request asks for it.
    ovr = {**iso, "entries": ["10.20.30.40", "45.155.99.1"]}
    check("private address refused on isolation without the override", run("check", tmp, "alice", ovr) == "proceed=false")
    check("and accepted with it", run("check", tmp, "alice", {**ovr, "override": True}) == "proceed=true")
    check("override refused where the policy offers none",
          run("check", tmp, "alice", {**base, "override": True, "entries": ["10.20.30.40"]}) == "proceed=false")
    check("override does not reach other never-block ranges",
          run("check", tmp, "alice", {**iso, "override": True, "entries": ["8.8.8.8"]}) == "proceed=false")
    check("override refused when no entry needs it",
          run("check", tmp, "alice", {**iso, "override": True, "entries": ["45.155.99.1"]}) == "proceed=false")
    check("override must be true or false", run("check", tmp, "alice", {**ovr, "override": "yes"}) == "proceed=false")
    edl.ACCESS_PATH.write_text(json.dumps({**ACCESS, "override": {"min_permission": "admin"}}))
    check("the override has its own permission",
          run("check", tmp, "alice", {**ovr, "override": True}) == "proceed=false"
          and run("check", tmp, "carol", {**ovr, "override": True}, perm="admin") == "proceed=true"
          and run("check", tmp, "alice", {**iso, "entries": ["45.155.99.1"]}) == "proceed=true")
    edl.ACCESS_PATH.write_text(json.dumps(ACCESS))
    run("apply", tmp, "alice", {**ovr, "override": True})
    _led = {e["ip"]: e for e in json.loads(ledger_path.read_text())["entries"] if e["ip"] in ovr["entries"]}
    check("the ledger marks only the entry that needed the override",
          _led["10.20.30.40"].get("override") is True and "override" not in _led["45.155.99.1"] and "10.20.30.40" in blob("isolationinbound.txt"))
    run("apply", tmp, "alice", None, body=edit("isolation", remove=ovr["entries"]))
    check("an overridden entry is removed like any other", "10.20.30.40" not in blob("isolationinbound.txt"))

    # Perimeter: a permanent feed of its own, where the organization's ranges are allowed.
    # Isolation's optional list ("Allow basic services"): the same entries, same expiry, in appexception.txt.
    import ipaddress as _ip
    _feeds = {f["id"]: f for f in json.loads((ROOT / "docs/policy.json").read_text())["feeds"]}
    org = [str(_ip.ip_network(_feeds["isolation"]["exempt"][0]).network_address + n) for n in (61, 62, 63)]
    check("perimeter and the optional list are in the policy", _feeds["perimeter"]["ttl"] is False
          and _feeds["perimeter"]["exempt"] == _feeds["isolation"]["exempt"]
          and [t["id"] for t in _feeds["isolation"]["targets"] if t.get("optional")] == ["appexception"])
    run("apply", tmp, "alice", {**base, "feed": "perimeter", "entries": [org[0], "45.155.88.1"]})
    check("perimeter takes organization and outside addresses", blob("perimeter.txt") == org[0] + "\n45.155.88.1\n")
    check("perimeter still refuses private ranges", run("check", tmp, "alice", {**base, "feed": "perimeter", "entries": ["10.1.2.3"]}) == "proceed=false")
    check("the optional list alone is not a direction",
          run("check", tmp, "alice", {**iso, "directions": ["appexception"], "entries": [org[1]]}) == "proceed=false")
    check("the optional list is refused on other feeds",
          run("check", tmp, "alice", {**base, "directions": ["appexception"], "entries": ["45.155.88.2"]}) == "proceed=false")
    inbound_before = blob("isolationinbound.txt")
    run("apply", tmp, "alice", {**iso, "directions": ["appexception", "inbound"], "entries": [org[1]]})
    run("apply", tmp, "alice", {**iso, "directions": ["outbound"], "entries": [org[2]]})
    check("ticked: listed in the direction and in appexception.txt",
          blob("appexception.txt") == org[1] + "\n" and org[1] in blob("isolationinbound.txt") and org[1] not in blob("isolationoutbound.txt"))
    check("not ticked: not in appexception.txt", org[2] in blob("isolationoutbound.txt") and org[2] not in blob("appexception.txt"))
    _entry = [e for e in json.loads(ledger_path.read_text())["entries"] if e["ip"] == org[1]][-1]
    check("the ledger records it with the same expiry", _entry["directions"] == ["inbound", "appexception"] and _entry["expires_at"])
    run("apply", tmp, "alice", None, body=edit("isolation", remove=[org[1], org[2]]))
    check("removing the entry removes it from appexception.txt too",
          blob("appexception.txt") == "" and blob("isolationinbound.txt") == inbound_before)

    run("check", tmp, "alice", {**base, "entries": ["45.155.205.233"]})
    os.environ["EDL_BLOB_TEMP"] = "missing.txt"
    edl.cmd_apply(policy)  # reuses the event from the check just above
    check("a missing feed blob is created by the request", blob("missing.txt") == "45.155.205.233\n")
    os.environ["EDL_BLOB_PERM"] = "notyet.txt"
    before = blob("missing.txt")
    edl.cmd_prune(policy)
    check("a scheduled run creates missing feed blobs empty", blob("notyet.txt") == "")
    check("and leaves existing ones as they are", blob("missing.txt") == before)

now = 1_800_000_000
rules = [{"name": "AllowInboundOrg"}, {"name": "AllowInboundFirewall"},
         {"name": f"gh-jit-{now - 4000}-123-1"}, {"name": f"gh-jit-{now - 60}-456-1"},
         {"name": "gh-jit-notanumber-1"}, {"name": f"xgh-jit-{now - 4000}-9-1"}, {}]
check("only old just-in-time rules are stale", edl.stale_jit_rules(rules, now) == [f"gh-jit-{now - 4000}-123-1"])

print("FAILED" if failures else "py: all passed")
sys.exit(1 if failures else 0)
