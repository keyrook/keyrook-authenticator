/**
 * The flows of the key design (sections 4, 5 and 10), as one product's device
 * runs them: making an account, opening this product's key with the password
 * or the recovery key, joining an account another product made, and taking a
 * new root another product made.
 *
 * Every flow checks what the server hands it against what it opened or pinned
 * itself. The root's private half is opened only inside a flow and dropped
 * before it returns; what a product keeps is a `ProductKey`.
 */
import { DecryptionError, generateDataKey, openDataKey, sealDataKey, wrapDataKey, type SealedBox } from '../crypto/aead.js';
import { keyCheckDigest, makeBinding, productKeyDigest, type KeyBinding } from '../keys/binding.js';
import { openProductBox, sealProductBox } from '../keys/box.js';
import { openContactKeyWithProduct, openContactPin, sealContactKeyUnderProduct, sealContactPin, type ContactKey, type ContactPin } from '../keys/contact.js';
import { chainBack, chainFrom, checkedLinks, type ChainPlace } from '../keys/chain.js';
import { openMemberKeyWithProduct, sealMemberKeyUnderProduct, type MemberKey } from '../keys/org/member.js';
import { openRootPin, sealRootPin } from '../keys/pin.js';
import { AUTHENTICATOR, assertProductName, deriveProductKeyCheck } from '../keys/product.js';
import {
  deriveRootCheck,
  newAccountRoot,
  openRootWithPassword,
  openRootWithRecoveryKey,
  wrapRootUnderPassword,
  wrapRootUnderRecoveryKey,
  type AccountRoot,
} from '../keys/root.js';
import { assertRootRecord, NewRootUnconfirmed, OlderRootRefused, rootStanding, takeRoot, type RootConfirmation } from '../keys/roots.js';
import {
  accountPasswordProblem,
  assertAcceptableAccountKdf,
  deriveAccountKeys,
  newAccountKdfParams,
  type AccountKdfParams,
  type AccountKeys,
} from '../sync/account.js';
import { generateRecoveryKey } from '../sync/kit.js';
import { prelogin, providerRegister, register, SyncHttpError, type Fetcher, type HttpSyncAdapter } from '../sync/http.js';
import type { AccountKeysResponse, InitialKeys, KeyBindingState, LoginResponse, NewKeyBinding, ProviderLogin, ProviderTicket, RootSeen, SecondStepProof } from '../sync/protocol.js';
import { deriveKeyCheck, deriveRecoveryAuthHash } from '../sync/recovery.js';
import { unwrapPairedProductKey, wrapProductKeyForPairing, type PairingKeys } from '../sync/pairing.js';
import { boxFrom, wire } from './wire.js';

/** Where the account lives, for the calls made before there is a session. */
export interface AccountServer {
  baseUrl: string;
  /** Sends `x-keyrook-client` (`namedClient`); a browser adds the extension's origin. */
  fetcher?: Fetcher;
}

/** What one product's device holds once it has its key. Never the root's private half. */
export interface ProductKey {
  accountId: string;
  product: string;
  key: CryptoKey;
  keyGeneration: number;
  /** The root's public half this product trusts, as its pin, sealed under its own key, says. */
  root: string;
  rootGeneration: number;
  /**
   * When this product last saw for itself that the recovery key protects it:
   * it made the recovery key, or the key was typed here. Null if never; the
   * product then says the recovery key does not protect it yet (section 4).
   */
  sheetVerifiedAt: number | null;
  /**
   * Whether this device vouches for `key`: it made the key here, received it
   * over pairing from a device the person confirmed, opened it from a box
   * whose binding checked, or held it before it ran a build that binds keys.
   * Only such a key is bound, replaced, paired, or has anything sealed under
   * it. A key the server's box alone gave is read with, never written under.
   */
  vouched?: boolean;
  /**
   * The key's bindings under `root` that this device checked or made, oldest
   * first, the last naming `key`. Kept whole: a device behind, or a server
   * that forgot, walks it.
   */
  chain?: KeyBinding[];
  /** The roots this device took, oldest first, the last being `root`: never one it moved off. */
  roots?: string[];
  /** The checks of the keys `key` replaced here, oldest first: what proves a forgotten row after a restore. */
  replacedChecks?: string[];
  /**
   * This key must be replaced before it is ever bound under `root` (e.g. after
   * a leak or a stripped binding across a root change). Carried on the device
   * so an interrupted replacement cannot end with the key bound on the next open.
   */
  mustReplace?: boolean;
}

/** How a key came to be trusted at an open: its binding checked, this device made one, or there is none it can make. */
export type BindingOutcome = 'checked' | 'made' | 'unbound';

/** Why an open took nothing. */
export type RefusedReason =
  /** The root is one this device moved off. */
  | 'older-root'
  /** A binding is there and does not check. */
  | 'binding'
  /** The box's key is not this device's, and no chain from its own reaches it. */
  | 'chain'
  /** The box holds this device's key one or more replacements back: the server went back (`restoreProductKey`). */
  | 'behind'
  /** No box for a product this device holds a key of. */
  | 'hidden'
  /** The box names this device's key at another generation than it recorded. */
  | 'generation';

/**
 * What a device holds of its product's key and vouches for (`ProductKey.vouched`),
 * passed back to `openProductKey` each time it signs in.
 */
export interface HeldKey {
  key: CryptoKey;
  /**
   * The generation recorded from a binding checked or made; the one an older
   * build stored, for a key held before; null for a key received over
   * pairing whose binding this device has not checked yet.
   */
  generation: number | null;
  chain?: KeyBinding[];
  replacedChecks?: string[];
  /** This key is waiting to be replaced and must never be bound on a later open. */
  mustReplace?: boolean;
}

/**
 * What a device made when it asked to start the account over
 * (`startAccountOver`): this product's new key, and the new root's public
 * half. Kept on the device until its first sign-in after the start over took
 * effect, and passed to `openProductKey`: under that root, and no other, the
 * root counts as made here, and the key, found in its box with no binding, is
 * bound as the first of a new chain.
 */
export interface StartedOverKey {
  key: CryptoKey;
  root: string;
}

/** A wire generation from the server must be a positive safe integer, never a string. */
const isGeneration = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** Where a product's bindings are said. */
const placeOf = (accountId: string, product: string): ChainPlace => ({ kind: 'product', accountId, subject: product });

/** A binding as the server sent it, read as the statement's own fields and nothing else. */
const bindingOf = (state: KeyBindingState): KeyBinding => ({ generation: state.generation, value: state.value, previous: state.previous, tag: state.tag });

