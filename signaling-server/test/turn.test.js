'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const { io: connect } = require('socket.io-client');
const { createTurnCredentials, readTurnConfig } = require('../turn');
const { createSignalingServer } = require('../index');

function environment() {
  return {
    TURN_ENABLED: '1',
    TURN_SHARED_SECRET: crypto.randomBytes(32).toString('base64url'),
    TURN_URLS_JSON: JSON.stringify(['turn:signaling.dobropalm.tech:3478?transport=udp', 'turns:signaling.dobropalm.tech:5349?transport=tcp']),
    TURN_TTL_SECONDS: '600',
  };
}
function identity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { peerId: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'), privateKey };
}
function event(socket, name) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`event timeout: ${name}`)), 1500);
    socket.once(name, (value) => { clearTimeout(timer); resolve(value); });
  });
}
function request(socket, name, payload) {
  return new Promise((resolve, reject) => {
    socket.timeout(1500).emit(name, payload, (error, value) => error ? reject(new Error(`ack timeout: ${name}`)) : resolve(value));
  });
}
async function fixture(t, env = environment(), options = {}) {
  const logs = [];
  const server = createSignalingServer({ port: 0, host: '127.0.0.1', env, log: (name, fields) => logs.push({ name, fields }), ...options });
  const clients = [];
  const port = await server.listen();
  t.after(async () => { for (const client of clients) client.close(); await server.close(); });
  async function client() {
    const socket = connect(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false });
    clients.push(socket);
    const challenge = event(socket, 'registration_challenge');
    await event(socket, 'connect');
    socket.challenge = (await challenge).challenge;
    socket.on('registration_challenge', (value) => { socket.challenge = value.challenge; });
    return socket;
  }
  return { server, client, logs };
}
function proof(socket, who, roomId = who.peerId) {
  return {
    peerId: who.peerId, roomId,
    signature: crypto.sign(null, Buffer.from(`${socket.challenge}\n${roomId}\n${who.peerId}`), who.privateKey).toString('base64'),
  };
}

test('TURN REST lease has verified HMAC, opaque peer binding, cache and refresh boundary', () => {
  const env = environment(); let at = 1_800_000_000_000;
  const provider = createTurnCredentials({ env, now: () => at });
  const who = identity(); const state = {};
  const first = provider.getLease(who.peerId, '127.0.0.1', state).iceServers;
  assert.equal(first.expiresAt, at + 600_000);
  assert.equal(first.refreshAfter, at + 300_000);
  for (const item of first.servers) {
    assert.equal(item.credential, crypto.createHmac('sha1', env.TURN_SHARED_SECRET).update(item.username).digest('base64'));
    assert.match(item.username, /^1800000600:[0-9a-f]{32}$/);
    assert.ok(!item.username.includes(who.peerId));
  }
  assert.deepEqual(provider.getLease(who.peerId, '127.0.0.1', state).iceServers, first);
  at = first.refreshAfter;
  const next = provider.getLease(who.peerId, '127.0.0.1', state).iceServers;
  assert.ok(next.expiresAt > first.expiresAt);
  assert.notEqual(next.servers[0].credential, first.servers[0].credential);
  assert.notEqual(provider.getLease(identity().peerId, '127.0.0.1', {}).iceServers.servers[0].username, next.servers[0].username);
});

