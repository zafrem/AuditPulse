import express from 'express';
import { safeEqual } from './auth.js';
import type { AuditPulseStore } from './db.js';
import {
  computeEffectiveAssetMetadata,
  detectParentCycle,
  matchesTagFilter,
  resolveAliasKey,
  validateTagValue,
  type TagValue,
} from './engine/assetTags.js';
import { decryptCollectorConfig } from './engine/collectorConfig.js';
import { validateInventoryInput, type InventorySystem } from './engine/inventory.js';

const MAX_BULK_ITEMS = 500;

function normalizeIp(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (trimmed.startsWith('::ffff:')) return trimmed.slice('::ffff:'.length);
  return trimmed;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    num = (num << 8) | n;
  }
  return num >>> 0;
}

function ipMatchesCidrList(clientIp: string, cidrList: string): boolean {
  const ip = normalizeIp(clientIp);
  if (!ip) return false;
  const entries = cidrList
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (entries.length === 0) return true;
  const ipInt = ipv4ToInt(ip);
  for (const entry of entries) {
    if (entry === ip) return true;
    const slash = entry.indexOf('/');
    if (slash > 0 && ipInt !== null) {
      const baseInt = ipv4ToInt(entry.slice(0, slash));
      const bits = Number(entry.slice(slash + 1));
      if (baseInt !== null && Number.isInteger(bits) && bits >= 0 && bits <= 32) {
        const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
        if ((ipInt & mask) === (baseInt & mask)) return true;
      }
    }
  }
  return false;
}

function extractToken(req: express.Request): string {
  const auth = req.headers.authorization ?? '';
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  if (bearer) return bearer[1].trim();
  const apiKey = req.headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.trim()) return apiKey.trim();
  return '';
}

function findAssetByIdentifier(
  systems: InventorySystem[],
  idOrKey: { id?: string; canonicalKey?: string; name?: string },
): InventorySystem | undefined {
  if (idOrKey.id) {
    const byId = systems.find((s) => s.id === idOrKey.id);
    if (byId) return byId;
  }
  if (idOrKey.canonicalKey) {
    const needle = idOrKey.canonicalKey.trim().toLowerCase();
    const byKey = systems.find((s) => s.canonicalKey && s.canonicalKey.trim().toLowerCase() === needle);
    if (byKey) return byKey;
  }
  if (idOrKey.name) {
    const needle = idOrKey.name.trim().toLowerCase();
    const byName = systems.find((s) => s.name.trim().toLowerCase() === needle);
    if (byName) return byName;
  }
  return undefined;
}

function resolveAnyKey(systems: InventorySystem[], raw: string): InventorySystem | undefined {
  const v = raw.trim();
  if (!v) return undefined;
  return (
    findAssetByIdentifier(systems, { id: v }) ??
    findAssetByIdentifier(systems, { canonicalKey: v }) ??
    findAssetByIdentifier(systems, { name: v })
  );
}

