/**
 * Pure protocol, policy and planning logic for dsh-profile-bridge.
 *
 * Nothing in this module touches the filesystem, a DSH service, or React.
 * The same code runs in the Web host, the Desktop host, and unit tests.
 */

export const SCHEMA_VERSION = 1;
export const SELF_PACKAGE = 'dsh-profile-bridge';
export const PROFILES = Object.freeze(['web', 'desktop']);
export const DIRECTIONS = Object.freeze(['bidirectional', 'web-to-desktop', 'desktop-to-web']);
export const ACTIONS = Object.freeze(['install', 'update', 'remove', 'set-enabled', 'conflict']);
export const CORE_PROTECTED = Object.freeze([
  SELF_PACKAGE,
  '@deepseek-ai/dsh',
  '@deepseek-ai/dsh-plugin-manager',
  '@deepseek-ai/dsh-desktop-host',
]);

export const LIMITS = Object.freeze({
  maxJsonBytes: 256 * 1024,
  maxStateBytes: 2 * 1024 * 1024,
  maxBundles: 512,
  maxBatch: 20,
  maxString: 2048,
});

export const DEFAULT_POLICY = Object.freeze({
  schemaVersion: SCHEMA_VERSION,
  revision: 0,
  autoSync: false,
  autoShareNew: false,
  syncEnablement: false,
  allowDowngrade: false,
  allowPathSources: false,
  allowMutableGit: false,
  removeMode: 'confirm',
  shared: [],
  desktopOnly: [],
  webOnly: [],
  excluded: [],
  protected: [],
});

export const POLICY_ARRAY_KEYS = Object.freeze(['shared', 'desktopOnly', 'webOnly', 'excluded', 'protected']);
export const POLICY_BOOL_KEYS = Object.freeze(['autoSync', 'autoShareNew', 'syncEnablement', 'allowDowngrade', 'allowPathSources', 'allowMutableGit']);

const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const COMMIT_RE = /(?:^|[#&])commit=([0-9a-f]{40})$/i;
const HASH_RE = /#([0-9a-f]{40})$/i;

export function isSafeId(value) {
  return typeof value === 'string' && SAFE_ID_RE.test(value);
}

export function isPackageName(value) {
  return typeof value === 'string' && value.length <= 214 && PACKAGE_NAME_RE.test(value);
}

export function assertPackageName(value) {
  if (!isPackageName(value)) throw new Error(`Invalid package name: ${String(value).slice(0, 80)}`);
  return value;
}

export function nowIso(clock = Date.now) {
  const value = typeof clock === 'function' ? clock() : clock;
  return new Date(value).toISOString();
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export async function sha256Hex(text) {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(String(text)).digest('hex');
}

export function shortHash(text, length = 16) {
  // Deterministic non-cryptographic fingerprint for plan/item IDs. Integrity uses sha256Hex.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const out = (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  return out.repeat(Math.ceil(length / out.length)).slice(0, length);
}

export function compactObject(value) {
  if (Array.isArray(value)) return value.map(compactObject);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = compactObject(item);
    }
    return out;
  }
  return value;
}

export function uniqueStrings(values) {
  return [...new Set(values)];
}

export function normalizePolicy(input = {}, current = DEFAULT_POLICY) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const base = current && typeof current === 'object' ? current : DEFAULT_POLICY;
  const next = { ...DEFAULT_POLICY, ...base };
  for (const key of POLICY_BOOL_KEYS) {
    if (typeof source[key] === 'boolean') next[key] = source[key];
    else if (typeof next[key] !== 'boolean') next[key] = DEFAULT_POLICY[key];
  }
  for (const key of POLICY_ARRAY_KEYS) {
    const raw = source[key] !== undefined ? source[key] : next[key];
    if (!Array.isArray(raw)) next[key] = [];
    else next[key] = uniqueStrings(raw.filter(isPackageName)).sort();
  }
  next.removeMode = source.removeMode === 'never' ? 'never' : 'confirm';
  next.schemaVersion = SCHEMA_VERSION;
  next.revision = Number.isSafeInteger(source.revision) ? source.revision : Number.isSafeInteger(base.revision) ? base.revision : 0;
  return next;
}

