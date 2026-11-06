#!/usr/bin/env node
// 调用 native 通知发送端的最小示例（Node 侧集成参考）。
// 运行： node native/samples/invoke-from-node.cjs

const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const exe = path.join(__dirname, '..', 'bin', 'Release', 'DshNotificationSink.exe');
if (!fs.existsSync(exe)) {
  console.error('先构建：pwsh -File native/build.ps1');
  process.exit(1);
}

const request = {
  id: 'sample-from-node',
  appName: 'DeepSeek Harness',
  title: '节点侧调用成功',
  body: '这条通知由 Node 以子进程方式调用 DshNotificationSink.exe 发出。',
  tag: 'dsh-node-sample',
  group: 'dsh',
  scenario: 'default',
  urgency: 'normal',
  attribution: 'DeepSeek Harness',
  launchArgs: 'dsh://notification/sample-from-node',
};

// 方式一：走 stdin（推荐，免去临时文件）
const byStdin = spawnSync(exe, [], {
  input: JSON.stringify(request),
  encoding: 'utf8',
  windowsHide: true,
  timeout: 3000,
});

// 方式二：把一个 JSON 文件路径作为 argv[1]
const requestFile = path.join(__dirname, '..', 'bin', 'sample-request.json');
fs.writeFileSync(requestFile, JSON.stringify({ ...request, tag: 'dsh-node-sample-file' }, null, 2), 'utf8');
const byFile = spawnSync(exe, [requestFile], { encoding: 'utf8', windowsHide: true, timeout: 3000 });

for (const [label, result] of [['stdin', byStdin], ['file-arg', byFile]]) {
  const line = (result.stdout || '').trim();
  let parsed = null;
  try {
    parsed = JSON.parse(line);
  } catch {
    /* 保持 null，下面按失败处理 */
  }

  if (result.status === 0 && parsed && parsed.ok) {
    console.log(`[${label}] ok=true id=${parsed.notificationId} via=${parsed.via} aumid=${parsed.aumid} elapsedMs=${parsed.elapsedMs}`);
  } else {
    console.error(`[${label}] 失败 status=${result.status} stdout=${line} stderr=${(result.stderr || '').trim()}`);
    process.exitCode = 1;
  }
}
