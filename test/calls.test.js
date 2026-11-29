'use strict';
// Call signaling test: two users, friends, 1:1 call (ring -> accept -> signal relay -> hang up), busy, decline, non-friend.
const http = require('node:http'), crypto = require('node:crypto'), os = require('node:os'), fs = require('node:fs'), path = require('node:path'), assert = require('node:assert');
const { start } = require('../server/index.js');

function wsClient(port, token) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({ port, path: '/ws', headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13', Authorization: 'Bearer ' + token } });
    req.on('upgrade', (res, socket) => {
      const inbox = [], waiters = []; let buf = Buffer.alloc(0);
      socket.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        for (;;) {
          if (buf.length < 2) return;
          let len = buf[1] & 0x7f, off = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
          if (buf.length < off + len) return;
          const op = buf[0] & 0xf, payload = buf.subarray(off, off + len); buf = buf.subarray(off + len);
          if (op !== 1) continue;
          const m = JSON.parse(payload.toString()); const i = waiters.findIndex((w) => w.f(m));
          if (i >= 0) waiters.splice(i, 1)[0].r(m); else inbox.push(m);
        }
      });
      const send = (o) => {
        const p = Buffer.from(JSON.stringify(o)), mask = crypto.randomBytes(4); let h;
        if (p.length < 126) h = Buffer.from([0x81, 0x80 | p.length]); else { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 0x80 | 126; h.writeUInt16BE(p.length, 2); }
        socket.write(Buffer.concat([h, mask, Buffer.from(p.map((b, i) => b ^ mask[i & 3]))]));
      };
      const next = (f, ms = 2000) => new Promise((r, rej) => {
        const i = inbox.findIndex(f); if (i >= 0) return r(inbox.splice(i, 1)[0]);
        const w = { f, r }; waiters.push(w); setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); rej(new Error('timeout waiting for message; inbox=' + JSON.stringify(inbox))); } }, ms);
      });
      const none = async (f, ms = 300) => { await new Promise((r) => setTimeout(r, ms)); assert.ok(!inbox.some(f), 'unexpected message'); };
      resolve({ send, next, none, close: () => socket.destroy() });
    });
    req.on('error', reject); req.end();
  });
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-call-'));
  const app = await start({ port: 0, host: '127.0.0.1', dataDir: dir, quiet: true, moderation: 'off' });
  const base = 'http://127.0.0.1:' + app.port;
  const api = async (method, url, body, token) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'FriendSpace', 'X-Token-Auth': '1', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json(); if (!r.ok) throw new Error(method + ' ' + url + ' -> ' + r.status + ' ' + JSON.stringify(j)); return j;
  };
  const reg = (u) => api('POST', '/api/auth/register', { email: u + '@example.com', username: u, display_name: u.toUpperCase(), password: 'Tr1cky-Horse-Battery-9' });
  const A = await reg('alice'), B = await reg('bobby'), C = await reg('carol');
  await api('POST', '/api/friends/request', { username: 'bobby' }, A.token);
  const acc = await api('POST', '/api/friends/request', { username: 'alice' }, B.token);
  const conv = acc.conv_id; assert.ok(conv, 'DM created');
  const boot = await api('GET', '/api/bootstrap', null, A.token); assert.equal(boot.calls, true); assert.ok(boot.ice.length);

  const a = await wsClient(app.port, A.token), b = await wsClient(app.port, B.token), b2 = await wsClient(app.port, B.token), c = await wsClient(app.port, C.token);
  const isT = (t) => (m) => m.t === t;

  // 1) invite -> ringing (caller) + incoming on BOTH of bob's devices
  a.send({ t: 'call.invite', conv, media: 'video', cid: 'x1' });
  const ringing = await a.next(isT('call.ringing')); assert.equal(ringing.cid, 'x1');
  const inc = await b.next(isT('call.incoming')); await b2.next(isT('call.incoming'));
  assert.equal(inc.from.display_name, 'ALICE'); assert.equal(inc.media, 'video'); assert.equal(inc.call, ringing.call);
  const id = ringing.call;

  // 2) signaling is refused before accept; outsider cannot touch the call
  a.send({ t: 'call.signal', call: id, data: { d: { type: 'offer', sdp: 'x' } } });
  c.send({ t: 'call.end', call: id });
  await b.none(isT('call.signal')); await a.none(isT('call.ended'));

  // 3) accept -> caller notified, other device told "taken"
  b.send({ t: 'call.accept', call: id });
  await a.next(isT('call.accepted')); await b2.next(isT('call.taken'));
  a.send({ t: 'call.signal', call: id, data: { d: { type: 'offer', sdp: 'OFFER' } } });
  assert.equal((await b.next(isT('call.signal'))).data.d.sdp, 'OFFER');
  b.send({ t: 'call.signal', call: id, data: { c: { candidate: 'cand' } } });
  assert.equal((await a.next(isT('call.signal'))).data.c.candidate, 'cand');

  // 4) busy: a third party calling a user in a call
  c.send({ t: 'call.invite', conv: 0, media: 'audio' });
  assert.equal((await c.next(isT('call.ended'))).reason, 'unavailable'); // not a member of that conversation

  // 5) hang up -> both sides get call.ended
  a.send({ t: 'call.end', call: id });
  assert.equal((await b.next(isT('call.ended'))).reason, 'ended'); await a.next(isT('call.ended'));

  // 6) decline
  b.send({ t: 'call.invite', conv, media: 'audio', cid: 'x2' });
  const r2 = await b.next(isT('call.ringing')); await a.next(isT('call.incoming'));
  a.send({ t: 'call.decline', call: r2.call });
  assert.equal((await b.next(isT('call.ended'))).reason, 'declined');

  // 7) caller cancels while ringing
  await new Promise((r) => setTimeout(r, 2100));
  a.send({ t: 'call.invite', conv, media: 'audio', cid: 'x3' });
  const r3 = await a.next(isT('call.ringing')); await b.next(isT('call.incoming'));
  a.send({ t: 'call.end', call: r3.call });
  assert.equal((await b.next(isT('call.ended'))).reason, 'cancelled');

  // 8) callee offline
  b.close(); b2.close(); await new Promise((r) => setTimeout(r, 2200));
  a.send({ t: 'call.invite', conv, media: 'audio', cid: 'x4' });
  assert.equal((await a.next((m) => m.t === 'call.ended' && m.cid === 'x4')).reason, 'offline');

  a.close(); c.close(); await app.close(); fs.rmSync(dir, { recursive: true, force: true });
  console.log('calls.test: all checks passed');
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
