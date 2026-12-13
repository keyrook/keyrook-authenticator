/**
 * The account page's flows: what account.keyrook.com does with the password
 * and the recovery key, which it holds only while one of these runs.
 *
 * The page's code is sent by a server each time it opens, so everything here
 * is written to be held to account: each flow asks for what it needs again,
 * opens only that, checks what the server reports against what it opened, and
 * drops it all when it returns. Nothing is stored, and nothing here keeps a
 * reference to a key, a password or a recovery key after it returns. The page
 * draws screens and calls these; it holds no cryptography of its own.
 */
import { DecryptionError, unwrapDataKey, wrapDataKey, type SealedBox } from '../crypto/aead.js';
import { makeBinding, productKeyDigest, type KeyBinding } from '../keys/binding.js';
import { openProductBox, sealProductBox } from '../keys/box.js';
import { bindingChecks, carryChain, chainBack, chainFrom, succeeds, type ChainPlace } from '../keys/chain.js';
import { assertRootRecord, takeRoot } from '../keys/roots.js';
import { sealRootPin } from '../keys/pin.js';
import { AUTHENTICATOR, deriveProductKeyCheck, KNOWN_PRODUCTS, PASSHOLD } from '../keys/product.js';
import { keysWaitingFor, openAgents, removeMachine, stopAllMachines, type TrustedAgents } from './machine.js';
import type { ProductKey } from './product-key.js';
import { makeDeviceRemovalProof } from '../keys/removal.js';
import {
  deriveRootCheck,
  newAccountRoot,
  openRootWithPasskey,
  openRootWithPassword,
  openRootWithRecoveryKey,
  wrapRootUnderPasskey,
  wrapRootUnderPassword,
  wrapRootUnderRecoveryKey,
  type AccountRoot,
} from '../keys/root.js';
import {
  accountPasswordProblem,
  deriveAccountKeys,
  newAccountKdfParams,
  type AccountKdfParams,
  type AccountKeys,
} from '../sync/account.js';
import { generateRecoveryKey, unwrapRecoveryWrap } from '../sync/kit.js';
import {
  askFamilyRecovery,
  beginLogin,
  beginStartOver,
  familyRecoveryStatus,
  finishFamilyRecovery,
  finishSecondStep,
  type HttpSyncAdapter,
  login,
  recoverRoot,
  recoverRootReset,
  register,
  secondStepPasskeyOptions,
  startOver,
  SyncHttpError,
} from '../sync/http.js';
import type {
  OrgBox,
  OrgDetail,
  OrgRole,
  ReplaceMemberKeyRequest,
  RotateOrgRequest,
  ConsoleKeysResponse,
  ConsolePinsRequest,
  DeviceSummary,
  FamilyRecoveryStepRequired,
  LoginResponse,
  OwnerProofFields,
  PasskeyCreationOptions,
  PasskeyView,
  ProviderTicket,
  SecondStepBegun,
  SecondStepProof,
  SecondStepRequired,
  EmergencyGrant,
  EmergencyState,
  EmergencyWait,
  OrgCollection,
  LinkState,
  KeyBindingState,
  MemberRootBoxState,
  NewKeyBinding,
} from '../sync/protocol.js';
import { deriveKeyCheck, deriveRecoveryAuthHash } from '../sync/recovery.js';
import { linkIdOf, newLinkKey, sealLinkKey } from '../keys/link.js';
import {
  newWriteKey,
  openCollectionGeneration,
  openCollectionMembersOf,
  sealCollectionGeneration,
  sealCollectionMembers,
  type HeldGeneration,
} from '../keys/org/access.js';
import { newOrgKey, openOrgKey, sealOrgKey, type AuthBox } from '../keys/org/authbox.js';
import {
  newCollectionKey,
  openCollectionName,
  sealCollectionName,
} from '../keys/org/collection.js';
import { orgCompareCode, orgJoinCode } from '../keys/org/confirm.js';
import {
  contactCode,
  newContactKey,
  openContactKeyWithProduct,
  openContactKeyWithRoot,
  openContactPin,
  openEmergencyGrant,
  sealContactKeyToRoot,
  sealContactKeyUnderProduct,
  sealContactPin,
  sealEmergencyGrant,
  sealEmergencyReadKey,
  EMERGENCY_PRODUCTS,
  type ContactKey,
  type ContactPin,
  type ContactRootBox,
  type EmergencyGrantChoice,
} from '../keys/contact.js';
import {
  newMemberKey,
  openMemberKeyWithProduct,
  openMemberKeyWithRoot,
  sealMemberKeyToRoot,
  sealMemberKeyUnderProduct,
  type MemberKey,
  type MemberRootBox,
} from '../keys/org/member.js';
import {
  ownKeyEvidence,
  pinOwn,
  type OwnKeyEvidence,
  checkRoster,
  collectionSenderKey,
  makeRoster,
  mergedOrgPins,
  nextOrgPin,
  openPagePin,
  orgPinFrom,
  ownKeyChanged,
  ownKeyCompare,
  pinnedKey,
  retiredKey,
  sealPagePin,
  trustedOrgPin,
  type OrgPin,
  type RosterCheck,
  type RosterMember,
} from '../keys/org/roster.js';
import { vouchedFor, vouchFor } from '../keys/org/vouch.js';
import {
  newHandoverKey,
  newOrgRecoveryKey,
  openOrgRecoveryBox,
  openOrgRecoveryKey,
  openRecoveryHandover,
  orgRecoveryCode,
  sealOrgRecoveryBox,
  sealOrgRecoveryKey,
  sealRecoveryHandover,
  type OrgRecoveryKey,
} from '../keys/org/recovery.js';
import { familyProducts } from '../products.js';
import { newId } from '../util/id.js';
import { passkeyCredential, signInWithPasskey, type PasskeyAnswer, type PasskeyTouch } from './passkey.js';
import { passwordKeys, type AccountServer } from './product-key.js';
import { boxFrom, wire } from './wire.js';

/**
 * What proves the owner and opens the root: the password; on an account
 * without one, the recovery key and a fresh provider sign-in; or one of the
 * account's passkeys that unlocks it, touched just now for a challenge from
 * `passkeyReauthOptions`.
 */
export type ConsoleProof =
  | { email: string; password: string; secondStep?: SecondStepAnswer }
  | { recoveryKey: string; reauth: ProviderTicket; secondStep?: SecondStepAnswer }
  | { passkey: PasskeyTouch };

/**
 * The second step, on an account that has one: the code the person's
 * authenticator app shows, or their recovery key in its place. A passkey needs
 * none.
 */
export type SecondStepAnswer = { code: string } | { recoveryKey: string };

/** The second step as the server takes it: the recovery key only as its proof, never itself. Products send it with a change too. */
export async function secondStepProof(answer: SecondStepAnswer): Promise<SecondStepProof> {
  return 'code' in answer ? { code: answer.code } : { recoveryAuthHash: await deriveRecoveryAuthHash(answer.recoveryKey) };
}

const withSecondStep = async (answer: SecondStepAnswer | undefined): Promise<{ secondStep?: SecondStepProof }> =>
  answer ? { secondStep: await secondStepProof(answer) } : {};

/**
 * What proves the owner for a change that opens no key: the password, a fresh
 * Google or GitHub sign-in on an account without one, or one of its passkeys.
 */
export type ConsoleOwnerProof =
  | { email: string; password: string; secondStep?: SecondStepAnswer }
  | { reauth: ProviderTicket; secondStep?: SecondStepAnswer }
  | { passkey: PasskeyTouch };

type Held = ConsoleKeysResponse & { root: NonNullable<ConsoleKeysResponse['root']> };

function assertStrongPassword(password: string): void {
  const problem = accountPasswordProblem(password);
  if (problem) throw new Error(problem);
}

async function newPasswordKeys(password: string, kdf?: AccountKdfParams) {
  assertStrongPassword(password);
  const params = kdf ?? newAccountKdfParams();
  return { kdf: params, keys: await deriveAccountKeys(password, params) };
}

function withRoot(held: ConsoleKeysResponse): Held {
  if (!held.root) throw new Error('This account has no root key yet. Open Keyrook Authenticator to do this.');
  return held as Held;
}

/** The root, opened here, and only if it is the one the server reports: a server that reports another is caught. */
function assertReported(root: AccountRoot, held: Held): AccountRoot {
  if (root.publicKey !== held.root.publicKey) throw new Error('The server reported an account key other than the one that opened.');
  return root;
}

/**
 * The page's memory of roots, as a device's record of roots is: without it
 * the page would be a device with no memory in every operation, and an older
 * root or key replayed would reach all of them. A root it moved off is never
 * opened again; a root it never saw starts a fresh memory, so a new root made
 * elsewhere does not lock the browser out, and announcing one wipes nothing.
 */
const rootsInMemory = new Map<string, unknown>();
const ROOTS_IN_MEMORY: RootMemoryStore = {
  get: (accountId) => rootsInMemory.get(accountId),
  set: (accountId, memory) => void rootsInMemory.set(accountId, memory),
};

/** A memory as stored, believed only as far as it is well formed: anything else is a fresh one. */
async function rootMemoryFrom(value: unknown): Promise<RootMemory> {
  const empty: RootMemory = { roots: [], heads: Object.create(null) as RootMemory['heads'] };
  if (!value || typeof value !== 'object') return empty;
  const kept = value as Partial<RootMemory>;
  let roots: string[];
  try {
    roots = await assertRootRecord(kept.roots);
  } catch {
    return empty;
  }
  const heads = Object.create(null) as RootMemory['heads'];
  if (kept.heads && typeof kept.heads === 'object') {
    for (const [root, products] of Object.entries(kept.heads)) {
      if (!roots.includes(root) || !products || typeof products !== 'object') continue;
      const each = Object.create(null) as Record<string, { generation: number; value: string }>;
      for (const [product, head] of Object.entries(products as Record<string, unknown>)) {
        const { generation, value } = (head ?? {}) as { generation?: unknown; value?: unknown };
        if (!Number.isSafeInteger(generation) || (generation as number) < 1 || typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value)) continue;
        each[product] = { generation: generation as number, value };
      }
      heads[root] = each;
    }
  }
  return { roots, heads };
}

/** Which store and account a root opened here answers to, for the checks that follow in the same operation. */
const memoryOf = new WeakMap<AccountRoot, { store: RootMemoryStore; accountId: string }>();

async function remembered(root: AccountRoot): Promise<RootMemory | null> {
  const at = memoryOf.get(root);
  return at ? rootMemoryFrom(at.store.get(at.accountId)) : null;
}

/**
 * A memory written over what the store holds now, never behind it: another
 * tab, or another step of this one, may have moved on since this one read.
 * Roots it holds stay, in order, with any new ones after them; a head stays
 * where it is further along.
 */
async function writeMemory(store: RootMemoryStore, accountId: string, memory: RootMemory): Promise<void> {
  const stored = await rootMemoryFrom(store.get(accountId));
  const roots = [...stored.roots, ...memory.roots.filter((root) => !stored.roots.includes(root))];
  const heads = Object.create(null) as RootMemory['heads'];
  for (const root of roots) {
    const each = { ...(stored.heads[root] ?? {}) };
    for (const [product, head] of Object.entries(memory.heads[root] ?? {})) {
      if (!each[product] || each[product].generation < head.generation) each[product] = head;
    }
    if (Object.keys(each).length > 0) heads[root] = each;
  }
  store.set(accountId, { roots, heads });
}

async function keepMemory(root: AccountRoot, memory: RootMemory): Promise<void> {
  const at = memoryOf.get(root);
  if (at) await writeMemory(at.store, at.accountId, memory);
}

/** The root just opened, held to the browser's memory: one it moved off is refused, one it never saw is added. */
async function rememberRoot(server: AccountServer, accountId: string, root: AccountRoot): Promise<AccountRoot> {
  const store = (server as ConsoleAt).rootMemory ?? ROOTS_IN_MEMORY;
  memoryOf.set(root, { store, accountId });
  const memory = await rootMemoryFrom(store.get(accountId));
  const roots = takeRoot(memory.roots, root.publicKey, 'made-here');
  if (roots.length !== memory.roots.length) await writeMemory(store, accountId, { roots, heads: memory.heads });
  return root;
}

/** An account the server says has no root, though this browser remembers one: the server hides it. */
async function assertNoRootRemembered(server: AccountServer, accountId: string): Promise<void> {
  const memory = await rootMemoryFrom(((server as ConsoleAt).rootMemory ?? ROOTS_IN_MEMORY).get(accountId));
  if (memory.roots.length > 0) throw new Error('The server says this account has no root key, but this browser has seen one.');
}

/**
 * Whether a binding the server serves under `root` reaches the head of the
 * chain the page last checked there: the same link, or a later one whose
 * chain passes through it. With nothing remembered, it reaches.
 */
async function reachesMemory(root: AccountRoot, place: ChainPlace, served: KeyBinding, links: readonly KeyBinding[]): Promise<boolean> {
  const memory = await remembered(root);
  const head = memory?.heads[root.publicKey]?.[place.subject];
  if (!head) return true;
  if (served.generation < head.generation) return false;
  if (served.generation === head.generation) return served.value === head.value;
  // The signed line from the remembered key to the one served: the head's own binding need not be sent again.
  return (await chainFrom(root, place, head, served, links)) !== null;
}

/** The heads checked under `root` written to the browser's memory, beside what it held. */
async function rememberHeads(root: AccountRoot, heads: Record<string, { generation: number; value: string }>): Promise<void> {
  const memory = await remembered(root);
  if (!memory || Object.keys(heads).length === 0) return;
  const roots = memory.roots.includes(root.publicKey) ? memory.roots : [...memory.roots, root.publicKey];
  await keepMemory(root, { roots, heads: { ...memory.heads, [root.publicKey]: { ...(memory.heads[root.publicKey] ?? {}), ...heads } } });
}

/** A new root made here, taken into the browser's memory with the heads carried into it. */
async function rememberNextRoot(server: AccountServer, accountId: string, next: AccountRoot, heads: Record<string, { generation: number; value: string }>): Promise<void> {
  const store = (server as ConsoleAt).rootMemory ?? ROOTS_IN_MEMORY;
  const memory = await rootMemoryFrom(store.get(accountId));
  const roots = takeRoot(memory.roots, next.publicKey, 'made-here');
  await writeMemory(store, accountId, { roots, heads: { ...memory.heads, [next.publicKey]: heads } });
}

async function openRoot(server: AccountServer, held: Held, proof: ConsoleProof | RemovalProof): Promise<{ root: AccountRoot; keys: AccountKeys | null }> {
  const opened = await openRootUnremembered(server, held, proof);
  return { ...opened, root: await rememberRoot(server, held.accountId, opened.root) };
}

async function openRootUnremembered(server: AccountServer, held: Held, proof: ConsoleProof | RemovalProof): Promise<{ root: AccountRoot; keys: AccountKeys | null }> {
  if ('passkey' in proof) {
    const { answer, prf } = proof.passkey;
    const wrap = held.passkeyWraps?.find((entry) => entry.id === answer.id);
    if (!wrap || !prf) throw new Error('That passkey does not unlock this account. Confirm with the password instead.');
    try {
      return { root: assertReported(await openRootWithPasskey(wrap.rootWrap, prf, held.accountId, wrap.id), held), keys: null };
    } catch (error) {
      if (error instanceof DecryptionError) throw new Error('That passkey does not unlock this account. Confirm with the password instead.');
      throw error;
    }
  }
  if ('password' in proof) {
    if (!held.root.passwordWrap) throw new Error('This account has no password to open its keys with.');
    const { keys } = await passwordKeys(server, proof.email, proof.password);
    return { root: assertReported(await openRootWithPassword(held.root.passwordWrap, keys, held.accountId), held), keys };
  }
  if (held.root.passwordWrap) throw new Error('This account has a password: confirm with it.');
  if (!held.root.recoveryWrap) throw new Error('This account has no recovery key yet.');
  return { root: assertReported(await openRootWithRecoveryKey(held.root.recoveryWrap, proof.recoveryKey, held.accountId), held), keys: null };
}

/** The owner's proof the server asks for, from what the person typed or touched, with the second step where there is one. */
async function ownerProof(proof: ConsoleProof, keys: AccountKeys | null): Promise<OwnerProofFields> {
  if ('passkey' in proof) return { passkey: { challengeId: proof.passkey.challengeId, credential: passkeyCredential(proof.passkey.answer) } };
  const step = await withSecondStep(proof.secondStep);
  return 'password' in proof ? { authHash: keys!.authHash, ...step } : { reauth: proof.reauth, ...step };
}

/** The owner's proof for a change that opens nothing: the password's proof is derived here and the password dropped. */
async function ownerOnly(server: AccountServer, proof: ConsoleOwnerProof): Promise<OwnerProofFields> {
  if ('password' in proof) return ownerProof(proof, (await passwordKeys(server, proof.email, proof.password)).keys);
  return ownerProof(proof as ConsoleProof, null);
}

/** A product the server lists twice would let a check of one entry stand for the other. */
function assertDistinctProducts(entries: readonly { product: string }[]): void {
  if (new Set(entries.map((entry) => entry.product)).size !== entries.length) throw new Error('The server listed a product twice. Nothing was changed.');
}

/**
 * Every product's key sealed to this root, opened, or those of `only`. One
 * that should open and does not is refused, never skipped: replacing the root
 * without it would leave that product's key behind a root nothing opens.
 * Replacing the root takes every box the server lists, as a pin naming the
 * root does: what they seal (the key itself, to the new root; the root's
 * public half, under the key) gives a box's maker nothing it lacked.
 */
async function openBoxes(held: Held, root: AccountRoot, only?: readonly string[]) {
  assertDistinctProducts(held.products);
  const opened: { product: string; key: CryptoKey; keyGeneration: number }[] = [];
  for (const entry of held.products) {
    if (entry.rootGeneration !== held.root.generation) continue;
    if (only && !only.includes(entry.product)) continue;
    let key: CryptoKey;
    try {
      key = await openProductBox(entry.box, root, held.accountId, entry.product);
    } catch {
      throw new Error(`The key of ${entry.product} does not open with this account’s root. Nothing was changed.`);
    }
    opened.push({ product: entry.product, key, keyGeneration: entry.keyGeneration });
  }
  return opened;
}

/**
 * The keys of the products this code knows, opened, and only those the root
 * vouches for: what only the account holds (a family's member key, the
 * contact key, a link's key) is sealed under these alone. The server says
 * which products the account has, and can seal a key of its own to the root,
 * under a name it adds or one this code knows; only the root's word for the
 * key, checked here, says a device of that product made it.
 */
const knownBoxes = (held: Held, root: AccountRoot) => boundBoxes(held, root, KNOWN_PRODUCTS);

