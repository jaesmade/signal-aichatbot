import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { before, after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

let directory, server, stopped, db, base;
const day = 86400000;
const now = Date.now();
const phrase = 'Café 50%_ready';
const expected = [];
const chat = crypto.randomUUID();

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'signal-log-'));
  server = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], {
    cwd: directory, env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit']
  });
  stopped = once(server, 'exit');
  const startup = await Promise.race([
    once(server.stdout, 'data').then(([line]) => line.toString()),
    stopped.then(([code]) => { throw Error('Console exited during startup (' + code + ')'); })
  ]);
  base = 'http://127.0.0.1:' + startup.match(/port (\d+)/)[1];
  db = new DatabaseSync(join(directory, 'data', 'signal.sqlite'));
  db.prepare('INSERT INTO chats VALUES (?, ?, ?)').run(chat, 'Search fixture', now);
  const insert = db.prepare('INSERT INTO requests (id, chat_id, started, prompt, status) VALUES (?, ?, ?, ?, ?)');
  const add = (age, prompt, status) => {
    const id = crypto.randomUUID();
    insert.run(id, chat, now - age, prompt, status);
    return id;
  };
  for (let i = 0; i < 105; i++) add(0, 'Recent unrelated prompt', 'ok');
  for (let i = 0; i < 105; i++) expected.push(add(2 * day, 'x'.repeat(110) + phrase, 'failed'));
  add(2 * day, phrase, 'ok');
  add(2 * day, 'Café 500xready', 'failed');
  add(8 * day, phrase, 'failed');
});

after(async () => {
  db?.close();
  if (server) {
    server.kill();
    await stopped;
  }
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function search(options) {
  const response = await fetch(base + '/api/requests?' + new URLSearchParams(options));
  assert.equal(response.status, 200);
  return response.json();
}

test('search matches a literal phrase in full prompts across the selected period and status', async () => {
  const options = { q: phrase.toUpperCase(), status: 'failed', days: 7 };
  const first = await search(options);
  assert.ok(first.rows.length > 0 && first.rows.length < expected.length);
  assert.ok(first.nextCursor);
  const seen = first.rows.map(row => row.id);
  // A newer matching request arrives while browsing the older, tied timestamps.
  const newer = crypto.randomUUID();
  db.prepare('INSERT INTO requests (id, chat_id, started, prompt, status) VALUES (?, ?, ?, ?, ?)')
    .run(newer, chat, now, phrase, 'failed');
  let page = first;
  while (page.nextCursor) {
    page = await search({ ...options, before: page.nextCursor });
    assert.ok(page.rows.length > 0);
    seen.push(...page.rows.map(row => row.id));
    assert.ok(seen.length <= expected.length);
  }
  assert.deepEqual(seen, [...expected].reverse());
  const recent = await search({ ...options, days: 1 });
  assert.deepEqual(recent.rows.map(row => row.id), [newer]);
  assert.equal(recent.nextCursor, null);
});