test('invalid TURN settings fail closed without credentials or secret diagnostics', () => {
  const invalid = [
    { TURN_ENABLED: 'yes' }, { TURN_SHARED_SECRET: 'short' }, { TURN_SHARED_SECRET: 'a'.repeat(43) },
    { TURN_URLS_JSON: 'null' }, { TURN_URLS_JSON: '["https://example.org"]' },
    { TURN_URLS_JSON: '["turn:127.0.0.1:3478"]' }, { TURN_URLS_JSON: '["turn:admin.local:3478"]' },
    { TURN_URLS_JSON: '["turns:signaling.dobropalm.tech:5349?transport=udp"]' },
    { TURN_URLS_JSON: '["turn:signaling.dobropalm.tech:0"]' }, { TURN_URLS_JSON: '["turn:user:password@signaling.dobropalm.tech:3478"]' },
    { TURN_TTL_SECONDS: '599' }, { TURN_TTL_SECONDS: '86401' }, { TURN_TTL_SECONDS: '1e3' },
  ];
  for (const patch of invalid) {
    const env = { ...environment(), ...patch }; const logs = [];
    assert.throws(() => readTurnConfig(env), /invalid_turn_config/);
    const provider = createTurnCredentials({ env, log: (...args) => logs.push(args) });
    assert.deepEqual(provider, { enabled: false });
    assert.deepEqual(logs, [['turn_disabled', { reason: 'invalid_turn_config' }]]);
  }
  assert.deepEqual(createTurnCredentials({ env: {} }), { enabled: false });
  assert.deepEqual(createTurnCredentials({ env: { ...environment(), TURN_ENABLED: '0' } }), { enabled: false });
});

test('credential quotas survive peer reconnect and bound socket and shared IP separately', () => {
  let at = 1_800_000_000_000;
  const provider = createTurnCredentials({ env: environment(), now: () => at });
  const peer = identity().peerId;
  for (let i = 0; i < 8; i++) assert.equal(provider.getLease(peer, `ip-${i}`, {}).ok, true);
  assert.equal(provider.getLease(peer, 'different-ip', {}).error, 'rate_limited');
  const state = {};
  for (let i = 0; i < 8; i++) assert.equal(provider.getLease(identity().peerId, `other-${i}`, state).ok, true);
  assert.equal(provider.getLease(identity().peerId, 'another-ip', state).error, 'rate_limited');
  for (let i = 0; i < 32; i++) assert.equal(provider.getLease(identity().peerId, 'shared-ip', {}).ok, true);
  assert.equal(provider.getLease(identity().peerId, 'shared-ip', {}).error, 'rate_limited');
  at += 60_000;
  assert.equal(provider.getLease(peer, 'shared-ip', state).ok, true);
});

test('credential maps reject overflow without evicting rate history', () => {
  const provider = createTurnCredentials({ env: environment() });
  for (let i = 0; i < 1024; i++) assert.equal(provider.getLease(identity().peerId, `ip-${i}`, {}).ok, true);
  assert.equal(provider.getLease(identity().peerId, 'overflow', {}).error, 'rate_limited');
});

test('disabled and malformed config preserve exact legacy registration ACK and event', async (t) => {
  for (const env of [{}, { ...environment(), TURN_SHARED_SECRET: 'bad' }]) {
    const f = await fixture(t, env, { turnNow: () => { throw new Error('disabled TURN clock must not run'); } });
    const socket = await f.client(); const who = identity();
    const registered = event(socket, 'registered');
    assert.deepEqual(await request(socket, 'register', proof(socket, who)), { ok: true, peerId: who.peerId, roomId: who.peerId });
    assert.deepEqual(await registered, { peerId: who.peerId, roomId: who.peerId });
    assert.equal(f.server.peers.get(who.peerId).socket.listenerCount('ice-servers'), 0);
  }
});

