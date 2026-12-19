'use strict';
// Exposure service, stage 2. Single process, in-memory state, durable write-ahead journal.
// Every state-affecting request is appended to the journal and fsynced before the response is sent.
// On start the journal is replayed through the very same request handler.
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '8080', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const JOURNAL = path.join(DATA_DIR, 'journal.log');

// LEG is non-zero only while replaying records that came from an older stage's export: they must
// reproduce that stage's responses (field set, plan policy) exactly.
let LEG = 0; // 0 = current; 1, 2, 3 = replaying a stage-1, stage-2 or stage-3 export
let REPLAY = false; // true while rebuilding an earlier state (plans are not recomputed)

// ---------- helpers ----------
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const PKG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isInt = (x) => typeof x === 'number' && Number.isSafeInteger(x);
const isDay = (x) => isInt(x) && x >= 0;
const isStr = (x) => typeof x === 'string';
const isId = (x) => isStr(x) && ID_RE.test(x);
const isPkg = (x) => isStr(x) && PKG_RE.test(x);
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const hasOnly = (o, allowed) => Object.keys(o).every((k) => allowed.includes(k));
function canon(x) {
  if (Array.isArray(x)) return '[' + x.map(canon).join(',') + ']';
  if (isObj(x)) return '{' + Object.keys(x).sort().map((k) => JSON.stringify(k) + ':' + canon(x[k])).join(',') + '}';
  return JSON.stringify(x);
}
function validWindows(w) {
  return Array.isArray(w) && w.length > 0 && w.every((n) => isInt(n) && n >= 0 && n <= 6) && new Set(w).size === w.length;
}
const validCrit = (c) => isInt(c) && c >= 1 && c <= 5;

class VErr extends Error {}
const bad = (m) => { throw new VErr(m || 'invalid request'); };

// ---------- ecosystems and versions ----------
const ECOS = ['plain', 'wren', 'heron', 'crane'];
const NUM = '(?:0|[1-9][0-9]{0,8})';
const PLAIN_RE = new RegExp('^(' + NUM + ')\\.(' + NUM + ')\\.(' + NUM + ')$');
const WREN_CORE_RE = new RegExp('^(' + NUM + ')\\.(' + NUM + ')\\.(' + NUM + ')$');
const NUM_ONLY = new RegExp('^' + NUM + '$');
const IDENT_RE = /^[0-9A-Za-z-]+$/;
const HERON_RE = new RegExp('^(?:(' + NUM + ')!)?(' + NUM + '(?:\\.' + NUM + '){0,4})(?:(a|b|rc)(' + NUM + ')|\\.(post|dev)(' + NUM + '))?$');
const CR_UP_RE = /^[0-9][0-9A-Za-z.+~]*$/;
const CR_REV_RE = /^[0-9A-Za-z.+~]+$/;

function parseVersion(eco, s) {
  if (!isStr(s) || s.length > 64) return null;
  let m;
  switch (eco) {
    case 'plain': {
      m = PLAIN_RE.exec(s);
      return m ? { c: [+m[1], +m[2], +m[3]] } : null;
    }
    case 'wren': {
      let core = s, pre = null;
      const pi = s.indexOf('+');
      if (pi >= 0) {
        const build = s.slice(pi + 1);
        core = s.slice(0, pi);
        for (const id of build.split('.')) if (!IDENT_RE.test(id)) return null;
      }
      const di = core.indexOf('-');
      let preIds = null;
      if (di >= 0) {
        pre = core.slice(di + 1);
        core = core.slice(0, di);
        preIds = [];
        for (const id of pre.split('.')) {
          if (!IDENT_RE.test(id)) return null;
          if (/^[0-9]+$/.test(id)) {
            if (!NUM_ONLY.test(id)) return null;
            preIds.push(+id);
          } else preIds.push(id);
        }
      }
      m = WREN_CORE_RE.exec(core);
      if (!m) return null;
      return { c: [+m[1], +m[2], +m[3]], pre: preIds };
    }
    case 'heron': {
      m = HERON_RE.exec(s);
      if (!m) return null;
      let kind = 4, n = 0;
      if (m[3]) { kind = { a: 1, b: 2, rc: 3 }[m[3]]; n = +m[4]; }
      else if (m[5]) { kind = m[5] === 'dev' ? 0 : 5; n = +m[6]; }
      return { e: m[1] ? +m[1] : 0, r: m[2].split('.').map(Number), k: kind, n };
    }
    case 'crane': {
      let epoch = 0, rest = s;
      const ci = s.indexOf(':');
      if (ci >= 0) {
        const e = s.slice(0, ci);
        if (!NUM_ONLY.test(e)) return null;
        epoch = +e;
        rest = s.slice(ci + 1);
      }
      let up = rest, rev = '0';
      const di = rest.indexOf('-');
      if (di >= 0) { up = rest.slice(0, di); rev = rest.slice(di + 1); }
      if (!CR_UP_RE.test(up) || !CR_REV_RE.test(rev)) return null;
      if (/[0-9]{10,}/.test(up) || /[0-9]{10,}/.test(rev)) return null;
      return { e: epoch, u: craneRuns(up), v: craneRuns(rev) };
    }
  }
  return null;
}
function craneRuns(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    let j = i;
    while (j < s.length && !(s[j] >= '0' && s[j] <= '9')) j++;
    const nd = s.slice(i, j);
    let k = j;
    while (k < s.length && s[k] >= '0' && s[k] <= '9') k++;
    out.push([nd, k > j ? parseInt(s.slice(j, k), 10) : 0]);
    i = k;
  }
  return out;
}
function cw(ch) {
  if (ch === '~') return -1;
  if (ch === '.') return 300;
  if (ch === '+') return 301;
  return 100 + ch.charCodeAt(0);
}
function cmpNondigit(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = i < a.length ? cw(a[i]) : 0, y = i < b.length ? cw(b[i]) : 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
function cmpRuns(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] || ['', 0], y = b[i] || ['', 0];
    const c = cmpNondigit(x[0], y[0]);
    if (c) return c;
    if (x[1] !== y[1]) return x[1] < y[1] ? -1 : 1;
  }
  return 0;
}
function cmpArr(a, b, pad) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = i < a.length ? a[i] : pad, y = i < b.length ? b[i] : pad;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
function cmp(eco, a, b) {
  switch (eco) {
    case 'plain': {
      const x = a.c, y = b.c;
      return x[0] !== y[0] ? (x[0] < y[0] ? -1 : 1) : x[1] !== y[1] ? (x[1] < y[1] ? -1 : 1) : x[2] !== y[2] ? (x[2] < y[2] ? -1 : 1) : 0;
    }
    case 'wren': {
      const x = a.c, y = b.c;
      const c = x[0] !== y[0] ? (x[0] < y[0] ? -1 : 1) : x[1] !== y[1] ? (x[1] < y[1] ? -1 : 1) : x[2] !== y[2] ? (x[2] < y[2] ? -1 : 1) : 0;
      if (c) return c;
      if (!a.pre && !b.pre) return 0;
      if (!a.pre) return 1;
      if (!b.pre) return -1;
      const n = Math.min(a.pre.length, b.pre.length);
      for (let i = 0; i < n; i++) {
        const x = a.pre[i], y = b.pre[i];
        const xn = typeof x === 'number', yn = typeof y === 'number';
        if (xn && yn) { if (x !== y) return x < y ? -1 : 1; }
        else if (!xn && !yn) { if (x !== y) return x < y ? -1 : 1; }
        else return xn ? 1 : -1;
      }
      return a.pre.length === b.pre.length ? 0 : a.pre.length < b.pre.length ? -1 : 1;
    }
    case 'heron': {
      if (a.e !== b.e) return a.e < b.e ? -1 : 1;
      const c = cmpArr(a.r, b.r, 0);
      if (c) return c;
      if (a.k !== b.k) return a.k < b.k ? -1 : 1;
      if (a.n !== b.n) return a.n < b.n ? -1 : 1;
      return 0;
    }
    case 'crane': {
      if (a.e !== b.e) return a.e < b.e ? -1 : 1;
      return cmpRuns(a.u, b.u) || cmpRuns(a.v, b.v);
    }
  }
  return 0;
}
// comparisons between a parsed version and a parsed bound repeat a lot while planning: memoise them on the version
function cmpM(eco, a, b) {
  let m = a._m;
  if (m === undefined) { m = new Map(); Object.defineProperty(a, '_m', { value: m, enumerable: false }); }
  let r = m.get(b);
  if (r === undefined) { r = cmp(eco, a, b); m.set(b, r); }
  return r;
}
function inRange(eco, pv, r) {
  if (r.ip && cmpM(eco, pv, r.ip) < 0) return false;
  if (r.fp && cmpM(eco, pv, r.fp) >= 0) return false;
  return true;
}
const inAny = (eco, pv, ranges) => ranges.some((r) => inRange(eco, pv, r));
const pkey = (eco, pkg) => eco + '/' + pkg;

// ---------- state ----------
let S = null;
function emptyState() {
  return {
    teams: new Map(), deployments: new Map(), tokens: new Map(), used: new Set(),
    teamToken: new Map(), feedToken: null, scannerToken: null, opsToken: null,
    releases: new Map(), // pkey -> [{text, day, p, yanked}]
    advisories: new Map(), advByPkg: new Map(),
    exposures: new Map(), // dep -> Map(adv -> open exposure {opened_day, closed_day: null})
    freezes: new Map(), // dep -> [[from, until]]
    expAll: new Map(), // dep -> Map(adv -> every exposure interval {opened_day, closed_day})
    acc: new Map(), // 'dep|adv' -> [{from, until}]
    seq: 0, accDays: [], floorScan: 0, minKnown: 0, kcache: null,
    plans: new Map(), hday: 0, minAsOf: 0, idem: new Map(), depOrder: [],
  };
}
S = emptyState();

function applyReset(b) {
  const st = emptyState();
  for (const t of b.teams) {
    st.teams.set(t.team_id, true);
    st.tokens.set(t.token, { role: 'team', team_id: t.team_id });
    st.teamToken.set(t.team_id, t.token);
    st.used.add(t.token);
  }
  for (const [k, role] of [['feed_token', 'feed'], ['scanner_token', 'scanner'], ['ops_token', 'ops']]) {
    st.tokens.set(b[k], { role });
    st.used.add(b[k]);
    st[{ feed: 'feedToken', scanner: 'scannerToken', ops: 'opsToken' }[role]] = b[k];
  }
  for (const d of b.deployments) {
    st.deployments.set(d.deployment_id, {
      deployment_id: d.deployment_id, team_id: d.team_id, criticality: d.criticality,
      windows: d.windows.slice(), packages: new Map(), last_scan_day: null,
      hist: { crit: [[0, d.criticality]], win: [[0, d.windows.slice()]] }, scans: [], everPk: new Set(), graph: null,
    });
    st.exposures.set(d.deployment_id, new Map());
    st.expAll.set(d.deployment_id, new Map());
    st.freezes.set(d.deployment_id, []);
  }
  st.depOrder = [...st.deployments.keys()].sort(cmpStr);
  S = st;
}

