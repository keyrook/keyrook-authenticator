/**
 * Sync engine for Family shared 2FA collections.
 *
 * Uses `@keyrook/account`'s family flows (`openFamily`, `rotateFamilyKeys`,
 * `pullFamily`, `pushFamily`, `sealFamilyRecord`) while defending against a
 * hostile server:
 *
 * - Deletions are sealed *inside* a live record (`{ kind, id, deleted: true }`),
 *   so a server setting `record.deleted = true` on its own is ignored and the
 *   local copy overrides it on the next push.
 * - Unreadable/tampered records are skipped (never breaking sync), and if this
 *   device holds an editable local copy it bumps its revision above the bad
 *   record so the authentic copy wins.
 * - Stale records (sealed under a pre-rotation key generation) are marked dirty
 *   on editable collections so they get re-sealed under the new key.
 * - View-only collections (`!canEdit`) never push anything.
 */
import {
  openFamily,
  pullFamily,
  pushFamily,
  resolveConflict,
  rotateFamilyKeys,
  sealFamilyRecord,
  type AccountKeys,
  type AccountRoot,
  type FamilyRecord,
  type HttpSyncAdapter,
  type OrgRecord,
  type ProductFamily,
  type ProductKey,
} from '@keyrook/account';
import { FAMILY_ITEM_KIND } from '../vault/family.js';
import {
  normalizeRecoveryCodes,
  type FamilyCollectionVault,
  type FamilyComparePrompt,
  type FamilyDeparture,
  type FamilyVaultState,
  type VaultItem,
} from '../vault/model.js';
import { normalizeItem } from '../vault/vault.js';

/** What travels inside a shared collection's encrypted box. */
type SharedItemContent = Omit<VaultItem, 'id' | 'rev' | 'syncedRev' | 'deletedAt' | 'updatedAt' | 'groupId' | 'inPasshold'>;

export type FamilyRecordPayload =
  | { kind: typeof FAMILY_ITEM_KIND; item: SharedItemContent }
  | { kind: typeof FAMILY_ITEM_KIND; id: string; deleted: true };

const BATCH = 100;

function contentOf(item: VaultItem): SharedItemContent {
  const { id, rev, syncedRev, deletedAt, updatedAt, groupId, inPasshold, ...content } = item;
  void id;
  void rev;
  void syncedRev;
  void deletedAt;
  void updatedAt;
  void groupId;
  void inPasshold;
  return content;
}

function payloadOf(item: VaultItem): FamilyRecordPayload {
  if (item.deletedAt !== null) return { kind: FAMILY_ITEM_KIND, id: item.id, deleted: true };
  return { kind: FAMILY_ITEM_KIND, item: contentOf(item) };
}

function isSealedDeletion(record: FamilyRecord<FamilyRecordPayload>): boolean {
  const value = record.value as { kind?: unknown; id?: unknown; deleted?: unknown } | null;
  return !record.deleted && value?.kind === FAMILY_ITEM_KIND && value.id === record.id && value.deleted === true;
}

function itemFromPayload(record: FamilyRecord<FamilyRecordPayload>): VaultItem | null {
  if (record.deleted || record.kind !== FAMILY_ITEM_KIND) return null;
  const value = record.value as { kind?: unknown; item?: unknown } | null;
  if (!value || value.kind !== FAMILY_ITEM_KIND || !value.item || typeof value.item !== 'object') return null;
  const raw = value.item as Partial<VaultItem>;
  const clean = normalizeItem({
    ...raw,
    id: record.id,
    groupId: null,
    updatedAt: record.updatedAt,
    deletedAt: null,
    rev: record.rev,
    syncedRev: record.rev,
  });
  delete clean.inPasshold;
  const recoveryCodes = normalizeRecoveryCodes(raw.recoveryCodes);
  if (recoveryCodes) clean.recoveryCodes = recoveryCodes;
  else delete clean.recoveryCodes;
  return clean;
}

export interface FamilyMergeResult {
  vault: FamilyCollectionVault;
  applied: number;
  kept: number;
  rejected: number;
  deleted: number;
}

/**
 * Merge opened and unreadable family records into one shared collection.
 * Pure so unit tests can exercise conflict resolution and hostile servers.
 */
