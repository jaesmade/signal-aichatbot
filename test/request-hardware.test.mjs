import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Supply sensor readings and finish the webhook only after the server has sampled them.
const fixture = `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

let generation;
childProcess.execFile = (file, args, options, callback) => {
  const memoryUsed = generation ? generation.readings.shift() : 600;
  queueMicrotask(() => callback(null, { stdout: 'Test GPU, 20, ' + memoryUsed + ', 4096, 55' }));
  if (generation && generation.readings.length === 0) {
    const { finish, response } = generation;
    generation = undefined;
    setTimeout(() => finish(response), 100);
  }
};
syncBuiltinESMExports();

globalThis.fetch = async (url, options) => {
  if (url.endsWith('/healthz')) return new Response();
  if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: 'qwen3-1.7b' }] });
  if (url.endsWith('/system')) return Response.json({});
  if (!url.includes('/webhook/')) throw new Error('Unexpected upstream URL ' + url);

  const { messages } = JSON.parse(options.body);
  const fails = messages.at(-1).content === 'Fail this request';
  const response = fails ? new Response(null, { status: 503 }) :
    Response.json({ choices: [{ message: { content: 'Reply' } }] });
  if (process.env.GPU_TELEMETRY !== '1') return response;
  const readings = fails ? [900] : [3800, 3980, 3900, 3820, 3750, 600];
  return new Promise(finish => { generation = { readings, response, finish }; });
};
`;

test('request history retains the sampled peak and cleared warnings across restarts', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'signal-hardware-'));
  let server, stopped;
  async function stopServer() {
    if (!server) return;
    server.kill();
    await stopped;
    server = undefined;
  }
  t.after(async () => {
    await stopServer();
    await rm(directory, { recursive: true, force: true });
  });

  const chatId = crypto.randomUUID();
  const legacyId = crypto.randomUUID();
  await mkdir(join(directory, 'data'));
  const db = new DatabaseSync(join(directory, 'data', 'signal.sqlite'));
  try {
    db.exec(`
      CREATE TABLE chats(id TEXT PRIMARY KEY, title TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE requests(id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), started INTEGER NOT NULL, prompt TEXT NOT NULL, reply TEXT, status TEXT NOT NULL, duration INTEGER, input_tokens INTEGER, output_tokens INTEGER, error TEXT);
    `);
    db.prepare('INSERT INTO chats VALUES (?, ?, ?)').run(chatId, 'Legacy chat', Date.now());
    db.prepare("INSERT INTO requests (id, chat_id, started, prompt, status) VALUES (?, ?, ?, 'Legacy request', 'ok')")
      .run(legacyId, chatId, Date.now());
  } finally {
    db.close();
  }

  const preload = join(directory, 'fixture.mjs');
  await writeFile(preload, fixture);
  const script = fileURLToPath(new URL('../server.mjs', import.meta.url));
  async function startServer(gpuTelemetry) {
    server = spawn(process.execPath, ['--import', './fixture.mjs', script], {
      cwd: directory, env: { ...process.env, PORT: '0', GPU_TELEMETRY: gpuTelemetry },
      stdio: ['ignore', 'pipe', 'inherit']
    });
    stopped = once(server, 'exit');
    const startup = await Promise.race([
      once(server.stdout, 'data').then(([line]) => line.toString()),
      stopped.then(([code]) => { throw new Error('Console exited during startup (' + code + ')'); })
    ]);
    return 'http://127.0.0.1:' + startup.match(/port (\d+)/)[1];
  }

  let base = await startServer('1');
  async function get(path) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    return response.json();
  }
  async function send(prompt, id = crypto.randomUUID()) {
    const response = await fetch(base + '/api/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId, id, prompt })
    });
    assert.equal(response.status, 200);
    return response.json();
  }

  const legacy = (await get('/api/requests')).rows.find(row => row.id === legacyId);
  assert.equal(legacy.hardware, null);
  assert.equal(legacy.model, 'qwen3-1.7b');

  const success = await send('Measure a reply');
  assert.equal(success.status, 'ok');
  assert.equal(success.hardware.peakVramMiB, 3980);
  assert.deepEqual(success.hardware.warnings.map(warning => warning.id), ['vram']);
  assert.deepEqual((await get('/api/device')).warnings, []);

  const failed = await send('Fail this request');
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.hardware, { peakVramMiB: 900, warnings: [] });
  assert.deepEqual(await send('Measure a reply', success.id), success);

  await stopServer();
  base = await startServer('0');
  for (const path of ['/api/overview', '/api/requests']) {
    const { rows } = await get(path);
    assert.deepEqual(rows.find(row => row.id === success.id).hardware, success.hardware);
    assert.deepEqual(rows.find(row => row.id === failed.id).hardware, failed.hardware);
    assert.equal(rows.find(row => row.id === legacyId).hardware, null);
  }
  const unmeasured = await send('No hardware sensors');
  assert.equal(unmeasured.status, 'ok');
  assert.equal(unmeasured.hardware, null);
});