function validateReset(b) {
  if (!isObj(b)) bad();
  if (!hasOnly(b, ['teams', 'deployments', 'feed_token', 'scanner_token', 'ops_token'])) bad();
  const nonEmpty = (x) => isStr(x) && x.length > 0;
  if (!Array.isArray(b.teams) || !Array.isArray(b.deployments)) bad();
  if (!nonEmpty(b.feed_token) || !nonEmpty(b.scanner_token) || !nonEmpty(b.ops_token)) bad();
  const toks = new Set([b.feed_token, b.scanner_token, b.ops_token]);
  if (toks.size !== 3) bad();
  const teams = new Set();
  for (const t of b.teams) {
    if (!isObj(t) || !hasOnly(t, ['team_id', 'token']) || !isId(t.team_id) || !nonEmpty(t.token)) bad();
    if (teams.has(t.team_id) || toks.has(t.token)) bad();
    teams.add(t.team_id); toks.add(t.token);
  }
  const deps = new Set();
  for (const d of b.deployments) {
    if (!isObj(d) || !hasOnly(d, ['deployment_id', 'team_id', 'criticality', 'windows'])) bad();
    if (!isId(d.deployment_id) || !isStr(d.team_id) || !teams.has(d.team_id)) bad();
    if (!validCrit(d.criticality) || !validWindows(d.windows)) bad();
    if (deps.has(d.deployment_id)) bad();
    deps.add(d.deployment_id);
  }
}

// ---------- domain ----------
const fixDays = (sev) => (sev >= 90 ? 7 : sev >= 70 ? 30 : sev >= 40 ? 90 : 180);
const withEco = (eco, o) => (LEG === 1 ? o : Object.assign({ ecosystem: eco }, o));
const pkgEntryOut = (e) => withEco(e.eco, { package: e.package, version: e.text });
function lastAt(arr, d) {
  for (let i = arr.length - 1; i >= 0; i--) if (arr[i][0] <= d) return arr[i];
  return null;
}
// The deployment as it stood at the end of day d (null = now).
function viewAt(dep, d) {
  if (d === null) return { criticality: dep.criticality, windows: dep.windows, packages: dep.packages, last_scan_day: dep.last_scan_day, graph: dep };
  const c = lastAt(dep.hist.crit, d), w = lastAt(dep.hist.win, d);
  let sc = null;
  for (let i = dep.scans.length - 1; i >= 0; i--) if (dep.scans[i].day <= d) { sc = dep.scans[i]; break; }
  return {
    criticality: c[1], windows: w[1], packages: sc ? sc.packages : new Map(), last_scan_day: sc ? sc.day : null, graph: null,
  };
}
function depOut(d, v) {
  v = v || viewAt(d, null);
  const ents = [...v.packages.values()].sort((a, b) => cmpStr(a.eco, b.eco) || cmpStr(a.package, b.package));
  return {
    deployment_id: d.deployment_id, team_id: d.team_id, criticality: v.criticality,
    windows: v.windows.slice(), packages: ents.map(pkgEntryOut), last_scan_day: v.last_scan_day,
  };
}
// Requirement graph among the packages a deployment runs: edges R -> Q when R's running release lists Q.
function buildGraph(packages) {
  const rev = new Map(), indeg = new Map();
  for (const [rk, ent] of packages) {
    for (const q of ent.rel ? ent.rel.requires : []) {
      if (q.pk === rk || !packages.has(q.pk)) continue;
      if (!rev.has(q.pk)) rev.set(q.pk, []);
      rev.get(q.pk).push(rk);
      indeg.set(q.pk, (indeg.get(q.pk) || 0) + 1);
    }
  }
  return { rev, indeg };
}
function viaOf(g, pk, packages) {
  const seen = new Set([pk]);
  const stack = [pk];
  while (stack.length) {
    const x = stack.pop();
    for (const r of g.rev.get(x) || []) if (!seen.has(r)) { seen.add(r); stack.push(r); }
  }
  const out = [];
  for (const x of seen) if (!g.indeg.get(x)) out.push(packages.get(x).package);
  return out.sort(cmpStr);
}
const advOut = (a) => {
  const o = {
    advisory_id: a.advisory_id, package: a.package,
    ranges: a.ranges.map((r) => ({ introduced: r.introduced, fixed: r.fixed })),
    severity: a.severity, likelihood: a.likelihood, published_day: a.published_day, exploited_day: a.exploited_day,
  };
  if (LEG !== 1) o.ecosystem = a.eco;
  if (LEG === 0) { o.amended_day = a.amended_day; o.withdrawn_day = a.withdrawn_day; }
  return o;
};
// The advisory's severity on day d: its last amendment up to that day.
function sevAt(a, d) {
  if (d >= S.hday) return a.severity;
  let sev = a.events[0].severity;
  for (const ev of a.events) { if (ev.day <= d) sev = ev.severity; else break; }
  return sev;
}
const fixBy = (a, e, d) => e.opened_day + fixDays(sevAt(a, d));
// Highest `until` among the acceptances of (deployment, advisory) covering day d, or null.
function acceptedUntil(depId, advId, d) {
  const list = S.acc.get(depId + '|' + advId);
  if (!list) return null;
  let u = null;
  for (const x of list) if (x.from <= d && x.until >= d && (u === null || x.until > u)) u = x.until;
  return u;
}
function expOut(dep, advId, e, v, asOf, g) {
  const a = S.advisories.get(advId);
  const day = asOf === null ? S.hday : asOf;
  const acc = acceptedUntil(dep.deployment_id, advId, day);
  const fb = fixBy(a, e, day);
  const o = {
    deployment_id: dep.deployment_id, advisory_id: advId, package: a.package,
    version: v.packages.get(a.pk).text,
    opened_day: e.opened_day, fix_by: fb,
    exploited: a.exploited_day !== null && (asOf === null || a.exploited_day <= asOf), overdue: acc === null && day > fb,
  };
  if (LEG !== 1) o.ecosystem = a.eco;
  if (LEG === 0) { o.via = viaOf(g, a.pk, v.packages); o.accepted_until = acc; }
  return o;
}
// weight of an open exposure on day d (criticality `crit`, default the deployment's current one)
function weight(dep, a, e, d, crit) {
  if (acceptedUntil(dep.deployment_id, a.advisory_id, d) !== null) return 0;
  const c = crit === undefined ? dep.criticality : crit;
  return c * sevAt(a, d) * (a.exploited_day !== null && a.exploited_day <= d ? 10 : 1) * (d > fixBy(a, e, d) ? 5 : 1);
}
// ---- exposures by moment ----
// Open an exposure of dep to adv, or close it, at `day`, when `holds` says rule 2 now does (not) hold.
function setHolds(dep, a, holds, day) {
  const ex = S.exposures.get(dep.deployment_id);
  const open = ex.get(a.advisory_id);
  if (holds && !open) {
    const rec = { opened_day: day, closed_day: null };
    ex.set(a.advisory_id, rec);
    const all = S.expAll.get(dep.deployment_id);
    if (!all.has(a.advisory_id)) all.set(a.advisory_id, []);
    all.get(a.advisory_id).push(rec);
  } else if (!holds && open) {
    open.closed_day = day;
    ex.delete(a.advisory_id);
  }
}
const holdsNow = (a, ent) => !a.withdrawn && ent !== undefined && inAny(a.eco, ent.p, a.ranges);
// Full derivation for one pair from the scan and advisory timelines (used when a late scan is inserted).
function pairIntervals(dep, a) {
  const scans = dep.scans, evs = a.events;
  const out = [];
  let i = 0, j = 0, run, ast = null, open = null;
  while (i < scans.length || j < evs.length) {
    let takeScan;
    if (i >= scans.length) takeScan = false;
    else if (j >= evs.length) takeScan = true;
    else takeScan = scans[i].day < evs[j].day || (scans[i].day === evs[j].day && scans[i].seq < evs[j].seq);
    let day;
    if (takeScan) { run = scans[i].packages.get(a.pk); day = scans[i].day; i++; }
    else { ast = evs[j]; day = ast.day; j++; }
    const h = ast !== null && ast.active && run !== undefined && inAny(a.eco, run.p, ast.ranges);
    if (h && !open) { open = { opened_day: day, closed_day: null }; out.push(open); }
    else if (!h && open) { open.closed_day = day; open = null; }
  }
  return out;
}
function rebuildDeployment(dep) {
  const ex = S.exposures.get(dep.deployment_id), all = S.expAll.get(dep.deployment_id);
  ex.clear();
  all.clear();
  for (const pk of dep.everPk) {
    for (const advId of S.advByPkg.get(pk) || []) {
      const a = S.advisories.get(advId);
      const iv = pairIntervals(dep, a);
      if (!iv.length) continue;
      all.set(advId, iv);
      if (iv[iv.length - 1].closed_day === null) ex.set(advId, iv[iv.length - 1]);
    }
  }
}
// A scan that is not late: everything before it is already in place, so only its own moment changes.
function scanNow(dep, oldPackages, day) {
  const pks = new Set([...oldPackages.keys(), ...dep.packages.keys()]);
  for (const pk of pks) {
    for (const advId of S.advByPkg.get(pk) || []) {
      const a = S.advisories.get(advId);
      setHolds(dep, a, holdsNow(a, dep.packages.get(pk)), day);
    }
  }
}
// An advisory event (publication, amendment, withdrawal) is always the latest moment.
function advisoryNow(a, day) {
  for (const depId of S.depOrder) {
    const dep = S.deployments.get(depId);
    setHolds(dep, a, holdsNow(a, dep.packages.get(a.pk)), day);
  }
}
const isFrozen = (depId, day) => S.freezes.get(depId).some(([f, u]) => day >= f && day <= u);

