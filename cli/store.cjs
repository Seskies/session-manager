'use strict';
// store.cjs —— Claude Code 在 ~/.claude 下的存储：项目、会话及其安全删除。
//
// /sessions 与 /projects 两个技能的底层引擎。本文件不打印任何内容，I/O 全由调用方负责。
// 所有删除都经由 remove_many（优先回收站、拒绝 ~/.claude 之外）与 rewrite_history（原子写）。
// delete_project 随后把 ~/.claude.json 的条目交给 `claude project purge`。
// 零第三方依赖，Node 20+。对应原 claudestrophobic 的 store.py。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const win = require('./win.cjs');

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const PROJECTS   = path.join(CLAUDE_DIR, 'projects');
const HISTORY    = path.join(CLAUDE_DIR, 'history.jsonl');
const CONFIG     = path.join(os.homedir(), '.claude.json');

const UUID_SRC = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_RE       = new RegExp(UUID_SRC);
const UUID_RE_G     = new RegExp(UUID_SRC, 'g');
const UUID_FULL_RE  = new RegExp('^' + UUID_SRC + '$');
const UUID_AT_START = new RegExp('^' + UUID_SRC);

// 逐项目由年龄扫描清理的目录 · 活动会话锁文件 · 不属于我们的内容
const OFF_LIMITS = new Set(['projects', 'sessions', 'telemetry']);
// Claude Code 自己的年龄清理会删除的、按会话命名的目录
const DISPOSABLE = new Set(['file-history', 'session-env', 'debug', 'tasks', 'image-cache', 'uploads']);

const FAILED = [];     // 本轮删除失败的文件及原因 [path, err]
const UNREADABLE = []; // 权限（通常是沙箱）导致无法读取的源文件路径

// ---------------------------------------------------------------------------
// 路径编码与历史索引 —— 对齐 Claude Code 内部实现
// ---------------------------------------------------------------------------

function encode(cwd) {
  return String(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

function project_dir(cwd) {
  const encoded = encode(cwd);
  const direct = path.join(PROJECTS, encoded);
  if (fs.existsSync(direct) && fs.statSync(direct).isDirectory()) return direct;
  if (encoded.length > 200 && fs.existsSync(PROJECTS)) {
    for (const d of fs.readdirSync(PROJECTS)) {
      const full = path.join(PROJECTS, d);
      if (d.startsWith(encoded.slice(0, 200)) && fs.statSync(full).isDirectory()) return full;
    }
  }
  return null;
}

function known_cwds() {
  // 编码目录名 -> 真实 cwd，来源是 history.jsonl 与 ~/.claude.json。
  // Windows 上把所有路径规范化（正斜杠 → 反斜杠），消除原插件正/反斜杠的非确定性。
  const paths = new Set();
  try {
    for (const line of fs.readFileSync(HISTORY, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { const p = JSON.parse(line).project; if (p) paths.add(p); } catch {}
    }
  } catch (e) {
    if (e.code !== 'ENOENT') UNREADABLE.push(HISTORY);
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
    for (const p of Object.keys((cfg && cfg.projects) || {})) paths.add(p);
  } catch (e) {
    if (e.code !== 'ENOENT') UNREADABLE.push(CONFIG);
  }
  const result = {};
  for (const p of paths) {
    const norm = win.normalize_cwd(p);
    const key = encode(norm);
    if (!(key in result)) result[key] = norm;
    else if (fs.existsSync(norm) && !fs.existsSync(result[key])) result[key] = norm;
  }
  return result;
}

// ---------------------------------------------------------------------------
// 删除原语 —— 唯一会删除东西的代码
// ---------------------------------------------------------------------------

function du(p) {
  if (!fs.existsSync(p)) return 0;
  let st;
  try { st = fs.lstatSync(p); } catch { return 0; }
  if (st.isDirectory()) {
    let total = 0;
    const stack = [p];
    while (stack.length) {
      const cur = stack.pop();
      let entries;
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const full = path.join(cur, e.name);
        if (e.isDirectory()) stack.push(full);
        else if (e.isFile()) { try { total += fs.statSync(full).size; } catch {} }
      }
    }
    return total;
  }
  return st.size;
}

function _owner(name) {
  // 文件名所属的会话：`<uuid>` 或 `<uuid>.<后缀>`，且之后不能再出现第二个 uuid。
  const m = UUID_AT_START.exec(name);
  if (!m) return null;
  const rest = name.slice(m[0].length);
  return (rest === '' || rest[0] === '.') && !UUID_RE.test(rest) ? m[0] : null;
}

function strays(uuids) {
  // uuid -> projects/ 之外、以该会话命名的路径列表，一次遍历找出。
  // 按名查找以跟上 Claude Code 的演进；找到不等于删除（见 disposable）。
  const found = {};
  for (const u of uuids) found[u] = [];
  if (!fs.existsSync(CLAUDE_DIR)) return found;
  for (const top of fs.readdirSync(CLAUDE_DIR, { withFileTypes: true })) {
    if (!top.isDirectory() || top.isSymbolicLink() || OFF_LIMITS.has(top.name)) continue;
    const queue = [{ dir: path.join(CLAUDE_DIR, top.name), depth: 0 }];
    while (queue.length) {
      const { dir, depth } = queue.shift();
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const owner = _owner(e.name);
        if (owner && owner in found) found[owner].push(path.join(dir, e.name));
      }
      if (depth >= 2) continue; // 深度达到 2 即剪枝（一个会话的目录整体属于它自己）
      for (const e of entries) {
        if (e.isDirectory() && !e.isSymbolicLink() && !UUID_RE.test(e.name)) {
          queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
        }
      }
    }
  }
  return found;
}

function shape(p) {
  // 去掉路径中的个人信息，如 daemon/attach-journal/<uuid>.json，可安全粘贴到公开场合。
  return path.relative(CLAUDE_DIR, p).split(path.sep).join('/').replace(UUID_RE_G, '<uuid>');
}

function disposable(p) {
  // 只有位于 Claude Code 自己会按年龄清理的目录里的 stray 才删除；其余只报告、绝不触碰。
  return DISPOSABLE.has(path.relative(CLAUDE_DIR, p).split(path.sep)[0]);
}

function remove_many(paths) {
  // 唯一的删除入口：优先回收站，拒绝 ~/.claude 之外的路径，失败记入 FAILED。
  const existing = [];
  for (const p of paths) {
    if (!fs.existsSync(p)) continue;
    if (!win.is_under(CLAUDE_DIR, p)) continue;
    existing.push(p);
  }
  if (!existing.length) return;
  for (const { path: p, err } of win.recycle_many(existing)) {
    FAILED.push([p, err]);
  }
}

function active_ids() {
  const locks = path.join(CLAUDE_DIR, 'sessions');
  const ids = new Set();
  if (!fs.existsSync(locks) || !fs.statSync(locks).isDirectory()) return ids;
  for (const f of fs.readdirSync(locks)) {
    if (!f.endsWith('.json')) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(locks, f), 'utf8'));
      if (j.sessionId) ids.add(j.sessionId);
    } catch {}
  }
  return ids;
}

