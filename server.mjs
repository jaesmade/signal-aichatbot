import http from 'node:http';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { MAX_CONTEXT_TURNS, MAX_PROMPT_BYTES, remainingPromptBytes, selectContextTurns } from './public/chat-context.mjs';
import { createWarningMonitor } from './public/warnings.mjs';

const originalModel = 'qwen3-1.7b';
const preferredModel = process.env.DEFAULT_MODEL?.trim();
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
const requestColumns = sql('PRAGMA table_info(requests)').all();
if (!requestColumns.some(column => column.name === 'hardware')) {
  db.exec('ALTER TABLE requests ADD COLUMN hardware TEXT');
}
if (!requestColumns.some(column => column.name === 'model')) {
  // Every request made before model selection used the original workflow's model.
  db.exec(`ALTER TABLE requests ADD COLUMN model TEXT NOT NULL DEFAULT '${originalModel}'`);
}
db.function('lower_unicode', { deterministic: true }, value => value.toLowerCase());
const systemPrompt = 'You are a helpful local chat assistant. Answer the user directly and concisely.';
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/chat-context.mjs', ['chat-context.mjs', 'text/javascript; charset=utf-8']],
  ['/warnings.mjs', ['warnings.mjs', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/mark.svg', ['mark.svg', 'image/svg+xml']]
]);
const fail = (status, message) => Object.assign(new Error(message), { status });
const uuid = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
const runCommand = promisify(execFile);
const requestPreview = 'id,chat_id,started,model,status,duration,input_tokens,output_tokens,hardware,substr(prompt,1,100) AS prompt';
const requestPageSize = 50;
const resultById = sql('SELECT * FROM requests WHERE id=?');
let activeRequestHardware;

function formatRequest(row) {
  return { ...row, hardware: row.hardware === null ? null : JSON.parse(row.hardware) };
}

function requestHardwareJSON() {
  const { observed, peakVramMiB, warnings } = activeRequestHardware;
  return observed ? JSON.stringify({ peakVramMiB, warnings: [...warnings.values()] }) : null;
}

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

function context(chatId, prompt, model) {
  const history = sql("SELECT prompt,reply FROM requests WHERE chat_id=? AND status='ok' ORDER BY started DESC, rowid DESC LIMIT ?").all(chatId, MAX_CONTEXT_TURNS);
  const messages = [{ role: 'system', content: model === originalModel ? systemPrompt + ' /no_think' : systemPrompt }];
  for (const row of selectContextTurns(history, prompt).reverse()) {
    messages.push({ role: 'user', content: row.prompt }, { role: 'assistant', content: row.reply });
  }
  messages.push({ role: 'user', content: prompt });
  return messages;
}