// Plan evaluation: for each deployment/package with an open exposure, every candidate release
// (newer, not yanked) that closes at least one exposure, with its net weight benefit on the plan day.
function planPairs(day) {
  const w = day % 7;
  const memo = new Map();
  const containing = (pk, eco, rel, idx) => {
    const k = pk + '#' + idx;
    let s = memo.get(k);
    if (!s) {
      s = new Set();
      for (const advId of S.advByPkg.get(pk) || []) { const aa = S.advisories.get(advId); if (!aa.withdrawn && inAny(eco, rel.p, aa.ranges)) s.add(advId); }
      memo.set(k, s);
    }
    return s;
  };
  const pairs = [];
  for (const depId of S.depOrder) {
    const dep = S.deployments.get(depId);
    if (!dep.windows.includes(w) || isFrozen(depId, day)) continue;
    const ex = S.exposures.get(depId);
    if (ex.size === 0) continue;
    const byPkg = new Map();
    for (const [advId, e] of ex) {
      const a = S.advisories.get(advId);
      if (!byPkg.has(a.pk)) byPkg.set(a.pk, []);
      byPkg.get(a.pk).push([a, e]);
    }
    for (const [pk, list] of byPkg) {
      const cur = dep.packages.get(pk);
      const eco = cur.eco;
      const opts = [];
      const rels = S.releases.get(pk) || [];
      for (let i = 0; i < rels.length; i++) {
        const rel = rels[i];
        if (rel.yanked || cmpM(eco, rel.p, cur.p) <= 0) continue;
        const hit = containing(pk, eco, rel, i);
        let closed = 0, gain = 0;
        for (const [a, e] of list) if (!hit.has(a.advisory_id)) { closed++; gain += weight(dep, a, e, day); }
        if (closed === 0) continue;
        let cost = 0;
        for (const advId of hit) {
          if (ex.has(advId)) continue;
          const a = S.advisories.get(advId);
          cost += dep.criticality * a.severity * (a.exploited_day !== null && a.exploited_day <= day ? 10 : 1);
        }
        opts.push({ rel, i, net: gain - cost, eco });
      }
      if (opts.length) pairs.push({ dep: depId, pk, eco, package: cur.package, opts });
    }
  }
  return pairs;
}
function bestOpt(opts, eco) {
  let best = null;
  for (const o of opts) {
    if (best === null || o.net > best.net || (o.net === best.net && cmp(eco, o.rel.p, best.rel.p) > 0)) best = o;
  }
  return best;
}

// Stage-1 policy (plain only, one slot per upgrade); kept for replaying stage-1 exports exactly.
function computePlanV1(day, slots) {
  const items = [];
  for (const p of planPairs(day)) {
    const b = bestOpt(p.opts, p.eco);
    items.push({ net: b.net, deployment_id: p.dep, package: p.package, version: b.rel.text });
  }
  items.sort((a, b) => (b.net - a.net) || cmpStr(a.deployment_id, b.deployment_id) || cmpStr(a.package, b.package));
  const chosen = items.slice(0, slots).map(({ deployment_id, package: p, version }) => ({ deployment_id, package: p, version }));
  chosen.sort((a, b) => cmpStr(a.deployment_id, b.deployment_id) || cmpStr(a.package, b.package));
  return chosen;
}

function computePlanV2(day, slots) {
  const pairs = planPairs(day);
  const chosen = new Map(); // pair -> opt
  const bought = new Map(); // pk -> Set(release index)
  const covered = new Map(); // pair -> best net among bought
  let used = 0;
  const byPk = new Map();
  for (const p of pairs) {
    if (p.eco === 'plain') continue;
    if (!byPk.has(p.pk)) byPk.set(p.pk, []);
    byPk.get(p.pk).push(p);
  }
  const better = (x, y) => y === null || x.value > y.value ||
    (x.value === y.value && (x.count > y.count || (x.count === y.count && x.tie < y.tie)));
  // plain: one slot per upgrade; each pair's value is fixed, so rank them once
  const plainList = [];
  for (const p of pairs) {
    if (p.eco !== 'plain') continue;
    const o = bestOpt(p.opts, p.eco);
    plainList.push({ kind: 'plain', pair: p, opt: o, value: o.net, count: 1, tie: p.dep + '\u0000' + p.pk });
  }
  plainList.sort((x, y) => (better(x, y) ? -1 : better(y, x) ? 1 : 0));
  let ptr = 0;
  // non-plain: best purchase per package, recomputed only when that package buys a version
  const bestNp = (pk) => {
    const have = bought.get(pk) || new Set();
    const agg = new Map();
    for (const p of byPk.get(pk)) {
      const cov = covered.get(p);
      for (const o of p.opts) {
        if (have.has(o.i)) continue;
        let a = agg.get(o.i);
        if (!a) { a = { value: 0, count: 0, fresh: 0, rel: o.rel }; agg.set(o.i, a); }
        if (cov === undefined) { a.value += o.net; a.fresh++; a.count++; }
        else if (o.net > cov) { a.value += o.net - cov; a.count++; }
      }
    }
    let best = null;
    for (const [i, a] of agg) {
      if (a.fresh === 0) continue;
      const pur = { kind: 'np', pk, i, value: a.value, count: a.count, tie: pk + '\u0000' + a.rel.text };
      if (better(pur, best)) best = pur;
    }
    return best;
  };
  const npBest = new Map();
  for (const pk of byPk.keys()) npBest.set(pk, bestNp(pk));
  while (used < slots) {
    let bestPurchase = ptr < plainList.length ? plainList[ptr] : null;
    for (const pur of npBest.values()) if (pur && better(pur, bestPurchase)) bestPurchase = pur;
    if (bestPurchase === null) break;
    used++;
    if (bestPurchase.kind === 'plain') { chosen.set(bestPurchase.pair, bestPurchase.opt); ptr++; }
    else {
      if (!bought.has(bestPurchase.pk)) bought.set(bestPurchase.pk, new Set());
      bought.get(bestPurchase.pk).add(bestPurchase.i);
      for (const p of byPk.get(bestPurchase.pk)) {
        const o = p.opts.find((x) => x.i === bestPurchase.i);
        if (o && (covered.get(p) === undefined || o.net > covered.get(p))) covered.set(p, o.net);
      }
      npBest.set(bestPurchase.pk, bestNp(bestPurchase.pk));
    }
  }
  for (const [pk, plist] of byPk) {
    const have = bought.get(pk);
    if (!have) continue;
    for (const p of plist) {
      const o = bestOpt(p.opts.filter((x) => have.has(x.i)), p.eco);
      if (o) chosen.set(p, o);
    }
  }
  const out = [];
  for (const [p, o] of chosen) out.push({ deployment_id: p.dep, ecosystem: p.eco, package: p.package, version: o.rel.text });
  out.sort((a, b) => cmpStr(a.deployment_id, b.deployment_id) || cmpStr(a.ecosystem, b.ecosystem) || cmpStr(a.package, b.package));
  return out;
}