/** The keys of `only` the root vouches for, opened: its binding checks, names the key, and reaches what this browser last checked. */
async function boundBoxes(held: Held, root: AccountRoot, only: readonly string[]) {
  const bound = [];
  const heads: Record<string, { generation: number; value: string }> = {};
  for (const opened of await openBoxes(held, root, only)) {
    const served = held.products.find((entry) => entry.product === opened.product && entry.rootGeneration === held.root.generation);
    const binding = served?.binding;
    if (!binding || binding.generation !== opened.keyGeneration || binding.value !== (await productKeyDigest(opened.product, opened.key))) continue;
    const place = { kind: 'product' as const, accountId: held.accountId, subject: opened.product };
    if (!(await bindingChecks(root, place, statementOf(binding)))) continue;
    // An older key bound under this root, replayed to a browser that saw a newer one, is not this key.
    if (!(await reachesMemory(root, place, statementOf(binding), (served.chain ?? []).map(statementOf)))) continue;
    heads[opened.product] = { generation: binding.generation, value: binding.value };
    bound.push(opened);
  }
  await rememberHeads(root, heads);
  return bound;
}

/** The products this code knows whose key on the server the root does not vouch for: the page seals nothing under them. */
export async function unconfirmedProducts(held: Held, root: AccountRoot): Promise<string[]> {
  const bound = new Set((await knownBoxes(held, root)).map(({ product }) => product));
  return held.products.filter((entry) => KNOWN_PRODUCTS.includes(entry.product) && entry.rootGeneration === held.root.generation && !bound.has(entry.product)).map(({ product }) => product);
}

/** A binding as the server sent it, read as the statement's own fields and nothing else. */
const statementOf = (state: { generation: number; value: string; previous: string; tag: string }): KeyBinding => ({
  generation: state.generation,
  value: state.value,
  previous: state.previous,
  tag: state.tag,
});

/** A chain as a request carries it: its head, and the links before it. */
const sentChain = (chain: readonly KeyBinding[]): NewKeyBinding => {
  const head = chain.at(-1)!;
  const links = chain.slice(0, -1);
  return { generation: head.generation, previous: head.previous, tag: head.tag, ...(links.length ? { links } : {}) };
};

/**
 * A key's binding under the root being replaced, checked with it, and said
 * again by the next root with the links before it: carried exactly when the
 * key is kept and its binding names that key. None, when it does not check:
 * a binding missing stays missing.
 */
async function carriedBinding(
  root: AccountRoot,
  next: AccountRoot,
  place: ChainPlace,
  value: string,
  generation: number | null,
  served: { binding?: { generation: number; value: string; previous: string; tag: string } | null; chain?: { generation: number; value: string; previous: string; tag: string }[] },
): Promise<NewKeyBinding | undefined> {
  if (!served.binding || served.binding.value !== value) return undefined;
  if (generation !== null && served.binding.generation !== generation) return undefined;
  const links = (served.chain ?? []).map(statementOf);
  const back = await chainBack(root, place, statementOf(served.binding), links);
  if (!back) return undefined;
  if (place.kind === 'product' && !(await reachesMemory(root, place, statementOf(served.binding), links))) return undefined;
  return sentChain(await carryChain(root, next, place, back));
}

/** The root's word for a member key made here just now: the first of its line, or the next after the key `after` names. */
async function memberBinding(
  root: AccountRoot,
  accountId: string,
  orgId: string,
  member: MemberKey,
  after: { generation: number; value: string } | null = null,
): Promise<NewKeyBinding> {
  const generation = after ? after.generation + 1 : 1;
  const previous = after?.value ?? '';
  return { generation, previous, tag: await makeBinding(root, { kind: 'member', accountId, subject: orgId, generation, value: member.publicKey, previous }) };
}

/** Each product's pin naming this root, the recovery key seen here just now. */
async function pinsFor(held: Held, root: AccountRoot): Promise<ConsolePinsRequest> {
  const now = Date.now();
  const pins = [];
  for (const { product, key, keyGeneration } of await openBoxes(held, root)) {
    pins.push({
      product,
      pin: await sealRootPin(key, { root: root.publicKey, sheetVerifiedAt: now }, held.accountId, product),
      keyCheck: await deriveProductKeyCheck(product, key),
      keyGeneration,
    });
  }
  return { pins };
}

/**
 * Keyrook Authenticator's key, for wrapping again under a new password so its
 * older builds keep working: from its box, opened with the root, or on an
 * account without a root from the wrap under the current password. Null when
 * the older builds are done, or Authenticator has no key.
 */
async function authenticatorKey(held: ConsoleKeysResponse, root: AccountRoot | null, keys: AccountKeys): Promise<CryptoKey | null> {
  if (held.olderAuthenticator !== 'active') return null;
  if (held.root) {
    // Only a key the root vouches for: a wrap under the password from one of the server's would make it the older builds' key.
    return root ? ((await boundBoxes(held as Held, root, [AUTHENTICATOR]))[0]?.key ?? null) : null;
  }
  return held.protectedKey ? unwrapDataKey(keys.stretchedKey, held.protectedKey) : null;
}

/**
 * Signs the page in with the password. Returns the session, and nothing
 * derived from the password; or, on an account with a second step, the
 * ticket to finish with (`consoleSecondStep`).
 */
export async function consoleSignIn(
  server: AccountServer,
  input: { email: string; password: string; deviceId: string; deviceName: string },
): Promise<LoginResponse | SecondStepRequired> {
  const { keys } = await passwordKeys(server, input.email, input.password);
  return beginLogin(server.baseUrl, { email: input.email, authHash: keys.authHash, deviceId: input.deviceId, deviceName: input.deviceName }, server.fetcher);
}

/** Whether a sign-in stopped at its second step (`consoleSignIn`, `beginLogin`). */
export const needsSecondStep = (answer: LoginResponse | SecondStepRequired): answer is SecondStepRequired => 'secondStep' in answer;

/** Finishes a sign-in with its second step: the code, the recovery key in its place, or a passkey touched for `secondStepPasskeyOptions`. */
export async function consoleSecondStep(
  server: AccountServer,
  input: { ticket: string; answer: SecondStepAnswer | { passkey: PasskeyTouch } },
): Promise<LoginResponse> {
  const { ticket, answer } = input;
  const body =
    'passkey' in answer
      ? { ticket, passkey: { challengeId: answer.passkey.challengeId, credential: passkeyCredential(answer.passkey.answer) } }
      : { ticket, ...(await secondStepProof(answer)) };
  return finishSecondStep(server.baseUrl, body, server.fetcher);
}

/** Starts turning on a second step, on the owner's proof: the secret for the authenticator app, to show once. */
export async function consoleBeginSecondStep(api: HttpSyncAdapter, server: AccountServer, input: { proof: ConsoleOwnerProof }): Promise<SecondStepBegun> {
  return api.beginSecondStep(await ownerOnly(server, input.proof));
}

/** Turns the second step off, on the owner's proof with the second step itself, or a passkey. */
export async function consoleTurnOffSecondStep(api: HttpSyncAdapter, server: AccountServer, input: { proof: ConsoleOwnerProof }): Promise<void> {
  await api.turnOffSecondStep(await ownerOnly(server, input.proof));
}

/**
 * A new password. The root is opened with the current one and wrapped under
 * the new one; Keyrook Authenticator's key too, while its older builds use the
 * account, with proof it is Authenticator's. Every other device is signed out.
 */
export async function consoleChangePassword(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: { email: string; password: string; newPassword: string; kdf?: AccountKdfParams; secondStep?: SecondStepAnswer },
): Promise<void> {
  const next = await newPasswordKeys(input.newPassword, input.kdf);
  const held = await api.consoleKeys();
  const { keys } = await passwordKeys(server, input.email, input.password);
  let rootPasswordWrap;
  let root: AccountRoot | null = null;
  if (held.root) {
    if (!held.root.passwordWrap) throw new Error('This account has no password to open its keys with.');
    // Held to the browser's memory: a root it moved off is never wrapped under the new password.
    root = await rememberRoot(server, held.accountId, assertReported(await openRootWithPassword(held.root.passwordWrap, keys, held.accountId), held as Held));
    rootPasswordWrap = await wrapRootUnderPassword(root, next.keys, held.accountId);
  } else {
    await assertNoRootRemembered(server, held.accountId);
  }
  const legacy = await authenticatorKey(held, root, keys);
  await api.changePassword({
    currentAuthHash: keys.authHash,
    authHash: next.keys.authHash,
    kdf: next.kdf,
    ...(rootPasswordWrap ? { rootPasswordWrap } : {}),
    ...(legacy ? { protectedKey: await wrapDataKey(next.keys.stretchedKey, legacy), keyCheck: await deriveKeyCheck(legacy) } : {}),
    ...(await withSecondStep(input.secondStep)),
  });
}

/**
 * Adds a Google or GitHub identity the person just signed in as, on the
 * owner's proof: `link`, the ticket of a sign-in the page started for it
 * (`purpose=link`), or `linkToken`, from a page sign-in the server answered
 * with `status: 'link'`. Nothing opens: an identity only signs in.
 */
export async function consoleLinkProvider(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: { proof: ConsoleOwnerProof } & ({ link: ProviderTicket } | { linkToken: string }),
): Promise<void> {
  await api.linkIdentity({ ...('link' in input ? { link: input.link } : { linkToken: input.linkToken }), ...(await ownerOnly(server, input.proof)) });
}

/**
 * Asks for a code at the address the account would move to, on the owner's
 * proof. Nothing opens: the address carries no key.
 */
export async function consoleBeginEmailChange(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: { proof: ConsoleOwnerProof; email: string },
): Promise<void> {
  await api.beginEmailChange({ email: input.email, ...(await ownerOnly(server, input.proof)) });
}

/** Moves the account to the new address with the code it received; answers the address as kept. */
export async function consoleChangeEmail(api: HttpSyncAdapter, input: { email: string; code: string }): Promise<string> {
  return api.changeEmail({ email: input.email, code: input.code });
}

/** Removes the account's Google, GitHub or Apple identity, on the owner's proof, while it keeps another way to sign in. */
export async function consoleUnlinkProvider(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: { proof: ConsoleOwnerProof; provider: string },
): Promise<void> {
  await api.unlinkIdentity(input.provider, await ownerOnly(server, input.proof));
}

/**
 * A password for an account that signs in with Google or GitHub alone. The
 * root opens here with the recovery key and a fresh sign-in, or a passkey
 * that unlocks it, and is wrapped under the new password; the server checks
 * it is the account's root. Google and GitHub go on signing in.
 */
export async function consoleAddPassword(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: { proof: ConsoleProof; newPassword: string; kdf?: AccountKdfParams },
): Promise<void> {
  const next = await newPasswordKeys(input.newPassword, input.kdf);
  const held = withRoot(await api.consoleKeys());
  if (held.root.passwordWrap) throw new Error('This account already has a password.');
  const { root } = await openRoot(server, held, input.proof);
  await api.addPassword({
    authHash: next.keys.authHash,
    kdf: next.kdf,
    rootPasswordWrap: await wrapRootUnderPassword(root, next.keys, held.accountId),
    rootCheck: await deriveRootCheck(root),
    ...(await ownerProof(input.proof, null)),
  });
}

/**
 * A forgotten password: the recovery key opens the root, the emailed code
 * (`requestRecoveryCode` first) lets a new password wrap it. Then each
 * product's pin says the recovery key was seen just now, and Keyrook
 * Authenticator's older builds get their wrap under the new password.
 */
export async function consoleRecover(
  server: AccountServer,
  input: { email: string; recoveryKey: string; code: string; newPassword: string; deviceId: string; deviceName: string; kdf?: AccountKdfParams },
  connect: (session: LoginResponse) => HttpSyncAdapter,
): Promise<LoginResponse> {
  const next = await newPasswordKeys(input.newPassword, input.kdf);
  const recoveryAuthHash = await deriveRecoveryAuthHash(input.recoveryKey);
  const found = await recoverRoot(server.baseUrl, { email: input.email, recoveryAuthHash }, server.fetcher);
  // A root this browser moved off, its old recovery key's wrap replayed, is refused before anything is written.
  const root = await rememberRoot(server, found.accountId, await openRootWithRecoveryKey(found.recoveryWrap, input.recoveryKey, found.accountId));
  const session = await recoverRootReset(
    server.baseUrl,
    {
      email: input.email,
      recoveryAuthHash,
      code: input.code,
      rootCheck: await deriveRootCheck(root),
      authHash: next.keys.authHash,
      kdf: next.kdf,
      rootPasswordWrap: await wrapRootUnderPassword(root, next.keys, found.accountId),
      deviceId: input.deviceId,
      deviceName: input.deviceName,
    },
    server.fetcher,
  );
  if (session.account.id !== found.accountId) throw new Error('The server answered for another account.');
  const api = connect(session);
  const held = withRoot(await api.consoleKeys());
  if (held.accountId !== found.accountId) throw new Error('The server answered for another account.');
  assertReported(root, held);
  await api.consolePins(await pinsFor(held, root));
  const legacy = await authenticatorKey(held, root, next.keys);
  if (legacy) {
    await api.wrapProtectedKey({
      authHash: next.keys.authHash,
      protectedKey: await wrapDataKey(next.keys.stretchedKey, legacy),
      keyCheck: await deriveKeyCheck(legacy),
    });
  }
  return session;
}

/**
 * A recovery key for the page to show before anything changes. It opens
 * nothing until `consoleNewRecoveryKey` or `consoleReplaceRoot` sets it, which
 * the page asks for only after two of its groups were typed back from what was
 * saved, and the owner then proved. Until then the account's current recovery
 * key keeps working, so a key shown and never kept locks nobody out.
 */
export const consoleMakeRecoveryKey = (): string => generateRecoveryKey();

/**
 * Wraps the account's root under a recovery key: one `consoleMakeRecoveryKey`
 * made and the person saved, or the one Keyrook Authenticator's old kit is
 * under (`kept`), so one sheet opens everything. The current one stops
 * working.
 */
export async function consoleNewRecoveryKey(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: { proof: ConsoleProof; recoveryKey: string; kept?: boolean },
): Promise<void> {
  const held = withRoot(await api.consoleKeys());
  const { root, keys } = await openRoot(server, held, input.proof);
  // Every box opened before anything changes: one that does not stops it here.
  const pins = await pinsFor(held, root);
  await api.setRootRecovery({
    recoveryWrap: await wrapRootUnderRecoveryKey(root, input.recoveryKey, held.accountId),
    recoveryAuthHash: await deriveRecoveryAuthHash(input.recoveryKey),
    rootCheck: await deriveRootCheck(root),
    ...(input.kept ? { keepsRecoveryKey: true } : {}),
    ...(await ownerProof(input.proof, keys)),
  });
  await api.consolePins(pins);
}

/**
 * Replaces the account's root, and seals every product's key to the new one,
 * wrapped under a recovery key `consoleMakeRecoveryKey` made and the person
 * saved: the old one was lost, or leaked (`leaked`: each product then
 * replaces its own key when next opened). The old recovery key opens nothing
 * afterwards.
 */
export async function consoleReplaceRoot(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: { proof: ConsoleProof; leaked: boolean; recoveryKey: string },
): Promise<void> {
  const held = withRoot(await api.consoleKeys());
  const { root, keys } = await openRoot(server, held, input.proof);
  const opened = await openBoxes(held, root);
  const next = await newAccountRoot();
  const memberRootBoxes = await memberKeysSealedAgain(held.memberRootBoxes ?? [], root, next, held.accountId);
  const contactRootBox = await contactKeySealedAgain(api, root, next, held.accountId);
  const sheet = input.recoveryKey;
  const now = Date.now();
  const products = [];
  const carried: Record<string, { generation: number; value: string }> = {};
  for (const { product, key, keyGeneration } of opened) {
    // After a leak every product replaces its key, so no binding is carried: the key may be exposed.
    const served = held.products.find((entry) => entry.product === product)!;
    const binding = input.leaked
      ? undefined
      : await carriedBinding(root, next, { kind: 'product', accountId: held.accountId, subject: product }, await productKeyDigest(product, key), keyGeneration, served);
    products.push({
      product,
      box: await sealProductBox(key, next.publicKey, held.accountId, product),
      pin: await sealRootPin(key, { root: next.publicKey, sheetVerifiedAt: now }, held.accountId, product),
      keyCheck: await deriveProductKeyCheck(product, key),
      keyGeneration,
      ...(binding ? { binding } : {}),
    });
    if (binding) carried[product] = { generation: binding.generation, value: await productKeyDigest(product, key) };
  }
  // What was checked under the old root stays remembered there, whatever becomes of the request.
  await rememberHeads(root, carried);
  const after = await api.consoleRotate({
    publicKey: next.publicKey,
    rootCheck: await deriveRootCheck(next),
    passwordWrap: keys ? await wrapRootUnderPassword(next, keys, held.accountId) : null,
    recoveryWrap: await wrapRootUnderRecoveryKey(next, sheet, held.accountId),
    recoveryAuthHash: await deriveRecoveryAuthHash(sheet),
    products,
    leaked: input.leaked,
    memberRootBoxes,
    ...(contactRootBox ? { contactRootBox } : {}),
    ...(await ownerProof(input.proof, keys)),
  });
  if (after.root?.publicKey !== next.publicKey) throw new Error('The server reported an account key other than the one just made.');
  await rememberNextRoot(server, held.accountId, next, carried);
}

/**
 * Each family's member key, opened with the root being replaced and sealed to
 * the next. One that does not open is refused, never skipped, as a product's
 * box is: the family's key would be left behind a root nothing opens.
 */
/**
 * The contact key, if the root being replaced opens its box, sealed to the
 * next root, with its binding carried when it checks: a leak replaces no
 * contact key. None for an account without one, or a server without them.
 */
async function contactKeySealedAgain(api: HttpSyncAdapter, root: AccountRoot, next: AccountRoot, accountId: string): Promise<{ box: OrgBox; binding?: NewKeyBinding } | undefined> {
  let state: EmergencyState;
  try {
    state = await api.emergency();
  } catch (error) {
    if (error instanceof SyncHttpError && (error.status === 404 || error.status === 403)) return undefined;
    throw error;
  }
  const mine = state.myKey;
  return mine?.box ? contactSealedAgain({ publicKey: mine.publicKey, box: mine.box, binding: mine.rootBinding, chain: mine.rootChain }, root, next, accountId) : undefined;
}

/** The contact key sealed to the root being replaced, sealed to the next, with its binding carried as it checks. */
async function contactSealedAgain(
  served: { publicKey: string; box: OrgBox; binding?: KeyBindingState | null; chain?: KeyBindingState[] },
  root: AccountRoot,
  next: AccountRoot,
  accountId: string,
): Promise<{ box: OrgBox; binding?: NewKeyBinding } | undefined> {
  let contact: ContactKey;
  try {
    contact = await openContactKeyWithRoot(boxFrom<ContactRootBox>(served.box), root, accountId);
  } catch (error) {
    if (error instanceof DecryptionError) return undefined;
    throw error;
  }
  if (contact.publicKey !== served.publicKey) return undefined;
  const binding = await carriedBinding(root, next, { kind: 'contact', accountId, subject: '' }, contact.publicKey, null, { binding: served.binding, chain: served.chain });
  return { box: wire(await sealContactKeyToRoot(contact, next.publicKey, accountId)), ...(binding ? { binding } : {}) };
}