function rewrite_history(uuids = new Set(), cwds = new Set()) {
  // 删除匹配 uuids 或 cwds 的历史行。原子写；保留无法解析的行。
  if ((!uuids.size && !cwds.size) || !fs.existsSync(HISTORY)) return;
  const kept = [];
  for (const line of fs.readFileSync(HISTORY, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let keep = true;
    try {
      const e = JSON.parse(line);
      if (uuids.has(e.sessionId) || cwds.has(e.project)) keep = false;
    } catch { keep = true; } // 无法归类的行绝不丢弃
    if (keep) kept.push(line);
  }
  const tmp = HISTORY + '.tmp';
  fs.writeFileSync(tmp, kept.join('\n') + '\n', 'utf8');
  try { fs.chmodSync(tmp, fs.statSync(HISTORY).mode); } catch {} // 保留原权限
  fs.renameSync(tmp, HISTORY); // 原子替换
}

// ---------------------------------------------------------------------------
// 实体
// ---------------------------------------------------------------------------

function _safe_json(s) { try { return JSON.parse(s); } catch { return null; } }

function _prompt_of(entry) {
  // 首条 prompt：斜杠命令或文本，跳过 caveat/meta 轮次。
  const message = entry && entry.message;
  let content = (message && typeof message === 'object') ? message.content : '';
  if (Array.isArray(content)) {
    content = content.map(b => (b && typeof b === 'object' && typeof b.text === 'string') ? b.text : '').join(' ');
  }
  if (typeof content !== 'string') return null;
  const cmd = /<command-name>([^<]+)<\/command-name>/.exec(content);
  if (cmd) return cmd[1].trim();
  if (content.includes('<local-command-caveat>') || content.includes('<command-message>')) return null;
  content = content.trim();
  return content ? content.split(/\s+/).join(' ').slice(0, 80) : null;
}

class Session {
  constructor(p) { this.path = p; }
  get uuid() { return path.basename(this.path, '.jsonl'); }
  get mtime() { try { return fs.statSync(this.path).mtimeMs / 1000; } catch { return 0; } }
  get size() { try { return fs.statSync(this.path).size; } catch { return 0; } }
  get local() {
    // 会话本体、其数据目录，以及 Claude Code 以该 uuid 为名前缀存放的副本。
    const prefix = this.uuid;
    const parent = path.dirname(this.path);
    let names;
    try { names = fs.readdirSync(parent); } catch { return []; }
    return names
      .filter(n => n.startsWith(prefix) && _owner(n) === this.uuid)
      .map(n => path.join(parent, n))
      .sort();
  }
  get artifacts() {
    const stray = strays(new Set([this.uuid]))[this.uuid] || [];
    return this.local.concat(stray.filter(p => disposable(p)));
  }
  get unclaimed() {
    const stray = strays(new Set([this.uuid]))[this.uuid] || [];
    return stray.filter(p => !disposable(p));
  }
  get name() {
    // 从会话自身内容自描述，对齐原生恢复 UI：customTitle（最后一次 /rename 生效）> aiTitle（首个）> 首条 prompt > uuid 前 8。
    let custom = null, ai = null, prompt = null;
    let content;
    try { content = fs.readFileSync(this.path, 'utf8'); } catch { return this.uuid.slice(0, 8); }
    for (const line of content.split(/\n/)) {
      let j = null;
      if (line.includes('"custom-title"')) {
        j = _safe_json(line);
        if (j && j.customTitle !== undefined) custom = j.customTitle;
      } else if (line.includes('"ai-title"')) {
        j = _safe_json(line);
        if (j && j.aiTitle !== undefined && ai === null) ai = j.aiTitle;
      } else if (prompt === null && line.includes('"type":"user"')) {
        j = _safe_json(line);
        if (j) prompt = _prompt_of(j);
      }
    }
    return custom || ai || prompt || this.uuid.slice(0, 8);
  }
}

class Project {
  constructor(dir, cwd, sessions) {
    this.dir = dir;        // ~/.claude/projects/<编码名>
    this.cwd = cwd;        // 规范化后的真实 cwd，或 null
    this.sessions = sessions;
  }
  get name() { return this.cwd || path.basename(this.dir); }
  get size() { return du(this.dir); }
  get memory() { return du(path.join(this.dir, 'memory')); }
  get state() {
    // dead：工作目录已消失，这里保留的内容不会再被用到；
    // empty：目录存在但无会话（被年龄扫描清理或已删除），其记忆下次启动仍会加载；空 = 使用中。
    if (this.cwd && !fs.existsSync(this.cwd)) return 'dead';
    return this.sessions.length ? '' : 'empty';
  }
  get last_active() {
    let m = 0;
    for (const s of this.sessions) m = Math.max(m, s.mtime);
    try { m = Math.max(m, fs.statSync(this.dir).mtimeMs / 1000); } catch {}
    return m;
  }
}

// ---------------------------------------------------------------------------
// 发现
// ---------------------------------------------------------------------------

function _sessions_in(root) {
  if (!root || !fs.existsSync(root)) return [];
  const out = [];
  let names;
  try { names = fs.readdirSync(root); } catch { return []; }
  for (const n of names) {
    if (n.endsWith('.jsonl') && UUID_FULL_RE.test(path.basename(n, '.jsonl'))) {
      out.push(new Session(path.join(root, n)));
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

function _cwd_of(pdir, known) {
  // 项目的规范工作目录：先从某个会话记录读 cwd，否则从其他地方记录的路径。
  const pdirName = path.basename(pdir);
  let names;
  try { names = fs.readdirSync(pdir).filter(f => f.endsWith('.jsonl')); } catch { return known[pdirName] || null; }
  for (const f of names) {
    let content;
    try { content = fs.readFileSync(path.join(pdir, f), 'utf8'); } catch { continue; }
    for (const line of content.split(/\r?\n/).slice(0, 40)) {
      try {
        const cwd = JSON.parse(line).cwd;
        if (cwd) return win.normalize_cwd(cwd);
      } catch {}
    }
  }
  return known[pdirName] || null;
}

function discover(cwd) {
  const root = project_dir(cwd);
  return root ? _sessions_in(root) : [];
}

function all_projects() {
  if (!fs.existsSync(PROJECTS)) return [];
  const known = known_cwds();
  const out = [];
  for (const d of fs.readdirSync(PROJECTS)) {
    const full = path.join(PROJECTS, d);
    if (!fs.statSync(full).isDirectory()) continue;
    out.push(new Project(full, _cwd_of(full, known), _sessions_in(full)));
  }
  return out.sort((a, b) => b.last_active - a.last_active);
}

// ---------------------------------------------------------------------------
// 操作：删除会话、删除整个项目
// ---------------------------------------------------------------------------

function purge(sessions) {
  // 删除每个非活动会话的所有痕迹，然后做一次原子 history 重写。
  // 返回 (purged, freed)，freed 只统计确认已消失的部分。绝不触碰项目的 memory/。
  const active = active_ids();
  const doomed = sessions.filter(s => !active.has(s.uuid));
  if (!doomed.length) return { purged: [], freed: 0 };
  const uuids = new Set(doomed.map(s => s.uuid));
  const strayMap = strays(uuids);
  const seen = new Set();
  const items = [];
  for (const s of doomed) {
    for (const p of s.local.concat((strayMap[s.uuid] || []).filter(p => disposable(p)))) {
      if (seen.has(p)) continue;
      seen.add(p);
      items.push({ p, size: du(p) });
    }
  }
  remove_many(items.map(x => x.p));
  let freed = 0;
  const removed = [];
  for (const { p, size } of items) {
    if (!fs.existsSync(p)) { freed += size; removed.push({ path: p, size }); }
  }
  const purged = doomed.filter(s => !fs.existsSync(s.path));
  rewrite_history(new Set(purged.map(s => s.uuid)), new Set());
  return { purged, freed, removed };
}

function claude_version() {
  const r = spawnSync('claude', ['--version'], { encoding: 'utf8', shell: true, windowsHide: true, timeout: 20000 });
  if (r.status !== 0) return null;
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(r.stdout || '');
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function native_purge() {
  // 本机 Claude Code 是否有 `claude project purge`（2.1.126+）。
  const v = claude_version();
  if (!v) return false;
  return v[0] > 2 || (v[0] === 2 && (v[1] > 1 || (v[1] === 1 && v[2] >= 126)));
}

function run_project_purge(cwd) {
  const q = JSON.stringify(cwd); // 双引号包裹、正确转义，供 cmd 解析含空格的路径
  return spawnSync('claude', ['project', 'purge', '--yes', q], {
    encoding: 'utf8', shell: true, windowsHide: true, timeout: 60000,
  });
}

function project_removals(project) {
  // 项目删除的完整明细（删除前计算，供查看与删除后展示）：项目目录、每个会话的本地文件、
  // memory 目录、以及目录外的可清理 stray。会话文件与 memory 都包含在项目目录里，不重复计入 freed。
  const uuids = new Set(project.sessions.map(s => s.uuid));
  const strayMap = strays(uuids);
  const sessions = project.sessions.map(s => ({
    uuid: s.uuid,
    name: s.name,
    files: s.local.map(p => ({ path: p, size: du(p) })),
  }));
  const extra = [];
  const seen = new Set();
  for (const u of uuids) {
    for (const p of (strayMap[u] || [])) {
      if (!disposable(p) || seen.has(p)) continue;
      seen.add(p);
      extra.push({ path: p, size: du(p) });
    }
  }
  const mem = path.join(project.dir, 'memory');
  const hasMem = fs.existsSync(mem);
  return {
    dir: project.dir,
    dirSize: du(project.dir),
    memory: hasMem ? { path: mem, size: du(mem) } : null,
    sessions,
    extra,
  };
}

function delete_project(project) {
  // 彻底移除项目全部痕迹。返回 { freed, native, plan }。
  // 磁盘上的内容先入回收站；随后 `claude project purge` 清理只有 Claude Code 能碰的 ~/.claude.json 条目。
  const plan = project_removals(project);
  const allPaths = plan.extra.map(x => x.path).concat([plan.dir]);
  const freed = plan.dirSize + plan.extra.reduce((a, x) => a + x.size, 0);
  remove_many(allPaths);
  rewrite_history(new Set(project.sessions.map(s => s.uuid)), project.cwd ? new Set([project.cwd]) : new Set());

  if (!project.cwd || !native_purge()) return { freed, native: false, plan };
  const r = run_project_purge(project.cwd);
  // purge 在回收站清理之后可能已无可清 → exit 1 + 该信息，视为干净完成
  const ok = r.status === 0 || (r.stderr || '').includes('No Claude Code project state');
  return { freed, native: ok, plan };
}

// ---------------------------------------------------------------------------
// 格式化
// ---------------------------------------------------------------------------

function fmt_size(n) {
  for (const unit of ['B', 'KB', 'MB', 'GB']) {
    if (n < 1024) return unit === 'B' ? `${Math.round(n)} B` : `${n.toFixed(1)} ${unit}`;
    n /= 1024;
  }
  return `${n.toFixed(1)} TB`;
}

function fmt_age(ts) {
  const secs = (Date.now() / 1000) - ts;
  for (const [span, unit] of [[31536000, '年前'], [2592000, '个月前'], [604800, '周前'], [86400, '天前'], [3600, '小时前'], [60, '分钟前']]) {
    if (secs >= span) return `${Math.floor(secs / span)}${unit}`;
  }
  return '刚刚';
}

module.exports = {
  CLAUDE_DIR, PROJECTS, HISTORY, CONFIG,
  encode, project_dir, known_cwds, du, strays, shape, disposable,
  remove_many, active_ids, rewrite_history,
  discover, all_projects, purge, delete_project, project_removals, native_purge, claude_version,
  fmt_size, fmt_age,
  FAILED, UNREADABLE,
};
