#!/usr/bin/env node
/**
 * Read-only operator CLI for dsh-profile-bridge shared state.
 * Profile mutations happen only inside the DSH plugin through official pluginManager.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { APP_VERSION } from '../src/service.js';

const args = process.argv.slice(2);
const command = args[0] ?? 'status';
const home = process.env.DSH_HOME || join(homedir(), '.dsh');
const root = process.env.DSH_PLUGIN_SYNC_DIR || join(home, 'plugin-sync');
const json = args.includes('--json');

async function readJson(file, fallback = null) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
}

function print(value) {
  if (json) { console.log(JSON.stringify(value, null, 2)); return; }
  console.log(`dsh-profile-bridge ${APP_VERSION}`);
  console.log(`shared state: ${value.rootDir}`);
  console.log(`policy: revision ${value.policy?.revision ?? '?'}, autoSync=${value.policy?.autoSync ?? false}, syncEnablement=${value.policy?.syncEnablement ?? false}`);
  for (const [name, peer] of Object.entries(value.peers ?? {})) {
    console.log(`  ${name}: ${peer.online ? 'online' : 'offline'}${peer.pluginVersion ? `, bridge ${peer.pluginVersion}` : ''}, ${peer.bundleCount ?? 0} plugins${peer.heartbeatAt ? `, heartbeat ${peer.heartbeatAt}` : ''}`);
  }
  console.log(`baseline entries: ${value.baselineEntries ?? 0}; jobs: ${value.jobs?.length ?? 0}`);
  for (const job of value.jobs ?? []) console.log(`  ${job.jobId} ${job.originProfile}→${job.targetProfile} ${job.status} (${job.opCount} ops)`);
}

async function snapshot() {
  const rootInfo = await readJson(join(root, 'root.json'));
  const policy = await readJson(join(root, 'policy.json'));
  const baseline = await readJson(join(root, 'baseline.json'));
  const peers = {};
  let names = [];
  try { names = (await readdir(join(root, 'peers'), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name); } catch { /* absent */ }
  const now = Date.now();
  for (const name of names) {
    const state = await readJson(join(root, 'peers', name, 'state.json'));
    if (!state) continue;
    const at = Date.parse(state.heartbeatAt ?? '');
    peers[name] = { online: Number.isFinite(at) && now - at <= 12000, pluginVersion: state.pluginVersion ?? null, bundleCount: state.bundleCount ?? state.bundles?.length ?? 0, heartbeatAt: state.heartbeatAt ?? null };
  }
  const jobs = [];
  let jobDirs = [];
  try { jobDirs = (await readdir(join(root, 'jobs'), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name); } catch { /* absent */ }
  for (const id of jobDirs) {
    const request = await readJson(join(root, 'jobs', id, 'request.json'));
    if (!request) continue;
    const result = await readJson(join(root, 'jobs', id, 'result.json'));
    jobs.push({ jobId: id, originProfile: request.originProfile, targetProfile: request.targetProfile, opCount: request.ops?.length ?? 0, status: result?.status ?? 'pending', createdAt: request.createdAt });
  }
  jobs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { ok: Boolean(rootInfo), rootDir: root, rootId: rootInfo?.rootId ?? null, policy, peers, baselineEntries: Object.keys(baseline?.entries ?? {}).length, jobs: jobs.slice(0, 12) };
}

if (command === 'version' || command === '--version' || command === '-v') {
  console.log(APP_VERSION);
} else if (command === 'status') {
  print(await snapshot());
} else if (command === 'doctor') {
  const value = await snapshot();
  const checks = [];
  checks.push({ id: 'shared-root', ok: value.ok, message: value.ok ? `Shared state initialized (${root})` : `Shared state not found at ${root}. Open DSH Web or Desktop with the plugin installed once.` });
  checks.push({ id: 'policy', ok: Boolean(value.policy), message: value.policy ? `Policy revision ${value.policy.revision}` : 'Policy has not been created yet.' });
  for (const name of ['web', 'desktop']) {
    const peer = value.peers[name];
    checks.push({ id: `peer-${name}`, ok: Boolean(peer?.online), level: peer?.online ? 'ok' : 'warn', message: peer ? `${name} ${peer.online ? 'online' : 'offline'}${peer.pluginVersion ? `, bridge ${peer.pluginVersion}` : ''}` : `${name} has not published a heartbeat. Install the same bridge version there.` });
  }
  const stuck = value.jobs.filter((j) => j.status === 'needs-manual-repair');
  checks.push({ id: 'jobs', ok: stuck.length === 0, level: stuck.length ? 'warn' : 'ok', message: stuck.length ? `${stuck.length} job(s) need manual repair` : 'No jobs need manual repair' });
  if (json) console.log(JSON.stringify({ ok: checks.every((c) => c.ok || c.level === 'warn'), checks }, null, 2));
  else for (const check of checks) console.log(`${check.ok ? '✓' : check.level === 'warn' ? '!' : '✗'} ${check.id}: ${check.message}`);
} else {
  console.log('Usage: dsh-profile-bridge <status|doctor|version> [--json]');
  process.exitCode = command === 'help' || command === '--help' ? 0 : 1;
}