/** A new key's first binding, made with the root that seals it. */
async function firstBinding(root: AccountRoot, accountId: string, product: string, key: CryptoKey): Promise<KeyBinding> {
  const value = await productKeyDigest(product, key);
  return { generation: 1, value, previous: '', tag: await makeBinding(root, { ...placeOf(accountId, product), generation: 1, value, previous: '' }) };
}

/** A device's chain with what it just checked: one link per generation and key, in order of generation. */
function mergeChain(kept: readonly KeyBinding[], checked: readonly KeyBinding[]): KeyBinding[] {
  const same = (a: KeyBinding, b: KeyBinding) => a.generation === b.generation && a.value === b.value && a.previous === b.previous;
  return [...kept.filter((link) => !checked.some((other) => same(link, other))), ...checked].sort((a, b) => a.generation - b.generation);
}

const sent = (binding: KeyBinding, links: KeyBinding[] = []): NewKeyBinding => ({
  generation: binding.generation,
  previous: binding.previous,
  tag: binding.tag,
  ...(links.length ? { links } : {}),
});

/**
 * The account's keys for a password. The KDF parameters come from the server
 * before anything is authenticated, so they are checked, not trusted.
 */
export async function passwordKeys(
  server: AccountServer,
  email: string,
  password: string,
): Promise<{ kdf: AccountKdfParams; keys: AccountKeys }> {
  const kdf = await prelogin(server.baseUrl, email, server.fetcher);
  assertAcceptableAccountKdf(kdf);
  return { kdf, keys: await deriveAccountKeys(password, kdf) };
}

function assertStrongPassword(password: string): void {
  const problem = accountPasswordProblem(password);
  if (problem) throw new Error(problem);
}

function assertSameAccount(held: AccountKeysResponse, accountId: string): void {
  if (held.accountId !== accountId) throw new Error('The server answered for another account.');
}

/** A new root, wrapped as the account signs in, and this product's key sealed to it. */
async function initialKeys(
  accountId: string,
  product: string,
  under: { keys: AccountKeys | null; recoveryKey: string; existingKey?: CryptoKey },
): Promise<{ initial: InitialKeys; productKey: ProductKey }> {
  const root = await newAccountRoot();
  const key = under.existingKey ?? (await generateDataKey());
  const now = Date.now();
  // A new account: the key was made here, or is this device's own, and no server shaped it.
  const binding = await firstBinding(root, accountId, product, key);
  const initial: InitialKeys = {
    accountId,
    root: {
      publicKey: root.publicKey,
      rootCheck: await deriveRootCheck(root),
      passwordWrap: under.keys ? await wrapRootUnderPassword(root, under.keys, accountId) : null,
      recoveryWrap: await wrapRootUnderRecoveryKey(root, under.recoveryKey, accountId),
      recoveryAuthHash: await deriveRecoveryAuthHash(under.recoveryKey),
    },
    box: await sealProductBox(key, root.publicKey, accountId, product),
    // The recovery key was made here, so this product has seen it protect it.
    pin: await sealRootPin(key, { root: root.publicKey, sheetVerifiedAt: now }, accountId, product),
    keyCheck: await deriveProductKeyCheck(product, key),
    binding: sent(binding),
  };
  return {
    initial,
    productKey: {
      accountId,
      product,
      key,
      keyGeneration: 1,
      root: root.publicKey,
      rootGeneration: 1,
      sheetVerifiedAt: now,
      vouched: true,
      chain: [binding],
      roots: [root.publicKey],
      replacedChecks: [],
    },
  };
}

export interface NewAccount {
  session: LoginResponse;
  productKey: ProductKey;
  /** Shown once, for the person to print or write down. Kept nowhere. */
  recoveryKey: string;
}

/** Makes an account with a password, its root and this product's key, after the emailed code. */
export async function createAccount(
  server: AccountServer,
  input: {
    email: string;
    code: string;
    password: string;
    product: string;
    deviceId: string;
    deviceName: string;
    /** Local vault key to keep as this product's first key (e.g. Keyrook Authenticator's existing vault). */
    existingKey?: CryptoKey;
    /** Only to make tests quick; a new account otherwise takes the default. */
    kdf?: AccountKdfParams;
  },
): Promise<NewAccount> {
  assertProductName(input.product);
  assertStrongPassword(input.password);
  const kdf = input.kdf ?? newAccountKdfParams();
  const keys = await deriveAccountKeys(input.password, kdf);
  const accountId = crypto.randomUUID();
  const recoveryKey = generateRecoveryKey();
  const { initial, productKey } = await initialKeys(accountId, input.product, { keys, recoveryKey, ...(input.existingKey ? { existingKey: input.existingKey } : {}) });
  const session = await register(
    server.baseUrl,
    {
      email: input.email,
      code: input.code,
      authHash: keys.authHash,
      kdf,
      keys: initial,
      ...(input.product === AUTHENTICATOR
        ? { protectedKey: await wrapDataKey(keys.stretchedKey, productKey.key), keyCheck: initial.keyCheck! }
        : {}),
      deviceId: input.deviceId,
      deviceName: input.deviceName,
    },
    server.fetcher,
  );
  if (session.account.id !== accountId) throw new Error('The server made the account under another id.');
  return { session, productKey, recoveryKey };
}

/**
 * Makes an account that signs in with Google or GitHub. When `password` is
 * given, the account also opens with that master password on every device and
 * app (no pairing or recovery key needed to sign in elsewhere); without one,
 * the recovery key is the only way back in once every device is gone.
 */
export async function createProviderAccount(
  server: AccountServer,
  input: {
    signupToken: string;
    product: string;
    deviceId: string;
    deviceName: string;
    password?: string;
    kdf?: AccountKdfParams;
    existingKey?: CryptoKey;
  },
): Promise<{ session: ProviderLogin; productKey: ProductKey; recoveryKey: string }> {
  assertProductName(input.product);
  let passwordKeysPair: { kdf: AccountKdfParams; keys: AccountKeys } | null = null;
  if (input.password !== undefined) {
    assertStrongPassword(input.password);
    const kdf = input.kdf ?? newAccountKdfParams();
    passwordKeysPair = { kdf, keys: await deriveAccountKeys(input.password, kdf) };
  }
  const accountId = crypto.randomUUID();
  const recoveryKey = generateRecoveryKey();
  const { initial, productKey } = await initialKeys(accountId, input.product, {
    keys: passwordKeysPair?.keys ?? null,
    recoveryKey,
    ...(input.existingKey ? { existingKey: input.existingKey } : {}),
  });
  const session = await providerRegister(
    server.baseUrl,
    {
      signupToken: input.signupToken,
      ...(passwordKeysPair
        ? {
            authHash: passwordKeysPair.keys.authHash,
            kdf: passwordKeysPair.kdf,
            ...(input.product === AUTHENTICATOR ? { protectedKey: await wrapDataKey(passwordKeysPair.keys.stretchedKey, productKey.key) } : {}),
          }
        : {}),
      keys: initial,
      deviceId: input.deviceId,
      deviceName: input.deviceName,
    },
    server.fetcher,
  );
  if (session.account.id !== accountId) throw new Error('The server made the account under another id.');
  return { session, productKey, recoveryKey };
}

