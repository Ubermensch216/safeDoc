// 평가용: 앱과 같은 옵션으로 내장 엔진을 띄우고 직접 붙는다 (셸의 engine.rs 역할)

import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, parse } from 'node:path';

const ARGS = JSON.parse(readFileSync(new URL('../desktop/engine-args.json', import.meta.url), 'utf8'));

const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** dir: engine\ 과 models\ 가 들어 있는 폴더 */
export async function startEngine(dir) {
  const models = readdirSync(join(dir, 'models')).filter((f) => f.endsWith('.gguf'));
  const file = models.find((f) => !f.startsWith('mtp-'));
  const draft = models.find((f) => f.startsWith('mtp-'));
  const draftArgs = draft ? ['--spec-type', 'draft-mtp', '--spec-draft-model', join(dir, 'models', draft)] : [];
  const port = await freePort();
  const key = randomBytes(32).toString('hex');
  const child = spawn(join(dir, 'engine', 'llama-server.exe'), ['-m', join(dir, 'models', file), '--port', String(port), ...draftArgs, ...ARGS], {
    env: { ...process.env, LLAMA_API_KEY: key }, stdio: 'ignore', windowsHide: true,
  });
  process.on('exit', () => child.kill());

  const call = (path, init) => fetch(`http://127.0.0.1:${port}${path}`, {
    ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
  });
  return {
    status: async () => {
      if (child.exitCode !== null) return { state: 'failed', message: `엔진 종료 (${child.exitCode})` };
      const res = await call('/props').catch(() => null);
      if (!res?.ok) return { state: 'loading' };
      return { state: 'ready', model: parse(file).name, build: (await res.json()).build_info };
    },
    chat: (body, signal) => call('/v1/chat/completions', { method: 'POST', body, signal }),
    // 작업 집합은 디스크에서 읽어 둔 모델 파일도 포함하고, 전용 메모리는 엔진이 따로 잡은 양이다
    memory: () => execFileSync('powershell', ['-NoProfile', '-Command',
      `[Console]::OutputEncoding = [Text.Encoding]::UTF8; $p = Get-Process -Id ${child.pid}; '{0:N2}GB (최대 {1:N2}GB) · 전용 {2:N2}GB' -f ($p.WorkingSet64/1GB), ($p.PeakWorkingSet64/1GB), ($p.PrivateMemorySize64/1GB)`],
    { encoding: 'utf8' }).trim(),
  };
}
