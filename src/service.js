/**
 * Durable cross-process sync service.
 *
 * Each installed instance only mutates its own DSH profile, and only through
 * the official pluginManager service. The other peer is reached through
 * immutable request/result files under $DSH_HOME/plugin-sync.
 */

import { mkdir, readdir, readFile, writeFile, rename, rm, stat, copyFile, cp, symlink } from 'node:fs/promises';
import { dirname, join, basename, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  SCHEMA_VERSION, SELF_PACKAGE, PROFILES, LIMITS, DEFAULT_POLICY,
  nowIso, canonicalJson, sha256Hex, shortHash, normalizePolicy, validatePolicyPatch,
  isPackageName, isSafeId, isProtectedName, normalizeBundleEntry, normalizeStateBundles,
  computePlan, planFingerprint, planItemToOperation, nextBaseline, summarizePlan,
  installSpecFor, classifySource, compactObject, redactSpec,
} from './core.js';

export const APP_VERSION = '0.1.0';
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export class BridgeError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, Math.max(0, ms)));
}

async function pathExists(file) {
  try { await stat(file); return true; } catch { return false; }
}

async function readJson(file, fallback = undefined, maxBytes = LIMITS.maxStateBytes) {
  let info;
  try { info = await stat(file); } catch (error) {
    if (error?.code === 'ENOENT') return fallback;
    throw error;
  }
  if (!info.isFile() || info.size > maxBytes) throw new BridgeError('CORRUPT_STATE', `Refusing oversized or non-file state: ${basename(file)}`);
  let text;
  try { text = await readFile(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return fallback;
    throw error;
  }
  try { return JSON.parse(text); } catch { throw new BridgeError('CORRUPT_STATE', `Invalid JSON state: ${basename(file)}`); }
}

async function atomicWriteJson(file, value) {
  await mkdir(dirname(file), { recursive: true });
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(text, 'utf8') > LIMITS.maxStateBytes) throw new BridgeError('STATE_TOO_LARGE', `State exceeds ${LIMITS.maxStateBytes} bytes: ${basename(file)}`);
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 });
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rename(tmp, file);
      return;
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) break;
      await sleep(25 * (attempt + 1));
    }
  }
  await rm(tmp, { force: true }).catch(() => {});
  throw lastError;
}

async function createJsonExclusive(file, value) {
  await mkdir(dirname(file), { recursive: true });
  const text = `${JSON.stringify(value, null, 2)}\n`;
  try {
    await writeFile(file, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return true;
  } catch (error) {
    if (error?.code === 'EEXIST') return false;
    throw error;
  }
}

async function acquireLock(file, owner, ttlMs, clock) {
  await mkdir(dirname(file), { recursive: true });
  const payload = { owner, pid: process.pid, acquiredAt: nowIso(clock), expiresAt: new Date(clock() + ttlMs).toISOString() };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(file, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return payload;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let existing = null;
      try { existing = JSON.parse(await readFile(file, 'utf8')); } catch { /* stale/corrupt lock */ }
      const expires = Date.parse(existing?.expiresAt ?? '');
      let stale = Number.isFinite(expires) && expires <= clock();
      if (!Number.isFinite(expires)) {
        try { const info = await stat(file); stale = info.mtimeMs + ttlMs <= clock(); } catch { stale = true; }
      }
      if (!stale) return null;
      await rm(file, { force: true }).catch(() => {});
    }
  }
  return null;
}

async function renewLock(file, owner, ttlMs, clock) {
  const current = await readJson(file, null, 8192).catch(() => null);
  if (!current || current.owner !== owner) return false;
  await atomicWriteJson(file, { ...current, renewedAt: nowIso(clock), expiresAt: new Date(clock() + ttlMs).toISOString() });
  return true;
}

async function releaseLock(file, owner) {
  try {
    const current = await readJson(file, null, 8192);
    if (current?.owner === owner) await rm(file, { force: true });
  } catch { /* a stale lock expires on its own */ }
}

function errorInfo(error) {
  return compactObject({
    code: typeof error?.code === 'string' ? error.code : 'INTERNAL_ERROR',
    message: String(error?.message ?? error).slice(0, 2000),
    details: error?.details,
  });
}

function managerSucceeded(result) {
  if (result === true) return true;
  if (!result || typeof result !== 'object') return false;
  return result.application === 'applied' || result.application === 'restart-required';
}

function managerSummary(result) {
  if (!result || typeof result !== 'object') return { application: result === true ? 'applied' : 'unknown' };
  return compactObject({
    application: result.application ?? null,
    stage: result.stage ?? null,
    target: result.target ?? null,
    changed: result.changed ?? null,
    warnings: Array.isArray(result.warnings) ? result.warnings.slice(0, 10) : undefined,
    pendingBuilds: Array.isArray(result.pendingBuilds) ? result.pendingBuilds.slice(0, 20) : result.packageResult?.pendingBuilds ?? undefined,
    error: result.error ? { code: result.error.code ?? null, message: String(result.error.message ?? '').slice(0, 600) } : undefined,
  });
}

function summarizeEntry(entry) {
  if (!entry) return null;
  return compactObject({ name: entry.name, version: entry.version ?? null, source: redactSpec(entry.source), sourceType: entry.sourceType ?? classifySource(entry.source).type, enabled: entry.enabled === true });
}

function publicPolicy(policy) {
  return normalizePolicy(policy);
}

/** Desktop's Electron host passes its profile directory in argv and may not export DSH_PROFILE*. */
export function detectProfileDir(argv = process.argv) {
  for (const raw of Array.isArray(argv) ? argv : []) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim().replace(/^"|"$/g, '');
    const match = /(?:^|[\\/])profiles[\\/](web|desktop)[\\/]?$/i.exec(value);
    if (match) return { profileName: match[1].toLowerCase(), profileDir: value };
  }
  return null;
}

