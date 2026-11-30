import { describe, expect, it } from 'vitest';
import {
  addFamilyItems,
  advanceFamilyHotpCounter,
  allLiveFamilyItems,
  createVault,
  deleteFamilyItem,
  deleteItem,
  deviceKeyring,
  dismissFamilyLeft,
  editableFamilyVaults,
  FAMILY_ITEM_KIND,
  hasFamilyActivity,
  itemFromUri,
  mergeFamilyRecords,
  moveItemToFamily,
  parseOtpUri,
  pendingFamilyItems,
  restorableDeleted,
  restoreFamilyItem,
  sealVault,
  unlockVault,
  updateFamilyItem,
  VIEW_ONLY_ERROR,
  type FamilyCollectionVault,
  type FamilyRecord,
  type FamilyRecordPayload,
  type OrgRecord,
  type VaultData,
  type VaultItem,
} from '../src/index.js';

async function sampleVault(canEdit = true): Promise<{ data: VaultData; dataKey: CryptoKey; file: Awaited<ReturnType<typeof createVault>>['file'] }> {
  const deviceKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
  const created = await createVault(deviceKeyring(deviceKey));
  const data: VaultData = {
    ...created.data,
    families: [
      {
        orgId: 'fam-1',
        name: 'Home',
        role: 'owner',
        pinned: null,
        serverRev: 0,
        left: [],
        vaults: [{ id: 'col-1', name: 'Shared 2FA', canEdit, items: [] }],
      },
    ],
  };
  return { ...created, data };
}

const sampleItem = (issuer: string, extra = ''): VaultItem =>
  itemFromUri(parseOtpUri(`otpauth://totp/${issuer}:admin?secret=JBSWY3DPEHPK3PXP&issuer=${issuer}${extra}`));