export function validatePolicyPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return 'policy patch must be an object';
  const allowed = new Set([...POLICY_BOOL_KEYS, ...POLICY_ARRAY_KEYS, 'removeMode']);
  for (const key of Object.keys(patch)) if (!allowed.has(key)) return `unknown policy field: ${key}`;
  for (const key of POLICY_BOOL_KEYS) if (key in patch && typeof patch[key] !== 'boolean') return `${key} must be a boolean`;
  if ('removeMode' in patch && !['confirm', 'never'].includes(patch.removeMode)) return 'removeMode must be confirm or never';
  for (const key of POLICY_ARRAY_KEYS) {
    if (!(key in patch)) continue;
    if (!Array.isArray(patch[key]) || patch[key].some((name) => !isPackageName(name))) return `${key} must be an array of package names`;
    if (patch[key].length > LIMITS.maxBundles) return `${key} is too large`;
  }
  return null;
}

export function isProtectedName(name, policy = DEFAULT_POLICY) {
  return CORE_PROTECTED.includes(name) || (Array.isArray(policy.protected) && policy.protected.includes(name));
}

export function parseSemver(version) {
  if (typeof version !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(version.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function compareIdentifiers(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Math.sign(Number(a) - Number(b));
  if (aNum !== bNum) return aNum ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Standard semver precedence, or null when either version is not semver. */
export function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return null;
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return Math.sign(a[key] - b[key]);
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const count = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < count; i += 1) {
    if (a.prerelease[i] === undefined) return -1;
    if (b.prerelease[i] === undefined) return 1;
    const result = compareIdentifiers(a.prerelease[i], b.prerelease[i]);
    if (result !== 0) return result;
  }
  return 0;
}

/** Remove credentials and volatile query values from source specs before display/logging. */
export function redactSpec(spec) {
  if (typeof spec !== 'string') return null;
  let text = spec.trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      url.username = '';
      url.password = '';
      const hadSearch = Boolean(url.search);
      url.search = '';
      text = `${url.toString()}${hadSearch ? '?redacted' : ''}`;
    } catch {
      text = text.replace(/\/\/[^/@]+@/, '//');
    }
  }
  return text.length > 500 ? `${text.slice(0, 497)}…` : text;
}

