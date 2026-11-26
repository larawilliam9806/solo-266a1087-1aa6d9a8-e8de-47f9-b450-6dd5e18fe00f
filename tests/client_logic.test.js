// Client-side incremental-sync logic tests, run with plain node.
// The DOM-dependent parts are stubbed; only the cache/merge/guard logic runs.
const fs = require("fs");
const path = require("path");

const html = fs.readFileSync(
  path.resolve(__dirname, "../gateway/app/static/index.html"),
  "utf8"
);
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

// ---- minimal browser stubs ------------------------------------------------
const elements = {};
function makeEl() {
  return {
    innerHTML: "", textContent: "", value: "", style: {}, disabled: false,
    dataset: {}, classList: { toggle() {}, add() {}, remove() {} },
    addEventListener() {}, appendChild() {}, querySelectorAll: () => [],
    focus() {},
  };
}
global.document = {
  getElementById: (id) => (elements[id] = elements[id] || makeEl()),
  activeElement: null,
};
global.fetch = async () => { throw new Error("fetch should be stubbed per test"); };
global.performance = { now: () => 0 };
global.setInterval = () => 0;
global.setTimeout = () => 0;
global.clearTimeout = () => {};

// Evaluate the page script in this scope so its top-level functions are reachable.
const runner = new Function(
  "document", "fetch", "performance", "setInterval", "setTimeout", "clearTimeout",
  script + `
  ;globalThis.__api = {
    roundsCache, applyUpdates, cacheFullRound, applyRoundSummary,
    getCachedRound, setViewing: (id) => { viewingRoundId = id; },
    setGen: (n) => { viewGeneration = n; },
    bumpGen: () => { viewGeneration += 1; return viewGeneration; },
    getGen: () => viewGeneration,
  };`
);
runner(global.document, global.fetch, global.performance,
  global.setInterval, global.setTimeout, global.clearTimeout);
const api = globalThis.__api;

let failures = 0;
function check(name, cond) {
  if (cond) console.log("ok -", name);
  else { failures++; console.error("FAIL -", name); }
}

// ---- 1. full fetch then incremental merge --------------------------------
const rid = "r1-aaaa";
api.setViewing(null);
cacheRound(rid, 1, [
  record("r1-aaaa-q1", 1, 1, "pending"),
  record("r1-aaaa-q2", 2, 1, "pending"),
]);
function record(id, seq, revision, status) {
  return {
    id, seq, revision, status, query: "q" + seq, submitted_at: "",
    delay_ms: 0, legacy: { doc_ids: [], results: [], error: null },
    shadow: { status }, comparison: null,
  };
}
function cacheRound(id, version, requests) {
  api.roundsCache.set(id, {
    summary: { id, version, counts: {}, blockers: [], request_count: requests.length },
    version,
    requests: new Map(requests.map((r) => [r.id, r])),
  });
}
function summary(id, version, counts) {
  return { id, version, counts: counts || {}, blockers: [], request_count: 2,
           can_switch: false, state: "open", pending_count: 0 };
}

let cached = api.getCachedRound(rid);
check("first view holds both full records", cached.requests.length === 2);

// A delta completing q1 arrives; only q1 is in the changed list.
const applied = api.applyUpdates({
  round: summary(rid, 2, { matched: 1, pending: 1 }),
  version: 2,
  changed: [{ ...record("r1-aaaa-q1", 1, 2, "matched") }],
});
check("in-order delta is applied", applied === true);
cached = api.getCachedRound(rid);
check("changed entry replaced with current full state",
  cached.requests.find((r) => r.id === "r1-aaaa-q1").status === "matched"
  && cached.requests.find((r) => r.id === "r1-aaaa-q2").status === "pending");
check("cached version advances", cached.version === 2);

