import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProfileBridgeService, BridgeError, APP_VERSION, detectProfileDir } from '../src/service.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseInstallSpec(spec) {
  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/');
    const at = spec.indexOf('@', slash + 1);
    return { name: spec.slice(0, at), version: spec.slice(at + 1) };
  }
  const at = spec.lastIndexOf('@');
  if (at > 0) return { name: spec.slice(0, at), version: spec.slice(at + 1) };
  return { name: spec, version: '0.0.0' };
}

class FakeManager {
  constructor(initial = []) {
    this.bundles = new Map(initial.map((item) => [item.name, { source: `^${item.version}`, enabled: true, installed: true, ...item }]));
    this.calls = [];
    this.failInstall = () => false;
    this.failRemove = () => false;
    this.failUpdate = () => false;
  }

  async listBundles() {
    return [...this.bundles.values()].map((item) => ({ ...item }));
  }

  async installBundle(spec, options = {}) {
    this.calls.push(['installBundle', spec, options]);
    if (this.failInstall(spec)) return { application: 'failed', error: { code: 'E_TEST_INSTALL', message: `Injected install failure for ${spec}` } };
    const { name, version } = parseInstallSpec(spec);
    if (this.bundles.has(name)) return { application: 'failed', error: { code: 'already-installed', message: `${name} is already installed` } };
    this.bundles.set(name, { name, version, source: spec, enabled: options.enabled !== false, installed: true });
    return { application: 'applied', stage: 'enable', target: name, version };
  }

  async updateBundle(name, version, options = {}) {
    this.calls.push(['updateBundle', name, version, options]);
    if (this.failUpdate(name)) return { application: 'failed', error: { code: 'E_TEST_UPDATE', message: `Injected update failure for ${name}` } };
    const current = this.bundles.get(name);
    if (!current) return { application: 'failed', error: { code: 'unknown-bundle', message: `${name} is missing` } };
    this.bundles.set(name, { ...current, version, source: `${name}@${version}` });
    return { application: 'applied', stage: 'enable', target: name, version };
  }

  async removeBundle(name) {
    this.calls.push(['removeBundle', name]);
    if (this.failRemove(name)) return { application: 'failed', error: { code: 'E_TEST_REMOVE', message: `Injected remove failure for ${name}` } };
    if (!this.bundles.has(name)) return { application: 'failed', error: { code: 'unknown-bundle', message: `${name} is missing` } };
    this.bundles.delete(name);
    return { application: 'applied', stage: 'remove', target: name };
  }

  async setBundleEnabled(name, enabled) {
    this.calls.push(['setBundleEnabled', name, enabled]);
    const current = this.bundles.get(name);
    if (!current) return { application: 'failed', error: { code: 'unknown-bundle', message: `${name} is missing` } };
    this.bundles.set(name, { ...current, enabled });
    return { application: 'applied', stage: 'enable', target: name };
  }
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'dpb-test-'));
  t.after(async () => { await rm(home, { recursive: true, force: true }); });
  const webDir = join(home, 'profiles', 'web');
  const desktopDir = join(home, 'profiles', 'desktop');
  for (const dir of [webDir, desktopDir]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), '{"name":"fixture"}\n');
    await writeFile(join(dir, 'cordis.patch.yml'), '[]\n');
  }
  const rootDir = join(home, 'plugin-sync');
  const webManager = new FakeManager([
    { name: 'shared-a', version: '1.0.0' },
    { name: APP_VERSION && 'dsh-profile-bridge', version: APP_VERSION },
  ]);
  const desktopManager = new FakeManager([
    { name: 'desktop-b', version: '2.0.0' },
    { name: 'dsh-profile-bridge', version: APP_VERSION },
  ]);
  const options = { rootDir, homeDir: home, workerEnabled: false, autoWorker: false, pollMs: 30, applyWaitMs: 3000, stateTtlMs: 15000 };
  const web = new ProfileBridgeService({ ...options, manager: webManager, profileName: 'web', profileDir: webDir });
  const desktop = new ProfileBridgeService({ ...options, manager: desktopManager, profileName: 'desktop', profileDir: desktopDir });
  await web.init();
  await desktop.init();
  await desktop.publishState();
  return { home, rootDir, web, desktop, webManager, desktopManager, webDir, desktopDir };
}

async function processPeerUntil(service, condition, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await service.processPendingJobs();
    if (await condition()) return true;
    await delay(25);
  }
  return false;
}

