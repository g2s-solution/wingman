#!/usr/bin/env node
// Deterministic usage report over ~/.wingman/runs and caller transcripts.
// Prints only counts, flags and masked/normalized samples; never raw prompts or events.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';

const MAX_OUT = 6000;
const HOME = os.homedir();
const RUNS = path.join(HOME, '.wingman', 'runs');
const WORKTREES = path.join(HOME, '.wingman', 'worktrees');
const PROJECTS = path.join(HOME, '.claude', 'projects');

const argv = process.argv.slice(2);
const si = argv.indexOf('--since');
const sinceStr = si >= 0 ? argv[si + 1] : undefined;
const since = Date.parse(sinceStr ?? '');
if (!Number.isFinite(since)) {
  console.error('usage: node scripts/usage-report.mjs --since <ISO>');
  process.exit(2);
}

export function mask(s, max = 200) {
  return String(s ?? '')
    .replace(/[A-Za-z0-9_+/=-]{24,}/g, 'X')
    .replace(/\b[0-9a-f]{6,}\b/gi, 'X')
    .replace(/(?:~|\.{0,2})\/[^\s"'`)]*/g, 'P')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

const ts = (v) => {
  const t = Date.parse(v ?? '');
  return Number.isFinite(t) ? t : null;
};
const inc = (o, k, n = 1) => {
  o[k] = (o[k] || 0) + n;
};
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '-');
const fmt = (o) =>
  Object.entries(o)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join(' ') || '-';
const quant = (arr, q) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
const isDone = (s) => s === 'done';

// ---- runs
const keySet = {};
const runs = [];
let runsTotal = 0;
try {
  for (const d of fs.readdirSync(RUNS)) {
    let m;
    try {
      m = JSON.parse(fs.readFileSync(path.join(RUNS, d, 'meta.json'), 'utf8'));
    } catch {
      continue;
    }
    runsTotal++;
    const created = ts(m.created_at);
    if (created === null || created < since) continue;
    for (const k of Object.keys(m)) inc(keySet, k);
    m._dir = path.join(RUNS, d);
    m._created = created;
    m._started = ts(m.started_at) ?? created;
    m._finished = ts(m.finished_at);
    m._id = m.id ?? d;
    runs.push(m);
  }
} catch {}
runs.sort((a, b) => a._created - b._created);

const status = (r) => String(r.status ?? 'unknown');
const notDone = runs.filter((r) => !isDone(status(r)));

// result.md heads for non-done runs
for (const r of notDone) {
  try {
    const fd = fs.openSync(path.join(r._dir, 'result.md'), 'r');
    const buf = Buffer.alloc(400);
    const n = fs.readSync(fd, buf, 0, 400, 0);
    fs.closeSync(fd);
    r._head = mask(buf.slice(0, n).toString('utf8'), 200);
    r._rawFlags = buf.slice(0, n).toString('utf8').toLowerCase();
  } catch {
    r._head = null;
  }
}

// denials
function denialHeads(r) {
  const pd = r.permission_denials;
  if (!Array.isArray(pd)) return [];
  const out = [];
  for (const x of pd) {
    let tool = '';
    let cmd = '';
    if (typeof x === 'string') {
      const m = /^(\w+)\(([\s\S]*)/.exec(x);
      if (m) {
        tool = m[1];
        cmd = m[2];
      } else cmd = x;
    } else if (x && typeof x === 'object') {
      tool = String(x.tool_name ?? x.tool ?? x.name ?? '');
      const inp = x.tool_input ?? x.input ?? x;
      cmd = typeof inp?.command === 'string' ? inp.command : '';
    }
    const t = cmd.trim().split(/\s+/).filter(Boolean);
    let head = t[0] ?? tool ?? '?';
    if (t[0] && ['git', 'npm', 'gh', 'env', 'docker', 'glab', 'node'].includes(t[0]) && t[1]) head += ' ' + t[1];
    if (!t[0] && tool) head = tool;
    else if (tool && tool !== 'Bash') head = `${tool}:${head}`;
    out.push({ head: mask(head, 40), word: (t[0] ?? '').toLowerCase(), cmdLc: cmd.toLowerCase() });
  }
  return out;
}

// ---- transcripts
const starts = [];
const calls = { result: {}, status: {}, cleanup: {}, wait: {} };
const seen = new Set();
const callTotals = { start: 0, result: 0, status: 0, cleanup: 0, wait: 0 };
let transcriptFiles = 0;

async function scanTranscript(file) {
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.includes('wingman_')) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const content = o?.message?.content;
    if (!Array.isArray(content)) continue;
    const t = ts(o.timestamp);
    if (t === null || t < since - 3600e3) continue;
    for (const c of content) {
      if (c?.type !== 'tool_use' || typeof c.name !== 'string' || !c.id || seen.has(c.id)) continue;
      const m = /wingman_(start|result|status|cleanup|wait)\b/.exec(c.name);
      if (!m) continue;
      seen.add(c.id);
      const kind = m[1];
      const inp = c.input && typeof c.input === 'object' ? c.input : {};
      callTotals[kind]++;
      if (kind === 'start') {
        const strs = Object.entries(inp).filter(([, v]) => typeof v === 'string');
        const pk = ['prompt', 'task', 'brief'].find((k) => typeof inp[k] === 'string');
        const prompt = pk ? inp[pk] : (strs.sort((a, b) => b[1].length - a[1].length)[0]?.[1] ?? '');
        const lc = prompt.toLowerCase();
        starts.push({
          t,
          cwd: typeof inp.cwd === 'string' ? inp.cwd : '',
          preset: inp.preset,
          model: inp.model,
          account: inp.account ?? inp.target,
          len: prompt.length,
          hash: crypto.createHash('sha1').update(prompt).digest('hex'),
          cd: /(^|[\s;&(])cd\s/.test(prompt),
          gitC: /git\s+-C\b/.test(prompt),
          envU: /env\s+-u\b/.test(prompt),
          heredoc: /<<-?\s*['"]?\w+/.test(prompt),
          status: /WINGMAN_STATUS/.test(prompt),
          _lc: lc,
        });
      } else {
        const id = inp.run_id ?? inp.id ?? inp.runId;
        if (typeof id === 'string') inc(calls[kind], id);
      }
    }
  }
}

try {
  for (const dir of fs.readdirSync(PROJECTS)) {
    const full = path.join(PROJECTS, dir);
    let files;
    try {
      files = fs.readdirSync(full).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files) {
      const p = path.join(full, f);
      try {
        if (fs.statSync(p).mtimeMs < since - 3600e3) continue;
        transcriptFiles++;
        await scanTranscript(p);
      } catch {}
    }
  }
} catch {}

// join starts to runs
starts.sort((a, b) => a.t - b.t);
const used = new Set();
let joined = 0;
for (const r of runs) {
  let best = null;
  let bd = 180e3 + 1;
  for (let i = 0; i < starts.length; i++) {
    if (used.has(i)) continue;
    const s = starts[i];
    const cwdOk = s.cwd && (s.cwd === r.cwd || s.cwd === r.run_cwd);
    if (!cwdOk) continue;
    const d = Math.abs(s.t - r._created);
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  if (best !== null) {
    used.add(best);
    r._s = starts[best];
    joined++;
  }
}

// ---- report
const L = [];
const P = (s = '') => L.push(s);
const total = runs.length;
P(`USAGE REPORT since ${sinceStr}  runs=${total} (all=${runsTotal}) transcripts=${transcriptFiles} starts_seen=${callTotals.start} joined=${joined}`);
P(`meta keys: ${Object.keys(keySet).sort().join(',')}`);
const by = (fn) => {
  const o = {};
  for (const r of runs) inc(o, String(fn(r) ?? '-'));
  return o;
};
P(`status: ${fmt(by(status))}`);
P(`preset: ${fmt(by((r) => r.preset))}`);
P(`model: ${fmt(by((r) => r.model ?? r._s?.model))}`);
P(`account: ${fmt(by((r) => r.account))}`);
const durs = runs.filter((r) => r._finished && r._finished >= r._started).map((r) => (r._finished - r._started) / 1000);
P(`duration s: n=${durs.length} median=${Math.round(quant(durs, 0.5) ?? 0)} p90=${Math.round(quant(durs, 0.9) ?? 0)}`);
const cnt = (re) => runs.filter((r) => re.test(status(r))).length;
P(
  `rates: failed*=${pct(cnt(/^failed/), total)} partial=${pct(cnt(/partial/), total)} blocked=${pct(cnt(/blocked/), total)} needs_caller=${pct(cnt(/needs/), total)} no_status=${pct(cnt(/no_status/), total)} cancelled=${pct(cnt(/cancel/), total)}`,
);

P('');
P('DENIALS');
const dHeads = {};
let withDen = 0;
let doneDen = 0;
let denNotInBrief = 0;
let denTotal = 0;
for (const r of runs) {
  const ds = denialHeads(r);
  if (!ds.length) continue;
  withDen++;
  if (isDone(status(r))) doneDen++;
  for (const d of ds) {
    denTotal++;
    const key = `${d.head}|${r.preset ?? '-'}|${r.account ?? '-'}|${status(r)}`;
    const inBrief = r._s ? (d.word && r._s._lc.includes(d.word) ? 'brief:Y' : 'brief:N') : 'brief:?';
    if (inBrief === 'brief:N') denNotInBrief++;
    inc(dHeads, `${key}|${inBrief}`);
  }
}
P(`runs with denials=${withDen} denials=${denTotal} stayed done=${doneDen} denied-cmd-not-in-brief=${denNotInBrief}`);
for (const [k, v] of Object.entries(dHeads).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 10)) P(`  ${v}x ${k}`);

P('');
P('FAILURES');
const clusters = {};
const reasons = {};
const scopes = {};
let rl429 = 0;
let breaker = 0;
for (const r of notDone) {
  if (r._head) inc(clusters, r._head);
  if (r.failure_reason) inc(reasons, mask(r.failure_reason, 60));
  if (r.failure_scope) inc(scopes, `${status(r)}:${r.failure_scope}`);
  const raw = `${r._rawFlags ?? ''} ${String(r.failure_reason ?? '').toLowerCase()}`;
  if (/429|rate.?limit/.test(raw) || status(r) === 'rate_limited') rl429++;
  if (/breaker|circuit/.test(raw)) breaker++;
}
P(`non-done=${notDone.length} rate-limit/429=${rl429} breaker=${breaker}`);
P(`failure_reason: ${fmt(reasons)}`);
P(`failure_scope: ${fmt(scopes)}`);
for (const [k, v] of Object.entries(clusters).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 8)) P(`  ${v}x ${k}`);

P('');
P('BRIEFS');
const lenOf = (r) => (typeof r.prompt_chars === 'number' ? r.prompt_chars : r._s?.len);
const buckets = [
  ['<500', (n) => n < 500],
  ['500-1500', (n) => n >= 500 && n < 1500],
  ['1500-4000', (n) => n >= 1500 && n < 4000],
  ['>=4000', (n) => n >= 4000],
];
P(
  'length vs not-done: ' +
    buckets
      .map(([n, f]) => {
        const g = runs.filter((r) => typeof lenOf(r) === 'number' && f(lenOf(r)));
        return `${n}:${g.filter((r) => !isDone(status(r))).length}/${g.length}`;
      })
      .join(' '),
);
const jr = runs.filter((r) => r._s);
const flagLine = [];
for (const f of ['cd', 'gitC', 'envU', 'heredoc', 'status']) {
  const w = jr.filter((r) => r._s[f]);
  const wo = jr.filter((r) => !r._s[f]);
  flagLine.push(`${f}:${w.filter((r) => !isDone(status(r))).length}/${w.length} vs ${wo.filter((r) => !isDone(status(r))).length}/${wo.length}`);
}
P(`mentions (notdone/n with vs without; joined=${jr.length}): ${flagLine.join(' ')}`);
const hashes = {};
for (const s of starts) if (s.t >= since) inc(hashes, s.hash);
P(`repeated briefs: ${Object.values(hashes).filter((n) => n > 1).length} briefs repeated, ${Object.values(hashes).reduce((a, n) => a + (n > 1 ? n - 1 : 0), 0)} extra starts`);
const opus = runs.filter((r) => /opus/i.test(String(r.model ?? r._s?.model ?? '')));
P(`opus runs=${opus.length}${opus.length ? ' FLAG' : ''}`);

P('');
P('CALLER');
const sum = (k) => runs.reduce((a, r) => a + (calls[k][r._id] || 0), 0);
const resCalls = runs.map((r) => calls.result[r._id] || 0);
P(
  `calls on these runs: result=${sum('result')} (runs with >1: ${resCalls.filter((n) => n > 1).length}, max=${Math.max(0, ...resCalls)}) status=${sum('status')} wait=${sum('wait')} cleanup=${sum('cleanup')}`,
);
const stCalls = runs.map((r) => calls.status[r._id] || 0);
P(`status polling: runs with >=3 status calls=${stCalls.filter((n) => n >= 3).length} max=${Math.max(0, ...stCalls)}`);
const finished = runs.filter((r) => r._finished);
const hasArtifact = (r) => (r.worktree && fs.existsSync(r.worktree)) || false;
const unclean = finished.filter((r) => (r.branch && r.branch !== 'main' || r.worktree) && !calls.cleanup[r._id]);
const uncleanLive = unclean.filter(hasArtifact);
P(`finished=${finished.length} cleaned(call seen)=${finished.filter((r) => calls.cleanup[r._id]).length} with branch/worktree never cleaned=${unclean.length} (worktree still on disk=${uncleanLive.length})`);
let du = 'n/a';
try {
  du = execFileSync('du', ['-sk', WORKTREES], { encoding: 'utf8' }).split(/\s+/)[0] + ' KB';
} catch {}
let nWt = 'n/a';
try {
  nWt = fs.readdirSync(WORKTREES).length;
} catch {}
P(`worktrees dir: ${nWt} entries, ${du}`);

P('');
P('CONCURRENCY');
const ev = [];
for (const r of runs) {
  ev.push([r._started, 1]);
  ev.push([r._finished ?? Date.now(), -1]);
}
ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
let cur = 0;
let peak = 0;
for (const [, d] of ev) {
  cur += d;
  peak = Math.max(peak, cur);
}
const ct = runs.map((r) => r._created);
let maxBurst = 0;
for (let i = 0, j = 0; i < ct.length; i++) {
  while (ct[i] - ct[j] > 60e3) j++;
  maxBurst = Math.max(maxBurst, i - j + 1);
}
let bursts = 0;
for (let i = 0; i < ct.length; ) {
  let j = i;
  while (j + 1 < ct.length && ct[j + 1] - ct[j] <= 60e3) j++;
  if (j - i + 1 >= 3) bursts++;
  i = j + 1;
}
P(`concurrency peak=${peak} max starts in 60s=${maxBurst} bursts(>=3 chained within 60s)=${bursts}`);
P(`starts per account: ${fmt(by((r) => r.account))} (weights not read)`);

// ---- ranked candidates
P('');
P('CANDIDATES (count)');
const cand = [];
const add = (n, s) => n > 0 && cand.push([n, s]);
for (const [k, v] of Object.entries(clusters)) add(v, `failure cluster: ${k.slice(0, 90)}`);
add(withDen, 'runs with permission denials');
add(doneDen, 'runs done despite denials');
add(denNotInBrief, 'denied command head not mentioned in brief');
add(unclean.length, 'runs with branch/worktree never cleaned');
add(rl429, 'rate-limit/429 signals');
add(breaker, 'breaker signals');
add(resCalls.filter((n) => n > 1).length, 'runs with paged wingman_result');
add(opus.length, 'opus runs');
add(Object.values(hashes).filter((n) => n > 1).length, 'repeated briefs');
cand.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));
for (const [n, s] of cand.slice(0, 12)) P(`  ${n}  ${s}`);

let out = L.join('\n');
if (out.length > MAX_OUT) out = out.slice(0, MAX_OUT - 12) + '\n[truncated]';
console.log(out);