export type OpenedProductKey =
  /**
   * This product's key, from its box. `rootChanged`: the root is not the one
   * this device last pinned. `mustReplace`: the recovery key leaked, or this
   * device's key reached a new root with no binding, and this product
   * replaces its key now (`replaceProductKey`), if it vouches for it.
   * `rootSeen`: someone else opened the root (`RootSeen`), and could again
   * until it is replaced (`replaceAccountRoot`); the product says so.
   * `outcome`: whether the root's word for the key checked, was made here, or
   * is missing; an unbound key is read with and never written under.
   * `previousKey`: another device replaced the key this device held, and the
   * chain reached the new one; the old key opens what is not moved yet. With
   * `rootChanged` and no `previousKey`, a key other than the one held is a new
   * chain under a root confirmed here (a start over): what the held key opens
   * goes across as items.
   */
  | {
      status: 'open';
      productKey: ProductKey;
      rootChanged: boolean;
      mustReplace: boolean;
      rootSeen: RootSeen[];
      outcome: BindingOutcome;
      previousKey?: CryptoKey;
    }
  /**
   * This product had no key on the account, and now has one. `tookOtherKey`:
   * another device of this product sealed its key first, and this device must
   * seal what it holds under `productKey.key` instead of its own.
   */
  | { status: 'joined'; productKey: ProductKey; tookOtherKey: boolean; rootSeen: RootSeen[]; outcome: BindingOutcome }
  /**
   * The account has no root. Keyrook Authenticator goes on as before; any other
   * product tells the person and calls `createAccountRoot`.
   */
  | { status: 'no-root' }
  /**
   * This product's key is sealed to an earlier root: another product replaced
   * the root. A device of this product that holds the key confirms the new
   * one (`sealToRoot`), or approves this device.
   */
  | { status: 'awaiting-confirmation'; root: string }
  /**
   * The root opened is one this device never had. It is taken only once the
   * person types the recovery key here, or compares a code with a device
   * already on it: then `openProductKey` again with `rootConfirmed`.
   */
  | { status: 'confirm-root'; root: string }
  /** Nothing was taken or written: the box does not belong to this account as this device knows it (`RefusedReason`). */
  | { status: 'refused'; reason: RefusedReason };

/**
 * Opens this product's key after signing in: with the password's keys, or a
 * root opened with the recovery key. The root's public half is the one the
 * private half just opened, never the one the server reports; a server that
 * reports another is caught here.
 *
 * The root is held to the device's own record of roots (`pinned.roots`): one
 * it moved off is refused, and one it never had is taken only with
 * `recoveryKeyTyped`, `rootConfirmed`, or `startedOver` for the root it made. The key in the box is held to the
 * root's word for it, and to `held`, the key this device vouches for: a
 * device takes another key only through the chain from its own, or, under a
 * root confirmed here just now, as a first sign-in takes one whose binding
 * checks under it: a start over begins a new chain.
 */
export async function openProductKey(
  api: HttpSyncAdapter,
  input: {
    accountId: string;
    product: string;
    unlockWith: { keys: AccountKeys } | { root: AccountRoot };
    /**
     * A key this product already holds on this device: Keyrook Authenticator's
     * vault key, sealed as its first key on an account another product made.
     * Bound only with `existingKeyVouched`.
     */
    existingKey?: CryptoKey;
    /** This device vouches for `existingKey`: it is its own, held here before. */
    existingKeyVouched?: boolean;
    /** The key this device holds of this product and vouches for, if any. */
    held?: HeldKey;
    /**
     * The root this device last pinned, if it has been signed in before, and
     * the roots it took, oldest first, as it keeps them itself. Never the
     * server's pin.
     */
    pinned?: { root: string; roots?: string[] };
    /**
     * The recovery key was typed on this device just now. With `unlockWith:
     * { root }`, the root it opened, it also confirms that root.
     */
    recoveryKeyTyped?: boolean;
    /**
     * A root this device never had, confirmed here by its public half: a code
     * compared with a device on it, or made here. It confirms that root alone,
     * never another the server answers with next.
     */
    rootConfirmed?: { by: RootConfirmation; root: string };
    /**
     * What this device made when it asked to start the account over, kept
     * until an open takes it (`productKey.root` is its root). Under that root
     * it stands in for `held`, and confirms the root.
     */
    startedOver?: StartedOverKey;
    /**
     * Open an existing product box only: if the server reports no box, refuse
     * with `hidden` rather than creating and binding a new key.
     */
    existingOnly?: boolean;
    /**
     * A key this device previously saw `mustReplace: true` for (even when unvouched):
     * if the box opens to this same key, `mustReplace` stays true even if the server
     * stops sending the flag, so `openProductKey` never refreshes its pin or binds it.
     */
    mustReplaceKey?: CryptoKey;
  },
): Promise<OpenedProductKey> {
  assertProductName(input.product);
  const held = await api.accountKeys();
  assertSameAccount(held, input.accountId);
  if (!held.root) {
    // A server can hide a root to make a product seal to a second one; a
    // device that has seen the root knows better (section 4).
    if (input.pinned) throw new Error('The server says this account has no root key, but this device has seen one.');
    return { status: 'no-root' };
  }
  const root = await rootFrom(held, input.accountId, input.unlockWith);
  return withRoot(api, held, root, { ...input, recoveryKeyOpened: input.recoveryKeyTyped === true && 'root' in input.unlockWith });
}

async function rootFrom(
  held: AccountKeysResponse,
  accountId: string,
  unlockWith: { keys: AccountKeys } | { root: AccountRoot },
): Promise<AccountRoot> {
  let root: AccountRoot;
  if ('root' in unlockWith) {
    root = unlockWith.root;
  } else {
    if (!held.root?.passwordWrap) throw new Error('This account has no password to open its keys with.');
    root = await openRootWithPassword(held.root.passwordWrap, unlockWith.keys, accountId);
  }
  if (root.publicKey !== held.root!.publicKey) {
    throw new Error('The server reported an account key other than the one that opened.');
  }
  return root;
}