test('manual bidirectional workflow: install, baseline, add from desktop, removal tombstone, no echo', async (t) => {
  const f = await fixture(t);
  const first = await f.web.generatePlan({ direction: 'bidirectional' });
  assert.equal(first.items.length, 2);
  const toDesktop = first.items.find((i) => i.name === 'shared-a');
  const toWeb = first.items.find((i) => i.name === 'desktop-b');
  assert.equal(toDesktop.selectedByDefault, true);
  assert.equal(toWeb.selectedByDefault, false);

  // Default selection applies only the safe Web -> Desktop addition. Peer processes its durable job.
  const applying = f.web.applyPlan(first.planId, { waitMs: 2500 });
  const processed = await processPeerUntil(f.desktop, async () => f.desktopManager.bundles.has('shared-a'));
  assert.equal(processed, true);
  const coord1 = await applying;
  assert.equal(coord1.status, 'succeeded');
  assert.equal(f.desktopManager.bundles.get('shared-a').version, '1.0.0');
  assert.equal(f.webManager.bundles.has('desktop-b'), false);
  let baseline = await f.web.readBaseline();
  assert.equal(baseline.entries['shared-a'].state, 'present');
  assert.equal(baseline.entries['desktop-b'], undefined);
  assert.ok(coord1.jobs[0].jobId);
  assert.equal((await f.web.listJobs()).find((j) => j.jobId === coord1.jobs[0].jobId).status, 'success');

  // Re-planning after baseline shows no echo and only the remaining Desktop-only addition.
  const second = await f.web.generatePlan({ direction: 'bidirectional' });
  assert.equal(second.items.length, 1);
  assert.equal(second.items[0].name, 'desktop-b');
  const coord2 = await f.web.applyPlan(second.planId, { itemIds: [second.items[0].id] });
  assert.equal(coord2.status, 'succeeded');
  assert.equal(f.webManager.bundles.get('desktop-b').version, '2.0.0');

  // Desktop user uninstalls a previously synced package. Removal is proposed but never default-selected.
  await f.desktopManager.removeBundle('shared-a');
  await f.desktop.publishState();
  const third = await f.web.generatePlan({ direction: 'bidirectional' });
  const removal = third.items.find((i) => i.name === 'shared-a');
  assert.equal(removal.action, 'remove');
  assert.equal(removal.target, 'web');
  assert.equal(removal.selectedByDefault, false);
  assert.equal(removal.autoEligible, false);
  // Applying default selection does nothing for the unchecked removal.
  const noop = await f.web.applyPlan(third.planId, { itemIds: [] });
  assert.equal(noop.status, 'succeeded');
  assert.equal(f.webManager.bundles.has('shared-a'), true);
  // Explicit confirmation applies it and records an absence tombstone.
  const fresh = await f.web.generatePlan({ direction: 'bidirectional' });
  const freshRemoval = fresh.items.find((i) => i.name === 'shared-a');
  const coord3 = await f.web.applyPlan(fresh.planId, { itemIds: [freshRemoval.id] });
  assert.equal(coord3.status, 'succeeded');
  assert.equal(f.webManager.bundles.has('shared-a'), false);
  baseline = await f.web.readBaseline();
  assert.equal(baseline.entries['shared-a'].state, 'absent');
  const stable = await f.web.generatePlan({ direction: 'bidirectional' });
  assert.equal(stable.items.some((i) => i.name === 'shared-a'), false);
});

test('stale preview is rejected after either profile changes', async (t) => {
  const f = await fixture(t);
  const plan = await f.web.generatePlan({ direction: 'bidirectional' });
  f.webManager.bundles.set('new-local', { name: 'new-local', version: '1.0.0', source: '^1.0.0', enabled: true, installed: true });
  await assert.rejects(() => f.web.applyPlan(plan.planId, { itemIds: [] }), (error) => error instanceof BridgeError && error.code === 'STALE_PLAN');
});

test('failed local batch rolls back completed operations in reverse order', async (t) => {
  const f = await fixture(t);
  await f.desktopManager.installBundle('rollback-a@1.0.0');
  await f.desktopManager.installBundle('rollback-b@1.0.0');
  await f.desktop.publishState();
  const plan = await f.web.generatePlan({ direction: 'desktop-to-web' });
  const ids = plan.items.filter((i) => ['rollback-a', 'rollback-b'].includes(i.name)).map((i) => i.id);
  assert.equal(ids.length, 2);
  f.webManager.failInstall = (spec) => spec.startsWith('rollback-b@');
  const coord = await f.web.applyPlan(plan.planId, { itemIds: ids });
  assert.equal(coord.status, 'failed');
  assert.equal(coord.error.code, 'E_TEST_INSTALL');
  assert.equal(f.webManager.bundles.has('rollback-a'), false, 'first successful install must be rolled back');
  assert.equal(f.webManager.bundles.has('rollback-b'), false);
  const job = await f.web.readJobResult(coord.jobs[0].jobId);
  assert.equal(job.status, 'rolled-back');
  assert.equal(job.rollback.ok, true);
  assert.ok(job.backup.files.includes('package.json'));
  const backupText = await readFile(join(job.backup.path, 'package.json'), 'utf8');
  assert.match(backupText, /fixture/);
});