export class ProfileBridgeService {
  constructor(options = {}) {
    if (!options.manager) throw new BridgeError('NO_PLUGIN_MANAGER', 'The official pluginManager service is required');
    this.manager = options.manager;
    this.config = options.config ?? {};
    this.clock = options.clock ?? Date.now;
    this.sleep = options.sleep ?? sleep;
    this.logger = options.logger ?? console;
    const envDir = process.env.DSH_PROFILE_DIR;
    const envProfile = process.env.DSH_PROFILE;
    const argvInfo = options.argv !== undefined || options.disableArgvDetection === true ? detectProfileDir(options.argv ?? []) : detectProfileDir(process.argv);
    const explicitDir = options.profileDir ?? this.config.profileDir;
    const chosenDir = explicitDir ?? argvInfo?.profileDir ?? envDir ?? null;
    const derivedHome = chosenDir ? dirname(dirname(resolve(chosenDir))) : join(homedir(), '.dsh');
    this.homeDir = resolve(options.homeDir ?? this.config.homeDir ?? process.env.DSH_HOME ?? derivedHome);
    this.profileDir = resolve(chosenDir ?? join(this.homeDir, 'profiles', options.profileName ?? this.config.profileName ?? envProfile ?? 'web'));
    this.profileName = options.profileName ?? this.config.profileName ?? argvInfo?.profileName ?? (envDir ? basename(envDir) : envProfile) ?? basename(this.profileDir);
    if (!PROFILES.includes(this.profileName)) throw new BridgeError('UNSUPPORTED_PROFILE', `dsh-profile-bridge supports web and desktop profiles, got ${this.profileName}`);
    this.peerProfile = options.peerProfile ?? this.config.peerProfile ?? (this.profileName === 'web' ? 'desktop' : 'web');
    this.rootDir = resolve(options.rootDir ?? this.config.rootDir ?? join(this.homeDir, 'plugin-sync'));
    this.instanceId = randomUUID();
    this.pollMs = Math.max(200, Number(options.pollMs ?? this.config.pollMs ?? 1000));
    this.applyWaitMs = Math.max(0, Number(options.applyWaitMs ?? this.config.applyWaitMs ?? 20000));
    this.stateTtlMs = Math.max(2000, Number(options.stateTtlMs ?? this.config.stateTtlMs ?? 12000));
    this.planTtlMs = Math.max(10000, Number(options.planTtlMs ?? this.config.planTtlMs ?? 10 * 60 * 1000));
    this.leaseTtlMs = Math.max(3000, Number(options.leaseTtlMs ?? this.config.leaseTtlMs ?? 10000));
    this.workerEnabled = options.workerEnabled ?? this.config.workerEnabled ?? true;
    this.autoWorker = options.autoWorker ?? this.config.autoWorker ?? true;
    this.autoBootstrap = options.autoBootstrap ?? this.config.autoBootstrap ?? true;
    this.timer = null;
    this.tickBusy = false;
    this.processing = new Set();
    this.started = false;
    this.lastError = null;
    this.bootstrapEveryMs = Math.max(5000, Number(options.bootstrapEveryMs ?? this.config.bootstrapEveryMs ?? 30000));
    this.lastBootstrapAttempt = 0;
    this.bootstrapResult = null;
  }

  file(...parts) { return join(this.rootDir, ...parts); }
  peerDir(profile = this.profileName) { return this.file('peers', profile); }
  async init() {
    await mkdir(this.rootDir, { recursive: true });
    await mkdir(this.file('peers', this.profileName), { recursive: true });
    const rootFile = this.file('root.json');
    if (!(await pathExists(rootFile))) {
      await createJsonExclusive(rootFile, { schemaVersion: SCHEMA_VERSION, rootId: randomUUID(), createdAt: nowIso(this.clock) });
    }
    const policyFile = this.file('policy.json');
    if (!(await pathExists(policyFile))) {
      await createJsonExclusive(policyFile, { ...DEFAULT_POLICY, revision: 1, updatedAt: nowIso(this.clock) });
    }
  }

  async readPolicy() {
    const raw = await readJson(this.file('policy.json'), null);
    return raw ? publicPolicy(raw) : { ...DEFAULT_POLICY, revision: 1 };
  }

  async readBaseline() {
    const raw = await readJson(this.file('baseline.json'), null);
    if (!raw || typeof raw !== 'object' || typeof raw.entries !== 'object') return { schemaVersion: SCHEMA_VERSION, entries: {}, updatedAt: null };
    return raw;
  }

  async readRemoteState() {
    return readJson(this.file('peers', this.peerProfile, 'state.json'), null);
  }

  async updatePolicy(patch) {
    await this.init();
    const invalid = validatePolicyPatch(patch);
    if (invalid) throw new BridgeError('INVALID_POLICY', invalid);
    const lockFile = this.file('policy.lock');
    const owner = `${this.profileName}:${this.instanceId}:${randomUUID()}`;
    const lock = await acquireLock(lockFile, owner, 10000, this.clock);
    if (!lock) throw new BridgeError('POLICY_BUSY', 'Another process is updating sync policy; retry shortly.');
    try {
      const current = await this.readPolicy();
      const next = normalizePolicy({ ...current, ...patch }, current);
      next.revision = (current.revision ?? 0) + 1;
      next.updatedAt = nowIso(this.clock);
      await atomicWriteJson(this.file('policy.json'), next);
      return next;
    } finally {
      await releaseLock(lockFile, owner);
    }
  }

  /**
   * One-sided bootstrap: materialize this exact bridge package into the peer
   * profile and select its bundle. Only the bridge itself is written here; all
   * later plugin operations still go through each side's official manager.
   * The peer app may need a restart before it loads the newly added package.
   */
  async bootstrapPeer() {
    await this.init();
    const peer = this.peerProfile;
    if (!PROFILES.includes(peer) || peer === this.profileName) throw new BridgeError('INVALID_PEER', 'Peer profile is invalid');
    const profilesRoot = dirname(this.profileDir);
    const peerDir = join(profilesRoot, peer);
    const peerPkgPath = join(peerDir, 'package.json');
    if (!(await pathExists(peerPkgPath))) throw new BridgeError('PEER_PROFILE_NOT_FOUND', `The ${peer} profile does not exist yet. Launch the ${peer} app once, then retry.`);
    let pkg;
    try { pkg = JSON.parse(await readFile(peerPkgPath, 'utf8')); } catch { throw new BridgeError('PEER_MANIFEST_INVALID', `Cannot parse ${peer} profile package.json`); }
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new BridgeError('PEER_MANIFEST_INVALID', `Invalid ${peer} profile package.json`);
    const localPkg = await readJson(join(this.profileDir, 'package.json'), null, LIMITS.maxStateBytes).catch(() => null);
    const sourceSpec = typeof localPkg?.dependencies?.[SELF_PACKAGE] === 'string' ? localPkg.dependencies[SELF_PACKAGE] : APP_VERSION;
    const dependencies = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
    const dsh = pkg.dsh && typeof pkg.dsh === 'object' ? pkg.dsh : {};
    const profile = dsh.profile && typeof dsh.profile === 'object' ? dsh.profile : {};
    const bundles = Array.isArray(profile.bundles) ? profile.bundles : [];
    let changed = false;
    if (typeof dependencies[SELF_PACKAGE] !== 'string') { dependencies[SELF_PACKAGE] = sourceSpec; changed = true; }
    if (!bundles.includes(SELF_PACKAGE)) { bundles.push(SELF_PACKAGE); changed = true; }
    pkg.dependencies = dependencies;
    dsh.profile = { ...profile, bundles };
    pkg.dsh = dsh;
    const targetDir = join(peerDir, 'node_modules', SELF_PACKAGE);
    const targetEntry = join(targetDir, 'index.js');
    let materialized = false;
    let backupId = null;
    if (changed) {
      backupId = `bootstrap-${this.clock()}-${peer}`;
      const backupDir = this.file('backups', backupId, peer);
      await mkdir(backupDir, { recursive: true });
      await copyFile(peerPkgPath, join(backupDir, 'package.json'));
    }
    if (!(await pathExists(targetEntry))) {
      await mkdir(dirname(targetDir), { recursive: true });
      const local = /^(?:link:|file:)(.+)$/i.exec(sourceSpec);
      if (local) {
        const sourceDir = resolve(local[1]);
        if (!(await pathExists(join(sourceDir, 'index.js')))) throw new BridgeError('BOOTSTRAP_SOURCE_MISSING', `Local bridge source is missing: ${sourceDir}`);
        await symlink(sourceDir, targetDir, process.platform === 'win32' ? 'junction' : 'dir');
      } else {
        if (!(await pathExists(join(PACKAGE_ROOT, 'index.js')))) throw new BridgeError('BOOTSTRAP_SOURCE_MISSING', 'Installed bridge package files are missing');
        await cp(PACKAGE_ROOT, targetDir, { recursive: true, force: false, errorOnExist: false, dereference: true, filter: (src) => !/(?:^|[\\/])(?:node_modules|\.git|test)(?:[\\/]|$)/.test(src.slice(PACKAGE_ROOT.length)) });
      }
      materialized = true;
    }
    if (changed) await atomicWriteJson(peerPkgPath, pkg);
    return {
      ok: true, peerProfile: peer, changed, alreadyInstalled: !changed && !materialized,
      materialized, dependencySpec: sourceSpec, backupId,
      restartRequired: true,
      message: changed || materialized ? `${SELF_PACKAGE}@${APP_VERSION} was installed into the ${peer} profile. Restart the ${peer} app once so it starts its bridge heartbeat.` : `${SELF_PACKAGE}@${APP_VERSION} is already present in the ${peer} profile. If ${peer} is still offline, restart that app once.`,
    };
  }