async function memberKeysSealedAgain(boxes: MemberRootBoxState[], root: AccountRoot, next: AccountRoot, accountId: string) {
  const sealed: { orgId: string; box: OrgBox; binding?: NewKeyBinding }[] = [];
  for (const entry of boxes) {
    let member: MemberKey;
    try {
      member = await openMemberKeyWithRoot(boxFrom<MemberRootBox>(entry.box), root, entry.orgId, accountId);
    } catch {
      throw new Error('Your key for your family does not open with this account’s root. Nothing was changed.');
    }
    // A leak replaces no member key, so its binding goes with it, made again under the next root.
    const binding = await carriedBinding(root, next, { kind: 'member', accountId, subject: entry.orgId }, member.publicKey, null, entry);
    sealed.push({ orgId: entry.orgId, box: wire(await sealMemberKeyToRoot(member, next.publicKey, entry.orgId, accountId)), ...(binding ? { binding } : {}) });
  }
  return sealed;
}

/**
 * Asks to start the account over from the page, with the email alone: a new
 * root under a new password (or none, on an account without one) and a new
 * recovery key, and no product's key, since the page has none; each product
 * joins with a key of its own once it takes effect. It takes effect at
 * `executesAt`, a week on, unless a device still signed in cancels it; no
 * session is issued. The recovery key is returned once, for the page to show
 * now: it is the one that works afterwards.
 */
export async function consoleStartOver(
  server: AccountServer,
  input: { email: string; code: string; newPassword?: string; deviceId: string; deviceName: string; kdf?: AccountKdfParams },
): Promise<{ executesAt: number; recoveryKey: string; immediate?: boolean }> {
  const begun = await beginStartOver(server.baseUrl, { email: input.email, code: input.code }, server.fetcher);
  const { accountId } = begun;
  let password: { kdf: AccountKdfParams; keys: AccountKeys } | null = null;
  if (begun.method === 'password') {
    if (input.newPassword === undefined) throw new Error('Choose a new password for this account.');
    password = await newPasswordKeys(input.newPassword, input.kdf);
  }
  const root = await newAccountRoot();
  const sheet = generateRecoveryKey();
  const { executesAt, immediate } = await startOver(
    server.baseUrl,
    {
      schedule: true,
      email: input.email,
      ticket: begun.ticket,
      ...(password ? { authHash: password.keys.authHash, kdf: password.kdf } : {}),
      keys: {
        accountId,
        root: {
          publicKey: root.publicKey,
          rootCheck: await deriveRootCheck(root),
          passwordWrap: password ? await wrapRootUnderPassword(root, password.keys, accountId) : null,
          recoveryWrap: await wrapRootUnderRecoveryKey(root, sheet, accountId),
          recoveryAuthHash: await deriveRecoveryAuthHash(sheet),
        },
      },
      deviceId: input.deviceId,
      deviceName: input.deviceName,
    },
    server.fetcher,
  );
  // Only a root in effect is remembered: one a week off may be cancelled, and the account's root would then look older.
  if (immediate) await rememberNextRoot(server, accountId, root, {});
  return { executesAt, recoveryKey: sheet, ...(immediate ? { immediate } : {}) };
}

/**
 * Checks the recovery key typed whole on the page: it must open the account's
 * root here, the root the server reports. Then the server is told, so nobody
 * is reminded to look for it for a while. The page decides nothing from that
 * note; neither does any product.
 */
export async function consoleCheckRecoveryKey(api: HttpSyncAdapter, recoveryKey: string, server?: AccountServer): Promise<void> {
  const held = withRoot(await api.consoleKeys());
  if (!held.root.recoveryWrap) throw new Error('This account has no recovery key yet.');
  let root: AccountRoot;
  try {
    root = assertReported(await openRootWithRecoveryKey(held.root.recoveryWrap, recoveryKey, held.accountId), held);
  } catch (error) {
    if (error instanceof DecryptionError) throw new Error('That recovery key does not open this account.');
    throw error;
  }
  // An older root's sheet, its wrap replayed, is not this account's recovery key as this browser knows it.
  if (server) await rememberRoot(server, held.accountId, root);
  await api.recoveryChecked({ rootRecoveryAuthHash: await deriveRecoveryAuthHash(recoveryKey) });
}

/**
 * Makes an account from the page, after the emailed code: a password and a
 * root, and no product's key, since the page has none. Each product joins with
 * a key of its own the first time it signs in (`openProductKey`). Only a
 * password account: without a password, the first product would have nothing
 * but the recovery key to open the root with.
 */
export async function consoleCreateAccount(
  server: AccountServer,
  input: { email: string; code: string; password: string; deviceId: string; deviceName: string; kdf?: AccountKdfParams },
  connect: (session: LoginResponse) => HttpSyncAdapter,
): Promise<{ session: LoginResponse; recoveryKey: string }> {
  const { kdf, keys } = await newPasswordKeys(input.password, input.kdf);
  const accountId = crypto.randomUUID();
  const root = await newAccountRoot();
  const sheet = generateRecoveryKey();
  const session = await register(
    server.baseUrl,
    {
      email: input.email,
      code: input.code,
      authHash: keys.authHash,
      kdf,
      keys: {
        accountId,
        root: {
          publicKey: root.publicKey,
          rootCheck: await deriveRootCheck(root),
          passwordWrap: await wrapRootUnderPassword(root, keys, accountId),
          recoveryWrap: await wrapRootUnderRecoveryKey(root, sheet, accountId),
          recoveryAuthHash: await deriveRecoveryAuthHash(sheet),
        },
      },
      deviceId: input.deviceId,
      deviceName: input.deviceName,
    },
    server.fetcher,
  );
  if (session.account.id !== accountId) throw new Error('The server made the account under another id.');
  const held = withRoot(await connect(session).consoleKeys());
  if (held.accountId !== accountId) throw new Error('The server answered for another account.');
  assertReported(root, held);
  await rememberNextRoot(server, accountId, root, {});
  return { session, recoveryKey: sheet };
}

/**
 * Deletes the account, every product's data on the server with it: with the
 * password, or on an account without one a fresh provider sign-in.
 */
export async function consoleDeleteAccount(api: HttpSyncAdapter, server: AccountServer, proof: ConsoleOwnerProof): Promise<void> {
  await api.deleteAccount(await ownerOnly(server, proof));
}

/** Signs the page in with a passkey. Returns the session; a root the passkey opened is dropped here, since signing in needs none. */
export async function consolePasskeySignIn(
  server: AccountServer,
  touch: PasskeyTouch,
  device: { deviceId: string; deviceName: string },
): Promise<LoginResponse> {
  const { session } = await signInWithPasskey(server, touch, device);
  const { passkey: _dropped, ...login } = session;
  return login;
}

/** The root wrapped under a passkey's PRF answer, checked to open again before it is sent. */
async function unlockFor(root: AccountRoot, accountId: string, credentialId: string, prf: Uint8Array) {
  const rootWrap = await wrapRootUnderPasskey(root, prf, accountId, credentialId);
  if ((await openRootWithPasskey(rootWrap, prf, accountId, credentialId)).publicKey !== root.publicKey) {
    throw new Error('The passkey’s wrap did not open again. Nothing was changed.');
  }
  return { rootWrap, rootCheck: await deriveRootCheck(root) };
}

/**
 * Adds a passkey to the account, with the owner's proof. `make` asks the
 * browser for it (`navigator.credentials.create` with the options given, then
 * `.get` for its PRF answer where creating gave none). When it answers PRF and
 * the account has a root, the root is opened with the proof and wrapped under
 * that answer, so the passkey unlocks too; otherwise it only signs in.
 */
export async function consoleAddPasskey(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: {
    proof: ConsoleProof;
    name: string;
    make: (options: PasskeyCreationOptions) => Promise<{ answer: PasskeyAnswer; prf: Uint8Array | null }>;
  },
): Promise<PasskeyView> {
  const held = await api.consoleKeys();
  // A passkey that only signs in proves the owner but opens nothing, and an
  // account without a root yet (Keyrook Authenticator's alone) has nothing to
  // open: the new passkey then only signs in too.
  const { proof: given } = input;
  const opens =
    held.root !== null &&
    (!('passkey' in given) || (given.passkey.prf !== null && (held.passkeyWraps ?? []).some((entry) => entry.id === given.passkey.answer.id)));
  let opened: { root: AccountRoot; keys: AccountKeys | null } | null = null;
  let proof: OwnerProofFields;
  if (opens) {
    opened = await openRoot(server, held as Held, given);
    proof = await ownerProof(given, opened.keys);
  } else {
    const keys = 'password' in given ? (await passwordKeys(server, given.email, given.password)).keys : null;
    proof = await ownerProof(given, keys);
  }
  const options = await api.passkeyOptions(proof);
  const made = await input.make(options);
  const unlock = opened && made.prf ? await unlockFor(opened.root, held.accountId, made.answer.id, made.prf) : undefined;
  return api.addPasskey({
    challengeId: options.challengeId,
    credential: passkeyCredential(made.answer),
    name: input.name,
    ...(unlock ? { unlock } : {}),
  });
}

/**
 * Lets a passkey already on the account unlock it: after the root it wrapped
 * was replaced, or when it was added before it could. The root is opened with
 * the proof; the passkey's PRF answer, asked for just now, wraps it.
 */
export async function consolePasskeyUnlock(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: { proof: ConsoleProof; passkeyId: string; prf: Uint8Array },
): Promise<PasskeyView> {
  const held = withRoot(await api.consoleKeys());
  const { root } = await openRoot(server, held, input.proof);
  return api.setPasskeyUnlock(input.passkeyId, await unlockFor(root, held.accountId, input.passkeyId, input.prf));
}

/**
 * Gives an account that only Keyrook Authenticator has used its root, so the
 * page can manage its recovery key, passkeys and the rest. Authenticator's key
 * is opened here: on an account with a password, from its wrap under the
 * password; on one without, from Authenticator's old kit with its recovery
 * key, which then wraps the root too, so the account keeps the one recovery
 * key it has. `recoveryKey` on a password account keeps the kit's key as well.
 * The key that opened is sealed back as Authenticator's, and the server checks
 * by its key check that it is.
 */
export async function consoleSetUpRoot(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: { proof: ConsoleProof; recoveryKey?: string },
): Promise<void> {
  const { proof } = input;
  const held = await api.consoleKeys();
  if (held.root) throw new Error('This account already has a root key.');
  await assertNoRootRemembered(server, held.accountId);
  if ('passkey' in proof) throw new Error('Confirm with the password, or the recovery key and a sign-in with Google, GitHub or Apple.');
  let dataKey: CryptoKey;
  let keys: AccountKeys | null = null;
  let recoveryKey: string | null;
  if ('password' in proof) {
    keys = (await passwordKeys(server, proof.email, proof.password)).keys;
    if (!held.protectedKey) throw new Error('Keyrook Authenticator’s key is not under this password yet. Open Keyrook Authenticator once, then try again.');
    try {
      dataKey = await unwrapDataKey(keys.stretchedKey, held.protectedKey);
    } catch (error) {
      if (error instanceof DecryptionError) throw new Error('That password is not correct.');
      throw error;
    }
    recoveryKey = input.recoveryKey ?? null;
  } else {
    recoveryKey = proof.recoveryKey;
    const { wrap } = await api.recoveryWrap({ recoveryAuthHash: await deriveRecoveryAuthHash(recoveryKey) });
    try {
      dataKey = await unwrapRecoveryWrap(wrap, recoveryKey);
    } catch (error) {
      if (error instanceof DecryptionError) throw new Error('That recovery key does not open this account.');
      throw error;
    }
  }
  // A recovery key kept on a password account must open the same key: one that
  // opened something else is not this account's kit.
  if (keys && recoveryKey !== null) {
    const { wrap } = await api.recoveryWrap({ recoveryAuthHash: await deriveRecoveryAuthHash(recoveryKey) });
    const kept = await unwrapRecoveryWrap(wrap, recoveryKey).catch(() => null);
    if (!kept || (await deriveKeyCheck(kept)) !== (await deriveKeyCheck(dataKey))) throw new Error('That recovery key does not open this account.');
  }

  const { accountId } = held;
  const root = await newAccountRoot();
  await api.consoleSetUpRoot({
    publicKey: root.publicKey,
    rootCheck: await deriveRootCheck(root),
    passwordWrap: keys ? await wrapRootUnderPassword(root, keys, accountId) : null,
    recoveryWrap: recoveryKey === null ? null : await wrapRootUnderRecoveryKey(root, recoveryKey, accountId),
    ...(recoveryKey === null ? {} : { recoveryAuthHash: await deriveRecoveryAuthHash(recoveryKey) }),
    box: await sealProductBox(dataKey, root.publicKey, accountId, AUTHENTICATOR),
    pin: await sealRootPin(dataKey, { root: root.publicKey, sheetVerifiedAt: recoveryKey === null ? null : Date.now() }, accountId, AUTHENTICATOR),
    keyCheck: await deriveProductKeyCheck(AUTHENTICATOR, dataKey),
    ...(await ownerProof(proof, keys)),
  });
  // What the server now reports must be the root made here, holding Authenticator's key.
  const after = withRoot(await api.consoleKeys());
  assertReported(root, after);
  const box = after.products.find((entry) => entry.product === AUTHENTICATOR);
  if (!box || (await deriveKeyCheck(await openProductBox(box.box, root, accountId, AUTHENTICATOR))) !== (await deriveKeyCheck(dataKey))) {
    throw new Error('The server reported an account key other than the one that opened.');
  }
  await rememberNextRoot(server, accountId, root, {});
}

/**
 * How the page proves removing a device (`makeDeviceRemovalProof`, in
 * keys/removal.ts): with its product's key opened from the root, by whatever
 * opens the root (`root`); with Keyrook Authenticator's key from its wrap
 * under the password, on an account where the root holds none (`password`);
 * or not at all (`none`) — the page's own sessions, a product whose key the
 * page cannot open, and a device listed without its id by an older server.
 * Without a proof the device is only signed out, and keeps what it holds.
 */
export function consoleRemovalProof(held: ConsoleKeysResponse, device: Pick<DeviceSummary, 'product' | 'deviceId'>): 'root' | 'password' | 'none' {
  const { product } = device;
  if (!device.deviceId) return 'none';
  if (held.root && held.products.some((entry) => entry.product === product && entry.rootGeneration === held.root!.generation)) return 'root';
  if (product === AUTHENTICATOR && held.protectedKey) return 'password';
  return 'none';
}

/**
 * What opens a product's key to prove a removal. It opens keys here and
 * proves nothing to the server, which a session is enough for: so no second
 * step, and on an account without a password the recovery key alone, or a
 * passkey that unlocks.
 */
export type RemovalProof = { email: string; password: string } | { recoveryKey: string } | { passkey: PasskeyTouch };

/**
 * Removes a device from the account, with the proof its product's key makes
 * (`makeDeviceRemovalProof`), opened here with what the person typed or
 * touched and dropped when this returns. The server keeps the proof and
 * cannot make one; the device checks it with its own key. `proof` is needed
 * unless `consoleRemovalProof` says `none`; then the device is only signed
 * out. Answers whether a proof went with it.
 */
export async function consoleRemoveDevice(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: { device: Pick<DeviceSummary, 'id' | 'deviceId' | 'product'>; proof: RemovalProof | null },
): Promise<{ proved: boolean }> {
  const { device, proof } = input;
  const held = await api.consoleKeys();
  const way = consoleRemovalProof(held, device);
  if (way === 'none') {
    await api.revokeDevice(device.id);
    return { proved: false };
  }
  if (!proof) throw new Error('Confirm with the password, or the recovery key and a sign-in with Google, GitHub or Apple.');
  let key: CryptoKey;
  if (way === 'root') {
    const { root } = await opened(() => openRoot(server, held as Held, proof), proof);
    const entry = held.products.find((box) => box.product === device.product && box.rootGeneration === held.root!.generation)!;
    try {
      key = await openProductBox(entry.box, root, held.accountId, entry.product);
    } catch {
      throw new Error(`The key of ${entry.product} does not open with this account’s root. Nothing was changed.`);
    }
  } else {
    if ('passkey' in proof) throw new Error('That passkey does not unlock this account. Confirm with the password instead.');
    if (!('password' in proof)) throw new Error('This account has a password: confirm with it.');
    const { keys } = await passwordKeys(server, proof.email, proof.password);
    key = await opened(() => unwrapDataKey(keys.stretchedKey, held.protectedKey!), proof);
  }
  await api.revokeDevice(
    device.id,
    await makeDeviceRemovalProof(key, { accountId: held.accountId, product: device.product, deviceId: device.deviceId! }),
  );
  return { proved: true };
}

// --- Machines ---------------------------------------------------------------

/** One machine as the page shows it: what the directory and its pin say, never the server alone. */
export interface ConsoleMachine {
  id: string;
  name: string;
  kind: 'enrolled' | 'token';
  /** `ended` is a live machine past its expiry; `removed` one the person removed or stopped. */
  status: 'live' | 'paused' | 'ended' | 'removed';
  createdAt: number;
  expiresAt: number;
  /** Item keys it could hold that still wait for new ones from a Passhold device; zero while it is live. */
  keysWaiting: number;
}

/**
 * Passhold's key, opened from the root, and the agents checked under it.
 * The page keeps no checkpoint: each operation opens the directory afresh,
 * and a directory the server could only replay, not forge, is caught by the
 * server's own compare on the next removal.
 */
async function openPassholdAgents(api: HttpSyncAdapter, server: AccountServer, proof: ConsoleProof | RemovalProof) {
  const held = withRoot(await api.consoleKeys());
  const { root, keys } = await opened(() => openRoot(server, held, proof), proof as RemovalProof);
  const entry = held.products.find((box) => box.product === PASSHOLD && box.rootGeneration === held.root.generation);
  // An account that never used Passhold has no agents to show.
  if (!entry) return null;
  let key: CryptoKey;
  try {
    key = await openProductBox(entry.box, root, held.accountId, PASSHOLD);
  } catch {
    throw new Error('The key of Passhold does not open with this account’s root. Nothing was changed.');
  }
  const passhold: ProductKey = {
    accountId: held.accountId,
    product: PASSHOLD,
    key,
    keyGeneration: entry.keyGeneration,
    root: root.publicKey,
    rootGeneration: held.root.generation,
    sheetVerifiedAt: null,
  };
  const trusted = await openAgents(api, passhold, null);
  return { passhold, trusted, keys };
}

