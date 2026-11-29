import { h, icon, avatar, toast } from './util.js';
import { t } from './i18n.js';
import { S, cacheUser } from './state.js';

// 1:1 voice/video calls. Signaling goes over the existing /ws socket; media is peer-to-peer (WebRTC).
let cur = null;      // the one active call: { id, cid, conv, peer, media, dir, state, local, remote, pc, pendingIce, q, ... }
let ui = null;       // DOM refs of the call overlay
let ringer = null;   // { ac, iv }
let tick = null, failTimer = null;

const send = (o) => (S.ws && S.ws.readyState === 1 ? (S.ws.send(JSON.stringify(o)), true) : false);
export const callsSupported = () => !!(S.calls && window.RTCPeerConnection && navigator.mediaDevices?.getUserMedia);
export const inCall = () => !!cur;

// ---------- ringtone (simple WebAudio beeps; silently skipped if the browser blocks audio) ----------
function ring(mode) {
  stopRing();
  if (!mode) return;
  try {
    const ac = new (window.AudioContext || window.webkitAudioContext)(); ac.resume?.();
    const beep = () => { const o = ac.createOscillator(), g = ac.createGain(); o.frequency.value = mode === 'in' ? 880 : 440; g.gain.value = 0.05; o.connect(g); g.connect(ac.destination); o.start(); o.stop(ac.currentTime + 0.35); };
    beep(); ringer = { ac, iv: setInterval(beep, mode === 'in' ? 1500 : 2800) };
  } catch {}
}
function stopRing() { if (ringer) { clearInterval(ringer.iv); try { ringer.ac.close(); } catch {} ringer = null; } }

