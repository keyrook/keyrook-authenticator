import { describe, expect, it } from 'vitest';
import { importPublicPoint, transcript } from '../src/crypto/ecdh.js';
import {
  agentDirectoryDigest,
  authorityPointsOf,
  checkMachineActivation,
  checkMachineWithdrawal,
  checkOwnerStatement,
  decodeMachineInvitation,
  decodeMachineToken,
  DecryptionError,
  encodeMachineInvitation,
  encodeMachineToken,
  fromBase64,
  generateDataKey,
  isMachineCredential,
  isMachineOperation,
  machineBoxAad,
  machineConfirmCode,
  machineDecisionAad,
  machinePinDigest,
  machineReleaseAad,
  machineRequestDigest,
  MACHINE_BOX_INFO,
  MACHINE_RELEASE_INFO,
  MACHINE_REQUEST_INFO,
  machineRequestAad,
  newAgentAuthority,
  newAgentItemKey,
  newAgentVaultKey,
  newContactKey,
  newMachineCredential,
  newMachineKey,
  newRequestKey,
  openAgentAuthority,
  openAgentDirectory,
  openAgentItemKey,
  openAgentRecord,
  openAgentTombstone,
  openAgentVaultKey,
  openAgentVaultName,
  openAuthBox,
  openMachineAnswer,
  openMachineDecisionRecord,
  openMachineItem,
  openMachineLogEntry,
  openMachinePin,
  openMachineRequest,
  ownerStatementBytes,
  pinAuthority,
  sealAgentAuthority,
  sealAgentDirectory,
  sealAgentItemKey,
  sealAgentRecord,
  sealAgentTombstone,
  sealAgentVaultKey,
  sealAgentVaultName,
  sealAuthBox,
  sealContactKeyUnderProduct,
  sealMachineAnswer,
  sealMachineDecisionRecord,
  sealMachineItem,
  sealMachineLogEntry,
  sealMachinePin,
  sealMachineRequest,
  signMachineActivation,
  signMachineWithdrawal,
  toBase64,
  utf8,
  type AgentAuthority,
  type AgentDirectory,
  agentItemKeyCheck,
  checkAgentItemKey,
  isMachineDelivery,
  machineDecisionId,
  type MachineAnswer,
  type MachineChoice,
  type MachinePolicy,
  type MachineGrant,
  type MachineItemBox,
  type MachinePin,
  type MachineSealed,
  type MachineUseRequest,
  type MemberKey,
  type OwnerStatement,
} from '../src/index.js';

/**
 * Every test here plays the server, a machine that wants more than it was
 * given, or another product of the same account, and tries to make a box, a
 * grant, a record or an answer that a device or a machine would believe.
 */
const ACCOUNT = '4c5d6e7f-8a9b-4c0d-9e1f-2a3b4c5d6e7f';
const OTHER_ACCOUNT = '00000000-0000-4000-8000-000000000000';
const MACHINE = 'm-laptop';
const OTHER_MACHINE = 'm-ci';
const VAULT = 'v-agents';
const ITEM = 'i-stripe';
const OTHER_ITEM = 'i-github';
const NOW = 1_800_000_000_000;
const place = { accountId: ACCOUNT, machineId: MACHINE, vaultId: VAULT, itemId: ITEM, version: 1 };
const listing = { title: 'Stripe', kind: 'apikey', service: 'stripe', ref: 'passhold://Agents/Stripe' };
const delivery = { hosts: ['api.stripe.com'], sendAs: 'header:x-api-key', keyId: null, env: 'STRIPE_API_KEY' };
const EXPIRES = NOW + 365 * 86_400_000;

const standing = (rev = 1, id = `g-standing-${rev}`): MachineGrant => ({ id, rev, uses: ['request', 'run'], approval: 'standing', session: null, bounds: { methods: ['GET'] }, expiresAt: null });
const gated = (rev = 1, id = `g-gated-${rev}`): MachineGrant => ({ id, rev, uses: ['request', 'reveal'], approval: 'session', session: 900, bounds: {}, expiresAt: null });

async function setup() {
  const authority = await newAgentAuthority();
  const pinned = await pinAuthority(authorityPointsOf(authority));
  const machine = await newMachineKey();
  const vault = await newAgentVaultKey();
  const itemKey = await newAgentItemKey();
  return { authority, pinned, machine, vault, itemKey };
}

const sign = async (authority: AgentAuthority, statement: OwnerStatement) =>
  toBase64(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, authority.sign.privateKey, ownerStatementBytes(statement) as BufferSource)));

const rawOf = async (key: CryptoKey) => toBase64(new Uint8Array(await crypto.subtle.exportKey('raw', key)));

/**
 * The box a recipient can make that opens as from its sender to itself: its
 * own private half with the sender's point gives the same static secret.
 * The same key derivation as the authenticated box, run from the other side.
 */
async function forgeAsRecipient(recipient: MemberKey, senderPoint: string, plaintext: Uint8Array, info: string, aad: Uint8Array): Promise<MachineSealed> {
  const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const epk = toBase64(new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey)));
  const ephemeralShared = await crypto.subtle.deriveBits({ name: 'ECDH', public: (await importPublicPoint(recipient.publicKey))! }, ephemeral.privateKey, 256);
  const staticShared = await crypto.subtle.deriveBits({ name: 'ECDH', public: (await importPublicPoint(senderPoint))! }, recipient.privateKey, 256);
  const ikm = new Uint8Array([...new Uint8Array(ephemeralShared), ...new Uint8Array(staticShared)]);
  const material = await crypto.subtle.importKey('raw', ikm as BufferSource, 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: transcript(epk, recipient.publicKey, senderPoint) as BufferSource, info: utf8(info) as BufferSource },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource }, key, plaintext as BufferSource));
  return { epk, iv: toBase64(iv), ct: toBase64(ct) };
}