function machinesOf(trusted: TrustedAgents, now = Date.now()): ConsoleMachine[] {
  return trusted.directory.machines.map((entry) => {
    const pin = trusted.pins.get(entry.id)!;
    const view = trusted.machines.get(entry.id)!;
    const status = view.status === 'removed' ? 'removed' : pin.expiresAt <= now ? 'ended' : view.status;
    return { id: entry.id, name: pin.name, kind: pin.kind, status, createdAt: pin.createdAt, expiresAt: pin.expiresAt, keysWaiting: keysWaitingFor(trusted, entry.id, now) };
  });
}

/**
 * Every machine of the account, with its name, opened here with what the
 * person typed or touched, and dropped when this returns. Empty when agents
 * were never turned on. A name whose pin does not match the directory is
 * refused, never shown as some machine's.
 */
export async function consoleListMachines(api: HttpSyncAdapter, server: AccountServer, input: { proof: RemovalProof }): Promise<ConsoleMachine[]> {
  try {
    const opened = await openPassholdAgents(api, server, input.proof);
    return opened ? machinesOf(opened.trusted) : [];
  } catch (error) {
    if (error instanceof DecryptionError && /not turned on/.test(error.message)) return [];
    if (error instanceof DecryptionError) throw new Error('The list of machines does not check out. Nothing is shown.');
    throw error;
  }
}

/**
 * Removes one machine, with fresh proof the person is here: it stops at
 * once, and the keys it could hold wait for a Passhold device to replace
 * them. Answers the list as it is now.
 */
export async function consoleRemoveMachine(api: HttpSyncAdapter, server: AccountServer, input: { machineId: string; proof: ConsoleProof }): Promise<ConsoleMachine[]> {
  const opened = await openPassholdAgents(api, server, input.proof);
  if (!opened) throw new Error('There is no such machine.');
  const { passhold, trusted, keys } = opened;
  const ended = await removeMachine(api, trusted, passhold, input.machineId, await ownerProof(input.proof, keys));
  return machinesOf(await openAgents(api, passhold, ended.checkpoint));
}

/** Stops every machine and every invitation still waiting, with fresh proof. Answers the list as it is now. */
export async function consoleStopAllMachines(api: HttpSyncAdapter, server: AccountServer, input: { proof: ConsoleProof }): Promise<ConsoleMachine[]> {
  const opened = await openPassholdAgents(api, server, input.proof);
  if (!opened) throw new Error('There is no such machine.');
  const { passhold, trusted, keys } = opened;
  const ended = await stopAllMachines(api, trusted, passhold, await ownerProof(input.proof, keys));
  return machinesOf(await openAgents(api, passhold, ended.checkpoint));
}

/** What a key that will not open with what was typed says, in the person's words. */
async function opened<T>(open: () => Promise<T>, proof: RemovalProof): Promise<T> {
  try {
    return await open();
  } catch (error) {
    if (!(error instanceof DecryptionError)) throw error;
    if ('password' in proof) throw new Error('That password is not correct.');
    if ('recoveryKey' in proof) throw new Error('That recovery key does not open this account.');
    throw error;
  }
}

// --- Families ---------------------------------------------------------------
//
// Each opens the root with what the person typed or touched, then the member
// key sealed to it, then what that opens, and drops all of it when it
// returns. Member keys are taken from the roster once its MAC checks out
// under the family key, never from the server's list of members, but for a
// newcomer's, which the join code vouches for. The page pins each family as a
// product does (`OrgPin`), in the browser (`FamilyPinStore`) and on the server
// sealed under a key only the root makes (`sealPagePin`): the family's key is
// taken only from someone pinned with the key its box is from, and nothing is
// sealed to or taken from someone whose key changed, until the two compare a
// code (`familyCompareOf`, `consoleTrustFamilyMember`). The caller's own key
// is held to the pin the same way: another in their box is compared first.

/** Seals `member` to the root and under the key of each product this code knows, for those products' devices. */
async function memberBoxes(held: Held, root: AccountRoot, member: MemberKey, orgId: string) {
  const rootBox = await sealMemberKeyToRoot(member, root.publicKey, orgId, held.accountId);
  const productBoxes = [];
  for (const { product, key } of await knownBoxes(held, root)) {
    productBoxes.push({ product, box: await sealMemberKeyUnderProduct(member, key, orgId, held.accountId, product) });
  }
  return { rootBox, productBoxes };
}

/** What a flow on a family opens: the root, the caller's member key, the family key in use, and the roster checked under it. */
interface OpenedFamily {
  accountId: string;
  held: Held;
  /** The caller's own root, opened with what they typed. */
  root: AccountRoot;
  detail: OrgDetail;
  member: MemberKey;
  orgKey: CryptoKey;
  roster: RosterCheck;
  /** Those whose key is not the one this browser pinned: nothing is sealed to them or taken from them until a code is compared. */
  keyChanged: string[];
  /** What this browser now pins, with the keys of those gone, to take what they sealed before they went. */
  pin: OrgPin;
  /** What the caller's own member key rests on, as a product's family says it (`ProductFamily.ownKey`). */
  ownKey: OwnKeyEvidence | 'before';
}

/** What this browser keeps of each family the page opened: whose key is whose, never a secret. */
export interface FamilyPinStore {
  get(accountId: string, orgId: string): unknown;
  set(accountId: string, orgId: string, pin: OrgPin): void;
}

/** What this browser keeps of an account's roots: public halves and digests, never a secret. */
export interface RootMemory {
  /** Each root the page opened here, in the order it first did. */
  roots: string[];
  /** By root, then product: the head of the chain the page last checked under that root. */
  heads: Record<string, Record<string, { generation: number; value: string }>>;
}

/** Where a browser keeps the page's memory of each account's roots. */
export interface RootMemoryStore {
  get(accountId: string): unknown;
  set(accountId: string, memory: RootMemory): void;
}

/** Where the account lives, and, in a browser, where the page keeps its pins of families and its memory of roots. */
export type ConsoleAt = AccountServer & { familyPins?: FamilyPinStore; rootMemory?: RootMemoryStore };

/**
 * For a caller that names no store, as a script or a test in Node does: the
 * pins in memory while it runs, so a comparison it trusted holds for the
 * flow it stopped, which then seals it into the server's copy.
 */
const pinsInMemory = new Map<string, unknown>();
const IN_MEMORY: FamilyPinStore = {
  get: (accountId, orgId) => pinsInMemory.get(`${accountId}:${orgId}`),
  set: (accountId, orgId, pin) => void pinsInMemory.set(`${accountId}:${orgId}`, pin),
};
const pinsOf = (server: ConsoleAt): FamilyPinStore => server.familyPins ?? IN_MEMORY;

/** Someone to compare a code with before a flow goes on: who, the key the roster lists for them, and the code over it and the caller's. */
export interface FamilyCompare {
  orgId: string;
  accountId: string;
  memberKey: string;
  code: string;
  /**
   * Set when it is the caller's own key this browser has not seen: the one
   * they hold now. The code is compared with `accountId`, pinned here with
   * `memberKey`; on a match, `ownKey` is pinned as the caller's.
   */
  ownKey?: string;
}

/** A flow stopped until the person compares a code with someone in their family: `familyCompare` says with whom. */
export class FamilyCompareError extends Error {
  override readonly name = 'FamilyCompareError';
  constructor(readonly familyCompare: FamilyCompare) {
    super('Someone in your family has a key this browser has not seen. Compare codes with them first.');
  }
}

async function compareFirst(orgId: string, me: { accountId: string; memberKey: string }, them: { accountId: string; memberKey: string }): Promise<FamilyCompareError> {
  return new FamilyCompareError({ orgId, ...them, code: await orgCompareCode(orgId, me, them) });
}

/** The comparison a flow stopped for, when that is why it stopped. */
export function familyCompareOf(error: unknown): FamilyCompare | null {
  return error instanceof FamilyCompareError ? error.familyCompare : null;
}

/** What this browser and the server's sealed copy pinned of a family, each as read, and the two put together. */
interface PinsRead {
  /** Null on a first look. */
  pin: OrgPin | null;
  local: OrgPin | null;
  sealed: OrgPin | null;
}

/** The same pin: one read that already says what is to be kept is not written again. */
function samePin(kept: OrgPin | null, pin: OrgPin): boolean {
  if (!kept || kept.version !== pin.version || kept.generation !== pin.generation) return false;
  const ids = Object.keys(pin.keys);
  const remembered = (each: OrgPin) => JSON.stringify([each.retired ?? [], Object.entries(each.seen ?? {}).sort(), each.own ?? null]);
  return ids.length === Object.keys(kept.keys).length && ids.every((id) => pinnedKey(kept, id) === pin.keys[id]) && remembered(kept) === remembered(pin);
}

/**
 * What this browser and the server's sealed copy pinned of the family, put
 * together: both are the person's own, the browser's kept from the server and
 * the server's made under the root. A copy that does not open, under a root
 * since replaced, is none; one gone from the server is caught by the browser
 * that kept it.
 */
async function pinOf(server: ConsoleAt, accountId: string, root: AccountRoot, detail: OrgDetail): Promise<PinsRead> {
  const orgId = detail.org.id;
  let local: OrgPin | null = null;
  try {
    const kept = pinsOf(server).get(accountId, orgId);
    if (kept != null) local = await orgPinFrom(kept);
  } catch {
    local = null;
  }
  let sealed: OrgPin | null = null;
  if (detail.me.pagePin) {
    try {
      sealed = await openPagePin(root, boxFrom<SealedBox>(detail.me.pagePin), orgId, accountId);
    } catch (error) {
      if (!(error instanceof DecryptionError)) throw error;
    }
  }
  // This browser's word stands where the two differ: what it compared, it keeps.
  return { local, sealed, pin: local && sealed ? mergedOrgPins(sealed, local) : (local ?? sealed) };
}

/**
 * Keeps `pin` in this browser and, sealed, on the server: each copy only
 * where the one `read` is not already it, so opening a family nothing
 * changed in writes nothing.
 */
async function keepPin(
  api: HttpSyncAdapter,
  server: ConsoleAt,
  family: { accountId: string; root: AccountRoot; orgId: string },
  pin: OrgPin,
  read: Pick<PinsRead, 'local' | 'sealed'> = { local: null, sealed: null },
): Promise<void> {
  if (!samePin(read.local, pin)) {
    try {
      pinsOf(server).set(family.accountId, family.orgId, pin);
    } catch {
      // A browser that keeps nothing still has the server's sealed copy.
    }
  }
  if (samePin(read.sealed, pin)) return;
  await api.putOrgPagePin(family.orgId, { box: wire(await sealPagePin(family.root, pin, family.orgId, family.accountId)) });
}

/**
 * After the two screens showed the same code: `compare.memberKey` pinned as
 * theirs in this browser, or `compare.ownKey` as the caller's own, or in
 * memory for a caller that keeps no pins, so the flow that stopped goes on
 * when asked again, and seals it into the server's copy. Only ever on a
 * match the person saw.
 */
export async function consoleTrustFamilyMember(server: ConsoleAt, input: { accountId: string; compare: FamilyCompare }): Promise<void> {
  const { orgId, accountId, memberKey, ownKey } = input.compare;
  const pin = await browserPin(server, input.accountId, orgId);
  // For the caller's own key, the one compared with stays as pinned.
  pinsOf(server).set(input.accountId, orgId, ownKey ? trustedOrgPin(pin, input.accountId, ownKey, input.accountId) : trustedOrgPin(pin, accountId, memberKey, input.accountId));
}

/** What this browser pinned of a family, or null: one unreadable is none, and what comes next starts it again. */
async function browserPin(server: ConsoleAt, accountId: string, orgId: string): Promise<OrgPin | null> {
  try {
    const kept = pinsOf(server).get(accountId, orgId);
    return kept != null ? await orgPinFrom(kept) : null;
  } catch {
    return null;
  }
}

/**
 * The next roster's body: `members`, and the recovery key while recovery is
 * on. One that stopped since the roster was made (`lapseRecovery`) is listed
 * no more, so nobody seals a root to a key someone gone may hold.
 */
function nextBody(family: OpenedFamily, members: RosterMember[]) {
  return { ...family.roster.body, members, recoveryKey: family.detail.recovery.on ? family.roster.body.recoveryKey : null };
}

/** The key the roster lists for `accountId`, or a throw: nothing is sealed to anyone it does not list. */
function rosterKey(roster: RosterCheck, accountId: string): string {
  const line = roster.body.members.find((entry) => entry.accountId === accountId);
  if (!line) throw new Error('The family’s list of members does not name that person. Load the family again.');
  return line.memberKey;
}

/** The key the roster lists for `accountId`, to seal to or take from: not while it is not the one this browser pinned. */
async function memberKeyIn(family: OpenedFamily, accountId: string): Promise<string> {
  const listed = rosterKey(family.roster, accountId);
  if (family.keyChanged.includes(accountId)) {
    throw await compareFirst(family.detail.org.id, { accountId: family.accountId, memberKey: family.member.publicKey }, { accountId, memberKey: listed });
  }
  return listed;
}

/**
 * The caller's member key: from its box under the root; or, when a product
 * replaced the root without holding a box of it, from a product's box the root
 * opens (`toRoot`: the caller seals it to the root again, once it is taken).
 * Whatever opens is checked against the pin and the roster by the caller.
 */
async function memberKeyOf(held: Held, root: AccountRoot, detail: OrgDetail): Promise<{ member: MemberKey; toRoot: boolean }> {
  const orgId = detail.org.id;
  try {
    return { member: await openMemberKeyWithRoot(boxFrom<MemberRootBox>(detail.me.rootBox), root, orgId, held.accountId), toRoot: false };
  } catch (error) {
    if (!(error instanceof DecryptionError)) throw error;
  }
  for (const { product, key } of await knownBoxes(held, root)) {
    const box = detail.me.productBoxes.find((entry) => entry.product === product);
    if (!box) continue;
    try {
      return { member: await openMemberKeyWithProduct(boxFrom<SealedBox>(box.box), key, orgId, held.accountId, product), toRoot: true };
    } catch {
      continue;
    }
  }
  throw new Error('Your key for your family does not open with this account’s root. Nothing was changed.');
}

/**
 * Whether the root's word for the caller's member key in this family checks
 * with `root` and names `memberKey`: `none` with no binding, `other` for one
 * that does not check or names another key.
 */
async function memberKeyBound(root: AccountRoot, accountId: string, detail: OrgDetail, memberKey: string): Promise<'bound' | 'none' | 'other'> {
  const served = detail.me.rootBinding;
  if (!served) return 'none';
  const chain = await chainBack(root, { kind: 'member', accountId, subject: detail.org.id }, statementOf(served), (detail.me.rootChain ?? []).map(statementOf));
  return chain && served.value === memberKey ? 'bound' : 'other';
}

/** Whether the root's word for `memberKey` descends from the caller's own key `pin` names: the person made it again, and no one swapped it. */
async function ownKeySucceeds(root: AccountRoot, accountId: string, detail: OrgDetail, pin: OrgPin | null, memberKey: string): Promise<boolean> {
  const served = detail.me.rootBinding;
  if (!served || served.value !== memberKey || retiredKey(pin, memberKey)) return false;
  return succeeds(root, { kind: 'member', accountId, subject: detail.org.id }, pinnedKey(pin, accountId), statementOf(served), (detail.me.rootChain ?? []).map(statementOf));
}

/** The caller's member key, sealed to the root again where it came from a product's box. */
async function keepMemberKey(api: HttpSyncAdapter, held: Held, root: AccountRoot, orgId: string, found: { member: MemberKey; toRoot: boolean }): Promise<MemberKey> {
  if (found.toRoot) await api.putOrgRootBox(orgId, { box: wire(await sealMemberKeyToRoot(found.member, root.publicKey, orgId, held.accountId)) });
  return found.member;
}

/**
 * `read`: the flow only reads (a code to compare, collections' names). Every
 * other flow writes, and is refused while the caller's own member key rests
 * on the server's word alone.
 */
async function openFamily(api: HttpSyncAdapter, server: ConsoleAt, orgId: string, proof: ConsoleProof, read = false): Promise<OpenedFamily> {
  const held = withRoot(await api.consoleKeys());
  const { root } = await opened(() => openRoot(server, held, proof), proof);
  const detail = await api.org(orgId);
  const { pin: kept, ...pinRead } = await pinOf(server, held.accountId, root, detail);
  let pin = kept;
  const found = await memberKeyOf(held, root, detail);
  const me = { accountId: held.accountId, memberKey: found.member.publicKey };
  // The caller's own key, held to the pin as anyone's is: another one in
  // their box, as after leaving the family and coming back, is taken once
  // they compared a code with someone pinned here, and written nowhere before;
  // or on the root's word that it took the place of the one pinned, as after
  // making it again.
  if (ownKeyChanged(pin, held.accountId, me.memberKey)) {
    if (!(await ownKeySucceeds(root, held.accountId, detail, pin, me.memberKey))) {
      const other = await ownKeyCompare(orgId, pin, me, detail.members);
      throw new FamilyCompareError({ orgId, ...other, ownKey: me.memberKey });
    }
    pin = trustedOrgPin(pin, held.accountId, me.memberKey, held.accountId);
  }
  // Anyone can seal a key to the root's public half: only the root's word, checked here, says the key is the person's.
  // The pin read above is from before this sitting; what it says of the caller's own key counts only for that same key.
  const ownKey = ownKeyEvidence(pin, held.accountId, me.memberKey, found.toRoot ? 'product' : 'root', await memberKeyBound(root, held.accountId, detail, me.memberKey));
  if (ownKey === 'seen' && !read) throw new Error('Your key for this family isn’t confirmed yet. Make it again on the account page, then compare a code with an organiser.');
  // A key from a product's box goes back to the root only once something besides the server vouches for it.
  const member = ownKey === 'seen' ? found.member : await keepMemberKey(api, held, root, orgId, found);
  const box = detail.me.orgKeyBoxes.find((entry) => entry.generation === detail.org.generation);
  if (!box) throw new Error('You do not hold this family’s key yet: an organiser confirms you first.');
  // Who sent it is named in the roster the server sent; the roster is then
  // checked under the key that opened, so a line changed to let the server's
  // key send it fails one or the other. With a pin, only someone pinned with
  // that key, or vouched for by an organiser pinned (`vouch.ts`), is taken at
  // their word: anyone else is compared first.
  const served = (detail.roster.body as { members?: RosterMember[] }).members ?? [];
  const vouched = (members: readonly RosterMember[], subjects: string[]) =>
    vouchedFor({ orgId, me: member, meId: held.accountId, pin, members, vouches: detail.me.vouches, subjects });
  const senderKey = box.senderId === held.accountId ? member.publicKey : served.find((entry) => entry.accountId === box.senderId)?.memberKey;
  if (!senderKey) throw new Error('The family’s list of members does not name who sent you its key.');
  const pinned = pinnedKey(pin, box.senderId) === senderKey && !retiredKey(pin, senderKey);
  if (box.senderId !== held.accountId && pin && !pinned && (await vouched(served, [box.senderId])).length === 0) {
    throw await compareFirst(orgId, me, { accountId: box.senderId, memberKey: senderKey });
  }
  const orgKey = await openOrgKey(boxFrom<AuthBox>(box.box), { recipient: member, recipientId: held.accountId, senderKey, senderId: box.senderId }, orgId, detail.org.generation);
  const roster = await checkRoster(orgKey, orgId, detail.roster, pin);
  if (rosterKey(roster, held.accountId) !== member.publicKey) throw new Error('The family’s list of members names another key for you.');
  if (rosterKey(roster, box.senderId) !== senderKey) throw new Error('The family’s list of members does not name who sent you its key.');
  // The caller's own key was held to the pin above. A key an organiser
  // compared, and said so, is taken as one compared here.
  const compared = await vouched(roster.body.members, roster.changed);
  const handed = detail.me.collectionKeyBoxes.filter((entry) => detail.collections.some((collection) => collection.id === entry.collectionId && entry.generation <= collection.generation));
  const next = pinOwn(nextOrgPin(pin, roster, compared, handed), ownKey === 'before' ? undefined : ownKey);
  await keepPin(api, server, { accountId: held.accountId, root, orgId }, next, pinRead);
  const keyChanged = roster.changed.filter((id) => !compared.includes(id));
  return { accountId: held.accountId, held, root, detail, member, orgKey, roster, keyChanged, pin: next, ownKey };
}

