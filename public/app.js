import { createWarningMonitor, serviceWarnings } from './warnings.mjs';

const paths = {
  grid:'<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  chat:'<path d="M20 14a3 3 0 0 1-3 3H9l-5 4v-5a3 3 0 0 1-1-2V6a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3z"/><path d="M7 8h9M7 12h5"/>',
  list:'<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>',
  desktop:'<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8m-4-4v4"/>',
  panel:'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  pulse:'<path d="M2 13h5l3-8 4 14 3-8 2 2h3"/>',
  layers:'<path d="m12 3 9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5"/>',
  check:'<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  calendar:'<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/>',
  down:'<path d="m7 10 5 5 5-5"/>',
  plus:'<path d="M12 5v14M5 12h14"/>',
  chip:'<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 3v3m6-3v3M9 18v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3"/><rect x="9" y="9" width="6" height="6" rx="1"/>',
  send:'<path d="m3 11 18-8-7 18-3-8zM11 13l10-10"/>',
  branch:'<circle cx="6" cy="6" r="2"/><circle cx="18" cy="12" r="2"/><circle cx="6" cy="18" r="2"/><path d="M6 8v8m0-4h10"/>',
  warning:'<path d="M10.3 4.3a2 2 0 0 1 3.4 0l8 13.5a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3z"/><path d="M12 9v4m0 4h.01"/>'
};
const icon = name => '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">'+(paths[name] || '')+'</svg>';
document.querySelectorAll('[data-icon]').forEach(el => el.innerHTML=icon(el.dataset.icon));
const page = document.querySelector('#page');
const escapeHtml = v => String(v ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const num = v => v == null ? '—' : Number(v).toLocaleString();
const seconds = v => v == null ? '—' : (v/1000).toFixed(1)+' s';
const time = t => new Date(t).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'});
const stamp = t => new Date(t).toLocaleString([], {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
const niceStatus = {ok:'Success',failed:'Failed',running:'Running'};
const category = {ok:'good',failed:'bad',running:'neutral'};
const names = {overview:'Overview',chat:'Chat',requests:'Request log'};
const ranges = {1:'Last 24 hours',7:'Last 7 days',30:'Last 30 days'};
const current = () => location.hash.slice(1).split('/')[0] || 'overview';
const getChat = () => location.hash.split('/')[1] || '';
let days = 1, data, routeVersion = 0, pending = null, inRequest = false, filter = '', viewStatus='all', noticeTimer;
let chatId='', lastMessageSignature='', availableChats=[], activeChatRows=[];
let deviceReading, deviceRequestPending = false;
const detectDeviceWarnings = createWarningMonitor();
let deviceWarnings = [];
const drafts = new Map();
async function api(path, options) {
  const r=await fetch(path,options);
  const result=await r.json();
  if(!r.ok) throw Error(result.error || 'Request failed.');
  return result;
}
function notify(message) {
  const n=document.querySelector('#notice');
  n.textContent=message;n.hidden=false;clearTimeout(noticeTimer);
  noticeTimer=setTimeout(()=>n.hidden=true,6000);
}
function health(online, label) {
  const badge=document.querySelector('#system');
  badge.className='pill '+(online?'good':'bad');badge.textContent=label;
}
const rangeControl=()=>'<label class="period">'+icon('calendar')+'<span>'+ranges[days]+'</span>'+icon('down')+'<select aria-label="Reporting period" id="range">'+Object.entries(ranges).map(([v,label])=>'<option value="'+v+'" '+(+v===days?'selected':'')+'>'+label+'</option>').join('')+'</select></label>';
const newChatButton=()=>'<button class="btn primary" data-new>'+icon('plus')+'New chat</button>';
function intro(title,desc,actions) {
  return '<section class="intro"><div><h1>'+title+'</h1><p>'+desc+'</p></div><div class="actions">'+actions+'</div></section>';
}
function kpi(title,value,unit,detail,glyph,color) {
  return '<article class="card kpi"><div class="kpi-top"><i class="ico-tile '+color+'">'+icon(glyph)+'</i>'+title+'</div><strong class="kpi-value">'+value+(unit?' <em>'+unit+'</em>':'')+'</strong><small>'+detail+'</small></article>';
}
function plot(samples) {
  const left=40, right=578, top=9, bottom=120;
  const max=Math.max(1,Math.ceil(Math.max(0,...samples.map(s=>s.duration/1000))/3)*3);
  const y=duration=>bottom-(duration/1000/max)*(bottom-top);
  const x=i=>samples.length===1?(right+left)/2:left+i*(right-left)/Math.max(1,samples.length-1);
  let svg='<svg viewBox="0 0 600 146" preserveAspectRatio="none" aria-label="Response time in seconds for recent successful requests" role="img"><defs><linearGradient id="fill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stop-color="#8560ed" stop-opacity=".23"/><stop offset="100%" stop-color="#8560ed" stop-opacity=".015"/></linearGradient></defs>';
  for(let i=0;i<=3;i++){const h=top+i*(bottom-top)/3;svg+='<line x1="'+left+'" x2="'+right+'" y1="'+h+'" y2="'+h+'" stroke="#e8e8f0" stroke-dasharray="3 4"/><text x="0" y="'+(h+3)+'">'+Number((max*(1-i/3)).toFixed(1))+' s</text>';}
  if(samples.length) {
    const points=samples.map((s,i)=>x(i)+','+y(s.duration));
    svg+='<path d="M'+x(0)+','+bottom+' L'+points.join(' L')+' L'+x(samples.length-1)+','+bottom+' Z" fill="url(#fill)"/><polyline points="'+points.join(' ')+'" stroke="#7752e3" fill="none" stroke-width="2.7" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>';
    const step=Math.max(1,Math.ceil(samples.length/4));
    samples.forEach((s,i)=>{
      svg+='<circle cx="'+x(i)+'" cy="'+y(s.duration)+'" r="3.5" fill="#7752e3" stroke="white" stroke-width="1.5"><title>'+escapeHtml(stamp(s.started))+' · '+seconds(s.duration)+'</title></circle>';
      if(i%step===0 || i===samples.length-1 && (i%step)>step/2) svg+='<text text-anchor="middle" x="'+x(i)+'" y="141">'+time(s.started)+'</text>';
    });
  }
  return '<div class="plot">'+svg+'</svg>'+(!samples.length?'<div class="empty">Your first reply will appear here.</div>':'')+'</div>';
}
function table(rows) {
  const records=rows.map(r=>'<tr data-chat="'+r.chat_id+'"><td><a class="req-prompt" href="#chat/'+r.chat_id+'"><i>'+icon('chat')+'</i><span>'+escapeHtml(r.prompt)+'</span></a></td><td><span class="tag '+category[r.status]+'">'+niceStatus[r.status]+'</span></td><td class="num">'+seconds(r.duration)+'</td><td class="num">'+num(r.output_tokens)+'</td><td>'+escapeHtml(stamp(r.started))+'</td></tr>').join('');
  return '<div class="table-scroll"><table class="requests"><thead><tr><th>Message</th><th>Status</th><th>Response time</th><th>Output tokens</th><th>Started</th></tr></thead><tbody>'+ (records || '<tr><td colspan="5" class="empty-row">No matching requests.</td></tr>')+'</tbody></table></div>';
}
function deviceMeter(label, value, amount, capacity) {
  const meter = amount == null || !capacity ? '<div class="meter-placeholder"></div>' :
    '<meter aria-label="'+label+'" value="'+amount+'" min="0" max="'+capacity+'"></meter>';
  return '<div class="device-metric"><div class="row-between"><span>'+label+'</span><strong>'+value+'</strong></div>'+meter+'</div>';
}
const percent = value => value == null ? '—' : num(value)+'%';
const temperature = value => value == null ? 'Unavailable' : num(value)+' °C';
function devicePanel() {
  if (!deviceReading) return '<h2>Device monitor</h2><p class="sub">Checking hardware sensors…</p>';
  const { gpu, cpu } = deviceReading;
  const vram = gpu?.memoryUsed == null || !gpu.memoryTotal ? '—' : num(gpu.memoryUsed)+' / '+num(gpu.memoryTotal)+' MiB';
  const graphics = gpu?.status === 'available' ?
    '<p class="device-name">'+escapeHtml(gpu.name)+'</p>'+
    deviceMeter('GPU utilization',percent(gpu.utilization),gpu.utilization,100)+
    deviceMeter('VRAM usage',vram,gpu.memoryUsed,gpu.memoryTotal)+
    '<div class="temperature"><span>GPU temperature</span><strong>'+temperature(gpu.temperatureC)+'</strong></div>' :
    '<p class="sub">'+(gpu?.status === 'disabled' ? 'GPU telemetry disabled' : 'GPU telemetry unavailable')+'</p>';
  const processor = cpu ?
    '<p class="device-name">'+escapeHtml(cpu.name)+'</p>'+
    deviceMeter('CPU utilization',percent(cpu.utilization),cpu.utilization,100)+
    '<div class="temperature"><span>ACPI thermal-zone temperature</span><strong>'+temperature(cpu.thermalZoneC)+'</strong></div>' :
    '<p class="sub">Windows CPU telemetry unavailable</p>';
  return '<div class="device-heading"><h2>Device monitor</h2><p class="sub">Live hardware readings</p></div>'+
    '<div class="device-grid"><section><h3>GPU</h3>'+graphics+'</section><section><h3>CPU</h3>'+processor+'</section></div>';
}
async function refreshDevice() {
  if (current() !== 'overview' || document.hidden || deviceRequestPending) return;
  deviceRequestPending = true;
  try { deviceReading = await api('/api/device'); }
  catch { deviceReading = {}; }
  finally { deviceRequestPending = false; }
  deviceWarnings = detectDeviceWarnings(deviceReading);
  const panel = document.querySelector('#device-monitor');
  if (panel) panel.innerHTML = devicePanel();
  updateWarningPanel();
}
function updateWarningPanel() {
  const panel = document.querySelector('#dashboard-warnings');
  if (!panel) return;
  const warnings = [...serviceWarnings(data?.health), ...deviceWarnings];
  const summary = warnings.map(warning => warning.title).join('. ') || 'No active warnings';
  const announcement = panel.querySelector('.sr');
  if (announcement.textContent !== summary) announcement.textContent = summary;
  const list = panel.querySelector('.warning-list');
  const items = warnings.length
    ? warnings.map(warning =>
      '<li class="warning-item '+warning.level+'"><i>'+icon('warning')+'</i><div><strong>'+escapeHtml(warning.title)+'</strong><p>'+escapeHtml(warning.detail)+'</p></div></li>'
    ).join('')
    : '<li class="warning-clear"><i>'+icon('check')+'</i>No active warnings</li>';
  if (list.innerHTML !== items) list.innerHTML = items;
}
function renderOverview() {
  const t=data.totals, count=t.ok+t.failed;
  const samples=data.samples;
  const latest=samples.at(-1);
  const runtime=data.health.runtime;
  const offload=runtime ? '<div><dt>GPU layers</dt><dd>'+num(runtime.gpuLayers)+' / '+num(runtime.totalLayers)+'</dd></div>' : '';
  const heading=intro('Dashboard','Live performance for your local AI workspace.',rangeControl()+newChatButton());
  page.innerHTML=heading+
    '<section id="dashboard-warnings" class="card warning-card" aria-labelledby="warnings-title"><h2 id="warnings-title">Warnings</h2><div class="sr" role="status" aria-atomic="true"></div><ul class="warning-list"></ul></section>'+
    '<div class="kpis">'+
    kpi('Avg. response time',t.average==null?'—':(t.average/1000).toFixed(1),t.average==null?'':'s','Completed replies','clock','lilac')+
    kpi('Total requests',num(t.total),'','Messages sent','pulse','blue')+
    kpi('Output tokens',num(t.total===0?0:t.tokens),'','Generated by Qwen','layers','amber')+
    kpi('Success rate',count?(100*t.ok/count).toFixed(t.ok===count?0:1):'—',count?'%':'',num(t.failed)+' failed request'+(t.failed===1?'':'s'),'check','mint')+'</div>'+
    '<div class="mid"><article class="card chart-card"><div class="section-head"><div><h2>Response time</h2><p class="sub">End-to-end latency per completed request</p></div><span class="legend">Latency</span></div>'+plot(samples)+'<div class="chart-foot"><span>Latest <b>'+seconds(latest?.duration)+'</b></span><span>'+samples.length+' recent sample'+(samples.length===1?'':'s')+'</span></div></article>'+
    '<article class="card model-card"><div class="model-head"><h2>Model runtime</h2>'+icon('chip')+'</div><div><div class="model-name">Qwen3 <span>1.7B</span></div><p class="sub">LocalAI · llama.cpp</p></div><dl class="model-spec"><div><dt>Quantization</dt><dd>Q4_K_M</dd></div><div><dt>Context window</dt><dd>4,096 tokens</dd></div>'+offload+'</dl><div class="model-health '+(data.health.model?'':'off')+'">'+(data.health.model?'Model available':'Model offline')+'</div></article></div>'+
    '<article class="card device-card" id="device-monitor" aria-label="Device monitor">'+devicePanel()+'</article>'+
    '<article class="card log-card"><div class="section-head"><div><h2>Recent requests</h2><p class="sub">Latest messages across conversations</p></div><a class="text-link" href="#requests">View log</a></div>'+table(data.rows.slice(0,5))+'</article>';
  updateWarningPanel();
}
function filteredRows(){
  return data.rows.filter(r=>(viewStatus==='all'||r.status===viewStatus)&&r.prompt.toLowerCase().includes(filter.toLowerCase()));
}
function renderLog() {
  page.innerHTML=intro('Request log','Inspect message timings, token counts, and outcomes.',rangeControl()+newChatButton())+
    '<article class="card log-card"><div class="section-head"><div><h2>Requests</h2><p class="sub">Latest 100 in the selected period</p></div><div class="actions"><input id="query" class="query" aria-label="Search messages" placeholder="Search messages" value="'+escapeHtml(filter)+'"><select id="status-filter" class="query" aria-label="Filter by status"><option value="all">All statuses</option><option value="ok">Success</option><option value="failed">Failed</option><option value="running">Running</option></select></div></div><div id="rows">'+table(filteredRows())+'</div></article>';
  document.querySelector('#status-filter').value=viewStatus;
}
function chatFrame() {
  page.innerHTML=intro('Chat','Talk to Qwen on your own machine.',newChatButton())+
    '<div class="card chat-layout"><aside class="hist" aria-label="Conversation history"><h2>Conversations</h2><div id="chats"></div></aside><section class="conversation"><div class="chat-header"><i class="ico-tile lilac">'+icon('chip')+'</i>Qwen3 1.7B</div><div id="messages" class="messages" role="log" aria-label="Messages" aria-live="polite"></div><form class="composer" id="composer"><textarea rows="1" aria-label="Message" placeholder="Message Qwen…"></textarea><button class="btn primary" type="submit" aria-label="Send message">'+icon('send')+'</button></form></section></div>';
  document.querySelector('textarea').value=drafts.get(chatId)||'';
  lastMessageSignature='';
}
function renderHistory() {
  const el=document.querySelector('#chats'); if(!el)return;
  el.innerHTML=availableChats.map(c=>'<a class="'+(c.id===chatId?'selected':'')+'" href="#chat/'+c.id+'" title="'+escapeHtml(c.title)+'">'+escapeHtml(c.title)+'</a>').join('')||'<p class="sub">No conversations yet.</p>';
}
function showMessages(rows) {
  const el=document.querySelector('#messages');if(!el)return;
  const sig=JSON.stringify(rows.map(r=>[r.id,r.status]))+'|'+chatId;
  if(sig===lastMessageSignature)return;
  const stick=el.scrollHeight-el.scrollTop-el.clientHeight<65||!lastMessageSignature;
  lastMessageSignature=sig;
  el.innerHTML=rows.map(r=>{
    const answer=r.status==='ok'?escapeHtml(r.reply):r.status==='running'?'Generating a reply…':escapeHtml(r.error);
    return '<div class="bubble user">'+escapeHtml(r.prompt)+'</div><div class="bubble reply '+(r.status==='failed'?'error':'')+'">'+answer+(r.status==='ok'?'<small>Qwen3 · '+seconds(r.duration)+' · '+num(r.output_tokens)+' output tokens</small>':'')+'</div>';
  }).join('')||'<div class="chat-empty"><img src="/mark.svg" alt=""><h2>Start a conversation</h2><p class="sub">Send a message to your local Qwen model.</p></div>';
  if(stick)el.scrollTop=el.scrollHeight;
}
async function refreshChat(version) {
  const id=chatId;
  const [chats,rows]=await Promise.all([api('/api/chats'),api('/api/chats/'+id)]);
  if(version!==routeVersion||id!==chatId)return;
  availableChats=chats;renderHistory();
  activeChatRows=rows;
  const waiting=pending?.chatId===id && !rows.some(r=>r.id===pending.row.id);
  showMessages(waiting?[...rows,pending.row]:rows);
  const btn=document.querySelector('#composer button');
  if(btn)btn.disabled=pending||rows.some(r=>r.status==='running');
}
async function sync(version=routeVersion,force=false) {
  const selectedDays=days;
  try {
    const result=await api('/api/overview?days='+selectedDays);
    if(version!==routeVersion||selectedDays!==days)return;
    const snapshot=report=>JSON.stringify([report.totals,report.rows,report.health.model,report.health.n8n,report.health.runtime]);
    const changed=force||!data||snapshot(data)!==snapshot(result);
    data=result;
    const up=result.health.model&&result.health.n8n;
    health(up,up?'System online':!result.health.n8n?'n8n offline':'Model offline');
    if(current()==='chat')await refreshChat(version);
    else if(changed&&current()==='requests'&&(!page.contains(document.activeElement)||force))renderLog();
    else if(changed&&current()!=='requests')renderOverview();
    else if(current()==='requests'&&document.querySelector('#rows'))document.querySelector('#rows').innerHTML=table(filteredRows());
  }catch(err){if(version===routeVersion){health(false,'Console offline');if(force)notify(err.message);}}
}
function route() {
  routeVersion++;const p=current();
  if(!Object.hasOwn(names,p)){location.replace('#overview');return;}
  document.querySelector('#crumb').textContent=names[p];document.title=names[p]+' · Signal';
  document.querySelectorAll('[data-nav]').forEach(a=>{a.classList.toggle('active',a.dataset.nav===p);if(a.dataset.nav===p)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');});
  if(p==='chat'){
    const next=getChat();
    if(!/^[0-9a-f-]{36}$/i.test(next)){location.replace('#chat/'+(chatId||crypto.randomUUID()));return;}
    chatId=next;activeChatRows=[];chatFrame();showMessages([]);renderHistory();
  }else if(data){p==='requests'?renderLog():renderOverview();}
  else page.innerHTML='<p class="sub">Loading workspace…</p>';
  sync(routeVersion,true);
  refreshDevice();
}
page.addEventListener('click',e=>{
  if(e.target.closest('[data-new]')){location.hash='chat/'+crypto.randomUUID();return;}
  const row=e.target.closest('[data-chat]');
  if(row&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey){e.preventDefault();location.hash='chat/'+row.dataset.chat;}
});
page.addEventListener('change',e=>{
  if(e.target.id==='range'){days=Number(e.target.value);sync(routeVersion,true);}
  if(e.target.id==='status-filter'){viewStatus=e.target.value;document.querySelector('#rows').innerHTML=table(filteredRows());}
});
page.addEventListener('input',e=>{
  if(e.target.matches('textarea'))drafts.set(chatId,e.target.value);
  if(e.target.id==='query'){filter=e.target.value;document.querySelector('#rows').innerHTML=table(filteredRows());}
});
page.addEventListener('keydown',e=>{
  if(e.target.matches('textarea')&&e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();e.target.form.requestSubmit();}
});
page.addEventListener('submit',async e=>{
  if(e.target.id!=='composer')return;e.preventDefault();
  const input=e.target.querySelector('textarea');const prompt=input.value.trim();
  if(!prompt||pending||e.target.querySelector('button').disabled)return;
  const id=crypto.randomUUID(), dest=chatId;
  const optimistic={id,prompt,status:'running'};
  pending={chatId:dest,row:optimistic};drafts.delete(dest);input.value='';e.target.querySelector('button').disabled=true;
  showMessages([...activeChatRows,optimistic]);document.querySelector('#messages').scrollTop=document.querySelector('#messages').scrollHeight;
  try{
    const row=await api('/api/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,chatId:dest,prompt})});
    if(row.status==='failed')notify(row.error);
  }catch(err){drafts.set(dest,prompt);if(chatId===dest&&document.querySelector('textarea'))document.querySelector('textarea').value=prompt;notify(err.message);}
  finally{pending=null;await sync(routeVersion,true);}
});
window.addEventListener('hashchange',route);
setInterval(async()=>{if(!document.hidden&&!inRequest){inRequest=true;try{await sync();}finally{inRequest=false;}}},4000);
setInterval(refreshDevice,2000);
route();