// ---------- stage-3 planner: dependency-aware ----------
// A deployment's upgrades are carried out together. Per deployment the planner builds "moves":
// sets of upgrades that are valid together (rule 3) and close at least one open exposure; it
// then spends slots on moves, re-deriving a deployment's moves after each one is taken so that
// further extensions (rule 4) are always found while slots remain.
let planCounter = 0;
function computePlan(day, slots) {
  if (REPLAY) return [];
  if (LEG === 1) return computePlanV1(day, slots);
  if (LEG === 2) return computePlanV2(day, slots);
  return computePlanDeps(day, slots);
}
// LEG 3 (stage-3 replay) keeps its time-based safety net; the current planner is bounded by work done.
const NODE_BUDGET = 300000;
function computePlanDeps(day, slots) {
  const legacy = LEG === 3;
  const deadline = Date.now() + 850;
  let workNodes = 0;
  const overBudget = () => (legacy ? Date.now() > deadline : workNodes > NODE_BUDGET);
  const w = day % 7;
  const memo = new Map();
  const containing = (pk, eco, rel, idx) => {
    const k = pk + '#' + idx;
    let st = memo.get(k);
    if (!st) {
      st = new Set();
      for (const advId of S.advByPkg.get(pk) || []) { const aa = S.advisories.get(advId); if (!aa.withdrawn && inAny(eco, rel.p, aa.ranges)) st.add(advId); }
      memo.set(k, st);
    }
    return st;
  };
  const sortedMemo = new Map();
  const sortedRels = (pk, eco) => {
    let l = sortedMemo.get(pk);
    if (!l) {
      l = (S.releases.get(pk) || []).map((rel, i) => ({ rel, i })).filter((x) => !x.rel.yanked)
        .sort((a, b) => cmp(eco, a.rel.p, b.rel.p));
      sortedMemo.set(pk, l);
    }
    return l;
  };
  const bought = new Set();
  const keyCtxs = new Map(); // np key -> Set(ctx)
  const ctxs = [];
  for (const depId of S.depOrder) {
    const dep = S.deployments.get(depId);
    if (!dep.windows.includes(w) || isFrozen(depId, day)) continue;
    const ex = S.exposures.get(depId);
    if (ex.size === 0) continue;
    const openByPk = new Map();
    for (const [advId, e] of ex) {
      // an exposure accepted on the plan's day is not counted (rule 4)
      if (!legacy && S.acc.size && acceptedUntil(depId, advId, day) !== null) continue;
      const a = S.advisories.get(advId);
      if (!openByPk.has(a.pk)) openByPk.set(a.pk, []);
      openByPk.get(a.pk).push([a, e]);
    }
    if (openByPk.size === 0) continue;
    const reqBy = new Map();
    for (const [rk, ent] of dep.packages) {
      for (const q of ent.rel ? ent.rel.requires : []) {
        if (!dep.packages.has(q.pk)) continue;
        if (!reqBy.has(q.pk)) reqBy.set(q.pk, []);
        reqBy.get(q.pk).push({ rk, q });
      }
    }
    ctxs.push({ dep, ex, ents: dep.packages, openByPk, reqBy, U: new Map(), candCache: new Map(), moves: [],
      dirty: true, best: null, bestCost: 0, zero: null, ver: 0 });
  }

  const candList = (ctx, pk) => {
    let l = ctx.candCache.get(pk);
    if (l) return l;
    l = [];
    const cur = ctx.ents.get(pk);
    const eco = cur.eco;
    const list = ctx.openByPk.get(pk) || [];
    for (const { rel, i } of sortedRels(pk, eco)) {
      if (cmpM(eco, rel.p, cur.p) <= 0) continue;
      const hit = containing(pk, eco, rel, i);
      let closed = 0, gain = 0, cost = 0;
      for (const [a, e] of list) if (!hit.has(a.advisory_id)) { closed++; gain += weight(ctx.dep, a, e, day); }
      for (const advId of hit) {
        if (ctx.ex.has(advId)) continue;
        const a = S.advisories.get(advId);
        cost += ctx.dep.criticality * a.severity * (a.exploited_day !== null && a.exploited_day <= day ? 10 : 1);
      }
      l.push({ pk, eco, rel, i, net: gain - cost, closed, key: pk + '#' + i });
    }
    ctx.candCache.set(pk, l);
    return l;
  };

  // rule 3, third sentence, for the deployment's upgrades `upg` (pk -> candidate) carried out together
  const check = (ctx, upg) => {
    for (const [pk, c] of upg) {
      const eco = c.eco;
      for (const q of c.rel.requires) {
        const qe = ctx.ents.get(q.pk);
        if (!qe) return { kind: 'A', unfixable: true };
        const qv = upg.has(q.pk) ? upg.get(q.pk).rel.p : qe.p;
        if (!inRange(eco, qv, q)) return { kind: 'A', qpk: q.pk, q };
      }
    }
    for (const [pk, c] of upg) {
      const list = ctx.reqBy.get(pk);
      if (!list) continue;
      for (const { rk, q } of list) {
        if (upg.has(rk)) continue;
        if (!inRange(c.eco, c.rel.p, q)) return { kind: 'B', rk, q, qpk: pk };
      }
    }
    return null;
  };
  const pick = (l) => {
    if (l.length <= 4) return l;
    return [l[0], l[1], l[l.length - 2], l[l.length - 1]];
  };
  const pickSmall = (l) => (l.length <= 2 ? l : [l[0], l[l.length - 1]]);

  const genMoves = (ctx) => {
    const moves = [];
    const seen = new Set();
    // small deployments are searched exhaustively; larger ones within a node budget
    let budget = ctx.ents.size <= 8 ? 400 : 30;
    const emit = (T) => {
      const items = [...T.values()].sort((a, b) => cmpStr(a.key, b.key));
      const key = items.map((x) => x.key).join('|');
      if (seen.has(key)) return;
      seen.add(key);
      let value = 0, closes = 0;
      for (const it of items) { value += it.net; closes += it.closed; }
      if (closes > 0) moves.push({ ctx, items, value, tie: ctx.dep.deployment_id + '\u0000' + key });
    };
    const expand = (T) => {
      if (budget-- <= 0 || moves.length >= 300) return;
      const upg = new Map(ctx.U);
      for (const [k, c] of T) upg.set(k, c);
      const v = check(ctx, upg);
      if (!v) { emit(T); return; }
      if (v.unfixable) return;
      if (v.kind === 'A') {
        if (upg.has(v.qpk)) return;
        const eco = ctx.ents.get(v.qpk).eco;
        const opts = candList(ctx, v.qpk).filter((c) => inRange(eco, c.rel.p, v.q));
        for (const c of (ctx.ents.size <= 8 ? pick : pickSmall)(opts)) { const T2 = new Map(T); T2.set(v.qpk, c); expand(T2); }
      } else {
        if (upg.has(v.rk)) return;
        const opts = candList(ctx, v.rk).filter((c) => {
          const lq = c.rel.requires.find((x) => x.pk === v.qpk);
          return !lq || inRange(c.eco, upg.get(v.qpk).rel.p, lq);
        });
        for (const c of (ctx.ents.size <= 8 ? pick : pickSmall)(opts)) { const T2 = new Map(T); T2.set(v.rk, c); expand(T2); }
      }
    };
    for (const pk of [...ctx.openByPk.keys()].sort(cmpStr)) {
      if (ctx.U.has(pk)) continue;
      for (const c of candList(ctx, pk)) if (c.closed > 0) expand(new Map([[pk, c]]));
    }
    ctx.moves = moves;
    for (const m of moves) for (const it of m.items) if (it.eco !== 'plain') {
      if (!keyCtxs.has(it.key)) keyCtxs.set(it.key, new Set());
      keyCtxs.get(it.key).add(ctx);
    }
    ctx.dirty = true;
  };

  // ---- exact search (used when slots remain after the fast pass) ----
  // Releases of a package are partitioned into intervals by every range bound that mentions the package
  // (advisory ranges and requirement ranges); two releases in one interval with the same requirement list
  // behave identically for rules 3 and 4, so one oldest and one newest representative per group is enough.
  const planId = ++planCounter;
  let bpIndex = null;
  const bounds = (pk) => {
    if (!bpIndex) {
      bpIndex = new Map();
      const add = (k, p) => { if (!p) return; let l = bpIndex.get(k); if (!l) { l = []; bpIndex.set(k, l); } l.push(p); };
      for (const list of S.releases.values()) for (const rel of list) for (const q of rel.requires) { add(q.pk, q.ip); add(q.pk, q.fp); }
      for (const a of S.advisories.values()) for (const r of a.ranges) { add(a.pk, r.ip); add(a.pk, r.fp); }
    }
    return bpIndex.get(pk) || [];
  };
  const groupKey = (c) => {
    const rel = c.rel;
    if (rel.gk === undefined || rel.gkPlan !== planId) {
      let n = 0;
      for (const b of bounds(c.pk)) if (cmpM(c.eco, b, rel.p) <= 0) n++;
      if (rel.sig === undefined) rel.sig = rel.requires.map((q) => q.pk + ':' + q.introduced + ':' + q.fixed).join(';');
      rel.gk = n + '|' + rel.sig;
      rel.gkPlan = planId;
    }
    return rel.gk;
  };
  const reps = (list) => {
    const m = new Map();
    for (const c of list) {
      const g = groupKey(c);
      const e = m.get(g);
      if (!e) m.set(g, { first: c, last: c }); else e.last = c;
    }
    const out = [];
    for (const e of m.values()) { out.push(e.first); if (e.last !== e.first) out.push(e.last); }
    // members whose shared slot is already bought are free, so they stay candidates too
    for (const c of list) if (c.eco !== 'plain' && bought.has(c.key) && !out.includes(c)) out.push(c);
    return out;
  };
  const exactGen = (ctx, leftNow) => {
    const have = new Set([...ctx.singles, ...ctx.multi].map((m) => m.items.map((x) => x.key).join('|')));
    const found = [];
    const seen = new Set();
    let nodes = 0;
    ctx.costRej = false;
    // small deployments are searched to the end; large ones within a bounded effort (free extensions are numerous)
    const nodeCap = ctx.ents.size <= 8 ? 4000 : leftNow > 0 ? 600 : 40;
    const dfs = (T) => {
      if (++nodes > nodeCap || found.length >= 200) return;
      workNodes++;
      if ((nodes & 63) === 0 && overBudget()) { nodes = 1e9; return; }
      let cost = 0;
      for (const it of T.values()) if (it.eco === 'plain' || !bought.has(it.key)) cost++;
      if (cost > leftNow) { ctx.costRej = true; return; }
      let items = null, key = null;
      if (T.size > 1) {
        items = [...T.values()].sort((a, b) => cmpStr(a.key, b.key));
        key = items.map((x) => x.key).join('|');
        if (seen.has(key)) return;
        seen.add(key);
      }
      let upg = T;
      if (ctx.U.size > 0) { upg = new Map(ctx.U); for (const [k, c] of T) upg.set(k, c); }
      const v = check(ctx, upg);
      if (!v) {
        if (items === null) { items = [...T.values()]; key = items[0].key; }
        if (!have.has(key)) {
          have.add(key);
          let value = 0;
          for (const it of items) value += it.net;
          found.push({ ctx, items, value, tie: ctx.dep.deployment_id + '\u0000' + key });
        }
        return;
      }
      if (v.unfixable) return;
      const room = leftNow - cost;
      const affordable = (c) => room > 0 || (c.eco !== 'plain' && bought.has(c.key));
      if (v.kind === 'A') {
        if (upg.has(v.qpk)) return;
        const eco = ctx.ents.get(v.qpk).eco;
        const opts = candList(ctx, v.qpk).filter((c) => affordable(c) && inRange(eco, c.rel.p, v.q));
        for (const c of reps(opts)) { const T2 = new Map(T); T2.set(v.qpk, c); dfs(T2); }
      } else {
        if (upg.has(v.rk)) return;
        const opts = candList(ctx, v.rk).filter((c) => {
          if (!affordable(c)) return false;
          const lq = c.rel.requires.find((x) => x.pk === v.qpk);
          return !lq || inRange(c.eco, upg.get(v.qpk).rel.p, lq);
        });
        for (const c of reps(opts)) { const T2 = new Map(T); T2.set(v.rk, c); dfs(T2); }
      }
    };
    for (const pk of [...ctx.openByPk.keys()].sort(cmpStr)) {
      if (ctx.U.has(pk)) continue;
      const starts = candList(ctx, pk).filter((x) => x.closed > 0 && (leftNow > 0 || (x.eco !== 'plain' && bought.has(x.key))));
      for (const c of reps(starts)) dfs(new Map([[pk, c]]));
    }
    return found;
  };
  // singles (one upgrade) are ranked once; multi-upgrade moves are evaluated on demand
  const finishCtx = (ctx) => {
    ctx.singles = []; ctx.multi = []; ctx.zeroList = []; ctx.ptr = 0; ctx.singleByKey = new Map();
    for (const m of ctx.moves) {
      if (m.items.length === 1) {
        const it = m.items[0];
        m.num = m.value + (it.eco !== 'plain' ? (agg.get(it.key) || 0) - Math.max(0, m.value) : 0);
        ctx.singles.push(m);
        ctx.singleByKey.set(it.key, m);
        if (it.eco !== 'plain' && bought.has(it.key)) ctx.zeroList.push(m);
      } else ctx.multi.push(m);
    }
    if (ctx.multi.length > 12) {
      ctx.multi.sort((a, b) => (b.value - a.value) || (a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0));
      ctx.multi.length = 12;
    }
    ctx.singles.sort((a, b) => (b.num - a.num) || (a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0));
    ctx.dirty = true;
  };
  const agg = new Map();
  for (const ctx of ctxs) genMoves(ctx);

  // potential of buying a shared (non-plain) slot: what other deployments' single upgrades to the same version gain
  for (const ctx of ctxs) {
    for (const m of ctx.moves) {
      if (m.items.length === 1 && m.items[0].eco !== 'plain') {
        const k = m.items[0].key;
        agg.set(k, (agg.get(k) || 0) + Math.max(0, m.value));
      }
    }
  }
  for (const ctx of ctxs) finishCtx(ctx);
  const costOf = (m) => {
    let c = 0;
    for (const it of m.items) if (it.eco === 'plain' || !bought.has(it.key)) c++;
    return c;
  };
  const bonusOf = (m) => {
    let b = 0;
    for (const it of m.items) {
      if (it.eco === 'plain' || bought.has(it.key)) continue;
      b += (agg.get(it.key) || 0) - (m.items.length === 1 ? Math.max(0, it.net) : 0);
    }
    return b;
  };
  let left = slots;
  const stillValid = (ctx, m) => {
    if (m.vv === ctx.ver) return m.ok;
    m.vv = ctx.ver;
    m.ok = false;
    for (const x of m.items) if (ctx.U.has(x.pk)) return false;
    if (ctx.U.size === 0) { m.ok = true; return true; } // generated against an empty U: valid by construction
    const upg = new Map(ctx.U);
    for (const x of m.items) upg.set(x.pk, x);
    m.ok = check(ctx, upg) === null;
    return m.ok;
  };
  const refresh = (ctx) => {
    ctx.best = null; ctx.zero = null; ctx.bestCost = 0;
    const setZero = (m) => {
      if (ctx.zero === null || m.value > ctx.zero.value || (m.value === ctx.zero.value && m.tie < ctx.zero.tie)) ctx.zero = m;
    };
    while (ctx.ptr < ctx.singles.length) {
      const m = ctx.singles[ctx.ptr];
      const it = m.items[0];
      if ((it.eco !== 'plain' && bought.has(it.key)) || !stillValid(ctx, m)) { ctx.ptr++; continue; }
      ctx.best = { m, num: m.num }; ctx.bestCost = 1;
      break;
    }
    for (const m of ctx.zeroList) if (stillValid(ctx, m)) setZero(m);
    for (const m of ctx.multi) {
      if (!stillValid(ctx, m)) continue;
      const c = costOf(m);
      if (c === 0) { setZero(m); continue; }
      if (c > left) continue;
      const num = m.value + bonusOf(m);
      if (ctx.best === null || num * ctx.bestCost > ctx.best.num * c || (num * ctx.bestCost === ctx.best.num * c && m.tie < ctx.best.m.tie)) {
        ctx.best = { m, num }; ctx.bestCost = c;
      }
    }
    ctx.dirty = false;
  };
  // note: ctx.best is {m, num}; comparison uses bestCost, set after the comparison above
  const apply = (ctx, m) => {
    for (const it of m.items) {
      ctx.U.set(it.pk, it);
      if (it.eco !== 'plain' && !bought.has(it.key)) {
        bought.add(it.key);
        for (const o of keyCtxs.get(it.key) || []) {
          const sm = o.singleByKey.get(it.key);
          if (sm) o.zeroList.push(sm);
          o.dirty = true;
        }
      }
    }
    // a full re-derivation (which finds extensions that need the new upgrades) runs once nothing is left to take
    ctx.ver++;
    ctx.stale = true;
    ctx.dirty = true;
  };
  for (;;) {
    let chosen = null, chosenCtx = null;
    if (left > 0) {
      for (const ctx of ctxs) {
        if (ctx.dirty || (ctx.best && ctx.bestCost > left)) refresh(ctx);
        if (!ctx.best) continue;
        if (chosen === null || ctx.best.num * chosen.cost > chosen.num * ctx.bestCost ||
            (ctx.best.num * chosen.cost === chosen.num * ctx.bestCost && ctx.best.m.tie < chosen.m.tie)) {
          chosen = { m: ctx.best.m, num: ctx.best.num, cost: ctx.bestCost }; chosenCtx = ctx;
        }
      }
    }
    if (chosen) { left -= chosen.cost; apply(chosenCtx, chosen.m); continue; }
    let z = null, zc = null;
    for (const ctx of ctxs) {
      if (ctx.dirty) refresh(ctx);
      if (!ctx.zero) continue;
      if (z === null || ctx.zero.value > z.value || (ctx.zero.value === z.value && ctx.zero.tie < z.tie)) { z = ctx.zero; zc = ctx; }
    }
    if (!z) {
      let again = false;
      // with no slots left only free (already bought) extensions can matter; the exact pass below covers them
      if (left > 0) for (const ctx of ctxs) if (ctx.stale) { ctx.stale = false; genMoves(ctx); finishCtx(ctx); again = true; }
      if (again) continue;
      let added = false;
      if (left > 0 || bought.size > 0) {
        for (const ctx of ctxs) {
          const sg = ctx.ver + (ctx.costRej ? ':' + bought.size : '');
          if (ctx.exactSig === sg) continue;
          if (overBudget()) break;
          const found = exactGen(ctx, left);
          ctx.exactSig = ctx.ver + (ctx.costRej ? ':' + bought.size : '');
          if (found.length) {
            // free extensions are forced by rule 4 and cost nothing: take them here, best first
            const free = found.filter((m) => costOf(m) === 0)
              .sort((a, b) => (b.value - a.value) || (a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0));
            for (const m of free) if (stillValid(ctx, m) && costOf(m) === 0) { apply(ctx, m); added = true; }
            for (const m of found) {
              if (costOf(m) === 0) continue;
              ctx.moves.push(m);
              for (const it of m.items) if (it.eco !== 'plain') {
                if (!keyCtxs.has(it.key)) keyCtxs.set(it.key, new Set());
                keyCtxs.get(it.key).add(ctx);
              }
            }
            finishCtx(ctx);
            added = true;
          }
        }
      }
      if (added) continue;
      break;
    }
    apply(zc, z);
  }
  const out = [];
  for (const ctx of ctxs) {
    for (const it of ctx.U.values()) {
      out.push({ deployment_id: ctx.dep.deployment_id, ecosystem: it.eco, package: ctx.ents.get(it.pk).package, version: it.rel.text });
    }
  }
  out.sort((a, b) => cmpStr(a.deployment_id, b.deployment_id) || cmpStr(a.ecosystem, b.ecosystem) || cmpStr(a.package, b.package));
  return out;
}

