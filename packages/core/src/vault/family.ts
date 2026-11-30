/**
 * Pure helpers and mutations for Family shared 2FA collections.
 *
 * Mirrors `vault.ts`: every mutation returns a new `VaultData`, bumps `rev`
 * and `updatedAt`, and refuses writes to view-only collections (`!canEdit`).
 * Personal-only fields (`groupId`, `inPasshold`) are stripped on shared items
 * so personal groups and personal Passhold links never leak into shared vaults.
 */
import { canonicalSecret } from '../util/base32.js';
import { newId } from '../util/id.js';
import {
  normalizeRecoveryCodes,
  type FamilyCollectionVault,
  type FamilyVaultState,
  type VaultData,
  type VaultItem,
} from './model.js';
import { deleteItem, normalizeItem } from './vault.js';

/** Record kind sealed inside family collections for Keyrook Authenticator. */
export const FAMILY_ITEM_KIND = 'authenticator.item';

/** Refusal wording matching `@keyrook/account`'s `sealFamilyRecord`. */
export const VIEW_ONLY_ERROR = 'You can view this vault, not change it.';

export interface FamilyVaultRef {
  orgId: string;
  orgName: string;
  vault: FamilyCollectionVault;
}

export interface SharedItemEntry {
  orgId: string;
  orgName: string;
  vaultId: string;
  vaultName: string;
  canEdit: boolean;
  item: VaultItem;
}

/** Every shared 2FA collection across all families on this account. */
export function familyVaultsOf(data: Pick<VaultData, 'families'>): FamilyVaultRef[] {
  const out: FamilyVaultRef[] = [];
  for (const family of data.families ?? []) {
    for (const vault of family.vaults) {
      out.push({ orgId: family.orgId, orgName: family.name, vault });
    }
  }
  return out;
}

/** Shared collections this person may edit. */
export function editableFamilyVaults(data: Pick<VaultData, 'families'>): FamilyVaultRef[] {
  return familyVaultsOf(data).filter(({ vault }) => vault.canEdit);
}

/** Live (non-deleted) items from every shared family collection. */
export function allLiveFamilyItems(data: Pick<VaultData, 'families'>): SharedItemEntry[] {
  const out: SharedItemEntry[] = [];
  for (const { orgId, orgName, vault } of familyVaultsOf(data)) {
    for (const item of vault.items) {
      if (item.deletedAt === null) {
        out.push({ orgId, orgName, vaultId: vault.id, vaultName: vault.name, canEdit: vault.canEdit, item });
      }
    }
  }
  return out;
}

/** True only when there is a shared vault or a family notice to show (solo users see nothing). */
export function hasFamilyActivity(data: Pick<VaultData, 'families'>): boolean {
  return (data.families ?? []).some(
    (family) => family.vaults.length > 0 || family.left.length > 0 || family.needsRoot === true || family.compare !== undefined,
  );
}

export function findFamilyVault(
  data: Pick<VaultData, 'families'>,
  orgId: string,
  vaultId: string,
): { family: FamilyVaultState; vault: FamilyCollectionVault } | null {
  const family = (data.families ?? []).find((entry) => entry.orgId === orgId);
  const vault = family?.vaults.find((entry) => entry.id === vaultId);
  return family && vault ? { family, vault } : null;
}

/** Unpushed items across all editable shared vaults (checked before sign-out). */
export function pendingFamilyItems(data: Pick<VaultData, 'families'>): VaultItem[] {
  const out: VaultItem[] = [];
  for (const { vault } of familyVaultsOf(data)) {
    if (!vault.canEdit) continue;
    for (const item of vault.items) {
      if (item.rev > item.syncedRev) out.push(item);
    }
  }
  return out;
}

function cleanSharedItem(item: VaultItem): VaultItem {
  const normalized = normalizeItem(item);
  const { inPasshold: _drop, ...rest } = normalized;
  void _drop;
  return { ...rest, groupId: null };
}

function mapEditableVault(
  data: VaultData,
  orgId: string,
  vaultId: string,
  update: (vault: FamilyCollectionVault) => FamilyCollectionVault,
): VaultData {
  const found = findFamilyVault(data, orgId, vaultId);
  if (!found) throw new Error('That is not a collection of yours in this family.');
  if (!found.vault.canEdit) throw new Error(VIEW_ONLY_ERROR);
  return {
    ...data,
    families: (data.families ?? []).map((family) =>
      family.orgId !== orgId
        ? family
        : {
            ...family,
            vaults: family.vaults.map((vault) => (vault.id === vaultId ? update(vault) : vault)),
          },
    ),
  };
}

