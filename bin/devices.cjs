#!/usr/bin/env node
// Device tokens are generated locally and written only to a new private file.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
require('../lib/env').loadEnv();
const { getPool } = require('../lib/db');
const { hashToken } = require('../lib/auth');
const { TELEMETRY_SCHEMA, validDeviceId } = require('../lib/device-telemetry');

async function main() {
  const ingestUrl = new URL(process.env.FLUCTOR_INGEST_URL || 'https://mercuril-production.up.railway.app/api/v1/readings');
  if (ingestUrl.protocol !== 'https:' || ingestUrl.pathname !== '/api/v1/readings' ||
      ingestUrl.username || ingestUrl.password || ingestUrl.search || ingestUrl.hash) {
    throw new Error('FLUCTOR_INGEST_URL must be an HTTPS URL ending exactly in /api/v1/readings');
  }
  const [action, deviceId, ...args] = process.argv.slice(2);
  const flags = {};
  for (let index = 0; index < args.length; index += 2) {
    if (!['--out', '--site'].includes(args[index]) || !args[index + 1]) throw new Error('Invalid option');
    flags[args[index]] = args[index + 1];
  }
  if (!['create', 'rotate', 'revoke', 'list'].includes(action) || (action !== 'list' && !validDeviceId(deviceId))) {
    throw new Error('Usage: node bin/devices.cjs create|rotate DEVICE --out /private/new-file.json [--site "Site name"]\n       node bin/devices.cjs revoke DEVICE\n       node bin/devices.cjs list');
  }
  let target, token;
  if (['create', 'rotate'].includes(action)) {
    const output = flags['--out'];
    if (!output || !path.isAbsolute(output)) throw new Error('--out must be an absolute private path outside the repository');
    target = path.join(fs.realpathSync(path.dirname(output)), path.basename(output));
    const repo = fs.realpathSync(path.join(__dirname, '..'));
    if (target === repo || target.startsWith(repo + path.sep)) throw new Error('Credential files must stay outside the public repository');
    token = crypto.randomBytes(32).toString('base64url');
    const fd = fs.openSync(target, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ device_id: deviceId,
        url: ingestUrl.toString(), token }, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }
  const pool = getPool();
  try {
    await pool.query(TELEMETRY_SCHEMA);
    if (action === 'list') {
      const { rows } = await pool.query(`SELECT device_id,site_name,(token_hash IS NOT NULL) AS token_active,
        last_received_at,settings,settings_version FROM fluctor_devices ORDER BY device_id`);
      console.log(JSON.stringify(rows, null, 2));
      return;
    }
    let result;
    if (action === 'create') {
      result = await pool.query('INSERT INTO fluctor_devices(device_id,token_hash,site_name) VALUES ($1,$2,$3)',
        [deviceId, hashToken(token), flags['--site'] || deviceId]);
    } else if (action === 'rotate') {
      result = await pool.query('UPDATE fluctor_devices SET token_hash=$2,updated_at=now() WHERE device_id=$1', [deviceId, hashToken(token)]);
    } else {
      result = await pool.query('UPDATE fluctor_devices SET token_hash=NULL,updated_at=now() WHERE device_id=$1', [deviceId]);
    }
    if (result.rowCount !== 1) throw new Error('Device not found');
    console.log(`Device ${deviceId} ${action} completed.${target ? ` Credential saved privately to ${target}` : ''}`);
  } catch {
    // Keep the private file on an uncertain database result so a successfully
    // committed rotation cannot strand the unit. Never print token material.
    throw new Error(`Device update failed or could not be confirmed.${target ? ` Retained private credential at ${target}.` : ''}`);
  } finally { await pool.end(); }
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