// ---------- request handling ----------
const R = (status, body, record) => ({ status, body, record: !!record });
const err = (status, code, message) => R(status, { error: { code, message } });

function parseBody(raw) {
  let b;
  try { b = JSON.parse(raw); } catch (e) { bad('malformed body'); }
  if (!isObj(b)) bad('body must be an object');
  return b;
}

function route(method, p) {
  let m;
  if (method === 'GET' && p === '/health') return { name: 'health' };
  if (method === 'GET' && p === '/exposures') return { name: 'exposures' };
  if (method === 'GET' && p === '/summary') return { name: 'summary' };
  if (method === 'POST' && p === '/releases') return { name: 'releases' };
  if (method === 'POST' && p === '/yanks') return { name: 'yanks' };
  if (method === 'POST' && p === '/freezes') return { name: 'freezes' };
  if (method === 'POST' && p === '/acceptances') return { name: 'acceptances' };
  if (method === 'POST' && p === '/advisories') return { name: 'advisories' };
  if (method === 'POST' && p === '/tokens') return { name: 'tokens' };
  if (method === 'POST' && p === '/plans') return { name: 'plans' };
  if (method === 'GET' && (m = /^\/advisories\/([^/]+)$/.exec(p))) return { name: 'getAdvisory', id: m[1] };
  if (method === 'POST' && (m = /^\/advisories\/([^/]+)\/exploited$/.exec(p))) return { name: 'exploited', id: m[1] };
  if (method === 'POST' && (m = /^\/advisories\/([^/]+)\/amendments$/.exec(p))) return { name: 'amendments', id: m[1] };
  if (method === 'POST' && (m = /^\/advisories\/([^/]+)\/withdrawal$/.exec(p))) return { name: 'withdrawal', id: m[1] };
  if (method === 'GET' && (m = /^\/deployments\/([^/]+)$/.exec(p))) return { name: 'getDeployment', id: m[1] };
  if (method === 'POST' && (m = /^\/deployments\/([^/]+)\/scans$/.exec(p))) return { name: 'scans', id: m[1] };
  if (method === 'POST' && (m = /^\/deployments\/([^/]+)\/changes$/.exec(p))) return { name: 'changes', id: m[1] };
  return null;
}

const ROLES = {
  releases: ['feed'], yanks: ['feed'], advisories: ['feed'], exploited: ['feed'], scans: ['scanner'],
  getDeployment: ['team', 'ops'], changes: ['ops'], exposures: ['team', 'ops'], plans: ['ops'],
  freezes: ['team', 'ops'], acceptances: ['team', 'ops'], amendments: ['feed'], withdrawal: ['feed'], tokens: ['ops'], getAdvisory: ['ops'], summary: ['ops'],
};

// req: {method, path, query (URLSearchParams), token, key, raw}
function handle(req) {
  const rt = route(req.method, req.path);
  if (!rt) return err(404, 'not_found', 'no such route');
  if (rt.name === 'health') return R(200, { status: 'ok' });
  const caller = S.tokens.get(req.token);
  if (req.token === undefined || !caller) return err(401, 'unauthenticated', 'missing or unknown token');
  if (!ROLES[rt.name].includes(caller.role)) return err(403, 'forbidden', 'not allowed');

  let dep, adv;
  if (rt.name === 'getDeployment' || rt.name === 'scans' || rt.name === 'changes') {
    dep = S.deployments.get(rt.id);
    if (!dep || (caller.role === 'team' && dep.team_id !== caller.team_id)) return err(404, 'not_found', 'unknown deployment');
  }
  if (rt.name === 'getAdvisory' || rt.name === 'exploited' || rt.name === 'amendments' || rt.name === 'withdrawal') {
    adv = S.advisories.get(rt.id);
    if (!adv) return err(404, 'not_found', 'unknown advisory');
  }

  try {
    switch (rt.name) {
      case 'getDeployment': { const ao = parseAsOf(req.query); return R(200, { deployment: depOut(dep, viewAt(dep, ao)) }); }
      case 'getAdvisory': return R(200, { advisory: advOut(adv) });
      case 'summary': return summary(req);
      case 'exposures': return listExposures(req, caller);
      default: return mutate(rt, req, caller, dep, adv);
    }
  } catch (e) {
    if (e instanceof VErr) return err(422, 'validation_failed', e.message);
    throw e;
  }
}

// Open exposures of a deployment at the end of day d (null = now): [advId, record] sorted by advisory id.
function exposuresAt(depId, d) {
  if (d === null) return [...S.exposures.get(depId)].sort((x, y) => cmpStr(x[0], y[0]));
  const out = [];
  for (const [advId, list] of S.expAll.get(depId)) {
    for (const rec of list) if (rec.opened_day <= d && (rec.closed_day === null || rec.closed_day > d)) out.push([advId, rec]);
  }
  return out.sort((x, y) => cmpStr(x[0], y[0]));
}
function parseAsOf(q) {
  if (!q.has('as_of')) return null;
  const t = q.get('as_of');
  if (!/^[0-9]{1,15}$/.test(t)) bad('as_of');
  const n = parseInt(t, 10);
  if (n > S.hday || n < S.minAsOf) bad('as_of');
  return n;
}
// `known` (with as_of): the state as it was when the service had accepted only the requests before its
// first request dated after `known`. Returns the state to read from (null = the present one).
function parseKnown(q, asOf) {
  if (!q.has('known')) return undefined;
  if (asOf === null) bad('known');
  const t = q.get('known');
  if (!/^[0-9]{1,15}$/.test(t)) bad('known');
  const n = parseInt(t, 10);
  if (n < asOf || n > S.hday || n < S.minKnown) bad('known');
  let k = -1;
  for (let i = 0; i < S.accDays.length; i++) if (S.accDays[i] > n) { k = i; break; }
  return k < 0 ? null : knownState(k);
}
function withState(st, fn) {
  if (!st) return fn();
  const saved = S;
  S = st;
  try { return fn(); } finally { S = saved; }
}