async function sendMessage(body) {
  const { id, chatId, model: requestedModel } = body || {};
  const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
  if (!uuid(id) || !uuid(chatId) || !prompt) throw fail(400, 'Enter a message to start chatting.');
  if (requestedModel !== undefined && (typeof requestedModel !== 'string' || !requestedModel.trim())) {
    throw fail(400, 'Choose a local chat model.');
  }
  if (remainingPromptBytes(prompt) < 0) throw fail(400, `Shorten the message to fit the local model’s context (${MAX_PROMPT_BYTES.toLocaleString('en-US')} UTF-8 bytes).`);
  const existing = resultById.get(id);
  const services = existing ? null : await checkServices();
  const previous = existing ?? resultById.get(id);
  if (previous) {
    if (previous.chat_id !== chatId || previous.prompt !== prompt || (requestedModel !== undefined && previous.model !== requestedModel)) {
      throw fail(409, 'This message ID is already in use.');
    }
    return formatRequest(previous);
  }
  if (!services.localAI) throw fail(503, 'The LocalAI service is unreachable.');
  if (!services.model) throw fail(503, 'Add a chat model to LocalAI before sending a message.');
  const model = requestedModel ?? services.defaultModel;
  if (!services.models.some(entry => entry.id === model)) throw fail(400, 'That model is unavailable. Choose an available model in Chat.');
  if (activeRequestHardware) throw fail(429, 'A local model is answering another message. Try again in a moment.');
  const messages = context(chatId, prompt, model);
  const started = Date.now();
  db.exec('BEGIN');
  try {
    sql('INSERT OR IGNORE INTO chats VALUES(?,?,?)').run(chatId, prompt.slice(0, 64), started);
    sql("INSERT INTO requests(id,chat_id,started,prompt,model,status) VALUES(?,?,?,?,?,'running')").run(id, chatId, started, prompt, model);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  activeRequestHardware = { started, observed: false, peakVramMiB: null, warnings: new Map() };
  void readDevice();
  const timer = performance.now();
  try {
    const res = await fetch(n8n + '/webhook/signal-local-qwen-chat-v1', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages }), signal: AbortSignal.timeout(250000)
    });
    if (!res.ok) throw Error('n8n returned HTTP ' + res.status + '. Check the workflow and LocalAI service.');
    const data = await res.json();
    if (typeof data.model === 'string' && data.model !== model) {
      throw Error(`The workflow returned a reply from ${data.model}. Update the n8n workflow to pass through the selected model (${model}).`);
    }
    const answer = data.choices?.[0]?.message?.content?.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    if (!answer) throw Error('The model returned an empty reply. Try a shorter prompt.');
    const tokens = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
    sql("UPDATE requests SET status='ok',reply=?,duration=?,input_tokens=?,output_tokens=?,hardware=? WHERE id=?")
      .run(answer, Math.round(performance.now()-timer), tokens(data.usage?.prompt_tokens), tokens(data.usage?.completion_tokens), requestHardwareJSON(), id);
  } catch (error) {
    let reason = error.message;
    if (error.name === 'TimeoutError') reason = 'The model timed out before sending a reply.';
    if (reason === 'fetch failed') reason = 'The n8n service is unreachable.';
    sql("UPDATE requests SET status='failed',duration=?,error=?,hardware=? WHERE id=?")
      .run(Math.round(performance.now()-timer), reason, requestHardwareJSON(), id);
  } finally { activeRequestHardware = undefined; }
  return formatRequest(resultById.get(id));
}

let healthCache, healthRequest;
async function checkServices() {
  if (healthCache && Date.now() - healthCache.at < 5000) return healthCache;
  healthRequest ??= readServices().finally(() => { healthRequest = undefined; });
  return healthRequest;
}