function upsertExternalAsset(
  store: AuditPulseStore,
  rawBody: unknown,
  actor: string,
):
  | { ok: true; action: 'created' | 'updated'; asset: InventorySystem }
  | { ok: false; status: number; message: string } {
  const body = (rawBody ?? {}) as Record<string, unknown>;
  const systems = store.listInventory();

  const existing = findAssetByIdentifier(systems, {
    id: typeof body.id === 'string' ? body.id.trim() : undefined,
    canonicalKey: typeof body.canonicalKey === 'string' ? body.canonicalKey.trim() : undefined,
    name: typeof body.name === 'string' ? body.name.trim() : undefined,
  });

  // parentKey(상위 자산의 canonicalKey 또는 name)를 parentId로 해석
  let resolvedParentId: string | null | undefined =
    typeof body.parentId === 'string' ? body.parentId.trim() || null : body.parentId === null ? null : undefined;
  if (resolvedParentId === undefined && typeof body.parentKey === 'string' && body.parentKey.trim()) {
    const parent = resolveAnyKey(systems, body.parentKey);
    if (!parent) {
      return { ok: false, status: 400, message: `상위 자산(parentKey)을 찾을 수 없습니다: ${body.parentKey}` };
    }
    resolvedParentId = parent.id;
  }

  const mergedInput = {
    name: body.name ?? existing?.name,
    type: body.type ?? existing?.type,
    environment: body.environment ?? existing?.environment ?? 'PROD',
    owner: body.owner ?? existing?.owner ?? '',
    hasPersonalData: body.hasPersonalData !== undefined ? body.hasPersonalData : existing?.hasPersonalData ?? false,
    note: body.note ?? existing?.note ?? '',
    canonicalKey: body.canonicalKey !== undefined ? body.canonicalKey : existing?.canonicalKey ?? '',
    parentId: resolvedParentId !== undefined ? resolvedParentId : existing?.parentId ?? null,
    managementStatus: body.managementStatus ?? existing?.managementStatus ?? 'MANAGED',
  };

  const parsed = validateInventoryInput(mergedInput);
  if (!parsed.ok) return { ok: false, status: 400, message: parsed.message };

  if (parsed.value.parentId) {
    if (!systems.some((s) => s.id === parsed.value.parentId)) {
      return { ok: false, status: 400, message: '지정한 상위 시스템(parentId)을 찾을 수 없습니다.' };
    }
    if (existing && detectParentCycle(existing.id, parsed.value.parentId, systems)) {
      return { ok: false, status: 400, message: '상위 시스템(parentId)에 순환 참조가 발생합니다.' };
    }
  }

  const defs = store.listTagDefinitions(false);
  const defByKey = new Map(defs.map((d) => [d.key, d]));

  // managed 태그 사전 검증 (저장 전 검증해 실패 시 부분 반영 방지)
  let validatedManagedTags: Array<{ key: string; value: TagValue }> | null = null;
  if (body.tags !== undefined) {
    if (!body.tags || typeof body.tags !== 'object' || Array.isArray(body.tags)) {
      return { ok: false, status: 400, message: 'tags는 key-value 객체여야 합니다.' };
    }
    validatedManagedTags = [];
    for (const [k, rawVal] of Object.entries(body.tags as Record<string, unknown>)) {
      if (rawVal === null || rawVal === undefined || rawVal === '' || (Array.isArray(rawVal) && rawVal.length === 0)) continue;
      const canonicalTagKey = resolveAliasKey(k, defs);
      const def = defByKey.get(canonicalTagKey);
      if (!def) {
        return { ok: false, status: 400, message: `사전에 등록되지 않은 태그 키입니다: ${k}` };
      }
      const check = validateTagValue(def, rawVal, parsed.value.type);
      if (!check.ok) return { ok: false, status: 400, message: check.message };
      validatedManagedTags.push({ key: def.key, value: check.value });
    }
  }

  let saved: InventorySystem | null;
  try {
    saved = store.saveInventorySystem(parsed.value, existing?.id);
  } catch {
    return { ok: false, status: 409, message: '같은 이름의 시스템이 이미 있습니다.' };
  }
  if (!saved) return { ok: false, status: 500, message: '자산 저장에 실패했습니다.' };

  if (validatedManagedTags !== null) {
    store.replaceManagedAssetTags(saved.id, validatedManagedTags, actor);
  }

  // observedTags는 외부 원본 태그로 별칭 정규화 후 보존 (미등록 키도 허용)
  if (body.observedTags && typeof body.observedTags === 'object' && !Array.isArray(body.observedTags)) {
    for (const [rawKey, rawVal] of Object.entries(body.observedTags as Record<string, unknown>)) {
      if (rawVal === null || rawVal === undefined || rawVal === '') continue;
      const key = resolveAliasKey(rawKey, defs);
      if (!key || key.startsWith('scope:')) continue;
      const val: TagValue = Array.isArray(rawVal)
        ? rawVal.map((x) => String(x))
        : typeof rawVal === 'number' || typeof rawVal === 'boolean'
          ? rawVal
          : String(rawVal);
      store.upsertAssetTag(saved.id, key, val, 'observed', actor);
    }
  }

  const action: 'created' | 'updated' = existing ? 'updated' : 'created';
  store.addAuditLog(
    actor,
    action === 'created' ? 'EXT_ASSET_CREATED' : 'EXT_ASSET_UPDATED',
    saved.id,
    `${saved.name} (${saved.type}, key=${saved.canonicalKey || '-'})`,
  );
  return { ok: true, action, asset: saved };
}