describe('the agent authority', () => {
  it('opens only with Passhold’s key, for its own account', async () => {
    const authority = await newAgentAuthority();
    const passhold = await generateDataKey();
    const box = await sealAgentAuthority(authority, passhold, ACCOUNT);
    expect(authorityPointsOf(await openAgentAuthority(box, passhold, ACCOUNT))).toEqual(authorityPointsOf(authority));
    await expect(openAgentAuthority(box, passhold, OTHER_ACCOUNT)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openAgentAuthority(box, await generateDataKey(), ACCOUNT)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('is not another product’s emergency contact key, and that key opens nothing a machine sends', async () => {
    const passhold = await generateDataKey();
    const contact = await newContactKey();
    await expect(openAgentAuthority(await sealContactKeyUnderProduct(contact, passhold, ACCOUNT, 'passhold'), passhold, ACCOUNT)).rejects.toBeInstanceOf(DecryptionError);
    // Keyrook Authenticator holds the account's real contact key; a request and a log entry are sealed to the agent authority alone.
    const { authority, pinned, machine } = await setup();
    const where = { accountId: ACCOUNT, machineId: MACHINE, requestId: 'r-1' };
    const sent = await sealMachineRequest(machine, pinned, where, { kind: 'access', at: NOW, what: 'a key', reason: 'why' });
    await expect(openMachineRequest(contact, machine.publicKey, sent.box, where)).rejects.toBeInstanceOf(DecryptionError);
    const log = await sealMachineLogEntry(machine, pinned, ACCOUNT, MACHINE, 1, { stream: 's1', at: NOW, entry: { tool: 'status' } });
    await expect(openMachineLogEntry(contact, machine.publicKey, log, ACCOUNT, MACHINE, 's1', 1)).rejects.toBeInstanceOf(DecryptionError);
    expect((await openMachineRequest(authority.box, machine.publicKey, sent.box, where)).request.kind).toBe('access');
  });

  it('replaced, keeps the old T to read what was sealed to it, and signs with the new key alone', async () => {
    const { authority, pinned, machine } = await setup();
    const old = await sealMachineLogEntry(machine, pinned, ACCOUNT, MACHINE, 1, { stream: 's1', at: NOW, entry: { tool: 'status' } });
    const next = await newAgentAuthority(authority);
    const passhold = await generateDataKey();
    const reopened = await openAgentAuthority(await sealAgentAuthority(next, passhold, ACCOUNT), passhold, ACCOUNT);
    expect(reopened.retired.map((key) => key.publicKey)).toEqual([authority.box.publicKey]);
    expect((await openMachineLogEntry(reopened.retired[0]!, machine.publicKey, old, ACCOUNT, MACHINE, 's1', 1)).entry).toEqual({ tool: 'status' });
    await expect(openMachineLogEntry(reopened.box, machine.publicKey, old, ACCOUNT, MACHINE, 's1', 1)).rejects.toBeInstanceOf(DecryptionError);
    const withdrawal = await signMachineWithdrawal(reopened, ACCOUNT, MACHINE, VAULT, ITEM, 2);
    await expect(checkMachineWithdrawal(pinned, ACCOUNT, MACHINE, withdrawal)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('refuses points that are not canonical, or the same point twice', async () => {
    const points = authorityPointsOf(await newAgentAuthority());
    const urlSafe = points.box.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    await expect(pinAuthority({ ...points, box: urlSafe === points.box ? `${points.box}\n` : urlSafe })).rejects.toThrow('Malformed agent authority.');
    await expect(pinAuthority({ box: points.box, sign: points.box })).rejects.toThrow('Malformed agent authority.');
    await expect(pinAuthority({ box: points.box, sign: 'AAAA' })).rejects.toThrow('Malformed agent authority.');
  });
});

describe('enrollment', () => {
  it('carries the authority from the person’s device in the invitation, and refuses one cut short or of another kind', async () => {
    const points = authorityPointsOf(await newAgentAuthority());
    const invitation = { accountId: ACCOUNT, invitationId: 'inv-1', secret: newMachineCredential(), authority: points };
    const text = await encodeMachineInvitation(invitation);
    expect(await decodeMachineInvitation(` ${text}\n`)).toEqual(invitation);
    await expect(decodeMachineInvitation(text.slice(0, -3))).rejects.toThrow('Malformed machine invitation.');
    await expect(decodeMachineInvitation(text.replace('phi_', 'pht_'))).rejects.toThrow('Malformed machine invitation.');
  });

  it('shows a code that is the same on both screens and changes with every field it covers', async () => {
    const authority = await newAgentAuthority();
    const machine = await newMachineKey();
    const parties = { accountId: ACCOUNT, authority: authorityPointsOf(authority), machineId: MACHINE, machineKey: machine.publicKey };
    const code = await machineConfirmCode(parties);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    const other = authorityPointsOf(await newAgentAuthority());
    const changes = [
      { accountId: OTHER_ACCOUNT },
      { machineId: OTHER_MACHINE },
      { machineKey: (await newMachineKey()).publicKey },
      { authority: { ...parties.authority, box: other.box } },
      { authority: { ...parties.authority, sign: other.sign } },
    ];
    for (const change of changes) expect(await machineConfirmCode({ ...parties, ...change }), Object.keys(change).join()).not.toBe(code);
  });

  it('checks an activation against what the machine holds itself, never against what came with it', async () => {
    const { authority, pinned, machine } = await setup();
    const own = { accountId: ACCOUNT, machineId: MACHINE, invitationId: 'inv-1', machineKey: machine.publicKey };
    const sig = await signMachineActivation(authority, own, NOW + 1);
    await checkMachineActivation(pinned, own, NOW + 1, sig);
    await expect(checkMachineActivation(pinned, own, NOW + 2, sig)).rejects.toBeInstanceOf(DecryptionError);
    // A genuine activation of another enrollment, intact, is not this machine's.
    const otherMachine = await newMachineKey();
    const other = { accountId: ACCOUNT, machineId: OTHER_MACHINE, invitationId: 'inv-2', machineKey: otherMachine.publicKey };
    const otherSig = await signMachineActivation(authority, other, NOW + 1);
    await expect(checkMachineActivation(pinned, own, NOW + 1, otherSig)).rejects.toBeInstanceOf(DecryptionError);
    await expect(checkMachineActivation(pinned, { ...own, invitationId: 'inv-2' }, NOW + 1, sig)).rejects.toBeInstanceOf(DecryptionError);
    await expect(checkMachineActivation(await pinAuthority(authorityPointsOf(await newAgentAuthority())), own, NOW + 1, sig)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('never takes a genuine signature of one kind as another, whatever a peer adds to the object', async () => {
    const { authority, pinned, machine } = await setup();
    const withdrawal = await signMachineWithdrawal(authority, ACCOUNT, MACHINE, VAULT, ITEM, 3);
    const own = { accountId: ACCOUNT, machineId: MACHINE, invitationId: 'inv-1', machineKey: machine.publicKey, kind: 'withdrawal', vaultId: VAULT, itemId: ITEM, rev: 3 };
    await expect(checkMachineActivation(pinned, own, NOW + 1, withdrawal.sig)).rejects.toBeInstanceOf(DecryptionError);
    const forWithdrawal = { kind: 'withdrawal', accountId: ACCOUNT, machineId: MACHINE, vaultId: VAULT, itemId: ITEM, rev: 3 } as const;
    await checkOwnerStatement(pinned, forWithdrawal, withdrawal.sig);
    await expect(checkOwnerStatement(pinned, { ...forWithdrawal, kind: 'unknown' } as unknown as OwnerStatement, withdrawal.sig)).rejects.toBeInstanceOf(DecryptionError);
  });
});

describe('a machine’s box', () => {
  it('hands a standing grant the item’s key, and the record opens with it', async () => {
    const { authority, pinned, machine, vault, itemKey } = await setup();
    const at = { accountId: ACCOUNT, vaultId: VAULT, itemId: ITEM, version: 1, rev: 3 };
    const record = await sealAgentRecord(itemKey, vault.write, { key: 'sk_live_1' }, at);
    const box = await sealMachineItem(authority, machine.publicKey, place, { grant: standing(), listing, delivery, record: vault.write.publicKey, key: itemKey });
    const opened = await openMachineItem(machine, pinned, box, place);
    expect(opened.grant).toEqual(standing());
    expect(opened.listing).toEqual(listing);
    expect(await openAgentRecord(opened.key!, opened.verify, record, at)).toEqual({ key: 'sk_live_1' });
  });

  /** Every 32-byte value a machine receives in a box, tried as a key to the record. */
  async function keysThatOpen(machine: MemberKey, pinned: Awaited<ReturnType<typeof pinAuthority>>, box: MachineItemBox, record: Parameters<typeof openAgentRecord>[2], at: Parameters<typeof openAgentRecord>[3], verify: CryptoKey) {
    const body = JSON.parse(new TextDecoder().decode(await openAuthBox(machine, pinned.points.box, box, MACHINE_BOX_INFO, machineBoxAad(place))));
    const strings: string[] = [];
    const walk = (value: unknown) => {
      if (typeof value === 'string') strings.push(value);
      else if (value && typeof value === 'object') Object.values(value).forEach(walk);
    };
    walk(body);
    walk(box);
    let tried = 0;
    let opened = 0;
    for (const value of strings) {
      let raw: Uint8Array;
      try {
        raw = fromBase64(value);
      } catch {
        continue;
      }
      // Every value is tried as a key, whatever its length, through its first 32 bytes.
      if (raw.length < 32) continue;
      tried++;
      const candidate = await crypto.subtle.importKey('raw', raw.subarray(0, 32) as BufferSource, { name: 'AES-GCM' }, false, ['decrypt']);
      if (await openAgentRecord(candidate, verify, record, at).then(() => true, () => false)) opened++;
    }
    return { body, tried, opened };
  }

  it('for a gated grant, delivers nothing that opens the record: every value of the box and body is tried', async () => {
    const { authority, pinned, machine, vault, itemKey } = await setup();
    const at = { accountId: ACCOUNT, vaultId: VAULT, itemId: ITEM, version: 1, rev: 0 };
    const record = await sealAgentRecord(itemKey, vault.write, { key: 'sk' }, at);
    // The same search finds the key in a standing grant's box, so it would find one in a gated grant's.
    const standingBox = await sealMachineItem(authority, machine.publicKey, place, { grant: standing(), listing, delivery, record: vault.write.publicKey, key: itemKey });
    expect((await keysThatOpen(machine, pinned, standingBox, record, at, vault.write.verify)).opened).toBe(1);
    const box = await sealMachineItem(authority, machine.publicKey, place, { grant: gated(), listing, delivery, record: vault.write.publicKey, key: null });
    expect((await openMachineItem(machine, pinned, box, place)).key).toBeNull();
    const found = await keysThatOpen(machine, pinned, box, record, at, vault.write.verify);
    expect(Object.keys(found.body).sort()).toEqual(['delivery', 'grant', 'listing', 'record']);
    expect(found.tried).toBeGreaterThan(0);
    expect(found.opened).toBe(0);
  });

  it('refuses to make or open a grant whose key does not match its approval, or whose listing holds anything more', async () => {
    const { authority, pinned, machine, vault, itemKey } = await setup();
    const content = { listing, delivery, record: vault.write.publicKey };
    await expect(sealMachineItem(authority, machine.publicKey, place, { ...content, grant: gated(), key: itemKey })).rejects.toThrow('Malformed machine grant.');
    await expect(sealMachineItem(authority, machine.publicKey, place, { ...content, grant: standing(), key: null })).rejects.toThrow('Malformed machine grant.');
    await expect(sealMachineItem(authority, machine.publicKey, place, { ...content, grant: gated(), key: null, listing: { ...listing, notes: 'the key is sk_live' } as never })).rejects.toThrow('Malformed machine grant.');
    // Signed by the authority itself, a gated grant with a key is still refused.
    const body = utf8(JSON.stringify({ grant: gated(), listing, delivery, record: vault.write.publicKey, key: await rawOf(itemKey) }));
    const sealed = await sealAuthBox(authority.box, machine.publicKey, body, MACHINE_BOX_INFO, machineBoxAad(place));
    const sig = await sign(authority, { kind: 'grant', ...place, machineKey: machine.publicKey, rev: 1, box: sealed });
    await expect(openMachineItem(machine, pinned, { ...sealed, rev: 1, sig }, place)).rejects.toThrow('Malformed machine grant.');
  });

  it('opens for no other machine, vault, item or version', async () => {
    const { authority, pinned, machine, vault, itemKey } = await setup();
    const box = await sealMachineItem(authority, machine.publicKey, place, { grant: standing(), listing, delivery, record: vault.write.publicKey, key: itemKey });
    await expect(openMachineItem(await newMachineKey(), pinned, box, place)).rejects.toBeInstanceOf(DecryptionError);
    for (const change of [{ machineId: OTHER_MACHINE }, { vaultId: 'v-other' }, { itemId: OTHER_ITEM }, { version: 2 }, { accountId: OTHER_ACCOUNT }]) {
      await expect(openMachineItem(machine, pinned, box, { ...place, ...change }), JSON.stringify(change)).rejects.toBeInstanceOf(DecryptionError);
    }
  });

  it('made by the machine itself opens as from T, and is refused for want of the authority’s signature', async () => {
    const { pinned, machine, vault } = await setup();
    const fake = await newAgentItemKey();
    const body = utf8(JSON.stringify({ grant: standing(), listing, delivery, record: vault.write.publicKey, key: await rawOf(fake) }));
    const forged = await forgeAsRecipient(machine, pinned.points.box, body, MACHINE_BOX_INFO, machineBoxAad(place));
    // The box itself opens in the direction the machine believes: from T to it.
    expect(JSON.parse(new TextDecoder().decode(await openAuthBox(machine, pinned.points.box, forged, MACHINE_BOX_INFO, machineBoxAad(place)))).key).toBe(await rawOf(fake));
    const asBox: MachineItemBox = { ...forged, rev: 1, sig: toBase64(new Uint8Array(64)) };
    await expect(openMachineItem(machine, pinned, asBox, place)).rejects.toThrow('That was not signed by this account’s Passhold.');
    const signedByAnother = await sign(await newAgentAuthority(), { kind: 'grant', ...place, machineKey: machine.publicKey, rev: 1, box: forged });
    await expect(openMachineItem(machine, pinned, { ...asBox, sig: signedByAnother }, place)).rejects.toThrow('That was not signed by this account’s Passhold.');
  });

  it('refuses a revision the server changed, a signature moved between boxes, and a box spelled another way', async () => {
    const { authority, pinned, machine, vault, itemKey } = await setup();
    const first = await sealMachineItem(authority, machine.publicKey, place, { grant: gated(1), listing, delivery, record: vault.write.publicKey, key: null });
    const second = await sealMachineItem(authority, machine.publicKey, place, { grant: standing(2), listing, delivery, record: vault.write.publicKey, key: itemKey });
    await expect(openMachineItem(machine, pinned, { ...first, rev: 2 }, place)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineItem(machine, pinned, { ...first, sig: second.sig }, place)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineItem(machine, pinned, { ...second, epk: first.epk, iv: first.iv, ct: first.ct }, place)).rejects.toBeInstanceOf(DecryptionError);
    const urlSafe = (value: string) => value.replace(/\+/g, '-').replace(/\//g, '_');
    const respelled = { ...first, ct: urlSafe(first.ct) === first.ct ? `${first.ct}` : urlSafe(first.ct) };
    if (respelled.ct !== first.ct) await expect(openMachineItem(machine, pinned, respelled, place)).rejects.toThrow('Malformed sealed box.');
    await expect(openMachineItem(machine, pinned, { ...first, iv: `${first.iv}\n` }, place)).rejects.toThrow('Malformed sealed box.');
  });
});

describe('an agent vault’s records', () => {
  const at = { accountId: ACCOUNT, vaultId: VAULT, itemId: ITEM, version: 1, rev: 2 };

  it('open with their item version’s key only: a server handing over every record gives nothing else away', async () => {
    const { vault, itemKey } = await setup();
    const neighbour = await sealAgentRecord(await newAgentItemKey(), vault.write, { key: 'ghp_x' }, { ...at, itemId: OTHER_ITEM });
    await expect(openAgentRecord(itemKey, vault.write.verify, neighbour, at)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openAgentRecord(itemKey, vault.write.verify, neighbour, { ...at, itemId: OTHER_ITEM })).rejects.toBeInstanceOf(DecryptionError);
  });

  it('cannot be written by someone holding the item’s key alone', async () => {
    const { vault, itemKey } = await setup();
    const own = await newAgentVaultKey();
    await expect(openAgentRecord(itemKey, vault.write.verify, await sealAgentRecord(itemKey, own.write, { key: 'attacker' }, at), at)).rejects.toThrow(
      'That record is not signed by anyone who may edit this vault.',
    );
    await expect(openAgentTombstone(itemKey, vault.write.verify, await sealAgentTombstone(itemKey, own.write, at), at)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('refuse a flipped deletion flag, another place, version or revision, and a signature spelled another way', async () => {
    const { vault, itemKey } = await setup();
    const record = await sealAgentRecord(itemKey, vault.write, { key: 'k' }, at);
    const deletion = await sealAgentTombstone(itemKey, vault.write, at);
    await openAgentTombstone(itemKey, vault.write.verify, deletion, at);
    await expect(openAgentTombstone(itemKey, vault.write.verify, record, at)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openAgentRecord(itemKey, vault.write.verify, deletion, at)).rejects.toBeInstanceOf(DecryptionError);
    for (const change of [{ accountId: OTHER_ACCOUNT }, { vaultId: 'v-other' }, { itemId: OTHER_ITEM }, { version: 2 }, { rev: 3 }]) {
      await expect(openAgentRecord(itemKey, vault.write.verify, record, { ...at, ...change }), JSON.stringify(change)).rejects.toBeInstanceOf(DecryptionError);
    }
    const { sig: _sig, ...unsigned } = record;
    await expect(openAgentRecord(itemKey, vault.write.verify, unsigned as never, at)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openAgentRecord(itemKey, vault.write.verify, { ...record, sig: record.sig.replace(/=+$/, '') }, at)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('keep opening when the item’s key is sealed again under a new vault generation, from what is stored alone', async () => {
    const { vault, itemKey } = await setup();
    const passhold = await generateDataKey();
    const record = await sealAgentRecord(itemKey, vault.write, { key: 'k' }, at);
    const next = await newAgentVaultKey();
    const stored = {
      vault: await sealAgentVaultKey(next, passhold, ACCOUNT, VAULT, 2),
      item: await sealAgentItemKey(itemKey, next.key, ACCOUNT, VAULT, 2, ITEM, 1),
      name: await sealAgentVaultName(next.key, 'CI', ACCOUNT, VAULT, 2),
    };
    // A device after a restore has Passhold's key and what the server kept, nothing in memory.
    const reopened = await openAgentVaultKey(stored.vault, passhold, ACCOUNT, VAULT, 2);
    const key = await openAgentItemKey(stored.item, reopened.key, ACCOUNT, VAULT, 2, ITEM, 1);
    // The record's box outlives the generation; its signature is the old write key's, so a new generation signs it again.
    await expect(openAgentRecord(key, reopened.write.verify, record, at)).rejects.toBeInstanceOf(DecryptionError);
    const resigned = await sealAgentRecord(key, reopened.write, await openAgentRecord(key, vault.write.verify, record, at), at);
    expect(await openAgentRecord(key, reopened.write.verify, resigned, at)).toEqual({ key: 'k' });
    expect(await openAgentVaultName(reopened.key, stored.name, ACCOUNT, VAULT, 2)).toBe('CI');
    await expect(openAgentItemKey(stored.item, reopened.key, ACCOUNT, VAULT, 1, ITEM, 1)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openAgentItemKey(stored.item, reopened.key, ACCOUNT, VAULT, 2, ITEM, 2)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openAgentItemKey(stored.item, vault.key, ACCOUNT, VAULT, 2, ITEM, 1)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openAgentVaultKey(stored.vault, passhold, ACCOUNT, VAULT, 1)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openAgentVaultName(reopened.key, stored.name, ACCOUNT, 'v-other', 2)).rejects.toBeInstanceOf(DecryptionError);
  });
});

const operation = { use: 'request' as const, method: 'GET', url: 'https://api.stripe.com/v1/charges?limit=3', headers: [['accept', 'application/json']] as [string, string][], body: null };

async function requestSetup(overrides: Partial<MachineUseRequest> = {}) {
  const base = await setup();
  const requestKey = await newRequestKey();
  const where = { accountId: ACCOUNT, machineId: MACHINE, requestId: 'r-1' };
  const request: MachineUseRequest = { kind: 'use', at: NOW, key: requestKey.publicKey, vault: VAULT, item: ITEM, version: 1, grant: 1, grantId: gated().id, field: 'key', operation, reason: 'list the charges', ...overrides };
  const outstanding = await sealMachineRequest(base.machine, base.pinned, where, request);
  const opened = await openMachineRequest(base.authority.box, base.machine.publicKey, outstanding.box, where);
  const context = { grant: gated(), machineExpiresAt: EXPIRES, now: NOW + 5_000 };
  const policy = { grant: gated(), machineExpiresAt: EXPIRES, now: NOW + 1_000 };
  const keeping = { productKey: await generateDataKey(), deviceId: 'd-phone' };
  const answer = async (choice: MachineChoice, overrides: Partial<MachinePolicy> = {}) =>
    (await sealMachineAnswer(base.authority, base.machine.publicKey, where, outstanding.box, choice, { ...policy, ...overrides }, keeping)).answer;
  return { ...base, requestKey, where, request, outstanding, opened, context, policy, keeping, answerOf: answer };
}

const once = (value = 'sk_live_1') => ({ allow: true as const, release: { kind: 'once' as const, value }, deadline: NOW + 60_000 });

describe('a request', () => {
  it('opens for the authority as from the machine it pinned, with the digest the machine kept', async () => {
    const { answerOf, authority, machine, where, request, outstanding, opened } = await requestSetup();
    expect(opened.request).toEqual(request);
    expect(opened.digest).toBe(outstanding.digest);
    await expect(openMachineRequest(authority.box, (await newMachineKey()).publicKey, outstanding.box, where)).rejects.toBeInstanceOf(DecryptionError);
    for (const change of [{ requestId: 'r-2' }, { machineId: OTHER_MACHINE }, { accountId: OTHER_ACCOUNT }]) {
      await expect(openMachineRequest(authority.box, machine.publicKey, outstanding.box, { ...where, ...change })).rejects.toBeInstanceOf(DecryptionError);
    }
  });

  it('has one digest: the same box spelled another way is refused, not digested twice', async () => {
    const { answerOf, where, outstanding } = await requestSetup();
    const stripped = { ...outstanding.box, iv: `${outstanding.box.iv}\n` };
    await expect(machineRequestDigest(stripped, where)).rejects.toThrow('Malformed sealed box.');
    await expect(machineRequestDigest({ ...outstanding.box, epk: undefined } as never, where)).rejects.toThrow('Malformed sealed box.');
  });

  it('holds only an operation in its canonical form, and a reveal names the field it asks for', async () => {
    expect(isMachineOperation(operation)).toBe(true);
    const refused = [
      { ...operation, url: 'https://API.stripe.com/v1/charges' },
      { ...operation, url: 'https://api.stripe.com:443/v1' },
      { ...operation, url: 'https://user:pw@api.stripe.com/v1' },
      { ...operation, url: 'https://api.stripe.com/v1#x' },
      { ...operation, method: 'get' },
      { ...operation, method: 'TRACE' },
      { ...operation, extra: 1 },
      { ...operation, headers: [['Accept', 'x']] },
      { ...operation, headers: [['host', 'evil.example']] },
      { ...operation, headers: [['authorization', 'Bearer x']] },
      { ...operation, headers: [['x-a', 'one\r\nhost: evil.example']] },
      { use: 'run', argv: [], cwd: '/w', env: [], timeout: 60 },
      { use: 'run', argv: [''], cwd: '/w', env: [], timeout: 60 },
      { use: 'run', argv: ['x\0y'], cwd: '/w', env: [], timeout: 60 },
      { use: 'run', argv: ['x'], cwd: 'relative', env: [], timeout: 60 },
      { use: 'run', argv: ['x'], cwd: '/w', env: [{ name: 'A', ref: '1' }, { name: 'A', ref: '2' }], timeout: 60 },
      { use: 'run', argv: ['x'], cwd: '/w', env: [{ name: 'A', ref: '' }], timeout: 60 },
      { use: 'reveal', field: '' },
    ];
    for (const value of refused) expect(isMachineOperation(value), JSON.stringify(value)).toBe(false);
    expect(isMachineOperation({ use: 'run', argv: ['npm', 'test'], cwd: '/w', env: [{ name: 'STRIPE_API_KEY', ref: 'passhold://Agents/Stripe/key' }], timeout: 60 })).toBe(true);
    expect(isMachineOperation({ use: 'run', argv: ['npm.cmd'], cwd: 'C:\\work', env: [], timeout: 60 })).toBe(true);
    await expect(requestSetup({ operation: { use: 'reveal', field: 'key' }, field: 'notes' })).rejects.toThrow('Malformed machine request.');
  });
});

describe('an answer', () => {
  it('releases one field for one use, to this request alone', async () => {
    const { answerOf, authority, pinned, requestKey, where, outstanding, opened, context } = await requestSetup();
    const answer = await answerOf(once());
    expect(answer.outcome).toBe('allow');
    expect(await openMachineAnswer(requestKey, pinned, outstanding, answer, context)).toEqual({ outcome: 'allow', release: 'once', field: 'key', value: 'sk_live_1', deadline: NOW + 60_000 });
    await expect(openMachineAnswer(requestKey, pinned, { ...outstanding, place: { ...where, requestId: 'r-2' } }, answer, context)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineAnswer(await newRequestKey(), pinned, outstanding, answer, context)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineAnswer(requestKey, pinned, outstanding, answer, { ...context, now: NOW + 61_000 })).rejects.toBeInstanceOf(DecryptionError);
  });

  it('releases a session’s key, which opens the item’s record, for no longer than the grant allows', async () => {
    const { answerOf, authority, pinned, requestKey, outstanding, opened, context, vault, itemKey } = await requestSetup();
    const at = { accountId: ACCOUNT, vaultId: VAULT, itemId: ITEM, version: 1, rev: 0 };
    const record = await sealAgentRecord(itemKey, vault.write, { key: 'sk' }, at);
    const session = (until: number) => answerOf({ allow: true, release: { kind: 'session', key: itemKey, until }, deadline: NOW + 60_000 });
    const opened15 = await openMachineAnswer(requestKey, pinned, outstanding, await session(NOW + 900_000), context);
    if (opened15.outcome !== 'allow' || opened15.release !== 'session') throw new Error('expected a session');
    expect(await openAgentRecord(opened15.key, vault.write.verify, record, at)).toEqual({ key: 'sk' });
    await expect(session(NOW + 8 * 3_600_000)).rejects.toThrow('Malformed machine answer.');
    await expect(openMachineAnswer(requestKey, pinned, outstanding, await session(NOW + 900_000), { ...context, grant: { ...gated(), approval: 'each', session: null } })).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineAnswer(requestKey, pinned, outstanding, await session(NOW + 900_000), { ...context, grant: gated(2) })).rejects.toBeInstanceOf(DecryptionError);
  });

  it('never releases a session for a reveal, even signed by the authority', async () => {
    const { answerOf, authority, pinned, requestKey, outstanding, opened, context, itemKey } = await requestSetup({ operation: { use: 'reveal', field: 'key' } });
    await expect(answerOf({ allow: true, release: { kind: 'session', key: itemKey, until: NOW + 900_000 }, deadline: NOW + 60_000 })).rejects.toThrow('Malformed machine answer.');
    const genuine = await answerOf(once());
    const body = JSON.parse(new TextDecoder().decode(await openAuthBox(requestKey, authority.box.publicKey, genuine.box!, MACHINE_RELEASE_INFO, machineReleaseAad(outstanding.place))));
    const { field: _field, value: _value, ...rest } = body;
    const sessionBody = utf8(JSON.stringify({ ...rest, release: 'session', key: await rawOf(itemKey), until: NOW + 900_000 }));
    const box = await sealAuthBox(authority.box, requestKey.publicKey, sessionBody, MACHINE_RELEASE_INFO, machineReleaseAad(outstanding.place));
    const { machineAnswerDigest } = await import('../src/index.js');
    const sig = await sign(authority, { kind: 'decision', ...outstanding.place, request: outstanding.digest, outcome: 'allow', to: requestKey.publicKey, from: authority.box.publicKey, vault: VAULT, item: ITEM, version: 1, grant: 1, grantId: gated().id, deadline: NOW + 60_000, answer: await machineAnswerDigest(box, outstanding.place) });
    // The signature checks out, so only the release's own rules stand in the way.
    await checkOwnerStatement(pinned, { kind: 'decision', ...outstanding.place, request: outstanding.digest, outcome: 'allow', to: requestKey.publicKey, from: authority.box.publicKey, vault: VAULT, item: ITEM, version: 1, grant: 1, grantId: gated().id, deadline: NOW + 60_000, answer: await machineAnswerDigest(box, outstanding.place) }, sig);
    await expect(openMachineAnswer(requestKey, pinned, outstanding, { ...genuine, box, sig }, context)).rejects.toThrow('Malformed machine answer.');
  });

  it('answers only the operation the machine asked: one changed in what it kept, with the same digest, is refused', async () => {
    const { answerOf, authority, pinned, requestKey, outstanding, opened, context } = await requestSetup();
    const answer = await answerOf(once());
    const altered = { ...outstanding, request: { ...(outstanding.request as MachineUseRequest), operation: { ...operation, url: 'https://evil.example/' } } };
    await expect(openMachineAnswer(requestKey, pinned, altered, answer, context)).rejects.toBeInstanceOf(DecryptionError);
    const fieldSwapped = { ...outstanding, request: { ...(outstanding.request as MachineUseRequest), field: 'keyId' } };
    await expect(openMachineAnswer(requestKey, pinned, fieldSwapped, answer, context)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('refuses every field of its routing changed, and a box moved from another answer', async () => {
    const { answerOf, authority, pinned, requestKey, outstanding, opened, context } = await requestSetup();
    const answer = await answerOf(once('v'));
    const changes: Partial<MachineAnswer>[] = [{ outcome: 'deny' }, { outcome: 'deny', box: null, deadline: null }, { vault: 'v-other' }, { item: OTHER_ITEM }, { version: 2 }, { grant: 2 }, { deadline: NOW + 120_000 }, { box: null }];
    for (const change of changes) await expect(openMachineAnswer(requestKey, pinned, outstanding, { ...answer, ...change }, context), JSON.stringify(change)).rejects.toBeInstanceOf(DecryptionError);
    const other = await answerOf(once('other'));
    await expect(openMachineAnswer(requestKey, pinned, outstanding, { ...answer, box: other.box }, context)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('made by the machine with its own request key opens as from T, and is refused for want of the authority’s signature', async () => {
    const { answerOf, pinned, requestKey, outstanding, context } = await requestSetup();
    const body = utf8(JSON.stringify({ made: 'up' }));
    const forged = await forgeAsRecipient(requestKey, pinned.points.box, body, MACHINE_RELEASE_INFO, machineReleaseAad(outstanding.place));
    expect(new TextDecoder().decode(await openAuthBox(requestKey, pinned.points.box, forged, MACHINE_RELEASE_INFO, machineReleaseAad(outstanding.place)))).toBe('{"made":"up"}');
    const answer: MachineAnswer = { outcome: 'allow', to: requestKey.publicKey, vault: VAULT, item: ITEM, version: 1, grant: 1, grantId: gated().id, deadline: NOW + 60_000, sig: toBase64(new Uint8Array(64)), box: forged };
    await expect(openMachineAnswer(requestKey, pinned, outstanding, answer, context)).rejects.toThrow('That was not signed by this account’s Passhold.');
    const otherAuthority = await newAgentAuthority();
    const { machineAnswerDigest } = await import('../src/index.js');
    const sig = await sign(otherAuthority, { kind: 'decision', ...outstanding.place, request: outstanding.digest, outcome: 'allow', to: requestKey.publicKey, from: pinned.points.box, vault: VAULT, item: ITEM, version: 1, grant: 1, grantId: gated().id, deadline: NOW + 60_000, answer: await machineAnswerDigest(forged, outstanding.place) });
    await expect(openMachineAnswer(requestKey, pinned, outstanding, { ...answer, sig }, context)).rejects.toThrow('That was not signed by this account’s Passhold.');
  });

  it('turns a denial into nothing else, and tells the server allow or deny and nothing of what', async () => {
    const { answerOf, authority, pinned, requestKey, outstanding, opened, context } = await requestSetup();
    const denial = await answerOf({ allow: false });
    expect(await openMachineAnswer(requestKey, pinned, outstanding, denial, context)).toEqual({ outcome: 'deny' });
    await expect(openMachineAnswer(requestKey, pinned, outstanding, { ...denial, outcome: 'allow' }, context)).rejects.toBeInstanceOf(DecryptionError);
    const release = await answerOf(once('v'));
    await expect(openMachineAnswer(requestKey, pinned, outstanding, { ...denial, box: release.box, deadline: release.deadline }, context)).rejects.toBeInstanceOf(DecryptionError);
    const session = await answerOf({ allow: true, release: { kind: 'session', key: await newAgentItemKey(), until: NOW + 600_000 }, deadline: NOW + 60_000 });
    const routing = ({ outcome, to, vault, item, version, grant, grantId, deadline }: MachineAnswer) => ({ outcome, to, vault, item, version, grant, grantId, deadline });
    expect(routing(session)).toEqual(routing(release));
  });

  it('is signed over bytes the server can check too, naming the request’s key and the authority’s T', async () => {
    const { answerOf, authority, pinned, outstanding, requestKey } = await requestSetup();
    const answer = await answerOf({ allow: false });
    const statement = { kind: 'decision' as const, ...outstanding.place, request: outstanding.digest, outcome: 'deny' as const, to: requestKey.publicKey, from: authority.box.publicKey, vault: VAULT, item: ITEM, version: 1, grant: 1, grantId: gated().id, deadline: null, answer: null };
    await checkOwnerStatement(pinned, statement, answer.sig);
    const other = (await newRequestKey()).publicKey;
    // A point spelled right that is not on the curve.
    const offCurve = toBase64(new Uint8Array([4, ...new Uint8Array(64).fill(1)]));
    for (const change of [{ outcome: 'allow' as const }, { vault: null }, { to: other }, { from: other }, { to: null }, { to: '' }, { grantId: 'g-other' }, { to: offCurve }, { from: offCurve }]) {
      await expect(checkOwnerStatement(pinned, { ...statement, ...change }, answer.sig), JSON.stringify(change)).rejects.toBeInstanceOf(DecryptionError);
    }
  });

  it('is never sealed beyond what the grant, the machine’s end or the clock allow', async () => {
    const { answerOf, itemKey } = await requestSetup();
    const session = (until: number) => ({ allow: true as const, release: { kind: 'session' as const, key: itemKey, until }, deadline: NOW + 60_000 });
    const refused: [MachineChoice, Partial<MachinePolicy>][] = [
      [session(NOW + 600_000), { grant: { ...gated(), approval: 'each', session: null } }],
      [session(NOW + 1_000 + 901_000), {}],
      [session(NOW + 600_000), { machineExpiresAt: NOW + 300_000 }],
      [session(NOW + 600_000), { grant: { ...gated(), expiresAt: NOW + 300_000 } }],
      [once(), { grant: gated(2) }],
      [once(), { grant: { ...gated(), uses: ['run'] } }],
      [once(), { grant: { ...gated(), expiresAt: NOW } }],
      [once(), { machineExpiresAt: NOW }],
      [{ ...once(), deadline: NOW + 11 * 60_000 }, {}],
      [{ ...once(), deadline: NOW }, {}],
      [once(), { grant: null }],
      [once(), { grant: gated(1, 'g-same-revision-other-settings') }],
      [once(), { now: NOW + 3 * 60_000 }],
      [once(), { now: NOW - 3 * 60_000 }],
    ];
    for (const [choice, policy] of refused) await expect(answerOf(choice, policy), JSON.stringify(policy)).rejects.toThrow('Malformed machine answer.');
    // A denial releases nothing, so it needs no fresh request.
    expect((await answerOf({ allow: false }, { now: NOW + 3 * 60_000 })).outcome).toBe('deny');
  });

  it('names one grant: another one with the same revision, made by another device or after an edit, is not this one', async () => {
    const { answerOf, pinned, requestKey, outstanding, context } = await requestSetup();
    const answer = await answerOf(once());
    await expect(openMachineAnswer(requestKey, pinned, outstanding, answer, { ...context, grant: gated(1, 'g-other-device') })).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineAnswer(requestKey, pinned, outstanding, { ...answer, grantId: 'g-other-device' }, context)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('is taken before its deadline and on a clock that reads as one', async () => {
    const { answerOf, pinned, requestKey, outstanding, context } = await requestSetup();
    const answer = await answerOf(once());
    await expect(openMachineAnswer(requestKey, pinned, outstanding, answer, { ...context, now: answer.deadline! })).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineAnswer(requestKey, pinned, outstanding, answer, { ...context, now: Number.NaN })).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineAnswer(requestKey, pinned, outstanding, answer, { ...context, grant: { ...gated(), expiresAt: answer.deadline! - 1 } })).rejects.toBeInstanceOf(DecryptionError);
  });

  it('for a session, is refused by the machine past the grant’s length from when it was approved, or past the machine’s end', async () => {
    const { answerOf, pinned, requestKey, outstanding, context, itemKey } = await requestSetup();
    const answer = await answerOf({ allow: true, release: { kind: 'session', key: itemKey, until: NOW + 900_000 }, deadline: NOW + 60_000 });
    expect((await openMachineAnswer(requestKey, pinned, outstanding, answer, context)).outcome).toBe('allow');
    await expect(openMachineAnswer(requestKey, pinned, outstanding, answer, { ...context, grant: { ...gated(), session: 600 } })).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineAnswer(requestKey, pinned, outstanding, answer, { ...context, machineExpiresAt: NOW + 600_000 })).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineAnswer(requestKey, pinned, outstanding, answer, { ...context, machineExpiresAt: NOW })).rejects.toBeInstanceOf(DecryptionError);
  });

  it('to an ask for access, is allow or deny, and never a value', async () => {
    const { answerOf, authority, pinned, machine, requestKey } = await requestSetup();
    const where = { accountId: ACCOUNT, machineId: MACHINE, requestId: 'r-3' };
    const outstanding = await sealMachineRequest(machine, pinned, where, { kind: 'access', at: NOW, what: 'a GitHub token', reason: 'open a pull request' });
    const policy = { grant: null, machineExpiresAt: EXPIRES, now: NOW };
    const keeping = { productKey: await generateDataKey(), deviceId: 'd-phone' };
    const answerAccess = async (choice: MachineChoice) => (await sealMachineAnswer(authority, machine.publicKey, where, outstanding.box, choice, policy, keeping)).answer;
    const made = { vault: VAULT, item: OTHER_ITEM, id: 'g-made', rev: 7 };
    const allowed = await answerAccess({ allow: true, grant: made });
    const context = { grant: gated(), machineExpiresAt: EXPIRES, now: NOW };
    expect(await openMachineAnswer(requestKey, pinned, outstanding, allowed, context)).toEqual({ outcome: 'allow', release: 'grant', grant: made });
    // The grant it names is signed: another one is not this answer's.
    await expect(openMachineAnswer(requestKey, pinned, outstanding, { ...allowed, grant: 8 }, context)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineAnswer(requestKey, pinned, outstanding, { ...allowed, item: ITEM }, context)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineAnswer(requestKey, pinned, outstanding, { ...allowed, grantId: 'g-other' }, context)).rejects.toBeInstanceOf(DecryptionError);
    await expect(answerAccess(once())).rejects.toThrow('Malformed machine answer.');
    expect(await openMachineAnswer(requestKey, pinned, outstanding, await answerAccess({ allow: false }), context)).toEqual({ outcome: 'deny' });
  });
});

describe('a withdrawal', () => {
  it('checks out for its item and revision only', async () => {
    const { authority, pinned } = await setup();
    const withdrawal = await signMachineWithdrawal(authority, ACCOUNT, MACHINE, VAULT, ITEM, 4);
    await checkMachineWithdrawal(pinned, ACCOUNT, MACHINE, withdrawal);
    for (const change of [{ item: OTHER_ITEM }, { vault: 'v-other' }, { rev: 5 }]) await expect(checkMachineWithdrawal(pinned, ACCOUNT, MACHINE, { ...withdrawal, ...change })).rejects.toBeInstanceOf(DecryptionError);
    await expect(checkMachineWithdrawal(pinned, ACCOUNT, OTHER_MACHINE, withdrawal)).rejects.toBeInstanceOf(DecryptionError);
  });
});

describe('a machine’s log', () => {
  it('opens at its own place in its own run, and cannot be moved to another', async () => {
    const { authority, pinned, machine } = await setup();
    const box = await sealMachineLogEntry(machine, pinned, ACCOUNT, MACHINE, 1, { stream: 's-run1', at: NOW, entry: { tool: 'http_request', status: 200 } });
    expect(await openMachineLogEntry(authority.box, machine.publicKey, box, ACCOUNT, MACHINE, 's-run1', 1)).toEqual({ stream: 's-run1', at: NOW, entry: { tool: 'http_request', status: 200 } });
    await expect(openMachineLogEntry(authority.box, machine.publicKey, box, ACCOUNT, MACHINE, 's-run2', 1)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineLogEntry(authority.box, machine.publicKey, box, ACCOUNT, MACHINE, 's-run1', 2)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineLogEntry(authority.box, (await newMachineKey()).publicKey, box, ACCOUNT, MACHINE, 's-run1', 1)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineLogEntry(authority.box, machine.publicKey, box, ACCOUNT, MACHINE, undefined as never, 1)).rejects.toThrow('Malformed log entry.');
  });
});

const DIGEST = toBase64(new Uint8Array(32).fill(7));

describe('what Passhold pins', () => {
  const pin = (key: string): MachinePin => ({
    rev: 2,
    kind: 'enrolled',
    key,
    name: 'Laptop agent',
    createdAt: NOW,
    expiresAt: EXPIRES,
    grants: [{ ...standing(1), vault: VAULT, item: ITEM }, { ...gated(2), uses: ['request'], vault: VAULT, item: null }],
    lastGrant: 3,
    exposed: [
      { vault: VAULT, item: ITEM, version: 1, key: true, fields: [{ name: 'key', value: DIGEST }] },
      { vault: VAULT, item: OTHER_ITEM, version: 1, key: false, fields: [{ name: 'key', value: DIGEST }, { name: 'keyId', value: toBase64(new Uint8Array(32)) }] },
    ],
    removedAt: null,
  });

  it('a pin opens for its machine alone, refuses what does not add up, and its digest commits to the box', async () => {
    const passhold = await generateDataKey();
    const machine = await newMachineKey();
    const box = await sealMachinePin(passhold, ACCOUNT, MACHINE, pin(machine.publicKey));
    expect(await openMachinePin(passhold, box, ACCOUNT, MACHINE)).toEqual(pin(machine.publicKey));
    await expect(openMachinePin(passhold, box, ACCOUNT, OTHER_MACHINE)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachinePin(passhold, box, OTHER_ACCOUNT, MACHINE)).rejects.toBeInstanceOf(DecryptionError);
    const again = await sealMachinePin(passhold, ACCOUNT, MACHINE, pin(machine.publicKey));
    expect(await machinePinDigest(again, ACCOUNT, MACHINE)).not.toBe(await machinePinDigest(box, ACCOUNT, MACHINE));
    expect(await machinePinDigest(box, ACCOUNT, OTHER_MACHINE)).not.toBe(await machinePinDigest(box, ACCOUNT, MACHINE));
    const base = pin(machine.publicKey);
    const exposed = base.exposed[0]!;
    const refused: Partial<MachinePin>[] = [
      { lastGrant: 1 },
      { grants: [base.grants[0]!, base.grants[0]!] },
      { grants: [base.grants[0]!, { ...base.grants[1]!, id: base.grants[0]!.id }] },
      { grants: [{ ...gated(2), vault: VAULT, item: null }] },
      { expiresAt: NOW - 1 },
      { removedAt: NOW - 1 },
      { exposed: [exposed, exposed] },
      { exposed: [{ ...exposed, key: false, fields: [] }] },
      { exposed: [{ ...exposed, fields: [{ name: 'key', value: DIGEST }, { name: 'key', value: DIGEST }] }] },
      { exposed: [{ ...exposed, fields: [{ name: 'key', value: 'sk_live_the_value_itself' }] }] },
    ];
    for (const change of refused) await expect(sealMachinePin(passhold, ACCOUNT, MACHINE, { ...base, ...change }), JSON.stringify(change)).rejects.toThrow('Malformed machine pin.');
  });

  it('a pin holds every item of an account at its ceiling, granted and exposed', async () => {
    const passhold = await generateDataKey();
    const machine = await newMachineKey();
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const full: MachinePin = {
      ...pin(machine.publicKey),
      grants: Array.from({ length: 1000 }, (_, n) => ({ ...gated(n + 1, id(5000 + n)), uses: ['request' as const], vault: id(0), item: id(n + 1) })),
      lastGrant: 1000,
      exposed: Array.from({ length: 2000 }, (_, n) => ({ vault: id(0), item: id((n % 1000) + 1), version: Math.floor(n / 1000) + 1, key: true, fields: [{ name: 'key', value: DIGEST }] })),
    };
    const box = await sealMachinePin(passhold, ACCOUNT, MACHINE, full);
    await machinePinDigest(box, ACCOUNT, MACHINE);
    expect((await openMachinePin(passhold, box, ACCOUNT, MACHINE)).exposed).toHaveLength(2000);
  });

  async function directoryOf(passhold: CryptoKey) {
    const machine = await newMachineKey();
    const vault = await newAgentVaultKey();
    const pinBox = await sealMachinePin(passhold, ACCOUNT, MACHINE, pin(machine.publicKey));
    const directory: AgentDirectory = {
      version: 3,
      prev: toBase64(new Uint8Array(32)),
      authority: authorityPointsOf(await newAgentAuthority()),
      vaults: [{ id: VAULT, generation: 1, write: vault.write.publicKey }],
      machines: [
        { id: MACHINE, rev: 2, pin: await machinePinDigest(pinBox, ACCOUNT, MACHINE), removed: false },
        { id: OTHER_MACHINE, rev: 1, pin: DIGEST, removed: true },
      ],
      wholeVault: [{ machine: MACHINE, vault: VAULT, rev: 2 }],
      rekey: [{ vault: VAULT, item: ITEM, version: 1 }],
      replaced: [{ vault: VAULT, item: OTHER_ITEM, version: 2, check: await agentItemKeyCheck(ACCOUNT, { vault: VAULT, item: OTHER_ITEM, version: 2 }, await newAgentItemKey()) }],
    };
    return { directory, pinBox };
  }

  it('the directory commits to the real pin set, opens for its account, and refuses what does not add up', async () => {
    const passhold = await generateDataKey();
    const { directory, pinBox } = await directoryOf(passhold);
    const box = await sealAgentDirectory(passhold, ACCOUNT, directory);
    expect(await openAgentDirectory(passhold, box, ACCOUNT)).toEqual(directory);
    expect(directory.machines[0]!.pin).toBe(await machinePinDigest(pinBox, ACCOUNT, MACHINE));
    await expect(openAgentDirectory(passhold, box, OTHER_ACCOUNT)).rejects.toBeInstanceOf(DecryptionError);
    expect(await agentDirectoryDigest(box, ACCOUNT)).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    const replaced = directory.replaced[0]!;
    const refused: Partial<AgentDirectory>[] = [
      { machines: [directory.machines[0]!, directory.machines[0]!] },
      { wholeVault: [{ machine: 'm-unknown', vault: VAULT, rev: 1 }] },
      { wholeVault: [{ machine: OTHER_MACHINE, vault: VAULT, rev: 1 }] },
      { wholeVault: [{ machine: MACHINE, vault: 'v-gone', rev: 1 }] },
      { rekey: [...directory.rekey, ...directory.rekey] },
      { replaced: [replaced, { ...replaced, version: 3 }] },
      { replaced: [{ ...replaced, check: 'short' }] },
      { replaced: [{ ...replaced, version: 1 }] },
      { prev: null },
      { version: 1 },
      { vaults: [{ id: VAULT, generation: 1, write: 'not a point' }] },
    ];
    for (const change of refused) await expect(sealAgentDirectory(passhold, ACCOUNT, { ...directory, ...change }), JSON.stringify(change)).rejects.toThrow('Malformed agent directory.');
    await sealAgentDirectory(passhold, ACCOUNT, { ...directory, version: 1, prev: null });
  });

  it('the directory holds an account at its ceiling, every item awaiting a new key and replaced, every machine given a whole vault, every id at its widest', async () => {
    const passhold = await generateDataKey();
    const { directory } = await directoryOf(passhold);
    // Every id at its widest, every revision, and every version and generation as far as the server keeps one.
    const id = (n: number) => String(n).padStart(64, 'x');
    const check = DIGEST;
    const most = Number.MAX_SAFE_INTEGER;
    const kept = 2_147_483_647;
    const full: AgentDirectory = {
      ...directory,
      version: kept,
      prev: DIGEST,
      vaults: Array.from({ length: 64 }, (_, n) => ({ id: id(n), generation: kept, write: directory.vaults[0]!.write })),
      machines: Array.from({ length: 128 }, (_, n) => ({ id: id(n), rev: most, pin: DIGEST, removed: false })),
      wholeVault: Array.from({ length: 512 }, (_, n) => ({ machine: id(n % 128), vault: id(Math.floor(n / 128)), rev: most })),
      rekey: Array.from({ length: 2000 }, (_, n) => ({ vault: id(n % 64), item: id(n), version: kept })),
      replaced: Array.from({ length: 2500 }, (_, n) => ({ vault: id(n % 64), item: id(n), version: kept, check })),
    };
    const box = await sealAgentDirectory(passhold, ACCOUNT, full);
    await agentDirectoryDigest(box, ACCOUNT);
    expect((await openAgentDirectory(passhold, box, ACCOUNT)).replaced).toHaveLength(2500);
    // One past either list's ceiling is refused before anything is sealed.
    const past = (entry: Partial<AgentDirectory>) => sealAgentDirectory(passhold, ACCOUNT, { ...full, ...entry });
    await expect(past({ replaced: [...full.replaced, { vault: id(0), item: id(2500), version: 10, check }] })).rejects.toThrow('Malformed agent directory.');
    await expect(past({ rekey: [...full.rekey, { vault: id(0), item: id(2000), version: 9 }] })).rejects.toThrow('Malformed agent directory.');
  });

  it('a replaced item is trusted at its new version and key alone: an older wrap, or a competing one that lost, is refused', async () => {
    const passhold = await generateDataKey();
    const { directory } = await directoryOf(passhold);
    const winner = await newAgentItemKey();
    const loser = await newAgentItemKey();
    const at = { vault: VAULT, item: ITEM, version: 2 };
    const trusted = { ...directory, replaced: [{ ...at, check: await agentItemKeyCheck(ACCOUNT, at, winner) }] };
    await checkAgentItemKey(trusted, ACCOUNT, at, winner);
    const refuse = 'That item key is not the one Passhold trusts.';
    await expect(checkAgentItemKey(trusted, ACCOUNT, at, loser)).rejects.toThrow(refuse);
    await expect(checkAgentItemKey(trusted, ACCOUNT, { ...at, version: 1 }, loser)).rejects.toThrow(refuse);
    await expect(checkAgentItemKey(trusted, OTHER_ACCOUNT, at, winner)).rejects.toThrow(refuse);
    // An item the directory does not name is trusted at its first version alone: a later one that never reached the directory is not.
    await checkAgentItemKey(trusted, ACCOUNT, { vault: VAULT, item: 'i-new', version: 1 }, loser);
    await expect(checkAgentItemKey(trusted, ACCOUNT, { vault: VAULT, item: 'i-new', version: 2 }, loser)).rejects.toThrow(refuse);
    // The directory holds a commitment to the key, never the key: nothing in it opens a record.
    expect(JSON.stringify(trusted)).not.toContain(await rawOf(winner));
    const notAnItemKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, true, ['encrypt', 'decrypt']);
    await expect(agentItemKeyCheck(ACCOUNT, at, notAnItemKey)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('a device’s record of its decision is the statement it signed, opens for that device and request alone, and says what went with it', async () => {
    const passhold = await generateDataKey();
    const { authority, pinned, machine, outstanding, where, policy } = await requestSetup();
    const device = 'chrome-extension:abc/def:ghi'.padEnd(128, 'x');
    const keeping = { productKey: passhold, deviceId: device };
    const { record, kept } = await sealMachineAnswer(authority, machine.publicKey, where, outstanding.box, once(), policy, keeping);
    expect(await openMachineDecisionRecord(passhold, kept, where, device)).toEqual(record);
    expect(await openMachineDecisionRecord(passhold, kept, where, device, pinned)).toEqual(record);
    const later = await pinAuthority(authorityPointsOf(await newAgentAuthority()));
    await expect(openMachineDecisionRecord(passhold, kept, where, device, later)).rejects.toThrow('That was not signed by this account’s Passhold.');
    expect(record).toMatchObject({ release: 'once', field: 'key', until: null, signedBy: authority.sign.publicKey });
    await checkOwnerStatement(pinned, { kind: 'decision', ...record.statement }, record.sig);
    const box = await sealMachineDecisionRecord(passhold, device, record, pinned);
    expect(await openMachineDecisionRecord(passhold, box, where, device)).toEqual(record);
    expect(await machineDecisionId(record.statement)).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    await expect(openMachineDecisionRecord(passhold, box, where, 'd-laptop')).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineDecisionRecord(passhold, box, { ...where, requestId: 'r-2' }, device)).rejects.toBeInstanceOf(DecryptionError);
    expect(() => machineDecisionAad(where, `${device}x`)).toThrow('Malformed device id.');
    expect(() => machineDecisionAad(where, 'device-\uD800')).toThrow('Malformed device id.');
    const { record: denial } = await sealMachineAnswer(authority, machine.publicKey, where, outstanding.box, { allow: false }, policy, keeping);
    const refused = [
      { ...record, sig: denial.sig },
      { ...record, field: 'keyId' },
      { ...record, release: 'session' as const },
      { ...record, statement: { ...record.statement, deadline: NOW + 59_000 } },
      { ...denial, release: 'once' as const, field: 'key' },
      { ...record, signedBy: (await newAgentAuthority()).sign.publicKey },
    ];
    for (const value of refused) await expect(sealMachineDecisionRecord(passhold, device, value, pinned)).rejects.toThrow();
  });
});

describe('what else a key refuses', () => {
  it('an inbox entry never opens as a log entry, nor a log entry as a request', async () => {
    const { authority, pinned, machine } = await setup();
    const { sealMachineInboxEntry, openMachineInboxEntry } = await import('../src/index.js');
    const inbox = await sealMachineInboxEntry(machine, pinned, ACCOUNT, MACHINE, 'e1', { title: 'New key' });
    expect(await openMachineInboxEntry(authority.box, machine.publicKey, inbox, ACCOUNT, MACHINE, 'e1')).toEqual({ title: 'New key' });
    await expect(openMachineLogEntry(authority.box, machine.publicKey, inbox, ACCOUNT, MACHINE, 'e1', 1)).rejects.toBeInstanceOf(DecryptionError);
    const log = await sealMachineLogEntry(machine, pinned, ACCOUNT, MACHINE, 1, { stream: 's1', at: NOW, entry: {} });
    await expect(openMachineInboxEntry(authority.box, machine.publicKey, log, ACCOUNT, MACHINE, 'e1')).rejects.toBeInstanceOf(DecryptionError);
  });

  it('an authority keeps every T it replaced, and refuses to drop one by itself', async () => {
    let authority = await newAgentAuthority();
    for (let n = 0; n < 16; n++) authority = await newAgentAuthority(authority);
    expect(authority.retired).toHaveLength(16);
    await expect(newAgentAuthority(authority)).rejects.toThrow('Malformed agent authority.');
  });

  it('a delivery names where a value goes and how, in one form', () => {
    expect(isMachineDelivery(delivery)).toBe(true);
    const refused = [
      { ...delivery, hosts: ['API.stripe.com'] },
      { ...delivery, hosts: ['api.stripe.com.'] },
      { ...delivery, sendAs: 'header:host' },
      { ...delivery, sendAs: 'header:Authorization' },
      { ...delivery, sendAs: 'basic', keyId: null },
      { ...delivery, sendAs: 'cookie:x' },
      { ...delivery, env: '1BAD' },
      { ...delivery, extra: true },
    ];
    for (const value of refused) expect(isMachineDelivery(value), JSON.stringify(value)).toBe(false);
    expect(isMachineDelivery({ hosts: ['*.example.com', 'localhost:8443', '[2001:db8::1]:8443'], sendAs: 'basic', keyId: 'AKIA', env: null })).toBe(true);
    for (const host of ['example.com:65536', '[2001:DB8::1]', '[::1', '[2001:db8:0:0:0:0:0:1]']) expect(isMachineDelivery({ ...delivery, hosts: [host] }), host).toBe(false);
  });

  it('an operation refuses a body on GET, and two variables Windows would read as one', () => {
    expect(isMachineOperation({ ...operation, body: DIGEST })).toBe(false);
    expect(isMachineOperation({ ...operation, method: 'POST', body: DIGEST })).toBe(true);
    expect(isMachineOperation({ use: 'run', argv: ['x'], cwd: '/w', env: [{ name: 'Path', ref: 'a' }, { name: 'PATH', ref: 'b' }], timeout: 60 })).toBe(false);
  });
});

describe('a machine token and credential', () => {
  it('reads back what was made, with or without the variable’s name; a broken one fails with one sentence', async () => {
    const machine = await newMachineKey();
    const authority = authorityPointsOf(await newAgentAuthority());
    const token = { accountId: ACCOUNT, machineId: OTHER_MACHINE, expiresAt: NOW + 90 * 86_400_000, credential: newMachineCredential(), key: machine, authority };
    const text = await encodeMachineToken(token);
    expect(text).toMatch(/^pht_[A-Za-z0-9_-]+$/);
    for (const pasted of [text, `PASSHOLD_MACHINE_TOKEN=${text}`, ` ${text}\n`]) {
      const read = await decodeMachineToken(pasted);
      expect({ ...read, key: read.key.publicKey }).toEqual({ ...token, key: machine.publicKey });
    }
    for (const broken of [text.slice(0, -4), `pht_${text.slice(5)}`, 'phi_abc', text.replace('pht_', 'pht_=')]) await expect(decodeMachineToken(broken)).rejects.toThrow('Malformed machine token.');
  });

  it('a credential has one spelling: 32 bytes, base64url, no stray bits', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const credential = newMachineCredential();
    expect(isMachineCredential(credential)).toBe(true);
    // The last character carries the key's last four bits and two that must be zero.
    const value = alphabet.indexOf(credential.at(-1)!);
    expect(value % 4).toBe(0);
    expect(isMachineCredential(credential.slice(0, -1) + alphabet[value | 1])).toBe(false);
    expect(isMachineCredential(`${credential}=`)).toBe(false);
    expect(isMachineCredential(credential.slice(1))).toBe(false);
    expect(isMachineCredential(credential.replace(/[-_]/g, '+'))).toBe(credential.replace(/[-_]/g, '+') === credential);
  });
});

describe('the request box itself', () => {
  it('opens only from the machine to the authority, not the other way', async () => {
    const { answerOf, authority, machine, where, outstanding } = await requestSetup();
    await expect(openAuthBox(machine, authority.box.publicKey, outstanding.box, MACHINE_REQUEST_INFO, machineRequestAad(where))).rejects.toBeInstanceOf(DecryptionError);
  });
});
