import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CURVE, publicPointOf } from '../src/crypto/ecdh.js';
import {
  agentAuthorityAad,
  agentDirectoryAad,
  agentDirectoryDigest,
  agentItemKeyCheck,
  checkAgentItemKey,
  agentItemKeyAad,
  agentRecordAad,
  agentTombstoneAad,
  agentVaultKeyAad,
  agentVaultNameAad,
  authorityPointsOf,
  checkMachineActivation,
  checkMachineWithdrawal,
  decodeMachineInvitation,
  decodeMachineToken,
  DecryptionError,
  fromBase64,
  importDataKey,
  machineBoxAad,
  machineConfirmCode,
  machineDecisionAad,
  machineInboxAad,
  machineLogAad,
  machinePinAad,
  machinePinDigest,
  machineReleaseAad,
  machineRequestAad,
  machineRequestDigest,
  openAgentAuthority,
  openAgentDirectory,
  openAgentItemKey,
  openAgentRecord,
  openAgentTombstone,
  openAgentVaultKey,
  openAgentVaultName,
  openMachineAnswer,
  openMachineDecisionRecord,
  openMachineInboxEntry,
  openMachineItem,
  openMachineLogEntry,
  openMachinePin,
  openMachineRequest,
  ownerStatementBytes,
  pinAuthority,
  fromUtf8,
  type MachineRequest,
  type MachineRequestPlace,
  type MachineSealed,
  type MemberKey,
  type OutstandingRequest,
  type OwnerStatement,
} from '../src/index.js';

/**
 * The labels of machines and agent vaults (docs/agents-plan.md, Keys and
 * what opens them): the agent authority, a vault's key, name and write key,
 * an item version's key, a record and its deletion and what signs them, the
 * enrollment code, what the authority signs, a machine's box, a request and
 * what is released for it, a log entry, an inbox entry, a device's record of
 * its decision, a machine's pin, the directory, the commitment to a replaced
 * item's key, an invitation and a machine's token —
 * frozen on 24 November 2026, before anything is stored under them anywhere
 * but a test. These fixtures were made once, by the code at keyrook-account
 * 5b91086, and are never regenerated: a machine keeps its boxes and its token
 * for up to a year, and a person's devices keep the vault, the pins and the
 * directory for as long as the account has agents, so a copy of this package
 * that sealed them must keep opening on a device that copied another.
 *
 * A failure here means a label, a parameter or a format changed. Put it back.
 * A new format is a new label beside the old one, never a replacement for it.
 */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/machine-labels.json', import.meta.url), 'utf8'));
const I = fixture.inputs;
const keys = fixture.publicKeys;
const OTHER = '00000000-0000-4000-8000-000000000000';
const recordPlace = { accountId: I.ACCOUNT_ID, vaultId: I.VAULT_ID, itemId: I.ITEM_ID, version: I.VERSION, rev: I.REV };
const boxPlace = { accountId: I.ACCOUNT_ID, machineId: I.MACHINE_ID, vaultId: I.VAULT_ID, itemId: I.ITEM_ID, version: I.VERSION };
const requestPlace = { accountId: I.ACCOUNT_ID, machineId: I.MACHINE_ID, requestId: I.REQUEST_ID };
const accessPlace = { ...requestPlace, requestId: I.ACCESS_REQUEST_ID };

async function pair(pkcs8: string): Promise<MemberKey> {
  const privateKey = await crypto.subtle.importKey('pkcs8', fromBase64(pkcs8) as BufferSource, CURVE, true, ['deriveBits']);
  return { privateKey, publicKey: await publicPointOf(privateKey) };
}
const passhold = () => importDataKey(I.PASSHOLD_KEY);
const authority = async () => openAgentAuthority(fixture.authority, await passhold(), I.ACCOUNT_ID);
const outstanding = (box: MachineSealed, place: MachineRequestPlace, request: MachineRequest, digest: string): OutstandingRequest => ({ place, box, request, digest });
const pinned = () => pinAuthority({ box: keys.authorityBox, sign: keys.authoritySign });
const machine = () => pair(I.MACHINE_PKCS8);
const vault = async () => openAgentVaultKey(fixture.vaultKey, await passhold(), I.ACCOUNT_ID, I.VAULT_ID, I.GENERATION);
const itemKey = async () => openAgentItemKey(fixture.itemKey, (await vault()).key, I.ACCOUNT_ID, I.VAULT_ID, I.GENERATION, I.ITEM_ID, I.VERSION);