// ---------- overlay UI ----------
function cbtn(ic, label, cls, fn) { return h('button', { type: 'button', class: 'cbtn ' + cls, 'aria-label': label, title: label, onclick: fn }, icon(ic, 26)); }
function buildUi() {
  const peer = cur.peer || {};
  const U = {};
  U.remote = h('video', { class: 'c-remote', autoplay: true, playsinline: true });
  U.local = h('video', { class: 'c-local', autoplay: true, playsinline: true, muted: true });
  U.local.muted = true;
  U.name = h('b', null, peer.display_name || '—');
  U.status = h('span', { class: 'c-status' });
  U.info = h('div', { class: 'c-info' }, avatar(peer, 96), U.name, U.status);
  U.accept = cbtn('phone', t('call_accept'), 'ok', () => accept());
  U.decline = cbtn('phoneOff', t('call_decline'), 'bad', () => hangup());
  U.mic = cbtn('mic', t('call_mute'), '', toggleMic);
  U.cam = cbtn('video', t('call_cam_off'), '', toggleCam);
  U.hang = cbtn('phoneOff', t('call_hangup'), 'bad', () => hangup());
  U.bar = h('div', { class: 'c-bar' });
  U.el = h('div', { class: 'call', role: 'dialog', 'aria-modal': 'true', 'aria-label': t(cur.media === 'video' ? 'call_video' : 'call_voice') }, U.remote, U.local, U.info, U.bar);
  document.body.append(U.el);
  ui = U;
}
function paint() {
  if (!cur || !ui) return;
  const incoming = cur.dir === 'in' && cur.state === 'ringing';
  const video = cur.media === 'video';
  ui.el.classList.toggle('video', video);
  ui.el.classList.toggle('live', cur.state === 'connected' && video && cur.remote?.getVideoTracks().length > 0);
  ui.local.hidden = !(video && cur.local && cur.state !== 'ringing');
  const st = incoming ? t(video ? 'call_incoming_video' : 'call_incoming_voice')
    : cur.state === 'calling' ? t('call_calling')
    : cur.state === 'connecting' ? t('call_connecting')
    : cur.state === 'weak' ? t('call_reconnecting')
    : fmtDur(Date.now() - (cur.t0 || Date.now()));
  ui.status.textContent = st;
  ui.bar.replaceChildren(...(incoming ? [ui.decline, ui.accept] : [ui.mic, ...(video ? [ui.cam] : []), ui.hang]));
}
const fmtDur = (ms) => { const s = Math.floor(ms / 1000); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
function setBtn(btn, ic, label) { btn.replaceChildren(icon(ic, 26)); btn.title = label; btn.setAttribute('aria-label', label); }
function toggleMic() { const tr = cur?.local?.getAudioTracks()[0]; if (!tr) return; tr.enabled = !tr.enabled; ui.mic.classList.toggle('off', !tr.enabled); setBtn(ui.mic, tr.enabled ? 'mic' : 'micOff', t(tr.enabled ? 'call_mute' : 'call_unmute')); }
function toggleCam() { const tr = cur?.local?.getVideoTracks()[0]; if (!tr) return; tr.enabled = !tr.enabled; ui.cam.classList.toggle('off', !tr.enabled); setBtn(ui.cam, tr.enabled ? 'video' : 'videoOff', t(tr.enabled ? 'call_cam_off' : 'call_cam_on')); }

// ---------- media + peer connection ----------
async function getMedia() {
  cur.local = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: cur.media === 'video' ? { facingMode: 'user' } : false,
  });
  if (ui) ui.local.srcObject = cur.local;
}
function makePc() {
  const call = cur;
  const pc = new RTCPeerConnection({ iceServers: S.ice || [] });
  call.pc = pc; call.remote = new MediaStream(); call.pendingIce = []; call.q = Promise.resolve();
  call.local.getTracks().forEach((tr) => pc.addTrack(tr, call.local));
  pc.ontrack = (e) => { call.remote.addTrack(e.track); if (ui) { ui.remote.srcObject = call.remote; ui.remote.play?.().catch(() => {}); } e.track.onunmute = paint; paint(); };
  pc.onicecandidate = (e) => { if (e.candidate && call.id) send({ t: 'call.signal', call: call.id, data: { c: e.candidate.toJSON() } }); };
  pc.onconnectionstatechange = () => {
    if (cur !== call) return;
    const s = pc.connectionState;
    if (s === 'connected') {
      clearTimeout(failTimer); call.state = 'connected'; call.t0 = call.t0 || Date.now();
      ring(null); clearInterval(tick); tick = setInterval(paint, 1000); paint();
    } else if (s === 'disconnected') {
      call.state = 'weak'; paint(); clearTimeout(failTimer); failTimer = setTimeout(() => { if (cur === call && pc.connectionState !== 'connected') { hangup('call_failed'); } }, 15000);
    } else if (s === 'failed') { hangup('call_failed'); }
  };
  return pc;
}
const flushIce = async (call) => { for (const c of call.pendingIce.splice(0)) { try { await call.pc.addIceCandidate(c); } catch {} } };
function onSignal(call, data) {
  call.q = call.q.then(async () => {
    const pc = call.pc; if (!pc || cur !== call) return;
    if (data.d) {
      await pc.setRemoteDescription(data.d);
      await flushIce(call);
      if (data.d.type === 'offer') {
        const ans = await pc.createAnswer(); await pc.setLocalDescription(ans);
        send({ t: 'call.signal', call: call.id, data: { d: pc.localDescription.toJSON() } });
      }
    } else if (data.c) {
      if (pc.remoteDescription) { try { await pc.addIceCandidate(data.c); } catch {} } else call.pendingIce.push(data.c);
    }
  }).catch((e) => { console.error(e); if (cur === call) hangup('call_failed'); });
}

// ---------- lifecycle ----------
function finish(reasonKey, silent) {
  const call = cur; if (!call) return;
  cur = null; clearInterval(tick); clearTimeout(failTimer); stopRing();
  try { call.pc?.close(); } catch {}
  call.local?.getTracks().forEach((tr) => tr.stop());
  ui?.el.remove(); ui = null;
  if (!silent && reasonKey) toast(t(reasonKey), reasonKey === 'call_ended' ? 'info' : 'error');
}
export function hangup(reasonKey = 'call_ended') {
  const call = cur; if (!call) return;
  if (call.id) send({ t: call.dir === 'in' && call.state === 'ringing' ? 'call.decline' : 'call.end', call: call.id });
  finish(call.state === 'ringing' || call.state === 'calling' ? null : reasonKey);
}

