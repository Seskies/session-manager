'use strict';
// main.cjs —— session-manager CLI 入口。
//
//   node main.cjs sessions <cwd> [delete <前缀>… [--preview] | browse | all | help]
//   node main.cjs projects <cwd> [delete <名称|dead|empty> [--confirm] | browse <名称> | help]
//
// 所有输出均为中文 Markdown，由调用方（skill）原样转发。

const fs = require('fs');
const path = require('path');
const store = require('./store.cjs');
const win = require('./win.cjs');

const OPTIONS = new Set(['--confirm', '--preview', '--dry-run']);
const PREVIEW = path.join(store.CLAUDE_DIR, '.session-manager-preview.json');

const USAGE = `用法：
  node main.cjs sessions <cwd> [delete <前缀>… [--preview] | browse | all | help]
  node main.cjs projects <cwd> [delete <名称|dead|empty> [--confirm] | browse <名称> | help]`;

function state_zh(s) {
  return { dead: '已丢失', empty: '无会话' }[s] || '';
}

function rel(p) {
  return path.relative(store.CLAUDE_DIR, p).split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// sessions —— 当前工作区自己的会话
// ---------------------------------------------------------------------------

function sessions_list(cwd) {
  const sessions = store.discover(cwd);
  if (!sessions.length) { console.log('当前工作区还没有会话。空空如也。'); return; }
  const active = store.active_ids();
  const root = store.project_dir(cwd);
  console.log(`**工作区：** \`${root}\``);
  console.log();
  console.log('| # | 会话 | UUID | 最近活动 | 大小 |');
  console.log('|---|------|------|----------|------|');
  sessions.forEach((s, i) => {
    const dot = active.has(s.uuid) ? '● ' : '';
    console.log(`| ${i + 1} | ${dot}${s.name} | \`${s.uuid.slice(0, 8)}\` | ${store.fmt_age(s.mtime)} | ${store.fmt_size(s.size)} |`);
  });
  const total = sessions.reduce((a, s) => a + s.size, 0);
  console.log();
  console.log(`**${sessions.length} 个会话** · 共 ${store.fmt_size(total)}`);
  if (sessions.some(s => active.has(s.uuid))) {
    console.log();
    console.log('● 表示活跃会话（正在使用），不允许直接删除。');
  }
}

function sessions_all(cwd) {
  // 新增：列出所有工作区下的所有会话，跨工作区。
  const projects = store.all_projects().filter(p => p.sessions.length);
  if (!projects.length) { console.log('没有找到任何会话。'); return; }
  const active = store.active_ids();
  console.log('| # | 工作区 | 会话 | UUID | 最近活动 | 大小 |');
  console.log('|---|------|------|------|----------|------|');
  let i = 0;
  for (const p of projects) {
    for (const s of p.sessions) {
      i++;
      const dot = active.has(s.uuid) ? '● ' : '';
      console.log(`| ${i} | ${p.name} | ${dot}${s.name} | \`${s.uuid.slice(0, 8)}\` | ${store.fmt_age(s.mtime)} | ${store.fmt_size(s.size)} |`);
    }
  }
  const total = projects.reduce((a, p) => a + p.sessions.length, 0);
  const size = projects.reduce((a, p) => a + p.sessions.reduce((x, s) => x + s.size, 0), 0);
  console.log();
  console.log(`**${total} 个会话**（分布在 ${projects.length} 个工作区）· 共 ${store.fmt_size(size)}`);
  if (projects.some(p => p.sessions.some(s => active.has(s.uuid)))) {
    console.log();
    console.log('● 表示活跃会话（正在使用），不允许直接删除。');
  }
}

function sessions_delete(cwd, selectors, dryRun) {
  // 跨所有工作区按 uuid 前缀匹配（uuid 全局唯一），不再局限于当前工作区；cwd 参数已无需使用。
  const byUuid = new Map(); // uuid -> { session, project }
  for (const p of store.all_projects()) {
    for (const s of p.sessions) byUuid.set(s.uuid, { session: s, project: p });
  }
  const all = [...byUuid.values()].map(x => x.session);
  const active = store.active_ids();
  const targets = [];   // { session, project }
  const skipped = [];
  for (const sel of selectors) {
    const hits = all.filter(s => s.uuid.startsWith(sel));
    if (!hits.length) { skipped.push({ prefix: sel, reason: '未找到匹配的会话' }); continue; }
    if (hits.length > 1) { skipped.push({ prefix: sel, reason: `匹配到 ${hits.length} 个会话，请用更长的前缀`, candidates: hits }); continue; }
    const s = hits[0];
    if (active.has(s.uuid)) { skipped.push({ prefix: sel, reason: '这是当前正在使用的会话，无法从内部删除', candidates: [s] }); continue; }
    if (!targets.some(t => t.session.uuid === s.uuid)) targets.push(byUuid.get(s.uuid));
  }

  if (!targets.length) {
    if (skipped.length) _report_skipped(skipped);
    else console.log('没有可删除的会话。运行 `/sessions all` 查看所有工作区的 UUID。');
    return;
  }

  if (dryRun) {
    console.log(`仅查看将删除 **${targets.length} 个会话** 的内容：`);
    console.log();
    for (const { session: s, project } of targets) {
      console.log(`**${s.name}**（\`${s.uuid.slice(0, 8)}\`，工作区：${project.name}）:`);
      for (const p of s.artifacts) {
        console.log(`- \`~/.claude/${rel(p)}\`（${store.fmt_size(store.du(p))}）`);
      }
      console.log('- 其在 `history.jsonl` 中的记录');
      _report_unclaimed(s.unclaimed);
    }
    console.log();
    console.log('以上仅为查看，未删除任何内容。');
    if (skipped.length) { console.log(); _report_skipped(skipped); }
    return;
  }

  // 在删除前先取好名称与未认领路径（删除后会话文件已不在，读不到名字）
  const sessions = targets.map(t => t.session);
  const names = new Map(sessions.map(s => [s.uuid, s.name]));
  const unclaimedByUuid = new Map(sessions.map(s => [s.uuid, s.unclaimed]));
  const { purged, freed, removed } = store.purge(sessions);
  if (purged.length) {
    console.log(`已删除 **${purged.length} 个会话**：${purged.map(s => names.get(s.uuid)).join('、')}。释放 ${store.fmt_size(freed)}。`);
    if (removed.length) {
      console.log();
      console.log('涉及的文件/目录：');
      for (const r of removed) console.log(`- \`~/.claude/${rel(r.path)}\`（${store.fmt_size(r.size)}）`);
    }
  }
  const notPurged = sessions.filter(t => !purged.some(p => p.uuid === t.uuid));
  if (notPurged.length) {
    console.log(`未能删除：${notPurged.map(s => names.get(s.uuid)).join('、')}（其会话文件仍在磁盘上）。`);
  }
  _report_failed();
  for (const s of purged) _report_unclaimed(unclaimedByUuid.get(s.uuid) || []);
  if (skipped.length) { console.log(); _report_skipped(skipped); }
}

function _report_skipped(skipped) {
  for (const sk of skipped) {
    console.log(`\`${sk.prefix}\`：${sk.reason}`);
    if (sk.candidates) for (const c of sk.candidates) console.log(`  - \`${c.uuid.slice(0, 8)}\` ${c.name}`);
  }
}

function sessions_browse(cwd) {
  const root = store.project_dir(cwd);
  if (!root) { console.log('尚无工作区目录。'); return; }
  win.reveal(root);
  console.log(`已打开 \`${root}\``);
}

// ---------------------------------------------------------------------------
// projects —— 全量地图；删除你已完成的工作区
// ---------------------------------------------------------------------------

function _one_project(selector) {
  // 把名称解析为唯一工作区；否则打印原因并返回 null。
  // 工作区可由完整路径、编码目录名、或尾部路径分量命名（kit-ctf、code/kit-ctf）。
  const sel = String(selector || '').trim().replace(/[\\/]+$/, '');
  if (!sel) { console.log('请提供一个工作区名。'); return null; }
  const normSel = win.normalize_cwd(sel);
  const hits = store.all_projects().filter(p => {
    const name = p.name;
    const normName = win.normalize_cwd(name);
    return sel === name || sel === path.basename(p.dir) || normName === normSel || normName.endsWith('\\' + normSel);
  });
  if (hits.length === 1) return hits[0];
  if (!hits.length) {
    console.log(`没有匹配 \`${selector}\` 的工作区。`);
  } else {
    console.log(`\`${selector}\` 匹配到 ${hits.length} 个工作区，请缩小范围：`);
    for (const p of hits) console.log(`- ${p.name}`);
  }
  return null;
}

function projects_list(cwd) {
  const projects = store.all_projects();
  if (!projects.length) { console.log('未找到任何工作区。'); return; }
  const current = store.project_dir(cwd);
  const active = store.active_ids();
  console.log('| # | 工作区 | 会话 | 活跃会话 | 记忆 | 最近活动 | 大小 | 状态 |');
  console.log('|---|------|------|----------|------|----------|------|------|');
  projects.forEach((p, i) => {
    const here = (p.dir === current) ? '（当前）' : '';
    const act = p.sessions.filter(s => active.has(s.uuid)).map(s => s.uuid.slice(0, 8));
    const activeCell = act.length ? act.map(u => `\`${u}\``).join(' ') : '否';
    console.log(`| ${i + 1} | ${p.name}${here} | ${p.sessions.length} | ${activeCell} | ${p.memory ? store.fmt_size(p.memory) : ''} | ${store.fmt_age(p.last_active)} | ${store.fmt_size(p.size)} | ${state_zh(p.state)} |`);
  });
  const dead = projects.filter(p => p.state === 'dead');
  const empty = projects.filter(p => p.state === 'empty');
  if (dead.length) {
    const size = dead.reduce((a, p) => a + p.size, 0);
    console.log();
    console.log(`**${dead.length} 个已丢失工作区**：其目录已不存在，Claude Code 不会再用到为其保留的内容（${store.fmt_size(size)}）。用 \`/projects delete dead\` 可全部删除。`);
  }
  if (empty.length) {
    console.log();
    console.log(`**${empty.length} 个无会话工作区**：无会话残留，但其记忆会在下次启动时加载。`);
  }
  _report_unreadable();
}

function _targets(cwd, selector) {
  // 选择器命中的工作区：dead（已丢失）/ empty（无会话）表示该状态下全部，否则按名称解析为一个。
  if (selector === 'dead') {
    const found = store.all_projects().filter(p => p.state === 'dead');
    if (!found.length) console.log('没有「已丢失」工作区。');
    return found;
  }
  if (selector === 'empty') {
    const found = store.all_projects().filter(p => p.state === 'empty');
    if (!found.length) console.log('没有「无会话」工作区。');
    return found;
  }
  const p = _one_project(selector);
  return p ? [p] : [];
}

function _remember(selector, targets) {
  // 固定已查看的集合，使 --confirm 只删除查看过的那批，与之后的变化无关。
  try { fs.writeFileSync(PREVIEW, JSON.stringify({ selector, dirs: targets.map(p => p.dir).sort() }), 'utf8'); } catch {}
}

function _previewed(selector, targets) {
  try {
    const pinned = JSON.parse(fs.readFileSync(PREVIEW, 'utf8'));
    return pinned.selector === selector && JSON.stringify(pinned.dirs) === JSON.stringify(targets.map(p => p.dir).sort());
  } catch { return false; }
}

function _print_project_plan(plan) {
  console.log(`- \`~/.claude/${rel(plan.dir)}\`（目录，共 ${store.fmt_size(plan.dirSize)}）`);
  for (const s of plan.sessions) {
    console.log(`  - ${s.name}（\`${s.uuid.slice(0, 8)}\`）:`);
    for (const f of s.files) console.log(`    - \`~/.claude/${rel(f.path)}\`（${store.fmt_size(f.size)}）`);
  }
  if (plan.memory) console.log(`  - \`~/.claude/${rel(plan.memory.path)}\`（目录，${store.fmt_size(plan.memory.size)}）`);
  for (const x of plan.extra) console.log(`- \`~/.claude/${rel(x.path)}\`（${store.fmt_size(x.size)}）`);
}

function projects_delete(cwd, selector, confirm) {
  const targets = _targets(cwd, selector);
  if (!targets.length) return;
  // dead / empty 是直接删除，不走「仅查看 + --confirm」两步确认。
  const direct = selector === 'dead' || selector === 'empty';
  if (confirm && !direct && !_previewed(selector, targets)) {
    console.log('工作区集合自上次查看后已变化，或尚未查看。未删除任何内容。当前将删除的内容如下：');
    confirm = false;
  }
  const here = store.project_dir(cwd);
  const active = store.active_ids();
  for (const p of targets) {
    if (p.dir === here) {
      console.log('不能删除你正处身的工作区。请到其他目录运行。');
      return;
    }
    if (p.sessions.some(s => active.has(s.uuid))) {
      console.log(`**${p.name}** 含活动会话，请先关闭它们。`);
      return;
    }
  }

  if (!confirm && !direct) {
    console.log(targets.length > 1 ? `仅查看将删除 **${targets.length} 个工作区** 的内容：` : `仅查看将删除 **${targets[0].name}** 的内容：`);
    console.log();
    let total = 0;
    for (const p of targets) {
      const plan = store.project_removals(p);
      const sub = plan.dirSize + plan.extra.reduce((a, x) => a + x.size, 0);
      total += sub;
      console.log(`**${p.name}**（${p.sessions.length} 个会话，共 ${store.fmt_size(sub)}）`);
      _print_project_plan(plan);
      console.log('- 其在 `history.jsonl` 中的记录');
      if (p.cwd) console.log('- `~/.claude.json` 中的工作区条目（由 `claude project purge` 移除）');
      console.log();
    }
    console.log(`文件将移入回收站，可回收 ${store.fmt_size(total)}。以上仅为查看，未删除任何内容。确认后加 \`--confirm\`。`);
    _remember(selector, targets);
    return;
  }

  try { fs.unlinkSync(PREVIEW); } catch {}
  let freed = 0;
  const unpurged = [];
  const plans = [];
  for (const p of targets) {
    const r = store.delete_project(p);
    freed += r.freed;
    if (p.cwd && !r.native) unpurged.push(p.cwd);
    plans.push(r.plan);
  }
  const what = targets.length === 1 ? targets[0].name : `${targets.length} 个工作区`;
  console.log(`已删除 **${what}**。释放 ${store.fmt_size(freed)}。轻松了。`);
  console.log();
  console.log('已删除的文件/目录：');
  for (const plan of plans) _print_project_plan(plan);
  _report_failed();
  for (const cwd of unpurged) {
    console.log();
    console.log(`未能运行 \`claude project purge\`，\`~/.claude.json\` 中 \`${cwd}\` 的条目可能仍存在。检查：\`claude project purge --dry-run ${cwd}\``);
  }
}

function projects_browse(cwd, selector) {
  const p = _one_project(selector);
  if (!p) return;
  if (p.cwd && fs.existsSync(p.cwd)) {
    win.reveal(p.cwd);
    console.log(`已打开 \`${p.cwd}\``);
  } else {
    win.reveal(p.dir);
    console.log(`工作区目录已不存在，已打开其残留目录 \`${p.dir}\``);
  }
}

// ---------------------------------------------------------------------------
// 帮助
// ---------------------------------------------------------------------------

function sessions_help() {
  console.log(`# /sessions 会话管理命令

| 命令 | 类型 | 参数 | 作用 |
|------|------|------|------|
| \`/sessions\` | 查询 | — | 列出当前工作区的所有会话 |
| \`/sessions list\` | 查询 | — | 同上 |
| \`/sessions all\` | 查询 | — | 列出所有工作区下的所有会话（跨工作区） |
| \`/sessions delete <前缀>…\` | 删除 | 一个或多个 uuid 前缀 | 删除一个或多个会话（跨所有工作区） |
| \`/sessions delete <前缀>… --preview\` | 查询 | 同上 | 仅查看将删除的内容，不真删 |
| \`/sessions browse\` | 查询 | — | 用资源管理器打开当前工作区目录 |
| \`/sessions help\` | 查询 | — | 显示本帮助 |

示例：
- \`/sessions delete 816f80e7\` 删除单个会话
- \`/sessions delete 816f80e7 fb0efce1\` 一次删除两个会话`);
}

function projects_help() {
  console.log(`# /projects 工作区管理命令

| 命令 | 类型 | 参数 | 作用 |
|------|------|------|------|
| \`/projects\` | 查询 | — | 列出所有工作区（含状态） |
| \`/projects delete <名称>\` | 查询 | 工作区名 | 仅查看将删除某工作区 |
| \`/projects delete <名称> --confirm\` | 删除 | 同上 | 确认删除该工作区相关文件 |
| \`/projects delete dead\` | 删除 | — | 直接删除所有「已丢失」工作区 |
| \`/projects delete empty\` | 删除 | — | 直接删除所有「无会话」工作区 |
| \`/projects browse <名称>\` | 查询 | 工作区名 | 用资源管理器打开该工作区目录 |
| \`/projects help\` | 查询 | — | 显示本帮助 |

状态说明：
- **dead（已丢失）**：工作区目录已不存在，Claude Code 不会再用到为其保留的会话、记忆、历史与配置残留，通常是最该删的。可一键 \`/projects delete dead\`。
- **empty（无会话）**：工作区目录还在，但没有会话了（被年龄清理或已删除），其记忆下次启动仍会加载。仅在明确要删时用 \`/projects delete empty\`。

工作区名可用完整路径、编码目录名（如 \`C--work-my-project\`）或尾部路径分量（如 \`my-project\`）。`);
}

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------

function _report_failed() {
  if (!store.FAILED.length) return;
  console.log();
  console.log('操作系统拒绝删除以下内容，它们仍在磁盘上：');
  for (const [p, why] of store.FAILED) console.log(`- \`${p}\`：${why}`);
  console.log();
  console.log('沙箱化的 Claude Code 会话无法写入 \`~/.claude\`。请在非沙箱会话中运行。');
}

function _report_unclaimed(paths) {
  // 以该会话命名、但本工具不认识的目录里的文件。保留不动。
  if (!paths.length) return;
  const found = [...new Set(paths.map(p => {
    const kind = (() => { try { return fs.statSync(p).isDirectory() ? '目录' : '文件'; } catch { return '文件'; } })();
    return `${rel(p)}（${kind}，${store.fmt_size(store.du(p))}）`;
  }))];
  console.log();
  console.log('未删除。以下内容以该会话命名，但本工具不认识其所在目录，故保留：');
  for (const f of found) console.log(`- \`~/.claude/${f.split('（')[0]}\``);
}

function _report_unreadable() {
  if (!store.UNREADABLE.length) return;
  const names = store.UNREADABLE.map(p => `\`${p}\``).join('、');
  console.log();
  console.log(`无法读取 ${names}，因此上面部分路径是目录名、部分状态可能有误。沙箱化的 Claude Code 会话会拦截这些文件；请在非沙箱会话中运行。`);
}

// ---------------------------------------------------------------------------

function main(argv) {
  if (argv.length < 2) { console.log(USAGE); return; }
  const noun = argv[0];
  const cwd = argv[1];
  const rest = argv.slice(2);
  const verb = rest[0] || '';
  const confirm = rest.includes('--confirm');
  const dryRun = rest.includes('--preview') || rest.includes('--dry-run');
  // 选择器/参数：动词之后、非已知选项、非 -- 开头的 token
  const args = rest.slice(1).filter(a => !OPTIONS.has(a) && !a.startsWith('--'));
  const arg = args[0] || '';
  // 拼错的 --preview 绝不能落到真正的删除上
  const unknown = rest.filter(a => a.startsWith('-') && !OPTIONS.has(a) && a !== arg);
  if (unknown.length) {
    console.log(`未知选项 \`${unknown[0]}\`，未执行任何操作。`);
    console.log(USAGE);
    return;
  }

  if (noun === 'sessions') {
    if (verb === 'delete') sessions_delete(cwd, args, dryRun);
    else if (verb === 'browse') sessions_browse(cwd);
    else if (verb === 'all') sessions_all(cwd);
    else if (verb === 'help') sessions_help();
    else sessions_list(cwd);
  } else if (noun === 'projects') {
    if (verb === 'delete') projects_delete(cwd, arg, confirm);
    else if (verb === 'browse') projects_browse(cwd, arg);
    else if (verb === 'help') projects_help();
    else projects_list(cwd);
  } else {
    console.log(USAGE);
  }
}

main(process.argv.slice(2));