function deleteExternalAsset(
  store: AuditPulseStore,
  target: InventorySystem,
  actor: string,
  soft: boolean,
): 'deleted' | 'decommissioned' {
  if (soft) {
    store.saveInventorySystem(
      {
        name: target.name,
        type: target.type,
        environment: target.environment,
        owner: target.owner,
        hasPersonalData: target.hasPersonalData,
        note: target.note,
        parentId: target.parentId,
        canonicalKey: target.canonicalKey,
        managementStatus: 'DECOMMISSIONED',
      },
      target.id,
    );
    store.addAuditLog(actor, 'EXT_ASSET_DECOMMISSIONED', target.id, `${target.name} (soft delete)`);
    return 'decommissioned';
  }
  store.deleteInventorySystem(target.id);
  store.addAuditLog(actor, 'EXT_ASSET_DELETED', target.id, `${target.name} (key=${target.canonicalKey || '-'})`);
  return 'deleted';
}

/**
 * 외부 시스템(CI/CD, Terraform, CMDB, sidecar)용 자산 CRUD API.
 * - 인증: UI에서 등록·암호화한 `WEBHOOK_INGEST` 수집기 설정의 `sharedSecret` (`Authorization: Bearer <secret>` 또는 `X-API-Key: <secret>`).
 * - 이 토큰은 오직 `/api/v1/external/assets`에만 유효하며 다른 관리자 API에는 접근할 수 없다.
 */