export async function startCall(convId, media) {
  if (cur) { toast(t('call_in_progress'), 'info'); return; }
  const c = S.convs.get(convId); if (!c || c.type !== 'dm') return;
  if (!callsSupported()) { toast(t('call_no_support'), 'error'); return; }
  if (!S.wsUp) { toast(t('reconnecting'), 'error'); return; }
  const call = cur = { id: null, cid: Math.random().toString(36).slice(2, 10), conv: convId, peer: c.peer, media, dir: 'out', state: 'calling', pendingIce: [] };
  buildUi(); paint(); ring('out');
  try { await getMedia(); } catch { if (cur === call) finish('call_no_media'); return; }
  if (cur !== call) { call.local.getTracks().forEach((tr) => tr.stop()); return; } // cancelled while the permission prompt was open
  if (!send({ t: 'call.invite', conv: convId, media, cid: call.cid })) finish('call_failed');
}

async function accept() {
  const call = cur; if (!call || call.dir !== 'in' || call.accepting) return;
  call.accepting = true; stopRing();
  try { await getMedia(); } catch { if (cur === call) { send({ t: 'call.decline', call: call.id }); finish('call_no_media'); } return; }
  if (cur !== call) { call.local.getTracks().forEach((tr) => tr.stop()); return; }
  makePc(); call.state = 'connecting'; paint();
  send({ t: 'call.accept', call: call.id });
}

function onIncoming(ev) {
  cacheUser(ev.from);
  if (cur) { send({ t: 'call.decline', call: ev.call }); return; }
  cur = { id: ev.call, conv: ev.conv, peer: ev.from, media: ev.media, dir: 'in', state: 'ringing', pendingIce: [] };
  buildUi(); paint(); ring('in');
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try { const n = new Notification(ev.from.display_name, { body: t(ev.media === 'video' ? 'call_incoming_video' : 'call_incoming_voice'), icon: '/img/logo.svg', tag: 'call-' + ev.call, requireInteraction: true }); n.onclick = () => { window.focus(); n.close(); }; } catch {}
  }
}

const END_TEXT = { declined: 'call_declined', busy: 'call_busy', offline: 'call_offline', unavailable: 'call_unavailable', missed: 'call_missed', cancelled: 'call_cancelled', dropped: 'call_dropped', ended: 'call_ended' };
export function onCallEvent(ev) {
  switch (ev.t) {
    case 'call.incoming': onIncoming(ev); break;
    case 'call.ringing': {
      if (cur && cur.cid === ev.cid && !cur.id) cur.id = ev.call;
      else send({ t: 'call.end', call: ev.call }); // caller already cancelled before the server answered
      break;
    }
    case 'call.accepted': {
      if (!cur || cur.id !== ev.call || cur.dir !== 'out') break;
      ring(null); cur.state = 'connecting'; paint();
      const call = cur, pc = makePc();
      pc.createOffer().then((o) => pc.setLocalDescription(o)).then(() => send({ t: 'call.signal', call: call.id, data: { d: pc.localDescription.toJSON() } }))
        .catch((e) => { console.error(e); if (cur === call) hangup('call_failed'); });
      break;
    }
    case 'call.taken': if (cur && cur.id === ev.call && cur.dir === 'in' && !cur.accepting) finish(null, true); break; // answered on another device
    case 'call.signal': if (cur && cur.id === ev.call && cur.pc) onSignal(cur, ev.data); break;
    case 'call.ended': {
      const mine = cur && (cur.id === ev.call || (!ev.call && cur.cid && cur.cid === ev.cid));
      if (!mine) break;
      const wasIncomingMissed = cur.dir === 'in' && cur.state === 'ringing' && ev.reason === 'missed';
      const n = cur.peer?.display_name;
      const key = END_TEXT[ev.reason] || 'call_ended';
      if (wasIncomingMissed) { finish(null, true); toast(t('call_missed_from', { n }), 'info'); }
      else if (cur.dir === 'in' && cur.state === 'ringing' && (ev.reason === 'cancelled')) finish(null, true);
      else finish(key);
      break;
    }
  }
}

addEventListener('beforeunload', () => { if (cur?.id) send({ t: 'call.end', call: cur.id }); });