async function readServices() {
  const [n8nHealth, catalog, system] = await Promise.allSettled([
    fetch(n8n + '/healthz', { signal: AbortSignal.timeout(2200) }).then(r => r.ok),
    fetch(localAI + '/v1/models', { signal: AbortSignal.timeout(2200) }).then(async r => {
      if (!r.ok) return null;
      const { data } = await r.json();
      if (!Array.isArray(data)) return null;
      return [...new Set(data.map(entry => entry?.id).filter(id => typeof id === 'string' && id.trim()))].sort();
    }),
    fetch(localAI + '/system', { signal: AbortSignal.timeout(2200) }).then(r => r.ok ? r.json() : null)
  ]);
  const loaded = Array.isArray(system.value?.loaded_models) ? system.value.loaded_models : [];
  const layerCounts = new Map();
  for (const entry of loaded) {
    const fit = entry?.memory_fit;
    if (Number.isInteger(fit?.gpu_layers) && Number.isInteger(fit.total_layers)) {
      layerCounts.set(entry.id, { gpuLayers: fit.gpu_layers, totalLayers: fit.total_layers });
    }
  }
  const models = (catalog.value ?? []).map(id => ({ id, runtime: layerCounts.get(id) ?? null }));
  const defaultModel = models.find(entry => entry.id === preferredModel) ?? models[0];
  healthCache = {
    at: Date.now(), n8n: n8nHealth.value === true, localAI: Array.isArray(catalog.value),
    model: models.length > 0, models, defaultModel: defaultModel?.id ?? null, runtime: defaultModel?.runtime ?? null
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

const detectDeviceWarnings = createWarningMonitor();
let deviceSampleRequest;
function readDevice() {
  deviceSampleRequest ??= Promise.all([readGpu(), readWindowsCpu()]).then(([gpu, cpu]) => {
    const warnings = detectDeviceWarnings({ gpu, cpu });
    const hardware = activeRequestHardware;
    if (hardware) {
      // The GPU cache can return a reading from before this request began.
      const vram = gpu.sampledAt >= hardware.started ? gpu.memoryUsed : null;
      if (Number.isFinite(vram)) hardware.peakVramMiB = Math.max(hardware.peakVramMiB ?? 0, vram);
      if (warnings.length || [gpu.utilization, gpu.temperatureC, gpu.memoryUsed, cpu?.utilization, cpu?.thermalZoneC].some(Number.isFinite)) {
        hardware.observed = true;
      }
      for (const warning of warnings) {
        if (!hardware.warnings.has(warning.id)) hardware.warnings.set(warning.id, warning);
      }
    }
    return { gpu, cpu, warnings };
  }).finally(() => { deviceSampleRequest = undefined; });
  return deviceSampleRequest;
}

function requestPage(since, params) {
  const conditions = ['started >= ?'];
  const values = [since];
  const query = params.get('q');
  const status = params.get('status') ?? 'all';
  const before = params.get('before');
  if (status !== 'all') {
    if (!['ok', 'failed', 'running'].includes(status)) throw fail(400, 'Invalid request status.');
    conditions.push('status = ?');
    values.push(status);
  }
  if (before !== null) {
    if (!uuid(before)) throw fail(400, 'Invalid request cursor.');
    conditions.push('(started, rowid) < (SELECT started, rowid FROM requests WHERE id = ?)');
    values.push(before);
  }
  if (query) {
    conditions.push('instr(lower_unicode(prompt), ?) > 0');
    values.push(query.toLowerCase());
  }
  const rows = sql('SELECT ' + requestPreview + ' FROM requests WHERE ' + conditions.join(' AND ') +
    ' ORDER BY started DESC, rowid DESC LIMIT ?').all(...values, requestPageSize + 1);
  const hasMore = rows.length > requestPageSize;
  if (hasMore) rows.pop();
  return { rows: rows.map(formatRequest), nextCursor: hasMore ? rows.at(-1).id : null };
}

function metrics(since) {
  const totals = sql("SELECT count(*) AS total, count(CASE WHEN status='ok' THEN 1 END) AS ok, count(CASE WHEN status='failed' THEN 1 END) AS failed, avg(CASE WHEN status='ok' THEN duration END) AS average, sum(output_tokens) AS tokens FROM requests WHERE started>=?").get(since);
  const rows = sql('SELECT ' + requestPreview + ' FROM requests WHERE started>=? ORDER BY started DESC LIMIT 100').all(since).map(formatRequest);
  const samples = sql("SELECT duration, started FROM requests WHERE status='ok' AND started>=? ORDER BY started DESC LIMIT 24").all(since).reverse();
  return { totals, rows, samples };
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
    if (req.method === 'GET' && (path === '/api/overview' || path === '/api/requests')) {
      const days = Number(url.searchParams.get('days') || 1);
      if (![1,7,30].includes(days)) throw fail(400, 'Invalid reporting period.');
      const since = Date.now() - days * 86400000;
      if (path === '/api/requests') return json(res, requestPage(since, url.searchParams));
      const health = await checkServices();
      return json(res, { ...metrics(since), model: health.defaultModel, health });
    }
    if (req.method === 'GET' && path === '/api/gpu') return json(res, await readGpu());
    if (req.method === 'GET' && path === '/api/device') return json(res, await readDevice());
    if (req.method === 'GET' && path === '/api/chats') return json(res, sql('SELECT c.id,c.title,max(r.started) AS updated FROM chats c JOIN requests r ON r.chat_id=c.id GROUP BY c.id ORDER BY updated DESC LIMIT 100').all());
    if (req.method === 'GET' && path.startsWith('/api/chats/')) {
      const chatId = path.slice('/api/chats/'.length);
      if (!uuid(chatId)) throw fail(404, 'Chat not found.');
      return json(res, sql('SELECT * FROM requests WHERE chat_id=? ORDER BY started, rowid').all(chatId).map(formatRequest));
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
void readDevice();
setInterval(readDevice, 2000).unref();
server.listen(Number(process.env.PORT || 3080), '0.0.0.0', () => console.log('Signal listening on port ' + server.address().port));
