#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHmac } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const core = require('./verification-admin-core');
function options(argv) {
  const values = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--config','--username','--public-key','--role','--platform','--handle'].includes(argv[i]) || !argv[i+1] || argv[i+1].startsWith('--')) throw new Error('invalid_arguments');
    if (values[argv[i]]) throw new Error('duplicate_argument');
    values[argv[i]] = argv[i+1];
  }
  return values;
}
function privateFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o077) !== 0) throw new Error('unsafe_private_file');
}
function main() {
  if (!process.getuid || process.getuid() !== 0) throw new Error('administrator_required');
  process.umask(0o077);
  const action = process.argv[2];
  if (!['issue','revoke','list','refresh','attest-link','revoke-link'].includes(action)) throw new Error('expected_issue_revoke_list_refresh');
  const opts = options(process.argv.slice(3));
  if (process.env.AIRCHAT_VERIFICATION_LOCKED !== '1') {
    const lockDir = '/run/airchat-verification';
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(lockDir);
    if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o077) !== 0) throw new Error('unsafe_lock_directory');
    const child = spawnSync('flock', ['-w','10',path.join(lockDir, 'admin.lock'),process.execPath,__filename,...process.argv.slice(2)], { env: { ...process.env, AIRCHAT_VERIFICATION_LOCKED: '1' }, stdio: 'inherit' });
    if (child.error) throw new Error('lock_unavailable');
    process.exitCode = child.status ?? 1; return;
  }
  const configFile = opts['--config'] || '/etc/airchat-verification/config.json';
  privateFile(configFile);
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  for (const key of ['databaseFile','keyFile','policyFile','publicFile','auditFile']) if (typeof config[key] !== 'string' || !path.isAbsolute(config[key])) throw new Error('invalid_config');
  const secretDir = path.dirname(config.policyFile);
  if (fs.statSync(secretDir).uid !== 0 || (fs.statSync(secretDir).mode & 0o077) !== 0) throw new Error('unsafe_policy_directory');
  const publicDir = path.dirname(config.publicFile);
  if (fs.statSync(publicDir).uid !== 0 || (fs.statSync(publicDir).mode & 0o022) !== 0) throw new Error('unsafe_public_directory');
  if (fs.existsSync(config.policyFile)) privateFile(config.policyFile);
  const policy = core.readPolicy(config.policyFile);
  if (action === 'list') { console.log(JSON.stringify({ entries: Object.values(policy.entries).map(({ publicKeyB64, username, role, active }) => ({ publicKeyB64, username, role, active })) })); return; }
  const db = new DatabaseSync(config.databaseFile, { readOnly: true });
  try {
    const pepper = config.usernamePepperFile ? (privateFile(config.usernamePepperFile), fs.readFileSync(config.usernamePepperFile)) : Buffer.from(db.prepare('SELECT value FROM sync_meta WHERE key=?').get('username_pepper')?.value || '', 'hex');
    if (!pepper.length) throw new Error('username_pepper_unavailable');
    function resolve(handle) {
      const key = createHmac('sha256', pepper).update(handle).digest('base64url');
      const row = db.prepare('SELECT u.account_id,u.profile_id,u.profile_public_key,u.subject_kind,u.subject_id FROM sync_usernames u JOIN sync_accounts a ON a.account_id=u.account_id WHERE u.username_key=?').get(key);
      return row ? { accountId: row.account_id, profileId: row.profile_id, publicKeyB64: row.profile_public_key, subjectKind: row.subject_kind, subjectId: row.subject_id } : null;
    }
    const now = Date.now();
    if (action === 'issue') core.approve(policy, { publicKeyB64: opts['--public-key'], username: opts['--username'], role: opts['--role'] || 'official' }, resolve, now);
    if (action === 'revoke') core.revoke(policy, opts['--public-key'], now);
    if (action === 'attest-link') core.attestLink(policy, { publicKeyB64: opts['--public-key'], username: opts['--username'], platform: opts['--platform'], handle: opts['--handle'] }, resolve, now);
    if (action === 'revoke-link') core.revokeLink(policy, opts['--public-key'], opts['--platform'], now);
    const issuer = core.loadIssuer(config.keyFile);
    const index = core.makeIndex(policy, resolve, issuer, now);
    // Record intent durably before publishing public authority. A failed publish cannot invent approval.
    core.audit(config.auditFile, { at: now, action, actorUid: process.getuid(), key: opts['--public-key'] || null, username: opts['--username'] || null, platform: opts['--platform'] || null, handle: opts['--handle'] || null });
    core.atomicJson(config.policyFile, policy, 0o600);
    core.atomicJson(config.publicFile, index, 0o644);
    console.log(JSON.stringify({ ok: true, action, active: Object.values(policy.entries).filter((row) => row.active).length }));
  } finally { db.close(); }
}
if (require.main === module) { try { main(); } catch (error) { console.error(error.message || 'verification_admin_failed'); process.exitCode = 1; } }
module.exports = { options, main };