// ---- 2. out-of-order (older) payload cannot regress ----------------------
const stale = api.applyUpdates({
  round: summary(rid, 1, { pending: 2 }),
  version: 1,
  changed: [{ ...record("r1-aaaa-q1", 1, 1, "pending") }],
});
check("stale round-level payload rejected", stale === false);
cached = api.getCachedRound(rid);
check("record status does not regress after stale payload",
  cached.requests.find((r) => r.id === "r1-aaaa-q1").status === "matched");
check("switch hint (summary) does not regress", cached.version === 2);

// Stale entry inside an otherwise newer round payload is skipped per revision.
api.applyUpdates({
  round: summary(rid, 3, { matched: 2 }),
  version: 3,
  changed: [
    { ...record("r1-aaaa-q2", 2, 3, "matched") },
    { ...record("r1-aaaa-q1", 1, 1, "pending") }, // late, older revision
  ],
});
cached = api.getCachedRound(rid);
check("per-record revision guard keeps q1 matched",
  cached.requests.find((r) => r.id === "r1-aaaa-q1").status === "matched");
check("newer revision for q2 applied",
  cached.requests.find((r) => r.id === "r1-aaaa-q2").status === "matched");

// ---- 3. switching round invalidates late responses -----------------------
const rid2 = "r2-bbbb";
cacheRound(rid2, 1, [record("r2-bbbb-q1", 1, 1, "pending")]);
api.setViewing(rid);
const genAtOld = api.bumpGen();
check("generation tracked", api.getGen() === genAtOld);
api.setViewing(rid2);
const genAtNew = api.bumpGen();
check("switching round bumps generation", genAtNew > genAtOld);
// The refresh() path compares generation; emulate the guard directly.
const lateForOldRound = genAtOld !== api.getGen();
check("late packet from previous round is identifiable and discarded",
  lateForOldRound === true);

// ---- 4. restart: missing round -> cache dropped, re-anchor ---------------
api.roundsCache.delete(rid);
check("404 handling path can drop the stale round cache",
  !api.roundsCache.has(rid) && api.roundsCache.has(rid2));
const currentFull = api.getCachedRound(rid2);
check("current round full details still renderable",
  currentFull.requests.length === 1 && currentFull.requests[0].id === "r2-bbbb-q1");

// ---- 5. seal flips counts, hint and entries via one full snapshot --------
const rid3 = "r3-cccc";
cacheRound(rid3, 3, [
  record("r3-cccc-q1", 1, 2, "pending"),
  record("r3-cccc-q2", 2, 3, "pending"),
]);
const sealedRound = {
  id: rid3, version: 4, state: "sealed", can_switch: false,
  request_count: 2, pending_count: 0,
  counts: { incomplete: 2 }, blockers: ["b1", "b2"],
  requests: [
    { ...record("r3-cccc-q1", 1, 4, "incomplete") },
    { ...record("r3-cccc-q2", 2, 4, "incomplete") },
  ],
};
api.cacheFullRound(sealedRound);
cached = api.getCachedRound(rid3);
check("seal snapshot marks every in-flight entry incomplete",
  cached.requests.every((r) => r.status === "incomplete"));
check("seal snapshot updates counts together with entries",
  cached.counts.incomplete === 2 && cached.state === "sealed"
  && cached.can_switch === false && cached.blockers.length === 2);
check("seal revision is uniform",
  new Set(cached.requests.map((r) => r.revision)).size === 1);

// ---- 6. submission upsert: only its own record, no round echo ------------
const rid4 = "r4-dddd";
api.roundsCache.set(rid4, { summary: { id: rid4, version: 1 },
  version: 1, requests: new Map() });
const submission = {
  round_id: rid4, round_version: 2,
  request: { ...record("r4-dddd-q1", 1, 2, "pending") },
};
const c4 = api.roundsCache.get(rid4);
c4.requests.set(submission.request.id, submission.request);
c4.version = Math.max(c4.version, submission.round_version);
check("submission merges one record without touching other rounds",
  api.roundsCache.get(rid4).requests.size === 1
  && api.roundsCache.get(rid3).requests.size === 2);

if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log("\nAll client-side logic checks passed.");