describe('the labels, as written', () => {
  it('read as they were frozen', () => {
    const a = I.ACCOUNT_ID;
    const read = (bytes: Uint8Array) => fromUtf8(bytes);
    expect(read(agentAuthorityAad(a))).toBe(`keyrook.agent-authority:v1:${a}:passhold`);
    expect(read(agentVaultKeyAad(a, I.VAULT_ID, I.GENERATION))).toBe(`keyrook.agent-vault-key:v1:${a}:${I.VAULT_ID}:${I.GENERATION}:passhold`);
    expect(read(agentVaultNameAad(a, I.VAULT_ID, I.GENERATION))).toBe(`keyrook.agent-vault-name:v1:${a}:${I.VAULT_ID}:${I.GENERATION}`);
    expect(read(agentItemKeyAad(a, I.VAULT_ID, I.GENERATION, I.ITEM_ID, I.VERSION))).toBe(`keyrook.agent-item-key:v1:${a}:${I.VAULT_ID}:${I.GENERATION}:${I.ITEM_ID}:${I.VERSION}`);
    expect(read(agentRecordAad(recordPlace))).toBe(`keyrook.agent-record:v1:${a}:${I.VAULT_ID}:${I.ITEM_ID}:${I.VERSION}:${I.REV}`);
    expect(read(agentTombstoneAad(recordPlace))).toBe(`keyrook.agent-tombstone:v1:${a}:${I.VAULT_ID}:${I.ITEM_ID}:${I.VERSION}:${I.REV}`);
    expect(read(machinePinAad(a, I.MACHINE_ID))).toBe(`keyrook.machine-pin:v1:${a}:${I.MACHINE_ID}:passhold`);
    expect(read(agentDirectoryAad(a))).toBe(`keyrook.agent-directory:v1:${a}:passhold`);
    expect(read(machineBoxAad(boxPlace))).toBe(`keyrook.machine-box:v1:${a}:${I.MACHINE_ID}:${I.VAULT_ID}:${I.ITEM_ID}:${I.VERSION}`);
    expect(read(machineRequestAad(requestPlace))).toBe(`keyrook.machine-request:v1:${a}:${I.MACHINE_ID}:${I.REQUEST_ID}`);
    expect(read(machineReleaseAad(requestPlace))).toBe(`keyrook.machine-release:v1:${a}:${I.MACHINE_ID}:${I.REQUEST_ID}`);
    expect(read(machineLogAad(a, I.MACHINE_ID, I.SEQUENCE))).toBe(`keyrook.machine-log:v1:${a}:${I.MACHINE_ID}:${I.SEQUENCE}`);
    expect(read(machineInboxAad(a, I.MACHINE_ID, I.ENTRY_ID))).toBe(`keyrook.machine-inbox:v1:${a}:${I.MACHINE_ID}:${I.ENTRY_ID}`);
    expect(read(machineDecisionAad(requestPlace, I.DEVICE_ID))).toBe(`keyrook.machine-decision:v1:${a}:${I.MACHINE_ID}:${I.REQUEST_ID}:${I.DEVICE_ID}`);
    expect(Object.values(fixture.labels)).toEqual([
      read(agentAuthorityAad(a)),
      read(agentVaultKeyAad(a, I.VAULT_ID, I.GENERATION)),
      read(agentVaultNameAad(a, I.VAULT_ID, I.GENERATION)),
      read(agentItemKeyAad(a, I.VAULT_ID, I.GENERATION, I.ITEM_ID, I.VERSION)),
      read(agentRecordAad(recordPlace)),
      read(agentTombstoneAad(recordPlace)),
      read(machinePinAad(a, I.MACHINE_ID)),
      read(agentDirectoryAad(a)),
      read(machineBoxAad(boxPlace)),
      read(machineRequestAad(requestPlace)),
      read(machineReleaseAad(requestPlace)),
      read(machineLogAad(a, I.MACHINE_ID, I.SEQUENCE)),
      read(machineInboxAad(a, I.MACHINE_ID, I.ENTRY_ID)),
      read(machineDecisionAad(requestPlace, I.DEVICE_ID)),
    ]);
  });

  it('what the authority signs is framed as it was (keyrook:v1:machine-owner-signature)', () => {
    const statements: Record<string, OwnerStatement> = {
      activation: { kind: 'activation', accountId: I.ACCOUNT_ID, machineId: I.MACHINE_ID, invitationId: I.INVITATION_ID, machineKey: keys.machine, authority: { box: keys.authorityBox, sign: keys.authoritySign }, expiresAt: I.EXPIRES_AT },
      grant: { kind: 'grant', ...boxPlace, machineKey: keys.machine, rev: 4, box: { epk: keys.authorityBox, iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAA==' } },
      withdrawal: { kind: 'withdrawal', accountId: I.ACCOUNT_ID, machineId: I.MACHINE_ID, vaultId: I.VAULT_ID, itemId: I.ITEM_ID, rev: 8 },
      deny: { kind: 'decision', ...requestPlace, request: fixture.requestDigest, outcome: 'deny', to: keys.request, from: keys.authorityBox, vault: I.VAULT_ID, item: I.ITEM_ID, version: I.VERSION, grant: I.GATED.rev, grantId: I.GATED.id, deadline: null, answer: null },
    };
    for (const [name, statement] of Object.entries(statements)) {
      expect(createHash('sha256').update(ownerStatementBytes(statement)).digest('hex'), name).toBe(fixture.statementBytes[name]);
    }
  });
});

describe('the agent authority and an agent vault', () => {
  it('open under Passhold’s key (keyrook.agent-authority:v1, keyrook.agent-vault-key:v1, keyrook.agent-vault-name:v1)', async () => {
    expect(authorityPointsOf(await authority())).toEqual({ box: keys.authorityBox, sign: keys.authoritySign });
    expect((await authority()).retired.map((key) => key.publicKey)).toEqual([keys.previousBox]);
    expect((await vault()).write.publicKey).toBe(keys.write);
    expect(await openAgentVaultName((await vault()).key, fixture.vaultName, I.ACCOUNT_ID, I.VAULT_ID, I.GENERATION)).toBe(I.VAULT_NAME);
    await expect(openAgentAuthority(fixture.authority, await passhold(), OTHER)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openAgentVaultKey(fixture.vaultKey, await passhold(), I.ACCOUNT_ID, I.VAULT_ID, I.GENERATION + 1)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('an item version’s key opens its record and deletion, each signed (keyrook.agent-item-key:v1, keyrook.agent-record:v1, keyrook.agent-tombstone:v1, keyrook:v1:agent-record-signature)', async () => {
    const write = (await vault()).write;
    expect(await openAgentRecord(await itemKey(), write.verify, fixture.record, recordPlace)).toEqual(I.RECORD);
    await openAgentTombstone(await itemKey(), write.verify, fixture.tombstone, recordPlace);
    await expect(openAgentRecord(await itemKey(), write.verify, fixture.tombstone, recordPlace)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openAgentRecord(await itemKey(), write.verify, fixture.record, { ...recordPlace, rev: I.REV + 1 })).rejects.toBeInstanceOf(DecryptionError);
  });
});

describe('enrollment', () => {
  it('shows the same code (keyrook:v1:machine-confirm)', async () => {
    expect(await machineConfirmCode({ accountId: I.ACCOUNT_ID, authority: { box: keys.authorityBox, sign: keys.authoritySign }, machineId: I.MACHINE_ID, machineKey: keys.machine })).toBe(fixture.confirmCode);
  });

  it('reads the invitation, and checks the activation the authority signed', async () => {
    expect(await decodeMachineInvitation(fixture.invitation)).toEqual({ accountId: I.ACCOUNT_ID, invitationId: I.INVITATION_ID, secret: I.INVITATION_SECRET, authority: { box: keys.authorityBox, sign: keys.authoritySign } });
    const own = { accountId: I.ACCOUNT_ID, machineId: I.MACHINE_ID, invitationId: I.INVITATION_ID, machineKey: keys.machine };
    await checkMachineActivation(await pinned(), own, I.EXPIRES_AT, fixture.activationSig);
    await expect(checkMachineActivation(await pinned(), { ...own, invitationId: OTHER }, I.EXPIRES_AT, fixture.activationSig)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('reads the token as it was shown', async () => {
    const token = await decodeMachineToken(`PASSHOLD_MACHINE_TOKEN=${fixture.token}`);
    expect({ ...token, key: token.key.publicKey }).toEqual({
      accountId: I.ACCOUNT_ID,
      machineId: I.MACHINE_ID,
      expiresAt: I.EXPIRES_AT,
      credential: I.CREDENTIAL,
      key: keys.tokenMachine,
      authority: { box: keys.authorityBox, sign: keys.authoritySign },
    });
  });
});

describe('what a machine is given', () => {
  it('a standing grant opens with the item version’s key, and its record with it (keyrook:v1:machine-box, keyrook.machine-box:v1)', async () => {
    const opened = await openMachineItem(await machine(), await pinned(), fixture.standingBox, boxPlace);
    expect(opened.grant).toEqual(I.STANDING);
    expect(opened.listing).toEqual(I.LISTING);
    expect(opened.delivery).toEqual(I.DELIVERY);
    expect(opened.record).toBe(keys.write);
    expect(await openAgentRecord(opened.key!, opened.verify, fixture.record, recordPlace)).toEqual(I.RECORD);
  });

  it('a gated grant opens with no key, and only for its place', async () => {
    const opened = await openMachineItem(await machine(), await pinned(), fixture.gatedBox, boxPlace);
    expect(opened.grant).toEqual(I.GATED);
    expect(opened.delivery).toEqual({ ...I.DELIVERY, sendAs: 'basic', keyId: 'acct_fixture' });
    expect(opened.key).toBeNull();
    await expect(openMachineItem(await machine(), await pinned(), fixture.gatedBox, { ...boxPlace, version: I.VERSION + 1 })).rejects.toBeInstanceOf(DecryptionError);
  });

  it('a withdrawal checks out', async () => {
    await checkMachineWithdrawal(await pinned(), I.ACCOUNT_ID, I.MACHINE_ID, fixture.withdrawal);
    await expect(checkMachineWithdrawal(await pinned(), I.ACCOUNT_ID, I.MACHINE_ID, { ...fixture.withdrawal, rev: 9 })).rejects.toBeInstanceOf(DecryptionError);
  });
});

describe('asking, and what is released', () => {
  it('a request opens for the authority, with the same digest (keyrook:v1:machine-request, keyrook.machine-request:v1)', async () => {
    expect((await openMachineRequest((await authority()).box, keys.machine, fixture.request, requestPlace)).request).toEqual(I.USE_REQUEST);
    expect((await openMachineRequest((await authority()).box, keys.machine, fixture.access, accessPlace)).request).toEqual(I.ACCESS_REQUEST);
    expect(await machineRequestDigest(fixture.request, requestPlace)).toBe(fixture.requestDigest);
    expect(await machineRequestDigest(fixture.access, accessPlace)).toBe(fixture.accessDigest);
  });

  it('a release opens for the request’s own key, once and for a session (keyrook:v1:machine-release, keyrook.machine-release:v1)', async () => {
    const requestKey = await pair(I.REQUEST_PKCS8);
    const kept = outstanding(fixture.request, requestPlace, I.USE_REQUEST, fixture.requestDigest);
    const context = { grant: I.GATED, machineExpiresAt: I.EXPIRES_AT, now: I.AT + 60_000 };
    expect(await openMachineAnswer(requestKey, await pinned(), kept, fixture.once, context)).toEqual({ outcome: 'allow', release: 'once', field: 'key', value: I.RECORD.key, deadline: I.DEADLINE });
    const session = await openMachineAnswer(requestKey, await pinned(), kept, fixture.session, context);
    if (session.outcome !== 'allow' || session.release !== 'session') throw new Error('expected a session');
    expect(session.until).toBe(I.UNTIL);
    expect(await openAgentRecord(session.key, (await vault()).write.verify, fixture.record, recordPlace)).toEqual(I.RECORD);
    expect(await openMachineAnswer(requestKey, await pinned(), kept, fixture.deny, context)).toEqual({ outcome: 'deny' });
    const keptAccess = outstanding(fixture.access, accessPlace, I.ACCESS_REQUEST, fixture.accessDigest);
    expect(await openMachineAnswer(requestKey, await pinned(), keptAccess, fixture.granted, context)).toEqual({ outcome: 'allow', release: 'grant', grant: I.GRANT_MADE });
  });
});

describe('what is kept', () => {
  it('a log entry and an inbox entry open for the authority (keyrook:v1:machine-log, keyrook.machine-log:v1, keyrook:v1:machine-inbox, keyrook.machine-inbox:v1)', async () => {
    expect(await openMachineLogEntry((await authority()).box, keys.machine, fixture.log, I.ACCOUNT_ID, I.MACHINE_ID, I.STREAM, I.SEQUENCE)).toEqual(I.LOG);
    expect(await openMachineInboxEntry((await authority()).box, keys.machine, fixture.inbox, I.ACCOUNT_ID, I.MACHINE_ID, I.ENTRY_ID)).toEqual(I.INBOX);
    expect((await openMachineLogEntry((await authority()).retired[0]!, keys.machine, fixture.previousLog, I.ACCOUNT_ID, I.MACHINE_ID, I.STREAM, 1)).entry).toEqual({ tool: 'status' });
    await expect(openMachineLogEntry((await authority()).box, keys.machine, fixture.inbox, I.ACCOUNT_ID, I.MACHINE_ID, I.ENTRY_ID, I.SEQUENCE)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openMachineInboxEntry((await authority()).box, keys.machine, fixture.log, I.ACCOUNT_ID, I.MACHINE_ID, I.ENTRY_ID)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('a device’s decision, a pin and the directory open under Passhold’s key, with the same digests (keyrook.machine-decision:v1, keyrook.machine-pin:v1, keyrook.agent-directory:v1)', async () => {
    expect(await openMachineDecisionRecord(await passhold(), fixture.decision, requestPlace, I.DEVICE_ID)).toEqual(I.DECISION);
    expect(await openMachinePin(await passhold(), fixture.pin, I.ACCOUNT_ID, I.MACHINE_ID)).toEqual(I.PIN);
    expect(await machinePinDigest(fixture.pin, I.ACCOUNT_ID, I.MACHINE_ID)).toBe(fixture.pinDigest);
    const directory = await openAgentDirectory(await passhold(), fixture.directory, I.ACCOUNT_ID);
    expect(directory).toEqual(I.DIRECTORY);
    expect(await agentDirectoryDigest(fixture.directory, I.ACCOUNT_ID)).toBe(fixture.directoryDigest);
    // Every machine the directory names commits to that machine's own pin.
    expect(await openMachinePin(await passhold(), fixture.removedPin, I.ACCOUNT_ID, I.REMOVED_ID)).toEqual(I.REMOVED_PIN);
    expect(directory.machines.map((machine) => machine.pin)).toEqual([
      await machinePinDigest(fixture.pin, I.ACCOUNT_ID, I.MACHINE_ID),
      await machinePinDigest(fixture.removedPin, I.ACCOUNT_ID, I.REMOVED_ID),
    ]);
    // The item's replacement key is committed to as it was (keyrook:v1:agent-item-check).
    expect(await agentItemKeyCheck(I.ACCOUNT_ID, { vault: I.VAULT_ID, item: I.ITEM_ID, version: I.VERSION }, await itemKey())).toBe(fixture.itemKeyCheck);
    await checkAgentItemKey(directory, I.ACCOUNT_ID, { vault: I.VAULT_ID, item: I.ITEM_ID, version: I.VERSION }, await itemKey());
  });
});