interface WithRootInput {
  accountId: string;
  product: string;
  existingKey?: CryptoKey;
  existingKeyVouched?: boolean;
  held?: HeldKey;
  pinned?: { root: string; roots?: string[] };
  recoveryKeyTyped?: boolean;
  /** The root was opened by the recovery key typed here, so the recovery key confirms it. */
  recoveryKeyOpened?: boolean;
  rootConfirmed?: { by: RootConfirmation; root: string };
  startedOver?: StartedOverKey;
  existingOnly?: boolean;
  mustReplaceKey?: CryptoKey;
}

async function withRoot(api: HttpSyncAdapter, held: AccountKeysResponse, root: AccountRoot, input: WithRootInput): Promise<OpenedProductKey> {
  const { accountId, product } = input;
  const current = held.root!;
  if (!isGeneration(current.generation)) throw new Error('Malformed key generation.');
  const typedAt = input.recoveryKeyTyped ? Date.now() : null;
  const place = placeOf(accountId, product);

  // The root this device trusts is the one its own record names; an empty record beside a pinned root is that root.
  const record = input.pinned?.roots?.length ? await assertRootRecord(input.pinned.roots) : input.pinned ? [input.pinned.root] : [];
  const standing = record.length === 0 ? 'new' : rootStanding(record, root.publicKey);
  // What this device made to start the account over counts under the root it made, and under no other.
  const madeHere = input.startedOver && input.startedOver.root === root.publicKey ? input.startedOver : undefined;
  // A confirmation names the root it confirmed: another root the server answers with is not confirmed by it.
  const confirmedBy =
    input.rootConfirmed && input.rootConfirmed.root === root.publicKey
      ? input.rootConfirmed.by
      : input.recoveryKeyOpened
        ? ('recovery-key' as const)
        : madeHere
          ? ('made-here' as const)
          : undefined;
  // Under the root it made, the device holds the key it made with it, and nothing it held before.
  const holding: HeldKey | undefined = madeHere ? { key: madeHere.key, generation: null } : input.held;
  let roots: string[];
  try {
    roots = takeRoot(record, root.publicKey, confirmedBy);
  } catch (error) {
    if (error instanceof OlderRootRefused) return { status: 'refused', reason: 'older-root' };
    if (error instanceof NewRootUnconfirmed) return { status: 'confirm-root', root: root.publicKey };
    throw error;
  }
  // A root this device just moved to carries bindings only as a rotation made them again.
  const newHere = record.length > 0 && standing === 'new';

  if (held.box) {
    if (!isGeneration(held.box.keyGeneration)) return { status: 'refused', reason: 'generation' };
    let key: CryptoKey;
    try {
      key = await openProductBox(held.box.box, root, accountId, product);
    } catch (error) {
      // Sealed to a root this one is not. Only a device that holds the key
      // can seal it again, and only after the person confirms there.
      if (error instanceof DecryptionError) return { status: 'awaiting-confirmation', root: root.publicKey };
      throw error;
    }
    const value = await productKeyDigest(product, key);
    const served = held.box.binding ? bindingOf(held.box.binding) : null;
    const links = (held.box.chain ?? []).map(bindingOf);
    let outcome: BindingOutcome;
    let chain: KeyBinding[] = [];
    let keyGeneration = held.box.keyGeneration;
    let vouched = false;
    let previousKey: CryptoKey | undefined;
    let replacedChecks = holding?.replacedChecks ?? [];
    let mustReplace = held.box.mustReplace === true;
    if (input.mustReplaceKey && (await productKeyDigest(product, input.mustReplaceKey)) === value) {
      mustReplace = true;
    }

    if (served) {
      // The binding is for the key in the box, at the generation the box is at, or it is no binding of this box.
      if (served.value !== value || !isGeneration(served.generation) || served.generation !== held.box.keyGeneration) {
        return { status: 'refused', reason: 'binding' };
      }
      const back = await chainBack(root, place, served, links);
      if (!back) return { status: 'refused', reason: 'binding' };
      chain = back;
    }

    if (holding) {
      const mine = await productKeyDigest(product, holding.key);
      if (mine === value) {
        if (holding.generation !== null && holding.generation !== held.box.keyGeneration) return { status: 'refused', reason: 'generation' };
        // A replacement flagged on an earlier open stays required until this key is replaced, even if the server drops the flag.
        if (holding.mustReplace === true) mustReplace = true;
        // The key made with the root to start over begins a new chain, at the generation the start over took effect at.
        const bindAt = madeHere ? (mustReplace ? null : held.box.keyGeneration) : newHere || mustReplace ? null : holding.generation;
        vouched = true;
        if (served) {
          outcome = 'checked';
          keyGeneration = served.generation;
          chain = mergeChain(await checkedLinks(root, place, holding.chain ?? []), chain);
        } else if (bindAt === null) {
          // Under a root this device just moved to, a key with no binding is
          // replaced, never bound: the rotation was after a leak, or its
          // binding was stripped. A key flagged to be replaced is never bound.
          outcome = 'unbound';
          if (newHere && !madeHere) mustReplace = true;
        } else {
          const own = (holding.chain ?? []).at(-1);
          const previous = own && own.value === value ? own.previous : '';
          const made: KeyBinding = {
            generation: bindAt,
            value,
            previous,
            tag: await makeBinding(root, { ...place, generation: bindAt, value, previous }),
          };
          try {
            await api.putKeyBinding({
              rootGeneration: current.generation,
              keyGeneration: made.generation,
              keyCheck: await deriveProductKeyCheck(product, key),
              previous,
              tag: made.tag,
            });
            outcome = 'made';
            chain = [...(await checkedLinks(root, place, holding.chain ?? [])).filter((link) => link.value !== value), made];
          } catch (error) {
            // The server's row says another: nothing is bound, and the key stays as it was.
            if (!(error instanceof SyncHttpError) || error.status !== 409) throw error;
            outcome = 'unbound';
          }
        }
      } else {
        // Another key: taken through the chain from this device's own.
        if ((holding.chain ?? []).some((link) => link.value === value)) return { status: 'refused', reason: 'behind' };
        if (!served) return { status: 'refused', reason: 'chain' };
        const path = await chainFrom(root, place, { value: mine, generation: holding.generation }, served, links);
        if (path) {
          outcome = 'checked';
          vouched = true;
          keyGeneration = served.generation;
          chain = mergeChain(await checkedLinks(root, place, holding.chain ?? []), mergeChain(chain, path));
          previousKey = holding.key;
          replacedChecks = [...replacedChecks, await deriveProductKeyCheck(product, holding.key)];
        } else if (newHere) {
          // A root the person confirmed here just now starts a fresh memory: a
          // start over begins a new chain under it, and only whoever holds that
          // root could have bound this key. Taken as a first sign-in takes it;
          // the key held here replaced nothing under this root, so it is no
          // previous key, and what it opens goes across as items.
          outcome = 'checked';
          vouched = true;
          keyGeneration = served.generation;
          replacedChecks = [];
        } else {
          return { status: 'refused', reason: 'chain' };
        }
      }
    } else if (served) {
      // A device that held nothing takes the generation and the head from the binding it checked, never the bare number.
      outcome = 'checked';
      vouched = true;
      keyGeneration = served.generation;
    } else {
      outcome = 'unbound';
    }

    const pin = await openRootPin(key, held.box.pin, accountId, product);
    const samePin = pin.root === root.publicKey;
    // What a pin said about the recovery key was about the root it named.
    const sheetVerifiedAt = typedAt ?? (samePin ? pin.sheetVerifiedAt : null);
    if (outcome !== 'unbound' && !mustReplace && (!samePin || sheetVerifiedAt !== pin.sheetVerifiedAt)) {
      // The box opened with the root the password or recovery key just
      // opened, so that root is the one to pin. Nothing is written from a key
      // nobody vouches for, or one flagged to be replaced.
      const updated = await api.updateBox({
        box: held.box.box,
        pin: await sealRootPin(key, { root: root.publicKey, sheetVerifiedAt }, accountId, product),
        keyCheck: await deriveProductKeyCheck(product, key),
        rootGeneration: current.generation,
        keyGeneration,
      });
      if (updated.box && (!isGeneration(updated.box.keyGeneration) || updated.box.keyGeneration !== keyGeneration)) {
        return { status: 'refused', reason: 'generation' };
      }
    }
    return {
      status: 'open',
      productKey: {
        accountId,
        product,
        key,
        keyGeneration,
        root: root.publicKey,
        rootGeneration: current.generation,
        sheetVerifiedAt,
        vouched,
        chain,
        roots,
        replacedChecks,
        ...(mustReplace ? { mustReplace: true } : {}),
      },
      // The device's own record says whether the root changed; the server's pin, only where there is none.
      rootChanged: record.length > 0 ? standing !== 'current' : !samePin,
      mustReplace,
      rootSeen: held.rootSeen ?? [],
      outcome,
      ...(previousKey ? { previousKey } : {}),
    };
  }

  // A device that holds a key of this product — or a caller checking an existing box only — is never given a new one: the box was hidden.
  if (holding || input.existingOnly) return { status: 'refused', reason: 'hidden' };
  const key = input.existingKey ?? (await generateDataKey());
  const vouch = !input.existingKey || input.existingKeyVouched === true;
  const binding = vouch ? await firstBinding(root, accountId, product, key) : null;
  try {
    const created = await api.createBox({
      box: await sealProductBox(key, root.publicKey, accountId, product),
      pin: await sealRootPin(key, { root: root.publicKey, sheetVerifiedAt: typedAt }, accountId, product),
      keyCheck: await deriveProductKeyCheck(product, key),
      rootGeneration: current.generation,
      ...(binding ? { binding: sent(binding) } : {}),
    });
    return {
      status: 'joined',
      productKey: {
        accountId,
        product,
        key,
        keyGeneration: binding ? 1 : isGeneration(created.box?.keyGeneration) ? created.box.keyGeneration : 1,
        root: root.publicKey,
        rootGeneration: current.generation,
        sheetVerifiedAt: typedAt,
        vouched: vouch,
        chain: binding ? [binding] : [],
        roots,
        replacedChecks: [],
      },
      tookOtherKey: false,
      rootSeen: held.rootSeen ?? [],
      outcome: binding ? 'made' : 'unbound',
    };
  } catch (error) {
    if (!(error instanceof SyncHttpError) || error.status !== 409) throw error;
    // Another device of this product joined first: one key per product, and
    // it is that one (section 5). Opened, not made: this device vouches for
    // it only if its binding checks.
    const again = await api.accountKeys();
    assertSameAccount(again, accountId);
    if (!again.box || again.root?.publicKey !== root.publicKey) throw error;
    const opened = await withRoot(api, again, root, { ...input, existingKey: undefined, existingKeyVouched: undefined, held: undefined, pinned: { root: root.publicKey, roots } });
    return opened.status === 'open'
      ? { status: 'joined', productKey: opened.productKey, tookOtherKey: true, rootSeen: opened.rootSeen, outcome: opened.outcome }
      : opened;
  }
}

