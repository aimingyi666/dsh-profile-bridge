/* global window, document, fetch, navigator */
/**
 * dsh-profile-bridge browser half: one settings section that previews,
 * selects, applies and rolls back profile plugin sync through the host API.
 */
window.__ModuleLoader__.load({
  id: 'dsh-profile-bridge',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef } = React;

    const TEXT = {
      zh: {
        nav: '插件同步',
        title: 'Web ↔ Desktop 插件双向同步',
        subtitle: '只通过两侧官方插件管理器操作；不同步配置、凭据、会话或插件数据。',
        refresh: '刷新状态',
        local: '当前', peer: '对端', online: '在线', offline: '离线', notPaired: '未安装/未配对', bundles: '个插件',
        direction: '同步方向', bidirectional: '双向（高版本胜出，不降级）', webToDesktop: '仅 Web → Desktop', desktopToWeb: '仅 Desktop → Web',
        scan: '检查差异', scanning: '检查中…', apply: '同步选中', applying: '同步中…', rollback: '回滚上次', rollingBack: '回滚中…',
        policy: '同步策略', autoSync: '自动同步已标记 shared 的安全变更', autoShareNew: '自动共享新插件（谨慎）', syncEnablement: '同步启用/停用状态',
        policyHint: '删除、降级、本地路径包和安装脚本永远需要人工确认；同步插件自身受保护。',
        plan: '差异预览', noPlan: '还没有预览。点击「检查差异」生成计划，不会修改任何 profile。',
        expires: '计划有效期至', rev: '策略版本',
        package: '插件', web: 'Web', desktop: 'Desktop', action: '建议动作', reason: '原因 / 风险',
        matched: '两侧已一致', skipped: '按策略跳过', conflicts: '冲突', install: '安装', update: '更新', remove: '移除', enabled: '设置启停', conflict: '冲突',
        on: '启用', off: '停用', none: '—', selected: '已选', items: '项', noItems: '没有需要处理的差异。',
        choose: '裁决', preferWeb: '以 Web 为准', preferDesktop: '以 Desktop 为准', replan: '按裁决重新生成计划',
        success: '同步完成', pending: '任务已排队，等待对端上线/处理', blocked: '对端离线，未做任何更改；等对端上线后重新应用计划', peerOffline: '对端离线', failed: '同步失败', rolledBack: '已回滚', needsRepair: '需要人工修复', partial: '批次未完成',
        jobs: '最近任务', noJobs: '暂无任务', backupHint: '每个任务执行前会在共享目录 backups/ 下保存本地 profile 清单备份；失败自动反向回滚。',
        peerMissing: '对端尚未配对。可一键把同版本桥接插件自动安装到对端 profile；若对端应用正在运行，安装后需重启一次。',
        bootstrap: '自动安装到对端', bootstrapping: '正在安装到对端…', bootstrapDone: '已自动安装到对端 profile；请重启对端应用完成配对。',
        versionMismatch: '两侧同步插件版本不一致，请先在两侧分别升级到同版本。',
        loadError: '无法读取状态', autoRefresh: '页面打开期间每 2.5 秒刷新状态',
      },
      en: {
        nav: 'Plugin sync',
        title: 'Web ↔ Desktop bidirectional plugin sync',
        subtitle: 'Mutations go only through each side’s official plugin manager. Config, credentials, sessions and plugin data are never synced.',
        refresh: 'Refresh status',
        local: 'Local', peer: 'Peer', online: 'online', offline: 'offline', notPaired: 'not installed / unpaired', bundles: 'plugins',
        direction: 'Direction', bidirectional: 'Bidirectional (higher version wins, never downgrade)', webToDesktop: 'Web → Desktop only', desktopToWeb: 'Desktop → Web only',
        scan: 'Check differences', scanning: 'Checking…', apply: 'Apply selected', applying: 'Applying…', rollback: 'Rollback last', rollingBack: 'Rolling back…',
        policy: 'Policy', autoSync: 'Auto-sync safe changes for explicitly shared packages', autoShareNew: 'Auto-share newly installed plugins (caution)', syncEnablement: 'Sync enabled/disabled state',
        policyHint: 'Removal, downgrade, local-path packages and install scripts always require confirmation. The bridge itself is protected.',
        plan: 'Difference preview', noPlan: 'No preview yet. Click “Check differences” to build a plan; neither profile is modified.',
        expires: 'Plan expires', rev: 'Policy rev',
        package: 'Plugin', web: 'Web', desktop: 'Desktop', action: 'Suggested action', reason: 'Reason / risk',
        matched: 'already identical', skipped: 'skipped by policy', conflicts: 'conflicts', install: 'install', update: 'update', remove: 'remove', enabled: 'set enabled', conflict: 'conflict',
        on: 'enabled', off: 'disabled', none: '—', selected: 'selected', items: 'items', noItems: 'No differences need action.',
        choose: 'Resolve', preferWeb: 'Prefer Web', preferDesktop: 'Prefer Desktop', replan: 'Re-plan with resolutions',
        success: 'Sync succeeded', pending: 'Queued; waiting for the peer to come online or finish', blocked: 'Peer is offline; nothing changed. Apply the plan again once it is online.', peerOffline: 'Peer offline', failed: 'Sync failed', rolledBack: 'rolled back', needsRepair: 'needs manual repair', partial: 'Batch incomplete',
        jobs: 'Recent jobs', noJobs: 'No jobs yet', backupHint: 'Before each job, local profile manifests are copied under backups/ in the shared directory; failures roll back inverse operations automatically.',
        peerMissing: 'The peer is not paired yet. Auto-install this bridge version into the peer profile with one click; if that app is already running, restart it once afterward.',
        bootstrap: 'Auto-install on peer', bootstrapping: 'Installing on peer…', bootstrapDone: 'Installed into the peer profile; restart that app once to finish pairing.',
        versionMismatch: 'The bridge versions differ. Update both sides to the same version first.',
        loadError: 'Cannot read status', autoRefresh: 'Status refreshes every 2.5 s while this page is open',
      },
    };

    const CSS = `
.dpb-root{max-width:1080px;margin:0 auto;padding:18px 20px 40px;color:var(--dsw-alias-label-primary,inherit);font-size:13px;line-height:1.5}
.dpb-root *{box-sizing:border-box}
.dpb-title{font-size:20px;font-weight:650;margin:0 0 4px}
.dpb-sub{opacity:.68;margin:0 0 14px}
.dpb-card{border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:12px;padding:14px 16px;margin:10px 0;background:color-mix(in srgb,currentColor 2.5%,transparent)}
.dpb-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.dpb-between{justify-content:space-between}
.dpb-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;background:color-mix(in srgb,currentColor 8%,transparent);font-size:12px}
.dpb-dot{width:7px;height:7px;border-radius:50%;background:#9ca3af;display:inline-block}
.dpb-dot.ok{background:#10b981}.dpb-dot.warn{background:#f59e0b}.dpb-dot.bad{background:#ef4444}
.dpb-btn{appearance:none;border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:8px;padding:6px 12px;font:inherit;cursor:pointer;background:color-mix(in srgb,currentColor 4%,transparent);color:inherit}
.dpb-btn:hover:not(:disabled){background:color-mix(in srgb,currentColor 10%,transparent)}
.dpb-btn:disabled{opacity:.45;cursor:default}
.dpb-btn.primary{background:#2563eb;border-color:#2563eb;color:#fff}
.dpb-btn.primary:hover:not(:disabled){background:#1d4ed8}
.dpb-btn.danger{border-color:#ef4444;color:#dc2626}
.dpb-select{font:inherit;color:inherit;background:color-mix(in srgb,currentColor 4%,transparent);border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:8px;padding:6px 9px;max-width:100%}
.dpb-table{width:100%;border-collapse:collapse;margin-top:8px}
.dpb-table th{text-align:left;font-weight:600;opacity:.65;padding:6px 8px;border-bottom:1px solid color-mix(in srgb,currentColor 12%,transparent);white-space:nowrap}
.dpb-table td{padding:8px;border-bottom:1px solid color-mix(in srgb,currentColor 8%,transparent);vertical-align:top}
.dpb-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;word-break:break-word}
.dpb-badge{display:inline-block;padding:1px 7px;border-radius:6px;font-size:11px;font-weight:600;background:color-mix(in srgb,currentColor 9%,transparent)}
.dpb-badge.install{background:rgba(16,185,129,.16);color:#059669}
.dpb-badge.update{background:rgba(37,99,235,.15);color:#2563eb}
.dpb-badge.remove{background:rgba(239,68,68,.14);color:#dc2626}
.dpb-badge.set-enabled{background:rgba(139,92,246,.16);color:#7c3aed}
.dpb-badge.conflict{background:rgba(245,158,11,.18);color:#b45309}
.dpb-msg{padding:8px 12px;border-radius:8px;margin:8px 0;background:color-mix(in srgb,#2563eb 10%,transparent);border:1px solid color-mix(in srgb,#2563eb 25%,transparent)}
.dpb-msg.err{background:rgba(239,68,68,.09);border-color:rgba(239,68,68,.3)}
.dpb-msg.ok{background:rgba(16,185,129,.1);border-color:rgba(16,185,129,.3)}
.dpb-muted{opacity:.62}
.dpb-small{font-size:12px}
.dpb-switch{display:flex;align-items:center;gap:8px;padding:5px 0;cursor:pointer}
.dpb-switch input{accent-color:#2563eb}
.dpb-job{display:flex;gap:8px;align-items:center;padding:4px 0;flex-wrap:wrap}
.dpb-scroll{overflow-x:auto}
`;

    async function api(path, options = {}) {
      const response = await fetch(`api/dsh-profile-bridge/${path}`, {
        method: options.method ?? 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json', ...(options.body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
      let payload = null;
      try { payload = await response.json(); } catch { /* handled below */ }
      if (!response.ok || payload?.ok === false) {
        const info = payload?.error ?? { code: `HTTP_${response.status}`, message: `HTTP ${response.status}` };
        const error = new Error(info.message || info.code || 'Request failed');
        error.code = info.code;
        error.details = info.details;
        throw error;
      }
      return payload;
    }

    function formatSide(side, t) {
      if (!side) return h('span', { className: 'dpb-muted' }, t.none);
      return h('div', null,
        h('div', { className: 'dpb-mono' }, side.version ?? '?'),
        h('div', { className: 'dpb-small dpb-muted' }, `${side.enabled ? t.on : t.off} · ${side.sourceType ?? 'registry'}`),
      );
    }

    function statusDot(online, paired) {
      return h('span', { className: `dpb-dot ${!paired ? '' : online ? 'ok' : 'warn'}` });
    }

    function BridgePanel({ t }) {
      const [status, setStatus] = useState(null);
      const [plan, setPlan] = useState(null);
      const [direction, setDirection] = useState('bidirectional');
      const [resolutions, setResolutions] = useState({});
      const [selected, setSelected] = useState(() => new Set());
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [message, setMessage] = useState(null);
      const alive = useRef(true);
      const selectedRef = useRef(selected);
      selectedRef.current = selected;

      const refresh = useCallback(async () => {
        try {
          const next = await api('status');
          if (!alive.current) return;
          setStatus(next);
          setError('');
          if (!plan && next.latestPlan) {
            setPlan(next.latestPlan);
            setDirection(next.latestPlan.direction ?? 'bidirectional');
            setResolutions(next.latestPlan.resolutions ?? {});
            setSelected(new Set(next.latestPlan.items.filter((i) => i.selectable && i.selectedByDefault).map((i) => i.id)));
          }
        } catch (err) {
          if (alive.current) setError(`${t.loadError}: ${err.message}`);
        }
      }, [plan, t]);

      useEffect(() => {
        alive.current = true;
        void refresh();
        const timer = setInterval(() => { void refresh(); }, 2500);
        return () => { alive.current = false; clearInterval(timer); };
      }, [refresh]);

      const run = useCallback(async (name, fn) => {
        setBusy(name);
        setError('');
        setMessage(null);
        try {
          await fn();
        } catch (err) {
          setError(`${err.code ? `[${err.code}] ` : ''}${err.message}`);
        } finally {
          if (alive.current) setBusy('');
        }
      }, []);

      const makePlan = useCallback(() => run('plan', async () => {
        const body = { direction };
        if (Object.keys(resolutions).length > 0) body.resolutions = resolutions;
        const result = await api('plan', { method: 'POST', body });
        if (!alive.current) return;
        setPlan(result.plan);
        setSelected(new Set(result.plan.items.filter((i) => i.selectable && i.selectedByDefault).map((i) => i.id)));
        setMessage({ kind: 'ok', text: `${t.plan}: ${result.plan.items.length} ${t.items}` });
        void refresh();
      }), [direction, resolutions, run, t, refresh]);

      const applySelected = useCallback(() => run('apply', async () => {
        if (!plan) return;
        const result = await api('apply', { method: 'POST', body: { planId: plan.planId, itemIds: [...selectedRef.current], waitMs: 20000 } });
        const statusName = result.coordinator?.status;
        const text = statusName === 'succeeded' ? t.success : statusName === 'pending' ? t.pending : statusName === 'blocked' ? t.blocked : statusName === 'failed' ? `${t.failed}: ${result.coordinator?.error?.message ?? ''}` : statusName === 'needs-manual-repair' ? t.needsRepair : `${t.partial}: ${statusName}`;
        setMessage({ kind: statusName === 'succeeded' ? 'ok' : statusName === 'pending' ? '' : 'err', text });
        if (statusName === 'succeeded' || statusName === 'failed') setPlan(null);
        void refresh();
      }), [plan, run, t, refresh]);

      const rollback = useCallback(() => run('rollback', async () => {
        const result = await api('rollback', { method: 'POST', body: { waitMs: 20000 } });
        const statusName = result.coordinator?.status;
        setMessage({ kind: statusName === 'succeeded' ? 'ok' : statusName === 'pending' ? '' : 'err', text: statusName === 'succeeded' ? t.rolledBack : statusName === 'pending' ? t.pending : `${t.failed}: ${result.coordinator?.error?.message ?? ''}` });
        void refresh();
      }), [run, t, refresh]);

      const bootstrapPeer = useCallback(() => run('bootstrap', async () => {
        const result = await api('bootstrap', { method: 'POST', body: {} });
        setMessage({ kind: result.changed || result.materialized ? 'ok' : '', text: result.message || t.bootstrapDone });
        await refresh();
      }), [run, t, refresh]);

      const togglePolicy = useCallback((key) => run('policy', async () => {
        const current = status?.policy?.[key] === true;
        await api('policy', { method: 'POST', body: { patch: { [key]: !current } } });
        await refresh();
      }), [status, run, refresh]);

      const toggleItem = useCallback((id) => {
        setSelected((previous) => {
          const next = new Set(previous);
          if (next.has(id)) next.delete(id); else next.add(id);
          return next;
        });
      }, []);

      const setResolution = useCallback((name, side) => {
        setResolutions((previous) => {
          const next = { ...previous };
          if (next[name] === side) delete next[name]; else next[name] = side;
          return next;
        });
      }, []);

      if (!status) {
        return h('div', { className: 'dpb-root' }, h('style', null, CSS), h('h2', { className: 'dpb-title' }, t.title), error ? h('div', { className: 'dpb-msg err' }, error) : h('div', { className: 'dpb-muted' }, t.scanning));
      }

      const policy = status.policy;
      const peer = status.peer;
      const peerOnline = status.peerOnline;
      const versionOk = peer?.pluginVersionMatches !== false;
      const conflictItems = (plan?.items ?? []).filter((item) => item.action === 'conflict');
      const actionable = (plan?.items ?? []).filter((item) => item.selectable);
      const selectedCount = actionable.filter((item) => selected.has(item.id)).length;
      const summary = plan?.summary;

      return h('div', { className: 'dpb-root' },
        h('style', null, CSS),
        h('div', { className: 'dpb-row dpb-between' },
          h('div', null, h('h2', { className: 'dpb-title' }, t.title), h('p', { className: 'dpb-sub' }, t.subtitle)),
          h('button', { className: 'dpb-btn', disabled: Boolean(busy), onClick: () => run('refresh', refresh) }, busy === 'refresh' ? '…' : t.refresh),
        ),
        error ? h('div', { className: 'dpb-msg err', role: 'alert' }, error) : null,
        message ? h('div', { className: `dpb-msg ${message.kind ?? ''}`, role: 'status' }, message.text) : null,
        h('div', { className: 'dpb-card' },
          h('div', { className: 'dpb-row dpb-between' },
            h('div', { className: 'dpb-row' },
              h('span', { className: 'dpb-pill' }, h('span', { className: 'dpb-dot ok' }), `${t.local}: ${status.localProfile} · ${status.local.bundleCount} ${t.bundles}`),
              h('span', { className: 'dpb-pill' }, statusDot(peerOnline, Boolean(peer)), `${t.peer}: ${status.peerProfile} · ${peer ? `${peer.bundleCount} ${t.bundles}` : t.notPaired} · ${peer ? (peerOnline ? t.online : t.offline) : '—'}`),
              h('span', { className: 'dpb-pill' }, `v${status.pluginVersion}`),
              h('span', { className: 'dpb-pill' }, `${t.rev} ${policy.revision}`),
            ),
            h('span', { className: 'dpb-small dpb-muted' }, t.autoRefresh),
          ),
          !peer ? h('div', { className: 'dpb-msg' },
            h('div', null, t.peerMissing),
            h('div', { className: 'dpb-row', style: { marginTop: 8 } },
              h('button', { className: 'dpb-btn primary', disabled: Boolean(busy), onClick: bootstrapPeer }, busy === 'bootstrap' ? t.bootstrapping : t.bootstrap),
            ),
          ) : null,
          peer && !versionOk ? h('div', { className: 'dpb-msg err' }, t.versionMismatch) : null,
          status.lastError ? h('div', { className: 'dpb-msg err dpb-small' }, `${status.lastError.code}: ${status.lastError.message}`) : null,
        ),
        h('div', { className: 'dpb-card' },
          h('div', { className: 'dpb-row dpb-between' },
            h('div', { className: 'dpb-row' },
              h('strong', null, t.direction),
              h('select', { className: 'dpb-select', value: direction, disabled: Boolean(busy), onChange: (event) => setDirection(event.target.value) },
                h('option', { value: 'bidirectional' }, t.bidirectional),
                h('option', { value: 'web-to-desktop' }, t.webToDesktop),
                h('option', { value: 'desktop-to-web' }, t.desktopToWeb),
              ),
              h('button', { className: 'dpb-btn primary', disabled: Boolean(busy) || !peer, onClick: makePlan }, busy === 'plan' ? t.scanning : t.scan),
            ),
            h('div', { className: 'dpb-row' },
              h('button', { className: 'dpb-btn primary', disabled: Boolean(busy) || !plan || selectedCount === 0, onClick: applySelected }, busy === 'apply' ? t.applying : `${t.apply} (${selectedCount})`),
              h('button', { className: 'dpb-btn danger', disabled: Boolean(busy) || status.coordinator?.status !== 'succeeded' || Boolean(status.coordinator?.rolledBackAt), onClick: rollback }, busy === 'rollback' ? t.rollingBack : t.rollback),
            ),
          ),
          conflictItems.length > 0 && Object.keys(resolutions).length > 0 ? h('div', { className: 'dpb-row', style: { marginTop: 8 } },
            h('button', { className: 'dpb-btn', disabled: Boolean(busy), onClick: makePlan }, t.replan),
          ) : null,
        ),
        h('div', { className: 'dpb-card' },
          h('strong', null, t.policy),
          h('label', { className: 'dpb-switch' }, h('input', { type: 'checkbox', checked: policy.autoSync === true, disabled: Boolean(busy), onChange: () => togglePolicy('autoSync') }), t.autoSync),
          h('label', { className: 'dpb-switch' }, h('input', { type: 'checkbox', checked: policy.autoShareNew === true, disabled: Boolean(busy), onChange: () => togglePolicy('autoShareNew') }), t.autoShareNew),
          h('label', { className: 'dpb-switch' }, h('input', { type: 'checkbox', checked: policy.syncEnablement === true, disabled: Boolean(busy), onChange: () => togglePolicy('syncEnablement') }), t.syncEnablement),
          h('div', { className: 'dpb-small dpb-muted' }, t.policyHint),
        ),
        h('div', { className: 'dpb-card' },
          h('div', { className: 'dpb-row dpb-between' },
            h('strong', null, t.plan),
            plan ? h('span', { className: 'dpb-small dpb-muted' }, `${t.expires} ${new Date(plan.expiresAt).toLocaleTimeString()}`) : null,
          ),
          !plan ? h('div', { className: 'dpb-muted', style: { marginTop: 8 } }, t.noPlan) : h(React.Fragment, null,
            h('div', { className: 'dpb-row', style: { marginTop: 8 } },
              summary ? h('span', { className: 'dpb-pill' }, `${t.install} ${summary.install} · ${t.update} ${summary.update} · ${t.remove} ${summary.remove} · ${t.enabled} ${summary['set-enabled']} · ${t.conflicts} ${summary.conflict}`) : null,
              h('span', { className: 'dpb-pill' }, `${t.matched}: ${plan.matched?.length ?? 0}`),
              plan.skipped?.length ? h('span', { className: 'dpb-pill' }, `${t.skipped}: ${plan.skipped.length}`) : null,
            ),
            plan.items.length === 0 ? h('div', { className: 'dpb-muted', style: { marginTop: 8 } }, t.noItems) : h('div', { className: 'dpb-scroll' },
              h('table', { className: 'dpb-table' },
                h('thead', null, h('tr', null,
                  h('th', null, ''),
                  h('th', null, t.package),
                  h('th', null, t.web),
                  h('th', null, t.desktop),
                  h('th', null, t.action),
                  h('th', null, t.reason),
                )),
                h('tbody', null, plan.items.map((item) => h('tr', { key: item.id },
                  h('td', null, item.selectable ? h('input', { type: 'checkbox', checked: selected.has(item.id), disabled: Boolean(busy), onChange: () => toggleItem(item.id), 'aria-label': `${t.selected} ${item.name}` }) : null),
                  h('td', null, h('div', { className: 'dpb-mono' }, item.name), item.risk ? h('div', { className: 'dpb-small', style: { color: '#d97706' } }, `⚠ ${item.risk}`) : null),
                  h('td', null, formatSide(item.web, t)),
                  h('td', null, formatSide(item.desktop, t)),
                  h('td', null,
                    h('span', { className: `dpb-badge ${item.action}` }, `${t[item.action] ?? item.action}${item.target && item.target !== 'none' ? ` → ${item.target === 'web' ? 'Web' : 'Desktop'}` : ''}`),
                    item.autoEligible ? h('div', { className: 'dpb-small dpb-muted' }, 'auto') : null,
                  ),
                  h('td', null,
                    h('div', null, item.summary ?? item.reason ?? ''),
                    item.reason && item.reason !== item.summary ? h('div', { className: 'dpb-small dpb-muted' }, item.reason) : null,
                    item.action === 'conflict' ? h('div', { className: 'dpb-row', style: { marginTop: 6 } },
                      h('span', { className: 'dpb-small dpb-muted' }, t.choose),
                      h('button', { className: `dpb-btn dpb-small ${resolutions[item.name] === 'web' ? 'primary' : ''}`, disabled: Boolean(busy), onClick: () => setResolution(item.name, 'web') }, t.preferWeb),
                      h('button', { className: `dpb-btn dpb-small ${resolutions[item.name] === 'desktop' ? 'primary' : ''}`, disabled: Boolean(busy), onClick: () => setResolution(item.name, 'desktop') }, t.preferDesktop),
                    ) : null,
                  ),
                ))),
              ),
            ),
            h('div', { className: 'dpb-small dpb-muted', style: { marginTop: 10 } }, t.backupHint),
          ),
        ),
        h('div', { className: 'dpb-card' },
          h('strong', null, t.jobs),
          !status.jobs?.length ? h('div', { className: 'dpb-muted', style: { marginTop: 6 } }, t.noJobs) : status.jobs.map((job) => h('div', { className: 'dpb-job', key: job.jobId },
            h('span', { className: `dpb-dot ${job.status === 'success' ? 'ok' : job.status === 'pending' ? 'warn' : 'bad'}` }),
            h('span', { className: 'dpb-mono' }, job.jobId),
            h('span', null, `${job.originProfile} → ${job.targetProfile} · ${job.opCount} ${t.items} · ${job.status}`),
            job.error ? h('span', { className: 'dpb-small', style: { color: '#dc2626' } }, job.error.message ?? job.error.code) : null,
          )),
        ),
      );
    }

    function languageOf(ctx) {
      const raw = ctx.get?.('locale')?.language ?? ctx.get?.('locale')?.locale ?? (typeof navigator !== 'undefined' ? navigator.language : 'en');
      return String(raw ?? 'en').toLowerCase().startsWith('zh') ? 'zh' : 'en';
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const lang = languageOf(ctx);
        const t = TEXT[lang] ?? TEXT.en;
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-profile-bridge',
          order: 86,
          label: () => t.nav,
        }, () => h(BridgePanel, { t })));
      },
    };
  },
});