/**
 * A collection's key of the generation in use, as handed to the caller. One
 * from someone gone opens as from the key the pin kept for them, as a
 * product's does; from someone the pin never had, it is not taken.
 */
async function openHeldCollection(family: OpenedFamily, collectionId: string): Promise<(HeldGeneration & { generation: number }) | null> {
  const collection = family.detail.collections.find((entry) => entry.id === collectionId);
  const box = collection && family.detail.me.collectionKeyBoxes.find((entry) => entry.collectionId === collectionId && entry.generation === collection.generation);
  if (!collection || !box) return null;
  const listed = family.roster.body.members.find((line) => line.accountId === box.senderId);
  const senderKey = listed ? await memberKeyIn(family, box.senderId) : collectionSenderKey(family.pin, box.senderId, collectionId, collection.generation);
  if (!senderKey) return null;
  // A write key is taken only from an organiser, or from the caller's own hand.
  const trusted = box.senderId === family.accountId || listed?.role === 'owner';
  const held = await openCollectionGeneration(
    boxFrom<AuthBox>(box.box),
    { recipient: family.member, recipientId: family.accountId, senderKey, senderId: box.senderId },
    { orgId: family.detail.org.id, collectionId, generation: collection.generation },
    trusted,
  );
  if (!held) {
    if (!trusted) return null;
    throw new DecryptionError();
  }
  return { ...held, generation: collection.generation };
}

/** Whether `accountId` is an organiser by the roster, who may always edit. */
const organiserIn = (family: OpenedFamily, accountId: string) => family.roster.body.members.some((line) => line.accountId === accountId && line.role === 'owner');

/**
 * A new collection of `product`, its key sealed from the caller to each of
 * `memberIds`, whose keys come from the roster. With `viewers`, view only is
 * on: a write key, its private half to all but those named, none of whom may
 * be an organiser.
 */
async function createCollectionIn(
  api: HttpSyncAdapter,
  family: OpenedFamily,
  input: { name: string; product: string; memberIds: string[]; viewers?: string[] },
): Promise<OrgDetail> {
  const orgId = family.detail.org.id;
  const collectionId = newId();
  const place = { orgId, collectionId, generation: 1 };
  const holders = [...new Set([family.accountId, ...input.memberIds])];
  const viewers = input.viewers === undefined ? null : [...new Set(input.viewers)];
  if (viewers?.some((id) => !holders.includes(id) || organiserIn(family, id))) throw new Error('An organiser can always edit, and only someone let into a vault can be set to view it.');
  const held: HeldGeneration = { key: await newCollectionKey(), write: viewers ? await newWriteKey() : null };
  const keyBoxes = [];
  for (const accountId of holders) {
    const from = { sender: family.member, senderId: family.accountId, recipientKey: await memberKeyIn(family, accountId), recipientId: accountId };
    keyBoxes.push({ accountId, box: wire(await sealCollectionGeneration(held, from, place, !viewers?.includes(accountId))) });
  }
  const nameBox = wire(await sealCollectionName(held.key, input.name, place));
  return api.createCollection(orgId, {
    id: collectionId,
    product: input.product,
    nameBox,
    holdersBox: wire(await sealCollectionMembers(held, holders, place, viewers ?? [])),
    keyBoxes,
    ...(viewers ? { viewers: viewers.sort() } : {}),
  });
}

/**
 * Makes a family, its maker its organiser: a member key, the family key and
 * the first roster, then its first shared collection, of the first product
 * families share (`familyProducts`), named `collectionName`, in the page's own
 * words. Returns the family as its maker sees it.
 */
export async function consoleCreateFamily(
  api: HttpSyncAdapter,
  server: ConsoleAt,
  input: { name: string; collectionName: string; proof: ConsoleProof },
): Promise<OrgDetail> {
  const held = withRoot(await api.consoleKeys());
  const { root } = await opened(() => openRoot(server, held, input.proof), input.proof);
  const orgId = newId();
  const member = await newMemberKey();
  const { rootBox, productBoxes } = await memberBoxes(held, root, member, orgId);
  const orgKey = await newOrgKey();
  const me = held.accountId;
  const roster = await makeRoster(orgKey, orgId, 1, 1, {
    members: [{ accountId: me, role: 'owner', memberKey: member.publicKey, verified: true, confirmedBy: me, confirmedAt: Date.now() }],
    recoveryKey: null,
  });
  const orgKeyBox = await sealOrgKey(orgKey, { sender: member, senderId: me, recipientKey: member.publicKey, recipientId: me }, orgId, 1);
  const detail = await api.createOrg({
    id: orgId,
    kind: 'family',
    name: input.name,
    member: { key: member.publicKey, rootBox: wire(rootBox), binding: await memberBinding(root, me, orgId, member) },
    roster,
    orgKeyBox: wire(orgKeyBox),
  });
  for (const { product, box } of productBoxes) await api.putOrgProductBox(orgId, product, { box: wire(box) });
  const checked = await checkRoster(orgKey, orgId, roster, null);
  // Made here just now, and bound as it was made.
  const pin = pinOwn(nextOrgPin(null, checked), 'bound');
  await keepPin(api, server, { accountId: me, root, orgId }, pin);
  const family: OpenedFamily = { accountId: me, held, root, detail, member, orgKey, roster: checked, keyChanged: [], pin, ownKey: 'bound' };
  return createCollectionIn(api, family, { name: input.collectionName, product: familyProducts[0]!, memberIds: [] });
}

/** The code each organiser's screen shows the newcomer, made from the newcomer's own key, never from what the server says it is. */
async function joinCodesFor(detail: OrgDetail, accountId: string, member: MemberKey) {
  const codes = [];
  for (const organiser of detail.members.filter((entry) => entry.role === 'owner' && entry.status === 'confirmed')) {
    codes.push({
      organiserId: organiser.accountId,
      name: organiser.name,
      email: organiser.email,
      code: await orgJoinCode({ orgId: detail.org.id, memberId: accountId, memberKey: member.publicKey, organiserId: organiser.accountId, organiserKey: organiser.memberKey }),
    });
  }
  return codes;
}

/**
 * Accepts the invitation to the account's address: a member key, sealed to the
 * root and under each product's key. Returns the family, and the code to
 * compare with each organiser's screen.
 */
export async function consoleAcceptInvite(api: HttpSyncAdapter, server: ConsoleAt, input: { orgId: string; proof: ConsoleProof }) {
  const held = withRoot(await api.consoleKeys());
  const { root } = await opened(() => openRoot(server, held, input.proof), input.proof);
  const member = await newMemberKey();
  const { rootBox, productBoxes } = await memberBoxes(held, root, member, input.orgId);
  await api.acceptOrgInvite(input.orgId, { member: { key: member.publicKey, rootBox: wire(rootBox), binding: await memberBinding(root, held.accountId, input.orgId, member) } });
  for (const { product, box } of productBoxes) await api.putOrgProductBox(input.orgId, product, { box: wire(box) });
  // Back in a family this browser pinned before: the key made here just now is theirs.
  const kept = await browserPin(server, held.accountId, input.orgId);
  if (kept && pinnedKey(kept, held.accountId) !== member.publicKey) pinsOf(server).set(held.accountId, input.orgId, trustedOrgPin(kept, held.accountId, member.publicKey, held.accountId));
  const detail = await api.org(input.orgId);
  return { detail, codes: await joinCodesFor(detail, held.accountId, member) };
}

/** The codes again, on a later visit: from the member key opened with the root, so the server cannot change what they are made of. */
export async function consoleJoinCodes(api: HttpSyncAdapter, server: ConsoleAt, input: { orgId: string; proof: ConsoleProof }) {
  const held = withRoot(await api.consoleKeys());
  const { root } = await opened(() => openRoot(server, held, input.proof), input.proof);
  const detail = await api.org(input.orgId);
  const found = await memberKeyOf(held, root, detail);
  // Sealed to the root again only on evidence besides the server's word, as when a family opens.
  const { pin } = await pinOf(server, held.accountId, root, detail);
  const ownKey = ownKeyEvidence(pin, held.accountId, found.member.publicKey, found.toRoot ? 'product' : 'root', await memberKeyBound(root, held.accountId, detail, found.member.publicKey));
  return joinCodesFor(detail, held.accountId, ownKey === 'seen' ? found.member : await keepMemberKey(api, held, root, input.orgId, found));
}

/** The code to compare with each organiser's screen. */
type JoinCodes = Awaited<ReturnType<typeof joinCodesFor>>;

/**
 * The caller's member key in this family made again: a new key, sealed to
 * the root and under each app's key the page vouches for, bound as it is made
 * with the key it replaces as previous, one generation up. Whoever held the
 * old key may hold all that was sealed to it, so the family takes it as gone.
 *
 * Someone waiting, or confirmed and not an organiser, waits for an organiser
 * to compare a code with them again: the codes returned are for each
 * organiser's screen, as after accepting. An organiser makes the family's
 * next key with it, sealed to everyone the pin has, and the next key of each
 * collection they hold; each collection key they held, or gave someone, is
 * sealed again from the new key, for what is still under it. The others
 * compare a code with them when they next open the family, and no codes are
 * returned. Returns the family as it is after.
 */
export async function consoleMakeMemberKeyAgain(
  api: HttpSyncAdapter,
  server: ConsoleAt,
  input: { orgId: string; proof: ConsoleProof },
): Promise<{ detail: OrgDetail; codes: JoinCodes }> {
  const { orgId } = input;
  const before = await api.org(orgId);
  if (before.me.status === 'confirmed' && before.me.role === 'owner') return makeOrganiserKeyAgain(api, server, input);
  const held = withRoot(await api.consoleKeys());
  const { root } = await opened(() => openRoot(server, held, input.proof), input.proof);
  const member = await newMemberKey();
  const after = await api.replaceMemberKey(orgId, await freshMember(held, root, before, member));
  // Made here just now, and bound as it was made.
  const kept = await browserPin(server, held.accountId, orgId);
  if (kept) pinsOf(server).set(held.accountId, orgId, pinOwn(trustedOrgPin(kept, held.accountId, member.publicKey, held.accountId), 'bound'));
  return { detail: after, codes: await joinCodesFor(after, held.accountId, member) };
}

/** A new member key's part of the request: sealed to the root and under each app's key the page vouches for, bound one generation past the key it replaces. */
async function freshMember(held: Held, root: AccountRoot, detail: OrgDetail, member: MemberKey): Promise<Omit<ReplaceMemberKeyRequest, 'rotation'>> {
  const orgId = detail.org.id;
  const accountId = held.accountId;
  // The key it replaces, as the family holds it: the first of its line while the root never said a word for it.
  const previous = detail.members.find((entry) => entry.accountId === accountId)?.memberKey;
  if (!previous) throw new Error('The family’s list of members does not name that person. Load the family again.');
  const bound = detail.me.rootBinding && (await memberKeyBound(root, accountId, detail, previous)) === 'bound' ? detail.me.rootBinding.generation : 1;
  const { rootBox, productBoxes } = await memberBoxes(held, root, member, orgId);
  return {
    member: { key: member.publicKey, rootBox: wire(rootBox), binding: await memberBinding(root, accountId, orgId, member, { generation: bound, value: previous }) },
    productBoxes: productBoxes.map(({ product, box }) => ({ product, box: wire(box) })),
  };
}

/** A collection key of any generation the caller holds, as a product opens one: as from the key pinned for whoever sent it. */
async function openHeldGeneration(family: OpenedFamily, box: OrgDetail['me']['collectionKeyBoxes'][number]): Promise<HeldGeneration | null> {
  const self = box.senderId === family.accountId;
  const senderKey = self ? family.member.publicKey : collectionSenderKey(family.pin, box.senderId, box.collectionId, box.generation);
  if (!senderKey) return null;
  return openCollectionGeneration(
    boxFrom<AuthBox>(box.box),
    { recipient: family.member, recipientId: family.accountId, senderKey, senderId: box.senderId },
    { orgId: family.detail.org.id, collectionId: box.collectionId, generation: box.generation },
    self || organiserIn(family, box.senderId),
  );
}

/** An organiser's member key made again, with the family's next keys (`consoleMakeMemberKeyAgain`). */
async function makeOrganiserKeyAgain(api: HttpSyncAdapter, server: ConsoleAt, input: { orgId: string; proof: ConsoleProof }): Promise<{ detail: OrgDetail; codes: JoinCodes }> {
  // Opened to read: a key the page cannot vouch for is told apart here, not refused as for any write.
  const family = await openFamily(api, server, input.orgId, input.proof, true);
  // The new key carries the family's keys on the old one's word.
  if (family.ownKey === 'seen') {
    throw new Error('Your key for this family isn’t confirmed in this browser, and your new key would carry the family’s keys from it. Make it again where you opened the family before. Nothing was changed.');
  }
  const { detail, roster, accountId } = family;
  const orgId = detail.org.id;
  const member = await newMemberKey();
  const fresh = await freshMember(family.held, family.root, detail, member);
  const confirmed = new Set(detail.members.filter((entry) => entry.status === 'confirmed').map((entry) => entry.accountId));
  // Someone the server counts in but the roster never listed gets no key.
  for (const id of confirmed) rosterKey(roster, id);
  const staying = roster.body.members.filter((line) => confirmed.has(line.accountId)).map((line) => (line.accountId === accountId ? { ...line, memberKey: member.publicKey } : line));
  const generation = roster.generation + 1;
  const orgKey = await newOrgKey();
  // The recovery key this organiser holds was sealed to the old key: it ends with it.
  const next = await makeRoster(orgKey, orgId, generation, roster.version + 1, { ...nextBody(family, staying), ...(detail.recovery.keyBox ? { recoveryKey: null } : {}) });
  const orgKeyBoxes = [];
  for (const line of staying) {
    const recipientKey = line.accountId === accountId ? member.publicKey : await memberKeyIn(family, line.accountId);
    orgKeyBoxes.push({ accountId: line.accountId, box: wire(await sealOrgKey(orgKey, { sender: member, senderId: accountId, recipientKey, recipientId: line.accountId }, orgId, generation)) });
  }
  // The next key of each collection held, to those its sealed list names still in the family; one with no list that opens waits for anyone else who holds it.
  const collections: RotateOrgRequest['collections'] = [];
  const viewing = new Map<string, string[]>();
  for (const collection of detail.collections) {
    const current = await openHeldCollection(family, collection.id);
    if (!current) continue;
    const members = await openCollectionMembersOf(current, orgId, collection);
    const holders = members?.holders.filter((id) => confirmed.has(id)) ?? [];
    if (!holders.includes(accountId)) continue;
    const viewers = current.write ? members!.viewers.filter((id) => holders.includes(id)) : null;
    viewing.set(collection.id, viewers ?? []);
    collections.push(await nextGeneration(family, collection, current, holders, viewers, member));
  }
  // Every collection key held, of each generation, sealed again to the new key, and each given someone sealed again from it: what is still under an older key stays open to whoever held it.
  const held = new Map<string, HeldGeneration>();
  const kept = [];
  const self = { sender: member, senderId: accountId, recipientKey: member.publicKey, recipientId: accountId };
  for (const box of detail.me.collectionKeyBoxes) {
    const collection = detail.collections.find((entry) => entry.id === box.collectionId);
    if (!collection || box.generation > collection.generation) continue;
    const opened = await openHeldGeneration(family, box);
    if (!opened) continue;
    held.set(`${box.collectionId}:${box.generation}`, opened);
    const place = { orgId, collectionId: box.collectionId, generation: box.generation };
    kept.push({ collectionId: box.collectionId, generation: box.generation, box: wire(await sealCollectionGeneration(opened, self, place, opened.write?.sign != null)) });
  }
  const resent = [];
  for (const sent of detail.me.sentCollectionKeys ?? []) {
    const opened = held.get(`${sent.collectionId}:${sent.generation}`);
    if (!opened) throw new Error('A collection key you gave someone does not open here, so it cannot be given again from your new key. Nothing was changed.');
    const collection = detail.collections.find((entry) => entry.id === sent.collectionId);
    // Who may edit is known for the generation in use alone, from its signed list: an older one goes to view, but to an organiser.
    const editor = organiserIn(family, sent.accountId) || (sent.generation === collection?.generation && !(viewing.get(sent.collectionId) ?? []).includes(sent.accountId));
    const place = { orgId, collectionId: sent.collectionId, generation: sent.generation };
    const to = { sender: member, senderId: accountId, recipientKey: await memberKeyIn(family, sent.accountId), recipientId: sent.accountId };
    resent.push({ ...sent, box: wire(await sealCollectionGeneration(opened, to, place, editor && opened.write?.sign != null)) });
  }
  const after = await api.replaceMemberKey(orgId, { ...fresh, rotation: { generation, roster: next, orgKeyBoxes, collections, kept, resent } });
  // Made here just now, and bound as it was made: the pin names it, and the old one as ended.
  const mine = trustedOrgPin(family.pin, accountId, member.publicKey, accountId);
  const pin = pinOwn(nextOrgPin(mine, await checkRoster(orgKey, orgId, next, mine)), 'bound');
  await keepPin(api, server, { accountId, root: family.root, orgId }, pin);
  return { detail: after, codes: [] };
}

/** What the organiser said after comparing the codes on the two screens. */
export type JoinComparison = 'match' | 'without-comparing' | 'cancel';

