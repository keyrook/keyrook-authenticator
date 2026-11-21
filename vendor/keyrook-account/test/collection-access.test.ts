import { describe, expect, it } from 'vitest';
import {
  checkCollectionHolders,
  checkOrgRecord,
  DecryptionError,
  exportDataKey,
  newCollectionKey,
  newMemberKey,
  newWriteKey,
  openCollectionAccess,
  openCollectionKey,
  openCollectionMembers,
  openOrgRecord,
  sealAuthBox,
  sealCollectionAccess,
  sealCollectionHolders,
  sealCollectionKey,
  sealOrgRecord,
  sealOrgTombstone,
  signCollectionHolders,
  signOrgRecord,
  toBase64,
  utf8,
  type MemberKey,
} from '../src/index.js';

/**
 * View only, per collection (docs/view-only.md): a write key for each
 * generation, its private half only in an editor's access box, and every
 * record, deletion and list of holders signed with it. What a viewer, or a
 * server, could try instead: a box for someone else, a private half for
 * another key, a record signed for another place, or not signed at all.
 */
const place = { orgId: 'fam-1', collectionId: 'vault', generation: 2 };
const record = { ...place, id: 'login-1', rev: 3 };

async function people() {
  const organiser = await newMemberKey();
  const viewer = await newMemberKey();
  const editor = await newMemberKey();
  return { organiser, viewer, editor };
}
const from = (sender: MemberKey, senderId: string, recipient: MemberKey, recipientId: string) => ({ sender, senderId, recipientKey: recipient.publicKey, recipientId });
const to = (recipient: MemberKey, recipientId: string, sender: MemberKey, senderId: string) => ({ recipient, recipientId, senderKey: sender.publicKey, senderId });