test('real Socket.IO requires fresh signed registration and never accepts peer selection for leases', async (t) => {
  const f = await fixture(t); const socket = await f.client(); const who = identity();
  assert.deepEqual(await request(socket, 'ice-servers', {}), { ok: false, error: 'not_registered' });
  const signed = proof(socket, who);
  const ack = await request(socket, 'register', signed);
  assert.deepEqual(ack.capabilities, { iceServers: 1 });
  assert.equal(ack.iceServers.servers.length, 2);
  assert.deepEqual(await request(socket, 'ice-servers', { peerId: who.peerId }), { ok: false, error: 'invalid_payload' });
  assert.deepEqual(await request(socket, 'ice-servers', null), { ok: false, error: 'invalid_payload' });
  assert.deepEqual(await request(socket, 'ice-servers', Buffer.alloc(0)), { ok: false, error: 'invalid_payload' });
  assert.deepEqual(await request(socket, 'ice-servers', {}), { ok: true, iceServers: ack.iceServers });
  assert.deepEqual(await request(socket, 'register', signed), { ok: false, error: 'invalid_proof' });
  const replay = await f.client();
  assert.deepEqual(await request(replay, 'register', signed), { ok: false, error: 'invalid_proof' });
  assert.deepEqual(await request(replay, 'ice-servers', {}), { ok: false, error: 'not_registered' });
  assert.deepEqual(f.logs.filter((entry) => entry.name.startsWith('turn_')), []);
  const logged = JSON.stringify(f.logs);
  assert.ok(!logged.includes(ack.iceServers.servers[0].credential));
  assert.ok(!logged.includes(ack.iceServers.servers[0].username));
});

test('real Socket.IO refreshes leases and quotas cannot deny normal signaling or registration', async (t) => {
  let at = 1_800_000_000_000;
  const f = await fixture(t, environment(), { turnNow: () => at });
  const alice = await f.client(); const bob = await f.client(); const a = identity(); const b = identity();
  const first = await request(alice, 'register', proof(alice, a));
  await request(bob, 'register', proof(bob, b));
  for (let i = 0; i < 7; i++) assert.equal((await request(alice, 'ice-servers', {})).ok, true);
  assert.deepEqual(await request(alice, 'ice-servers', {}), { ok: false, error: 'rate_limited' });
  const accepted = await request(alice, 'register', proof(alice, a));
  assert.equal(accepted.ok, true); assert.deepEqual(accepted.capabilities, { iceServers: 1 });
  assert.equal(accepted.iceServers, undefined);
  const offer = event(bob, 'offer');
  alice.emit('offer', { roomId: a.peerId, targetPeerId: b.peerId, sdp: 'v=0' });
  assert.equal((await offer).fromPeerId, a.peerId);
  at = first.iceServers.refreshAfter;
  const renewed = await request(alice, 'ice-servers', {});
  assert.equal(renewed.ok, true); assert.ok(renewed.iceServers.expiresAt > first.iceServers.expiresAt);
});

test('old client ignoring enabled ACK additions still routes calls', async (t) => {
  const f = await fixture(t); const a = identity(); const b = identity();
  const alice = await f.client(); const bob = await f.client();
  const readyA = event(alice, 'registered'); const readyB = event(bob, 'registered');
  alice.emit('register', proof(alice, a)); bob.emit('register', proof(bob, b));
  await Promise.all([readyA, readyB]);
  const offer = event(bob, 'offer');
  alice.emit('offer', { roomId: a.peerId, targetPeerId: b.peerId, sdp: 'v=0 old client' });
  assert.equal((await offer).sdp, 'v=0 old client');
});

test('real Socket.IO shared-IP and reconnect quotas cannot be reset by fresh sockets', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 4; i++) {
    const socket = await f.client(); const who = identity();
    assert.ok((await request(socket, 'register', proof(socket, who))).iceServers);
    for (let j = 0; j < 7; j++) assert.equal((await request(socket, 'ice-servers', {})).ok, true);
    if (i === 0) {
      const disconnected = event(f.server.peers.get(who.peerId).socket, 'disconnect');
      socket.close(); await disconnected;
      const replacement = await f.client();
      const ack = await request(replacement, 'register', proof(replacement, who));
      assert.equal(ack.ok, true); assert.equal(ack.iceServers, undefined);
      assert.equal((await request(replacement, 'ice-servers', {})).error, 'rate_limited');
    }
  }
  const fifth = await f.client(); const who = identity();
  const ack = await request(fifth, 'register', proof(fifth, who));
  assert.equal(ack.ok, true); assert.equal(ack.iceServers, undefined);
  assert.equal((await request(fifth, 'ice-servers', {})).error, 'rate_limited');
});
