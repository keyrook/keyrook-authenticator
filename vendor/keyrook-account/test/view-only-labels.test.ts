import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CURVE, publicPointOf } from '../src/crypto/ecdh.js';
import {
  checkCollectionHolders,
  checkOrgRecord,
  DecryptionError,
  fromBase64,
  importDataKey,
  openCollectionAccess,
  openCollectionMembers,
  openCollectionMembersOf,
  openOrgRecord,
  openOrgTombstone,
  sealCollectionMembers,
  type MemberKey,
} from '../src/index.js';

/**
 * The labels of view only per shared vault (docs/view-only.md, Keys): the
 * HKDF info `keyrook:v1:collection-access-box` and the input
 * `keyrook.collection-access:v1:<org>:<collection>:<generation>:<sender>:<recipient>`
 * of the box that lets someone in with the generation's write key, and
 * `keyrook:v1:org-record-signature`, the first field of what that key signs —
 * frozen on 15 November 2026, before anything is stored under them anywhere
 * but a test. These fixtures were made once, by the code at keyrook-account
 * c7fd1dd, and are never regenerated: a box, a record or a list of who holds
 * a vault that one copy of this package sealed and signed must keep opening
 * and checking out on a device that copied another, or every record of a view
 * only vault is set aside as unsigned.
 *
 * A failure here means a label, a parameter or a format changed. Put it back.
 * A new format is a new label beside the old one, never a replacement for it.
 */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/view-only-labels.json', import.meta.url), 'utf8'));
const { ORG_ID, COLLECTION_ID, GENERATION, MINH_ID, LAN_ID, HOA_ID, RECORD_ID, REV, RECORD } = fixture.inputs;
const keys = fixture.publicKeys;
const place = { orgId: ORG_ID, collectionId: COLLECTION_ID, generation: GENERATION };
const recordPlace = { ...place, id: RECORD_ID, rev: REV };
const OTHER = '00000000-0000-4000-8000-000000000000';

async function pair(pkcs8: string): Promise<MemberKey> {
  const privateKey = await crypto.subtle.importKey('pkcs8', fromBase64(pkcs8) as BufferSource, CURVE, true, ['deriveBits']);
  return { privateKey, publicKey: await publicPointOf(privateKey) };
}
const fromMinh = async (pkcs8: string, recipientId: string) => ({ recipient: await pair(pkcs8), recipientId, senderKey: keys.minh, senderId: MINH_ID });
const toLan = () => fromMinh(fixture.inputs.LAN_MEMBER_PKCS8, LAN_ID);
const toHoa = () => fromMinh(fixture.inputs.HOA_MEMBER_PKCS8, HOA_ID);

describe('the box that lets someone into a view only vault', () => {
  it('opens for an editor with both halves of the write key (keyrook:v1:collection-access-box, keyrook.collection-access:v1)', async () => {
    const access = await openCollectionAccess(fixture.editorBox, await toLan(), place);
    expect(access.write.publicKey).toBe(keys.write);
    expect(access.write.sign).not.toBeNull();
    expect(await openOrgRecord(access.key, fixture.record, recordPlace)).toEqual(RECORD);
  });

  it('opens for a viewer with the public half alone', async () => {
    const access = await openCollectionAccess(fixture.viewerBox, await toHoa(), place);
    expect(access.write.publicKey).toBe(keys.write);
    expect(access.write.sign).toBeNull();
    expect(await openOrgRecord(access.key, fixture.record, recordPlace)).toEqual(RECORD);
  });

  it('opens in no other family, vault or generation, from nobody else, and for nobody else', async () => {
    const changes = [{ orgId: OTHER }, { collectionId: 'other' }, { generation: GENERATION + 1 }];
    for (const change of changes) await expect(openCollectionAccess(fixture.editorBox, await toLan(), { ...place, ...change }), JSON.stringify(change)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openCollectionAccess(fixture.editorBox, { ...(await toLan()), senderId: HOA_ID }, place)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openCollectionAccess(fixture.editorBox, { ...(await toLan()), recipientId: HOA_ID }, place)).rejects.toBeInstanceOf(DecryptionError);
  });
});

describe('what the write key signs', () => {
  const write = async () => (await openCollectionAccess(fixture.viewerBox, await toHoa(), place)).write;

  it('checks out on a record and on a deletion (keyrook:v1:org-record-signature)', async () => {
    await checkOrgRecord(await write(), fixture.record, recordPlace, false);
    await checkOrgRecord(await write(), fixture.tombstone, recordPlace, true);
    const key = await importDataKey(fixture.inputs.COLLECTION_KEY);
    await openOrgTombstone(key, fixture.tombstone, recordPlace);
  });

  it('checks out for no other place, revision or kind', async () => {
    const changes = [{ orgId: OTHER }, { collectionId: 'other' }, { generation: GENERATION + 1 }, { id: OTHER }, { rev: REV + 1 }];
    for (const change of changes) await expect(checkOrgRecord(await write(), fixture.record, { ...recordPlace, ...change }, false), JSON.stringify(change)).rejects.toBeInstanceOf(DecryptionError);
    await expect(checkOrgRecord(await write(), fixture.record, recordPlace, true)).rejects.toBeInstanceOf(DecryptionError);
    await expect(checkOrgRecord(await write(), fixture.tombstone, recordPlace, false)).rejects.toBeInstanceOf(DecryptionError);
    const { sig: _sig, ...unsigned } = fixture.record;
    await expect(checkOrgRecord(await write(), unsigned, recordPlace, false)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('checks out on who holds the vault, and the list names who may only view', async () => {
    await checkCollectionHolders(await write(), fixture.holders, place);
    const key = await importDataKey(fixture.inputs.COLLECTION_KEY);
    expect(await openCollectionMembers(key, fixture.holders, place)).toEqual({ holders: [MINH_ID, LAN_ID, HOA_ID].sort(), viewers: [HOA_ID] });
    const held = { key, write: await write() };
    expect(await openCollectionMembersOf(held, ORG_ID, { id: COLLECTION_ID, generation: GENERATION, holdersBox: fixture.holders })).toEqual({
      holders: [MINH_ID, LAN_ID, HOA_ID].sort(),
      viewers: [HOA_ID],
    });
  });

  it('is sealed now as it was then: a list made today opens as the fixture’s does', async () => {
    const key = await importDataKey(fixture.inputs.COLLECTION_KEY);
    const sign = await crypto.subtle.importKey('pkcs8', fromBase64(fixture.inputs.WRITE_PKCS8) as BufferSource, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
    const held = { key, write: { ...(await write()), sign } };
    const box = await sealCollectionMembers(held, [MINH_ID, LAN_ID, HOA_ID], place, [HOA_ID]);
    expect(await openCollectionMembers(key, box, place)).toEqual(await openCollectionMembers(key, fixture.holders, place));
    expect(Object.keys(JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(box.iv) as BufferSource, additionalData: new TextEncoder().encode(`keyrook.collection-holders:v1:${ORG_ID}:${COLLECTION_ID}:${GENERATION}`) as BufferSource },
      key,
      fromBase64(box.ct) as BufferSource,
    )))).sort()).toEqual(['holders', 'viewers']);
  });
});
