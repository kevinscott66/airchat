'use strict';

const crypto = require('node:crypto');
const net = require('node:net');
const { isPeerId } = require('./wire');

const WINDOW_MS = 60_000;
const MAX_ENTRIES = 1024;
const LIMITS = { socket: 8, ip: 32, peer: 8 };

// Configuration is operator supplied, never taken from an event payload.
function validTurnUrl(value) {
  if (typeof value !== 'string' || value.length > 300) return false;
  const match = /^(turn|turns):([a-z0-9.-]+|\[[a-fA-F0-9:]+\]):([0-9]{1,5})(?:\?transport=(udp|tcp))?$/.exec(value);
  if (!match || Number(match[3]) < 1 || Number(match[3]) > 65535) return false;
  if (match[1] === 'turns' && match[4] && match[4] !== 'tcp') return false;
  const host = match[2].replace(/^\[|\]$/g, '');
  // Use an explicit public DNS name (also required for the TLS certificate).
  // Literal IPs and internal names are deliberately outside this feature's contract.
  return !net.isIP(host) && host.length <= 253 && host.includes('.')
    && host.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
    && !/(?:^|\.)(?:localhost|local|internal|test|invalid|example)$/.test(host);
}

function readTurnConfig(env) {
  if (env.TURN_ENABLED === undefined || env.TURN_ENABLED === '' || env.TURN_ENABLED === '0') return null;
  if (env.TURN_ENABLED !== '1') throw new Error('invalid_turn_config');
  const secret = env.TURN_SHARED_SECRET;
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43,256}$/.test(secret)
    || Buffer.from(secret, 'base64url').length < 32
    || Buffer.from(secret, 'base64url').toString('base64url') !== secret) throw new Error('invalid_turn_config');
  let urls;
  if (typeof env.TURN_URLS_JSON !== 'string' || env.TURN_URLS_JSON.length > 1300) throw new Error('invalid_turn_config');
  try { urls = JSON.parse(env.TURN_URLS_JSON); } catch { throw new Error('invalid_turn_config'); }
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > 4
    || !urls.every(validTurnUrl) || new Set(urls).size !== urls.length) throw new Error('invalid_turn_config');
  const rawTtl = env.TURN_TTL_SECONDS ?? '3600';
  if (!/^[0-9]{3,5}$/.test(rawTtl)) throw new Error('invalid_turn_config');
  const ttlSeconds = Number(rawTtl);
  if (ttlSeconds < 600 || ttlSeconds > 86400) throw new Error('invalid_turn_config');
  return { secret, urls, ttlSeconds };
}

/** No timers, HTTP calls, dependencies or log output containing credentials. */
function createTurnCredentials({ env = process.env, now = Date.now, log = () => {} } = {}) {
  let config;
  try { config = readTurnConfig(env); } catch {
    // Misconfiguration degrades only optional relay support, never signaling.
    log('turn_disabled', { reason: 'invalid_turn_config' });
  }
  if (!config) return { enabled: false };

  const ipBuckets = new Map();
  const peerBuckets = new Map();
  const cache = new Map();
  function prune(map, at, expires) {
    for (const [key, value] of map) if (expires(value) <= at) map.delete(key);
  }
  function getLease(peerId, address, socketState) {
    if (!isPeerId(peerId) || typeof address !== 'string' || address.length > 128
      || !socketState || typeof socketState !== 'object') return { ok: false, error: 'not_registered' };
    const at = now();
    const peer = crypto.createHmac('sha256', config.secret).update(peerId).digest('hex').slice(0, 32);
    prune(ipBuckets, at, (b) => b.until);
    prune(peerBuckets, at, (b) => b.until);
    prune(cache, at, (entry) => entry.refreshAfter);
    const socketBucket = socketState.turnBucket?.until > at ? socketState.turnBucket : { until: at + WINDOW_MS, count: 0 };
    const ipBucket = ipBuckets.get(address) ?? { until: at + WINDOW_MS, count: 0 };
    const peerBucket = peerBuckets.get(peer) ?? { until: at + WINDOW_MS, count: 0 };
    if (socketBucket.count >= LIMITS.socket || ipBucket.count >= LIMITS.ip || peerBucket.count >= LIMITS.peer
      || (!ipBuckets.has(address) && ipBuckets.size >= MAX_ENTRIES)
      || (!peerBuckets.has(peer) && peerBuckets.size >= MAX_ENTRIES)) return { ok: false, error: 'rate_limited' };
    socketBucket.count += 1; ipBucket.count += 1; peerBucket.count += 1;
    socketState.turnBucket = socketBucket;
    ipBuckets.set(address, ipBucket); peerBuckets.set(peer, peerBucket);
    let lease = cache.get(peer);
    if (!lease) {
      if (cache.size >= MAX_ENTRIES) return { ok: false, error: 'turn_unavailable' };
      const expiry = Math.floor(at / 1000) + config.ttlSeconds;
      const username = `${expiry}:${peer}`;
      // Coturn TURN REST uses HMAC-SHA1 over the expiring username, with the
      // shared secret's literal text as key (not its base64-decoded bytes).
      const credential = crypto.createHmac('sha1', config.secret).update(username).digest('base64');
      lease = {
        servers: config.urls.map((urls) => ({ urls, username, credential })),
        expiresAt: expiry * 1000,
        refreshAfter: (expiry - Math.min(300, Math.floor(config.ttlSeconds / 2))) * 1000,
      };
      cache.set(peer, lease);
    }
    return { ok: true, iceServers: lease };
  }
  return { enabled: true, getLease };
}

module.exports = { createTurnCredentials, readTurnConfig, validTurnUrl };