describe('family shared 2FA vaults (core)', () => {
  it('supports adding, updating, deleting, restoring, HOTP advancing, and persists encrypted on disk', async () => {
    const { data: initial, file, dataKey } = await sampleVault(true);
    expect(hasFamilyActivity(initial)).toBe(true);
    expect(editableFamilyVaults(initial)).toHaveLength(1);

    const totp = { ...sampleItem('Router'), groupId: 'personal-group', inPasshold: true };
    const hotp = itemFromUri(parseOtpUri('otpauth://hotp/VPN:ops?secret=JBSWY3DPEHPK3PXP&issuer=VPN&counter=3'));
    let data = addFamilyItems(initial, 'fam-1', 'col-1', [totp, hotp]);

    // Personal-only fields are stripped when added to a shared vault.
    const live = allLiveFamilyItems(data);
    expect(live).toHaveLength(2);
    expect(live[0]!.item.groupId).toBeNull();
    expect(live[0]!.item.inPasshold).toBeUndefined();
    expect(pendingFamilyItems(data)).toHaveLength(2);

    data = updateFamilyItem(data, 'fam-1', 'col-1', totp.id, {
      label: 'family-admin',
      recoveryCodes: [{ code: 'ABCD-1234', used: false }],
    });
    data = advanceFamilyHotpCounter(data, 'fam-1', 'col-1', hotp.id);
    data = deleteFamilyItem(data, 'fam-1', 'col-1', totp.id);
    expect(allLiveFamilyItems(data)).toHaveLength(1);

    data = restoreFamilyItem(data, 'fam-1', 'col-1', totp.id);
    expect(allLiveFamilyItems(data)).toHaveLength(2);

    // Round-trip through encrypted vault storage.
    const deviceKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
    const fresh = await createVault(deviceKeyring(deviceKey));
    const sealed = await sealVault(fresh.file, fresh.dataKey, data);
    const reopened = await unlockVault(sealed, deviceKeyring(deviceKey));
    const router = reopened.data.families![0]!.vaults[0]!.items.find((entry) => entry.id === totp.id)!;
    const vpn = reopened.data.families![0]!.vaults[0]!.items.find((entry) => entry.id === hotp.id)!;
    expect(router.label).toBe('family-admin');
    expect(router.recoveryCodes).toEqual([{ code: 'ABCD-1234', used: false }]);
    expect(vpn.counter).toBe(4);
    void file;
    void dataKey;
  });

  it('refuses every write on a view-only shared vault', async () => {
    const { data } = await sampleVault(false);
    expect(editableFamilyVaults(data)).toEqual([]);
    const item = sampleItem('Router');
    expect(() => addFamilyItems(data, 'fam-1', 'col-1', [item])).toThrow(VIEW_ONLY_ERROR);
    expect(() => updateFamilyItem(data, 'fam-1', 'col-1', item.id, { label: 'x' })).toThrow(VIEW_ONLY_ERROR);
    expect(() => deleteFamilyItem(data, 'fam-1', 'col-1', item.id)).toThrow(VIEW_ONLY_ERROR);
    expect(() => restoreFamilyItem(data, 'fam-1', 'col-1', item.id)).toThrow(VIEW_ONLY_ERROR);
    expect(() => advanceFamilyHotpCounter(data, 'fam-1', 'col-1', item.id)).toThrow(VIEW_ONLY_ERROR);
  });

  it('moves a personal item into an editable shared vault atomically and dismisses departures', async () => {
    const { data: base } = await sampleVault(true);
    const personal = { ...sampleItem('Netflix'), recoveryCodes: [{ code: 'NF-1111', used: false }] };
    let data: VaultData = {
      ...base,
      items: [personal],
      families: [{ ...base.families![0]!, left: [{ accountId: 'acc-2', name: 'Hoa', at: 100 }] }],
    };

    data = moveItemToFamily(data, personal.id, 'fam-1', 'col-1');
    expect(data.items[0]!.deletedAt).not.toBeNull();
    const shared = data.families![0]!.vaults[0]!.items;
    expect(shared).toHaveLength(1);
    expect(shared[0]!.id).not.toBe(personal.id);
    expect(shared[0]!.issuer).toBe('Netflix');
    expect(shared[0]!.recoveryCodes).toEqual([{ code: 'NF-1111', used: false }]);

    data = dismissFamilyLeft(data, 'fam-1');
    expect(data.families![0]!.left).toEqual([]);
  });

  it('does not offer back a personal copy whose code lives on in a shared vault, until that copy goes too', async () => {
    const { data: base } = await sampleVault(true);
    const moved = sampleItem('Netflix');
    const gone = itemFromUri(parseOtpUri('otpauth://totp/Old:me?secret=GEZDGNBVGY3TQOJQ&issuer=Old'));
    let data: VaultData = { ...base, items: [moved, gone] };
    data = moveItemToFamily(data, moved.id, 'fam-1', 'col-1');
    data = deleteItem(data, gone.id);
    const deleted = () => data.items.filter((item) => item.deletedAt !== null);

    // The moved copy is still there, one vault over: only the real deletion is offered.
    expect(deleted()).toHaveLength(2);
    expect(restorableDeleted(deleted(), data).map((item) => item.issuer)).toEqual(['Old']);

    // Gone from the shared vault as well: now there is something to bring back.
    const sharedId = data.families![0]!.vaults[0]!.items[0]!.id;
    data = deleteFamilyItem(data, 'fam-1', 'col-1', sharedId);
    expect(restorableDeleted(deleted(), data).map((item) => item.issuer).sort()).toEqual(['Netflix', 'Old']);

    // The same key written another way, alive in the personal vault, counts as the same code.
    const again = itemFromUri(parseOtpUri('otpauth://totp/Old:me?secret=gezd%20gnbv%20gy3t%20qojq&issuer=Old'));
    data = { ...data, items: [...data.items, again] };
    expect(restorableDeleted(deleted(), data).map((item) => item.issuer)).toEqual(['Netflix']);
  });

  it('ignores bare server-flagged deletions and unreadable records, and marks stale records for re-seal', () => {
    const existing = { ...sampleItem('Router'), rev: 2, syncedRev: 2 };
    const vault: FamilyCollectionVault = { id: 'col-1', name: 'Shared 2FA', canEdit: true, items: [existing] };

    // 1. Bare server-flagged deletion (`deleted: true` instead of sealed deletion payload) is rejected and outranked.
    const forgedDelete: FamilyRecord<FamilyRecordPayload> = {
      id: existing.id,
      kind: FAMILY_ITEM_KIND,
      collectionId: 'col-1',
      generation: 1,
      rev: 5,
      serverRev: 5,
      deleted: true,
      updatedAt: Date.now(),
      deviceId: 'hostile',
      value: null,
      stale: false,
    };
    const afterForge = mergeFamilyRecords(vault, [forgedDelete], []);
    expect(afterForge.rejected).toBe(1);
    expect(afterForge.vault.items[0]!.deletedAt).toBeNull();
    expect(afterForge.vault.items[0]!.rev).toBe(6); // outranks forged rev 5

    // 2. Unreadable record is counted and outranked without losing the local item.
    const badRecord: OrgRecord = {
      id: existing.id,
      kind: FAMILY_ITEM_KIND,
      collectionId: 'col-1',
      generation: 1,
      rev: 9,
      serverRev: 9,
      deleted: false,
      updatedAt: Date.now(),
      deviceId: 'hostile',
      box: { iv: 'bad', ct: 'bad' },
    };
    const afterBad = mergeFamilyRecords(vault, [], [badRecord]);
    expect(afterBad.rejected).toBe(1);
    expect(afterBad.vault.items[0]!.rev).toBe(10);

    // 3. Stale record (opened under an older key generation) is marked dirty for re-seal on editable vaults.
    const staleRecord: FamilyRecord<FamilyRecordPayload> = {
      id: 'item-stale',
      kind: FAMILY_ITEM_KIND,
      collectionId: 'col-1',
      generation: 1,
      rev: 3,
      serverRev: 3,
      deleted: false,
      updatedAt: 1000,
      deviceId: 'other',
      value: {
        kind: FAMILY_ITEM_KIND,
        item: {
          type: 'totp',
          issuer: 'NAS',
          label: 'family',
          secret: 'JBSWY3DPEHPK3PXP',
          algorithm: 'SHA1',
          digits: 6,
          period: 30,
          counter: 0,
          note: '',
          icon: null,
          favorite: false,
          domains: [],
          createdAt: 1000,
        },
      },
      stale: true,
    };
    const afterStale = mergeFamilyRecords(vault, [staleRecord], []);
    const staleItem = afterStale.vault.items.find((entry) => entry.id === 'item-stale')!;
    expect(staleItem.rev).toBe(4);
    expect(staleItem.syncedRev).toBe(3);

    // 4. Authentic sealed deletion deletes the item cleanly.
    const sealedDel: FamilyRecord<FamilyRecordPayload> = {
      id: existing.id,
      kind: FAMILY_ITEM_KIND,
      collectionId: 'col-1',
      generation: 2,
      rev: 4,
      serverRev: 10,
      deleted: false,
      updatedAt: 2000,
      deviceId: 'other',
      value: { kind: FAMILY_ITEM_KIND, id: existing.id, deleted: true },
      stale: false,
    };
    const afterDel = mergeFamilyRecords(vault, [sealedDel], []);
    expect(afterDel.deleted).toBe(1);
    expect(afterDel.vault.items[0]!.deletedAt).toBe(2000);
  });
});
