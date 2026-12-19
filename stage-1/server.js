'use strict';
// Exposure service, stage 1. Single process, in-memory state, durable write-ahead journal.
// Every state-affecting request is appended to the journal and fsynced before the response is sent.
// On start the journal is replayed through the very same request handler.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8080', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const JOURNAL = path.join(DATA_DIR, 'journal.log');

// ---------- helpers ----------
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const PKG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VER_RE = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isInt = (x) => typeof x === 'number' && Number.isSafeInteger(x);
const isDay = (x) => isInt(x) && x >= 0;
const isStr = (x) => typeof x === 'string';
const isId = (x) => isStr(x) && ID_RE.test(x);
const isPkg = (x) => isStr(x) && PKG_RE.test(x);
const isVer = (x) => isStr(x) && VER_RE.test(x);
const verParts = (v) => v.split('.').map(Number);
function cmpVer(a, b) {
  const x = verParts(a), y = verParts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function inRange(v, r) {
  if (r.introduced !== null && cmpVer(v, r.introduced) < 0) return false;
  if (r.fixed !== null && cmpVer(v, r.fixed) >= 0) return false;
  return true;
}
const inAny = (v, ranges) => ranges.some((r) => inRange(v, r));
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

// ---------- state ----------
let S = null;
function emptyState() {
  return {
    teams: new Map(), deployments: new Map(), tokens: new Map(), used: new Set(),
    teamToken: new Map(), feedToken: null, scannerToken: null, opsToken: null,
    releases: new Map(), advisories: new Map(), advByPkg: new Map(),
    exposures: new Map(), // dep -> Map(adv -> {opened_day, fix_by})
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
const depOut = (d) => ({
  deployment_id: d.deployment_id, team_id: d.team_id, criticality: d.criticality,
  windows: d.windows.slice(),
  packages: [...d.packages.keys()].sort(cmpStr).map((p) => ({ package: p, version: d.packages.get(p) })),
  last_scan_day: d.last_scan_day,
});
const advOut = (a) => ({
  advisory_id: a.advisory_id, package: a.package, ranges: a.ranges.map((r) => ({ introduced: r.introduced, fixed: r.fixed })),
  severity: a.severity, likelihood: a.likelihood, published_day: a.published_day, exploited_day: a.exploited_day,
});
function expOut(dep, advId, e) {
  const a = S.advisories.get(advId);
  return {
    deployment_id: dep.deployment_id, advisory_id: advId, package: a.package, version: dep.packages.get(a.package),
    opened_day: e.opened_day, fix_by: e.fix_by, exploited: a.exploited_day !== null, overdue: S.hday > e.fix_by,
  };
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
    const v = dep.packages.get(a.package);
    if (v === undefined || !inAny(v, a.ranges)) ex.delete(advId);
  }
  for (const [pkg, v] of dep.packages) {
    for (const advId of S.advByPkg.get(pkg) || []) {
      if (ex.has(advId)) continue;
      const a = S.advisories.get(advId);
      if (inAny(v, a.ranges)) openExposure(dep, a, day);
    }
  }
}

function computePlan(day, slots) {
  const w = day % 7;
  const memo = new Map(); // "pkg@ver" -> Set of advisory ids whose ranges contain it
  const containing = (pkg, ver) => {
    const k = pkg + '@' + ver;
    let s = memo.get(k);
    if (!s) {
      s = new Set();
      for (const advId of S.advByPkg.get(pkg) || []) if (inAny(ver, S.advisories.get(advId).ranges)) s.add(advId);
      memo.set(k, s);
    }
    return s;
  };
  const items = [];
  for (const depId of S.depOrder) {
    const dep = S.deployments.get(depId);
    if (!dep.windows.includes(w)) continue;
    const ex = S.exposures.get(depId);
    if (ex.size === 0) continue;
    const byPkg = new Map();
    for (const [advId, e] of ex) {
      const a = S.advisories.get(advId);
      if (!byPkg.has(a.package)) byPkg.set(a.package, []);
      byPkg.get(a.package).push([a, e]);
    }
    for (const [pkg, list] of byPkg) {
      const cur = dep.packages.get(pkg);
      let best = null;
      for (const rel of S.releases.get(pkg) || []) {
        if (cmpVer(rel, cur) <= 0) continue;
        const hit = containing(pkg, rel);
        let closed = 0, gain = 0;
        for (const [a, e] of list) {
          if (!hit.has(a.advisory_id)) { closed++; gain += weight(dep, a, e, day); }
        }
        if (closed === 0) continue;
        let cost = 0;
        for (const advId of hit) {
          if (ex.has(advId)) continue;
          const a = S.advisories.get(advId);
          cost += dep.criticality * a.severity * (a.exploited_day !== null && a.exploited_day <= day ? 10 : 1);
        }
        const net = gain - cost;
        if (best === null || net > best.net || (net === best.net && cmpVer(rel, best.version) > 0)) best = { net, version: rel };
      }
      if (best) items.push({ net: best.net, deployment_id: depId, package: pkg, version: best.version });
    }
  }
  items.sort((a, b) => (b.net - a.net) || cmpStr(a.deployment_id, b.deployment_id) || cmpStr(a.package, b.package));
  const chosen = items.slice(0, slots).map(({ deployment_id, package: p, version }) => ({ deployment_id, package: p, version }));
  chosen.sort((a, b) => cmpStr(a.deployment_id, b.deployment_id) || cmpStr(a.package, b.package));
  return chosen;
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

const MUTATIONS = new Set(['POST /releases', 'POST /advisories', 'POST /tokens', 'POST /plans']);

function route(method, p) {
  let m;
  if (method === 'GET' && p === '/health') return { name: 'health' };
  if (method === 'GET' && p === '/exposures') return { name: 'exposures' };
  if (method === 'GET' && p === '/summary') return { name: 'summary' };
  if (method === 'POST' && p === '/releases') return { name: 'releases' };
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
  releases: ['feed'], advisories: ['feed'], exploited: ['feed'], scans: ['scanner'],
  getDeployment: ['team', 'ops'], changes: ['ops'], exposures: ['team', 'ops'], plans: ['ops'],
  tokens: ['ops'], getAdvisory: ['ops'], summary: ['ops'],
};

// req: {method, path, query (URLSearchParams), token, key, raw}
function handle(req) {
  const rt = route(req.method, req.path);
  if (!rt) return err(404, 'not_found', 'no such route');
  if (rt.name === 'health') return R(200, { status: 'ok' });
  const caller = S.tokens.get(req.token);
  if (req.token === undefined || !caller) return err(401, 'unauthenticated', 'missing or unknown token');
  if (!ROLES[rt.name].includes(caller.role)) return err(403, 'forbidden', 'not allowed');

  // ids in the path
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
      if (out.length === limit) { more = true; break outer; }
      out.push(expOut(dep, advId, ex.get(advId)));
    }
  }
  return R(200, { exposures: out, has_more: more });
}

function mutate(rt, req, caller, dep, adv) {
  const b = parseBody(req.raw);
  let v; // validated values
  switch (rt.name) {
    case 'releases':
      if (!hasOnly(b, ['package', 'version', 'day']) || !isPkg(b.package) || !isVer(b.version) || !isDay(b.day)) bad();
      break;
    case 'advisories': {
      if (!hasOnly(b, ['advisory_id', 'package', 'ranges', 'severity', 'likelihood', 'day'])) bad();
      if (!isId(b.advisory_id) || !isPkg(b.package) || !isDay(b.day)) bad();
      if (!isInt(b.severity) || b.severity < 0 || b.severity > 100) bad();
      if (!isInt(b.likelihood) || b.likelihood < 0 || b.likelihood > 1000) bad();
      if (!Array.isArray(b.ranges) || b.ranges.length < 1 || b.ranges.length > 10) bad();
      for (const r of b.ranges) {
        if (!isObj(r) || !hasOnly(r, ['introduced', 'fixed']) || !('introduced' in r) || !('fixed' in r)) bad();
        for (const k of ['introduced', 'fixed']) if (r[k] !== null && !isVer(r[k])) bad();
        if (r.introduced !== null && r.fixed !== null && cmpVer(r.introduced, r.fixed) >= 0) bad();
      }
      break;
    }
    case 'exploited':
      if (!hasOnly(b, ['day']) || !isDay(b.day)) bad();
      break;
    case 'scans': {
      if (!hasOnly(b, ['day', 'packages']) || !isDay(b.day) || !Array.isArray(b.packages)) bad();
      const seen = new Set();
      for (const p of b.packages) {
        if (!isObj(p) || !hasOnly(p, ['package', 'version']) || !isPkg(p.package) || !isVer(p.version)) bad();
        if (seen.has(p.package)) bad('duplicate package');
        seen.add(p.package);
      }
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
      let target;
      if ('role' in b) {
        if (!isStr(b.role) || 'feed' in b || 'scanner' in b) bad();
        if (b.role === 'team') { if (!isId(b.team_id)) bad(); target = { role: 'team', team_id: b.team_id }; }
        else if (b.role === 'feed' || b.role === 'scanner') { if ('team_id' in b && !isId(b.team_id)) bad(); target = { role: b.role }; }
        else bad();
      } else if ('feed' in b) {
        if (b.feed !== true || 'scanner' in b || ('team_id' in b && !isId(b.team_id))) bad();
        target = { role: 'feed' };
      } else if ('scanner' in b) {
        if (b.scanner !== true || ('team_id' in b && !isId(b.team_id))) bad();
        target = { role: 'scanner' };
      } else {
        if (!isId(b.team_id)) bad();
        target = { role: 'team', team_id: b.team_id };
      }
      v = target;
      break;
    }
  }

  // idempotency key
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
      const list = S.releases.get(b.package) || [];
      if (list.includes(b.version)) return finish(err(409, 'already_released', 'release exists'));
      list.push(b.version);
      S.releases.set(b.package, list);
      return ok(201, { release: { package: b.package, version: b.version, day: b.day } });
    }
    case 'advisories': {
      if (S.advisories.has(b.advisory_id)) return finish(err(409, 'already_exists', 'advisory exists'));
      const a = {
        advisory_id: b.advisory_id, package: b.package,
        ranges: b.ranges.map((r) => ({ introduced: r.introduced, fixed: r.fixed })),
        severity: b.severity, likelihood: b.likelihood, published_day: b.day, exploited_day: null,
      };
      S.advisories.set(a.advisory_id, a);
      if (!S.advByPkg.has(a.package)) S.advByPkg.set(a.package, []);
      S.advByPkg.get(a.package).push(a.advisory_id);
      for (const depId of S.depOrder) {
        const d = S.deployments.get(depId);
        const rv = d.packages.get(a.package);
        if (rv !== undefined && inAny(rv, a.ranges)) openExposure(d, a, b.day);
      }
      return ok(201, { advisory: advOut(a) });
    }
    case 'exploited': {
      if (adv.exploited_day !== null) return finish(err(409, 'already_exploited', 'already flagged'));
      adv.exploited_day = b.day;
      return ok(200, { advisory: advOut(adv) });
    }
    case 'scans': {
      for (const p of b.packages) {
        if (!(S.releases.get(p.package) || []).includes(p.version)) return finish(err(409, 'unknown_release', 'release not known'));
      }
      dep.packages = new Map(b.packages.map((p) => [p.package, p.version]));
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
      const plan = { day: b.day, slots: b.slots, upgrades: computePlan(b.day, b.slots) };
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
let journalRecords = []; // in-memory copy for export (strings of JSON)

function replayRecords(records, verify) {
  for (const r of records) {
    if (r.t === 'reset') { applyReset(r.body); continue; }
    if (r.t !== 'req') throw new Error('bad record');
    const res = handle({ method: r.m, path: r.p, query: new URLSearchParams(), token: r.tok, key: r.k, raw: r.raw });
    if (verify && res.status !== r.s) throw new Error('replay mismatch');
    if (!verify) { /* trusted journal */ }
  }
}

function loadJournal() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let text = '';
  try { text = fs.readFileSync(JOURNAL, 'utf8'); } catch (e) { /* none */ }
  const lines = text.split('\n');
  const good = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    try { JSON.parse(lines[i]); } catch (e) { break; } // torn tail: ignore
    good.push(lines[i]);
  }
  journalRecords = good;
  replayRecords(good.map((l) => JSON.parse(l)), false);
  if (good.length !== lines.filter((l) => l).length || !text.endsWith('\n') && text.length) writeJournalFile(good);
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
  if (!isObj(doc) || doc.format !== 'exposure-journal/1' || !Array.isArray(doc.records)) bad('unrecognised document');
  const saved = S;
  try {
    S = emptyState();
    let first = true;
    if (doc.records.length === 0) bad('empty document');
    for (const r of doc.records) {
      if (!isObj(r)) bad();
      if (r.t === 'reset') {
        if (!first || !isObj(r.body)) bad();
        validateReset(r.body);
        applyReset(r.body);
      } else if (r.t === 'req') {
        if (first || !isStr(r.m) || !isStr(r.p) || !isStr(r.raw) || !isInt(r.s) || !(r.tok === undefined || isStr(r.tok)) || !(r.k === undefined || isStr(r.k))) bad();
        const res = handle({ method: r.m, path: r.p, query: new URLSearchParams(), token: r.tok, key: r.k, raw: r.raw });
        if (res.status !== r.s || !res.record) bad('replay mismatch');
      } else bad();
      first = false;
    }
  } catch (e) {
    S = saved;
    if (e instanceof VErr) throw e;
    throw new VErr('invalid document');
  }
  const lines = doc.records.map((r) => JSON.stringify(r));
  const keep = S;
  S = saved;
  try { writeJournalFile(lines); } catch (e) { S = saved; throw e; }
  S = keep;
  journalRecords = lines;
}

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
            return send(res, 200, { format: 'exposure-journal/1', records: journalRecords.map((l) => JSON.parse(l)) });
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
      const r = handle({ method: req.method, path: p, query: url.searchParams, token, key: typeof keyH === 'string' ? keyH : undefined, raw });
      if (r.record) {
        const line = JSON.stringify({ t: 'req', m: req.method, p, tok: token, k: typeof keyH === 'string' ? keyH : undefined, raw, s: r.status });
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
