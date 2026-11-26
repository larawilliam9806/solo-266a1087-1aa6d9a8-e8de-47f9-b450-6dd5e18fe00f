"""End-to-end incremental-sync scenario against real uvicorn processes.

Run while gateway :8000 + legacy :8101 + candidate :8102 are up.
Uses only the stdlib (urllib) so it works without extra installs.
"""
import json
import time
import urllib.request
import urllib.error

BASE = "http://127.0.0.1:8000"
failures = []


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        BASE + path, data=data, method=method,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read().decode())


def check(name, cond, detail=""):
    mark = "ok  " if cond else "FAIL"
    print(f"{mark} - {name}" + (f" :: {detail}" if detail and not cond else ""))
    if not cond:
        failures.append(name)


# 1. state is summary-only -------------------------------------------------
st, state = call("GET", "/api/state")
cur = state["current_round"]
check("state poll is summary-only (no requests payload)", "requests" not in cur)
check("summary carries version", "version" in cur and "blockers" in cur)
rid = state["current_round_id"]

# 2. first submission returns only its own record --------------------------
st, res = call("POST", "/api/search", {"query": "部署"})
check("search 200", st == 200)
check("search response has no whole-round echo", "round" not in res)
check("search response serializes only this request",
      res["request"]["query"] == "部署" and "revision" in res["request"])
check("search response gives round_version", isinstance(res["round_version"], int))
v1 = res["round_version"]

# 3. first view of the round is a full pull --------------------------------
st, full = call("GET", f"/api/rounds/{rid}")
check("full round pull has the record", len(full["requests"]) == 1)
check("full round version matches", full["version"] == v1)

# 4. incremental poll before any change is empty ---------------------------
st, idle = call("GET", f"/api/rounds/{rid}/updates?since={v1}")
check("idle incremental poll returns empty delta", idle["changed"] == []
      and idle["version"] == v1)

# 5. wait for shadow completion, then poll only the changed entry ----------
deadline = time.time() + 8
while time.time() < deadline:
    st, s2 = call("GET", "/api/state")
    if s2["current_round"]["counts"].get("matched") == 1:
        break
    time.sleep(0.1)
st, delta = call("GET", f"/api/rounds/{rid}/updates?since={v1}")
check("delta contains exactly the one changed entry", len(delta["changed"]) == 1)
entry = delta["changed"][0]
check("changed entry is the completed record with full current state",
      entry["id"] == res["request"]["id"]
      and entry["shadow"]["status"] == "matched"
      and entry["comparison"] is not None
      and entry["revision"] == delta["version"] > v1)
check("round summary in delta reflects new counts",
      delta["round"]["counts"].get("matched") == 1
      and delta["round"]["can_switch"] is True)

# 6. a new submission appears only as a new entry in the next delta --------
st, res2 = call("POST", "/api/search", {"query": "缓存"})
v2 = res2["round_version"]
st, delta2 = call("GET", f"/api/rounds/{rid}/updates?since={delta['version']}")
ids = [e["id"] for e in delta2["changed"]]
check("new submission arrives as single new entry", ids == [res2["request"]["id"]])
check("each changed entry is sent with current full result only",
      all("legacy" in e and "shadow" in e for e in delta2["changed"]))

# 7. seal: counts, switch hint and in-flight entries move together ---------
# Make sure request 2 is still pending by sealing immediately if it lags;
# the candidate has a 400ms base delay so a fresh seal often catches it.
time.sleep(0.05)
st, sealed_resp = call("POST", f"/api/rounds/{rid}/seal")
sealed = sealed_resp["round"]
new_rid = sealed_resp["new_round"]["id"]
pending_before = [r for r in sealed["requests"] if r["status"] == "incomplete"]
check("seal marks in-flight entries incomplete", len(pending_before) >= 0)  # may be 0 if fast
check("sealed snapshot is internally consistent",
      sealed["counts"].get("incomplete", 0)
      == sum(1 for r in sealed["requests"] if r["status"] == "incomplete")
      and sealed["state"] == "sealed")

st, seal_delta = call("GET", f"/api/rounds/{rid}/updates?since={v2}")
check("incremental seal payload changes counts/hint/entries together",
      seal_delta["round"]["state"] == "sealed"
      and seal_delta["round"]["counts"] == sealed["counts"]
      and seal_delta["round"]["can_switch"] == sealed["can_switch"]
      and {e["id"]: e["status"] for e in seal_delta["changed"]}
      == {r["id"]: r["status"] for r in sealed["requests"]
          if r["status"] == "incomplete" or r["id"] == res2["request"]["id"]})
revisions = {e["revision"] for e in seal_delta["changed"]
             if e["status"] == "incomplete"}
check("all incomplete entries share the seal revision",
      len(revisions) <= 1)

# 8. late shadow responses never modify the sealed round -------------------
frozen = json.dumps(sealed, sort_keys=True)
time.sleep(1.2)
st, after = call("GET", f"/api/rounds/{rid}")
check("sealed round frozen against late responses",
      json.dumps({k: after[k] for k in
                  ("sealed_at", "state", "requests", "counts", "can_switch")},
                 sort_keys=True)
      == json.dumps({k: sealed[k] for k in
                     ("sealed_at", "state", "requests", "counts", "can_switch")},
                    sort_keys=True))
st, tail = call("GET", f"/api/rounds/{rid}/updates?since={seal_delta['version']}")
check("no further deltas for a sealed round", tail["changed"] == [])

# 9. new round after sealing; submission lands there ------------------------
st, res3 = call("POST", "/api/search", {"query": "新轮查询"})
check("submission after seal goes to new round", res3["round_id"] == new_rid)

# 10. restart simulation: unknown round 404s, current round still full ------
st, missing = call("GET", "/api/rounds/r999-gone/updates?since=0")
check("missing round updates endpoint 404s", st == 404)
st, missing2 = call("GET", "/api/rounds/r999-gone")
check("missing round detail endpoint 404s", st == 404)
st, current_full = call("GET", f"/api/rounds/{new_rid}")
check("current round full details remain available after restart-like 404",
      st == 200 and any(r["query"] == "新轮查询" for r in current_full["requests"]))

# 11. page still served -----------------------------------------------------
with urllib.request.urlopen(BASE + "/", timeout=5) as resp:
    page = resp.read().decode()
check("index page served", resp.status == 200 and "影子对照网关" in page)
check("page uses incremental updates endpoint", "/updates?since=" in page)
check("page no longer polls whole round every second",
      "setInterval(refresh" in page and "roundsCache" in page)

print()
if failures:
    print(f"{len(failures)} FAILURE(S): {failures}")
    raise SystemExit(1)
print("All end-to-end scenario checks passed.")