test('failed remote install rolls itself back and never advances the baseline', async (t) => {
  const f = await fixture(t);
  await f.webManager.installBundle('remote-fail@1.0.0');
  await f.web.publishState();
  f.desktopManager.failInstall = (spec) => spec.startsWith('remote-fail@');
  const plan = await f.web.generatePlan({ direction: 'web-to-desktop' });
  const item = plan.items.find((i) => i.name === 'remote-fail');
  assert.ok(item);
  const applying = f.web.applyPlan(plan.planId, { itemIds: [item.id], waitMs: 2500 });
  // Wait for the peer to process the remote job, then let the origin finalize.
  const processed = await processPeerUntil(f.desktop, async () => {
    try {
      const pointer = JSON.parse(await readFile(join(f.rootDir, 'coordinators', 'latest-web.json'), 'utf8'));
      const current = JSON.parse(await readFile(join(f.rootDir, 'coordinators', `${pointer.coordId}.json`), 'utf8'));
      return Boolean(current.jobs?.[0]?.jobId && await f.desktop.readJobResult(current.jobs[0].jobId));
    } catch { return false; }
  });
  assert.equal(processed, true);
  const coord = await applying;
  assert.equal(coord.status, 'failed');
  assert.equal(coord.error.code, 'E_TEST_INSTALL');
  assert.equal(f.desktopManager.bundles.has('remote-fail'), false);
  const baseline = await f.web.readBaseline();
  assert.equal(baseline.entries['remote-fail'], undefined);
});

test('successful batch can be explicitly rolled back on both sides', async (t) => {
  const f = await fixture(t);
  const plan = await f.web.generatePlan({ direction: 'bidirectional' });
  const item = plan.items.find((i) => i.name === 'shared-a');
  const applying = f.web.applyPlan(plan.planId, { itemIds: [item.id], waitMs: 2500 });
  await processPeerUntil(f.desktop, async () => f.desktopManager.bundles.has('shared-a'));
  const coord = await applying;
  assert.equal(coord.status, 'succeeded');
  assert.equal(f.desktopManager.bundles.has('shared-a'), true);
  const rbPromise = f.web.rollbackLast({ waitMs: 2500 });
  const removed = await processPeerUntil(f.desktop, async () => !f.desktopManager.bundles.has('shared-a'));
  assert.equal(removed, true);
  const rb = await rbPromise;
  assert.equal(rb.status, 'succeeded');
  assert.equal(f.webManager.bundles.has('shared-a'), true);
  assert.equal(f.desktopManager.bundles.has('shared-a'), false);
});

test('offline peer keeps jobs durable without partially mutating the local profile', async (t) => {
  const f = await fixture(t);
  const plan = await f.web.generatePlan({ direction: 'bidirectional' });
  // Desktop has not heartbeated for longer than the TTL.
  const old = new Date(Date.now() - 60_000).toISOString();
  const stateFile = join(f.rootDir, 'peers', 'desktop', 'state.json');
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  state.heartbeatAt = old;
  await writeFile(stateFile, JSON.stringify(state));
  const coord = await f.web.applyPlan(plan.planId, { waitMs: 50 });
  assert.equal(coord.status, 'blocked');
  assert.equal(coord.reason, 'peer-offline');
  assert.equal(coord.jobs.length, 0);
  assert.equal(f.desktopManager.bundles.has('shared-a'), false);
});

test('policy updates are revisioned and invalid patches are rejected', async (t) => {
  const f = await fixture(t);
  const before = await f.web.readPolicy();
  const after = await f.web.updatePolicy({ syncEnablement: true, shared: ['shared-a'] });
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.syncEnablement, true);
  assert.deepEqual(after.shared, ['shared-a']);
  await assert.rejects(() => f.web.updatePolicy({ autoSync: 'yes' }), (error) => error instanceof BridgeError && error.code === 'INVALID_POLICY');
  const doctor = await f.web.doctor();
  assert.equal(doctor.ok, true);
  assert.ok(doctor.checks.some((c) => c.id === 'self-protected' && c.ok));
});