/**
 * Confirms someone waiting: the code from the organiser's own member key and
 * the newcomer's, handed to `compare` to show while the two screens are
 * compared; on a match, or on confirming without comparing, which the roster
 * marks unverified, the family key and the key of each collection the
 * organiser holds (or of `collectionIds`) go to them. On a match, everyone
 * in the family is told so in the organiser's word (`vouch.ts`), and their
 * devices take the key without comparing it again. Null when cancelled,
 * with nothing sent.
 */
export async function consoleConfirmMember(
  api: HttpSyncAdapter,
  server: ConsoleAt,
  input: {
    orgId: string;
    accountId: string;
    proof: ConsoleProof;
    compare: (code: string) => Promise<JoinComparison>;
    collectionIds?: string[];
    /** Of the collections with view only on, those the newcomer may only view. */
    viewOnlyIn?: string[];
  },
): Promise<OrgDetail | null> {
  const family = await openFamily(api, server, input.orgId, input.proof);
  const { detail, member, orgKey, roster } = family;
  const newcomer = detail.members.find((entry) => entry.accountId === input.accountId && entry.status === 'accepted');
  if (!newcomer) throw new Error('That person is not waiting to be confirmed.');
  const code = await orgJoinCode({ orgId: input.orgId, memberId: newcomer.accountId, memberKey: newcomer.memberKey, organiserId: family.accountId, organiserKey: member.publicKey });
  const answer = await input.compare(code);
  if (answer === 'cancel') return null;

  const line: RosterMember = {
    accountId: newcomer.accountId,
    role: newcomer.role,
    memberKey: newcomer.memberKey,
    verified: answer === 'match',
    confirmedBy: family.accountId,
    confirmedAt: Date.now(),
  };
  const next = await makeRoster(orgKey, input.orgId, roster.generation, roster.version + 1, nextBody(family, [...roster.body.members, line]));
  const from = { sender: member, senderId: family.accountId, recipientKey: newcomer.memberKey, recipientId: newcomer.accountId };
  const collectionKeyBoxes = [];
  for (const collection of detail.collections) {
    if (input.collectionIds && !input.collectionIds.includes(collection.id)) continue;
    // Its key in use reaches nobody new, and the server refuses it: that holds up this one collection, not the person.
    if (collection.rotationDue) continue;
    const held = await openHeldCollection(family, collection.id);
    if (!held) continue;
    const place = { orgId: input.orgId, collectionId: collection.id, generation: held.generation };
    const members = await openCollectionMembersOf(held, input.orgId, collection);
    // Where view only is on, nobody is let in without a signed list to add them to.
    if (held.write && !members) continue;
    const viewer = held.write !== null && newcomer.role !== 'owner' && (input.viewOnlyIn ?? []).includes(collection.id);
    collectionKeyBoxes.push({
      collectionId: collection.id,
      generation: held.generation,
      box: wire(await sealCollectionGeneration(held, from, place, !viewer)),
      ...(members
        ? { holdersBox: wire(await sealCollectionMembers(held, [...members.holders, newcomer.accountId], place, viewer ? [...members.viewers, newcomer.accountId] : members.viewers)) }
        : {}),
      ...(viewer ? { viewer: true } : {}),
    });
  }
  // Invited as an organiser: the recovery key in use too, or they could not help.
  const recoveryKeyBox =
    newcomer.role === 'owner' && detail.recovery.on
      ? wire(await sealOrgRecoveryKey(await openRecoveryKeyOf(family), from, input.orgId, detail.recovery.generation))
      : undefined;
  const vouches = answer === 'match' ? await wordsFor(family, newcomer) : [];
  const confirmed = await api.confirmOrgMember(input.orgId, newcomer.accountId, {
    verified: line.verified,
    roster: next,
    orgKeyBox: wire(await sealOrgKey(orgKey, from, input.orgId, roster.generation)),
    collectionKeyBoxes,
    ...(recoveryKeyBox ? { recoveryKeyBox } : {}),
    ...(vouches.length > 0 ? { vouches } : {}),
  });
  await keepConfirmedKey(api, server, family, newcomer);
  return confirmed;
}

/**
 * The organiser's word that `compared`'s key is theirs, to everyone this
 * browser can seal to, the organiser's own apps too, so someone back with a
 * new key is not compared again on every device.
 */
async function wordsFor(family: OpenedFamily, compared: { accountId: string; memberKey: string }): Promise<{ accountId: string; tag: string }[]> {
  const vouches = [];
  for (const entry of family.roster.body.members) {
    if (entry.accountId === compared.accountId || family.keyChanged.includes(entry.accountId)) continue;
    const fields = { orgId: family.detail.org.id, memberId: compared.accountId, memberKey: compared.memberKey, organiserId: family.accountId, recipientId: entry.accountId };
    vouches.push({ accountId: entry.accountId, tag: await vouchFor(family.member, entry.memberKey, fields) });
  }
  return vouches;
}

/** This browser takes the key it confirmed where it pinned another, for someone coming back. */
async function keepConfirmedKey(api: HttpSyncAdapter, server: ConsoleAt, family: OpenedFamily, member: { accountId: string; memberKey: string }): Promise<void> {
  const kept = pinnedKey(family.pin, member.accountId);
  if (kept === undefined || kept === member.memberKey) return;
  await keepPin(api, server, { accountId: family.accountId, root: family.root, orgId: family.detail.org.id }, trustedOrgPin(family.pin, member.accountId, member.memberKey, family.accountId));
}

/**
 * Compares the code of someone confirmed without it: the code from the
 * organiser's own member key and the one the roster lists, handed to
 * `compare`; on a match the roster marks them verified, and everyone is told
 * in the organiser's word, as a match when joining does. Null when cancelled,
 * with nothing sent.
 */
export async function consoleVerifyMember(
  api: HttpSyncAdapter,
  server: ConsoleAt,
  input: { orgId: string; accountId: string; proof: ConsoleProof; compare: (code: string) => Promise<RecoveryComparison> },
): Promise<OrgDetail | null> {
  const family = await openFamily(api, server, input.orgId, input.proof);
  assertOrganiser(family);
  const { member, orgKey, roster } = family;
  const memberKey = rosterKey(roster, input.accountId);
  const code = await orgJoinCode({ orgId: input.orgId, memberId: input.accountId, memberKey, organiserId: family.accountId, organiserKey: member.publicKey });
  if ((await input.compare(code)) !== 'match') return null;
  const members = roster.body.members.map((line) => (line.accountId === input.accountId ? { ...line, verified: true } : line));
  const next = await makeRoster(orgKey, input.orgId, roster.generation, roster.version + 1, nextBody(family, members));
  const compared = { accountId: input.accountId, memberKey };
  const done = await api.verifyOrgMember(input.orgId, input.accountId, { roster: next, vouches: await wordsFor(family, compared) });
  await keepConfirmedKey(api, server, family, compared);
  return done;
}

/**
 * After someone went: the next family key to everyone left, from the
 * roster's keys; the roster without whoever went; and the next key of each
 * marked collection the organiser holds, to those still in it, its name
 * sealed again under it. A marked collection the organiser does not hold
 * stays marked, for one who does. Old records are sealed again under the new
 * keys by the products, which read them; the page reads none. After the
 * family's key went already, each marked collection the caller holds, an
 * organiser or not.
 */
export async function consoleRotateFamily(api: HttpSyncAdapter, server: ConsoleAt, input: { orgId: string; proof: ConsoleProof }): Promise<OrgDetail> {
  return rotateFamily(api, server, input, false);
}

/**
 * In a family a start over left with no organiser: the caller takes the
 * place, with the next keys, as `consoleRotateFamily` makes them, and a
 * roster that names them an organiser. The server lets only the first of
 * those confirmed through.
 */
export async function consoleTakeOverFamily(api: HttpSyncAdapter, server: ConsoleAt, input: { orgId: string; proof: ConsoleProof }): Promise<OrgDetail> {
  return rotateFamily(api, server, input, true);
}

async function rotateFamily(api: HttpSyncAdapter, server: ConsoleAt, input: { orgId: string; proof: ConsoleProof }, takeOver: boolean): Promise<OrgDetail> {
  const family = await openFamily(api, server, input.orgId, input.proof);
  const { detail, member, roster } = family;
  if (!detail.org.rotationDue) return takeOver ? detail : rotateMarkedCollections(api, family);
  // The family's key is an organiser's, or an heir's, to change.
  if (!takeOver && detail.me.role !== 'owner') return detail;
  const confirmed = new Set(detail.members.filter((entry) => entry.status === 'confirmed').map((entry) => entry.accountId));
  // Someone the server counts in but the roster never listed gets no key.
  for (const accountId of confirmed) rosterKey(roster, accountId);
  const staying = roster.body.members
    .filter((line) => confirmed.has(line.accountId))
    .map((line) => (takeOver && line.accountId === family.accountId ? { ...line, role: 'owner' as const } : line));
  const generation = roster.generation + 1;
  const orgKey = await newOrgKey();
  const next = await makeRoster(orgKey, input.orgId, generation, roster.version + 1, nextBody(family, staying));
  const orgKeyBoxes = [];
  for (const line of staying) {
    const from = { sender: member, senderId: family.accountId, recipientKey: await memberKeyIn(family, line.accountId), recipientId: line.accountId };
    orgKeyBoxes.push({ accountId: line.accountId, box: wire(await sealOrgKey(orgKey, from, input.orgId, generation)) });
  }
  return api.rotateOrg(input.orgId, { generation, roster: next, orgKeyBoxes, collections: await nextCollectionKeys(family) });
}

/**
 * The next key of each marked collection the caller holds, to those its
 * sealed list names who are still in the family, never to whoever the
 * server's list adds; its name and that list sealed again under it. One with
 * no list that opens stays marked.
 */
async function nextCollectionKeys(family: OpenedFamily): Promise<RotateOrgRequest['collections']> {
  const orgId = family.detail.org.id;
  const confirmed = new Set(family.detail.members.filter((entry) => entry.status === 'confirmed').map((entry) => entry.accountId));
  const collections = [];
  const organiser = organiserIn(family, family.accountId);
  for (const collection of family.detail.collections) {
    if (!collection.rotationDue) continue;
    const held = await openHeldCollection(family, collection.id);
    if (!held) continue;
    // A view only collection's next write key comes from an organiser alone: nobody else's would be taken.
    if (held.write && !organiser) continue;
    const members = await openCollectionMembersOf(held, orgId, collection);
    const holders = members?.holders.filter((accountId) => confirmed.has(accountId)) ?? [];
    if (holders.length === 0) continue;
    const viewers = held.write ? members!.viewers.filter((accountId) => holders.includes(accountId)) : null;
    collections.push(await nextGeneration(family, collection, held, holders, viewers));
  }
  return collections;
}

/**
 * Each marked collection the caller holds, organiser or not, after the
 * family's key went with someone who did not hold these: an app's new keys
 * (`rotateFamilyKeys`) leave another app's collections marked, and this is
 * where they get theirs if that app never comes. Each goes to exactly those
 * holding it, as the server holds anyone but an organiser to.
 */
async function rotateMarkedCollections(api: HttpSyncAdapter, family: OpenedFamily): Promise<OrgDetail> {
  let detail = family.detail;
  for (const { collectionId, ...next } of await nextCollectionKeys(family)) detail = await api.rotateCollection(detail.org.id, collectionId, next);
  return detail;
}

/**
 * The next generation of a collection, from the caller to each of `holders`:
 * a new key, its name sealed again, who holds it, and where `viewers` is
 * given, a new write key, its private half to all but them.
 */
async function nextGeneration(
  family: OpenedFamily,
  collection: OrgCollection,
  held: HeldGeneration & { generation: number },
  holders: string[],
  viewers: string[] | null,
  sender: MemberKey = family.member,
): Promise<RotateOrgRequest['collections'][number]> {
  const orgId = family.detail.org.id;
  const name = await openCollectionName(held.key, boxFrom<SealedBox>(collection.nameBox), { orgId, collectionId: collection.id, generation: held.generation });
  const place = { orgId, collectionId: collection.id, generation: held.generation + 1 };
  const next: HeldGeneration = { key: await newCollectionKey(), write: viewers ? await newWriteKey() : null };
  const keyBoxes = [];
  for (const accountId of holders) {
    const recipientKey = accountId === family.accountId ? sender.publicKey : await memberKeyIn(family, accountId);
    const from = { sender, senderId: family.accountId, recipientKey, recipientId: accountId };
    keyBoxes.push({ accountId, box: wire(await sealCollectionGeneration(next, from, place, !viewers?.includes(accountId))) });
  }
  return {
    collectionId: collection.id,
    generation: place.generation,
    nameBox: wire(await sealCollectionName(next.key, name, place)),
    holdersBox: wire(await sealCollectionMembers(next, holders, place, viewers ?? [])),
    keyBoxes,
    ...(viewers ? { viewers: [...viewers].sort() } : {}),
  };
}

/**
 * The view only vaults whose keys in use came to someone from another
 * organiser, given their next keys from this one: the same people, the same
 * viewers. Done before that organiser steps down, whose boxes would be taken
 * no more after. Returns the family as it is after.
 */
export async function consoleRenewViewOnlyVaults(api: HttpSyncAdapter, server: ConsoleAt, input: { orgId: string; proof: ConsoleProof }): Promise<OrgDetail> {
  const family = await openFamily(api, server, input.orgId, input.proof);
  if (!organiserIn(family, family.accountId)) throw new Error('Only an organiser of this family can do that.');
  const confirmed = new Set(family.detail.members.filter((entry) => entry.status === 'confirmed').map((entry) => entry.accountId));
  let detail = family.detail;
  for (const collection of family.detail.collections) {
    if (!collection.viewOnly || collection.rotationDue) continue;
    const held = await openHeldCollection(family, collection.id);
    if (!held?.write) continue;
    const members = await openCollectionMembersOf(held, input.orgId, collection);
    if (!members) continue;
    const holders = members.holders.filter((id) => confirmed.has(id));
    const { collectionId, ...next } = await nextGeneration(family, collection, held, holders, members.viewers.filter((id) => holders.includes(id)));
    detail = await api.rotateCollection(input.orgId, collectionId, next);
  }
  return detail;
}

/**
 * An organiser lets someone in a collection edit it, or only view it.
 *
 * - **To edit:** an access box of the key in use with the write key's private
 *   half, and who holds it again, them no longer a viewer. Nothing changes
 *   for anyone else.
 * - **To view only:** the next generation, as letting someone out is: a new
 *   key and a new write key to everyone in it, the private half to all but
 *   them and those viewing already. What they wrote before stays, readable
 *   under the generation it was written in. The first viewer turns view only
 *   on, and it stays on.
 *
 * An organiser may always edit, and is never made a viewer. Returns the
 * family as it is after, unchanged where there was nothing to do.
 */
export async function consoleSetCollectionAccess(
  api: HttpSyncAdapter,
  server: ConsoleAt,
  input: { orgId: string; collectionId: string; accountId: string; access: 'view' | 'edit'; proof: ConsoleProof },
): Promise<OrgDetail> {
  const family = await openFamily(api, server, input.orgId, input.proof);
  if (!organiserIn(family, family.accountId)) throw new Error('Only an organiser of this family can do that.');
  const collection = family.detail.collections.find((entry) => entry.id === input.collectionId);
  if (!collection) throw new Error('There is no such collection in this family.');
  if (collection.rotationDue) throw new Error('Someone who held this collection’s key is gone, and it must be changed first. Load the family again.');
  const held = await openHeldCollection(family, collection.id);
  if (!held) throw new Error('You do not hold this vault’s key.');
  const members = await openCollectionMembersOf(held, input.orgId, collection);
  if (!members) throw new Error('This vault’s list of who is in it does not open. Load the family again.');
  if (!members.holders.includes(input.accountId)) throw new Error('They are not in this vault.');
  const viewing = held.write ? members.viewers : [];
  if (input.access === 'edit') {
    if (!held.write || !viewing.includes(input.accountId)) return family.detail;
    const place = { orgId: input.orgId, collectionId: collection.id, generation: held.generation };
    const from = { sender: family.member, senderId: family.accountId, recipientKey: await memberKeyIn(family, input.accountId), recipientId: input.accountId };
    return api.collectionEditor(input.orgId, collection.id, input.accountId, {
      generation: held.generation,
      box: wire(await sealCollectionGeneration(held, from, place, true)),
      holdersBox: wire(await sealCollectionMembers(held, members.holders, place, viewing.filter((id) => id !== input.accountId))),
    });
  }
  if (organiserIn(family, input.accountId)) throw new Error('An organiser can always edit, and only someone let into a vault can be set to view it.');
  if (held.write && viewing.includes(input.accountId)) return family.detail;
  const confirmed = new Set(family.detail.members.filter((entry) => entry.status === 'confirmed').map((entry) => entry.accountId));
  const holders = members.holders.filter((id) => confirmed.has(id));
  const { collectionId, ...next } = await nextGeneration(family, collection, held, holders, [...viewing.filter((id) => holders.includes(id)), input.accountId]);
  return api.rotateCollection(input.orgId, collectionId, next);
}

/**
 * Removes someone, and gives everyone left new keys at once: what they could
 * open stays theirs, what comes after does not. Someone never confirmed held
 * no key, and nothing is rotated.
 */
export async function consoleRemoveFamilyMember(
  api: HttpSyncAdapter,
  server: ConsoleAt,
  input: { orgId: string; accountId: string; proof: ConsoleProof },
): Promise<OrgDetail> {
  await api.removeOrgMember(input.orgId, input.accountId);
  return consoleRotateFamily(api, server, { orgId: input.orgId, proof: input.proof });
}

/**
 * Deletes the family, with all it shares, for everyone: the owner's proof
 * only, as deleting the account asks, since it opens nothing.
 */
export async function consoleDeleteFamily(api: HttpSyncAdapter, server: ConsoleAt, input: { orgId: string; proof: ConsoleProof | ConsoleOwnerProof }): Promise<void> {
  await api.deleteOrg(input.orgId, await ownerOnly(server, input.proof as ConsoleOwnerProof));
}

/**
 * Seals the person's member key under the key of each app the root opens,
 * where that app has no box of it, or one that opens to another key: an app
 * that came to the account after the person joined, on a device that cannot
 * open the root itself (no password, no passkey there). Returns the apps
 * given it.
 */
export async function consoleFamilyKeyToApps(api: HttpSyncAdapter, server: ConsoleAt, input: { orgId: string; proof: ConsoleProof }): Promise<string[]> {
  const family = await openFamily(api, server, input.orgId, input.proof);
  const { accountId, member } = family;
  const given: string[] = [];
  for (const { product, key } of await knownBoxes(family.held, family.root)) {
    const box = family.detail.me.productBoxes.find((entry) => entry.product === product);
    const holds = box && (await openMemberKeyWithProduct(boxFrom<SealedBox>(box.box), key, input.orgId, accountId, product).catch(() => null));
    if (holds?.publicKey === member.publicKey) continue;
    await api.putOrgProductBox(input.orgId, product, { box: wire(await sealMemberKeyUnderProduct(member, key, input.orgId, accountId, product)) });
    given.push(product);
  }
  return given;
}