export function createExternalAssetsRouter(store: AuditPulseStore): express.Router {
  const router = express.Router();

  router.use((req, res, next) => {
    const token = extractToken(req);
    if (!token) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).json({ message: '외부 API 인증 토큰이 필요합니다. (Authorization: Bearer <secret> 또는 X-API-Key)' });
      return;
    }

    const webhookConfigs = store.listCollectorConfigs().filter((c) => c.provider === 'WEBHOOK_INGEST' && c.enabled);
    let matchedName: string | null = null;
    let allowedCidr = '';

    for (const cfg of webhookConfigs) {
      try {
        const dec = decryptCollectorConfig(cfg, store.dataDir);
        const secret = dec.secrets.sharedSecret;
        if (secret && safeEqual(token, secret)) {
          matchedName = cfg.name;
          allowedCidr = cfg.config.allowedIpCidr ?? '';
          break;
        }
      } catch {
        // 복호화 불가 설정은 건너뜀
      }
    }

    if (!matchedName) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).json({ message: '유효하지 않은 외부 API 토큰입니다. (활성화된 WEBHOOK_INGEST 수집기 설정을 확인하세요.)' });
      return;
    }

    if (allowedCidr && !ipMatchesCidrList(req.ip ?? req.socket.remoteAddress ?? '', allowedCidr)) {
      res.status(403).json({ message: '허용되지 않은 IP 대역에서의 요청입니다.' });
      return;
    }

    req.actor = { name: `ext:${matchedName}`, role: 'DOMAIN_OWNER' };
    next();
  });

  // 목록 조회
  router.get('/', (req, res) => {
    const allSystems = store.listInventory();
    const idFilter = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    const keyFilter = typeof req.query.canonicalKey === 'string' ? req.query.canonicalKey.trim() : '';
    const nameFilter = typeof req.query.name === 'string' ? req.query.name.trim() : '';
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const tagFilter = typeof req.query.tag === 'string' ? req.query.tag.trim() : '';

    const defs = tagFilter ? store.listTagDefinitions(false) : [];
    const allTags = tagFilter ? store.listAssetTags() : [];
    const allScopes = tagFilter ? store.listAssetScopeDecisions() : [];

    const assets = allSystems.filter((s) => {
      if (idFilter && s.id !== idFilter) return false;
      if (keyFilter && s.canonicalKey.toLowerCase() !== keyFilter.toLowerCase()) return false;
      if (nameFilter && s.name.toLowerCase() !== nameFilter.toLowerCase()) return false;
      if (statusFilter && s.managementStatus !== statusFilter) return false;
      if (tagFilter) {
        const eff = computeEffectiveAssetMetadata(s.id, allSystems, defs, allTags, allScopes);
        const exprs = tagFilter.split(',').map((x) => x.trim()).filter(Boolean);
        if (!exprs.every((e) => matchesTagFilter(eff, e))) return false;
      }
      return true;
    });

    res.json({ assets, count: assets.length });
  });

  // 단건 추가/수정 (Upsert)
  router.post('/', (req, res) => {
    const actor = req.actor?.name ?? 'ext:unknown';
    const result = upsertExternalAsset(store, req.body, actor);
    if (!result.ok) {
      res.status(result.status).json({ message: result.message });
      return;
    }
    const effective = computeEffectiveAssetMetadata(
      result.asset.id,
      store.listInventory(),
      store.listTagDefinitions(false),
      store.listAssetTags(),
      store.listAssetScopeDecisions(),
    );
    res.status(result.action === 'created' ? 201 : 200).json({ action: result.action, asset: result.asset, effective });
  });

  // 배치 추가/수정/삭제 (최대 500건)
  router.post('/bulk', (req, res) => {
    const actor = req.actor?.name ?? 'ext:unknown';
    const body = (req.body ?? {}) as { upsert?: unknown[]; delete?: unknown[] };
    const upserts = Array.isArray(body.upsert) ? body.upsert : [];
    const deletes = Array.isArray(body.delete) ? body.delete : [];
    if (upserts.length + deletes.length === 0) {
      res.status(400).json({ message: 'upsert 또는 delete 배열이 필요합니다.' });
      return;
    }
    if (upserts.length + deletes.length > MAX_BULK_ITEMS) {
      res.status(400).json({ message: `한 번에 최대 ${MAX_BULK_ITEMS}건까지 처리할 수 있습니다.` });
      return;
    }

    let created = 0;
    let updated = 0;
    let deleted = 0;
    let decommissioned = 0;
    const errors: Array<{ op: 'upsert' | 'delete'; index: number; message: string }> = [];

    upserts.forEach((item, index) => {
      const r = upsertExternalAsset(store, item, actor);
      if (!r.ok) errors.push({ op: 'upsert', index, message: r.message });
      else if (r.action === 'created') created += 1;
      else updated += 1;
    });

    deletes.forEach((item, index) => {
      const d = (item ?? {}) as { id?: string; canonicalKey?: string; name?: string; mode?: string };
      const target = findAssetByIdentifier(store.listInventory(), {
        id: typeof d.id === 'string' ? d.id.trim() : undefined,
        canonicalKey: typeof d.canonicalKey === 'string' ? d.canonicalKey.trim() : undefined,
        name: typeof d.name === 'string' ? d.name.trim() : undefined,
      });
      if (!target) {
        errors.push({ op: 'delete', index, message: '삭제할 자산을 찾을 수 없습니다.' });
        return;
      }
      const outcome = deleteExternalAsset(store, target, actor, d.mode === 'soft');
      if (outcome === 'decommissioned') decommissioned += 1;
      else deleted += 1;
    });

    res.status(errors.length > 0 && created + updated + deleted + decommissioned === 0 ? 400 : 200).json({
      created,
      updated,
      deleted,
      decommissioned,
      errors,
    });
  });

  // 쿼리 파라미터 기반 삭제 (ARN처럼 '/'가 포함된 canonicalKey에 유용)
  router.delete('/', (req, res) => {
    const actor = req.actor?.name ?? 'ext:unknown';
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : undefined;
    const canonicalKey = typeof req.query.canonicalKey === 'string' ? req.query.canonicalKey.trim() : undefined;
    const name = typeof req.query.name === 'string' ? req.query.name.trim() : undefined;
    if (!id && !canonicalKey && !name) {
      res.status(400).json({ message: 'id, canonicalKey, name 중 하나를 쿼리 파라미터로 지정하세요.' });
      return;
    }
    const target = findAssetByIdentifier(store.listInventory(), { id, canonicalKey, name });
    if (!target) {
      res.status(404).json({ message: '자산을 찾을 수 없습니다.' });
      return;
    }
    const outcome = deleteExternalAsset(store, target, actor, req.query.mode === 'soft');
    res.json({ action: outcome, id: target.id, name: target.name, canonicalKey: target.canonicalKey });
  });

  // 경로 파라미터 기반 삭제 (id, canonicalKey, name 순으로 조회)
  router.delete('/:keyOrId', (req, res) => {
    const actor = req.actor?.name ?? 'ext:unknown';
    const target = resolveAnyKey(store.listInventory(), String(req.params.keyOrId));
    if (!target) {
      res.status(404).json({ message: '자산을 찾을 수 없습니다.' });
      return;
    }
    const outcome = deleteExternalAsset(store, target, actor, req.query.mode === 'soft');
    res.json({ action: outcome, id: target.id, name: target.name, canonicalKey: target.canonicalKey });
  });

  return router;
}