export function mergeFamilyRecords(
  vault: FamilyCollectionVault,
  records: readonly FamilyRecord<FamilyRecordPayload>[],
  unreadable: readonly OrgRecord[] = [],
): FamilyMergeResult {
  const byId = new Map(vault.items.map((item) => [item.id, item]));
  let applied = 0;
  let kept = 0;
  let rejected = 0;
  let deleted = 0;

  for (const bad of unreadable) {
    if (bad.collectionId !== vault.id) continue;
    rejected += 1;
    const local = byId.get(bad.id);
    // If we hold an authentic copy on an editable vault, outrank the bad revision.
    if (local && vault.canEdit && bad.rev >= local.rev) {
      byId.set(bad.id, { ...local, rev: bad.rev + 1 });
      kept += 1;
    }
  }

  for (const record of records) {
    if (record.collectionId !== vault.id) continue;
    if (record.kind !== FAMILY_ITEM_KIND) continue;

    // A bare server-flagged deletion carries no sealed payload: treat as forged/rejected.
    if (record.deleted) {
      rejected += 1;
      const local = byId.get(record.id);
      if (local && vault.canEdit && record.rev >= local.rev) {
        byId.set(record.id, { ...local, rev: record.rev + 1 });
        kept += 1;
      }
      continue;
    }

    const sealedDel = isSealedDeletion(record);
    const incomingItem = sealedDel ? null : itemFromPayload(record);
    if (!sealedDel && !incomingItem) {
      rejected += 1;
      continue;
    }

    const local = byId.get(record.id);
    const needsReseal = record.stale && vault.canEdit;

    const applyRemote = () => {
      if (sealedDel) {
        if (!local) return;
        const wasLive = local.deletedAt === null;
        const rev = needsReseal ? record.rev + 1 : record.rev;
        byId.set(record.id, {
          ...local,
          deletedAt: record.updatedAt,
          updatedAt: record.updatedAt,
          rev,
          syncedRev: record.rev,
        });
        if (wasLive) deleted += 1;
        applied += 1;
        return;
      }
      const next = needsReseal
        ? { ...incomingItem!, rev: record.rev + 1, syncedRev: record.rev }
        : incomingItem!;
      byId.set(record.id, next);
      applied += 1;
    };

    if (!local) {
      if (sealedDel) continue;
      applyRemote();
      continue;
    }

    const localIsDirty = vault.canEdit && local.rev > local.syncedRev;
    if (!localIsDirty) {
      if (record.rev > local.rev || (record.rev === local.rev && needsReseal)) {
        applyRemote();
      }
      continue;
    }

    const winner = resolveConflict(
      { updatedAt: local.updatedAt, deleted: local.deletedAt !== null },
      { updatedAt: record.updatedAt, deleted: sealedDel },
    );

    if (winner === 'remote') {
      applyRemote();
    } else {
      byId.set(record.id, { ...local, rev: Math.max(local.rev, record.rev + 1) });
      kept += 1;
    }
  }

  return { vault: { ...vault, items: [...byId.values()] }, applied, kept, rejected, deleted };
}

export interface SyncFamilyOptions {
  orgId: string;
  orgName: string;
  role: 'owner' | 'member';
  previousKey?: CryptoKey;
  unlockWith?: { keys: AccountKeys } | { root: AccountRoot };
  readOnly?: boolean;
  beforePush?: () => Promise<boolean>;
  maxPages?: number;
}

export interface SyncFamilyOutcome {
  status: 'open' | 'waiting' | 'needs-root' | 'compare';
  state: FamilyVaultState | null;
  pulled: number;
  pushed: number;
  conflicts: number;
  rejectedRecords: number;
  deleted: number;
}

function memberLabel(family: ProductFamily | null, accountId: string): string {
  const member = family?.detail.members.find((entry) => entry.accountId === accountId);
  return member?.name || member?.email || accountId;
}

function mergeDepartures(existing: readonly FamilyDeparture[], leftIds: readonly string[], family: ProductFamily): FamilyDeparture[] {
  if (leftIds.length === 0) return [...existing];
  const seen = new Set(existing.map((entry) => entry.accountId));
  const out = [...existing];
  const now = Date.now();
  for (const accountId of leftIds) {
    if (seen.has(accountId)) continue;
    seen.add(accountId);
    out.push({ accountId, name: memberLabel(family, accountId), at: now });
  }
  return out;
}

/**
 * Sync one confirmed family: open keys & verify roster against pin, rotate keys
 * if due, pull all Authenticator shared collections (with restore recovery), and
 * push dirty items for editable collections.
 */