/**
 * The code to compare with someone in the family whose app, or this page,
 * asks for it (`openFamily`'s `compare`, a key that changed): from the
 * person's own member key and the one the roster lists for them, as their
 * app makes it. On a match, `consoleTrustFamilyMember` pins that key here.
 */
export async function consoleFamilyCompareCode(
  api: HttpSyncAdapter,
  server: ConsoleAt,
  input: { orgId: string; accountId: string; proof: ConsoleProof },
): Promise<FamilyCompare> {
  const family = await openFamily(api, server, input.orgId, input.proof, true);
  const memberKey = rosterKey(family.roster, input.accountId);
  const code = await orgCompareCode(input.orgId, { accountId: family.accountId, memberKey: family.member.publicKey }, { accountId: input.accountId, memberKey });
  return { orgId: input.orgId, accountId: input.accountId, memberKey, code };
}

/** Makes a confirmed member an organiser, or steps the caller down: the roster says who is which, one version up. */
export async function consoleSetFamilyRole(
  api: HttpSyncAdapter,
  server: ConsoleAt,
  input: { orgId: string; accountId: string; role: OrgRole; proof: ConsoleProof },
): Promise<OrgDetail> {
  const family = await openFamily(api, server, input.orgId, input.proof);
  const { roster, orgKey } = family;
  const recipientKey = await memberKeyIn(family, input.accountId);
  const members = roster.body.members.map((line) => (line.accountId === input.accountId ? { ...line, role: input.role } : line));
  // One stepping down who held the recovery key ends it: the server stops it, and the roster lists it no more.
  const stopsRecovery = input.role === 'member' && family.detail.recovery.keyBox != null;
  const body = stopsRecovery ? { ...nextBody(family, members), recoveryKey: null } : nextBody(family, members);
  const next = await makeRoster(orgKey, input.orgId, roster.generation, roster.version + 1, body);
  // A new organiser gets the recovery key in use, from the one naming them, or could not help.
  const recoveryKeyBox =
    input.role === 'owner' && family.detail.recovery.on
      ? wire(
          await sealOrgRecoveryKey(
            await openRecoveryKeyOf(family),
            { sender: family.member, senderId: family.accountId, recipientKey, recipientId: input.accountId },
            input.orgId,
            family.detail.recovery.generation,
          ),
        )
      : undefined;
  return api.setOrgRole(input.orgId, input.accountId, { role: input.role, roster: next, ...(recoveryKeyBox ? { recoveryKeyBox } : {}) });
}

/** A new shared collection of `product`, for the organiser and `memberIds`, named in the person's words. */
export async function consoleCreateCollection(
  api: HttpSyncAdapter,
  server: ConsoleAt,
  input: { orgId: string; name: string; product: string; memberIds: string[]; proof: ConsoleProof; viewers?: string[] },
): Promise<OrgDetail> {
  return createCollectionIn(api, await openFamily(api, server, input.orgId, input.proof), input);
}

/** The names of the collections the caller holds, opened under their keys, by id. */
export async function consoleCollectionNames(api: HttpSyncAdapter, server: ConsoleAt, input: { orgId: string; proof: ConsoleProof }): Promise<Record<string, string>> {
  const family = await openFamily(api, server, input.orgId, input.proof, true);
  const names: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const collection of family.detail.collections) {
    const held = await openHeldCollection(family, collection.id);
    if (!held) continue;
    names[collection.id] = await openCollectionName(held.key, boxFrom<SealedBox>(collection.nameBox), { orgId: input.orgId, collectionId: collection.id, generation: held.generation });
  }
  return names;
}

// --- An organiser recovering a member ---------------------------------------
//
// The recovery key's public half is taken from the roster once its MAC
// checks out, and its private half opens only as from the organiser the
// roster names; a member's root opens only as from that member's key in the
// roster. The member's new browser holds nothing of the account: it trusts
// the organiser's key the server sends only because the two compared a code
// made of it, and proves the root it is handed to the server before
// anything is sealed under the next one.

/** The recovery key in use, as handed to the caller, and only the one the roster lists. */
async function openRecoveryKeyOf(family: OpenedFamily): Promise<OrgRecoveryKey> {
  const { detail, roster } = family;
  const listed = roster.body.recoveryKey;
  if (!detail.recovery.on || !listed || !detail.recovery.keyBox) throw new Error('You do not hold your family’s recovery key. Load the family again.');
  const { senderId, box } = detail.recovery.keyBox;
  return openOrgRecoveryKey(
    boxFrom<AuthBox>(box),
    { recipient: family.member, recipientId: family.accountId, senderKey: await memberKeyIn(family, senderId), senderId },
    detail.org.id,
    detail.recovery.generation,
    listed,
  );
}

function assertOrganiser(family: OpenedFamily): void {
  const line = family.roster.body.members.find((entry) => entry.accountId === family.accountId);
  if (family.detail.me.role !== 'owner' || line?.role !== 'owner') throw new Error('Only an organiser of this family can do that.');
}

/**
 * Turns recovery by an organiser on for the family: a new recovery key, its
 * public half in the roster, its private half to each organiser the roster
 * names. Each member then turns it on for themselves.
 */
export async function consoleTurnOnFamilyRecovery(api: HttpSyncAdapter, server: ConsoleAt, input: { orgId: string; proof: ConsoleProof }): Promise<OrgDetail> {
  const family = await openFamily(api, server, input.orgId, input.proof);
  assertOrganiser(family);
  const { detail, roster, orgKey } = family;
  const confirmed = new Set(detail.members.filter((entry) => entry.status === 'confirmed').map((entry) => entry.accountId));
  const organisers = roster.body.members.filter((line) => line.role === 'owner' && confirmed.has(line.accountId));
  const generation = detail.recovery.generation + 1;
  const recoveryKey = await newOrgRecoveryKey();
  const next = await makeRoster(orgKey, input.orgId, roster.generation, roster.version + 1, { ...roster.body, recoveryKey: recoveryKey.publicKey });
  const keyBoxes = [];
  for (const line of organisers) {
    const from = { sender: family.member, senderId: family.accountId, recipientKey: await memberKeyIn(family, line.accountId), recipientId: line.accountId };
    keyBoxes.push({ accountId: line.accountId, box: wire(await sealOrgRecoveryKey(recoveryKey, from, input.orgId, generation)) });
  }
  return api.turnOnOrgRecovery(input.orgId, { generation, roster: next, keyBoxes });
}

/** Turns it off for the family: the roster lists no recovery key, and every root kept for the organisers goes. */
export async function consoleTurnOffFamilyRecovery(api: HttpSyncAdapter, server: ConsoleAt, input: { orgId: string; proof: ConsoleProof }): Promise<OrgDetail> {
  const family = await openFamily(api, server, input.orgId, input.proof);
  assertOrganiser(family);
  const { roster, orgKey } = family;
  const next = await makeRoster(orgKey, input.orgId, roster.generation, roster.version + 1, { ...roster.body, recoveryKey: null });
  return api.turnOffOrgRecovery(input.orgId, { roster: next });
}

/**
 * The caller lets their family's organisers help them back in: their root,
 * sealed to the recovery key the roster lists, from their own member key.
 * The root is the whole account, and a browser that pinned nothing takes
 * whatever family the server sends, keeping it as its pin: so the root goes
 * only after a code compared now, through `compare`, with whoever sent the
 * caller the family's key (which holds that key, the roster and the
 * recovery key in it to them), or, when the caller sent it to themselves,
 * with someone else in the family, an organiser first (which holds the
 * caller's own key to what the family sees). Null when cancelled, with
 * nothing kept. Turning it off opens nothing, so the page asks the server
 * for that.
 */
export async function consoleTurnOnMyRecovery(
  api: HttpSyncAdapter,
  server: ConsoleAt,
  input: { orgId: string; proof: ConsoleProof; compare: (found: FamilyCompare) => Promise<RecoveryComparison> },
): Promise<OrgDetail | null> {
  const family = await openFamily(api, server, input.orgId, input.proof);
  const listed = family.roster.body.recoveryKey;
  if (!family.detail.recovery.on || !listed) throw new Error('Recovery by an organiser is not on in your family.');
  const them = recoveryWitness(family);
  const code = await witnessCode(family, them);
  if ((await input.compare({ orgId: input.orgId, accountId: them.accountId, memberKey: them.memberKey, code })) !== 'match') return null;
  const box = await sealOrgRecoveryBox(family.root, { member: family.member, accountId: family.accountId, recoveryKey: listed }, input.orgId);
  return api.putOrgRecoveryBox(input.orgId, { generation: family.detail.recovery.generation, box: wire(box) });
}

/** Whom the caller compares a code with before their root is kept for the organisers: their line in the roster. */
function recoveryWitness(family: OpenedFamily): RosterMember {
  const box = family.detail.me.orgKeyBoxes.find((entry) => entry.generation === family.detail.org.generation);
  const others = family.roster.body.members.filter((line) => line.accountId !== family.accountId);
  const chosen = box && box.senderId !== family.accountId ? others.find((line) => line.accountId === box.senderId) : (others.find((line) => line.role === 'owner') ?? others[0]);
  if (!chosen) throw new Error('Nobody else in your family can compare a code with you, so your account’s key was not kept for its organisers. Nothing was changed.');
  return chosen;
}

/**
 * The code `them`'s page shows beside the caller's name: an organiser looking
 * at someone who joined without comparing shows the join code, whose match
 * marks them compared; anyone else, the code two people of a family compare.
 * Either is over both keys.
 */
async function witnessCode(family: OpenedFamily, them: RosterMember): Promise<string> {
  const orgId = family.detail.org.id;
  const me = { accountId: family.accountId, memberKey: family.member.publicKey };
  const mine = family.roster.body.members.find((line) => line.accountId === family.accountId);
  if (them.role === 'owner' && !family.detail.org.rotationDue && mine && !mine.verified) {
    return orgJoinCode({ orgId, memberId: me.accountId, memberKey: me.memberKey, organiserId: them.accountId, organiserKey: them.memberKey });
  }
  return orgCompareCode(orgId, me, { accountId: them.accountId, memberKey: them.memberKey });
}

/** What the organiser said after comparing the codes: there is no going on without comparing. */
export type RecoveryComparison = 'match' | 'cancel';

/**
 * Helps a member back in: the code from the organiser's own member key and
 * the new browser's key, handed to `compare` to show while the two compare
 * it, by phone or side by side; on a match, the member's root, opened with
 * the recovery key as from their member key in the roster, goes to that
 * browser in a box from the organiser's member key. The member is mailed
 * when it is opened. Null when cancelled, with nothing opened.
 */
export async function consoleHelpFamilyMember(
  api: HttpSyncAdapter,
  server: ConsoleAt,
  input: { orgId: string; requestId: string; proof: ConsoleProof; compare: (code: string) => Promise<RecoveryComparison> },
): Promise<OrgDetail | null> {
  const family = await openFamily(api, server, input.orgId, input.proof);
  assertOrganiser(family);
  const request = family.detail.recovery.requests?.find((entry) => entry.id === input.requestId && entry.handedBy === null);
  if (!request) throw new Error('That request is over. Load the family again.');
  if (request.accountId === family.accountId) throw new Error('Ask another organiser of your family to help you.');
  const memberKey = await memberKeyIn(family, request.accountId);
  const parties = { orgId: input.orgId, memberId: request.accountId, requestId: request.id, organiserId: family.accountId, browserKey: request.browserKey };
  const answer = await input.compare(await orgRecoveryCode({ ...parties, organiserKey: family.member.publicKey }));
  if (answer !== 'match') return null;

  const recoveryKey = await openRecoveryKeyOf(family);
  const kept = await api.orgRecoveryBox(input.orgId, request.id);
  if (kept.accountId !== request.accountId || kept.generation !== family.detail.recovery.generation) {
    throw new Error('The server sent the key of someone else. Nothing was handed over.');
  }
  const root = await openOrgRecoveryBox(boxFrom<AuthBox>(kept.box), { recoveryKey, accountId: request.accountId, memberKey }, input.orgId);
  await api.handOverOrgRecovery(input.orgId, request.id, { box: wire(await sealRecoveryHandover(root, family.member, parties)) });
  return api.org(input.orgId);
}

/** Who can help, and the code each one's screen should show. */
export interface FamilyRecoveryCodes {
  organiserId: string;
  name: string | null;
  email: string;
  code: string;
}

/**
 * A member's request for help, as the page holds it while they wait: the
 * new browser's key stays in here, and leaves with nothing but `finish`.
 */
export interface FamilyRecoveryWait {
  orgName: string;
  expiresAt: number;
  /** The code each organiser's screen should show, made from this browser's own key: one each, never two for one organiser. */
  codes: FamilyRecoveryCodes[];
  /**
   * Null until an organiser hands the key over; then who, by the server's
   * word, and how the account signs in, which says whether `finish` takes a
   * new password.
   */
  handedOver(): Promise<{ organiserId: string; method: 'password' | 'provider' } | null>;
  /**
   * Replaces the account's root with the one handed over by `organiserId`,
   * the organiser whose code the person saw match the one read to them, and
   * by nobody else: a new password on an account with one, the recovery key
   * `consoleMakeRecoveryKey` made and the person saved, every product's key
   * and every family's member key sealed to a new root, and a session for
   * the page.
   */
  finish(input: { organiserId: string; newPassword?: string; recoveryKey: string; deviceId: string; deviceName: string; kdf?: AccountKdfParams }): Promise<LoginResponse>;
}

/**
 * Asks the family's organisers for help back in, with the code mailed to the
 * address (`requestFamilyRecoveryCode` first), from a browser that holds
 * nothing of the account. On an account with a second step, `{ secondStep:
 * true }` until `secondStepCode` comes with the same emailed code: nobody is
 * asked before it.
 */
export async function consoleAskFamily(
  server: ConsoleAt,
  input: { email: string; code: string; secondStepCode?: string },
  connect: (session: LoginResponse) => HttpSyncAdapter,
): Promise<FamilyRecoveryWait | FamilyRecoveryStepRequired> {
  const browser = await newHandoverKey();
  const asked = await askFamilyRecovery(
    server.baseUrl,
    { email: input.email, code: input.code, browserKey: browser.publicKey, ...(input.secondStepCode === undefined ? {} : { secondStep: { code: input.secondStepCode } }) },
    server.fetcher,
  );
  if ('secondStep' in asked) return asked;
  const parties = (organiserId: string) => ({ orgId: asked.orgId, memberId: asked.accountId, requestId: asked.id, organiserId, browserKey: browser.publicKey });
  // An organiser named twice, under two keys, would let the person's choice of one stand for the other.
  if (new Set(asked.organisers.map((entry) => entry.accountId)).size !== asked.organisers.length) throw new Error('The server named one organiser twice. Nothing was changed.');
  const codes: FamilyRecoveryCodes[] = [];
  for (const organiser of asked.organisers) {
    codes.push({
      organiserId: organiser.accountId,
      name: organiser.name,
      email: organiser.email,
      code: await orgRecoveryCode({ ...parties(organiser.accountId), organiserKey: organiser.memberKey }),
    });
  }
  const status = () => familyRecoveryStatus(server.baseUrl, asked.id, asked.ticket, server.fetcher);

  return {
    orgName: asked.orgName,
    expiresAt: asked.expiresAt,
    codes,
    handedOver: async () => {
      const { handover, keys } = await status();
      return handover && keys ? { organiserId: handover.organiserId, method: keys.method } : null;
    },
    async finish(finishing) {
      const { handover, keys } = await status();
      if (!handover || !keys) throw new Error('Nobody has handed your account’s key over yet.');
      if (keys.accountId !== asked.accountId) throw new Error('The server answered for another account.');
      // Only from the organiser whose code the person saw match, and as from
      // the key that code was made of: any other the server lists, one of its
      // own among them, had a code shown that nobody compared.
      const organiser = asked.organisers.find((entry) => entry.accountId === handover.organiserId);
      if (!organiser) throw new Error('The key was handed over by someone this page showed no code for. Nothing was changed.');
      if (organiser.accountId !== finishing.organiserId) throw new Error('That key did not come from the organiser whose code you checked. Nothing was changed.');
      let root: AccountRoot;
      try {
        root = await openRecoveryHandover(boxFrom<AuthBox>(handover.box), browser, { ...parties(organiser.accountId), organiserKey: organiser.memberKey });
      } catch (error) {
        if (error instanceof DecryptionError) throw new Error('That key did not come from the organiser whose code you checked. Nothing was changed.');
        throw error;
      }
      if (root.publicKey !== keys.root.publicKey) throw new Error('The server reported an account key other than the one handed over.');
      // Held to what this browser remembers of the account: a root it moved off is refused, and the heads it saw stand.
      await rememberRoot(server, keys.accountId, root);
      assertDistinctProducts(keys.products);

      const password = keys.method === 'password';
      if (password && finishing.newPassword === undefined) throw new Error('Choose a new password for this account.');
      const next = password ? await newPasswordKeys(finishing.newPassword!, finishing.kdf) : null;
      const accountId = keys.accountId;
      const opened = [];
      for (const entry of keys.products) {
        if (entry.rootGeneration !== keys.root.generation) continue;
        try {
          opened.push({ entry, product: entry.product, key: await openProductBox(entry.box, root, accountId, entry.product), keyGeneration: entry.keyGeneration });
        } catch {
          throw new Error(`The key of ${entry.product} does not open with this account’s root. Nothing was changed.`);
        }
      }
      const nextRoot = await newAccountRoot();
      const memberRootBoxes = await memberKeysSealedAgain(keys.memberRootBoxes, root, nextRoot, accountId);
      const contactRootBox = keys.contactRootBox ? await contactSealedAgain(keys.contactRootBox, root, nextRoot, accountId) : undefined;
      const now = Date.now();
      const products = [];
      const carried: Record<string, { generation: number; value: string }> = {};
      for (const { entry, product, key, keyGeneration } of opened) {
        // Carried only from the root the organiser whose code matched handed over, as it checks under that root.
        const binding = await carriedBinding(root, nextRoot, { kind: 'product', accountId, subject: product }, await productKeyDigest(product, key), keyGeneration, entry);
        if (binding) carried[product] = { generation: binding.generation, value: await productKeyDigest(product, key) };
        products.push({
          product,
          box: await sealProductBox(key, nextRoot.publicKey, accountId, product),
          pin: await sealRootPin(key, { root: nextRoot.publicKey, sheetVerifiedAt: now }, accountId, product),
          keyCheck: await deriveProductKeyCheck(product, key),
          keyGeneration,
          ...(binding ? { binding } : {}),
        });
      }
      const session = await finishFamilyRecovery(
        server.baseUrl,
        asked.id,
        {
          ticket: asked.ticket,
          previousRootCheck: await deriveRootCheck(root),
          publicKey: nextRoot.publicKey,
          rootCheck: await deriveRootCheck(nextRoot),
          passwordWrap: next ? await wrapRootUnderPassword(nextRoot, next.keys, accountId) : null,
          recoveryWrap: await wrapRootUnderRecoveryKey(nextRoot, finishing.recoveryKey, accountId),
          recoveryAuthHash: await deriveRecoveryAuthHash(finishing.recoveryKey),
          products,
          memberRootBoxes,
          ...(contactRootBox ? { contactRootBox } : {}),
          ...(next ? { newPassword: { authHash: next.keys.authHash, kdf: next.kdf } } : {}),
          deviceId: finishing.deviceId,
          deviceName: finishing.deviceName,
        },
        server.fetcher,
      );
      if (session.account.id !== accountId) throw new Error('The server answered for another account.');
      await rememberNextRoot(server, accountId, nextRoot, carried);
      // Keyrook Authenticator's older builds open a wrap under the password: under the new one now, only from a key the root vouched for.
      const legacy = next && keys.olderAuthenticator === 'active' && carried[AUTHENTICATOR] ? opened.find((entry) => entry.product === AUTHENTICATOR)?.key : undefined;
      if (legacy) {
        await connect(session).wrapProtectedKey({
          authHash: next!.keys.authHash,
          protectedKey: await wrapDataKey(next!.keys.stretchedKey, legacy),
          keyCheck: await deriveKeyCheck(legacy),
        });
      }
      return session;
    },
  };
}

