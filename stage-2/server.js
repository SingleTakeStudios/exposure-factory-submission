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

// LEG is true only while replaying records that came from a stage-1 export: they must
// reproduce the stage-1 responses (no ecosystem fields, stage-1 plan policy) exactly.
let LEG = false;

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
    case 'plain': return cmpArr(a.c, b.c, 0);
    case 'wren': {
      const c = cmpArr(a.c, b.c, 0);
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
function inRange(eco, pv, r) {
  if (r.ip && cmp(eco, pv, r.ip) < 0) return false;
  if (r.fp && cmp(eco, pv, r.fp) >= 0) return false;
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
    exposures: new Map(), // dep -> Map(adv -> {opened_day, fix_by})
    freezes: new Map(), // dep -> [[from, until]]
    plans: new Map(), hday: 0, idem: new Map(), depOrder: [],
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
    });
    st.exposures.set(d.deployment_id, new Map());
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
const withEco = (eco, o) => (LEG ? o : Object.assign({ ecosystem: eco }, o));
const pkgEntryOut = (e) => withEco(e.eco, { package: e.package, version: e.text });
function depOut(d) {
  const ents = [...d.packages.values()].sort((a, b) => cmpStr(a.eco, b.eco) || cmpStr(a.package, b.package));
  return {
    deployment_id: d.deployment_id, team_id: d.team_id, criticality: d.criticality,
    windows: d.windows.slice(), packages: ents.map(pkgEntryOut), last_scan_day: d.last_scan_day,
  };
}
const advOut = (a) => {
  const o = {
    advisory_id: a.advisory_id, package: a.package,
    ranges: a.ranges.map((r) => ({ introduced: r.introduced, fixed: r.fixed })),
    severity: a.severity, likelihood: a.likelihood, published_day: a.published_day, exploited_day: a.exploited_day,
  };
  if (!LEG) o.ecosystem = a.eco;
  return o;
};
function expOut(dep, advId, e) {
  const a = S.advisories.get(advId);
  const o = {
    deployment_id: dep.deployment_id, advisory_id: advId, package: a.package,
    version: dep.packages.get(a.pk).text,
    opened_day: e.opened_day, fix_by: e.fix_by, exploited: a.exploited_day !== null, overdue: S.hday > e.fix_by,
  };
  if (!LEG) o.ecosystem = a.eco;
  return o;
}
function weight(dep, a, e, d) {
  return dep.criticality * a.severity * (a.exploited_day !== null && a.exploited_day <= d ? 10 : 1) * (d > e.fix_by ? 5 : 1);
}
function openExposure(dep, adv, day) {
  S.exposures.get(dep.deployment_id).set(adv.advisory_id, { opened_day: day, fix_by: day + fixDays(adv.severity) });
}
function recomputeDeployment(dep, day) {
  const ex = S.exposures.get(dep.deployment_id);
  for (const advId of [...ex.keys()]) {
    const a = S.advisories.get(advId);
    const ent = dep.packages.get(a.pk);
    if (ent === undefined || !inAny(a.eco, ent.p, a.ranges)) ex.delete(advId);
  }
  for (const [pk, ent] of dep.packages) {
    for (const advId of S.advByPkg.get(pk) || []) {
      if (ex.has(advId)) continue;
      const a = S.advisories.get(advId);
      if (inAny(a.eco, ent.p, a.ranges)) openExposure(dep, a, day);
    }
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
      for (const advId of S.advByPkg.get(pk) || []) if (inAny(eco, rel.p, S.advisories.get(advId).ranges)) s.add(advId);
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
        if (rel.yanked || cmp(eco, rel.p, cur.p) <= 0) continue;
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

function computePlan(day, slots) {
  if (LEG) return computePlanV1(day, slots);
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
  if (method === 'POST' && p === '/advisories') return { name: 'advisories' };
  if (method === 'POST' && p === '/tokens') return { name: 'tokens' };
  if (method === 'POST' && p === '/plans') return { name: 'plans' };
  if (method === 'GET' && (m = /^\/advisories\/([^/]+)$/.exec(p))) return { name: 'getAdvisory', id: m[1] };
  if (method === 'POST' && (m = /^\/advisories\/([^/]+)\/exploited$/.exec(p))) return { name: 'exploited', id: m[1] };
  if (method === 'GET' && (m = /^\/deployments\/([^/]+)$/.exec(p))) return { name: 'getDeployment', id: m[1] };
  if (method === 'POST' && (m = /^\/deployments\/([^/]+)\/scans$/.exec(p))) return { name: 'scans', id: m[1] };
  if (method === 'POST' && (m = /^\/deployments\/([^/]+)\/changes$/.exec(p))) return { name: 'changes', id: m[1] };
  return null;
}

const ROLES = {
  releases: ['feed'], yanks: ['feed'], advisories: ['feed'], exploited: ['feed'], scans: ['scanner'],
  getDeployment: ['team', 'ops'], changes: ['ops'], exposures: ['team', 'ops'], plans: ['ops'],
  freezes: ['team', 'ops'], tokens: ['ops'], getAdvisory: ['ops'], summary: ['ops'],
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
  if (rt.name === 'getAdvisory' || rt.name === 'exploited') {
    adv = S.advisories.get(rt.id);
    if (!adv) return err(404, 'not_found', 'unknown advisory');
  }

  try {
    switch (rt.name) {
      case 'getDeployment': return R(200, { deployment: depOut(dep) });
      case 'getAdvisory': return R(200, { advisory: advOut(adv) });
      case 'summary': return summary();
      case 'exposures': return listExposures(req, caller);
      default: return mutate(rt, req, caller, dep, adv);
    }
  } catch (e) {
    if (e instanceof VErr) return err(422, 'validation_failed', e.message);
    throw e;
  }
}

function summary() {
  const d = S.hday;
  let open = 0, overdue = 0, exploited = 0, risk = 0;
  for (const [depId, ex] of S.exposures) {
    const dep = S.deployments.get(depId);
    for (const [advId, e] of ex) {
      const a = S.advisories.get(advId);
      open++;
      if (d > e.fix_by) overdue++;
      if (a.exploited_day !== null) exploited++;
      risk += weight(dep, a, e, d);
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
  let eco = null;
  if (q.has('ecosystem')) {
    eco = q.get('ecosystem');
    if (!ECOS.includes(eco)) bad('ecosystem');
  }
  const out = [];
  let more = false;
  const deps = only ? [only] : S.depOrder;
  outer:
  for (const depId of deps) {
    const dep = S.deployments.get(depId);
    if (caller.role === 'team' && dep.team_id !== caller.team_id) continue;
    if (after && cmpStr(depId, after[0]) < 0) continue;
    const ex = S.exposures.get(depId);
    if (ex.size === 0) continue;
    for (const advId of [...ex.keys()].sort(cmpStr)) {
      if (after && depId === after[0] && cmpStr(advId, after[1]) <= 0) continue;
      if (eco !== null && S.advisories.get(advId).eco !== eco) continue;
      if (out.length === limit) { more = true; break outer; }
      out.push(expOut(dep, advId, ex.get(advId)));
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
      if (!hasOnly(b, ['ecosystem', 'package', 'version', 'day']) || !isPkg(b.package) || !isDay(b.day)) bad();
      const eco = getEco(b);
      v = { eco, p: mustVer(eco, b.version) };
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
      if (!hasOnly(b, ['day']) || !isDay(b.day)) bad();
      break;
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
  if (b.day < S.hday) return finish(err(409, 'stale_time', 'day is lower than the highest accepted day'));
  const ok = (status, body) => {
    S.hday = Math.max(S.hday, b.day);
    return finish(R(status, body));
  };

  switch (rt.name) {
    case 'releases': {
      const pk = pkey(v.eco, b.package);
      if (findRelease(pk, v.eco, v.p)) return finish(err(409, 'already_released', 'release exists'));
      if (!S.releases.has(pk)) S.releases.set(pk, []);
      S.releases.get(pk).push({ text: b.version, day: b.day, p: v.p, yanked: false });
      return ok(201, { release: withEco(v.eco, { package: b.package, version: b.version, day: b.day }) });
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
      };
      S.advisories.set(a.advisory_id, a);
      if (!S.advByPkg.has(pk)) S.advByPkg.set(pk, []);
      S.advByPkg.get(pk).push(a.advisory_id);
      for (const depId of S.depOrder) {
        const d = S.deployments.get(depId);
        const ent = d.packages.get(pk);
        if (ent !== undefined && inAny(a.eco, ent.p, a.ranges)) openExposure(d, a, b.day);
      }
      return ok(201, { advisory: advOut(a) });
    }
    case 'exploited': {
      if (adv.exploited_day !== null) return finish(err(409, 'already_exploited', 'already flagged'));
      adv.exploited_day = b.day;
      return ok(200, { advisory: advOut(adv) });
    }
    case 'scans': {
      for (const e of v.ents) {
        if (!findRelease(e.pk, e.eco, e.p)) return finish(err(409, 'unknown_release', 'release not known'));
      }
      dep.packages = new Map(v.ents.map((e) => [e.pk, e]));
      dep.last_scan_day = b.day;
      recomputeDeployment(dep, b.day);
      return ok(200, { deployment: depOut(dep) });
    }
    case 'changes': {
      if ('criticality' in b) dep.criticality = b.criticality;
      if ('windows' in b) dep.windows = b.windows.slice();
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
  LEG = !!r.lg;
  try {
    return handle({ method: r.m, path: r.p, query: new URLSearchParams(), token: r.tok, key: r.k, raw: r.raw });
  } finally { LEG = false; }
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
  let legacy;
  if (doc.format === 'exposure-journal/1') legacy = true;
  else if (doc.format === 'exposure-journal/2') legacy = false;
  else bad('unrecognised document');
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
      } else if (r.t === 'req') {
        if (first || !isStr(r.m) || !isStr(r.p) || !isStr(r.raw) || !isInt(r.s) || !(r.tok === undefined || isStr(r.tok)) || !(r.k === undefined || isStr(r.k))) bad();
        const rec = { t: 'req', m: r.m, p: r.p, tok: r.tok, k: r.k, raw: r.raw, s: r.s };
        if (legacy || r.lg) rec.lg = true;
        const res = runRecord(rec);
        if (res.status !== r.s || !res.record) bad('replay mismatch');
        recs.push(rec);
      } else bad();
      first = false;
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
            return send(res, 200, { format: 'exposure-journal/2', records: journalRecords.map((l) => JSON.parse(l)) });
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