describe('an access box', () => {
  it('hands an editor the collection key and both halves, and a viewer the public half alone', async () => {
    const { organiser, viewer, editor } = await people();
    const key = await newCollectionKey();
    const write = await newWriteKey();
    const toEditor = await sealCollectionAccess(key, write, from(organiser, 'minh', editor, 'lan'), place, true);
    const toViewer = await sealCollectionAccess(key, write, from(organiser, 'minh', viewer, 'hoa'), place, false);

    const editors = await openCollectionAccess(toEditor, to(editor, 'lan', organiser, 'minh'), place);
    const viewers = await openCollectionAccess(toViewer, to(viewer, 'hoa', organiser, 'minh'), place);
    expect(await exportDataKey(editors.key)).toBe(await exportDataKey(key));
    expect(await exportDataKey(viewers.key)).toBe(await exportDataKey(key));
    expect(editors.write.publicKey).toBe(write.publicKey);
    expect(viewers.write.publicKey).toBe(write.publicKey);
    expect(editors.write.sign).not.toBeNull();
    expect(viewers.write.sign).toBeNull();
  });

  it('opens for nobody else, as from nobody else, nor in another place, nor as a collection box', async () => {
    const { organiser, viewer, editor } = await people();
    const key = await newCollectionKey();
    const box = await sealCollectionAccess(key, await newWriteKey(), from(organiser, 'minh', viewer, 'hoa'), place, false);
    for (const [label, attempt] of [
      ['another recipient', () => openCollectionAccess(box, to(editor, 'hoa', organiser, 'minh'), place)],
      ['another sender', () => openCollectionAccess(box, to(viewer, 'hoa', editor, 'minh'), place)],
      ['another sender id', () => openCollectionAccess(box, to(viewer, 'hoa', organiser, 'lan'), place)],
      ['another generation', () => openCollectionAccess(box, to(viewer, 'hoa', organiser, 'minh'), { ...place, generation: 3 })],
      ['another collection', () => openCollectionAccess(box, to(viewer, 'hoa', organiser, 'minh'), { ...place, collectionId: 'other' })],
      ['as a collection box', () => openCollectionKey(box, to(viewer, 'hoa', organiser, 'minh'), place)],
    ] as const) {
      await expect(attempt(), label).rejects.toBeInstanceOf(DecryptionError);
    }
    // Nor does a collection box open as an access box: a generation's kind is the box's, never the server's word.
    const plain = await sealCollectionKey(key, from(organiser, 'minh', viewer, 'hoa'), place);
    await expect(openCollectionAccess(plain, to(viewer, 'hoa', organiser, 'minh'), place)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('refuses a private half that is not the public half’s', async () => {
    const { organiser, editor } = await people();
    const key = await newCollectionKey();
    const listed = await newWriteKey();
    const other = await newWriteKey();
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', other.sign!));
    const body = utf8(JSON.stringify({ key: await exportDataKey(key), write: listed.publicKey, sign: toBase64(pkcs8) }));
    const { COLLECTION_ACCESS_BOX_INFO, collectionAccessAad } = await import('../src/keys/org/labels.js');
    const box = await sealAuthBox(organiser, editor.publicKey, body, COLLECTION_ACCESS_BOX_INFO, collectionAccessAad('fam-1', 'vault', 2, 'minh', 'lan'));
    await expect(openCollectionAccess(box, to(editor, 'lan', organiser, 'minh'), place)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('is never made to let someone edit by one who may only view', async () => {
    const { organiser, viewer } = await people();
    const key = await newCollectionKey();
    const write = await newWriteKey();
    const viewers = await openCollectionAccess(await sealCollectionAccess(key, write, from(organiser, 'minh', viewer, 'hoa'), place, false), to(viewer, 'hoa', organiser, 'minh'), place);
    await expect(sealCollectionAccess(key, viewers.write, from(viewer, 'hoa', organiser, 'minh'), place, true)).rejects.toThrow('Only someone who may edit this vault can let another edit it.');
  });
});

describe('what a write key signs', () => {
  it('a record and a deletion, each for its own place, and nothing a viewer signs', async () => {
    const key = await newCollectionKey();
    const write = await newWriteKey();
    const box = await signOrgRecord(write, await sealOrgRecord(key, { site: 'bank' }, record), record, false);
    await checkOrgRecord(write, box, record, false);
    expect(await openOrgRecord(key, box, record)).toEqual({ site: 'bank' });
    const gone = await signOrgRecord(write, await sealOrgTombstone(key, record), record, true);
    await checkOrgRecord(write, gone, record, true);

    const elsewhere = [
      { ...record, rev: 4 },
      { ...record, id: 'login-2' },
      { ...record, generation: 3 },
      { ...record, collectionId: 'other' },
    ];
    for (const at of elsewhere) await expect(checkOrgRecord(write, box, at, false), JSON.stringify(at)).rejects.toBeInstanceOf(DecryptionError);
    // A record's signature does not stand for its deletion, nor the other way.
    await expect(checkOrgRecord(write, box, record, true)).rejects.toBeInstanceOf(DecryptionError);
    await expect(checkOrgRecord(write, gone, record, false)).rejects.toBeInstanceOf(DecryptionError);

    // Unsigned, signed by another write key, or with the box changed under the signature.
    const unsigned = await sealOrgRecord(key, { site: 'evil' }, record);
    await expect(checkOrgRecord(write, unsigned, record, false)).rejects.toBeInstanceOf(DecryptionError);
    const forged = await signOrgRecord(await newWriteKey(), unsigned, record, false);
    await expect(checkOrgRecord(write, forged, record, false)).rejects.toBeInstanceOf(DecryptionError);
    await expect(checkOrgRecord(write, { ...box, ct: unsigned.ct }, record, false)).rejects.toBeInstanceOf(DecryptionError);
    await expect(checkOrgRecord(write, { ...box, sig: 'not base64 at all' }, record, false)).rejects.toBeInstanceOf(DecryptionError);

    await expect(signOrgRecord({ ...write, sign: null }, unsigned, record, false)).rejects.toThrow('You can view this vault, not change it.');
  });

  it('who holds a collection and who may only view, for its generation', async () => {
    const key = await newCollectionKey();
    const write = await newWriteKey();
    const sealed = await sealCollectionHolders(key, ['minh', 'lan', 'hoa'], place, ['hoa']);
    const box = await signCollectionHolders(write, sealed, place);
    await checkCollectionHolders(write, box, place);
    expect(await openCollectionMembers(key, box, place)).toEqual({ holders: ['hoa', 'lan', 'minh'], viewers: ['hoa'] });
    await expect(checkCollectionHolders(write, box, { ...place, generation: 3 })).rejects.toBeInstanceOf(DecryptionError);
    await expect(checkCollectionHolders(write, sealed, place)).rejects.toBeInstanceOf(DecryptionError);
    // Without a write key a list says nothing of viewers.
    expect((await openCollectionMembers(key, await sealCollectionHolders(key, ['minh'], place), place)).viewers).toBeNull();
    // A viewer is someone in it.
    await expect(sealCollectionHolders(key, ['minh'], place, ['hoa'])).rejects.toThrow('Only someone let into this vault can be set to view it.');
  });
});
