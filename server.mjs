import http from 'node:http';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const model = 'qwen3-1.7b';
const localAI = 'http://localai:8080';
const n8n = 'http://n8n:5678';
mkdirSync('data', { recursive: true });
const db = new DatabaseSync('data/signal.sqlite');
db.exec([
  'PRAGMA journal_mode=WAL',
  'PRAGMA foreign_keys=ON',
  'CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY, title TEXT NOT NULL, created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), started INTEGER NOT NULL, prompt TEXT NOT NULL, reply TEXT, status TEXT NOT NULL, duration INTEGER, input_tokens INTEGER, output_tokens INTEGER, error TEXT)',
  'CREATE INDEX IF NOT EXISTS requests_started ON requests(started)',
  'CREATE INDEX IF NOT EXISTS requests_chat ON requests(chat_id, started)',
  "UPDATE requests SET status='failed', error='The service restarted before the reply arrived.' WHERE status='running'"
].join(';'));
const sql = (query) => db.prepare(query);
const systemMessage = { role: 'system', content: 'You are a helpful local chat assistant. Answer the user directly and concisely. /no_think' };
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/warnings.mjs', ['warnings.mjs', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/mark.svg', ['mark.svg', 'image/svg+xml']]
]);
const fail = (status, message) => Object.assign(new Error(message), { status });
const uuid = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
const runCommand = promisify(execFile);
const listFields = 'id,chat_id,started,status,duration,input_tokens,output_tokens';
const resultById = sql('SELECT * FROM requests WHERE id=?');
let generating = false;

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 15000) throw fail(413, 'Message is too large.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw fail(400, 'Invalid message format.'); }
}

function context(chatId, prompt) {
  const history = sql("SELECT prompt,reply FROM requests WHERE chat_id=? AND status='ok' ORDER BY started DESC LIMIT 8").all(chatId);
  const messages = [{ role: 'user', content: prompt }];
  let remaining = 3300 - Buffer.byteLength(prompt);
  for (const row of history) {
    remaining -= Buffer.byteLength(row.prompt + row.reply) + 32;
    if (remaining < 0) break;
    messages.unshift({ role: 'user', content: row.prompt }, { role: 'assistant', content: row.reply });
  }
  return [systemMessage, ...messages];
}

async function sendMessage(body) {
  const { id, chatId } = body || {};
  const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
  if (!uuid(id) || !uuid(chatId) || !prompt) throw fail(400, 'Enter a message to start chatting.');
  if (Buffer.byteLength(prompt) > 2800) throw fail(400, 'Shorten the message to fit the local model’s context (2,800 UTF-8 bytes).');
  const previous = resultById.get(id);
  if (previous) {
    if (previous.chat_id !== chatId || previous.prompt !== prompt) throw fail(409, 'This message ID is already in use.');
    return previous;
  }
  if (generating) throw fail(429, 'Qwen is answering another message. Try again in a moment.');
  const messages = context(chatId, prompt);
  const started = Date.now();
  db.exec('BEGIN');
  try {
    sql('INSERT OR IGNORE INTO chats VALUES(?,?,?)').run(chatId, prompt.slice(0, 64), started);
    sql("INSERT INTO requests(id,chat_id,started,prompt,status) VALUES(?,?,?,?,'running')").run(id, chatId, started, prompt);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  generating = true;
  const timer = performance.now();
  try {
    const res = await fetch(n8n + '/webhook/signal-local-qwen-chat-v1', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages }), signal: AbortSignal.timeout(250000)
    });
    if (!res.ok) throw Error('n8n returned HTTP ' + res.status + '. Check the workflow and LocalAI service.');
    const data = await res.json();
    const answer = data.choices?.[0]?.message?.content?.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    if (!answer) throw Error('The model returned an empty reply. Try a shorter prompt.');
    const tokens = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
    sql("UPDATE requests SET status='ok',reply=?,duration=?,input_tokens=?,output_tokens=? WHERE id=?")
      .run(answer, Math.round(performance.now()-timer), tokens(data.usage?.prompt_tokens), tokens(data.usage?.completion_tokens), id);
  } catch (error) {
    let reason = error.message;
    if (error.name === 'TimeoutError') reason = 'The model timed out before sending a reply.';
    if (reason === 'fetch failed') reason = 'The n8n service is unreachable.';
    sql("UPDATE requests SET status='failed',duration=?,error=? WHERE id=?").run(Math.round(performance.now()-timer), reason, id);
  } finally { generating = false; }
  return resultById.get(id);
}