function summary(req) {
  const asOf = parseAsOf(req.query);
  const known = parseKnown(req.query, asOf);
  return withState(known, () => summaryAt(asOf));
}
function summaryAt(asOf) {
  const d = asOf === null ? S.hday : asOf;
  let open = 0, overdue = 0, exploited = 0, risk = 0;
  for (const depId of S.depOrder) {
    const dep = S.deployments.get(depId);
    const crit = asOf === null ? dep.criticality : viewAt(dep, d).criticality;
    for (const [advId, e] of exposuresAt(depId, asOf)) {
      const a = S.advisories.get(advId);
      open++;
      const accepted = acceptedUntil(depId, advId, d) !== null;
      if (!accepted && d > fixBy(a, e, d)) overdue++;
      if (a.exploited_day !== null && a.exploited_day <= d) exploited++;
      risk += weight(dep, a, e, d, crit);
    }
  }
  return R(200, { day: d, open_exposures: open, overdue, exploited_open: exploited, risk });
}

function listExposures(req, caller) {
  const q = req.query;
  let only = null;
  if (q.has('deployment_id')) {
    const id = q.get('deployment_id');
    const dep = S.deployments.get(id);
    if (!dep || (caller.role === 'team' && dep.team_id !== caller.team_id)) return err(404, 'not_found', 'unknown deployment');
    only = id;
  }
  let limit = 100;
  if (q.has('limit')) {
    const l = q.get('limit');
    if (!/^[0-9]{1,9}$/.test(l)) bad('limit');
    limit = parseInt(l, 10);
    if (limit < 1 || limit > 500) bad('limit');
  }
  let after = null;
  if (q.has('after')) {
    const parts = q.get('after').split('/');
    if (parts.length !== 2 || !isId(parts[0]) || !isId(parts[1])) bad('after');
    after = parts;
  }
  const asOf = parseAsOf(q);
  const known = parseKnown(q, asOf);
  let eco = null;
  if (q.has('ecosystem')) {
    eco = q.get('ecosystem');
    if (!ECOS.includes(eco)) bad('ecosystem');
  }
  return withState(known, () => listAt(caller, only, limit, after, asOf, eco));
}
function listAt(caller, only, limit, after, asOf, eco) {
  const out = [];
  let more = false;
  const deps = only ? [only] : S.depOrder;
  outer:
  for (const depId of deps) {
    const dep = S.deployments.get(depId);
    if (caller.role === 'team' && dep.team_id !== caller.team_id) continue;
    if (after && cmpStr(depId, after[0]) < 0) continue;
    const list = exposuresAt(depId, asOf);
    if (list.length === 0) continue;
    const v = viewAt(dep, asOf);
    let g = null;
    for (const [advId, rec] of list) {
      if (after && depId === after[0] && cmpStr(advId, after[1]) <= 0) continue;
      if (eco !== null && S.advisories.get(advId).eco !== eco) continue;
      if (out.length === limit) { more = true; break outer; }
      if (LEG === 0 && g === null) g = asOf === null ? (dep.graph || (dep.graph = buildGraph(dep.packages))) : buildGraph(v.packages);
      out.push(expOut(dep, advId, rec, v, asOf, g));
    }
  }
  return R(200, { exposures: out, has_more: more });
}

function getEco(b) {
  if (!('ecosystem' in b)) return 'plain';
  if (!isStr(b.ecosystem) || !ECOS.includes(b.ecosystem)) bad('ecosystem');
  return b.ecosystem;
}
const mustVer = (eco, v) => { const p = parseVersion(eco, v); if (!p) bad('version'); return p; };
function findRelease(pk, eco, p) {
  const list = S.releases.get(pk);
  if (!list) return null;
  for (const r of list) if (cmp(eco, r.p, p) === 0) return r;
  return null;
}

