import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fixture = `
globalThis.fetch = async (url, options) => {
  if (url.endsWith('/healthz')) return new Response();
  if (url.endsWith('/v1/models')) {
    return Response.json({ data: [{ id: 'test/instruct:v2' }, { id: 'qwen3-1.7b' }] });
  }
  if (url.endsWith('/system')) {
    return Response.json({ loaded_models: [{ id: 'test/instruct:v2', memory_fit: { gpu_layers: 8, total_layers: 12 } }] });
  }
  if (!url.includes('/webhook/')) throw new Error('Unexpected upstream URL ' + url);

  const { model, messages } = JSON.parse(options.body);
  return Response.json({
    model: messages.at(-1).content === 'Return the wrong model' ? 'qwen3-1.7b' : model,
    choices: [{ message: { content: JSON.stringify({ model, messages }) } }]
  });
};
`;

test('discovers models, routes the selection, and stores it with the request', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'signal-models-'));
  const preload = join(directory, 'fixture.mjs');
  await writeFile(preload, fixture);
  const script = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const server = spawn(process.execPath, ['--import', './fixture.mjs', script], {
    cwd: directory, env: { ...process.env, PORT: '0', DEFAULT_MODEL: 'test/instruct:v2', GPU_TELEMETRY: '0' },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  const exited = once(server, 'exit');
  t.after(async () => {
    server.kill();
    await exited;
    await rm(directory, { recursive: true, force: true });
  });
  const startup = await Promise.race([
    once(server.stdout, 'data').then(([line]) => line.toString()),
    exited.then(([code]) => { throw Error('Console exited during startup (' + code + ')'); })
  ]);
  const base = 'http://127.0.0.1:' + startup.match(/port (\d+)/)[1];
  const chatId = crypto.randomUUID();
  const otherModel = 'test/instruct:v2';
  const originalModel = 'qwen3-1.7b';
  const makeMessage = (prompt, model) => ({ id: crypto.randomUUID(), chatId, prompt, model });
  const send = message => fetch(base + '/api/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message)
  });

  const overview = await (await fetch(base + '/api/overview')).json();
  assert.equal(overview.model, otherModel);
  assert.deepEqual(overview.health.models, [
    { id: originalModel, runtime: null }, { id: otherModel, runtime: { gpuLayers: 8, totalLayers: 12 } }
  ]);

  const first = makeMessage('Use the default model');
  const firstRow = await (await send(first)).json();
  assert.equal(firstRow.model, otherModel);
  const firstUpstream = JSON.parse(firstRow.reply);
  assert.equal(firstUpstream.model, otherModel);
  assert.doesNotMatch(firstUpstream.messages[0].content, /\/no_think/);

  const second = makeMessage('Switch to another model', originalModel);
  const secondRow = await (await send(second)).json();
  assert.equal(secondRow.model, originalModel);
  const secondUpstream = JSON.parse(secondRow.reply);
  assert.equal(secondUpstream.model, originalModel);
  assert.match(secondUpstream.messages[0].content, /\/no_think/);
  assert.deepEqual(secondUpstream.messages.slice(1, 3), [
    { role: 'user', content: first.prompt }, { role: 'assistant', content: firstRow.reply }
  ]);
  assert.deepEqual(await (await send(second)).json(), secondRow);
  assert.equal((await send({ ...second, model: otherModel })).status, 409);
  assert.equal((await send(makeMessage('Use a missing model', 'uninstalled'))).status, 400);

  const failed = await (await send(makeMessage('Return the wrong model', otherModel))).json();
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /Update the n8n workflow/);

  const history = await (await fetch(base + '/api/chats/' + chatId)).json();
  assert.deepEqual(history.map(row => row.model), [otherModel, originalModel, otherModel]);
  const log = await (await fetch(base + '/api/requests')).json();
  assert.equal(log.rows.find(row => row.id === second.id).model, originalModel);
});