export function classifySource(spec) {
  const raw = typeof spec === 'string' ? spec.trim() : '';
  if (!raw) return { type: 'registry', pinned: true, safe: true, spec: null };
  if (/^(?:link:|file:)/i.test(raw) || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../')) {
    return { type: 'path', pinned: true, safe: false, spec: raw };
  }
  if (/^git\+/i.test(raw) || /^(?:git|github|gitlab|bitbucket):/i.test(raw) || /^git@/i.test(raw) || /^ssh:\/\//i.test(raw) || /\.git(?:#.*)?$/i.test(raw)) {
    const pinned = COMMIT_RE.test(raw) || HASH_RE.test(raw);
    const https = /^git\+https:\/\//i.test(raw) || /^https:\/\//i.test(raw) || /^(?:github|gitlab|bitbucket):/i.test(raw);
    return { type: 'git', pinned, safe: https, spec: raw };
  }
  if (/^https?:\/\//i.test(raw) || /\.(?:tgz|tar\.gz)$/i.test(raw)) {
    return { type: 'tarball', pinned: false, safe: /^https:\/\//i.test(raw), spec: raw };
  }
  if (/^npm:/i.test(raw)) return { type: 'registry', pinned: true, safe: true, spec: raw };
  return { type: 'registry', pinned: true, safe: true, spec: raw };
}

export function normalizeBundleEntry(bundle) {
  if (!bundle || typeof bundle !== 'object' || !isPackageName(bundle.name)) return null;
  const version = typeof bundle.version === 'string' && bundle.version.trim() ? bundle.version.trim().slice(0, 128) : null;
  const sourceSpec = typeof bundle.source === 'string' && bundle.source.trim() ? bundle.source.trim().slice(0, LIMITS.maxString) : null;
  const sourceType = classifySource(sourceSpec).type;
  return compactObject({
    name: bundle.name,
    version,
    source: redactSpec(sourceSpec),
    sourceType,
    enabled: bundle.enabled === true,
    installed: bundle.installed !== false,
  });
}

export function normalizeStateBundles(bundles) {
  const out = {};
  if (!Array.isArray(bundles)) return out;
  for (const item of bundles.slice(0, LIMITS.maxBundles * 2)) {
    const entry = normalizeBundleEntry(item);
    if (entry && !(entry.name in out)) out[entry.name] = entry;
  }
  return out;
}

export function sameArtifact(a, b) {
  if (!a || !b) return false;
  if (a.version !== b.version) return false;
  const sa = classifySource(a.source);
  const sb = classifySource(b.source);
  if (sa.type !== sb.type) return false;
  if (sa.type === 'registry') return true;
  return (a.source ?? null) === (b.source ?? null);
}

export function installSpecFor(entry) {
  if (!entry || !isPackageName(entry.name)) throw new Error('Invalid bundle entry');
  const source = typeof entry.source === 'string' ? entry.source : '';
  const info = classifySource(source);
  if (info.type === 'registry') {
    if (!entry.version) throw new Error(`Cannot build a registry install spec for ${entry.name}: version is unknown`);
    return `${entry.name}@${entry.version}`;
  }
  if (info.type === 'path') {
    const stripped = source.replace(/^(?:link:|file:)/i, '');
    if (!stripped || /[\0\r\n]/.test(stripped)) throw new Error(`Unsafe local source for ${entry.name}`);
    return stripped;
  }
  if (/[\0\r\n]/.test(source)) throw new Error(`Unsafe source for ${entry.name}`);
  return source;
}

export function isSourceAllowed(entry, policy) {
  const info = classifySource(entry?.source);
  if (info.type === 'path') return policy.allowPathSources === true;
  if (info.type === 'git') return info.pinned ? info.safe : policy.allowMutableGit === true && info.safe;
  if (info.type === 'tarball') return info.safe === true;
  return true;
}

export function sourceRisk(entry, policy) {
  const info = classifySource(entry?.source);
  if (info.type === 'path' && !policy.allowPathSources) return 'local-path';
  if (info.type === 'git' && !info.pinned) return policy.allowMutableGit ? null : 'mutable-git';
  if (info.type === 'git' && !info.safe) return 'non-https-git';
  if (info.type === 'tarball' && !info.safe) return 'non-https-tarball';
  return null;
}

function stateSummary(entry) {
  if (!entry) return null;
  return compactObject({
    version: entry.version ?? null,
    source: redactSpec(entry.source),
    sourceType: entry.sourceType ?? classifySource(entry.source).type,
    enabled: entry.enabled === true,
  });
}

function sameVersion(a, b) {
  return a?.version === b?.version;
}

function makeItem({ name, action, target, sourceSide = null, desired = null, conflict = null, reason, risk = null, selectable = true, selectedByDefault = false, autoEligible = false, base = null, web = null, desktop = null, summary }) {
  const identity = [name, action, target, sourceSide, desired?.version ?? '', desired?.enabled ?? '', conflict?.kind ?? ''].join('|');
  return compactObject({
    id: `${name}::${shortHash(identity, 12)}`,
    name,
    action,
    target,
    sourceSide,
    desired,
    conflict,
    reason,
    risk,
    selectable,
    selectedByDefault,
    autoEligible,
    base,
    web,
    desktop,
    summary,
  });
}

function enabledConflict(name, web, desktop, baseEntry) {
  const baseEnabled = baseEntry?.enabled;
  if (web.enabled === desktop.enabled) return null;
  if (typeof baseEnabled === 'boolean') {
    if (web.enabled !== baseEnabled && desktop.enabled === baseEnabled) return { target: 'desktop', desiredEnabled: web.enabled };
    if (desktop.enabled !== baseEnabled && web.enabled === baseEnabled) return { target: 'web', desiredEnabled: desktop.enabled };
    return { conflict: true };
  }
  return { conflict: true };
}

/**
 * Compute a three-way plan. `states` maps profile name -> published state.
 * Each item names its target profile explicitly; direction is never inferred
 * from which UI happens to be open.
 */
export function computePlan({ states, baseline = { entries: {} }, policy = DEFAULT_POLICY, direction = 'bidirectional', resolutions = {}, now = nowIso() }) {
  if (!DIRECTIONS.includes(direction)) throw new Error(`Unsupported direction: ${direction}`);
  const normalized = normalizePolicy(policy);
  const web = normalizeStateBundles(states?.web?.bundles ?? []);
  const desktop = normalizeStateBundles(states?.desktop?.bundles ?? []);
  const baseEntries = baseline && typeof baseline.entries === 'object' && baseline.entries ? baseline.entries : {};
  const names = uniqueStrings([...Object.keys(web), ...Object.keys(desktop), ...Object.keys(baseEntries)]).sort();
  const items = [];
  const matched = [];
  const skipped = [];
  const allowedSource = direction === 'bidirectional' ? ['web', 'desktop'] : direction === 'web-to-desktop' ? ['web'] : ['desktop'];
  const allowedTarget = direction === 'bidirectional' ? ['web', 'desktop'] : direction === 'web-to-desktop' ? ['desktop'] : ['web'];
  const set = (name, patch) => { if (name in web) Object.assign(web[name], patch); if (name in desktop) Object.assign(desktop[name], patch); };

  for (const name of names) {
    const baseEntry = baseEntries[name];
    if (isProtectedName(name, normalized)) { skipped.push({ name, reason: 'protected' }); continue; }
    if (normalized.excluded.includes(name)) { skipped.push({ name, reason: 'excluded' }); continue; }
    if (normalized.desktopOnly.includes(name) || normalized.webOnly.includes(name)) { skipped.push({ name, reason: 'side-only' }); continue; }
    const w = web[name] ?? null;
    const d = desktop[name] ?? null;
    const sourceOf = { web: w, desktop: d };
    const basePresent = baseEntry?.state === 'present';
    const explicitShared = normalized.shared.includes(name);
    const autoAllowed = explicitShared || normalized.autoShareNew === true;
    const baseSummary = basePresent ? { state: 'present', version: baseEntry.version ?? null, enabled: typeof baseEntry.enabled === 'boolean' ? baseEntry.enabled : null } : baseEntry?.state === 'absent' ? { state: 'absent', removedAt: baseEntry.removedAt ?? null } : null;

    if (!w && !d) {
      if (basePresent) matched.push({ name, action: 'finalize-absent' });
      continue;
    }

    // Present on exactly one side: addition or removal propagation.
    if (w && !d) {
      const risk = sourceRisk(w, normalized);
      const resolved = resolutions[name];
      if (basePresent) {
        if (direction === 'bidirectional') {
          if (normalized.removeMode === 'never') { items.push(makeItem({ name, action: 'conflict', target: 'none', conflict: { kind: 'removal-blocked', web: stateSummary(w), desktop: null, base: baseSummary }, reason: 'Desktop removed it; removal propagation is disabled by policy.', selectable: false, web: stateSummary(w), desktop: null, base: baseSummary, summary: `${name}: Desktop removed; policy keeps Web copy` })); continue; }
          items.push(makeItem({ name, action: 'remove', target: 'web', sourceSide: 'desktop', reason: 'Desktop no longer has this previously synced plugin.', risk: 'removal', selectable: true, selectedByDefault: false, autoEligible: false, web: stateSummary(w), desktop: null, base: baseSummary, summary: `Remove ${name} from Web (Desktop removed it)` }));
        } else if (allowedTarget.includes('desktop')) {
          // Source web still has it, follower desktop lost it: restore only when explicitly selected.
          const blocked = risk !== null;
          items.push(makeItem({ name, action: blocked ? 'conflict' : 'install', target: 'desktop', sourceSide: 'web', desired: { version: w.version, source: redactSpec(w.source), sourceType: w.sourceType, enabled: w.enabled }, conflict: blocked ? { kind: 'source-risk', risk } : null, reason: blocked ? `Source is blocked by policy (${risk}).` : 'Desktop is missing a plugin present on the source side.', risk: blocked ? risk : null, selectable: !blocked, selectedByDefault: false, autoEligible: false, web: stateSummary(w), desktop: null, base: baseSummary, summary: blocked ? `${name}: source blocked (${risk})` : `Restore ${name} on Desktop from Web` }));
        } else {
          skipped.push({ name, reason: 'target-only-removal' });
        }
        continue;
      }
      // Base absent: addition from Web.
      if (!allowedSource.includes('web')) { skipped.push({ name, reason: 'target-only-addition' }); continue; }
      if (risk !== null) {
        items.push(makeItem({ name, action: 'conflict', target: 'none', conflict: { kind: 'source-risk', risk, web: stateSummary(w), desktop: null }, reason: `Web source is blocked by policy (${risk}).`, risk, selectable: false, web: stateSummary(w), desktop: null, summary: `${name}: Web → Desktop blocked (${risk})` }));
        continue;
      }
      items.push(makeItem({ name, action: 'install', target: 'desktop', sourceSide: 'web', desired: { version: w.version, source: redactSpec(w.source), sourceType: w.sourceType, enabled: w.enabled }, reason: 'Only Web has this plugin.', risk: resolved === 'web' ? 'forced-resolution' : null, selectable: true, selectedByDefault: true, autoEligible: autoAllowed, web: stateSummary(w), desktop: null, base: baseSummary, summary: `Install ${name}@${w.version ?? '?'} on Desktop from Web` }));
      continue;
    }

    if (!w && d) {
      const risk = sourceRisk(d, normalized);
      if (basePresent) {
        if (direction === 'bidirectional') {
          if (normalized.removeMode === 'never') { items.push(makeItem({ name, action: 'conflict', target: 'none', conflict: { kind: 'removal-blocked', web: null, desktop: stateSummary(d), base: baseSummary }, reason: 'Web removed it; removal propagation is disabled by policy.', selectable: false, web: null, desktop: stateSummary(d), base: baseSummary, summary: `${name}: Web removed; policy keeps Desktop copy` })); continue; }
          items.push(makeItem({ name, action: 'remove', target: 'desktop', sourceSide: 'web', reason: 'Web no longer has this previously synced plugin.', risk: 'removal', selectable: true, selectedByDefault: false, autoEligible: false, web: null, desktop: stateSummary(d), base: baseSummary, summary: `Remove ${name} from Desktop (Web removed it)` }));
        } else if (allowedTarget.includes('web')) {
          const blocked = risk !== null;
          items.push(makeItem({ name, action: blocked ? 'conflict' : 'install', target: 'web', sourceSide: 'desktop', desired: { version: d.version, source: redactSpec(d.source), sourceType: d.sourceType, enabled: d.enabled }, conflict: blocked ? { kind: 'source-risk', risk } : null, reason: blocked ? `Source is blocked by policy (${risk}).` : 'Web is missing a plugin present on the source side.', risk: blocked ? risk : null, selectable: !blocked, selectedByDefault: false, autoEligible: false, web: null, desktop: stateSummary(d), base: baseSummary, summary: blocked ? `${name}: source blocked (${risk})` : `Restore ${name} on Web from Desktop` }));
        } else {
          skipped.push({ name, reason: 'target-only-removal' });
        }
        continue;
      }
      // Base absent: addition from Desktop.
      if (!allowedSource.includes('desktop')) { skipped.push({ name, reason: 'target-only-addition' }); continue; }
      if (risk !== null) {
        items.push(makeItem({ name, action: 'conflict', target: 'none', conflict: { kind: 'source-risk', risk, web: null, desktop: stateSummary(d) }, reason: `Desktop source is blocked by policy (${risk}).`, risk, selectable: false, web: null, desktop: stateSummary(d), summary: `${name}: Desktop → Web blocked (${risk})` }));
        continue;
      }
      items.push(makeItem({ name, action: 'install', target: 'web', sourceSide: 'desktop', desired: { version: d.version, source: redactSpec(d.source), sourceType: d.sourceType, enabled: d.enabled }, reason: 'Only Desktop has this plugin; review before syncing side-specific packages.', risk: 'from-desktop', selectable: true, selectedByDefault: false, autoEligible: autoAllowed, web: null, desktop: stateSummary(d), base: baseSummary, summary: `Install ${name}@${d.version ?? '?'} on Web from Desktop` }));
      continue;
    }

    // Both sides have the package.
    if (sameArtifact(w, d)) {
      if (normalized.syncEnablement && w.enabled !== d.enabled) {
        const resolution = resolutions[name];
        if (resolution === 'web' || resolution === 'desktop') {
          const target = resolution === 'web' ? 'desktop' : 'web';
          const desiredEnabled = resolution === 'web' ? w.enabled : d.enabled;
          items.push(makeItem({ name, action: 'set-enabled', target, sourceSide: resolution, desired: { enabled: desiredEnabled }, reason: `Enablement forced to match ${resolution === 'web' ? 'Web' : 'Desktop'}.`, risk: 'forced-resolution', selectable: true, selectedByDefault: true, autoEligible: false, web: stateSummary(w), desktop: stateSummary(d), base: baseSummary, summary: `${desiredEnabled ? 'Enable' : 'Disable'} ${name} on ${target === 'web' ? 'Web' : 'Desktop'} to match ${resolution === 'web' ? 'Web' : 'Desktop'}` }));
        } else if (direction !== 'bidirectional') {
          const target = allowedTarget[0];
          if (target === 'web') {
            if (w.enabled !== d.enabled) items.push(makeItem({ name, action: 'set-enabled', target: 'web', sourceSide: 'desktop', desired: { enabled: d.enabled }, reason: 'Web enablement differs from the Desktop source.', risk: null, selectable: true, selectedByDefault: true, autoEligible: autoAllowed, web: stateSummary(w), desktop: stateSummary(d), base: baseSummary, summary: `${d.enabled ? 'Enable' : 'Disable'} ${name} on Web to match Desktop` }));
          } else if (w.enabled !== d.enabled) {
            items.push(makeItem({ name, action: 'set-enabled', target: 'desktop', sourceSide: 'web', desired: { enabled: w.enabled }, reason: 'Desktop enablement differs from the Web source.', risk: null, selectable: true, selectedByDefault: true, autoEligible: autoAllowed, web: stateSummary(w), desktop: stateSummary(d), base: baseSummary, summary: `${w.enabled ? 'Enable' : 'Disable'} ${name} on Desktop to match Web` }));
          }
        } else {
          const diff = enabledConflict(name, w, d, baseEntry);
          if (diff?.conflict) {
            items.push(makeItem({ name, action: 'conflict', target: 'none', conflict: { kind: 'enablement-conflict', web: stateSummary(w), desktop: stateSummary(d), base: baseSummary }, reason: 'Both sides changed enablement since the last sync.', selectable: false, web: stateSummary(w), desktop: stateSummary(d), base: baseSummary, summary: `${name}: enablement conflict (Web ${w.enabled ? 'on' : 'off'}, Desktop ${d.enabled ? 'on' : 'off'})` }));
          } else if (diff?.target) {
            items.push(makeItem({ name, action: 'set-enabled', target: diff.target, sourceSide: diff.target === 'desktop' ? 'web' : 'desktop', desired: { enabled: diff.desiredEnabled }, reason: 'Enablement follows the side that changed since the last sync.', risk: null, selectable: true, selectedByDefault: true, autoEligible: autoAllowed, web: stateSummary(w), desktop: stateSummary(d), base: baseSummary, summary: `${diff.desiredEnabled ? 'Enable' : 'Disable'} ${name} on ${diff.target === 'desktop' ? 'Desktop' : 'Web'}` }));
          } else {
            matched.push({ name, action: 'baseline' });
          }
        }
      } else {
        matched.push({ name, action: 'baseline' });
      }
      continue;
    }

    const resolution = resolutions[name];
    if (!sameVersion(w, d)) {
      const cmp = compareSemver(w.version, d.version);
      if (cmp === null) {
        items.push(makeItem({ name, action: 'conflict', target: 'none', conflict: { kind: 'version-uncomparable', web: stateSummary(w), desktop: stateSummary(d), base: baseSummary }, reason: 'Versions are not comparable semantic versions.', selectable: false, web: stateSummary(w), desktop: stateSummary(d), base: baseSummary, summary: `${name}: version conflict Web ${w.version ?? '?'} vs Desktop ${d.version ?? '?'}` }));
        continue;
      }
      if (resolution === 'web' || resolution === 'desktop') {
        const sourceSide = resolution;
        const source = sourceOf[sourceSide];
        const target = sourceSide === 'web' ? 'desktop' : 'web';
        const risk = sourceRisk(source, normalized);
        if (risk) { items.push(makeItem({ name, action: 'conflict', target: 'none', conflict: { kind: 'source-risk', risk, web: stateSummary(w), desktop: stateSummary(d) }, risk, reason: `Preferred source is blocked (${risk}).`, selectable: false, web: stateSummary(w), desktop: stateSummary(d), summary: `${name}: forced source blocked (${risk})` })); continue; }
        const downgrade = compareSemver(source.version, sourceOf[target].version) < 0;
        items.push(makeItem({ name, action: 'update', target, sourceSide, desired: { version: source.version, source: redactSpec(source.source), sourceType: source.sourceType, enabled: source.enabled }, reason: `Resolution forced to match ${sourceSide === 'web' ? 'Web' : 'Desktop'}.`, risk: downgrade ? 'downgrade-forced' : 'forced-resolution', selectable: true, selectedByDefault: true, autoEligible: false, web: stateSummary(w), desktop: stateSummary(d), base: baseSummary, summary: `Set ${name} on ${target === 'web' ? 'Web' : 'Desktop'} to ${source.version} from ${sourceSide === 'web' ? 'Web' : 'Desktop'}` }));
        continue;
      }
      if (direction !== 'bidirectional') {
        const sourceSide = allowedSource[0];
        const target = allowedTarget[0];
        const source = sourceOf[sourceSide];
        const targetEntry = sourceOf[target];
        const cmpTargetToSource = compareSemver(source.version, targetEntry.version);
        if (cmpTargetToSource < 0 && !normalized.allowDowngrade) {
          items.push(makeItem({ name, action: 'conflict', target: 'none', conflict: { kind: 'downgrade-blocked', web: stateSummary(w), desktop: stateSummary(d), base: baseSummary }, risk: 'downgrade', reason: 'Target has a newer version; downgrade is disabled by policy.', selectable: false, web: stateSummary(w), desktop: stateSummary(d), base: baseSummary, summary: `${name}: downgrade on ${target === 'web' ? 'Web' : 'Desktop'} blocked (${targetEntry.version} → ${source.version})` }));
          continue;
        }
        const risk = sourceRisk(source, normalized);
        if (risk) { items.push(makeItem({ name, action: 'conflict', target: 'none', conflict: { kind: 'source-risk', risk, web: stateSummary(w), desktop: stateSummary(d) }, risk, reason: `Source is blocked by policy (${risk}).`, selectable: false, web: stateSummary(w), desktop: stateSummary(d), summary: `${name}: source blocked (${risk})` })); continue; }
        const isDowngrade = cmpTargetToSource > 0;
        items.push(makeItem({ name, action: 'update', target, sourceSide, desired: { version: source.version, source: redactSpec(source.source), sourceType: source.sourceType, enabled: source.enabled }, reason: 'Target differs from the authoritative source side.', risk: isDowngrade ? 'downgrade' : null, selectable: true, selectedByDefault: !isDowngrade, autoEligible: autoAllowed && !isDowngrade, web: stateSummary(w), desktop: stateSummary(d), base: baseSummary, summary: `Update ${name} on ${target === 'web' ? 'Web' : 'Desktop'}: ${targetEntry.version ?? '?'} → ${source.version ?? '?'}` }));
        continue;
      }
      // Bidirectional: highest semantic version wins; never downgrade.
      const sourceSide = cmp > 0 ? 'web' : 'desktop';
      const target = sourceSide === 'web' ? 'desktop' : 'web';
      const source = sourceOf[sourceSide];
      const targetEntry = sourceOf[target];
      const risk = sourceRisk(source, normalized);
      if (risk) { items.push(makeItem({ name, action: 'conflict', target: 'none', conflict: { kind: 'source-risk', risk, web: stateSummary(w), desktop: stateSummary(d) }, risk, reason: `Newer side is blocked by policy (${risk}).`, selectable: false, web: stateSummary(w), desktop: stateSummary(d), summary: `${name}: newer side blocked (${risk})` })); continue; }
      items.push(makeItem({ name, action: 'update', target, sourceSide, desired: { version: source.version, source: redactSpec(source.source), sourceType: source.sourceType, enabled: source.enabled }, reason: 'Both sides have different versions; the higher semantic version wins and is never downgraded.', risk: null, selectable: true, selectedByDefault: true, autoEligible: autoAllowed, web: stateSummary(w), desktop: stateSummary(d), base: baseSummary, summary: `Update ${name} on ${target === 'web' ? 'Web' : 'Desktop'}: ${targetEntry.version ?? '?'} → ${source.version ?? '?'}` }));
      continue;
    }

    // Same version, different source kind/spec.
    if (resolution === 'web' || resolution === 'desktop') {
      const sourceSide = resolution;
      const source = sourceOf[sourceSide];
      const target = sourceSide === 'web' ? 'desktop' : 'web';
      const risk = sourceRisk(source, normalized);
      if (risk) { items.push(makeItem({ name, action: 'conflict', target: 'none', conflict: { kind: 'source-risk', risk, web: stateSummary(w), desktop: stateSummary(d) }, risk, reason: `Preferred source is blocked (${risk}).`, selectable: false, web: stateSummary(w), desktop: stateSummary(d), summary: `${name}: forced source blocked (${risk})` })); continue; }
      items.push(makeItem({ name, action: 'update', target, sourceSide, desired: { version: source.version, source: redactSpec(source.source), sourceType: source.sourceType, enabled: source.enabled }, reason: `Source conflict forced to ${sourceSide === 'web' ? 'Web' : 'Desktop'}.`, risk: 'forced-resolution', selectable: true, selectedByDefault: true, autoEligible: false, web: stateSummary(w), desktop: stateSummary(d), base: baseSummary, summary: `Replace ${name} on ${target === 'web' ? 'Web' : 'Desktop'} with ${sourceSide === 'web' ? 'Web' : 'Desktop'} source` }));
      continue;
    }
    items.push(makeItem({ name, action: 'conflict', target: 'none', conflict: { kind: 'source-mismatch', web: stateSummary(w), desktop: stateSummary(d), base: baseSummary }, reason: 'Same version but different install sources.', selectable: false, web: stateSummary(w), desktop: stateSummary(d), base: baseSummary, summary: `${name}: source conflict (${w.sourceType} vs ${d.sourceType})` }));
  }

  const summary = { install: 0, update: 0, remove: 0, 'set-enabled': 0, conflict: 0, selected: 0, autoEligible: 0 };
  for (const item of items) {
    if (item.action in summary) summary[item.action] += 1;
    if (item.selectable && item.selectedByDefault) summary.selected += 1;
    if (item.autoEligible && item.action !== 'remove') summary.autoEligible += 1;
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: now,
    direction,
    policyRevision: normalized.revision,
    items,
    matched,
    skipped,
    summary,
    resolutions: Object.fromEntries(Object.entries(resolutions).filter(([name, side]) => isPackageName(name) && (side === 'web' || side === 'desktop'))),
  };
}

export function planFingerprint(plan) {
  return canonicalJson({
    direction: plan.direction,
    policyRevision: plan.policyRevision,
    resolutions: plan.resolutions,
    items: plan.items.map((item) => [item.name, item.action, item.target, item.sourceSide, item.desired, item.conflict?.kind ?? null]),
  });
}

export function planItemToOperation(item) {
  if (!item || !item.selectable) return null;
  if (item.action === 'install') {
    return { kind: 'install', name: item.name, target: item.target, spec: installSpecFor({ name: item.name, version: item.desired.version, source: item.desired.source }), version: item.desired.version, enabled: item.desired.enabled !== false };
  }
  if (item.action === 'update') {
    return { kind: 'update', name: item.name, target: item.target, spec: installSpecFor({ name: item.name, version: item.desired.version, source: item.desired.source }), version: item.desired.version, sourceType: item.desired.sourceType, enabled: item.desired.enabled !== false };
  }
  if (item.action === 'remove') return { kind: 'remove', name: item.name, target: item.target, fromVersion: item.web?.version ?? item.desktop?.version ?? null };
  if (item.action === 'set-enabled') return { kind: 'set-enabled', name: item.name, target: item.target, enabled: item.desired.enabled === true };
  return null;
}

export function nextBaseline({ baseline = { entries: {} }, states, plan, now = nowIso() }) {
  const entries = { ...(baseline.entries ?? {}) };
  const web = normalizeStateBundles(states?.web?.bundles ?? []);
  const desktop = normalizeStateBundles(states?.desktop?.bundles ?? []);
  const policy = plan?.policy ?? DEFAULT_POLICY;
  const names = uniqueStrings([...(plan?.matched ?? []).map((m) => m.name), ...(plan?.items ?? []).filter((i) => i.action !== 'conflict').map((i) => i.name)]);
  for (const name of names) {
    if (isProtectedName(name, policy)) continue;
    const w = web[name];
    const d = desktop[name];
    if (w && d && sameArtifact(w, d)) {
      entries[name] = compactObject({ state: 'present', version: w.version, sourceType: w.sourceType, source: redactSpec(w.source), enabled: w.enabled === d.enabled ? w.enabled : (entries[name]?.enabled ?? null), updatedAt: now });
    } else if (!w && !d) {
      entries[name] = { state: 'absent', removedAt: now };
    }
  }
  return { schemaVersion: SCHEMA_VERSION, updatedAt: now, entries };
}

export function summarizePlan(plan) {
  return {
    planId: plan.planId ?? null,
    direction: plan.direction,
    summary: plan.summary,
    items: (plan.items ?? []).map((item) => ({ id: item.id, name: item.name, action: item.action, target: item.target, summary: item.summary, risk: item.risk ?? null, selectable: item.selectable, selectedByDefault: item.selectedByDefault, autoEligible: item.autoEligible, conflict: item.conflict?.kind ?? null })),
    matched: (plan.matched ?? []).map((m) => m.name),
    skipped: plan.skipped ?? [],
  };
}