/**
 * Checks the recovery key typed whole on this product's screen: it must open
 * the account's root here, the root the server reports. Returns that root, for
 * `openProductKey` with `recoveryKeyTyped`, which is what records on this
 * product's own pin that the recovery key protects it. The server is told as
 * well, only so that nobody is reminded to look for it for a while.
 */
export async function checkRecoveryKey(api: HttpSyncAdapter, accountId: string, recoveryKey: string): Promise<AccountRoot> {
  const held = await api.accountKeys();
  assertSameAccount(held, accountId);
  if (!held.root?.recoveryWrap) throw new Error('This account has no recovery key yet.');
  let root: AccountRoot;
  try {
    root = await openRootWithRecoveryKey(held.root.recoveryWrap, recoveryKey, accountId);
  } catch (error) {
    if (error instanceof DecryptionError) throw new Error('That recovery key does not open this account.');
    throw error;
  }
  if (root.publicKey !== held.root.publicKey) throw new Error('The server reported an account key other than the one that opened.');
  await api.recoveryChecked({ rootRecoveryAuthHash: await deriveRecoveryAuthHash(recoveryKey) });
  return root;
}

/**
 * Gives an account without a root its root, from a product that is not its
 * first: the person was told, signed in again, and chose to (section 4). The
 * recovery key it is wrapped under is the one the account already has — typed
 * again, and checked with the server without opening the old kit's wrap — or a
 * new one, returned once.
 */