function mutate(rt, req, caller, dep, adv) {
  const b = parseBody(req.raw);
  let v;
  switch (rt.name) {
    case 'releases': {
      if (!hasOnly(b, ['ecosystem', 'package', 'version', 'day', 'requires']) || !isPkg(b.package) || !isDay(b.day)) bad();
      const eco = getEco(b);
      const reqs = [];
      if ('requires' in b) {
        if (!Array.isArray(b.requires) || b.requires.length > 10) bad('requires');
        const seen = new Set();
        for (const r of b.requires) {
          if (!isObj(r) || !hasOnly(r, ['package', 'range']) || !isPkg(r.package) || !isObj(r.range)) bad('requires');
          if (r.package === b.package || seen.has(r.package)) bad('requires');
          seen.add(r.package);
          const g = r.range;
          if (!hasOnly(g, ['introduced', 'fixed']) || !('introduced' in g) || !('fixed' in g)) bad('requires');
          const rr = { name: r.package, pk: pkey(eco, r.package), introduced: g.introduced, fixed: g.fixed, ip: null, fp: null };
          if (g.introduced !== null) rr.ip = mustVer(eco, g.introduced);
          if (g.fixed !== null) rr.fp = mustVer(eco, g.fixed);
          if (rr.ip && rr.fp && cmp(eco, rr.ip, rr.fp) >= 0) bad('requires');
          reqs.push(rr);
        }
      }
      v = { eco, p: mustVer(eco, b.version), reqs };
      break;
    }
    case 'yanks': {
      if (!hasOnly(b, ['ecosystem', 'package', 'version', 'day']) || !isPkg(b.package) || !isDay(b.day)) bad();
      const eco = getEco(b);
      v = { eco, p: mustVer(eco, b.version) };
      break;
    }
    case 'freezes': {
      if (!hasOnly(b, ['deployment_id', 'from', 'until', 'day']) || !isStr(b.deployment_id) || !isDay(b.day)) bad();
      if (!isDay(b.from) || !isDay(b.until) || b.from < b.day || b.until < b.from) bad();
      const d = S.deployments.get(b.deployment_id);
      if (!d || (caller.role === 'team' && d.team_id !== caller.team_id)) return err(404, 'not_found', 'unknown deployment');
      v = { dep: d };
      break;
    }
    case 'advisories': {
      if (!hasOnly(b, ['advisory_id', 'ecosystem', 'package', 'ranges', 'severity', 'likelihood', 'day'])) bad();
      if (!isId(b.advisory_id) || !isPkg(b.package) || !isDay(b.day)) bad();
      if (!isInt(b.severity) || b.severity < 0 || b.severity > 100) bad();
      if (!isInt(b.likelihood) || b.likelihood < 0 || b.likelihood > 1000) bad();
      if (!Array.isArray(b.ranges) || b.ranges.length < 1 || b.ranges.length > 10) bad();
      const eco = getEco(b);
      const ranges = [];
      for (const r of b.ranges) {
        if (!isObj(r) || !hasOnly(r, ['introduced', 'fixed']) || !('introduced' in r) || !('fixed' in r)) bad();
        const rr = { introduced: r.introduced, fixed: r.fixed, ip: null, fp: null };
        if (r.introduced !== null) rr.ip = mustVer(eco, r.introduced);
        if (r.fixed !== null) rr.fp = mustVer(eco, r.fixed);
        if (rr.ip && rr.fp && cmp(eco, rr.ip, rr.fp) >= 0) bad();
        ranges.push(rr);
      }
      v = { eco, ranges };
      break;
    }
    case 'exploited':
      if (!hasOnly(b, ['day', 'since']) || !isDay(b.day)) bad();
      if ('since' in b && (!isInt(b.since) || b.since < 0 || b.since > b.day)) bad('since');
      break;
    case 'withdrawal':
      if (!hasOnly(b, ['day']) || !isDay(b.day)) bad();
      break;
    case 'amendments': {
      if (!hasOnly(b, ['day', 'ranges', 'severity']) || !isDay(b.day)) bad();
      if (!('ranges' in b) && !('severity' in b)) bad();
      if ('severity' in b && (!isInt(b.severity) || b.severity < 0 || b.severity > 100)) bad();
      let ranges = null;
      if ('ranges' in b) {
        if (!Array.isArray(b.ranges) || b.ranges.length < 1 || b.ranges.length > 10) bad();
        ranges = [];
        for (const r of b.ranges) {
          if (!isObj(r) || !hasOnly(r, ['introduced', 'fixed']) || !('introduced' in r) || !('fixed' in r)) bad();
          const rr = { introduced: r.introduced, fixed: r.fixed, ip: null, fp: null };
          if (r.introduced !== null) rr.ip = mustVer(adv.eco, r.introduced);
          if (r.fixed !== null) rr.fp = mustVer(adv.eco, r.fixed);
          if (rr.ip && rr.fp && cmp(adv.eco, rr.ip, rr.fp) >= 0) bad();
          ranges.push(rr);
        }
      }
      v = { ranges };
      break;
    }
    case 'acceptances': {
      if (!hasOnly(b, ['deployment_id', 'advisory_id', 'until', 'day']) || !isStr(b.deployment_id) || !isStr(b.advisory_id) || !isDay(b.day)) bad();
      if (!isDay(b.until) || b.until < b.day) bad();
      const d = S.deployments.get(b.deployment_id);
      if (!d || (caller.role === 'team' && d.team_id !== caller.team_id)) return err(404, 'not_found', 'unknown deployment');
      v = { dep: d };
      break;
    }
    case 'scans': {
      if (!hasOnly(b, ['day', 'packages']) || !isDay(b.day) || !Array.isArray(b.packages)) bad();
      const seen = new Set();
      const ents = [];
      for (const p of b.packages) {
        if (!isObj(p) || !hasOnly(p, ['ecosystem', 'package', 'version']) || !isPkg(p.package)) bad();
        const eco = getEco(p);
        const pv = mustVer(eco, p.version);
        const pk = pkey(eco, p.package);
        if (seen.has(pk)) bad('duplicate package');
        seen.add(pk);
        ents.push({ eco, package: p.package, pk, text: p.version, p: pv });
      }
      v = { ents };
      break;
    }
    case 'changes':
      if (!hasOnly(b, ['day', 'criticality', 'windows']) || !isDay(b.day)) bad();
      if (!('criticality' in b) && !('windows' in b)) bad();
      if ('criticality' in b && !validCrit(b.criticality)) bad();
      if ('windows' in b && !validWindows(b.windows)) bad();
      break;
    case 'plans':
      if (!hasOnly(b, ['day', 'slots']) || !isDay(b.day) || !isInt(b.slots) || b.slots < 0 || b.slots > 1000) bad();
      break;
    case 'tokens': {
      if (!hasOnly(b, ['team_id', 'token', 'day', 'role', 'feed', 'scanner']) || !isDay(b.day)) bad();
      if (!isStr(b.token) || b.token.length === 0) bad();
      const tid = (x) => { if ('team_id' in x && !isId(x.team_id)) bad(); };
      let target;
      if ('role' in b) {
        if (!isStr(b.role) || 'feed' in b || 'scanner' in b) bad();
        if (b.role === 'team') { if (!isId(b.team_id)) bad(); target = { role: 'team', team_id: b.team_id }; }
        else if (b.role === 'feed' || b.role === 'scanner') { tid(b); target = { role: b.role }; }
        else bad();
      } else if ('feed' in b) {
        if (b.feed !== true || 'scanner' in b) bad();
        tid(b);
        target = { role: 'feed' };
      } else if ('scanner' in b) {
        if (b.scanner !== true) bad();
        tid(b);
        target = { role: 'scanner' };
      } else {
        if (!isId(b.team_id)) bad();
        target = { role: 'team', team_id: b.team_id };
      }
      v = target;
      break;
    }
  }

  const key = req.key;
  if (key === undefined || key.length < 1 || key.length > 200) bad('Idempotency-Key header required (1-200 chars)');
  const callerId = caller.role === 'team' ? 'team:' + caller.team_id : caller.role;
  const idemKey = callerId + '\u0001' + key;
  const sig = req.method + ' ' + req.path + ' ' + canon(b);
  const prior = S.idem.get(idemKey);
  if (prior) {
    if (prior.sig !== sig) return err(409, 'idempotency_key_reuse', 'key used with a different request');
    return R(prior.status, prior.body, false);
  }
  const finish = (res) => {
    S.idem.set(idemKey, { sig, status: res.status, body: res.body });
    res.record = true;
    return res;
  };
  // a scan may be up to 14 days late; after an import of an earlier stage's export none may precede its highest day
  const floor = rt.name === 'scans' && LEG === 0 ? Math.max(S.floorScan, S.hday - 14) : S.hday;
  if (b.day < floor) return finish(err(409, 'stale_time', 'day is lower than the highest accepted day'));
  const late = b.day < S.hday;
  const sq = S.seq + 1;
  const ok = (status, body) => {
    S.hday = Math.max(S.hday, b.day);
    S.seq = sq;
    S.accDays.push(b.day);
    return finish(R(status, body));
  };

  switch (rt.name) {
    case 'releases': {
      const pk = pkey(v.eco, b.package);
      if (findRelease(pk, v.eco, v.p)) return finish(err(409, 'already_released', 'release exists'));
      if (!S.releases.has(pk)) S.releases.set(pk, []);
      S.releases.get(pk).push({ text: b.version, day: b.day, p: v.p, yanked: false, requires: v.reqs });
      const out = { package: b.package, version: b.version, day: b.day };
      if (LEG === 0 || LEG === 3) out.requires = v.reqs.map((r) => ({ package: r.name, range: { introduced: r.introduced, fixed: r.fixed } }));
      return ok(201, { release: withEco(v.eco, out) });
    }
    case 'yanks': {
      const pk = pkey(v.eco, b.package);
      const rel = findRelease(pk, v.eco, v.p);
      if (!rel) return finish(err(409, 'unknown_release', 'release not known'));
      if (rel.yanked) return finish(err(409, 'already_yanked', 'release already yanked'));
      rel.yanked = true;
      return ok(200, { yank: withEco(v.eco, { package: b.package, version: rel.text, day: b.day }) });
    }
    case 'freezes': {
      S.freezes.get(v.dep.deployment_id).push([b.from, b.until]);
      return ok(201, { freeze: { deployment_id: b.deployment_id, from: b.from, until: b.until, day: b.day } });
    }
    case 'advisories': {
      if (S.advisories.has(b.advisory_id)) return finish(err(409, 'already_exists', 'advisory exists'));
      const pk = pkey(v.eco, b.package);
      const a = {
        advisory_id: b.advisory_id, eco: v.eco, package: b.package, pk, ranges: v.ranges,
        severity: b.severity, likelihood: b.likelihood, published_day: b.day, exploited_day: null,
        amended_day: null, withdrawn_day: null, withdrawn: false, events: [],
      };
      a.events.push({ day: b.day, seq: sq, ranges: a.ranges, severity: a.severity, active: true });
      S.advisories.set(a.advisory_id, a);
      if (!S.advByPkg.has(pk)) S.advByPkg.set(pk, []);
      S.advByPkg.get(pk).push(a.advisory_id);
      advisoryNow(a, b.day);
      return ok(201, { advisory: advOut(a) });
    }
    case 'exploited': {
      if (adv.withdrawn) return finish(err(409, 'withdrawn', 'advisory is withdrawn'));
      if (adv.exploited_day !== null) return finish(err(409, 'already_exploited', 'already flagged'));
      const since = 'since' in b ? b.since : b.day;
      if (since < adv.published_day) return finish(err(409, 'before_publication', 'since precedes publication'));
      adv.exploited_day = since;
      return ok(200, { advisory: advOut(adv) });
    }
    case 'amendments': {
      if (adv.withdrawn) return finish(err(409, 'withdrawn', 'advisory is withdrawn'));
      if (v.ranges) adv.ranges = v.ranges;
      if ('severity' in b) adv.severity = b.severity;
      adv.amended_day = b.day;
      adv.events.push({ day: b.day, seq: sq, ranges: adv.ranges, severity: adv.severity, active: true });
      advisoryNow(adv, b.day);
      return ok(200, { advisory: advOut(adv) });
    }
    case 'withdrawal': {
      if (adv.withdrawn) return finish(err(409, 'withdrawn', 'advisory is withdrawn'));
      adv.withdrawn = true;
      adv.withdrawn_day = b.day;
      adv.events.push({ day: b.day, seq: sq, ranges: adv.ranges, severity: adv.severity, active: false });
      advisoryNow(adv, b.day);
      return ok(200, { advisory: advOut(adv) });
    }
    case 'acceptances': {
      const ex = S.exposures.get(b.deployment_id);
      if (!ex.has(b.advisory_id)) return finish(err(409, 'not_exposed', 'no open exposure to that advisory'));
      const key = b.deployment_id + '|' + b.advisory_id;
      if (!S.acc.has(key)) S.acc.set(key, []);
      S.acc.get(key).push({ from: b.day, until: b.until });
      return ok(201, { acceptance: { deployment_id: b.deployment_id, advisory_id: b.advisory_id, from: b.day, until: b.until } });
    }
    case 'scans': {
      for (const e of v.ents) {
        const rel = findRelease(e.pk, e.eco, e.p);
        if (!rel) return finish(err(409, 'unknown_release', 'release not known'));
        e.rel = rel;
      }
      const oldPackages = dep.packages;
      const sc = { day: b.day, seq: sq, packages: new Map(v.ents.map((e) => [e.pk, e])) };
      let at = dep.scans.length;
      while (at > 0 && dep.scans[at - 1].day > b.day) at--;
      dep.scans.splice(at, 0, sc);
      for (const e of v.ents) dep.everPk.add(e.pk);
      const last = dep.scans[dep.scans.length - 1];
      dep.packages = last.packages;
      dep.last_scan_day = last.day;
      dep.graph = null;
      if (late) rebuildDeployment(dep);
      else scanNow(dep, oldPackages, b.day);
      return ok(200, { deployment: depOut(dep) });
    }
    case 'changes': {
      if ('criticality' in b) { dep.criticality = b.criticality; dep.hist.crit.push([b.day, b.criticality]); }
      if ('windows' in b) { dep.windows = b.windows.slice(); dep.hist.win.push([b.day, b.windows.slice()]); }
      return ok(200, { deployment: depOut(dep) });
    }
    case 'plans': {
      if (S.plans.has(b.day)) return finish(err(409, 'already_planned', 'day already has a plan'));
      let upgrades = computePlan(b.day, b.slots);
      if (LEG) upgrades = upgrades.map((u) => u);
      else upgrades = upgrades.map((u) => ({ deployment_id: u.deployment_id, ecosystem: u.ecosystem, package: u.package, version: u.version }));
      const plan = { day: b.day, slots: b.slots, upgrades };
      S.plans.set(b.day, plan);
      return ok(201, { plan });
    }
    case 'tokens': {
      if (v.role === 'team' && !S.teams.has(v.team_id)) return finish(err(404, 'not_found', 'unknown team'));
      if (S.used.has(b.token)) return finish(err(409, 'token_taken', 'token already held or previously held'));
      let old;
      if (v.role === 'team') { old = S.teamToken.get(v.team_id); S.teamToken.set(v.team_id, b.token); }
      else if (v.role === 'feed') { old = S.feedToken; S.feedToken = b.token; }
      else { old = S.scannerToken; S.scannerToken = b.token; }
      S.tokens.delete(old);
      S.tokens.set(b.token, v.role === 'team' ? { role: 'team', team_id: v.team_id } : { role: v.role });
      S.used.add(b.token);
      return ok(200, { token: v.role === 'team' ? { team_id: v.team_id, day: b.day } : { role: v.role, day: b.day } });
    }
  }
  throw new Error('unreachable');
}

function runRecord(r) {
  LEG = r.lg === true ? 1 : (isInt(r.lg) ? r.lg : 0);
  try {
    return handle({ method: r.m, path: r.p, query: new URLSearchParams(), token: r.tok, key: r.k, raw: r.raw });
  } finally { LEG = 0; }
}
function applyMark(r) {
  if (isInt(r.min)) S.minAsOf = r.min;
  if (isInt(r.known)) S.minKnown = r.known;
  if (isInt(r.scan)) S.floorScan = r.scan;
}
// Parsed journal records, extended lazily (the journal only grows between resets).
let objCache = { arr: null, objs: [] };
function journalObjs() {
  if (objCache.arr !== journalRecords) objCache = { arr: journalRecords, objs: [] };
  for (let i = objCache.objs.length; i < journalRecords.length; i++) objCache.objs.push(JSON.parse(journalRecords[i]));
  return objCache.objs;
}
// The state after the first k accepted requests alone: what the service knew before it first accepted a
// request dated after `known`. Plans are not recomputed (they change nothing a read shows).
function knownState(k) {
  if (S.kcache && S.kcache.k === k && S.kcache.seq === S.seq) return S.kcache.st;
  const saved = S;
  const objs = journalObjs();
  let acc = 0, st;
  try {
    S = emptyState();
    REPLAY = true;
    for (const r of objs) {
      if (r.t === 'reset') { applyReset(r.body); continue; }
      if (r.t === 'mark') { applyMark(r); continue; }
      if (r.s !== 200 && r.s !== 201) continue;
      if (acc >= k) break;
      runRecord(r);
      acc++;
    }
    st = S;
  } finally { REPLAY = false; S = saved; }
  saved.kcache = { k, seq: saved.seq, st };
  return st;
}

// ---------- journal ----------
let jfd = null;
function fsyncDir() {
  try { const fd = fs.openSync(DATA_DIR, 'r'); fs.fsyncSync(fd); fs.closeSync(fd); } catch (e) { /* best effort */ }
}
function writeJournalFile(lines) {
  if (jfd !== null) { fs.closeSync(jfd); jfd = null; }
  const tmp = JOURNAL + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  fs.writeSync(fd, lines.map((l) => l + '\n').join(''));
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  fs.renameSync(tmp, JOURNAL);
  fsyncDir();
  jfd = fs.openSync(JOURNAL, 'a');
}
function appendJournal(line) {
  fs.writeSync(jfd, line + '\n');
  fs.fsyncSync(jfd);
}
let journalRecords = [];

