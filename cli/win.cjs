'use strict';
// win.cjs —— Windows 专有能力：路径规范化、回收站、资源管理器。
//
// 本插件仅支持 Windows。所有删除优先移入系统回收站，失败才回退到永久删除。

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// 规范化 Windows 路径：正斜杠 → 反斜杠，统一分隔符。
// 用于消除 history.jsonl（反斜杠）与 ~/.claude.json（正斜杠）之间的非确定性。
function normalize_cwd(p) {
  return path.win32.normalize(String(p).replace(/\//g, '\\'));
}

// 判断 child 是否位于 parent 目录之下（含相等）。删除护栏：只允许 ~/.claude 之内。
function is_under(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// 批量移入回收站。返回删除失败的 [{ path, err }]（空数组 = 全部成功）。
function recycle_many(paths) {
  if (recycle_via_powershell(paths)) return [];
  // 回收站不可用（被禁用 / PowerShell 缺失）→ 回退永久删除
  const failed = [];
  for (const p of paths) {
    try {
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
    } catch (e) {
      failed.push({ path: p, err: e.message });
    }
  }
  return failed;
}

// 用 PowerShell + Microsoft.VisualBasic 把路径移入回收站（非交互、不弹确认框）。
function recycle_via_powershell(paths) {
  const arr = paths.map(p => "'" + String(p).replace(/'/g, "''") + "'").join(', ');
  const script = [
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    'foreach ($p in @(' + arr + ')) {',
    '  if (Test-Path -LiteralPath $p) {',
    '    if ((Get-Item -LiteralPath $p -Force).PSIsContainer) {',
    '      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p,[Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,[Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
    '    } else {',
    '      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p,[Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,[Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
    '    }',
    '  }',
    '}'
  ].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return r.status === 0;
}

// 用资源管理器打开目录（仅 Windows）。用 PowerShell Invoke-Item 打开，比直接 explorer.exe 可靠。
function reveal(p) {
  const q = "'" + String(p).replace(/'/g, "''") + "'";
  const script = 'Invoke-Item -LiteralPath ' + q;
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true,
  });
}

module.exports = { normalize_cwd, is_under, recycle_many, reveal };
