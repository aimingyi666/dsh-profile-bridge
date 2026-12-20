/**
 * dsh-profile-bridge host half.
 *
 * Registers the sync service, authenticated same-origin API and optional
 * agent tools. It never patches DSH itself and never edits profile files.
 */

import { ProfileBridgeService, BridgeError, APP_VERSION, errorInfo } from './src/service.js';
import { DIRECTIONS, LIMITS, summarizePlan } from './src/core.js';

export const name = 'dsh-profile-bridge';
export { ProfileBridgeService, BridgeError, APP_VERSION };

const API = '/api/dsh-profile-bridge';

function jsonResponse(body, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

function errorResponse(error) {
  if (error instanceof BridgeError) {
    const status = {
      INVALID_POLICY: 400, INVALID_PLAN_ID: 400, INVALID_ITEM_IDS: 400, INVALID_TARGET: 400,
      PLAN_NOT_FOUND: 404, PEER_NOT_FOUND: 404, NOTHING_TO_ROLLBACK: 404, ALREADY_ROLLED_BACK: 404,
      STALE_PLAN: 409, PLAN_EXPIRED: 410, SYNC_BUSY: 423, POLICY_BUSY: 423, BATCH_TOO_LARGE: 413,
      AUTO_SYNC_DISABLED: 409, CORRUPT_STATE: 500, NO_PLUGIN_MANAGER: 503, UNSUPPORTED_PROFILE: 400,
    }[error.code] ?? 500;
    return jsonResponse({ ok: false, error: { code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) } }, status);
  }
  return jsonResponse({ ok: false, error: { code: 'INTERNAL_ERROR', message: String(error?.message ?? error).slice(0, 1200) } }, 500);
}

async function readJsonRequest(request) {
  const text = await request.text();
  if (Buffer.byteLength(text, 'utf8') > LIMITS.maxJsonBytes) throw new BridgeError('BODY_TOO_LARGE', `Request body exceeds ${LIMITS.maxJsonBytes} bytes`);
  if (!text.trim()) return {};
  let value;
  try { value = JSON.parse(text); } catch { throw new BridgeError('INVALID_JSON', 'Request body must be valid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BridgeError('INVALID_BODY', 'Request body must be a JSON object');
  return value;
}

function requireMethod(request, methods) {
  if (!methods.includes(request.method)) {
    const error = new BridgeError('METHOD_NOT_ALLOWED', `Use ${methods.join(' or ')} for this endpoint`);
    error.httpStatus = 405;
    throw error;
  }
}

function registerRoutes(ctx, service) {
  const routes = [
    {
      path: `${API}/status`, methods: ['GET'], requestBody: 'buffered',
      fetch: async (request) => {
        try { requireMethod(request, ['GET']); return jsonResponse(await service.status()); } catch (error) { return errorResponse(error); }
      },
    },
    {
      path: `${API}/doctor`, methods: ['GET'], requestBody: 'buffered',
      fetch: async (request) => {
        try { requireMethod(request, ['GET']); return jsonResponse(await service.doctor()); } catch (error) { return errorResponse(error); }
      },
    },
    {
      path: `${API}/plan`, methods: ['POST'], requestBody: 'buffered',
      fetch: async (request) => {
        try {
          requireMethod(request, ['POST']);
          const body = await readJsonRequest(request);
          const direction = body.direction ?? 'bidirectional';
          if (!DIRECTIONS.includes(direction)) throw new BridgeError('INVALID_DIRECTION', `direction must be one of ${DIRECTIONS.join(', ')}`);
          if (body.resolutions !== undefined && (typeof body.resolutions !== 'object' || body.resolutions === null || Array.isArray(body.resolutions))) throw new BridgeError('INVALID_RESOLUTIONS', 'resolutions must be an object');
          const resolutions = {};
          for (const [name, side] of Object.entries(body.resolutions ?? {})) {
            if (side !== 'web' && side !== 'desktop') throw new BridgeError('INVALID_RESOLUTIONS', `Resolution for ${name} must be web or desktop`);
            resolutions[name] = side;
          }
          const plan = await service.generatePlan({ direction, resolutions });
          return jsonResponse({ ok: true, plan });
        } catch (error) { return errorResponse(error); }
      },
    },
    {
      path: `${API}/apply`, methods: ['POST'], requestBody: 'buffered',
      fetch: async (request) => {
        try {
          requireMethod(request, ['POST']);
          const body = await readJsonRequest(request);
          if (typeof body.planId !== 'string') throw new BridgeError('INVALID_PLAN_ID', 'planId is required');
          if (body.itemIds !== undefined && (!Array.isArray(body.itemIds) || body.itemIds.some((id) => typeof id !== 'string'))) throw new BridgeError('INVALID_ITEM_IDS', 'itemIds must be an array of strings');
          const waitMs = Number.isFinite(body.waitMs) ? Math.min(120000, Math.max(0, body.waitMs)) : service.applyWaitMs;
          const coordinator = await service.applyPlan(body.planId, { itemIds: body.itemIds, waitMs });
          return jsonResponse({ ok: coordinator.status !== 'needs-manual-repair', coordinator });
        } catch (error) { return errorResponse(error); }
      },
    },
    {
      path: `${API}/rollback`, methods: ['POST'], requestBody: 'buffered',
      fetch: async (request) => {
        try {
          requireMethod(request, ['POST']);
          const body = await readJsonRequest(request);
          const waitMs = Number.isFinite(body.waitMs) ? Math.min(120000, Math.max(0, body.waitMs)) : service.applyWaitMs;
          const coordinator = await service.rollbackLast({ waitMs });
          return jsonResponse({ ok: coordinator.status === 'succeeded', coordinator });
        } catch (error) { return errorResponse(error); }
      },
    },
    {
      path: `${API}/policy`, methods: ['POST'], requestBody: 'buffered',
      fetch: async (request) => {
        try {
          requireMethod(request, ['POST']);
          const body = await readJsonRequest(request);
          const policy = await service.updatePolicy(body.patch ?? body);
          return jsonResponse({ ok: true, policy });
        } catch (error) { return errorResponse(error); }
      },
    },
    {
      path: `${API}/bootstrap`, methods: ['POST'], requestBody: 'buffered',
      fetch: async (request) => {
        try {
          requireMethod(request, ['POST']);
          await readJsonRequest(request);
          const result = await service.bootstrapPeer();
          service.bootstrapResult = result;
          return jsonResponse(result);
        } catch (error) { return errorResponse(error); }
      },
    },
  ];
  ctx.effect(() => {
    const disposers = [];
    for (const route of routes) {
      try {
        const dispose = ctx.connection.fetch.register(route);
        if (typeof dispose === 'function') disposers.push(dispose);
      } catch (error) {
        try { ctx.logger?.warn?.(`[dsh-profile-bridge] route ${route.path} failed: ${error.message}`); } catch { /* ignore */ }
      }
    }
    return () => { for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* ignore */ } } };
  }, 'dsh-profile-bridge: api routes');
}