export function addFamilyItems(data: VaultData, orgId: string, vaultId: string, items: VaultItem[]): VaultData {
  const added = items.map((item) => ({
    ...cleanSharedItem(item),
    rev: Math.max(item.rev, 1),
    syncedRev: 0,
  }));
  return mapEditableVault(data, orgId, vaultId, (vault) => ({
    ...vault,
    items: [...vault.items, ...added],
  }));
}

export function updateFamilyItem(
  data: VaultData,
  orgId: string,
  vaultId: string,
  id: string,
  patch: Partial<Omit<VaultItem, 'id' | 'rev' | 'createdAt' | 'updatedAt' | 'syncedRev'>>,
): VaultData {
  return mapEditableVault(data, orgId, vaultId, (vault) => ({
    ...vault,
    items: vault.items.map((item) => {
      if (item.id !== id) return item;
      const { groupId: _g, inPasshold: _p, ...safePatch } = patch;
      void _g;
      void _p;
      const next: VaultItem = { ...item, ...safePatch, groupId: null, updatedAt: Date.now(), rev: item.rev + 1 };
      delete next.inPasshold;
      if ('recoveryCodes' in safePatch) {
        const clean = normalizeRecoveryCodes(safePatch.recoveryCodes);
        if (clean) next.recoveryCodes = clean;
        else delete next.recoveryCodes;
      }
      return next;
    }),
  }));
}

export function deleteFamilyItem(data: VaultData, orgId: string, vaultId: string, id: string): VaultData {
  return updateFamilyItem(data, orgId, vaultId, id, { deletedAt: Date.now() });
}

export function restoreFamilyItem(data: VaultData, orgId: string, vaultId: string, id: string): VaultData {
  return updateFamilyItem(data, orgId, vaultId, id, { deletedAt: null });
}

export function advanceFamilyHotpCounter(data: VaultData, orgId: string, vaultId: string, id: string): VaultData {
  const found = findFamilyVault(data, orgId, vaultId);
  if (!found) throw new Error('That is not a collection of yours in this family.');
  if (!found.vault.canEdit) throw new Error(VIEW_ONLY_ERROR);
  const item = found.vault.items.find((candidate) => candidate.id === id);
  if (!item || item.type !== 'hotp') return data;
  return updateFamilyItem(data, orgId, vaultId, id, { counter: item.counter + 1 });
}

/**
 * Move a personal 2FA account into an editable shared family vault:
 * creates a clean copy in the target collection under a fresh id, and
 * tombstones the personal original so both vaults sync cleanly.
 */
export function moveItemToFamily(data: VaultData, id: string, orgId: string, vaultId: string): VaultData {
  const source = data.items.find((entry) => entry.id === id && entry.deletedAt === null);
  if (!source) return data;
  const now = Date.now();
  const shared: VaultItem = {
    ...cleanSharedItem(source),
    id: newId(),
    createdAt: source.createdAt,
    updatedAt: now,
    deletedAt: null,
    rev: 1,
    syncedRev: 0,
  };
  const withShared = addFamilyItems(data, orgId, vaultId, [shared]);
  return deleteItem(withShared, source.id);
}

/**
 * The deleted accounts worth offering back: those whose code is not live
 * anywhere else in this vault, personal or shared. Moving a code into a shared
 * vault deletes the personal copy, so that every device drops it; offering that
 * copy back would only make a second account for a code that is still there,
 * one line further down. If the live copy goes too, the deleted one is offered
 * again: nothing is dropped, only not offered twice.
 */
export function restorableDeleted(deleted: readonly VaultItem[], data: Pick<VaultData, 'items' | 'families'>): VaultItem[] {
  const live = new Set<string>();
  for (const item of data.items) if (item.deletedAt === null) live.add(codeOf(item));
  for (const { item } of allLiveFamilyItems(data)) live.add(codeOf(item));
  return deleted.filter((item) => !live.has(codeOf(item)));
}

/** One code however its key was written: spaces, case and padding aside. */
function codeOf(item: Pick<VaultItem, 'type' | 'secret'>): string {
  try {
    return `${item.type}:${canonicalSecret(item.secret)}`;
  } catch {
    // Not base32: compared as written, which still tells it from any real key.
    return `${item.type}:${item.secret}`;
  }
}

/** Clear departure notices for a family once the person has acknowledged them. */
export function dismissFamilyLeft(data: VaultData, orgId: string): VaultData {
  if (!data.families) return data;
  return {
    ...data,
    families: data.families.map((family) => (family.orgId === orgId ? { ...family, left: [] } : family)),
  };
}
