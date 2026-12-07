/**
 * Family shared 2FA vaults in the vault service: syncs confirmed families on
 * each sync cycle, trusts a compared member key, or opens the family member
 * key once with the account password when the product box is missing.
 */
import {
  assertAcceptableAccountKdf,
  DecryptionError,
  deriveAccountKeys,
  keyUnconfirmed,
  keyWritable,
  prelogin,
  syncFamily,
  SyncHttpError,
  trustFamilyMember,
  type AccountRoot,
  type FamilyVaultState,
  type HttpSyncAdapter,
  type UnlockedVault,
  type VaultData,
} from '@authx/core';
import { fail } from '@authx/ui/i18n/errors.js';
import { previousKeys, productKeyOf, replacementDueFlag } from './keys.js';
import { platform } from './platform.js';
import { bindingFirstRun } from './storage.js';
import { adapter, isSignedIn, serverFetch } from './sync.js';

export interface FamiliesSyncOutcome {
  data: VaultData;
  pulled: number;
  pushed: number;
  conflicts: number;
  rejectedRecords: number;
  deleted: number;
}

function setFamilies(data: VaultData, families: FamilyVaultState[]): VaultData {
  if (families.length === 0) {
    const { families: _drop, ...rest } = data;
    void _drop;
    return rest;
  }
  return { ...data, families };
}

/**
 * Sync every confirmed family on the account. Quietly skips when the account
 * has no per-product keys yet, or when the server does not offer families.
 * Only a 401 (ended session) propagates out of here, matching `syncPassholdLink`.
 */
export async function syncAllFamilies(
  api: HttpSyncAdapter,
  data: VaultData,
  dataKey: CryptoKey,
  previousKey?: CryptoKey,
  unlockWith?: { root: AccountRoot },
  readOnly = false,
  beforePush?: () => Promise<boolean>,
): Promise<FamiliesSyncOutcome | null> {
  const keyState = data.account.keys;
  if (!keyState) return null;

  let listed;
  try {
    listed = await api.orgs();
  } catch (error) {
    if (error instanceof SyncHttpError && error.status === 401) throw error;
    return null;
  }

  const confirmed = listed.orgs.filter((org) => org.kind === 'family' && org.status === 'confirmed');
  if (confirmed.length === 0) {
    return { data: setFamilies(data, []), pulled: 0, pushed: 0, conflicts: 0, rejectedRecords: 0, deleted: 0 };
  }

  const firstRun = await bindingFirstRun();
  const dueFlag = readOnly || (await replacementDueFlag());
  const productKey = productKeyOf(keyState, dataKey, firstRun, dueFlag);
  const carryPrevious = keyState.previousKeyVouched !== false ? previousKey : undefined;
  const existingById = new Map((data.families ?? []).map((entry) => [entry.orgId, entry]));
  const nextFamilies: FamilyVaultState[] = [];
  let pulled = 0;
  let pushed = 0;
  let conflicts = 0;
  let rejectedRecords = 0;
  let deleted = 0;

  for (const org of confirmed) {
    const prev = existingById.get(org.id) ?? null;
    try {
      const outcome = await syncFamily(api, productKey, prev, {
        orgId: org.id,
        orgName: org.name,
        role: org.role,
        ...(carryPrevious ? { previousKey: carryPrevious } : {}),
        ...(unlockWith && !readOnly && productKey.vouched && !productKey.mustReplace ? { unlockWith } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        ...(beforePush ? { beforePush } : {}),
      });
      if (outcome.state) nextFamilies.push(outcome.state);
      pulled += outcome.pulled;
      pushed += outcome.pushed;
      conflicts += outcome.conflicts;
      rejectedRecords += outcome.rejectedRecords;
      deleted += outcome.deleted;
    } catch (error) {
      if (error instanceof SyncHttpError && error.status === 401) throw error;
      if (prev) nextFamilies.push(prev);
    }
  }

  return {
    data: setFamilies(data, nextFamilies),
    pulled,
    pushed,
    conflicts,
    rejectedRecords,
    deleted,
  };
}

/**
 * Pin `memberKey` for `accountId` after the person compared codes on both
 * screens, then immediately sync the family so shared vaults open.
 */
export async function trustFamilyKey(
  unlocked: UnlockedVault,
  orgId: string,
  accountId: string,
  memberKey: string,
): Promise<VaultData> {
  const { data, dataKey } = unlocked;
  if (!isSignedIn(data) || !data.account.keys) fail('error.notSignedIn');
  const firstRun = await bindingFirstRun();
  if (!keyWritable(data.account.keys, firstRun) || (await replacementDueFlag())) {
    fail(keyUnconfirmed(data.account.keys, firstRun) ? 'error.keys.unconfirmed' : 'error.keys.replaceDue');
  }
  const existing = (data.families ?? []).find((entry) => entry.orgId === orgId);
  if (!existing) fail('error.family.notFound');

  const productKey = productKeyOf(data.account.keys, dataKey, firstRun);
  const previous = data.account.keys.previousKeyVouched !== false ? await previousKeys(data) : [];
  const pinned = await trustFamilyMember(productKey, {
    orgId,
    pinned: existing.pinned,
    ...(previous[0] ? { previousKey: previous[0] } : {}),
    accountId,
    memberKey,
  });

  const { compare: _cleared, ...kept } = existing;
  void _cleared;
  const updated: FamilyVaultState = { ...kept, pinned };
  const api = adapter();
  const outcome = await syncFamily(api, productKey, updated, {
    orgId,
    orgName: updated.name,
    role: updated.role,
    ...(previous[0] ? { previousKey: previous[0] } : {}),
  });

  const next = outcome.state ?? updated;
  const families = (data.families ?? []).map((entry) => (entry.orgId === orgId ? next : entry));
  return setFamilies(data, families);
}

/**
 * Open the family member key once from the account root using the account
 * password, sealing an Authenticator product box on the server so future syncs
 * open automatically without asking again.
 */
export async function unlockFamilyWithPassword(
  unlocked: UnlockedVault,
  orgId: string,
  password: string,
): Promise<VaultData> {
  const { data, dataKey } = unlocked;
  if (!isSignedIn(data) || !data.account.keys) fail('error.notSignedIn');
  const firstRun = await bindingFirstRun();
  if (!keyWritable(data.account.keys, firstRun) || (await replacementDueFlag())) {
    fail(keyUnconfirmed(data.account.keys, firstRun) ? 'error.keys.unconfirmed' : 'error.keys.replaceDue');
  }
  const existing = (data.families ?? []).find((entry) => entry.orgId === orgId);
  if (!existing) fail('error.family.notFound');

  const kdf = await prelogin(platform().syncApiUrl, data.account.email, serverFetch());
  assertAcceptableAccountKdf(kdf);
  const keys = await deriveAccountKeys(password, kdf);
  const productKey = productKeyOf(data.account.keys, dataKey, firstRun);
  const previous = data.account.keys.previousKeyVouched !== false ? await previousKeys(data) : [];

  let outcome;
  try {
    outcome = await syncFamily(adapter(), productKey, existing, {
      orgId,
      orgName: existing.name,
      role: existing.role,
      ...(previous[0] ? { previousKey: previous[0] } : {}),
      unlockWith: { keys },
    });
  } catch (error) {
    if (error instanceof DecryptionError) fail('error.accountPasswordWrong');
    throw error;
  }

  const next = outcome.state ?? existing;
  const families = (data.families ?? []).map((entry) => (entry.orgId === orgId ? next : entry));
  return setFamilies(data, families);
}
