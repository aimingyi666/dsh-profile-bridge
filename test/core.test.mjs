import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_POLICY, normalizePolicy, validatePolicyPatch, compareSemver, classifySource,
  installSpecFor, computePlan, planItemToOperation, nextBaseline, planFingerprint, redactSpec,
} from '../src/core.js';

const b = (name, version, source = `^${version}`, enabled = true) => ({ name, version, source, enabled, installed: true });
const states = (web, desktop) => ({ web: { profile: 'web', bundles: web }, desktop: { profile: 'desktop', bundles: desktop } });
const policy = (patch = {}) => normalizePolicy({ ...DEFAULT_POLICY, ...patch }, DEFAULT_POLICY);

test('semver precedence handles releases, prereleases and invalid versions', () => {
  assert.equal(compareSemver('1.2.3', '1.2.3'), 0);
  assert.equal(compareSemver('1.2.4', '1.2.3'), 1);
  assert.equal(compareSemver('1.10.0', '1.9.9'), 1);
  assert.equal(compareSemver('1.0.0-beta.2', '1.0.0-beta.11'), -1);
  assert.equal(compareSemver('1.0.0', '1.0.0-rc.1'), 1);
  assert.equal(compareSemver('not-semver', '1.0.0'), null);
});

test('policy normalization filters invalid package names and validates patches', () => {
  const normalized = normalizePolicy({ autoSync: true, shared: ['b', 'a', 'a', 'BAD NAME'], revision: 4 });
  assert.deepEqual(normalized.shared, ['a', 'b']);
  assert.equal(normalized.autoSync, true);
  assert.equal(normalized.revision, 4);
  assert.equal(validatePolicyPatch({ autoSync: 'yes' }), 'autoSync must be a boolean');
  assert.equal(validatePolicyPatch({ shared: ['not a package'] }), 'shared must be an array of package names');
  assert.equal(validatePolicyPatch({ unknown: true }), 'unknown policy field: unknown');
});

test('source classification and install specs', () => {
  assert.equal(classifySource('^1.0.0').type, 'registry');
  assert.equal(classifySource('link:C:/work/plugin').type, 'path');
  assert.equal(classifySource('C:/work/plugin').type, 'path');
  assert.equal(classifySource('github:owner/repo').pinned, false);
  assert.equal(classifySource('github:owner/repo#' + 'a'.repeat(40)).pinned, true);
  assert.equal(classifySource('https://example.test/pkg.tgz').type, 'tarball');
  assert.equal(installSpecFor(b('pkg', '2.3.4')), 'pkg@2.3.4');
  assert.equal(installSpecFor({ name: 'local-pkg', version: '1.0.0', source: 'link:C:/work/local-pkg' }), 'C:/work/local-pkg');
  assert.match(redactSpec('https://user:secret@example.test/pkg.tgz?token=x'), /^https:\/\/example\.test\/pkg\.tgz\?redacted$/);
});

test('plan previews additions in both directions without auto-pushing desktop unknowns', () => {
  const plan = computePlan({
    states: states([b('shared-a', '1.0.0'), b('desktop-b', '1.0.0'), b('dsh-profile-bridge', '0.1.0')], [b('desktop-b', '1.0.0'), b('desktop-c', '1.0.0')]),
    policy: policy({ desktopOnly: ['desktop-only'], shared: ['shared-a'] }),
    baseline: { entries: {} },
  });
  const a = plan.items.find((i) => i.name === 'shared-a');
  assert.equal(a.action, 'install');
  assert.equal(a.target, 'desktop');
  assert.equal(a.selectedByDefault, true);
  assert.equal(a.autoEligible, true);
  const c = plan.items.find((i) => i.name === 'desktop-c');
  assert.equal(c.action, 'install');
  assert.equal(c.target, 'web');
  assert.equal(c.selectedByDefault, false);
  assert.equal(c.autoEligible, false);
  assert.ok(plan.skipped.some((s) => s.name === 'dsh-profile-bridge' && s.reason === 'protected'));
  assert.deepEqual(plan.matched.map((m) => m.name), ['desktop-b']);
});

test('higher semantic version wins and one-way downgrade is blocked by default', () => {
  const plan = computePlan({ states: states([b('pkg', '1.0.0')], [b('pkg', '1.2.0')]), policy: policy() });
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].action, 'update');
  assert.equal(plan.items[0].target, 'web');
  assert.equal(plan.items[0].desired.version, '1.2.0');
  const oneWay = computePlan({ states: states([b('pkg', '1.0.0')], [b('pkg', '1.2.0')]), policy: policy(), direction: 'web-to-desktop' });
  assert.equal(oneWay.items[0].action, 'conflict');
  assert.equal(oneWay.items[0].conflict.kind, 'downgrade-blocked');
});