  async listLocalBundles() {
    if (typeof this.manager.listBundles !== 'function') throw new BridgeError('NO_PLUGIN_MANAGER', 'pluginManager.listBundles is unavailable');
    const raw = await this.manager.listBundles();
    if (!Array.isArray(raw)) throw new BridgeError('INVALID_MANAGER_RESPONSE', 'pluginManager.listBundles did not return an array');
    const out = [];
    for (const bundle of raw) {
      if (!bundle || typeof bundle !== 'object') continue;
      if (bundle.installed !== true) continue;
      if (typeof bundle.source !== 'string' || bundle.source.trim() === '') continue;
      const entry = normalizeBundleEntry(bundle);
      if (entry) out.push(entry);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async buildLocalState() {
    const bundles = await this.listLocalBundles();
    const timestamp = nowIso(this.clock);
    return {
      schemaVersion: SCHEMA_VERSION,
      profile: this.profileName,
      peerId: this.profileName,
      instanceId: this.instanceId,
      pluginVersion: APP_VERSION,
      pid: process.pid,
      heartbeatAt: timestamp,
      bundles,
      bundleCount: bundles.length,
      protected: bundles.filter((b) => isProtectedName(b.name)).map((b) => b.name),
    };
  }

  async publishState(state = undefined) {
    const value = state ?? await this.buildLocalState();
    value.heartbeatAt = nowIso(this.clock);
    await atomicWriteJson(this.file('peers', this.profileName, 'state.json'), value);
    return value;
  }

  isOnline(state) {
    if (!state || typeof state.heartbeatAt !== 'string') return false;
    const at = Date.parse(state.heartbeatAt);
    return Number.isFinite(at) && this.clock() - at <= this.stateTtlMs;
  }

  async readLatestPlan() {
    return readJson(this.file('plans', `latest-${this.profileName}.json`), null);
  }

  async readCoordinator(coordId) {
    if (!isSafeId(coordId)) return null;
    return readJson(this.file('coordinators', `${coordId}.json`), null);
  }

  async listJobs(limit = 12) {
    const dir = this.file('jobs');
    let names = [];
    try { names = await readdir(dir, { withFileTypes: true }); } catch { return []; }
    const jobs = [];
    for (const entry of names.filter((e) => e.isDirectory()).slice(0, 200)) {
      const request = await readJson(join(dir, entry.name, 'request.json'), null, 512 * 1024).catch(() => null);
      if (!request) continue;
      const result = await readJson(join(dir, entry.name, 'result.json'), null, 512 * 1024).catch(() => null);
      jobs.push(compactObject({ jobId: request.jobId, targetProfile: request.targetProfile, originProfile: request.originProfile, kind: request.kind ?? 'apply', createdAt: request.createdAt, opCount: request.ops?.length ?? 0, status: result?.status ?? 'pending', error: result?.error ?? null, finishedAt: result?.finishedAt ?? null }));
    }
    jobs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return jobs.slice(0, limit);
  }

  async status() {
    await this.init();
    const local = await this.publishState();
    const remote = await this.readRemoteState();
    const policy = await this.readPolicy();
    const coordPointer = await readJson(this.file('coordinators', `latest-${this.profileName}.json`), null, 8192).catch(() => null);
    const coordinator = coordPointer?.coordId ? await this.readCoordinator(coordPointer.coordId).catch(() => null) : null;
    let latestPlan = await this.readLatestPlan();
    if (latestPlan && (Date.parse(latestPlan.expiresAt) <= this.clock() || (coordinator && ['succeeded', 'failed', 'needs-manual-repair', 'rolled-back'].includes(coordinator.status)))) latestPlan = null;
    const jobs = await this.listJobs(8);
    const rootInfo = await readJson(this.file('root.json'), null, 8192).catch(() => null);
    return {
      ok: true,
      schemaVersion: SCHEMA_VERSION,
      pluginVersion: APP_VERSION,
      rootDir: this.rootDir,
      rootId: rootInfo?.rootId ?? null,
      localProfile: this.profileName,
      peerProfile: this.peerProfile,
      local: { profile: local.profile, instanceId: local.instanceId, version: local.pluginVersion, heartbeatAt: local.heartbeatAt, bundleCount: local.bundleCount, bundles: local.bundles },
      peer: remote ? { profile: remote.profile, version: remote.pluginVersion, heartbeatAt: remote.heartbeatAt, online: this.isOnline(remote), bundleCount: remote.bundleCount ?? remote.bundles?.length ?? 0, pluginVersionMatches: remote.pluginVersion === APP_VERSION } : null,
      peerOnline: this.isOnline(remote),
      policy,
      latestPlan,
      coordinator,
      jobs,
      autoWorker: this.autoWorker,
      autoBootstrap: this.autoBootstrap,
      bootstrap: this.bootstrapResult,
      lastError: this.lastError ? errorInfo(this.lastError) : null,
    };
  }

  async generatePlan({ direction = 'bidirectional', resolutions = {}, auto = false } = {}) {
    await this.init();
    const policy = await this.readPolicy();
    if (auto && !policy.autoSync) throw new BridgeError('AUTO_SYNC_DISABLED', 'Auto sync is disabled by policy.');
    const localState = await this.publishState();
    const remoteState = await this.readRemoteState();
    if (!remoteState || remoteState.profile !== this.peerProfile) throw new BridgeError('PEER_NOT_FOUND', `No published state for ${this.peerProfile}. Install dsh-profile-bridge@${APP_VERSION} in the other DSH app first.`);
    const baseline = await this.readBaseline();
    const states = { [this.profileName]: localState, [this.peerProfile]: remoteState };
    let plan = computePlan({ states, baseline, policy, direction, resolutions, now: nowIso(this.clock) });
    if (auto) {
      const items = plan.items.filter((item) => item.autoEligible && item.selectable && item.action !== 'remove');
      const summary = { ...plan.summary };
      for (const key of ['install', 'update', 'remove', 'set-enabled', 'conflict', 'selected', 'autoEligible']) summary[key] = 0;
      for (const item of items) {
        if (item.action in summary) summary[item.action] += 1;
        if (item.selectable && item.selectedByDefault) summary.selected += 1;
        if (item.autoEligible) summary.autoEligible += 1;
      }
      plan = { ...plan, items, summary };
    }
    const nowMs = this.clock();
    const planId = `plan-${nowMs}-${randomUUID().slice(0, 8)}`;
    const baselineHash = await sha256Hex(canonicalJson(baseline.entries ?? {}));
    const fingerprint = await sha256Hex(planFingerprint(plan));
    const stored = {
      ...plan,
      planId,
      localProfile: this.profileName,
      peerProfile: this.peerProfile,
      auto,
      createdAt: nowIso(nowMs),
      expiresAt: new Date(nowMs + this.planTtlMs).toISOString(),
      baselineHash,
      fingerprint,
    };
    // Background auto-sync polls frequently. Persist a plan only when it is
    // actionable (or when a user explicitly requested a preview), otherwise an
    // idle auto-sync loop would create a new plan file on every tick.
    if (!auto || stored.items.length > 0) {
      await atomicWriteJson(this.file('plans', `${planId}.json`), stored);
      await atomicWriteJson(this.file('plans', `latest-${this.profileName}.json`), stored);
    }
    return stored;
  }

  async createJob(targetProfile, ops, meta = {}) {
    if (!PROFILES.includes(targetProfile)) throw new BridgeError('INVALID_TARGET', `Invalid target profile: ${targetProfile}`);
    if (!Array.isArray(ops) || ops.length === 0) throw new BridgeError('EMPTY_JOB', 'A job needs at least one operation');
    if (ops.length > LIMITS.maxBatch) throw new BridgeError('BATCH_TOO_LARGE', `A job may contain at most ${LIMITS.maxBatch} operations`);
    const nowMs = this.clock();
    const jobId = `job-${nowMs}-${randomUUID().slice(0, 8)}`;
    const request = {
      schemaVersion: SCHEMA_VERSION,
      jobId,
      targetProfile,
      originProfile: this.profileName,
      kind: meta.kind ?? 'apply',
      coordId: meta.coordId ?? null,
      createdAt: nowIso(nowMs),
      expiresAt: new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
      ops: ops.map((op) => ({ ...op })),
    };
    await atomicWriteJson(this.file('jobs', jobId, 'request.json'), request);
    return request;
  }

  async readJobResult(jobId) {
    return readJson(this.file('jobs', jobId, 'result.json'), null, 512 * 1024).catch(() => null);
  }

  async backupProfile(jobId) {
    const dir = this.file('backups', jobId, this.profileName);
    await mkdir(dir, { recursive: true });
    const copied = [];
    for (const name of ['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
      const source = join(this.profileDir, name);
      if (await pathExists(source)) {
        await copyFile(source, join(dir, name));
        copied.push(name);
      }
    }
    return compactObject({ id: jobId, profile: this.profileName, path: dir, files: copied, createdAt: nowIso(this.clock) });
  }

  async findLocalBundle(name) {
    const bundles = await this.listLocalBundles();
    return bundles.find((b) => b.name === name) ?? null;
  }

  async callManager(method, ...args) {
    if (typeof this.manager[method] !== 'function') {
      return { application: 'failed', error: { code: 'MANAGER_METHOD_UNAVAILABLE', message: `pluginManager.${method} is unavailable` } };
    }
    try {
      const result = await this.manager[method](...args);
      return result === undefined ? { application: 'failed', error: { code: 'EMPTY_MANAGER_RESULT', message: `pluginManager.${method} returned no result` } } : result;
    } catch (error) {
      return { application: 'failed', error: errorInfo(error) };
    }
  }

  async replaceBundle(op, before) {
    const removed = await this.callManager('removeBundle', op.name);
    if (!managerSucceeded(removed)) return removed;
    const installed = await this.callManager('installBundle', op.spec, { enabled: op.enabled !== false });
    if (managerSucceeded(installed)) return installed;
    if (before) {
      try {
        const restored = await this.callManager('installBundle', installSpecFor(before), { enabled: before.enabled !== false });
        if (managerSucceeded(restored)) return { ...installed, rollbackRestored: true };
        return {
          ...installed,
          application: 'needs-manual-repair',
          error: { code: 'REPLACE_ROLLBACK_FAILED', message: `Failed to install ${op.name}: ${installed?.error?.message ?? 'unknown error'}; restoring ${before.version ?? 'the previous version'} also failed: ${restored?.error?.message ?? 'unknown error'}` },
          restoreResult: managerSummary(restored),
        };
      } catch (restoreError) {
        return {
          ...installed,
          application: 'needs-manual-repair',
          error: { code: 'REPLACE_ROLLBACK_FAILED', message: `Failed to install ${op.name} and could not restore its previous version: ${String(restoreError?.message ?? restoreError)}` },
        };
      }
    }
    return installed;
  }

  async executeOperation(op, before = null) {
    if (!op || !isPackageName(op.name)) return { application: 'failed', error: { code: 'INVALID_OPERATION', message: 'Invalid package name in operation' } };
    if (isProtectedName(op.name, await this.readPolicy())) return { application: 'failed', error: { code: 'PROTECTED_PACKAGE', message: `${op.name} is protected and cannot be changed by sync` } };
    if (op.kind === 'install') {
      if (typeof op.spec !== 'string' || op.spec.length > LIMITS.maxString || /[\0\r\n]/.test(op.spec)) return { application: 'failed', error: { code: 'INVALID_SPEC', message: 'Invalid install spec' } };
      return this.callManager('installBundle', op.spec, { enabled: op.enabled !== false });
    }
    if (op.kind === 'update') {
      if (typeof op.spec !== 'string' || op.spec.length > LIMITS.maxString || /[\0\r\n]/.test(op.spec)) return { application: 'failed', error: { code: 'INVALID_SPEC', message: 'Invalid update spec' } };
      if (op.sourceType === 'registry' && typeof this.manager.updateBundle === 'function' && op.version) {
        const updated = await this.callManager('updateBundle', op.name, op.version, {});
        if (managerSucceeded(updated)) return updated;
        if (!['not-updatable', 'UPDATE_NOT_AVAILABLE'].includes(updated?.error?.code)) return updated;
      }
      return this.replaceBundle(op, before);
    }
    if (op.kind === 'remove') return this.callManager('removeBundle', op.name);
    if (op.kind === 'set-enabled') return this.callManager('setBundleEnabled', op.name, op.enabled === true);
    return { application: 'failed', error: { code: 'UNKNOWN_OPERATION', message: `Unknown operation kind: ${String(op.kind)}` } };
  }

  inverseOperation(step) {
    const { op, before } = step;
    if (op.kind === 'install') return { kind: 'remove', name: op.name, target: op.target, fromVersion: op.version ?? null };
    if (op.kind === 'update') {
      if (!before) return { kind: 'remove', name: op.name, target: op.target, fromVersion: op.version ?? null };
      return { kind: 'update', name: op.name, target: op.target, spec: installSpecFor(before), version: before.version, sourceType: before.sourceType, enabled: before.enabled === true };
    }
    if (op.kind === 'remove') {
      if (!before) return null;
      return { kind: 'install', name: op.name, target: op.target, spec: installSpecFor(before), version: before.version, enabled: before.enabled === true };
    }
    if (op.kind === 'set-enabled') return { kind: 'set-enabled', name: op.name, target: op.target, enabled: before?.enabled === true };
    return null;
  }

  async rollbackSteps(steps) {
    const results = [];
    let allOk = true;
    for (const step of [...steps].reverse()) {
      const inverse = this.inverseOperation(step);
      if (!inverse) { results.push({ name: step.op?.name ?? null, inverse: null, ok: false, error: { code: 'NO_INVERSE', message: 'No inverse operation is available' } }); allOk = false; continue; }
      const result = await this.executeOperation(inverse, step.result?.after ?? null);
      const ok = managerSucceeded(result);
      results.push({ name: inverse.name, kind: inverse.kind, ok, result: managerSummary(result) });
      if (!ok) allOk = false;
    }
    return { ok: allOk, results };
  }

  async processJob(jobId) {
    if (!isSafeId(jobId) || this.processing.has(jobId)) return this.readJobResult(jobId);
    const dir = this.file('jobs', jobId);
    const request = await readJson(join(dir, 'request.json'), null, 512 * 1024);
    if (!request) return null;
    const existing = await this.readJobResult(jobId);
    if (existing) return existing;
    if (request.targetProfile !== this.profileName) return null;
    const claimFile = join(dir, 'claimed.json');
    const claim = await createJsonExclusive(claimFile, { owner: this.instanceId, profile: this.profileName, pid: process.pid, claimedAt: nowIso(this.clock) });
    if (!claim) return this.readJobResult(jobId);
    this.processing.add(jobId);
    const steps = [];
    let backup = null;
    try {
      backup = await this.backupProfile(jobId);
      for (const op of request.ops) {
        const beforeRaw = await this.findLocalBundle(op.name);
        const before = beforeRaw ? summarizeEntry(beforeRaw) : null;
        const result = await this.executeOperation(op, before);
        const ok = managerSucceeded(result);
        let after = null;
        try { after = summarizeEntry(await this.findLocalBundle(op.name)); } catch { /* state publication below reports diagnostics */ }
        steps.push({ op, before, after, ok, result: managerSummary(result) });
        await atomicWriteJson(join(dir, 'progress.json'), { jobId, completed: steps.length, total: request.ops.length, updatedAt: nowIso(this.clock), steps });
        if (!ok) {
          const rollback = await this.rollbackSteps(steps.slice(0, -1));
          const status = rollback.ok && result.application !== 'needs-manual-repair' ? 'rolled-back' : 'needs-manual-repair';
          const failure = {
            schemaVersion: SCHEMA_VERSION, jobId, targetProfile: this.profileName, status, createdAt: request.createdAt, finishedAt: nowIso(this.clock),
            error: result?.error ? { code: result.error.code ?? 'MANAGER_FAILED', message: String(result.error.message ?? '').slice(0, 1200), pendingBuilds: result.pendingBuilds ?? result.packageResult?.pendingBuilds ?? null } : { code: 'MANAGER_FAILED', message: `Operation ${op.kind} on ${op.name} failed` },
            steps, rollback, backup,
          };
          await atomicWriteJson(join(dir, 'result.json'), failure);
          await this.publishState().catch(() => {});
          return failure;
        }
      }
      const success = { schemaVersion: SCHEMA_VERSION, jobId, targetProfile: this.profileName, status: 'success', createdAt: request.createdAt, finishedAt: nowIso(this.clock), steps, backup };
      await atomicWriteJson(join(dir, 'result.json'), success);
      await this.publishState().catch(() => {});
      return success;
    } catch (error) {
      const rollback = await this.rollbackSteps(steps.filter((step) => step.ok)).catch((rollbackError) => ({ ok: false, results: [{ ok: false, error: errorInfo(rollbackError) }] }));
      const failure = { schemaVersion: SCHEMA_VERSION, jobId, targetProfile: this.profileName, status: rollback.ok ? 'rolled-back' : 'needs-manual-repair', createdAt: request.createdAt, finishedAt: nowIso(this.clock), error: errorInfo(error), steps, rollback, backup };
      await atomicWriteJson(join(dir, 'result.json'), failure).catch(() => {});
      await this.publishState().catch(() => {});
      return failure;
    } finally {
      this.processing.delete(jobId);
    }
  }

  async processPendingJobs() {
    let entries = [];
    try { entries = await readdir(this.file('jobs'), { withFileTypes: true }); } catch { return; }
    for (const entry of entries.filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      if (this.processing.has(entry.name)) continue;
      const request = await readJson(this.file('jobs', entry.name, 'request.json'), null, 512 * 1024).catch(() => null);
      if (!request || request.targetProfile !== this.profileName) continue;
      if (await pathExists(this.file('jobs', entry.name, 'result.json'))) continue;
      const claimFile = this.file('jobs', entry.name, 'claimed.json');
      const claim = await readJson(claimFile, null, 16384).catch(() => null);
      if (claim) {
        const claimedAt = Date.parse(claim.claimedAt ?? '');
        // A claim older than 30 minutes without a result is a crashed/interrupted worker.
        // Never replay mutating operations blindly: surface it for manual inspection instead.
        if (Number.isFinite(claimedAt) && this.clock() - claimedAt > 30 * 60 * 1000) {
          const interrupted = {
            schemaVersion: SCHEMA_VERSION, jobId: entry.name, targetProfile: this.profileName, status: 'needs-manual-repair',
            createdAt: request.createdAt, finishedAt: nowIso(this.clock),
            error: { code: 'JOB_INTERRUPTED', message: 'The worker stopped after claiming this job and before writing a result. Inspect the profile and the backup, then repair or remove the plugin manually.' },
            steps: [], backup: null, claimedAt: claim.claimedAt, claimedBy: claim.owner ?? null,
          };
          await atomicWriteJson(this.file('jobs', entry.name, 'result.json'), interrupted);
          await this.publishState().catch(() => {});
        }
        continue;
      }
      await this.processJob(entry.name);
    }
  }

  async waitForJobs(jobIds, waitMs) {
    const deadline = this.clock() + waitMs;
    while (true) {
      const results = [];
      let allDone = true;
      for (const jobId of jobIds) {
        const result = await this.readJobResult(jobId);
        if (!result) allDone = false;
        results.push(result);
      }
      if (allDone || this.clock() >= deadline) return results;
      await this.sleep(Math.min(200, Math.max(20, this.pollMs / 2)));
    }
  }

  async finalizeCoordinator(coord) {
    if (!coord || !['running', 'pending'].includes(coord.status)) return coord;
    if (coord.reason === 'peer-offline' || coord.jobs.length === 0) return coord;
    const results = [];
    let allDone = true;
    for (const job of coord.jobs) {
      const result = await this.readJobResult(job.jobId);
      if (!result) allDone = false;
      results.push(result);
    }
    if (!allDone) return coord;
    const failed = results.filter((r) => r.status !== 'success');
    const plan = await readJson(this.file('plans', `${coord.planId}.json`), null).catch(() => null);
    if (failed.length === 0) {
      try {
        await this.publishState();
        const remoteState = await this.readRemoteState();
        const baseline = await this.readBaseline();
        const policy = await this.readPolicy();
        const states = { [this.profileName]: await this.buildLocalState(), [this.peerProfile]: remoteState };
        const selectedIds = new Set(coord.selectedItemIds ?? []);
        const selectedItems = (plan?.items ?? []).filter((item) => selectedIds.has(item.id));
        const next = nextBaseline({ baseline, states, plan: { matched: plan?.matched ?? [], items: selectedItems, policy }, now: nowIso(this.clock) });
        await atomicWriteJson(this.file('baseline.json'), next);
        coord.status = 'succeeded';
        coord.baselineUpdatedAt = next.updatedAt;
      } catch (error) {
        coord.status = 'needs-manual-repair';
        coord.error = errorInfo(error);
      }
    } else {
      // A failed remote job already rolled itself back. Undo successful local work.
      const rollbacks = [];
      let allRolledBack = true;
      for (let i = 0; i < coord.jobs.length; i += 1) {
        const job = coord.jobs[i];
        const result = results[i];
        if (!result || result.status !== 'success') continue;
        if (job.target === this.profileName) {
          const rollback = await this.rollbackSteps(result.steps ?? []);
          rollbacks.push({ jobId: job.jobId, target: job.target, ...rollback });
          if (!rollback.ok) allRolledBack = false;
        } else {
          const inverse = [...(result.steps ?? [])].reverse().map((step) => this.inverseOperation(step)).filter(Boolean);
          if (inverse.length > 0) {
            const rollbackJob = await this.createJob(job.target, inverse, { kind: 'rollback-auto', coordId: coord.coordId });
            coord.jobs.push({ jobId: rollbackJob.jobId, target: job.target, kind: 'rollback-auto' });
            const rollbackResult = await this.waitForJobs([rollbackJob.jobId], this.applyWaitMs);
            rollbacks.push({ jobId: rollbackJob.jobId, target: job.target, ok: rollbackResult[0]?.status === 'success', pending: !rollbackResult[0] });
            if (!rollbackResult[0]) allRolledBack = false;
          }
        }
      }
      const remoteNeedsRepair = failed.some((r) => r?.status === 'needs-manual-repair');
      coord.status = allRolledBack && !remoteNeedsRepair ? 'failed' : 'needs-manual-repair';
      coord.error = (remoteNeedsRepair ? failed.find((r) => r?.status === 'needs-manual-repair')?.error : undefined) ?? failed.find((r) => r.error)?.error ?? { code: 'JOB_FAILED', message: 'One or more sync jobs failed' };
      coord.rollbacks = rollbacks;
    }
    coord.finishedAt = nowIso(this.clock);
    await atomicWriteJson(this.file('coordinators', `${coord.coordId}.json`), coord);
    return coord;
  }

  async _applyLocked(plan, { itemIds = undefined, waitMs = this.applyWaitMs } = {}) {
    const previousPointer = await readJson(this.file('coordinators', `latest-${this.profileName}.json`), null, 8192).catch(() => null);
    const previous = previousPointer?.coordId ? await this.readCoordinator(previousPointer.coordId).catch(() => null) : null;
    if (previous && ['running', 'pending'].includes(previous.status) && (previous.jobs?.length ?? 0) > 0 && previous.reason !== 'peer-offline') {
      throw new BridgeError('SYNC_PENDING', `Batch ${previous.coordId} is still waiting for the peer. Wait for it to finish before starting another batch.`);
    }
    const selected = Array.isArray(itemIds)
      ? plan.items.filter((item) => item.selectable && itemIds.includes(item.id))
      : plan.items.filter((item) => item.selectable && item.selectedByDefault);
    if (selected.length > LIMITS.maxBatch) throw new BridgeError('BATCH_TOO_LARGE', `Selected ${selected.length} items; the maximum batch is ${LIMITS.maxBatch}`);
    const coordId = `coord-${this.clock()}-${randomUUID().slice(0, 8)}`;
    const coord = {
      schemaVersion: SCHEMA_VERSION, coordId, originProfile: this.profileName, peerProfile: this.peerProfile, planId: plan.planId, direction: plan.direction,
      createdAt: nowIso(this.clock), status: 'running', selectedItemIds: selected.map((i) => i.id),
      items: selected.map((i) => ({ id: i.id, name: i.name, action: i.action, target: i.target, summary: i.summary })),
      jobs: [],
    };
    await atomicWriteJson(this.file('coordinators', `latest-${this.profileName}.json`), { coordId, createdAt: coord.createdAt });
    await atomicWriteJson(this.file('coordinators', `${coordId}.json`), coord);
    if (selected.length === 0) {
      coord.status = 'succeeded';
      coord.finishedAt = nowIso(this.clock);
      // Baseline-only confirmation for already-identical bundles.
      try {
        const policy = await this.readPolicy();
        const baseline = await this.readBaseline();
        const states = { [this.profileName]: await this.buildLocalState(), [this.peerProfile]: await this.readRemoteState() };
        const next = nextBaseline({ baseline, states, plan: { matched: plan.matched, items: [], policy }, now: nowIso(this.clock) });
        await atomicWriteJson(this.file('baseline.json'), next);
        coord.baselineUpdatedAt = next.updatedAt;
      } catch (error) { coord.status = 'needs-manual-repair'; coord.error = errorInfo(error); }
      await atomicWriteJson(this.file('coordinators', `${coordId}.json`), coord);
      return coord;
    }
    const localOps = [];
    const remoteOps = [];
    for (const item of selected) {
      const op = planItemToOperation(item);
      if (!op) continue;
      if (op.target === this.profileName) localOps.push(op);
      else if (op.target === this.peerProfile) remoteOps.push(op);
      else throw new BridgeError('INVALID_TARGET', `Plan targets unknown profile ${op.target}`);
    }
    // If the batch needs the peer, do not mutate the local side while that peer is offline.
    if (remoteOps.length > 0) {
      const remoteState = await this.readRemoteState();
      if (!this.isOnline(remoteState)) {
        coord.status = 'blocked';
        coord.reason = 'peer-offline';
        coord.error = { code: 'PEER_OFFLINE', message: `${this.peerProfile} is offline. Nothing was changed; wait for its heartbeat and apply the plan again.` };
        coord.finishedAt = nowIso(this.clock);
        await atomicWriteJson(this.file('coordinators', `${coordId}.json`), coord);
        return coord;
      }
    }
    // Local side first. Its failure prevents any remote mutation.
    if (localOps.length > 0) {
      const job = await this.createJob(this.profileName, localOps, { coordId, kind: 'apply' });
      coord.jobs.push({ jobId: job.jobId, target: this.profileName, kind: 'apply' });
      await atomicWriteJson(this.file('coordinators', `${coordId}.json`), coord);
      const result = await this.processJob(job.jobId);
      if (!result || result.status !== 'success') {
        coord.status = result?.status === 'needs-manual-repair' ? 'needs-manual-repair' : 'failed';
        coord.error = result?.error ?? { code: 'LOCAL_JOB_FAILED', message: 'Local sync job failed or was interrupted' };
        coord.finishedAt = nowIso(this.clock);
        await atomicWriteJson(this.file('coordinators', `${coordId}.json`), coord);
        return coord;
      }
    }
    if (remoteOps.length > 0) {
      const job = await this.createJob(this.peerProfile, remoteOps, { coordId, kind: 'apply' });
      coord.jobs.push({ jobId: job.jobId, target: this.peerProfile, kind: 'apply' });
      await atomicWriteJson(this.file('coordinators', `${coordId}.json`), coord);
      const results = await this.waitForJobs([job.jobId], waitMs);
      if (!results[0]) {
        coord.status = 'pending';
        coord.reason = 'waiting-for-peer';
        await atomicWriteJson(this.file('coordinators', `${coordId}.json`), coord);
        return coord;
      }
    }
    const finalized = await this.finalizeCoordinator(coord);
    await atomicWriteJson(this.file('coordinators', `${coordId}.json`), finalized);
    return finalized;
  }

  async applyPlan(planId, { itemIds = undefined, waitMs = this.applyWaitMs } = {}) {
    await this.init();
    if (!isSafeId(planId)) throw new BridgeError('INVALID_PLAN_ID', 'Invalid plan id');
    const lockFile = this.file('coordinator.lock');
    const owner = `${this.profileName}:${this.instanceId}:${randomUUID()}`;
    const lock = await acquireLock(lockFile, owner, Math.max(300000, waitMs + 60000), this.clock);
    if (!lock) throw new BridgeError('SYNC_BUSY', 'Another sync operation is already running. Wait for it to finish.');
    try {
      const plan = await readJson(this.file('plans', `${planId}.json`), null);
      if (!plan || plan.localProfile !== this.profileName) throw new BridgeError('PLAN_NOT_FOUND', 'This plan was not created by the current profile.');
      if (Date.parse(plan.expiresAt) <= this.clock()) throw new BridgeError('PLAN_EXPIRED', 'The plan has expired; run the diff again.');
      const fresh = await this.generatePlan({ direction: plan.direction, resolutions: plan.resolutions ?? {}, auto: plan.auto === true });
      if (fresh.fingerprint !== plan.fingerprint || fresh.baselineHash !== plan.baselineHash || fresh.policyRevision !== plan.policyRevision) {
        throw new BridgeError('STALE_PLAN', 'The profiles or policy changed after this preview was generated. Review the new diff and apply again.', summarizePlan(fresh));
      }
      const selectedIds = Array.isArray(itemIds) ? itemIds : plan.items.filter((i) => i.selectable && i.selectedByDefault).map((i) => i.id);
      if (selectedIds.some((id) => typeof id !== 'string')) throw new BridgeError('INVALID_ITEM_IDS', 'itemIds must be strings');
      return await this._applyLocked(fresh, { itemIds: selectedIds, waitMs });
    } finally {
      await releaseLock(lockFile, owner);
    }
  }

  async rollbackLast({ waitMs = this.applyWaitMs } = {}) {
    await this.init();
    const lockFile = this.file('coordinator.lock');
    const owner = `${this.profileName}:${this.instanceId}:${randomUUID()}`;
    const lock = await acquireLock(lockFile, owner, Math.max(300000, waitMs + 60000), this.clock);
    if (!lock) throw new BridgeError('SYNC_BUSY', 'Another sync operation is already running.');
    try {
      const pointer = await readJson(this.file('coordinators', `latest-${this.profileName}.json`), null, 8192);
      const coord = pointer?.coordId ? await this.readCoordinator(pointer.coordId) : null;
      if (!coord || coord.status !== 'succeeded') throw new BridgeError('NOTHING_TO_ROLLBACK', 'There is no successful sync batch to roll back.');
      if (coord.rolledBackAt) throw new BridgeError('ALREADY_ROLLED_BACK', 'The latest successful sync batch was already rolled back.');
      if (coord.rollbackCoordId) throw new BridgeError('ROLLBACK_IN_PROGRESS', `Rollback ${coord.rollbackCoordId} was already requested for this batch; wait for it or repair it manually instead of submitting another.`);
      const originalJobs = coord.jobs.filter((j) => j.kind === 'apply');
      const inverseByTarget = { web: [], desktop: [] };
      const localState = await this.publishState();
      const remoteState = await this.readRemoteState();
      const stateByProfile = { [this.profileName]: normalizeStateBundles(localState.bundles), [this.peerProfile]: normalizeStateBundles(remoteState?.bundles ?? []) };
      for (const job of originalJobs) {
        const result = await this.readJobResult(job.jobId);
        if (!result || result.status !== 'success') throw new BridgeError('ROLLBACK_UNAVAILABLE', `Result for job ${job.jobId} is missing.`);
        const currentMap = stateByProfile[job.target] ?? {};
        for (const step of result.steps ?? []) {
          const current = currentMap[step.op?.name] ?? null;
          const expected = step.after ?? null;
          const unchanged = expected === null ? current === null : Boolean(current) && current.version === expected.version && current.sourceType === expected.sourceType && current.enabled === expected.enabled;
          if (!unchanged) throw new BridgeError('ROLLBACK_STALE', `Current ${job.target} state of ${step.op?.name ?? 'unknown'} differs from the state recorded after the sync batch; refusing to overwrite later changes. Re-plan and review the current differences instead.`);
        }
        for (const step of [...(result.steps ?? [])].reverse()) {
          const inverse = this.inverseOperation(step);
          if (inverse) inverseByTarget[job.target].push(inverse);
        }
      }
      if (inverseByTarget[this.peerProfile].length > 0 && !this.isOnline(remoteState)) throw new BridgeError('PEER_OFFLINE', `${this.peerProfile} is offline; rollback was not started because it needs the peer. Try again once it is online.`);
      const rbCoord = { schemaVersion: SCHEMA_VERSION, coordId: `coord-${this.clock()}-${randomUUID().slice(0, 8)}`, originProfile: this.profileName, peerProfile: this.peerProfile, planId: coord.planId, direction: 'rollback', kind: 'rollback', createdAt: nowIso(this.clock), status: 'running', jobs: [], rollbackOf: coord.coordId, selectedItemIds: [] };
      coord.rollbackCoordId = rbCoord.coordId;
      coord.rollbackStatus = 'pending';
      await atomicWriteJson(this.file('coordinators', `${coord.coordId}.json`), coord);
      const order = [this.profileName, this.peerProfile];
      for (const target of order) {
        const ops = inverseByTarget[target] ?? [];
        if (ops.length === 0) continue;
        const job = await this.createJob(target, ops, { kind: 'rollback', coordId: rbCoord.coordId });
        rbCoord.jobs.push({ jobId: job.jobId, target, kind: 'rollback' });
        await atomicWriteJson(this.file('coordinators', `${rbCoord.coordId}.json`), rbCoord);
        if (target === this.profileName) {
          const result = await this.processJob(job.jobId);
          if (!result || result.status !== 'success') { rbCoord.status = 'failed'; rbCoord.error = result?.error ?? { code: 'ROLLBACK_FAILED', message: 'Rollback job failed' }; break; }
        } else {
          const results = await this.waitForJobs([job.jobId], waitMs);
          if (!results[0]) { rbCoord.status = 'pending'; rbCoord.reason = 'waiting-for-peer'; break; }
          if (results[0].status !== 'success') { rbCoord.status = 'failed'; rbCoord.error = results[0].error ?? { code: 'ROLLBACK_FAILED', message: 'Remote rollback failed' }; break; }
        }
      }
      if (rbCoord.status === 'running') {
        rbCoord.status = 'succeeded';
        rbCoord.finishedAt = nowIso(this.clock);
        const baseline = await this.readBaseline();
        for (const item of coord.items ?? []) delete baseline.entries?.[item.name];
        baseline.updatedAt = nowIso(this.clock);
        await atomicWriteJson(this.file('baseline.json'), baseline);
        coord.rolledBackAt = rbCoord.finishedAt;
        coord.rollbackStatus = 'succeeded';
        await atomicWriteJson(this.file('coordinators', `${coord.coordId}.json`), coord);
      } else if (rbCoord.status !== 'pending') {
        coord.rollbackStatus = rbCoord.status ?? 'failed';
        coord.rollbackError = rbCoord.error ?? { code: 'ROLLBACK_FAILED', message: 'Rollback did not complete' };
        await atomicWriteJson(this.file('coordinators', `${coord.coordId}.json`), coord);
      }
      await atomicWriteJson(this.file('coordinators', `${rbCoord.coordId}.json`), rbCoord);
      return rbCoord;
    } finally {
      await releaseLock(lockFile, owner);
    }
  }

  async settleOwnCoordinators() {
    const pointer = await readJson(this.file('coordinators', `latest-${this.profileName}.json`), null, 8192).catch(() => null);
    if (!pointer?.coordId) return;
    const coord = await this.readCoordinator(pointer.coordId).catch(() => null);
    if (!coord || !['running', 'pending'].includes(coord.status) || coord.reason === 'peer-offline' || coord.jobs.length === 0) return;
    const lockFile = this.file('coordinator.lock');
    const owner = `${this.profileName}:${this.instanceId}:${randomUUID()}`;
    const lock = await acquireLock(lockFile, owner, 300000, this.clock);
    if (!lock) return;
    try {
      const latest = await this.readCoordinator(pointer.coordId);
      if (latest && ['running', 'pending'].includes(latest.status)) await this.finalizeCoordinator(latest);
    } finally {
      await releaseLock(lockFile, owner);
    }
  }

  async autoTick() {
    const policy = await this.readPolicy();
    if (!policy.autoSync) return;
    const pointer = await readJson(this.file('coordinators', `latest-${this.profileName}.json`), null, 8192).catch(() => null);
    if (pointer?.coordId) {
      const existing = await this.readCoordinator(pointer.coordId).catch(() => null);
      if (existing?.status === 'running' || (existing?.status === 'pending' && existing.reason !== 'peer-offline' && (existing.jobs?.length ?? 0) > 0)) return;
    }
    const lockFile = this.file('coordinator.lock');
    const owner = `${this.profileName}:${this.instanceId}:${randomUUID()}`;
    const lock = await acquireLock(lockFile, owner, 300000, this.clock);
    if (!lock) return;
    try {
      const remote = await this.readRemoteState();
      if (!this.isOnline(remote) || remote?.pluginVersion !== APP_VERSION) return;
      const plan = await this.generatePlan({ direction: 'bidirectional', auto: true });
      const ids = plan.items.filter((item) => item.autoEligible && item.selectable && item.action !== 'remove').map((item) => item.id);
      if (ids.length === 0) {
        // Confirm identical shared packages into the baseline without touching either profile.
        const matchedShared = plan.matched.filter((m) => policy.shared.includes(m.name) || policy.autoShareNew);
        if (matchedShared.length > 0) {
          const baseline = await this.readBaseline();
          const states = { [this.profileName]: await this.buildLocalState(), [this.peerProfile]: remote };
          const next = nextBaseline({ baseline, states, plan: { matched: matchedShared, items: [], policy }, now: nowIso(this.clock) });
          await atomicWriteJson(this.file('baseline.json'), next);
        }
        return;
      }
      await this._applyLocked(plan, { itemIds: ids, waitMs: 0 });
    } finally {
      await releaseLock(lockFile, owner);
    }
  }

  async tick() {
    if (this.tickBusy || !this.started) return;
    this.tickBusy = true;
    try {
      await this.init();
      await this.publishState();
      if (this.autoBootstrap) await this.maybeAutoBootstrap();
      await this.processPendingJobs();
      await this.settleOwnCoordinators();
      if (this.autoWorker) await this.autoTick();
      this.lastError = null;
    } catch (error) {
      this.lastError = error;
      try { this.logger?.warn?.('[dsh-profile-bridge] tick failed:', error?.message ?? error); } catch { /* ignore */ }
    } finally {
      this.tickBusy = false;
    }
  }

  async maybeAutoBootstrap() {
    const remote = await this.readRemoteState().catch(() => null);
    if (this.isOnline(remote)) return;
    if (this.clock() - this.lastBootstrapAttempt < this.bootstrapEveryMs) return;
    this.lastBootstrapAttempt = this.clock();
    try {
      this.bootstrapResult = await this.bootstrapPeer();
    } catch (error) {
      this.bootstrapResult = { ok: false, peerProfile: this.peerProfile, error: errorInfo(error) };
    }
  }

  async start() {
    if (this.started) return;
    await this.init();
    this.started = true;
    if (!this.workerEnabled) return;
    await this.tick();
    this.timer = setInterval(() => { void this.tick(); }, this.pollMs);
    this.timer.unref?.();
  }

  async stop() {
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async doctor() {
    const checks = [];
    const add = (id, ok, message, level = ok ? 'ok' : 'fail') => checks.push({ id, ok: Boolean(ok), level, message });
    try { await this.init(); add('shared-root', true, `Shared state directory: ${this.rootDir}`); } catch (error) { add('shared-root', false, `Cannot initialize shared state: ${error.message}`); }
    add('profile', PROFILES.includes(this.profileName), `This host is the ${this.profileName} profile`);
    add('plugin-manager', typeof this.manager.listBundles === 'function' && typeof this.manager.installBundle === 'function', 'Official pluginManager is available');
    let policy = null;
    try { policy = await this.readPolicy(); add('policy', policy.schemaVersion === SCHEMA_VERSION, `Policy revision ${policy.revision}`); } catch (error) { add('policy', false, `Policy unreadable: ${error.message}`); }
    if (policy) add('self-protected', true, `${SELF_PACKAGE} is always protected from automatic removal`);
    try { const baseline = await this.readBaseline(); add('baseline', true, `${Object.keys(baseline.entries ?? {}).length} baseline entries`); } catch (error) { add('baseline', false, `Baseline unreadable: ${error.message}`); }
    let remote = null;
    try { remote = await this.readRemoteState(); } catch (error) { add('peer-state', false, `Peer state unreadable: ${error.message}`); }
    if (remote) {
      add('peer-installed', remote.pluginVersion === APP_VERSION, remote.pluginVersion === APP_VERSION ? `${this.peerProfile} runs dsh-profile-bridge ${remote.pluginVersion}` : `Version mismatch: local ${APP_VERSION}, ${this.peerProfile} ${remote.pluginVersion ?? 'unknown'}`, remote.pluginVersion === APP_VERSION ? 'ok' : 'warn');
      add('peer-online', this.isOnline(remote), this.isOnline(remote) ? `${this.peerProfile} heartbeat is fresh` : `${this.peerProfile} is offline; jobs will wait in the durable queue`, this.isOnline(remote) ? 'ok' : 'warn');
    } else {
      add('peer-installed', false, `Install ${SELF_PACKAGE}@${APP_VERSION} in the ${this.peerProfile} app once to pair the profiles.`, 'warn');
    }
    let local = null;
    try { local = await this.publishState(); add('local-inventory', true, `${local.bundleCount} profile-installed bundles detected`); } catch (error) { add('local-inventory', false, `Inventory failed: ${error.message}`); }
    try {
      const jobs = await this.listJobs(50);
      const stuck = jobs.filter((j) => j.status === 'needs-manual-repair');
      add('jobs', stuck.length === 0, stuck.length === 0 ? 'No jobs need manual repair' : `${stuck.length} job(s) need manual repair`, stuck.length === 0 ? 'ok' : 'warn');
    } catch (error) { add('jobs', false, `Job scan failed: ${error.message}`); }
    return { ok: checks.every((c) => c.level !== 'fail'), checks, generatedAt: nowIso(this.clock) };
  }
}

export { errorInfo, managerSucceeded, summarizeEntry };