function loadJournal() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let text = '';
  try { text = fs.readFileSync(JOURNAL, 'utf8'); } catch (e) { /* none */ }
  const lines = text.split('\n');
  const good = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    try { JSON.parse(lines[i]); } catch (e) { break; }
    good.push(lines[i]);
  }
  journalRecords = good;
  for (const l of good) {
    const r = JSON.parse(l);
    if (r.t === 'reset') applyReset(r.body);
    else if (r.t === 'mark') applyMark(r);
    else runRecord(r);
  }
  if (good.length !== lines.filter((l) => l).length || (!text.endsWith('\n') && text.length)) writeJournalFile(good);
  else jfd = fs.openSync(JOURNAL, 'a');
}

function doReset(body) {
  validateReset(body);
  const line = JSON.stringify({ t: 'reset', body });
  writeJournalFile([line]);
  journalRecords = [line];
  applyReset(body);
}

function doImport(doc) {
  if (!isObj(doc) || !Array.isArray(doc.records)) bad('unrecognised document');
  const level = { 'exposure-journal/1': 1, 'exposure-journal/2': 2, 'exposure-journal/3': 3, 'exposure-journal/4': 4 }[doc.format];
  if (!level) bad('unrecognised document');
  if (doc.records.length === 0) bad('empty document');
  const saved = S;
  const recs = [];
  try {
    S = emptyState();
    let first = true;
    for (const r of doc.records) {
      if (!isObj(r)) bad();
      if (r.t === 'reset') {
        if (!first || !isObj(r.body)) bad();
        validateReset(r.body);
        applyReset(r.body);
        recs.push({ t: 'reset', body: r.body });
      } else if (r.t === 'mark') {
        if (first || level < 3 || !isInt(r.min) || r.min < 0) bad();
        const mk = { t: 'mark', min: r.min };
        if (r.known !== undefined) { if (!isInt(r.known) || r.known < 0) bad(); mk.known = r.known; }
        if (r.scan !== undefined) { if (!isInt(r.scan) || r.scan < 0) bad(); mk.scan = r.scan; }
        applyMark(mk);
        recs.push(mk);
      } else if (r.t === 'req') {
        if (first || !isStr(r.m) || !isStr(r.p) || !isStr(r.raw) || !isInt(r.s) || !(r.tok === undefined || isStr(r.tok)) || !(r.k === undefined || isStr(r.k))) bad();
        const rec = { t: 'req', m: r.m, p: r.p, tok: r.tok, k: r.k, raw: r.raw, s: r.s };
        let lg = 0;
        if (level === 1) lg = 1;
        else if (level === 2) lg = r.lg ? 1 : 2;
        else lg = r.lg === true ? 1 : (isInt(r.lg) ? r.lg : (level === 3 ? 3 : 0));
        if (lg) rec.lg = lg;
        const res = runRecord(rec);
        if (res.status !== r.s || !res.record) bad('replay mismatch');
        recs.push(rec);
      } else bad();
      first = false;
    }
    if (level < 4) {
      if (level < 3) S.minAsOf = S.hday;
      S.minKnown = S.hday;
      S.floorScan = S.hday;
      recs.push({ t: 'mark', min: S.minAsOf, known: S.minKnown, scan: S.floorScan });
    }
  } catch (e) {
    S = saved;
    if (e instanceof VErr) throw e;
    throw new VErr('invalid document');
  }
  const keep = S;
  S = saved;
  const lines = recs.map((r) => JSON.stringify(r));
  writeJournalFile(lines);
  S = keep;
  journalRecords = lines;
}

// ---------- dashboard ----------
const DASHBOARD = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Exposure dashboard</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{font-family:system-ui,sans-serif;margin:24px;color:#1b1f24;background:#f6f8fa}
h1{font-size:20px} .bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:12px 0}
input,select,button{font:inherit;padding:6px 10px;border:1px solid #c5ccd3;border-radius:6px}
button{background:#1f6feb;color:#fff;border-color:#1f6feb;cursor:pointer}
.error{background:#ffebe9;border:1px solid #ff8182;color:#82071e;padding:8px 12px;border-radius:6px;margin:8px 0}
.cards{display:flex;gap:12px;flex-wrap:wrap;margin:12px 0}
.card{background:#fff;border:1px solid #d0d7de;border-radius:8px;padding:10px 16px;min-width:120px}
.card b{display:block;font-size:22px}
.row{display:grid;grid-template-columns:2fr 1.5fr 1fr 1fr 1fr;gap:8px;background:#fff;border:1px solid #d0d7de;border-radius:6px;padding:6px 10px;margin:4px 0}
.hdr{font-weight:600;background:transparent;border:none}
</style></head><body>
<h1>Exposure dashboard</h1>
<div class="bar">
<input data-testid="dashboard-token" id="tok" type="password" placeholder="ops token" autocomplete="off">
<button data-testid="dashboard-open" id="open" type="button">Open</button>
<button data-testid="dashboard-refresh" id="refresh" type="button">Refresh</button>
<label>Ecosystem <select data-testid="exposures-ecosystem" id="eco">
<option value="">all</option><option value="plain">plain</option><option value="wren">wren</option>
<option value="heron">heron</option><option value="crane">crane</option></select></label>
</div>
<div id="msg"></div>
<div id="fleet"></div>
<script>
(function(){
var tokEl=document.getElementById('tok'),ecoEl=document.getElementById('eco'),
 msg=document.getElementById('msg'),fleet=document.getElementById('fleet');
var opened=false,activeToken='';
function el(tag,attrs,text){var e=document.createElement(tag);
 if(attrs)for(var k in attrs)e.setAttribute(k,attrs[k]);
 if(text!==undefined)e.textContent=text;return e;}
function clearAll(){fleet.textContent='';msg.textContent='';}
function showError(t){clearAll();msg.appendChild(el('div',{'data-testid':'dashboard-error','class':'error','role':'alert'},t));}
function get(p,tok){return fetch(p,{headers:{Authorization:'Bearer '+tok}}).then(function(r){
 return r.json().then(function(j){return {s:r.status,j:j};},function(){return {s:r.status,j:null};});});}
function load(tok){
 var eco=ecoEl.value;
 var q='/exposures?limit=50'+(eco?'&ecosystem='+encodeURIComponent(eco):'');
 return Promise.all([get('/summary',tok),get(q,tok)]).then(function(rs){
  var s=rs[0],x=rs[1];
  if(s.s!==200||x.s!==200){opened=false;
   showError(s.s===401||x.s===401||s.s===403||x.s===403?'The token is not the ops token.':'Could not read the fleet.');return;}
  opened=true;activeToken=tok;clearAll();
  var sm=s.j,cards=el('div',{'class':'cards'});
  [['summary-day','Day',sm.day],['summary-open-exposures','Open exposures',sm.open_exposures],
   ['summary-overdue','Overdue',sm.overdue],['summary-exploited-open','Exploited open',sm.exploited_open],
   ['summary-risk','Risk',sm.risk]].forEach(function(c){
    var d=el('div',{'class':'card'});d.appendChild(el('span',null,c[1]));
    d.appendChild(el('b',{'data-testid':c[0]},String(c[2])));cards.appendChild(d);});
  fleet.appendChild(cards);
  var box=el('div',{'data-testid':'exposures'});
  x.j.exposures.forEach(function(e){
   var id=e.deployment_id+'/'+e.advisory_id;
   var row=el('div',{'data-testid':'exposure-'+id,'class':'row'});
   row.appendChild(el('span',null,id));
   row.appendChild(el('span',{'data-testid':'exposure-'+id+'-package'},e.ecosystem+' '+e.package));
   row.appendChild(el('span',{'data-testid':'exposure-'+id+'-version'},e.version));
   row.appendChild(el('span',{'data-testid':'exposure-'+id+'-due'},String(e.fix_by)));
   row.appendChild(el('span',{'data-testid':'exposure-'+id+'-state'},e.exploited?'exploited':(e.overdue?'overdue':'open')));
   box.appendChild(row);});
  fleet.appendChild(box);
 }).catch(function(){opened=false;showError('Could not read the fleet.');});
}
document.getElementById('open').addEventListener('click',function(){load(tokEl.value);});
document.getElementById('refresh').addEventListener('click',function(){load(opened?activeToken:tokEl.value);});
ecoEl.addEventListener('change',function(){if(opened)load(activeToken);});
})();
</script></body></html>`;

// ---------- server ----------
function send(res, status, body) {
  if (status === 204) { res.writeHead(204); res.end(); return; }
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
  res.end(s);
}
const sendErr = (res, status, code, msg) => send(res, status, { error: { code, message: msg } });

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('error', () => {});
  req.on('end', () => {
    try {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url, 'http://x');
      const p = url.pathname;
      if (req.method === 'GET' && (p === '/dashboard' || p === '/dashboard/')) {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(DASHBOARD),
          'cache-control': 'no-store',
        });
        return res.end(DASHBOARD);
      }
      if (p.startsWith('/_test/')) {
        try {
          if (req.method === 'POST' && p === '/_test/reset') {
            let b; try { b = JSON.parse(raw); } catch (e) { bad(); }
            doReset(b);
            return send(res, 204);
          }
          if (req.method === 'POST' && p === '/_test/import') {
            let b; try { b = JSON.parse(raw); } catch (e) { bad(); }
            doImport(b);
            return send(res, 204);
          }
          if (req.method === 'GET' && p === '/_test/export') {
            return send(res, 200, { format: 'exposure-journal/4', records: journalRecords.map((l) => JSON.parse(l)) });
          }
          return sendErr(res, 404, 'not_found', 'no such route');
        } catch (e) {
          if (e instanceof VErr) return sendErr(res, 422, 'validation_failed', e.message);
          throw e;
        }
      }
      const auth = req.headers['authorization'];
      let token;
      if (typeof auth === 'string') {
        const m = /^Bearer (.+)$/.exec(auth);
        if (m) token = m[1];
      }
      const keyH = req.headers['idempotency-key'];
      const key = typeof keyH === 'string' ? keyH : undefined;
      const r = handle({ method: req.method, path: p, query: url.searchParams, token, key, raw });
      if (r.record) {
        const line = JSON.stringify({ t: 'req', m: req.method, p, tok: token, k: key, raw, s: r.status });
        appendJournal(line);
        journalRecords.push(line);
      }
      send(res, r.status, r.body);
    } catch (e) {
      console.error(e);
      sendErr(res, 500, 'internal', 'internal error');
    }
  });
});
server.keepAliveTimeout = 5000;

loadJournal();
server.listen(PORT, '0.0.0.0', () => console.log('listening on ' + PORT));