export async function createAccountRoot(
  api: HttpSyncAdapter,
  input: {
    accountId: string;
    product: string;
    /** The password's keys, on an account with a password. */
    keys?: AccountKeys;
    /** A fresh sign-in with the provider, on an account without one. */
    reauth?: ProviderTicket;
    /** On an account with a second step, beside the password or the sign-in (`secondStepProof`). */
    secondStep?: SecondStepProof;
    /** The recovery key the account already has, if the person has it. */
    recoveryKey?: string;
    existingKey?: CryptoKey;
    /** This device vouches for `existingKey`: it is its own, held here before. */
    existingKeyVouched?: boolean;
  },
): Promise<{ opened: OpenedProductKey; recoveryKey: string | null }> {
  assertProductName(input.product);
  const root = await newAccountRoot();
  const sheet = input.recoveryKey ?? generateRecoveryKey();
  try {
    await api.createRoot({
      publicKey: root.publicKey,
      rootCheck: await deriveRootCheck(root),
      passwordWrap: input.keys ? await wrapRootUnderPassword(root, input.keys, input.accountId) : null,
      recoveryWrap: await wrapRootUnderRecoveryKey(root, sheet, input.accountId),
      recoveryAuthHash: await deriveRecoveryAuthHash(sheet),
      ...(input.recoveryKey !== undefined ? { keepsRecoveryKey: true } : {}),
      ...(input.keys ? { authHash: input.keys.authHash } : {}),
      ...(input.reauth ? { reauth: input.reauth } : {}),
      ...(input.secondStep ? { secondStep: input.secondStep } : {}),
    });
  } catch (error) {
    // Another device made the root first: open that one instead.
    if (error instanceof SyncHttpError && error.status === 409 && input.keys) {
      const opened = await openProductKey(api, {
        accountId: input.accountId,
        product: input.product,
        unlockWith: { keys: input.keys },
        ...(input.existingKey ? { existingKey: input.existingKey, existingKeyVouched: input.existingKeyVouched === true } : {}),
      });
      return { opened, recoveryKey: null };
    }
    throw error;
  }
  const held = await api.accountKeys();
  assertSameAccount(held, input.accountId);
  const opened = await withRoot(api, held, await rootFrom(held, input.accountId, { root }), {
    accountId: input.accountId,
    product: input.product,
    ...(input.existingKey ? { existingKey: input.existingKey, existingKeyVouched: input.existingKeyVouched === true } : {}),
    // Made here, or typed here and checked against the account's.
    recoveryKeyTyped: true,
    rootConfirmed: { by: 'made-here', root: root.publicKey },
  });
  return { opened, recoveryKey: input.recoveryKey === undefined ? sheet : null };
}

/**
 * The root's public half, checked with the password. The password opens an
 * older root as readily as the newest, so this alone never makes a device
 * take a root it never had: the person also types the recovery key here, or
 * compares `rootConfirmCode` with a device already on the root.
 */
export async function rootOpenedByPassword(api: HttpSyncAdapter, accountId: string, keys: AccountKeys): Promise<string> {
  const held = await api.accountKeys();
  assertSameAccount(held, accountId);
  if (!held.root) throw new Error('The server says this account has no root key, but this device has seen one.');
  return (await rootFrom(held, accountId, { keys })).publicKey;
}

/**
 * Seals this product's key to the account's current root, which the person
 * confirmed on this device: the recovery key typed here, or a code compared
 * with a device already on it (`rootConfirmCode`). Never on the password
 * alone, and never on the word of another extension (section 4). Only a key
 * this device vouches for is sealed, and it is bound under the root it is
 * sealed to, unless it is flagged to be replaced: then it is replaced next.
 */
export async function sealToRoot(
  api: HttpSyncAdapter,
  productKey: ProductKey,
  confirmed: { root: AccountRoot; by: RootConfirmation },
): Promise<ProductKey> {
  const { accountId, product, key } = productKey;
  if (!productKey.vouched) throw new Error('This key isn’t confirmed yet. Open it on a device where it is, or secure it here.');
  const held = await api.accountKeys();
  assertSameAccount(held, accountId);
  if (!held.root || held.root.publicKey !== confirmed.root.publicKey) {
    throw new Error('The account key is not the one you confirmed. Look again.');
  }
  const roots = takeRoot(productKey.roots ?? [productKey.root], confirmed.root.publicKey, confirmed.by);
  const value = await productKeyDigest(product, key);
  const own = (productKey.chain ?? []).at(-1);
  const previous = own && own.value === value ? own.previous : '';
  const mustReplace = held.box?.mustReplace === true || productKey.mustReplace === true;
  const binding =
    mustReplace
      ? null
      : {
          generation: productKey.keyGeneration,
          value,
          previous,
          tag: await makeBinding(confirmed.root, { ...placeOf(accountId, product), generation: productKey.keyGeneration, value, previous }),
        };
  const updated = await api.updateBox({
    box: await sealProductBox(key, confirmed.root.publicKey, accountId, product),
    pin: await sealRootPin(key, { root: confirmed.root.publicKey, sheetVerifiedAt: null }, accountId, product),
    keyCheck: await deriveProductKeyCheck(product, key),
    rootGeneration: held.root.generation,
    keyGeneration: productKey.keyGeneration,
    ...(binding ? { binding: sent(binding) } : {}),
  });
  const { mustReplace: _mustReplace, ...rest } = productKey;
  return {
    ...rest,
    keyGeneration: isGeneration(updated.box?.keyGeneration) ? updated.box.keyGeneration : productKey.keyGeneration,
    root: confirmed.root.publicKey,
    rootGeneration: held.root.generation,
    sheetVerifiedAt: null,
    chain: binding ? [binding] : [],
    roots,
    ...(mustReplace ? { mustReplace: true } : {}),
  };
}

/**
 * Keyrook Authenticator wraps its key under the password again, so its older
 * builds keep signing in (section 7). `retired`: they can no longer use this
 * account, because the key was replaced or the account started over. Never
 * from a key this device does not vouch for: a wrap under the password made
 * from a key the server chose would only launder it.
 */
export async function keepOlderAuthenticatorWorking(
  api: HttpSyncAdapter,
  input: { keys: AccountKeys; productKey: ProductKey },
): Promise<'wrapped' | 'retired'> {
  if (input.productKey.product !== AUTHENTICATOR) throw new Error('Only Keyrook Authenticator has older builds to keep working.');
  if (!input.productKey.vouched) throw new Error('This key isn’t confirmed yet. Open it on a device where it is, or secure it here.');
  try {
    await api.wrapProtectedKey({
      authHash: input.keys.authHash,
      protectedKey: await wrapDataKey(input.keys.stretchedKey, input.productKey.key),
      keyCheck: await deriveKeyCheck(input.productKey.key),
    });
    return 'wrapped';
  } catch (error) {
    if (error instanceof SyncHttpError && error.status === 409) return 'retired';
    throw error;
  }
}