function stringOutput(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
}

function makeTool({ name: toolName, description, parameters, execute, timeoutMs }) {
  return {
    name: toolName,
    description,
    parameters,
    output: { schema: { type: 'string' }, render: (_args, value) => stringOutput(value) },
    ...(timeoutMs ? { timeoutMs } : {}),
    async execute(args) {
      try {
        const value = await execute(args && typeof args === 'object' ? args : {});
        return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
      } catch (error) {
        return JSON.stringify({ ok: false, error: errorInfo(error) });
      }
    },
  };
}

function registerTools(ctx, service) {
  const tools = [
    makeTool({
      name: 'profile_sync_status',
      description: 'Read dsh-profile-bridge status: local and peer profile heartbeats, sync policy, latest plan and recent jobs. Read-only.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const status = await service.status();
        return JSON.stringify({
          ok: true, localProfile: status.localProfile, peerProfile: status.peerProfile, peerOnline: status.peerOnline, peer: status.peer,
          policy: status.policy, latestPlan: status.latestPlan ? summarizePlan(status.latestPlan) : null,
          bootstrap: status.bootstrap ?? null,
          coordinator: status.coordinator ? { coordId: status.coordinator.coordId, status: status.coordinator.status, error: status.coordinator.error ?? null, items: status.coordinator.items } : null,
          jobs: status.jobs, lastError: status.lastError,
        }, null, 2);
      },
    }),
    makeTool({
      name: 'profile_sync_plan',
      description: 'Preview differences between the Web and Desktop DSH profiles and persist a plan. Does not modify either profile. direction is bidirectional, web-to-desktop or desktop-to-web. resolutions maps a conflicting package name to the preferred side (web or desktop).',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: [...DIRECTIONS], description: 'Sync direction; defaults to bidirectional.' },
          resolutions: { type: 'object', additionalProperties: { type: 'string', enum: ['web', 'desktop'] }, description: 'Conflict package name -> preferred side.' },
        },
        additionalProperties: false,
      },
      async execute(args) {
        const direction = args.direction ?? 'bidirectional';
        if (!DIRECTIONS.includes(direction)) throw new BridgeError('INVALID_DIRECTION', `direction must be one of ${DIRECTIONS.join(', ')}`);
        const plan = await service.generatePlan({ direction, resolutions: args.resolutions ?? {} });
        return JSON.stringify({ ok: true, plan: { ...summarizePlan(plan), planId: plan.planId, createdAt: plan.createdAt, expiresAt: plan.expiresAt, policyRevision: plan.policyRevision, items: plan.items, matched: plan.matched, skipped: plan.skipped } }, null, 2);
      },
    }),
    makeTool({
      name: 'profile_sync_apply',
      description: 'Apply a previously previewed dsh-profile-bridge plan through the official plugin managers. Requires planId from profile_sync_plan. Omit itemIds to apply the default-selected safe items. Never bypasses compatibility checks or install-script approval.',
      parameters: {
        type: 'object',
        properties: {
          planId: { type: 'string', description: 'Plan id returned by profile_sync_plan.' },
          itemIds: { type: 'array', items: { type: 'string' }, description: 'Optional explicit item ids to apply.' },
          waitMs: { type: 'number', description: 'How long to wait for the peer job; pending jobs remain durable.' },
        },
        required: ['planId'],
        additionalProperties: false,
      },
      timeoutMs: 180000,
      async execute(args) {
        const coordinator = await service.applyPlan(args.planId, { itemIds: args.itemIds, waitMs: Number.isFinite(args.waitMs) ? Math.min(120000, Math.max(0, args.waitMs)) : service.applyWaitMs });
        return JSON.stringify({ ok: coordinator.status === 'succeeded' || coordinator.status === 'pending', coordinator }, null, 2);
      },
    }),
    makeTool({
      name: 'profile_sync_rollback',
      description: 'Roll back the latest successful dsh-profile-bridge sync batch on both profiles using recorded inverse operations. Only recorded jobs can be rolled back.',
      parameters: { type: 'object', properties: { waitMs: { type: 'number' } }, additionalProperties: false },
      timeoutMs: 180000,
      async execute(args) {
        const coordinator = await service.rollbackLast({ waitMs: Number.isFinite(args.waitMs) ? Math.min(120000, Math.max(0, args.waitMs)) : service.applyWaitMs });
        return JSON.stringify({ ok: coordinator.status === 'succeeded' || coordinator.status === 'pending', coordinator }, null, 2);
      },
    }),
    makeTool({
      name: 'profile_sync_bootstrap',
      description: 'Automatically install the same dsh-profile-bridge package into the other local DSH profile (Web ↔ Desktop) when it is missing. Writes only the bridge package and its bundle selection into the peer profile; the peer app may need one restart to start its heartbeat.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const result = await service.bootstrapPeer();
        service.bootstrapResult = result;
        return JSON.stringify(result, null, 2);
      },
    }),
  ];
  ctx.effect(() => {
    const disposers = [];
    for (const tool of tools) {
      try {
        const dispose = ctx.tools.register(tool);
        if (typeof dispose === 'function') disposers.push(dispose);
      } catch (error) {
        try { ctx.logger?.warn?.(`[dsh-profile-bridge] tool ${tool.name} failed: ${error.message}`); } catch { /* ignore */ }
      }
    }
    return () => { for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* ignore */ } } };
  }, 'dsh-profile-bridge: agent tools');
}

export function apply(ctx, config = {}) {
  ctx.inject(['pluginManager'], (pluginCtx) => {
    let service;
    try {
      service = new ProfileBridgeService({ manager: pluginCtx.pluginManager, config, logger: ctx.logger ?? console });
    } catch (error) {
      try { ctx.logger?.warn?.(`[dsh-profile-bridge] disabled: ${error.message}`); } catch { /* ignore */ }
      return;
    }
    pluginCtx.effect(() => {
      let disposed = false;
      void service.start().catch((error) => {
        try { ctx.logger?.warn?.(`[dsh-profile-bridge] start failed: ${error.message}`); } catch { /* ignore */ }
      });
      return () => { disposed = true; void service.stop(); };
    }, 'dsh-profile-bridge: worker');
    pluginCtx.inject(['connection'], (connectionCtx) => registerRoutes(connectionCtx, service));
    pluginCtx.inject(['tools'], (toolsCtx) => registerTools(toolsCtx, service));
  });
}