// --- Emergency access between any two accounts -------------------------------
//
// The page opens the root with what the person typed or touched, then the
// account's contact key sealed to it, making one the first time, and seals
// it under every product's key the root opens, so each product's devices use
// it without asking. It pins the other side's key under every product's key,
// once the two compared the code, and hands over every chosen product's key
// sealed to the key it pinned: never to the key the server lists, which is
// only the server's word until the code matched.

/** What the page holds while one emergency step runs: dropped when it returns. */
interface EmergencyHere {
  /** Whether the root vouches for the contact key: nothing is handed over from one it does not. */
  bound: boolean;
  held: Held;
  products: { product: string; key: CryptoKey; keyGeneration: number }[];
  contactKey: ContactKey;
  state: EmergencyState;
}

async function openEmergencyHere(api: HttpSyncAdapter, server: AccountServer, proof: ConsoleProof): Promise<EmergencyHere> {
  const held = withRoot(await api.consoleKeys());
  const { root } = await opened(() => openRoot(server, held, proof), proof);
  const products = (await knownBoxes(held, root)).map(({ product, key, keyGeneration }) => ({ product, key, keyGeneration }));
  let state = await api.emergency();
  let contactKey: ContactKey | null = null;
  // Sealed to the root again when there is no box of it this root opens.
  let toRoot = true;
  // Whether the root vouches for the contact key: made here now, or its binding checked under this root.
  let bound = false;
  if (!state.myKey) {
    contactKey = await newContactKey();
    bound = true;
  } else {
    if (state.myKey.box) {
      try {
        contactKey = await openContactKeyWithRoot(boxFrom<ContactRootBox>(state.myKey.box), root, held.accountId);
        toRoot = false;
      } catch (error) {
        if (!(error instanceof DecryptionError)) throw error;
      }
    }
    // Anyone can seal a key to the root's public half: only the root's word, checked here, says the key is the person's.
    if (contactKey && state.myKey.rootBinding) {
      const chain = await chainBack(root, { kind: 'contact', accountId: held.accountId, subject: '' }, statementOf(state.myKey.rootBinding), (state.myKey.rootChain ?? []).map(statementOf));
      if (!chain || state.myKey.rootBinding.value !== contactKey.publicKey) throw new Error('This account’s contact key is not the one your account vouches for. Nothing was changed.');
      bound = true;
    }
    // The root was replaced since the key was sealed to it: a product's box of the key still opens.
    for (const entry of contactKey ? [] : (state.myKey.productBoxes ?? [])) {
      const key = products.find((opened) => opened.product === entry.product)?.key;
      if (!key) continue;
      try {
        contactKey = await openContactKeyWithProduct(boxFrom<SealedBox>(entry.box), key, held.accountId, entry.product);
        break;
      } catch (error) {
        if (!(error instanceof DecryptionError)) throw error;
      }
    }
    if (!contactKey) throw new Error('This account’s contact key does not open here. Open a Keyrook app signed in to this account, then try again.');
    // The public half comes from what opened. One the server lists otherwise is its word, and wrong.
    if (contactKey.publicKey !== state.myKey.publicKey) throw new Error('The server lists another contact key for this account.');
  }
  // Every product's box of it, each time: a product the account signed in to since gets its own. None from a key the root does not vouch for.
  const productBoxes = [];
  for (const { product, key } of bound ? products : []) productBoxes.push({ product, box: wire(await sealContactKeyUnderProduct(contactKey, key, held.accountId, product)) });
  const made = !state.myKey;
  state = await api.putContactKey({
    publicKey: contactKey.publicKey,
    ...(toRoot ? { rootBox: wire(await sealContactKeyToRoot(contactKey, root.publicKey, held.accountId)) } : {}),
    ...(made
      ? { rootBinding: { generation: 1, previous: '', tag: await makeBinding(root, { kind: 'contact', accountId: held.accountId, subject: '', generation: 1, value: contactKey.publicKey, previous: '' }) } }
      : {}),
    productBoxes,
  });
  const here = { held, products, contactKey, state, bound };
  return { ...here, state: await spreadContactPins(api, here) };
}

/** What a product of this account pinned for `otherId`, if its pin opens. */
async function contactPinOf(here: EmergencyHere, otherId: string, product: string): Promise<ContactPin | null> {
  const entry = here.state.pins.find((pin) => pin.contactId === otherId && pin.product === product);
  const key = here.products.find((opened) => opened.product === product)?.key;
  if (!entry || !key) return null;
  try {
    return await openContactPin(key, boxFrom<SealedBox>(entry.box), here.held.accountId, otherId, product);
  } catch {
    return null;
  }
}

const grantTampered = () => new Error('Your choice for this emergency contact does not check out. Name them again.');

function sameEmergencyProducts(listed: readonly string[], sealed: readonly string[]): boolean {
  if (listed.length !== sealed.length) return false;
  const sorted = [...listed].sort();
  return sorted.every((product, index) => product === sealed[index]);
}

function knownEmergencyProducts(products: readonly string[]): string[] {
  if (!Array.isArray(products) || products.length === 0) throw new Error('Malformed emergency grant.');
  for (const product of products) {
    if (typeof product !== 'string' || !EMERGENCY_PRODUCTS.includes(product)) throw new Error('Not a Keyrook product name.');
  }
  return [...new Set(products)].sort();
}

async function openVerifiedGrant(contactKey: ContactKey, grantorId: string, grant: EmergencyGrant): Promise<EmergencyGrantChoice | null> {
  if (!grant.grantBox) return null;
  let choice: EmergencyGrantChoice;
  try {
    choice = await openEmergencyGrant(contactKey, boxFrom<SealedBox>(grant.grantBox), grantorId, grant.id);
  } catch {
    return null;
  }
  if (choice.contactId !== null && grant.contactId !== choice.contactId) return null;
  if (!sameEmergencyProducts(grant.products, choice.products)) return null;
  if (choice.products.some((product) => !EMERGENCY_PRODUCTS.includes(product))) return null;
  return choice;
}

/**
 * A compared pin of the key someone has now, sealed again under every
 * product's key that holds no compared pin of it: a product the account signed
 * in to after the code matched trusts the same key, without the two comparing
 * again. Unchecked pins are never spread, and a key no product compared is
 * left for the two to compare.
 */
async function spreadContactPins(api: HttpSyncAdapter, here: EmergencyHere): Promise<EmergencyState> {
  let state = here.state;
  const listed = new Map<string, string>();
  for (const grant of [...state.named, ...state.namedMe]) {
    const otherId = emergencyOther(grant, here.held.accountId);
    if (otherId && grant.otherKey) listed.set(otherId, grant.otherKey);
  }
  for (const [otherId, otherKey] of listed) {
    const pins = new Map<string, ContactPin | null>();
    for (const { product } of here.products) pins.set(product, await contactPinOf(here, otherId, product));
    const held = [...pins.values()].find((pin) => pin?.compared === true && pin.contactKey === otherKey);
    if (!held) continue;
    for (const { product, key } of here.products) {
      const existing = pins.get(product);
      if (existing?.compared === true && existing.contactKey === otherKey) continue;
      state = await api.putContactPin(otherId, product, wire(await sealContactPin(key, held, here.held.accountId, otherId, product)));
    }
  }
  return state;
}

/** The other side of a grant, from where this account stands. */
function emergencyOther(grant: EmergencyGrant, accountId: string): string | null {
  return grant.grantorId === accountId ? grant.contactId : grant.grantorId;
}

/**
 * The key each chosen product's records are sealed under, drawn from the
 * product key of the generation the page opened, sealed to each contact whose
 * sealed grant choice checks out under this account's contact key, names that
 * contact and key, and whose key a compared pin of that product holds. Those
 * awaiting comparison are named, to compare first. A tampered or missing grant
 * choice stops before anything is handed over. */
async function handOverFromPage(api: HttpSyncAdapter, here: EmergencyHere): Promise<{ state: EmergencyState; compare: string[] }> {
  if (!here.bound) throw new Error('This account’s contact key isn’t confirmed yet. Open a Keyrook app signed in to this account, then try again.');
  const verified: { grant: EmergencyGrant; choice: EmergencyGrantChoice }[] = [];
  for (const grant of here.state.named) {
    const choice = await openVerifiedGrant(here.contactKey, here.held.accountId, grant);
    if (!choice) throw grantTampered();
    verified.push({ grant, choice });
  }
  let state = here.state;
  const compare = new Set<string>();
  for (const { grant, choice } of verified) {
    if (!grant.contactId || !grant.otherKey) continue;
    if (choice.contactId !== grant.contactId || choice.contactKey !== grant.otherKey) {
      compare.add(grant.id);
      continue;
    }
    for (const product of choice.products) {
      if (!EMERGENCY_PRODUCTS.includes(product)) continue;
      const opened = here.products.find((each) => each.product === product);
      if (!opened) continue;
      const generation = opened.keyGeneration;
      if ((grant.readBoxes ?? []).some((box) => box.product === product && box.generation === generation)) continue;
      const pin = await contactPinOf({ ...here, state }, grant.contactId, product);
      if (!pin || !pin.compared || pin.contactKey !== grant.otherKey) {
        compare.add(grant.id);
        continue;
      }
      const box = await sealEmergencyReadKey(
        opened.key,
        { grantor: here.contactKey, grantorId: here.held.accountId, contactKey: choice.contactKey, contactId: choice.contactId },
        product,
        generation,
      );
      state = await api.putEmergencyKeyBox(grant.id, product, generation, wire(box));
    }
  }
  return { state, compare: [...compare] };
}

/**
 * Names an emergency contact from the account page, sealing the grantor's
 * choice of contact, products and grant under their bound contact key so the
 * server cannot widen it.
 */
export async function consoleEmergencyName(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: { email: string; waitDays: EmergencyWait; products: string[]; proof: ConsoleProof },
): Promise<EmergencyState> {
  const here = await openEmergencyHere(api, server, input.proof);
  if (!here.bound) throw new Error('This account’s contact key isn’t confirmed yet. Open a Keyrook app signed in to this account, then try again.');
  const products = knownEmergencyProducts(input.products);
  const id = newId();
  const email = input.email.trim();
  const grantBox = await sealEmergencyGrant(
    here.contactKey,
    { contactEmail: email.toLowerCase(), contactId: null, contactKey: null, products },
    here.held.accountId,
    id,
  );
  const state = await api.nameEmergencyContact({ id, email, waitDays: input.waitDays, products, grantBox: wire(grantBox) });
  const created = state.named.find((entry) => entry.id === id);
  if (!created || !(await openVerifiedGrant(here.contactKey, here.held.accountId, created))) {
    throw grantTampered();
  }
  return state;
}

/**
 * Changes an emergency grant's wait or products from the account page,
 * checking the existing sealed choice first and sealing the updated one under
 * the grantor's bound contact key.
 */
export async function consoleEmergencyChange(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: { grantId: string; waitDays?: EmergencyWait; products?: string[]; proof: ConsoleProof },
): Promise<EmergencyState> {
  const here = await openEmergencyHere(api, server, input.proof);
  if (!here.bound) throw new Error('This account’s contact key isn’t confirmed yet. Open a Keyrook app signed in to this account, then try again.');
  const grant = here.state.named.find((entry) => entry.id === input.grantId);
  if (!grant) throw new Error('You did not name that contact.');
  const choice = await openVerifiedGrant(here.contactKey, here.held.accountId, grant);
  if (!choice) throw grantTampered();
  if (input.products !== undefined) {
    const products = knownEmergencyProducts(input.products);
    const grantBox = await sealEmergencyGrant(here.contactKey, { ...choice, products }, here.held.accountId, grant.id);
    const state = await api.changeEmergencyContact(grant.id, {
      ...(input.waitDays !== undefined ? { waitDays: input.waitDays } : {}),
      products,
      grantBox: wire(grantBox),
    });
    const updated = state.named.find((entry) => entry.id === grant.id);
    const verified = updated && (await openVerifiedGrant(here.contactKey, here.held.accountId, updated));
    if (!verified || !sameEmergencyProducts(verified.products, products)) throw grantTampered();
    return state;
  }
  return api.changeEmergencyContact(grant.id, { ...(input.waitDays !== undefined ? { waitDays: input.waitDays } : {}) });
}

/** How the person answered the code: it matched, they chose not to compare, or they stopped. */
export type EmergencyCompareAnswer = 'match' | 'unchecked' | null;

/**
 * Compares the code with the other side of a grant, and on a match locks the
 * contact into the grantor's sealed grant choice, pins their key under every
 * product's key, then hands over what this account chose for its own contacts.
 * An unchecked answer never locks the grant, never downgrades a compared pin,
 * and never hands anything over.
 */
export async function consoleEmergencyTrust(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: { grantId: string; proof: ConsoleProof; compare: (code: string, choice?: EmergencyGrantChoice) => Promise<EmergencyCompareAnswer> },
): Promise<{ state: EmergencyState; compare: string[]; pinned: boolean } | null> {
  const here = await openEmergencyHere(api, server, input.proof);
  const grant = [...here.state.named, ...here.state.namedMe].find((entry) => entry.id === input.grantId);
  const otherId = grant && emergencyOther(grant, here.held.accountId);
  if (!grant || !otherId) throw new Error('They have not accepted yet.');
  if (!grant.otherKey) throw new Error('They have no contact key yet: it is made the next time they open Keyrook.');
  const isGrantor = grant.grantorId === here.held.accountId;
  let choice: EmergencyGrantChoice | null = null;
  if (isGrantor) {
    if (!here.bound) throw new Error('This account’s contact key isn’t confirmed yet. Open a Keyrook app signed in to this account, then try again.');
    choice = await openVerifiedGrant(here.contactKey, here.held.accountId, grant);
    if (!choice) throw grantTampered();
  }
  const code = await contactCode({ accountId: here.held.accountId, contactKey: here.contactKey.publicKey }, { accountId: otherId, contactKey: grant.otherKey });
  const answer = await input.compare(code, choice ?? undefined);
  if (!answer) return null;
  let state = here.state;
  if (isGrantor && answer === 'match') {
    const updatedBox = await sealEmergencyGrant(
      here.contactKey,
      { contactEmail: choice!.contactEmail, contactId: grant.contactId!, contactKey: grant.otherKey, products: choice!.products },
      here.held.accountId,
      grant.id,
    );
    state = await api.putEmergencyGrantBox(grant.id, wire(updatedBox));
    const updated = state.named.find((entry) => entry.id === grant.id);
    const verified = updated && (await openVerifiedGrant(here.contactKey, here.held.accountId, updated));
    if (!verified || verified.contactId !== grant.contactId || verified.contactKey !== grant.otherKey) {
      throw grantTampered();
    }
  }
  for (const { product, key } of here.products) {
    const existing = await contactPinOf({ ...here, state }, otherId, product);
    // An unchecked answer replaces no compared pin, whatever key is listed now.
    if (answer === 'unchecked' && existing?.compared === true) continue;
    const box = await sealContactPin(key, { contactKey: grant.otherKey, compared: answer === 'match' }, here.held.accountId, otherId, product);
    state = await api.putContactPin(otherId, product, wire(box));
  }
  return { ...(await handOverFromPage(api, { ...here, state })), pinned: here.products.length > 0 };
}

/** Hands over every chosen product's key to each contact this account pinned: after a contact accepted, or a product was added. */
export async function consoleEmergencyHandOver(api: HttpSyncAdapter, server: AccountServer, input: { proof: ConsoleProof }): Promise<{ state: EmergencyState; compare: string[] }> {
  return handOverFromPage(api, await openEmergencyHere(api, server, input.proof));
}

/**
 * Accepts being someone's emergency contact, making this account's contact
 * key here if it has none, so the one who named it can compare the code.
 */
export async function consoleEmergencyAccept(api: HttpSyncAdapter, server: AccountServer, input: { grantId: string; proof: ConsoleProof }): Promise<EmergencyState> {
  await openEmergencyHere(api, server, input.proof);
  return api.acceptEmergency(input.grantId);
}

// --- Linking two products ----------------------------------------------------
//
// A link's key is sealed under each of its two products' keys, which only the
// root opens: the page opens it with what the person typed or touched, makes
// the key, seals both boxes, and drops it all.

/**
 * Links two of the account's products: a new link key,
 * sealed under each one's key. Both must have a key already: an app the
 * person never signed in to has none to seal under. A link turned on already
 * is left as it is, so nothing written under its key is lost.
 */
export async function consoleLinkProducts(
  api: HttpSyncAdapter,
  server: AccountServer,
  input: { products: [string, string]; proof: ConsoleProof },
): Promise<LinkState> {
  const link = linkIdOf(input.products[0], input.products[1]);
  try {
    return await api.link(link);
  } catch (error) {
    if (!(error instanceof SyncHttpError) || error.status !== 404) throw error;
  }
  const held = withRoot(await api.consoleKeys());
  const { root } = await opened(() => openRoot(server, held, input.proof), input.proof);
  const keys = await knownBoxes(held, root);
  const boxes = [];
  const key = await newLinkKey();
  for (const product of link.split('+')) {
    const own = keys.find((entry) => entry.product === product)?.key;
    if (!own) throw new Error('Sign in to both apps with this account first: each needs a key of its own to hold the link’s.');
    boxes.push({ product, box: wire(await sealLinkKey(key, own, held.accountId, link, product)) });
  }
  return api.putLinkBoxes(link, { boxes });
}