/** A replacement's new box, its binding with the old key as previous, and the old key sealed under the new one. */
async function replacementOf(root: AccountRoot, productKey: ProductKey, generation: number) {
  const { accountId, product } = productKey;
  const key = await generateDataKey();
  const value = await productKeyDigest(product, key);
  const previous = await productKeyDigest(product, productKey.key);
  const binding: KeyBinding = {
    generation: generation + 1,
    value,
    previous,
    tag: await makeBinding(root, { ...placeOf(accountId, product), generation: generation + 1, value, previous }),
  };
  return {
    key,
    binding,
    request: {
      box: await sealProductBox(key, root.publicKey, accountId, product),
      pin: await sealRootPin(key, { root: root.publicKey, sheetVerifiedAt: productKey.sheetVerifiedAt }, accountId, product),
      keyCheck: await deriveProductKeyCheck(product, key),
      previousKeyCheck: await deriveProductKeyCheck(product, productKey.key),
      keyGeneration: generation,
      binding: sent(binding),
      // The previous key stays with the box, under the new one, until every record is moved.
      previous: await sealDataKey(key, productKey.key),
    },
  };
}

function assertRootHeld(root: AccountRoot, productKey: ProductKey, held: AccountKeysResponse): void {
  // A root this product has not confirmed is not one to seal a new key to.
  if (!held.root || held.root.publicKey !== productKey.root || root.publicKey !== productKey.root) {
    throw new Error('The account’s root key changed. Open this product’s key again before replacing it.');
  }
}

/**
 * Replaces this product's key, after the recovery key leaked (`mustReplace`,
 * the key design's section 5): whoever read the recovery key could have opened
 * the old key, and everything sealed under it. Only from a key this device
 * vouches for, with the root in hand: the new key is bound in the same
 * request, with the old one as previous, and the old key is never bound.
 *
 * Returns the new key and the previous one. The order after this matters, or
 * records are lost: keep the previous key; open every record with it, seal it
 * again under the new key and push it with a higher revision; only when every
 * record is pushed, forget the previous key (`dropPreviousKey`). Until then, a
 * record this device pulls may still be sealed under the previous key, and the
 * server keeps it sealed under the new one (`openPreviousKey`).
 *
 * The new box is sealed to the root this product pinned, and the server
 * refuses it unless that is the account's root now. Each family's member key
 * this product holds is put under the new key once the box is replaced, as
 * the product's pin of each family is when it next opens it
 * (`openFamily`'s `previousKey`). So are the account's contact key and this
 * product's pins of emergency contacts: each that opens under the old key,
 * as the same contact key, is sealed again under the new one. One that does
 * not open stays as it is, and is opened from the root again, or compared
 * again.
 */
export async function replaceProductKey(
  api: HttpSyncAdapter,
  productKey: ProductKey,
  root: AccountRoot,
): Promise<{ productKey: ProductKey; previousKey: CryptoKey }> {
  const { accountId, product } = productKey;
  assertProductName(product);
  // From a key nobody vouches for, a replacement would carry the server's keys under a bound one.
  if (!productKey.vouched) throw new Error('This key isn’t confirmed yet. Open it on a device where it is, or secure it here.');
  const held = await api.accountKeys();
  assertSameAccount(held, accountId);
  if (!held.root || !held.box) throw new Error('This product has no key on this account yet.');
  assertRootHeld(root, productKey, held);
  // Opened before anything changes: one that does not open stops it here.
  const members: { orgId: string; member: MemberKey }[] = [];
  for (const entry of held.memberKeyBoxes ?? []) {
    try {
      members.push({ orgId: entry.orgId, member: await openMemberKeyWithProduct(entry.box as unknown as SealedBox, productKey.key, entry.orgId, accountId, product) });
    } catch {
      throw new Error('Your key for your family does not open with this app’s key. Nothing was changed.');
    }
  }
  const emergency = await emergencyUnder(api, productKey);
  const next = await replacementOf(root, productKey, productKey.keyGeneration);
  const updated = await api.replaceBox({ ...next.request, rootGeneration: held.root.generation });
  assertSameAccount(updated, accountId);
  for (const { orgId, member } of members) {
    await api.putOrgProductBox(orgId, product, { box: { ...(await sealMemberKeyUnderProduct(member, next.key, orgId, accountId, product)) } });
  }
  await carryEmergency(api, emergency, next.key, accountId, product);
  const { mustReplace: _mustReplace, ...keptProductKey } = productKey;
  const keptChain = await checkedLinks(root, placeOf(accountId, product), productKey.chain ?? []);
  return {
    productKey: {
      ...keptProductKey,
      key: next.key,
      keyGeneration: next.binding.generation,
      rootGeneration: held.root.generation,
      vouched: true,
      chain: [...keptChain, next.binding],
      replacedChecks: [...(productKey.replacedChecks ?? []), next.request.previousKeyCheck],
    },
    previousKey: productKey.key,
  };
}

/** The account's contact key and this product's pins of contacts, as they open under the key about to be replaced. */
async function emergencyUnder(api: HttpSyncAdapter, productKey: ProductKey): Promise<{ contact: ContactKey | null; pins: { contactId: string; pin: ContactPin }[] }> {
  const { accountId, product, key } = productKey;
  const state = await api.emergency();
  let contact: ContactKey | null = null;
  if (state.myKey?.box) {
    try {
      const opened = await openContactKeyWithProduct(boxFrom(state.myKey.box), key, accountId, product);
      // The same key the server lists, or it is not carried: the root opens the account's own.
      if (opened.publicKey === state.myKey.publicKey) contact = opened;
    } catch (error) {
      if (!(error instanceof DecryptionError)) throw error;
    }
  }
  const pins: { contactId: string; pin: ContactPin }[] = [];
  for (const entry of state.pins) {
    if (entry.product !== product) continue;
    try {
      pins.push({ contactId: entry.contactId, pin: await openContactPin(key, boxFrom(entry.box), accountId, entry.contactId, product) });
    } catch (error) {
      if (!(error instanceof DecryptionError)) throw error;
    }
  }
  return { contact, pins };
}

/** Seals what `emergencyUnder` opened again under the new key. A contact gone since keeps no pin. */
async function carryEmergency(
  api: HttpSyncAdapter,
  under: { contact: ContactKey | null; pins: { contactId: string; pin: ContactPin }[] },
  key: CryptoKey,
  accountId: string,
  product: string,
): Promise<void> {
  if (under.contact) {
    await api.putContactKey({ publicKey: under.contact.publicKey, productBoxes: [{ product, box: wire(await sealContactKeyUnderProduct(under.contact, key, accountId, product)) }] });
  }
  for (const { contactId, pin } of under.pins) {
    try {
      await api.putContactPin(contactId, product, wire(await sealContactPin(key, pin, accountId, contactId, product)));
    } catch (error) {
      if (!(error instanceof SyncHttpError) || error.status !== 404) throw error;
    }
  }
}

