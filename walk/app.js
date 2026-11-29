/* Human Distance walk recorder
   Samples once per second: nearest person distance (m), person count, GPS.
   Data stay on the device in IndexedDB. */
(() => {
'use strict';
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

// ---------- config ----------
const PERSON_H = 1.65;      // m, average standing height
const PERSON_W = 0.48;      // m, frontal bbox width
const FOV_LONG = 70;        // deg along the long side, iPhone 1x camera (26 mm eq.)
const ZONES = [             // Edward T. Hall proxemic zones
  {k:'Intimate', max:0.45}, {k:'Personal', max:1.2}, {k:'Social', max:3.6}, {k:'Public', max:Infinity}
];
const zoneOf = d => d == null ? 'Nobody' : ZONES.find(z => d < z.max).k;

// ---------- settings ----------
const LS = {
  get(k, d){ try { const v = localStorage.getItem('hdw_'+k); return v == null ? d : JSON.parse(v); } catch(e){ return d; } },
  set(k, v){ try { localStorage.setItem('hdw_'+k, JSON.stringify(v)); } catch(e){} }
};
let calK = LS.get('calK', 1);
let gpsOn = LS.get('gps', true);
let recVideo = LS.get('recVideo', true);
let voiceOn = LS.get('voiceOn', true);
// Felt distance (hypothesis for the dashboard, not a measurement): when a voice is heard, the
// interaction counts as at least personal-zone close (≤ 1.2 m). Stored per sample as f.
const FELT_CAP = 1.2;
const feltOf = (d, voice) => !voice ? d : (d == null ? FELT_CAP : Math.min(d, FELT_CAP));

// ---------- IndexedDB ----------
let dbp = null;
function db(){
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open('human-distance-walk', 2);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('samples')) d.createObjectStore('samples', {autoIncrement:true}).createIndex('day', 'day');
      if (!d.objectStoreNames.contains('videos')) d.createObjectStore('videos', {keyPath:'id'});
      if (!d.objectStoreNames.contains('chunks')) d.createObjectStore('chunks', {autoIncrement:true}).createIndex('vid', 'vid');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function putMany(rows){
  if (!rows.length) return;
  const d = await db();
  await new Promise((res, rej) => {
    const tx = d.transaction('samples', 'readwrite');
    const s = tx.objectStore('samples');
    rows.forEach(r => s.add(r));
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
}
async function getDay(day){
  const d = await db();
  return new Promise((res, rej) => {
    const q = d.transaction('samples').objectStore('samples').index('day').getAll(day);
    q.onsuccess = () => res(q.result.sort((a,b) => a.t - b.t));
    q.onerror = () => rej(q.error);
  });
}
async function getDays(){
  const d = await db();
  return new Promise((res, rej) => {
    const out = new Set();
    const q = d.transaction('samples').objectStore('samples').index('day').openKeyCursor(null, 'nextunique');
    q.onsuccess = () => { const c = q.result; if (c){ out.add(c.key); c.continue(); } else res([...out].sort().reverse()); };
    q.onerror = () => rej(q.error);
  });
}
async function getAll(){
  const d = await db();
  return new Promise((res, rej) => {
    const q = d.transaction('samples').objectStore('samples').getAll();
    q.onsuccess = () => res(q.result.sort((a,b) => a.t - b.t));
    q.onerror = () => rej(q.error);
  });
}
async function wipeAll(){
  const d = await db();
  await new Promise(res => { const tx = d.transaction(['samples','videos','chunks'],'readwrite'); ['samples','videos','chunks'].forEach(n => tx.objectStore(n).clear()); tx.oncomplete = res; });
  renderVideos();
}
const dayKey = t => { const d = new Date(t); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); };

// ---------- navigation ----------
$$('nav button').forEach(b => b.onclick = () => {
  $$('nav button').forEach(x => x.classList.toggle('on', x === b));
  $$('.view').forEach(v => v.classList.toggle('on', v.id === 'v-'+b.dataset.v));
  if (b.dataset.v === 'curve') refreshCurve();
  window.scrollTo(0,0);
});

// ---------- camera + detection ----------
const vid = $('#vid'), ov = $('#ov'), octx = ov.getContext('2d');
let stream = null, model = null, modelP = null, detTimer = null;
const live = {d:null, n:0, at:0, raw:null};

function loadModel(){
  if (modelP) return modelP;
  $('#camMsg').textContent = 'Loading person detector (first time ~5–10 MB)…';
  modelP = (async () => {
    for (let i = 0; i < 50 && !(window.cocoSsd && window.tf); i++) await new Promise(r => setTimeout(r, 200));
    if (!window.cocoSsd) throw new Error('detector script did not load, check the network');
    try { await tf.setBackend('webgl'); } catch(e) {}
    model = await cocoSsd.load({base:'lite_mobilenet_v2'});
    return model;
  })();
  modelP.catch(e => { modelP = null; $('#camMsg').textContent = 'Detector failed to load: ' + e.message; });
  return modelP;
}

async function lensDeviceId(){
  // pin the plain 1x back lens: iPhone's multi-lens "virtual" camera can switch lenses mid-walk,
  // which would change the field of view used for the distance estimate
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    const wide = devs.find(d => /^(back camera|后置相机|後置相機)$/i.test(d.label.trim()));
    if (wide) return wide.deviceId;
  } catch(e){}
  return null;
}
async function startCam(){
  if (stream) return;
  try {
    // full 4:3 sensor frame (16:9 would crop the top and bottom)
    const base = {width:{ideal:1920}, height:{ideal:1440}, aspectRatio:{ideal:4/3}, frameRate:{ideal:30}};
    stream = await navigator.mediaDevices.getUserMedia({video:{...base, facingMode:{ideal:'environment'}}, audio:false});
    const id = await lensDeviceId();
    if (id && stream.getVideoTracks()[0].getSettings().deviceId !== id){
      stream.getTracks().forEach(t => t.stop());
      stream = await navigator.mediaDevices.getUserMedia({video:{...base, deviceId:{exact:id}}, audio:false});
    }
  } catch(e){
    $('#camMsg').innerHTML = 'No camera access (' + (e && e.name || '') + ').<br>Allow it in Settings › Safari › Camera.';
    return;
  }
  vid.srcObject = stream;
  await vid.play().catch(()=>{});
  const st = stream.getVideoTracks()[0].getSettings();
  const fit = () => { $('#camRes').textContent = vid.videoWidth ? vid.videoWidth + '×' + vid.videoHeight + (st.frameRate ? ' · ' + Math.round(st.frameRate) + 'fps' : '') : ''; };
  fit(); vid.onresize = fit; vid.onloadedmetadata = fit;
  if (recording && recVideo) startRecorder();
  try { await loadModel(); } catch(e){ return; }
  $('#camMsg').textContent = '';
  detLoop();
}
function stopCam(){
  clearTimeout(detTimer); detTimer = null;
  stopRecorder();
  if (stream){ stream.getTracks().forEach(t => t.stop()); stream = null; }
  vid.srcObject = null;
  octx.clearRect(0,0,ov.width,ov.height);
  $('#camRes').textContent = '';
  if (!recording) $('#camMsg').innerHTML = IDLE_MSG;
}

// ---------- video recording (raw camera frames, no boxes) ----------
let recorder = null, curVid = null, chunkN = 0;
const memChunks = {}, memVideos = {}; // fallback when the phone refuses to store video
function pickMime(){
  for (const m of ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'])
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
  return '';
}
async function putRow(store, row){
  const d = await db();
  return new Promise((res, rej) => { const tx = d.transaction(store, 'readwrite'); tx.objectStore(store).put(row); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}
function startRecorder(){
  if (recorder || !stream || !window.MediaRecorder) return;
  const mime = pickMime();
  const px = (vid.videoWidth || 1440) * (vid.videoHeight || 1080);
  try { recorder = new MediaRecorder(stream, {mimeType:mime || undefined, videoBitsPerSecond: px > 1.5e6 ? 8e6 : 5e6}); }
  catch(e){ try { recorder = new MediaRecorder(stream); } catch(e2){ recorder = null; return; } }
  const v = curVid = {id:'v' + Date.now(), start:Date.now(), end:Date.now(), day:dayKey(Date.now()), mime:recorder.mimeType || mime || 'video/mp4', bytes:0, w:vid.videoWidth, h:vid.videoHeight, lens:'1x', parts:0};
  chunkN = 0;
  memVideos[v.id] = v;
  putRow('videos', v).catch(() => {});
  recorder.ondataavailable = async e => {
    if (!e.data || !e.data.size) return;
    v.bytes += e.data.size; v.end = Date.now(); v.parts = ++chunkN;
    const i = chunkN, blob = e.data;
    let ok = false;
    if (!v.mem){
      try { await putRow('chunks', {vid:v.id, i, blob}); ok = true; }
      catch(err1){
        // Safari (esp. private browsing) can refuse Blobs in IndexedDB but accept raw bytes
        try { await putRow('chunks', {vid:v.id, i, buf:await blob.arrayBuffer(), type:blob.type}); ok = true; }
        catch(err2){ v.mem = true; }
      }
    }
    if (!ok){ (memChunks[v.id] = memChunks[v.id] || []).push({i, blob}); }
    putRow('videos', v).catch(() => {});
    if (curVid === v) $('#vidState').textContent = (v.mem ? 'REC (memory only, save right after) · ' : 'REC · ') + fmtBytes(v.bytes);
  };
  recorder.onstop = () => { renderVideos(); };
  recorder.start(4000); // a chunk every 4 s goes to storage, so a crash loses at most ~4 s
  $('#vidState').textContent = 'REC';
}
function stopRecorder(){
  if (!recorder) return;
  try { if (recorder.state !== 'inactive') recorder.stop(); } catch(e){}
  recorder = null; curVid = null;
  $('#vidState').textContent = '';
}
const fmtBytes = b => b > 1e9 ? (b/1e9).toFixed(2) + ' GB' : b > 1e6 ? (b/1e6).toFixed(0) + ' MB' : Math.max(1, Math.round(b/1e3)) + ' KB';

async function listVideos(){
  let rows = [];
  try { const d = await db(); rows = await new Promise(res => { const q = d.transaction('videos').objectStore('videos').getAll(); q.onsuccess = () => res(q.result); q.onerror = () => res([]); }); } catch(e){}
  const by = {}; rows.forEach(r => by[r.id] = r); Object.values(memVideos).forEach(v => by[v.id] = v);
  return Object.values(by).sort((a,b) => b.start - a.start);
}
async function videoBlob(v){
  let parts = [];
  try { const d = await db(); parts = await new Promise(res => { const q = d.transaction('chunks').objectStore('chunks').index('vid').getAll(v.id); q.onsuccess = () => res(q.result); q.onerror = () => res([]); }); } catch(e){}
  parts = parts.concat(memChunks[v.id] || []).sort((a,b) => a.i - b.i);
  return new Blob(parts.map(p => p.blob || p.buf), {type:v.mime.split(';')[0]});
}
async function deleteVideo(id){
  delete memChunks[id]; delete memVideos[id];
  const d = await db();
  const keys = await new Promise(res => { const q = d.transaction('chunks').objectStore('chunks').index('vid').getAllKeys(id); q.onsuccess = () => res(q.result); });
  await new Promise(res => { const tx = d.transaction(['chunks','videos'], 'readwrite'); keys.forEach(k => tx.objectStore('chunks').delete(k)); tx.objectStore('videos').delete(id); tx.oncomplete = res; });
}
const ready = {}; // id -> File, prepared so the share sheet opens straight from a tap
async function renderVideos(){
  const box = $('#vidList'); if (!box) return;
  const vs = (await listVideos()).filter(v => v.bytes > 0).slice(0, 12);
  box.innerHTML = '';
  if (!vs.length){ box.innerHTML = '<div class="note">No videos yet. Video records automatically while you record.</div>'; return; }
  vs.forEach(v => {
    const row = document.createElement('div'); row.className = 'vrow';
    const info = document.createElement('div');
    info.innerHTML = '<b></b><div class="note"></div>';
    info.querySelector('b').textContent = v.day.slice(5) + ' ' + hhmm(v.start) + '–' + hhmm(v.end);
    info.querySelector('.note').textContent = fmtDur(Math.max(1, Math.round((v.end - v.start)/1000))) + ' · ' + fmtBytes(v.bytes) + ' · ' + (v.w && v.h ? v.w + '×' + v.h : '') + ' · ' + v.lens + (v.saved ? ' · ✓ saved' : '');
    const btns = document.createElement('div'); btns.className = 'row';
    const save = document.createElement('button'); save.textContent = ready[v.id] ? 'Save to Photos' : 'Prepare';
    const del = document.createElement('button'); del.textContent = 'Delete'; del.style.color = 'var(--far)';
    save.onclick = async () => {
      if (!ready[v.id]){
        save.textContent = 'Preparing…';
        const b = await videoBlob(v);
        const ext = v.mime.includes('mp4') ? 'mp4' : 'webm';
        ready[v.id] = new File([b], 'human_distance_' + v.day + '_' + hhmm(v.start).replace(':','') + '.' + ext, {type:b.type});
        save.textContent = 'Save to Photos'; return;
      }
      const f = ready[v.id];
      try {
        if (navigator.canShare && navigator.canShare({files:[f]})){ await navigator.share({files:[f]}); }
        else { const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click(); }
        v.saved = true; putRow('videos', v); renderVideos();
      } catch(e){ if (e.name !== 'AbortError') save.textContent = 'Tap again'; }
    };
    del.onclick = async () => {
      if (del.dataset.arm !== '1'){ del.dataset.arm = '1'; del.textContent = 'Confirm'; setTimeout(() => { del.dataset.arm = ''; del.textContent = 'Delete'; }, 3000); return; }
      await deleteVideo(v.id); delete ready[v.id]; renderVideos();
    };
    btns.append(save, del);
    row.append(info, btns); box.appendChild(row);
  });
}

function estimate(b, vw, vh){
  const f = (Math.max(vw, vh) / 2) / Math.tan(FOV_LONG * Math.PI / 360);
  const [x, y, w, h] = b;
  const cutV = y <= 3 || y + h >= vh - 3;      // head or feet out of frame
  const cutH = x <= 3 || x + w >= vw - 3;
  const dH = PERSON_H * f / h, dW = PERSON_W * f / w;
  let d;
  if (cutV && !cutH) d = dW;
  else if (cutV && cutH) d = Math.min(dH, dW);
  else d = dH;
  return Math.max(0.15, Math.min(40, d));
}

async function detLoop(){
  if (!stream || !model) return;
  const t0 = performance.now();
  if (vid.readyState >= 2 && vid.videoWidth){
    const vw = vid.videoWidth, vh = vid.videoHeight;
    if (ov.width !== vw){ ov.width = vw; ov.height = vh; }
    let preds = [];
    try { preds = (await model.detect(vid, 15, 0.45)).filter(p => p.class === 'person'); } catch(e){}
    octx.clearRect(0,0,vw,vh);
    let best = null, bestRaw = null, bestB = null;
    const hfov = 2 * Math.atan(Math.tan(FOV_LONG * Math.PI / 360) * vw / Math.max(vw, vh)) * 180 / Math.PI;
    const hdg = HDSense.S.heading;
    const ppl = [];
    preds.forEach(p => {
      const raw = estimate(p.bbox, vw, vh), d = raw * calK;
      const [x,y,w,h] = p.bbox;
      const b = ((hdg == null ? 0 : hdg) + ((x + w/2) / vw - 0.5) * hfov + 360) % 360;
      ppl.push({b, d});
      if (best == null || d < best){ best = d; bestRaw = raw; bestB = b; }
      const near = d < 1.2;
      octx.lineWidth = Math.max(2, vw/220);
      octx.strokeStyle = near ? '#22c3b0' : '#ff8a3d';
      octx.strokeRect(x,y,w,h);
      octx.fillStyle = 'rgba(0,0,0,.6)';
      const fs = Math.round(vw/22);
      octx.font = `600 ${fs}px -apple-system,sans-serif`;
      const label = d.toFixed(1) + ' m';
      octx.fillRect(x, Math.max(0,y-fs*1.3), octx.measureText(label).width + fs*.6, fs*1.3);
      octx.fillStyle = near ? '#22c3b0' : '#ff8a3d';
      octx.fillText(label, x + fs*.3, Math.max(fs, y - fs*.3));
    });
    live.d = best; live.raw = bestRaw; live.n = preds.length; live.at = Date.now(); live.b = bestB; live.ppl = ppl; live.hfov = hfov;
    showLive();
  }
  const wait = Math.max(150, 700 - (performance.now() - t0)); // ~1.4 fps: enough for 1 Hz samples, saves battery
  detTimer = setTimeout(detLoop, wait);
}

function showLive(){
  $('#nowD').textContent = live.d == null ? '—' : live.d.toFixed(1);
  $('#nowZone').textContent = (recording || live.d != null) ? zoneOf(live.d) + ' · ' + live.n + ' in view' : 'nearest person';
  $('#nowD').style.color = live.d == null ? '' : colorFor(live.d);
}
// refresh the header once a second while recording
setInterval(() => { if (recording) showLive(); }, 1000);

// ---------- GPS ----------
let gpsWatch = null, lastPos = null;
function startGps(){
  if (!gpsOn || !navigator.geolocation || gpsWatch != null) return;
  gpsWatch = navigator.geolocation.watchPosition(p => {
    lastPos = {lat:+p.coords.latitude.toFixed(6), lon:+p.coords.longitude.toFixed(6), acc:Math.round(p.coords.accuracy)};
  }, () => {}, {enableHighAccuracy:true, maximumAge:5000, timeout:20000});
}
function stopGps(){ if (gpsWatch != null){ navigator.geolocation.clearWatch(gpsWatch); gpsWatch = null; } }
$('#gpsOn').checked = gpsOn;
$('#voiceOn').checked = voiceOn;
$('#voiceOn').onchange = e => { voiceOn = e.target.checked; LS.set('voiceOn', voiceOn); if (recording){ voiceOn ? HDSense.startMic() : HDSense.stopMic(); } };
$('#vidOn').checked = recVideo;
$('#vidOn').onchange = e => { recVideo = e.target.checked; LS.set('recVideo', recVideo); if (recording){ recVideo ? startRecorder() : stopRecorder(); } };
$('#gpsOn').onchange = e => { gpsOn = e.target.checked; LS.set('gps', gpsOn); if (recording){ gpsOn ? startGps() : stopGps(); } };

// ---------- wake lock ----------
let wake = null;
async function keepAwake(){
  try { if ('wakeLock' in navigator && !wake){ wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => wake = null); } } catch(e){}
}

// ---------- recording ----------
let recording = false, tick = null, buf = [], flushT = null, recStart = 0;
async function startRec(){
  recording = true; recStart = Date.now();
  $('#startBtn span').textContent = 'Stop'; $('#startBtn').classList.add('stop');
  keepAwake(); startGps();
  startCam();
  tick = setInterval(sample, 1000);
  flushT = setInterval(flush, 10000);
  updPill();
}
async function stopRec(){
  recording = false;
  clearInterval(tick); clearInterval(flushT);
  await flush();
  stopCam(); stopGps(); HDSense.stopMic();
  if (wake){ wake.release().catch(()=>{}); wake = null; }
  $('#startBtn span').textContent = 'Start'; $('#startBtn').classList.remove('stop');
  updPill();
  showLive();
  setTimeout(renderVideos, 800);
}
$('#startBtn').onclick = () => {
  if (!recording){ HDSense.startCompass(); if (voiceOn) HDSense.startMic(); } // permission prompts need the tap
  recording ? stopRec() : startRec();
};

function sample(){
  const t = Date.now();
  const src = 'cam';
  if (!model || !stream || t - live.at > 3000) { updPill(); return; } // no fresh frame
  const d = live.d, n = live.n;
  const S = HDSense.S, v = voiceOn && S.mic === 'on' ? (S.voice ? 1 : 0) : null;
  const f = feltOf(d, v === 1);
  const row = {day:dayKey(t), t, d: d == null ? null : +d.toFixed(2), n, src,
    f: f == null ? null : +f.toFixed(2), v, lvl: S.mic === 'on' ? Math.round(S.level) : null,
    hdg: S.heading == null ? null : Math.round(S.heading), b: live.b == null ? null : Math.round(live.b),
    ppl: (live.ppl || []).slice(0, 8).map(p => [Math.round(p.b), +p.d.toFixed(2)])};
  if (lastPos) Object.assign(row, lastPos);
  buf.push(row);
  updPill();
}
async function flush(){ const b = buf; buf = []; try { await putMany(b); } catch(e){ buf = b.concat(buf); } }

function updPill(){
  const p = $('#recPill');
  if (!recording){ p.textContent = 'Ready'; p.classList.remove('live'); return; }
  const s = Math.floor((Date.now() - recStart)/1000);
  p.textContent = '● REC ' + fmtDur(s);
  p.classList.add('live');
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden'){ flush(); if (stream) stopCam(); HDSense.stopMic(); }
  else if (recording){ keepAwake(); startCam(); if (voiceOn) HDSense.startMic(); }
});
window.addEventListener('pagehide', flush);

// ---------- calibration ----------
$('#calK').textContent = calK.toFixed(2);
$('#calBtn').onclick = () => {
  if (!stream || live.raw == null || Date.now() - live.at > 2000){
    alertMsg('Start recording first so the person is detected, then come back and tap.'); return;
  }
  calK = 2 / live.raw; LS.set('calK', calK);
  $('#calK').textContent = calK.toFixed(2);
  alertMsg('Calibrated: factor ' + calK.toFixed(2));
};
$('#calReset').onclick = e => { e.preventDefault(); calK = 1; LS.set('calK', 1); $('#calK').textContent = '1.00'; };
function alertMsg(m){ const el = $('#calMsg'); el.textContent = m; clearTimeout(alertMsg.t); alertMsg.t = setTimeout(() => el.textContent = '', 5000); }

$('#wipe').onclick = async () => {
  const b = $('#wipe');
  if (b.dataset.arm !== '1'){ b.dataset.arm = '1'; b.textContent = 'Tap again to delete everything'; setTimeout(() => { b.dataset.arm = ''; b.textContent = 'Delete all data on this phone'; }, 4000); return; }
  await wipeAll(); b.dataset.arm = ''; b.textContent = 'Deleted';
};

// ---------- colours ----------
// near = teal, far = orange (matches the Human Distance console)
function colorFor(d){
  const t = Math.max(0, Math.min(1, (Math.log(d) - Math.log(0.3)) / (Math.log(8) - Math.log(0.3))));
  const a = [0x22,0xc3,0xb0], b = [0xff,0x8a,0x3d], m = [0xb8,0xb8,0xb2];
  const mix = (p,q,u) => p.map((v,i) => Math.round(v + (q[i]-v)*u));
  const c = t < .5 ? mix(a, m, t*2) : mix(m, b, (t-.5)*2);
  return `rgb(${c.join(',')})`;
}

// ---------- curve ----------
const fmtDur = s => s < 60 ? s + 's' : s < 3600 ? Math.floor(s/60) + 'm ' + String(s%60).padStart(2,'0') + 's' : Math.floor(s/3600) + 'h ' + String(Math.floor(s%3600/60)).padStart(2,'0') + 'm';
const hhmm = t => { const d = new Date(t); return String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0'); };
const NS = 'http://www.w3.org/2000/svg';
function el(tag, attrs, parent, text){ const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (text != null) e.textContent = text; if (parent) parent.appendChild(e); return e; }

async function refreshCurve(){
  await flush();
  const sel = $('#daySel');
  const days = await getDays();
  const today = dayKey(Date.now());
  if (!days.includes(today)) days.unshift(today);
  const cur = sel.value || today;
  sel.innerHTML = '';
  days.forEach(d => { const o = document.createElement('option'); o.value = d; o.textContent = d === today ? d + ' (today)' : d; sel.appendChild(o); });
  sel.value = days.includes(cur) ? cur : today;
  drawDay(await getDay(sel.value));
}
$('#daySel').onchange = async e => drawDay(await getDay(e.target.value));

function drawDay(rows){
  const svg = $('#curve'); svg.innerHTML = '';
  const W = 360, H = 260, L = 34, R = 16, T = 10, B = 26;
  const yMin = 0.2, yMax = 12;
  const ly = d => T + (H - T - B) * (1 - (Math.log(Math.min(yMax, Math.max(yMin, d))) - Math.log(yMin)) / (Math.log(yMax) - Math.log(yMin)));
  // axis range: whole hours covering the data, at least 1 h
  let t0, t1;
  if (rows.length){
    const a = new Date(rows[0].t); a.setMinutes(0,0,0); t0 = +a;
    const b = new Date(rows[rows.length-1].t); b.setMinutes(0,0,0); t1 = +b + 3600e3;
  } else { const a = new Date(); a.setHours(8,0,0,0); t0 = +a; t1 = t0 + 12*3600e3; }
  const lx = t => L + (W - L - R) * (t - t0) / (t1 - t0);

  // zone bands
  const bands = [[yMin,0.45,'#22c3b0',.13],[0.45,1.2,'#22c3b0',.06],[1.2,3.6,'#ff8a3d',.04],[3.6,yMax,'#ff8a3d',.09]];
  bands.forEach(([a,b,c,o]) => el('rect',{x:L,y:ly(b),width:W-L-R,height:ly(a)-ly(b),fill:c,'fill-opacity':o},svg));
  [0.45,1.2,3.6].forEach(v => el('line',{x1:L,x2:W-R,y1:ly(v),y2:ly(v),stroke:'#555','stroke-dasharray':'2 3','stroke-width':.6},svg));
  [[0.3,'0.3'],[1,'1'],[3,'3'],[10,'10 m']].forEach(([v,s]) => el('text',{x:L-4,y:ly(v)+3,'text-anchor':'end'},svg,s));
  ['Intimate','Personal','Social','Public'].forEach((s,i) => el('text',{x:W-R-2,y:ly([0.3,0.75,2.1,6.5][i])+3,'text-anchor':'end','fill-opacity':.7},svg,s));
  // x ticks
  const hours = (t1 - t0)/3600e3, step = hours <= 3 ? 0.5 : hours <= 8 ? 1 : hours <= 14 ? 2 : 3;
  for (let t = t0; t <= t1 + 1; t += step*3600e3){
    el('line',{x1:lx(t),x2:lx(t),y1:H-B,y2:H-B+4,stroke:'#555'},svg);
    el('text',{x:lx(t),y:H-B+15,'text-anchor':'middle'},svg,hhmm(t));
  }
  el('line',{x1:L,x2:W-R,y1:H-B,y2:H-B,stroke:'#555'},svg);

  if (!rows.length){
    el('text',{x:(L+W)/2,y:(T+H-B)/2,'text-anchor':'middle',style:'font-size:12px'},svg,'Nothing recorded on this day yet.');
    stats([]); return;
  }
  // bin into ~1 px columns: median distance per bin
  const nb = Math.round(W - L - R), bw = (t1 - t0) / nb;
  const bins = Array.from({length:nb}, () => ({ds:[], empty:0}));
  rows.forEach(r => { const i = Math.min(nb-1, Math.floor((r.t - t0)/bw)); if (r.d == null) bins[i].empty++; else bins[i].ds.push(r.d); });
  let prev = null;
  bins.forEach((b, i) => {
    const x = L + i + .5;
    if (!b.ds.length){
      if (b.empty) el('line',{x1:x,x2:x,y1:T,y2:T+6,stroke:'#555','stroke-width':1},svg);
      return; // gap: next point only connects if within 3 bins

    }
    b.ds.sort((p,q) => p-q);
    const med = b.ds[Math.floor(b.ds.length/2)], lo = b.ds[0];
    const y = ly(med), c = colorFor(med);
    el('line',{x1:x,x2:x,y1:ly(lo),y2:y,stroke:c,'stroke-opacity':.35,'stroke-width':1},svg);
    if (prev && i - prev.i <= 3) el('line',{x1:prev.x,y1:prev.y,x2:x,y2:y,stroke:c,'stroke-width':1.8,'stroke-linecap':'round'},svg);
    else el('circle',{cx:x,cy:y,r:1.3,fill:c},svg);
    prev = {i, x, y};
  });
  stats(rows);
}

function stats(rows){
  // durations: each sample counts until next sample, capped at 5 s
  const z = {Intimate:0, Personal:0, Social:0, Public:0, Nobody:0};
  let total = 0; const ds = [];
  rows.forEach((r, i) => {
    const nx = rows[i+1];
    const dt = nx ? Math.min(5, (nx.t - r.t)/1000) : 1;
    z[zoneOf(r.d)] += dt; total += dt;
    if (r.d != null) ds.push(r.d);
  });
  ds.sort((a,b) => a-b);
  $('#sDur').textContent = total ? fmtDur(Math.round(total)) : '—';
  $('#sMed').textContent = ds.length ? ds[Math.floor(ds.length/2)].toFixed(1) + ' m' : '—';
  $('#sClose').textContent = total ? fmtDur(Math.round(z.Intimate + z.Personal)) : '—';

  // zone bars
  const svg = $('#zoneBar'); svg.innerHTML = '';
  const keys = ['Intimate','Personal','Social','Public','Nobody'], cols = ['#22c3b0','#5fc9b9','#d8a479','#ff8a3d','#3a3a37'];
  const mx = Math.max(1, ...keys.map(k => z[k]));
  keys.forEach((k, i) => {
    const y = 4 + i*23;
    el('text',{x:0,y:y+12},svg,k);
    el('rect',{x:60,y,width:Math.max(1,(220)*z[k]/mx),height:15,rx:3,fill:cols[i]},svg);
    el('text',{x:60 + Math.max(1,220*z[k]/mx) + 6,y:y+12},svg, z[k] ? fmtDur(Math.round(z[k])) + (total ? ' · ' + Math.round(100*z[k]/total) + '%' : '') : '0');
  });

  // encounters: runs with d < 1.2 m, gaps ≤ 3 s, length ≥ 3 s
  const enc = []; let cur = null;
  rows.forEach(r => {
    const close = r.d != null && r.d < 1.2;
    if (close){
      if (cur && r.t - cur.end <= 3000){ cur.end = r.t; cur.min = Math.min(cur.min, r.d); }
      else { if (cur) enc.push(cur); cur = {start:r.t, end:r.t, min:r.d}; }
    }
  });
  if (cur) enc.push(cur);
  const good = enc.filter(e => e.end - e.start >= 2000).reverse().slice(0, 8);
  const tb = $('#encTbl'); tb.innerHTML = '';
  if (!good.length){ const tr = tb.insertRow(); tr.insertCell().textContent = 'None yet'; tr.insertCell(); return; }
  good.forEach(e => {
    const tr = tb.insertRow();
    tr.insertCell().textContent = hhmm(e.start) + ' · closest ' + e.min.toFixed(1) + ' m';
    tr.insertCell().textContent = fmtDur(Math.round((e.end - e.start)/1000) + 1);
  });
}

// ---------- export ----------
async function share(name, text, type){
  const blob = new Blob([text], {type});
  try {
    const file = new File([blob], name, {type});
    if (navigator.canShare && navigator.canShare({files:[file]})){ await navigator.share({files:[file], title:name}); return; }
  } catch(e){ if (e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}
$('#expCsv').onclick = async () => {
  await flush();
  const rows = await getAll();
  const head = 'time_iso,day,distance_m,zone,felt_m,voice,voice_level_db,heading_deg,nearest_bearing_deg,people_in_view,people_bearing_dist,source,lat,lon,gps_acc_m';
  const lines = rows.map(r => [new Date(r.t).toISOString(), r.day, r.d ?? '', zoneOf(r.d), r.f ?? '', r.v ?? '', r.lvl ?? '', r.hdg ?? '', r.b ?? '', r.n, (r.ppl || []).map(p => p.join(':')).join(' '), r.src, r.lat ?? '', r.lon ?? '', r.acc ?? ''].join(','));
  share('human_distance_walk.csv', head + '\n' + lines.join('\n'), 'text/csv');
};
$('#expJson').onclick = async () => {
  await flush();
  const rows = await getAll();
  share('human_distance_walk.json', JSON.stringify({app:'human-distance-walk', v:2, calK, felt_rule:'voice heard -> felt = min(physical, 1.2 m); nobody seen -> 1.2 m', person_h:PERSON_H, fov_long:FOV_LONG, samples:rows, videos:(await listVideos()).map(v => ({file_start_iso:new Date(v.start).toISOString(), end_iso:new Date(v.end).toISOString(), w:v.w, h:v.h, lens:v.lens, bytes:v.bytes}))}), 'application/json');
};

// ---------- import (results of the video analysis on the Mac) ----------
$('#impJson').onchange = async e => {
  const file = e.target.files && e.target.files[0]; if (!file) return;
  const msg = $('#impMsg');
  try {
    const j = JSON.parse(await file.text());
    const rows = (j.samples || []).filter(r => typeof r.t === 'number').map(r => ({
      day: r.day || dayKey(r.t), t: r.t, d: r.d ?? null, n: r.n ?? 0, src: r.src || 'video',
      f: r.f ?? null, v: r.v ?? null, lvl: r.lvl ?? null, hdg: r.hdg ?? null, b: r.b ?? null,
      ppl: Array.isArray(r.ppl) ? r.ppl.slice(0, 12) : [], lat: r.lat, lon: r.lon}));
    // skip rows already imported (same time and source)
    const have = new Set((await getAll()).map(r => r.src + '|' + r.t));
    const fresh = rows.filter(r => !have.has(r.src + '|' + r.t));
    await putMany(fresh);
    msg.textContent = 'Imported ' + fresh.length + ' samples' + (rows.length - fresh.length ? ' (' + (rows.length - fresh.length) + ' already there)' : '') + '.';
    if (fresh.length){ $('#daySel').value = fresh[0].day; }
    refreshCurve();
  } catch(err){ msg.textContent = 'Could not read this file: ' + err.message; }
  e.target.value = '';
};

// ---------- boot ----------
const IDLE_MSG = 'Tap <b>Start</b> to open the back camera.<br>People are detected on the phone and their<br>distance is estimated. Raw video is recorded too.';
$('#camMsg').innerHTML = IDLE_MSG;
showLive();
db().then(renderVideos).then(storageCheck).catch(() => storageWarn());
async function storageCheck(){
  // can this browser keep video on the device? (Safari private browsing usually can't)
  try { await putRow('chunks', {vid:'_probe', i:0, blob:new Blob([new Uint8Array(1024)])}); await deleteVideo('_probe'); }
  catch(e){ storageWarn(); }
}
function storageWarn(){
  const w = $('#storeWarn'); if (w) w.style.display = '';
}
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(()=>{});
// download + cache the model as soon as the app opens, so it is ready (and cached) before going out
window.addEventListener('load', () => {
  loadModel().then(() => { if (!recording) $('#camMsg').innerHTML = '✓ Detector ready (cached, works offline)<br>Tap <b>Start</b> to open the camera.'; }).catch(() => {});
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(()=>{});
})();