test('pending remote jobs settle after the peer reconnects and processes its queue', async (t) => {
  const f = await fixture(t);
  const plan = await f.web.generatePlan({ direction: 'bidirectional' });
  const item = plan.items.find((i) => i.name === 'shared-a');
  const pending = await f.web.applyPlan(plan.planId, { itemIds: [item.id], waitMs: 0 });
  assert.equal(pending.status, 'pending');
  assert.equal(pending.jobs.length, 1);
  assert.equal(f.desktopManager.bundles.has('shared-a'), false);
  await f.desktop.processPendingJobs();
  assert.equal(f.desktopManager.bundles.has('shared-a'), true);
  await f.web.settleOwnCoordinators();
  const settled = await f.web.readCoordinator(pending.coordId);
  assert.equal(settled.status, 'succeeded');
  const baseline = await f.web.readBaseline();
  assert.equal(baseline.entries['shared-a']?.state, 'present');
});

test('auto sync only applies explicitly shared packages and ignores removals', async (t) => {
  const f = await fixture(t);
  await f.web.updatePolicy({ autoSync: true, shared: ['shared-a'] });
  // Make shared-a a previously synced package that Desktop later removed.
  await f.web.applyPlan((await f.web.generatePlan({ direction: 'bidirectional' })).planId, { itemIds: [(await f.web.generatePlan({ direction: 'bidirectional' })).items.find((i) => i.name === 'shared-a').id], waitMs: 0 });
  // The apply above may already be pending; process peer then settle.
  await f.desktop.processPendingJobs();
  await f.web.settleOwnCoordinators();
  let baseline = await f.web.readBaseline();
  assert.equal(baseline.entries['shared-a']?.state, 'present');
  await f.desktopManager.removeBundle('shared-a');
  await f.desktop.publishState();
  // A new explicitly shared package installed on Web is auto-installed on Desktop.
  await f.webManager.installBundle('shared-b@1.2.3');
  await f.web.updatePolicy({ shared: ['shared-a', 'shared-b'] });
  await f.web.publishState();
  await f.web.autoTick();
  const pointer = JSON.parse(await readFile(join(f.rootDir, 'coordinators', 'latest-web.json'), 'utf8'));
  const coord = await f.web.readCoordinator(pointer.coordId);
  assert.ok(coord.jobs.some((j) => j.target === 'desktop'));
  await f.desktop.processPendingJobs();
  await f.web.settleOwnCoordinators();
  assert.equal(f.desktopManager.bundles.get('shared-b')?.version, '1.2.3');
  // Unknown Desktop-only package is not auto-installed on Web.
  assert.equal(f.webManager.bundles.has('desktop-b'), false);
  // Removal of the baseline-tracked shared-a is never auto-applied to Web.
  assert.equal(f.webManager.bundles.has('shared-a'), true);
});

test('desktop argv is recognized as the desktop profile even without DSH_PROFILE env', () => {
  const detected = detectProfileDir(['DeepSeek Harness.exe', '--expose-internals', 'host/index.js', 'app.asar/dsh', 'C:\\Users\\demo\\.dsh\\profiles\\desktop', 'runtime']);
  assert.deepEqual(detected, { profileName: 'desktop', profileDir: 'C:\\Users\\demo\\.dsh\\profiles\\desktop' });
  assert.equal(detectProfileDir(['node', 'bin.js', 'web']), null);
  const service = new ProfileBridgeService({ manager: new FakeManager(), argv: ['exe', 'host', 'dsh', 'C:\\Users\\demo\\.dsh\\profiles\\desktop'], homeDir: 'C:\\Users\\demo\\.dsh', workerEnabled: false, autoWorker: false });
  assert.equal(service.profileName, 'desktop');
  assert.equal(service.peerProfile, 'web');
});

test('bootstrapPeer installs the bridge into the other profile once and is idempotent', async (t) => {
  const f = await fixture(t);
  const result = await f.web.bootstrapPeer();
  assert.equal(result.ok, true);
  assert.equal(result.peerProfile, 'desktop');
  assert.equal(result.changed, true);
  assert.equal(result.materialized, true);
  const manifest = JSON.parse(await readFile(join(f.desktopDir, 'package.json'), 'utf8'));
  assert.equal(manifest.dependencies['dsh-profile-bridge'], APP_VERSION);
  assert.ok(manifest.dsh.profile.bundles.includes('dsh-profile-bridge'));
  assert.ok(await readFile(join(f.desktopDir, 'node_modules', 'dsh-profile-bridge', 'package.json'), 'utf8'));
  const second = await f.web.bootstrapPeer();
  assert.equal(second.changed, false);
  assert.equal(second.materialized, false);
  assert.equal(second.alreadyInstalled, true);
  const doctor = await f.web.doctor();
  assert.ok(doctor.checks.some((c) => c.id === 'local-inventory'));
});
