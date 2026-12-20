# dsh-profile-bridge

Bidirectional plugin sync between the official DeepSeek Harness **Web** (`web` profile) and **Desktop** (`desktop` profile) apps, designed for DSH 0.3.0-rc.x.

## What it does

- Preview differences in versions, sources and enabled state for both profiles.
- Sync additions, safe upgrades, enablement and confirmed removals in either direction.
- Apply every mutation only through that side's official `pluginManager`; never hand-edit another running app's profile.
- Three-way baseline merge: higher semantic version wins, downgrades are blocked, divergent edits become explicit conflicts.
- Durable file-based jobs under `$DSH_HOME/plugin-sync/`, so an offline peer catches up when it returns.
- Pre-job manifest backups, automatic inverse-operation rollback on failure, and explicit rollback of the last successful batch.
- Protected self/core packages, side-only/excluded/shared lists, local-path/mutable-git guards, no install-script auto-approval.
- Settings page **Plugin sync** with live status, selectable diff table, conflict resolution, policy switches and job log.
- Agent tools `profile_sync_status`, `profile_sync_plan`, `profile_sync_apply`, `profile_sync_rollback`.
- Read-only CLI `dsh-profile-bridge status|doctor|version [--json]`.
- Zero runtime dependencies; pure ESM; React supplied by DSH.
- One-sided auto pairing (`autoBootstrap`, on by default): writes the same bridge package and bundle selection into the other local DSH profile automatically; idempotent once present. Restart the peer app once if it was already running.

Only plugin tuples `{name, version, source, enabled}` are synchronized. Plugin configuration, credentials, sessions, workspaces, caches and plugin data are never copied.

## Install

```sh
# Web
dsh plugin --profile web add dsh-profile-bridge
```

For the official Desktop app, add `dsh-profile-bridge` from its **Plugins** page (same version), then restart the app once. Both sides must have the same bridge version.

From a local checkout on Web:

```sh
dsh plugin --profile web add C:\path\to\dsh-profile-bridge
```

## Use

1. Open **Settings → Plugin sync** on either side.
2. Pick a direction and click **Check differences**. Nothing changes yet.
3. Review versions/sources/risks. Resolve conflicts by preferring `web` or `desktop`, then re-plan.
4. Tick items and click **Apply selected**. Removals and Desktop→Web additions are not selected by default.
5. Review the job log. Use **Rollback last** to reverse the latest successful batch.

First-time advice: start with generic plugins both apps can use; put desktop-only voice/shell extensions into `desktopOnly`; leave `autoSync` and `autoShareNew` off until the baseline looks right.

## Policy

Defaults are deliberately conservative: `autoSync=false`, `autoShareNew=false`, `syncEnablement=false`, `allowDowngrade=false`, `allowPathSources=false`, `allowMutableGit=false`, `removeMode=confirm`. `shared` explicitly opts packages into automatic safe sync. See [README.zh.md](README.zh.md) for the full field table and security/limitations notes.

## Test

```sh
npm test
npm run check
```

MIT