test('tombstones propagate removal only for previously synced packages and need explicit selection', () => {
  const base = { entries: { gone: { state: 'present', version: '1.0.0' } } };
  const plan = computePlan({ states: states([b('gone', '1.0.0')], []), baseline: base, policy: policy() });
  assert.equal(plan.items[0].action, 'remove');
  assert.equal(plan.items[0].target, 'web');
  assert.equal(plan.items[0].selectedByDefault, false);
  assert.equal(plan.items[0].autoEligible, false);
  const neverSynced = computePlan({ states: states([b('new-one', '1.0.0')], []), baseline: { entries: {} }, policy: policy() });
  assert.equal(neverSynced.items[0].action, 'install');
  const blocked = computePlan({ states: states([b('gone', '1.0.0')], []), baseline: base, policy: policy({ removeMode: 'never' }) });
  assert.equal(blocked.items[0].action, 'conflict');
  assert.equal(blocked.items[0].conflict.kind, 'removal-blocked');
});

test('enablement follows the side that changed and conflicts are never last-write-wins', () => {
  const base = { entries: { pkg: { state: 'present', version: '1.0.0', enabled: true } } };
  const plan = computePlan({ states: states([b('pkg', '1.0.0', '^1.0.0', false)], [b('pkg', '1.0.0', '^1.0.0', true)]), baseline: base, policy: policy({ syncEnablement: true }) });
  assert.equal(plan.items[0].action, 'set-enabled');
  assert.equal(plan.items[0].target, 'desktop');
  assert.equal(plan.items[0].desired.enabled, false);
  const noBase = computePlan({ states: states([b('pkg', '1.0.0', '^1.0.0', false)], [b('pkg', '1.0.0', '^1.0.0', true)]), baseline: { entries: {} }, policy: policy({ syncEnablement: true }) });
  assert.equal(noBase.items[0].action, 'conflict');
  assert.equal(noBase.items[0].conflict.kind, 'enablement-conflict');
  const resolved = computePlan({ states: states([b('pkg', '1.0.0', '^1.0.0', false)], [b('pkg', '1.0.0', '^1.0.0', true)]), baseline: { entries: {} }, policy: policy({ syncEnablement: true }), resolutions: { pkg: 'desktop' } });
  assert.equal(resolved.items[0].action, 'set-enabled');
  assert.equal(resolved.items[0].target, 'web');
  assert.equal(resolved.items[0].desired.enabled, true);
});

test('source risks block local paths and mutable git unless policy explicitly allows them', () => {
  const local = computePlan({ states: states([{ name: 'local-pkg', version: '1.0.0', source: 'link:C:/work/local-pkg', enabled: true }], []), policy: policy() });
  assert.equal(local.items[0].action, 'conflict');
  assert.equal(local.items[0].risk, 'local-path');
  const allowed = computePlan({ states: states([{ name: 'local-pkg', version: '1.0.0', source: 'link:C:/work/local-pkg', enabled: true }], []), policy: policy({ allowPathSources: true }) });
  assert.equal(allowed.items[0].action, 'install');
  assert.equal(planItemToOperation(allowed.items[0]).spec, 'C:/work/local-pkg');
  const git = computePlan({ states: states([{ name: 'git-pkg', version: '1.0.0', source: 'github:owner/repo', enabled: true }], []), policy: policy() });
  assert.equal(git.items[0].action, 'conflict');
  assert.equal(git.items[0].risk, 'mutable-git');
  const pinned = computePlan({ states: states([{ name: 'git-pkg', version: '1.0.0', source: `github:owner/repo#${'b'.repeat(40)}`, enabled: true }], []), policy: policy() });
  assert.equal(pinned.items[0].action, 'install');
});

test('same-version source conflicts require an explicit resolution', () => {
  const web = [{ name: 'pkg', version: '1.0.0', source: '^1.0.0', enabled: true }];
  const desktop = [{ name: 'pkg', version: '1.0.0', source: 'github:owner/repo#' + 'c'.repeat(40), enabled: true }];
  const conflict = computePlan({ states: states(web, desktop), policy: policy() });
  assert.equal(conflict.items[0].action, 'conflict');
  assert.equal(conflict.items[0].conflict.kind, 'source-mismatch');
  const forced = computePlan({ states: states(web, desktop), policy: policy(), resolutions: { pkg: 'desktop' } });
  assert.equal(forced.items[0].action, 'update');
  assert.equal(forced.items[0].target, 'web');
  assert.equal(forced.items[0].sourceSide, 'desktop');
});

test('baseline update records matched versions and absence tombstones', () => {
  const baseline = { entries: { gone: { state: 'present', version: '1.0.0' } } };
  const plan = computePlan({ states: states([b('same', '1.0.0')], [b('same', '1.0.0')]), baseline, policy: policy() });
  const next = nextBaseline({ baseline, states: states([b('same', '1.0.0')], [b('same', '1.0.0')]), plan: { ...plan, policy: policy() }, now: '2026-01-01T00:00:00.000Z' });
  assert.equal(next.entries.same.state, 'present');
  assert.equal(next.entries.gone.state, 'absent');
  assert.equal(next.entries.gone.removedAt, '2026-01-01T00:00:00.000Z');
});

test('plan fingerprint is stable across regeneration', () => {
  const input = { states: states([b('a', '1.0.0')], [b('a', '2.0.0')]), policy: policy() };
  assert.equal(planFingerprint(computePlan(input)), planFingerprint(computePlan(input)));
});