export async function syncFamily(
  api: HttpSyncAdapter,
  productKey: ProductKey,
  previous: FamilyVaultState | null,
  options: SyncFamilyOptions,
): Promise<SyncFamilyOutcome> {
  const { orgId, orgName, role, previousKey, unlockWith, maxPages = 100 } = options;
  const openOpts = {
    productKey,
    orgId,
    pinned: previous?.pinned ?? null,
    ...(previousKey ? { previousKey } : {}),
    ...(unlockWith ? { unlockWith } : {}),
  };

  let opened = await openFamily(api, openOpts);
  if (opened.status === 'waiting') {
    return { status: 'waiting', state: previous, pulled: 0, pushed: 0, conflicts: 0, rejectedRecords: 0, deleted: 0 };
  }
  if (opened.status === 'needs-root') {
    const next: FamilyVaultState = {
      orgId,
      name: orgName,
      role,
      pinned: previous?.pinned ?? null,
      serverRev: previous?.serverRev ?? 0,
      ...(previous?.epoch !== undefined ? { epoch: previous.epoch } : {}),
      needsRoot: true,
      left: previous?.left ?? [],
      vaults: previous?.vaults ?? [],
    };
    return { status: 'needs-root', state: next, pulled: 0, pushed: 0, conflicts: 0, rejectedRecords: 0, deleted: 0 };
  }
  if (opened.status === 'compare' || opened.status === 'compare-own') {
    const detail = await api.org(orgId).catch(() => null);
    const member = detail?.members.find((entry) => entry.accountId === opened.accountId);
    const compare: FamilyComparePrompt = {
      accountId: opened.accountId,
      name: member?.name || member?.email || opened.accountId,
      memberKey: opened.memberKey,
      code: opened.code,
    };
    const next: FamilyVaultState = {
      orgId,
      name: detail?.org.name || orgName,
      role,
      pinned: previous?.pinned ?? null,
      serverRev: previous?.serverRev ?? 0,
      ...(previous?.epoch !== undefined ? { epoch: previous.epoch } : {}),
      compare,
      left: previous?.left ?? [],
      vaults: previous?.vaults ?? [],
    };
    return { status: 'compare', state: next, pulled: 0, pushed: 0, conflicts: 0, rejectedRecords: 0, deleted: 0 };
  }

  let family = opened.family;
  const readOnly = options.readOnly === true || productKey.vouched !== true || productKey.mustReplace === true || family.ownKey === 'seen';
  let compare: FamilyComparePrompt | undefined;
  let departures = mergeDepartures(previous?.left ?? [], family.left, family);

  // Rotate family/collection keys if someone departed and we hold authority, only when our keys are vouched.
  if (!readOnly && family.detail.org.rotationDue && (!options.beforePush || (await options.beforePush()))) {
    const rotation = await rotateFamilyKeys(api, family).catch(() => ({ status: 'not-due' as const }));
    if (rotation.status === 'rotated' || rotation.status === 'stale') {
      const reopened = await openFamily(api, { productKey, orgId, pinned: family.pinned });
      if (reopened.status === 'open') {
        family = reopened.family;
        departures = mergeDepartures(departures, family.left, family);
      }
    } else if (rotation.status === 'compare') {
      compare = {
        accountId: rotation.accountId,
        name: memberLabel(family, rotation.accountId),
        memberKey: rotation.memberKey,
        code: rotation.code,
      };
    }
  }

  // Reconcile local collection list with what the roster & key boxes currently open.
  const prevById = new Map((previous?.vaults ?? []).map((vault) => [vault.id, vault]));
  let vaults: FamilyCollectionVault[] = family.collections.map((collection) => {
    const existing = prevById.get(collection.id);
    return {
      id: collection.id,
      name: collection.name,
      canEdit: collection.canEdit,
      items: existing ? existing.items : [],
    };
  });
  const newVaultIds = new Set(vaults.filter((v) => !prevById.has(v.id)).map((v) => v.id));

  let serverRev = previous?.serverRev ?? 0;
  let epoch = previous?.epoch;
  let pulled = 0;
  let pushed = 0;
  let conflicts = 0;
  let rejectedRecords = 0;
  let deleted = 0;

  const mergeAll = (records: readonly FamilyRecord<FamilyRecordPayload>[], unreadable: readonly OrgRecord[]) => {
    vaults = vaults.map((vault) => {
      const merged = mergeFamilyRecords(vault, records, unreadable);
      pulled += merged.applied;
      conflicts += merged.kept;
      rejectedRecords += merged.rejected;
      deleted += merged.deleted;
      return merged.vault;
    });
  };

  // Pull any brand-new collections from 0 so we don't miss records written before our cursor.
  for (const vaultId of newVaultIds) {
    if (serverRev === 0) break;
    let since = 0;
    for (let page = 0; page < maxPages; page++) {
      const result = await pullFamily<FamilyRecordPayload>(api, family, { since, collectionId: vaultId });
      mergeAll(result.records, result.unreadable);
      since = result.serverRev;
      if (!result.hasMore) break;
    }
  }

  // Main incremental pull across all collections of this app in the family.
  let held: Map<string, number> | null = null;
  for (let page = 0; page < maxPages; page++) {
    let result = await pullFamily<FamilyRecordPayload>(api, family, { since: serverRev, epoch: epoch ?? null });
    if (page === 0 && result.restored) {
      held = new Map();
      if (serverRev !== 0) {
        serverRev = 0;
        result = await pullFamily<FamilyRecordPayload>(api, family, { since: 0 });
      }
    }
    epoch = result.epoch;
    if (held) {
      for (const r of result.records) held.set(`${r.collectionId}:${r.id}`, r.rev);
      for (const r of result.unreadable) held.set(`${r.collectionId}:${r.id}`, r.rev);
    }
    mergeAll(result.records, result.unreadable);
    serverRev = result.serverRev;
    if (!result.hasMore) break;
  }

  // After a server backup restore, re-queue items newer locally than what the server kept.
  if (held) {
    const restored = held;
    vaults = vaults.map((vault) =>
      !vault.canEdit
        ? vault
        : {
            ...vault,
            items: vault.items.map((item) =>
              (restored.get(`${vault.id}:${item.id}`) ?? 0) < item.rev && item.syncedRev === item.rev
                ? { ...item, syncedRev: 0 }
                : item,
            ),
          },
    );
  }

  // Push pending items across all editable collections (never under an unconfirmed product or member key).
  const pending: { vaultId: string; item: VaultItem }[] = [];
  if (!readOnly) {
    for (const vault of vaults) {
      if (!vault.canEdit) continue;
      for (const item of vault.items) {
        if (item.rev > item.syncedRev) pending.push({ vaultId: vault.id, item });
      }
    }
  }

  if (pending.length > 0 && (!options.beforePush || (await options.beforePush()))) {
    for (let start = 0; start < pending.length; start += BATCH) {
      const batch = pending.slice(start, start + BATCH);
      const sealed = await Promise.all(
        batch.map(({ vaultId, item }) =>
          sealFamilyRecord<FamilyRecordPayload>(family, {
            collectionId: vaultId,
            id: item.id,
            kind: FAMILY_ITEM_KIND,
            rev: item.rev,
            value: payloadOf(item),
            updatedAt: item.updatedAt,
          }),
        ),
      );
      const result = await pushFamily<FamilyRecordPayload>(api, family, sealed);
      const sent = new Set(batch.map(({ vaultId, item }) => `${vaultId}:${item.id}`));
      const ack = new Map(result.accepted.map((entry) => [entry.id, entry.rev]));
      vaults = vaults.map((vault) => ({
        ...vault,
        items: vault.items.map((item) => {
          if (!sent.has(`${vault.id}:${item.id}`)) return item;
          const rev = ack.get(item.id);
          return rev === undefined ? item : { ...item, syncedRev: rev };
        }),
      }));
      pushed += result.accepted.length;
      if (result.conflicts.length > 0 || result.unreadable.length > 0) {
        mergeAll(result.conflicts, result.unreadable);
      }
      serverRev = Math.max(serverRev, result.serverRev);
    }
  }

  const state: FamilyVaultState = {
    orgId,
    name: family.detail.org.name || orgName,
    role: family.detail.me.role,
    pinned: family.pinned,
    serverRev,
    ...(epoch !== undefined ? { epoch } : {}),
    ...(compare ? { compare } : {}),
    left: departures,
    vaults,
  };

  return { status: 'open', state, pulled, pushed, conflicts, rejectedRecords, deleted };
}