let healthCache;
async function checkServices() {
  if (healthCache && Date.now() - healthCache.at < 5000) return healthCache;
  const checks = await Promise.allSettled([
    fetch(n8n + '/healthz', { signal: AbortSignal.timeout(2200) }).then(r => r.ok),
    fetch(localAI + '/v1/models', { signal: AbortSignal.timeout(2200) }).then(async r => r.ok && (await r.json()).data.some(m => m.id === model)),
    fetch(localAI + '/system', { signal: AbortSignal.timeout(2200) }).then(async r => {
      if (!r.ok) return null;
      const runtime = (await r.json()).loaded_models?.find(m => m.id === model);
      const fit = runtime?.memory_fit;
      if (!fit || !Number.isInteger(fit.gpu_layers) || !Number.isInteger(fit.total_layers)) return null;
      return { gpuLayers: fit.gpu_layers, totalLayers: fit.total_layers };
    })
  ]);
  healthCache = {
    at: Date.now(), n8n: checks[0].value === true,
    model: checks[1].value === true, runtime: checks[2].value ?? null
  };
  return healthCache;
}

let gpuSample;
let gpuSampleRequest;
async function readGpu() {
  if (process.env.GPU_TELEMETRY !== '1') return { status: 'disabled' };
  if (gpuSample && Date.now() - gpuSample.sampledAt < 1500) return gpuSample;
  if (gpuSampleRequest) return gpuSampleRequest;

  gpuSampleRequest = (async () => {
    try {
      const { stdout } = await runCommand('nvidia-smi', [
        '--id=0', '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu',
        '--format=csv,noheader,nounits'
      ], { timeout: 1500, maxBuffer: 4096 });
      const [name, utilization, memoryUsed, memoryTotal, temperature] = stdout.trim().split(/\s*,\s*/);
      const reading = value => /^\d+$/.test(value) ? Number(value) : null;
      if (!name) throw Error('GPU name missing');
      gpuSample = {
        status: 'available', name, sampledAt: Date.now(),
        utilization: reading(utilization),
        memoryUsed: reading(memoryUsed),
        memoryTotal: reading(memoryTotal),
        temperatureC: reading(temperature)
      };
    } catch {
      gpuSample = { status: 'unavailable', sampledAt: Date.now() };
    } finally {
      gpuSampleRequest = undefined;
    }
    return gpuSample;
  })();
  return gpuSampleRequest;
}

async function readWindowsCpu() {
  try {
    const sample = JSON.parse(await readFile('data/windows-device.json', 'utf8'));
    const age = Date.now() - sample.sampledAt;
    if (!Number.isFinite(age) || age < 0 || age > 10000) return null;
    return sample;
  } catch {
    return null;
  }
}

function metrics(days) {
  const since = Date.now() - days * 86400000;
  const totals = sql("SELECT count(*) AS total, count(CASE WHEN status='ok' THEN 1 END) AS ok, count(CASE WHEN status='failed' THEN 1 END) AS failed, avg(CASE WHEN status='ok' THEN duration END) AS average, sum(output_tokens) AS tokens FROM requests WHERE started>=?").get(since);
  const rows = sql('SELECT ' + listFields + ',substr(prompt,1,100) AS prompt FROM requests WHERE started>=? ORDER BY started DESC LIMIT 100').all(since);
  const samples = sql("SELECT duration, started FROM requests WHERE status='ok' AND started>=? ORDER BY started DESC LIMIT 24").all(since).reverse();
  return { model, totals, rows, samples };
}

function json(res, data, code=200) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    if (req.method === 'GET' && assets.has(path)) {
      const [file, type] = assets.get(path);
      const contents = readFileSync(new URL('./public/' + file, import.meta.url));
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer', 'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'" });
      return res.end(contents);
    }
    if (req.method === 'GET' && path === '/api/overview') {
      const days = Number(url.searchParams.get('days') || 1);
      if (![1,7,30].includes(days)) throw fail(400, 'Invalid reporting period.');
      return json(res, { ...metrics(days), health: await checkServices() });
    }
    if (req.method === 'GET' && path === '/api/gpu') return json(res, await readGpu());
    if (req.method === 'GET' && path === '/api/device') {
      const [gpu, cpu] = await Promise.all([readGpu(), readWindowsCpu()]);
      return json(res, { gpu, cpu });
    }
    if (req.method === 'GET' && path === '/api/chats') return json(res, sql('SELECT c.id,c.title,max(r.started) AS updated FROM chats c JOIN requests r ON r.chat_id=c.id GROUP BY c.id ORDER BY updated DESC LIMIT 100').all());
    if (req.method === 'GET' && path.startsWith('/api/chats/')) {
      const chatId = path.slice('/api/chats/'.length);
      if (!uuid(chatId)) throw fail(404, 'Chat not found.');
      return json(res, sql('SELECT * FROM requests WHERE chat_id=? ORDER BY started').all(chatId));
    }
    if (req.method === 'POST' && path === '/api/messages') {
      if (!req.headers['content-type']?.startsWith('application/json')) throw fail(415, 'Expected JSON.');
      if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) throw fail(403, 'Origin mismatch.');
      return json(res, await sendMessage(await readBody(req)));
    }
    throw fail(404,'Not found.');
  } catch (error) {
    if (!error.status) console.error('Request failed', error.message);
    json(res, { error:error.status ? error.message : 'The local console encountered an error.' }, error.status || 500);
  }
});
server.listen(3080, '0.0.0.0', () => console.log('Signal listening on port 3080'));