/**
 * Secures a key nobody vouches for, at the person's choice: a new key made
 * here, bound with the root in hand at the server's generation plus one,
 * with the unbound key as previous. It carries items, never keys: no family's
 * member key, contact key, link key or agents' authority sealed under the old
 * key is sealed under the new one, since the old key may be the server's.
 *
 * While agents or a link use the key it is not offered, and `andEnd` is the
 * person's explicit choice to end them: each link is ended here, and the
 * server ends the agents with the old key. The caller moves every item from
 * `previousKey` to the new key only once every record opened, and then calls
 * `dropPreviousKey`; a sitting that stops midway finds the previous key with
 * the box (`openPreviousKey`) and goes on.
 */
export async function secureProductKey(
  api: HttpSyncAdapter,
  productKey: ProductKey,
  root: AccountRoot,
  uses: { agents: boolean; links: string[]; andEnd?: boolean },
): Promise<{ productKey: ProductKey; previousKey: CryptoKey }> {
  const { accountId, product } = productKey;
  assertProductName(product);
  if ((uses.agents || uses.links.length > 0) && uses.andEnd !== true) {
    throw new Error('Agents or a link use this key. Securing it here ends them: choose Secure and end, or open Passhold where it is signed in.');
  }
  const held = await api.accountKeys();
  assertSameAccount(held, accountId);
  if (!held.root || !held.box) throw new Error('This product has no key on this account yet.');
  assertRootHeld(root, productKey, held);
  // The box must still hold the key being secured: the server's number is harmless to a key just made.
  const inBox = await openProductBox(held.box.box, root, accountId, product);
  if ((await productKeyDigest(product, inBox)) !== (await productKeyDigest(product, productKey.key))) {
    throw new Error('This product’s key changed. Look again.');
  }
  if (uses.andEnd === true) for (const link of uses.links) await api.deleteLink(link);
  if (!isGeneration(held.box.keyGeneration)) throw new Error('Malformed key generation.');
  const next = await replacementOf(root, productKey, held.box.keyGeneration);
  const updated = await api.replaceBox({ ...next.request, rootGeneration: held.root.generation });
  assertSameAccount(updated, accountId);
  const { mustReplace: _mustReplace, ...keptProductKey } = productKey;
  return {
    productKey: {
      ...keptProductKey,
      key: next.key,
      keyGeneration: next.binding.generation,
      rootGeneration: held.root.generation,
      vouched: true,
      chain: [next.binding],
      replacedChecks: [...(productKey.replacedChecks ?? []), next.request.previousKeyCheck],
    },
    previousKey: productKey.key,
  };
}

/** The key the last replacement replaced, as the server keeps it beside the box: sealed under the key in use. */
export function openPreviousKey(productKey: ProductKey, previous: SealedBox): Promise<CryptoKey> {
  return openDataKey(productKey.key, previous);
}

/** Every record is under the key in use: the previous key, kept with the box, goes. */
export async function dropPreviousKey(api: HttpSyncAdapter, productKey: ProductKey): Promise<void> {
  await api.dropPreviousKey({ keyCheck: await deriveProductKeyCheck(productKey.product, productKey.key), keyGeneration: productKey.keyGeneration });
}

/**
 * After the server went back (`refused` with `behind`): its box holds a key
 * this device replaced. This device sends back its own box and pin, and the
 * chain from that key to its own, each link checked under the root in hand.
 * The server takes it only once it has announced a restore, and only with the
 * check of the key its row holds, which this device kept.
 */
export async function restoreProductKey(api: HttpSyncAdapter, productKey: ProductKey, root: AccountRoot): Promise<ProductKey> {
  const { accountId, product, key } = productKey;
  if (!productKey.vouched) throw new Error('This key isn’t confirmed yet. Open it on a device where it is, or secure it here.');
  const held = await api.accountKeys();
  assertSameAccount(held, accountId);
  if (!held.root || !held.box) throw new Error('This product has no key on this account yet.');
  assertRootHeld(root, productKey, held);
  const restored = await productKeyDigest(product, await openProductBox(held.box.box, root, accountId, product));
  let restoredKeyCheck: string | undefined;
  for (const check of productKey.replacedChecks ?? []) if ((await keyCheckDigest(check)) === restored) restoredKeyCheck = check;
  if (!restoredKeyCheck) throw new Error('This product’s key changed. Look again.');
  const place = placeOf(accountId, product);
  const value = await productKeyDigest(product, key);
  const head = (productKey.chain ?? []).at(-1);
  if (!head || head.value !== value) throw new Error('This key isn’t confirmed yet. Open it on a device where it is, or secure it here.');
  const path = await chainFrom(root, place, { value: restored, generation: null }, head, productKey.chain ?? []);
  if (!path) throw new Error('This product’s key changed. Look again.');
  const updated = await api.restoreKeys({
    box: await sealProductBox(key, root.publicKey, accountId, product),
    pin: await sealRootPin(key, { root: root.publicKey, sheetVerifiedAt: productKey.sheetVerifiedAt }, accountId, product),
    keyCheck: await deriveProductKeyCheck(product, key),
    restoredKeyCheck,
    rootGeneration: held.root.generation,
    keyGeneration: head.generation,
    binding: sent(head, path.slice(0, -1)),
  });
  assertSameAccount(updated, accountId);
  return { ...productKey, keyGeneration: head.generation, rootGeneration: held.root.generation };
}

/**
 * The approving device's side of a pairing: its product's key, wrapped for
 * the requester the person confirmed. Only a key this device vouches for is
 * handed over; one the server's box alone gave would be passed on as the
 * account's.
 */
export function pairProductKey(productKey: ProductKey, approver: PairingKeys, pairingId: string, requesterKey: string): Promise<SealedBox> {
  if (!productKey.vouched) throw new Error('This key isn’t confirmed yet. Open it on a device where it is, or secure it here.');
  return wrapProductKeyForPairing(productKey.product, productKey.accountId, productKey.key, approver, pairingId, requesterKey);
}

/**
 * The requesting device's side: the key the approver it confirmed handed
 * over, which it vouches for from now on. Its generation and place in the
 * chain are not known until a binding of it checks, so it is held with none
 * (`HeldKey.generation` null) and binds nothing until then.
 */
export async function takePairedProductKey(
  input: { product: string; accountId: string; requester: PairingKeys; pairingId: string; approverKey: string; box: SealedBox },
): Promise<HeldKey> {
  const key = await unwrapPairedProductKey(input.product, input.accountId, input.requester, input.pairingId, input.approverKey, input.box);
  return { key, generation: null, chain: [], replacedChecks: [] };
}
