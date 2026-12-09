/**
 * Keyrook Authenticator's key on a Keyrook account, under keys per product
 * and product key binding (keyrook-account's docs/product-key-binding.md).
 *
 * What a device keeps of it is `AccountKeyState`, inside the sealed vault: the
 * root it pinned, every root it moved off (`rootsLeft`), what it vouches for
 * of the current key (`held`, with its chain and replaced checks), and while a
 * replacement is going up, the key it replaced.
 */
import {
  accountRootFor,
  accountRootFromPasskey,
  adoptDataKey,
  authenticatorKeyUses,
  DecryptionError,
  deriveKeyCheck,
  deriveRecoveryAuthHash,
  drainPreviousItems,
  dropPreviousKey,
  exportDataKey,
  fromBase64,
  heldAfter,
  heldKeyOf,
  heldMade,
  heldOf,
  HttpSyncAdapter,
  importDataKey,
  isGeneration,
  isWellFormedRecoveryKey,
  keepOlderAuthenticatorWorking,
  keyDigest,
  keyUnconfirmed,
  keyWritable,
  LINKED_APP,
  openArchivedKey,
  openFamily,
  openLink,
  openPreviousKey,
  openProductKey,
  openRootPin,
  openRootWithRecoveryKey,
  pinnedOf,
  productKeyOfState,
  readArchivedRecords,
  recordToItem,
  replaceProductKey,
  rootsOf,
  rootStanding,
  secureProductKey,
  SyncHttpError,
  syncOnce,
  unwrapDataKey,
  updateAccount,
  type AccountKeys,
  type AccountKeysResponse,
  type AccountKeyState,
  type AccountRoot,
  type BindingOutcome,
  type DrainedItemRev,
  type HeldBinding,
  type Keyring,
  type LoginResponse,
  type PendingStartOver,
  type ProductKey,
  type UnlockedVault,
  type VaultData,
  type VaultFile,
} from '@authx/core';
import { platform } from './platform.js';
import { bindingFirstRun } from './storage.js';
import { accountKeysFor, adapter, noteSessionAccount, PRODUCT } from './sync.js';
import { fail } from '@authx/ui/i18n/errors.js';
import type { KeptArchive, KeySecureView, KeyStanding, PasskeyPrfSent } from '@authx/ui/lib/protocol.js';

export type OpenedAccountKey =
  | {
      kind: 'opened';
      /** The account's key for this product: the vault's key from now on. */
      dataKey: CryptoKey;
      /** Absent while the account has no root, as every account made before 0.4. */
      keys?: AccountKeyState;
      /** The account asks for the key to be replaced (`replaceAccountKey`). */
      mustReplace: boolean;
    }
  | {
      kind: 'confirmRoot';
      root: string;
    };

/** Thrown in place of making this app's key: whatever opened the root opens the one on the account, or nothing. */
export class NoKeyToOpen extends Error {}

/**
 * Talks to the server as any session does, but never makes this app's key on
 * the account: `openProductKey` would, finding none, and only the password
 * knows which key that must be — one made under the root alone would leave
 * every record synced under the old one unreadable.
 */
export class OpeningOnly extends HttpSyncAdapter {
  override createBox(): Promise<never> {
    return Promise.reject(new NoKeyToOpen());
  }
}

export async function keyStateOf(
  productKey: ProductKey,
  options?: {
    outcome?: BindingOutcome;
    beforeHeld?: HeldBinding | null;
    previousKey?: string;
    previousKeyVouched?: boolean;
  },
): Promise<AccountKeyState> {
  if (!isGeneration(productKey.rootGeneration) || !isGeneration(productKey.keyGeneration)) {
    throw new Error('The server reported an invalid key generation.');
  }
  const rootsLeft = (productKey.roots ?? []).filter((root) => root !== productKey.root);
  const digest = await keyDigest(productKey.key);
  const held = options?.outcome
    ? heldAfter(productKey, options.outcome, options.beforeHeld ?? null, digest)
    : heldMade(productKey, digest);
  return {
    accountId: productKey.accountId,
    root: productKey.root,
    ...(rootsLeft.length ? { rootsLeft } : {}),
    rootGeneration: productKey.rootGeneration,
    keyGeneration: productKey.keyGeneration,
    sheetVerifiedAt: productKey.sheetVerifiedAt,
    held,
    ...(options?.previousKey ? { previousKey: options.previousKey } : {}),
    ...(options?.previousKey && options.previousKeyVouched !== undefined
      ? { previousKeyVouched: options.previousKeyVouched }
      : {}),
  };
}

export function productKeyOf(state: AccountKeyState, key: CryptoKey, firstRunAt: number, dueFlag = false): ProductKey {
  const productKey = productKeyOfState(state, key, firstRunAt);
  return dueFlag && !productKey.mustReplace ? { ...productKey, mustReplace: true } : productKey;
}

/** Where this device's product key stands: bound/writable, unconfirmed/read-only, or awaiting replacement. */
export function keyStandingOf(state: AccountKeyState | undefined, firstRunAt: number, dueFlag = false): KeyStanding {
  if (!state) return 'bound';
  if (keyUnconfirmed(state, firstRunAt)) return 'unconfirmed';
  const held = heldOf(state, firstRunAt);
  if (held?.mustReplace || dueFlag) return 'replace';
  return 'bound';
}

/**
 * Opens this product's key with the password or an already-opened root, right
 * after signing in and before the session is kept.
 *
 * Older Authenticator builds' wrap under the password (`protectedKey`) is NOT
 * evidence: older builds wrote it from whatever key the box held. Joining with
 * that wrap passes `existingKeyVouched: false` so the key stays unbound until
 * secured or confirmed; this vault's own local key is vouched (`true`).
 * No unbound key ever writes `keepOlderAuthenticatorWorking`.
 */
export async function openAccountKey(
  api: HttpSyncAdapter,
  input: {
    session: LoginResponse;
    keys?: AccountKeys;
    root?: AccountRoot;
    localKey: CryptoKey;
    pinned?: AccountKeyState;
    recoveryKeyTyped?: boolean;
    rootConfirmed?: { by: 'recovery-key' | 'code'; root: string };
  },
): Promise<OpenedAccountKey> {
  const { session, keys } = input;
  const firstRun = await bindingFirstRun();
  const legacy = keys && session.protectedKey ? await unwrapDataKey(keys.stretchedKey, session.protectedKey) : null;
  const localDigest = await keyDigest(input.localKey);
  const sameAccount = input.pinned?.accountId === session.account.id ? input.pinned : undefined;
  const beforeHeld = sameAccount ? heldOf(sameAccount, firstRun) : null;
  const sameLocalKey = Boolean(beforeHeld && (!beforeHeld.digest || beforeHeld.digest === localDigest));
  const held = sameAccount ? heldKeyOf(input.localKey, beforeHeld, localDigest) : undefined;
  const mustReplaceFlag = await replacementDueFlag();
  const mustReplaceKey =
    !held && sameLocalKey && (beforeHeld?.mustReplace === true || mustReplaceFlag) ? input.localKey : undefined;
  const pinned = pinnedOf(sameAccount);
  const unlockWith = input.root ? { root: input.root } : { keys: keys! };
  const confirmedRoot = input.rootConfirmed?.root ?? (input.recoveryKeyTyped ? input.root?.publicKey : undefined);
  // Only a fresh local key (no prior account state) or an already-vouched key for this account may be bound as existingKey.
  const existingKeyVouched =
    !legacy &&
    (!input.pinned || (Boolean(sameAccount) && beforeHeld?.vouched === true && sameLocalKey && !beforeHeld.mustReplace && !mustReplaceFlag));
  // If this vault already held a rooted key for this account (even unvouched) and is not confirming a new root,
  // a missing server box is hidden — never create/bind a new box on top of it.
  const existingOnly = Boolean(sameAccount && !held && (!confirmedRoot || confirmedRoot === sameAccount.root));

  let opened = await openProductKey(api, {
    accountId: session.account.id,
    product: PRODUCT,
    unlockWith,
    existingKey: legacy ?? input.localKey,
    existingKeyVouched,
    ...(existingOnly ? { existingOnly: true } : {}),
    ...(held ? { held } : {}),
    ...(mustReplaceKey ? { mustReplaceKey } : {}),
    ...(pinned ? { pinned } : {}),
    ...(input.recoveryKeyTyped ? { recoveryKeyTyped: true } : {}),
    ...(input.rootConfirmed ? { rootConfirmed: input.rootConfirmed } : {}),
  });

  // Start-over with no bound key under a newly confirmed root: reopen as a
  // first unlock (read-only, keeping root history and local codes) so the
  // person can secure the vault here. Never on any other refusal or root.
  if (
    opened.status === 'refused' &&
    opened.reason === 'chain' &&
    confirmedRoot &&
    pinned &&
    rootStanding(pinned.roots, confirmedRoot) === 'new'
  ) {
    opened = await openProductKey(api, {
      accountId: session.account.id,
      product: PRODUCT,
      unlockWith,
      existingKey: legacy ?? input.localKey,
      existingKeyVouched: false,
      pinned,
      ...(input.recoveryKeyTyped ? { recoveryKeyTyped: true } : {}),
      ...(input.rootConfirmed ? { rootConfirmed: input.rootConfirmed } : {}),
    });
  }

  switch (opened.status) {
    case 'no-root':
      // As before keys per product. A password account with no root always
      // has its key under the password; one without is not an answer to trust.
      if (!legacy) throw new Error('The server reported an account key other than the one that opened.');
      return { kind: 'opened', dataKey: legacy, mustReplace: false };
    case 'awaiting-confirmation':
      // Another product replaced the root. Only a device that already holds
      // this product's key can seal it to the new one, once the person there
      // confirms it.
      fail('error.keys.awaitingConfirmation');
    case 'confirm-root':
      return { kind: 'confirmRoot', root: opened.root };
    case 'refused':
      fail('error.keys.refused');
    case 'open':
    case 'joined': {
      const openedDigest = await keyDigest(opened.productKey.key);
      const sameOpenedKey = Boolean(sameAccount && (beforeHeld?.digest ? beforeHeld.digest === openedDigest : openedDigest === localDigest));
      const bound = opened.productKey.vouched === true && opened.outcome !== 'unbound';
      const mustReplace =
        (opened.status === 'open' && opened.mustReplace === true) ||
        (sameOpenedKey && (beforeHeld?.mustReplace === true || mustReplaceFlag));
      const productKey: ProductKey = mustReplace ? { ...opened.productKey, mustReplace: true } : opened.productKey;
      // Only a confirmed/vouched key (not awaiting replacement) may wrap itself under the password for older 0.3 builds.
      if (keys && !session.protectedKey && bound && !mustReplace) {
        await keepOlderAuthenticatorWorking(api, { keys, productKey });
      }
      let previousKey = sameOpenedKey ? sameAccount?.previousKey : undefined;
      let previousKeyVouched = sameOpenedKey ? sameAccount?.previousKeyVouched : undefined;
      if (!previousKey && opened.status === 'open' && opened.previousKey) {
        previousKey = await exportDataKey(opened.previousKey);
        const prevDigest = await keyDigest(opened.previousKey);
        previousKeyVouched = (productKey.chain ?? []).some((entry) => entry.value === prevDigest);
      }
      return {
        kind: 'opened',
        dataKey: productKey.key,
        keys: await keyStateOf(productKey, {
          outcome: opened.outcome,
          beforeHeld: sameOpenedKey ? beforeHeld : null,
          ...(previousKey ? { previousKey, previousKeyVouched } : {}),
        }),
        mustReplace,
      };
    }
  }
}

const CHECKED_AT = 'authx.keysCheckedAt';
const DUE = 'authx.keyReplaceDue';
const WAITING = 'authx.startOverWaiting';
const ADDRESS = 'authx.accountAddress';
/** How often a signed-in device asks whether its key must be replaced, a start over waits, or the address moved. */
const CHECK_EVERY_MS = 60 * 60 * 1000;

/** The last answer about a start over, for the account signed in as `email` then. */
interface Waiting {
  email: string | null;
  at: number;
  pending: PendingStartOver | null;
}

/** The account's address as the server last said it, asked while this vault had the address `of`. */
interface Address {
  at: number;
  of: string | null;
  email: string | null;
}

/** What the server holds for the account, with what it says is waiting kept for the pages. */
async function askAccount(data: VaultData): Promise<AccountKeysResponse> {
  const held = await adapter().accountKeys();
  await noteSessionAccount(held.accountId);
  // A server from before 27 October 2026 never makes a start over wait, and
  // does not say.
  const waiting: Waiting = { email: data.account.email, at: Date.now(), pending: held.pendingStartOver ?? null };
  await platform().memory.set(WAITING, waiting);
  // Nor, before migration 12, the address.
  const address: Address = { at: Date.now(), of: data.account.email, email: typeof held.email === 'string' ? held.email : null };
  await platform().memory.set(ADDRESS, address);
  return held;
}

/** An address, as far as one can be told apart from anything else a server might send: RFC 5321's length, one @, nothing invisible. */
const isAddress = (email: string) => email.length <= 254 && /^[^\s@\p{C}]+@[^\s@\p{C}]+$/u.test(email);

/**
 * The account's address, when the server says it is no longer the one this
 * vault has: it was moved on the account page (keyrook-account's U2), which
 * keeps every session. Asked at most hourly, unless `fresh`.
 */
export async function movedAddress(data: VaultData, fresh = false): Promise<string | null> {
  const current = data.account.email;
  if (!current) return null;
  const known = (await platform().memory.get(ADDRESS)) as Address | undefined;
  const remembered = !fresh && known?.of === current && Date.now() - known.at < CHECK_EVERY_MS;
  const said = remembered ? known.email : ((await askAccount(data)).email ?? null);
  if (typeof said !== 'string' || !isAddress(said)) return null;
  return said.toLowerCase() === current.trim().toLowerCase() ? null : said;
}

/** Remembers, for this browser session, that the account asked for a new key. */
export async function markReplacementDue(due: boolean): Promise<void> {
  if (due) await platform().memory.set(DUE, true);
  else await platform().memory.remove(DUE);
}

/** Whether session memory currently notes a pending key replacement. */
export async function replacementDueFlag(): Promise<boolean> {
  return (await platform().memory.get(DUE)) === true;
}

/**
 * Whether the account asks this product for a new key. Asked at most hourly,
 * and remembered once it says yes, until the replacement is done. Never asks
 * for a key this device does not vouch for (unconfirmed keys offer "Secure").
 */
export async function replacementDue(data: VaultData, fresh = false, dataKey?: CryptoKey): Promise<boolean> {
  const state = data.account.keys;
  if (!state) return false;
  const firstRun = await bindingFirstRun();
  const held = heldOf(state, firstRun);
  if (!held) return false;
  if (held.mustReplace || (await platform().memory.get(DUE)) === true) return true;
  if (!fresh) {
    const checkedAt = (await platform().memory.get(CHECKED_AT)) as number | undefined;
    if (checkedAt !== undefined && Date.now() - checkedAt < CHECK_EVERY_MS) return false;
  }
  const server = await askAccount(data);
  await platform().memory.set(CHECKED_AT, Date.now());
  // Another account, another key, or no key of ours: not one this device acts on here.
  // Do NOT require `server.root?.publicKey === state.root`: when the recovery key leaks,
  // the account page rotates the root and sets `mustReplace` in the same transaction while
  // keeping this product's key (same `keyGeneration` and a pin opening under `dataKey`).
  const pinMatches =
    server.box?.mustReplace === true &&
    dataKey !== undefined &&
    (await openRootPin(dataKey, server.box.pin, state.accountId, PRODUCT).then(
      () => true,
      () => false,
    ));
  const due =
    server.accountId === state.accountId &&
    server.box?.mustReplace === true &&
    (server.box.keyGeneration === state.keyGeneration || pinMatches);
  if (due) await markReplacementDue(true);
  return due;
}

/** Marks `mustReplace: true` inside the sealed `AccountKeyState` so writes stop across restarts — even for unvouched keys. */
export function markMustReplaceOnState(data: VaultData, firstRunAt: number, digest?: string): VaultData {
  const state = data.account.keys;
  if (!state) return data;
  const held = heldOf(state, firstRunAt);
  if (!held || held.mustReplace) return data;
  return updateAccount(data, {
    keys: {
      ...state,
      held: {
        ...held,
        mustReplace: true,
        ...(digest && !held.digest ? { digest } : {}),
      },
    },
  });
}

/**
 * A start over asked for with the account's email alone, still waiting its
 * week. Whoever holds the inbox can ask for one; besides the account page, a
 * device still signed in is the only place it can be stopped, so the popup
 * asks too — at most hourly, unless `fresh`.
 */
export async function startOverWaiting(data: VaultData, fresh: boolean): Promise<PendingStartOver | null> {
  const known = (await platform().memory.get(WAITING)) as Waiting | undefined;
  if (!fresh && known && known.email === data.account.email && Date.now() - known.at < CHECK_EVERY_MS) {
    return known.pending;
  }
  return (await askAccount(data)).pendingStartOver ?? null;
}

/** Cancels the start over waiting. Nothing then changes on the account. */
export async function cancelStartOver(data: VaultData): Promise<void> {
  try {
    await adapter().cancelStartOver();
  } catch (error) {
    if (!(error instanceof SyncHttpError && error.status === 404)) throw error;
  }
  const waiting: Waiting = { email: data.account.email, at: Date.now(), pending: null };
  await platform().memory.set(WAITING, waiting);
}

/** Credential ids of unlocking account passkeys on the signed-in account, if any. */
export async function rootPasskeyIds(data: VaultData): Promise<string[]> {
  const state = data.account.keys;
  if (!state) return [];
  try {
    const held = await adapter().accountKeys();
    if (held.accountId !== state.accountId) return [];
    return (held.passkeyWraps ?? []).map((entry) => entry.id);
  } catch {
    return [];
  }
}

/** Opens the account root from a passkey PRF answer, password, or recovery key supplied by the user. */
export async function openTypedRoot(
  data: VaultData,
  typed: { password?: string; recoveryKey?: string; passkey?: PasskeyPrfSent },
): Promise<AccountRoot> {
  const state = data.account.keys;
  if (!state) fail('error.server.noProductKey');
  const api = adapter();
  if (typed.passkey) {
    let prf: Uint8Array | null = null;
    if (typeof typed.passkey.prf === 'string') {
      try {
        const bytes = fromBase64(typed.passkey.prf);
        prf = bytes.length === 32 ? bytes : null;
      } catch {
        prf = null;
      }
    }
    const noUnlock = data.account.method === 'provider' ? 'error.passkey.noUnlockProvider' : 'error.passkey.noUnlock';
    if (!prf || typeof typed.passkey.credentialId !== 'string') fail(noUnlock);
    const unwrapped = await accountRootFromPasskey(api, state.accountId, {
      credentialId: typed.passkey.credentialId,
      prf,
    });
    if (!unwrapped) fail(noUnlock);
    if (state.rootsLeft?.includes(unwrapped.root.publicKey)) fail('error.keys.refused');
    if (unwrapped.root.publicKey !== unwrapped.reportedRoot) {
      throw new Error('The server reported an account key other than the one that opened.');
    }
    return unwrapped.root;
  }
  if (typed.recoveryKey) {
    if (!isWellFormedRecoveryKey(typed.recoveryKey)) fail('error.recoveryKeyMalformed');
    const held = await api.accountKeys();
    if (held.accountId !== state.accountId) throw new Error('The server answered for another account.');
    if (!held.root?.recoveryWrap) fail('error.noAccountSheet');
    try {
      return await openRootWithRecoveryKey(held.root.recoveryWrap, typed.recoveryKey, state.accountId);
    } catch (error) {
      if (error instanceof DecryptionError) fail('error.recoveryKeyWrong');
      throw error;
    }
  }
  if (!typed.password) fail('error.accountPasswordWrong');
  if (!data.account.email) fail('error.notSignedIn');
  const { keys } = await accountKeysFor(data.account.email, typed.password);
  try {
    return await accountRootFor(api, state.accountId, { keys });
  } catch (error) {
    if (error instanceof DecryptionError) fail('error.accountPasswordWrong');
    throw error;
  }
}

/**
 * Replaces this product's key, with the account root in hand, after the
 * account asked for a replacement (e.g. a recovery key or contact leaked).
 * Refuses to replace an unconfirmed key ("Secure" is the path for those).
 */
export async function replaceAccountKey(
  unlocked: UnlockedVault,
  keyring: Keyring,
  root: AccountRoot,
): Promise<{ file: VaultFile; dataKey: CryptoKey; data: VaultData }> {
  const state = unlocked.data.account.keys;
  if (!state) fail('error.server.noProductKey');
  const firstRun = await bindingFirstRun();
  const held = heldOf(state, firstRun);
  if (!held?.vouched) fail('error.keys.unconfirmed');
  if (root.publicKey !== state.root) fail('error.server.rootChanged');

  const api = adapter();
  const currentProductKey = productKeyOf(state, unlocked.dataKey, firstRun);
  const currentDigest = await keyDigest(unlocked.dataKey);
  const priorKeys = new Map<string, { key: CryptoKey; vouched: boolean }>();
  const considerPrior = async (candidate: CryptoKey | null | undefined) => {
    if (!candidate) return;
    const digest = await keyDigest(candidate);
    if (digest === currentDigest) return;
    const named = (currentProductKey.chain ?? []).some((entry) => entry.value === digest);
    const existing = priorKeys.get(digest);
    priorKeys.set(digest, { key: candidate, vouched: Boolean(existing?.vouched || named) });
  };
  if (state.previousKey) await considerPrior(await importDataKey(state.previousKey));
  const serverState = await api.accountKeys();
  const hadServerPrevious = Boolean(serverState.box?.previous);
  if (serverState.box?.previous) {
    // Never overwrite an unopenable server `previous` slot: records sealed under it would be orphaned.
    let serverPrev: CryptoKey;
    try {
      serverPrev = await openPreviousKey(currentProductKey, serverState.box.previous);
    } catch {
      fail('error.keys.refused');
    }
    await considerPrior(serverPrev);
  }
  const drainedRevs = new Map<string, DrainedItemRev>();
  for (const { key: older } of priorKeys.values()) {
    const drained = await drainPreviousItems(api, unlocked.dataKey, older, unlocked.data.sync.deviceId);
    if (!drained.complete) fail('error.keys.refused');
    for (const [id, entry] of drained.revs) {
      const prev = drainedRevs.get(id);
      if (!prev) {
        drainedRevs.set(id, { ...entry });
      } else {
        drainedRevs.set(id, {
          fromRev: entry.fromRev > prev.toRev ? entry.fromRev : prev.fromRev,
          toRev: Math.max(prev.toRev, entry.toRev),
        });
      }
    }
  }
  // Drop the server's `previous` slot ONLY once every prior key has been fully drained.
  if (hadServerPrevious || priorKeys.size > 0) {
    await dropPreviousKey(api, currentProductKey).catch(() => undefined);
  }

  const { productKey, previousKey } = await replaceProductKey(api, currentProductKey, root);
  // The link to Passhold and families move directly onto the new unflagged key (never onto the flagged key).
  await openLink(api, productKey, LINKED_APP, previousKey).catch(() => undefined);
  for (const { key: older, vouched } of priorKeys.values()) {
    if (vouched) await openLink(api, productKey, LINKED_APP, older).catch(() => undefined);
  }
  for (const family of unlocked.data.families ?? []) {
    await openFamily(api, { productKey, orgId: family.orgId, pinned: family.pinned, previousKey, unlockWith: { root } }).catch(() => undefined);
  }
  const data = updateAccount(
    {
      ...unlocked.data,
      items: unlocked.data.items.map((item) => {
        const drained = drainedRevs.get(item.id);
        const floor = Math.max(item.rev, item.syncedRev, drained?.toRev ?? 0);
        if (item.rev === 0 && !drained) return item;
        const syncedRev =
          drained && item.syncedRev >= drained.fromRev ? Math.max(item.syncedRev, drained.toRev) : item.syncedRev;
        return { ...item, rev: floor + 1, syncedRev };
      }),
    },
    { keys: await keyStateOf(productKey, { outcome: 'made', previousKey: await exportDataKey(previousKey), previousKeyVouched: true }) },
  );
  await markReplacementDue(false);
  return {
    file: await adoptDataKey(unlocked.file, keyring, productKey.key, data),
    dataKey: productKey.key,
    data,
  };
}

/** Checks what "Secure this vault" would skip or end, before the person chooses. */
export async function secureAccountKeyView(unlocked: UnlockedVault): Promise<KeySecureView> {
  const api = adapter();
  const checked = await syncOnce(unlocked.data, { adapter: api, dataKey: unlocked.dataKey, readOnly: true, fromStart: true });
  if (checked.incomplete) fail('error.keys.refused');
  const uses = await authenticatorKeyUses(api);
  return { skipped: checked.rejectedRecords, link: uses.links.length > 0, linkUnread: uses.linkUnread };
}

/**
 * "Secure this vault": replaces an unconfirmed key with a fresh key made and
 * bound here under the account's root, and moves every opened item under it.
 * Never runs if any record on the server failed to open under the unconfirmed
 * key, and never carries the Passhold link or family pins from an unvouched key.
 */
export async function secureAccountKey(
  unlocked: UnlockedVault,
  keyring: Keyring,
  root: AccountRoot,
  options: { andEnd: boolean },
): Promise<{ file: VaultFile; dataKey: CryptoKey; data: VaultData }> {
  const state = unlocked.data.account.keys;
  if (!state) fail('error.server.noProductKey');
  const firstRun = await bindingFirstRun();
  if (!keyUnconfirmed(state, firstRun)) {
    return { file: unlocked.file, dataKey: unlocked.dataKey, data: unlocked.data };
  }
  if (root.publicKey !== state.root) fail('error.server.rootChanged');

  const api = adapter();
  const checked = await syncOnce(unlocked.data, { adapter: api, dataKey: unlocked.dataKey, readOnly: true, fromStart: true });
  if (checked.incomplete) fail('error.keys.refused');
  if (checked.rejectedRecords > 0) fail('error.keys.secureSkipped', { count: checked.rejectedRecords });

  const uses = await authenticatorKeyUses(api);
  if (uses.links.length > 0 && !options.andEnd) fail('error.keys.secureEnds');

  const secured = await secureProductKey(api, productKeyOf(state, unlocked.dataKey, firstRun), root, {
    agents: false,
    links: uses.links,
    andEnd: options.andEnd,
  });

  // Nothing of an unconfirmed key comes across except the items it opened: drop Passhold link and family pins.
  const { link: _dropLink, ...cleanSync } = checked.data.sync;
  void _dropLink;
  const { families: _dropFamilies, ...withoutFamilies } = checked.data;
  void _dropFamilies;

  const data = updateAccount(
    {
      ...withoutFamilies,
      sync: cleanSync,
      items: checked.data.items.map((item) =>
        item.rev === 0 ? item : { ...item, rev: Math.max(item.rev, item.syncedRev) + 1 },
      ),
    },
    {
      keys: await keyStateOf(secured.productKey, {
        outcome: 'made',
        previousKey: await exportDataKey(secured.previousKey),
        previousKeyVouched: false,
      }),
    },
  );
  await markReplacementDue(false);
  return {
    file: await adoptDataKey(unlocked.file, keyring, secured.productKey.key, data),
    dataKey: secured.productKey.key,
    data,
  };
}

/**
 * Binds a key this device vouches for (e.g. held from before this build or
 * received over pairing) on its first unlock with the account password.
 */
export async function bindAfterUnlock(unlocked: UnlockedVault, password: string): Promise<AccountKeyState | null> {
  const state = unlocked.data.account.keys;
  const email = unlocked.data.account.email;
  if (!state || !email || unlocked.data.account.method === 'provider') return null;
  const firstRun = await bindingFirstRun();
  const before = heldOf(state, firstRun);
  if (!before?.vouched || before.bound || before.mustReplace || (await replacementDueFlag())) return null;
  const localDigest = await keyDigest(unlocked.dataKey);
  const heldKey = heldKeyOf(unlocked.dataKey, before, localDigest);
  if (!heldKey) return null;

  const api = adapter();
  try {
    const { keys } = await accountKeysFor(email, password);
    const root = await accountRootFor(api, state.accountId, { keys });
    const opened = await openProductKey(api, {
      accountId: state.accountId,
      product: PRODUCT,
      unlockWith: { root },
      held: heldKey,
      pinned: pinnedOf(state),
      existingOnly: true,
    });
    if (opened.status !== 'open') return null;
    if ((await deriveKeyCheck(opened.productKey.key)) !== (await deriveKeyCheck(unlocked.dataKey))) return null;
    if (opened.mustReplace) await markReplacementDue(true);
    const productKey: ProductKey = opened.mustReplace ? { ...opened.productKey, mustReplace: true } : opened.productKey;
    return await keyStateOf(productKey, {
      outcome: opened.outcome,
      beforeHeld: before,
      previousKey: state.previousKey,
      previousKeyVouched: state.previousKeyVouched,
    });
  } catch {
    return null;
  }
}

/** The keys a cycle may still meet records sealed under. */
export async function previousKeys(data: VaultData): Promise<CryptoKey[]> {
  const previous = data.account.keys?.previousKey;
  return previous ? [await importDataKey(previous)] : [];
}

/**
 * After a cycle: once nothing is waiting to go up, every record on the server
 * is under the current key, and the replaced one is dropped for good.
 */
export function settleKeys(data: VaultData): { data: VaultData; dropped: boolean } {
  const state = data.account.keys;
  if (!state?.previousKey || data.items.some((item) => item.rev > item.syncedRev)) {
    return { data, dropped: false };
  }
  const { previousKey: _dropped, previousKeyVouched: _vouched, ...kept } = state;
  void _dropped;
  void _vouched;
  return { data: updateAccount(data, { keys: kept }), dropped: true };
}

/** Tells the server to drop the sealed previous key copy once every record is under the current key. */
export async function dropServerPreviousKey(data: VaultData, dataKey: CryptoKey): Promise<void> {
  const state = data.account.keys;
  if (!state) return;
  const firstRun = await bindingFirstRun();
  await dropPreviousKey(adapter(), productKeyOf(state, dataKey, firstRun)).catch(() => undefined);
}

/**
 * The account's recovery key, typed here once, recorded as protecting this
 * app. Also checks or creates the product key binding if this device vouches
 * for the key and none existed yet.
 */
export async function confirmRecoveryKey(data: VaultData, dataKey: CryptoKey, recoveryKey: string): Promise<VaultData> {
  const state = data.account.keys;
  if (!state) fail('error.kitOnAccountPage');
  if (!isWellFormedRecoveryKey(recoveryKey)) fail('error.recoveryKeyMalformed');
  const firstRun = await bindingFirstRun();
  const beforeHeld = heldOf(state, firstRun);
  const api = adapter();
  const held = await api.accountKeys();
  if (held.accountId !== state.accountId) throw new Error('The server answered for another account.');
  if (!held.root?.recoveryWrap) fail('error.noAccountSheet');

  let root: AccountRoot;
  try {
    root = await openRootWithRecoveryKey(held.root.recoveryWrap, recoveryKey, state.accountId);
  } catch (error) {
    if (error instanceof DecryptionError) fail('error.recoveryKeyWrong');
    throw error;
  }
  const localDigest = await keyDigest(dataKey);
  const heldKey = heldKeyOf(dataKey, beforeHeld, localDigest);
  const sameLocalKey = Boolean(beforeHeld && (!beforeHeld.digest || beforeHeld.digest === localDigest));
  const mustReplaceFlag = await replacementDueFlag();
  const mustReplaceKey =
    !heldKey && sameLocalKey && (beforeHeld?.mustReplace === true || mustReplaceFlag) ? dataKey : undefined;
  const opened = await openProductKey(api, {
    accountId: state.accountId,
    product: PRODUCT,
    unlockWith: { root },
    ...(heldKey ? { held: heldKey } : {}),
    ...(mustReplaceKey ? { mustReplaceKey } : {}),
    pinned: pinnedOf(state),
    recoveryKeyTyped: true,
    existingOnly: true,
  });
  if (opened.status !== 'open') throw new Error('The server reported an account key other than the one that opened.');
  if ((await deriveKeyCheck(opened.productKey.key)) !== (await deriveKeyCheck(dataKey))) {
    throw new Error('The server reported an account key other than the one that opened.');
  }
  const mustReplace = opened.mustReplace === true || beforeHeld?.mustReplace === true || mustReplaceFlag;
  if (mustReplace) await markReplacementDue(true);
  const productKey: ProductKey = mustReplace ? { ...opened.productKey, mustReplace: true } : opened.productKey;
  await api.recoveryChecked({ rootRecoveryAuthHash: await deriveRecoveryAuthHash(recoveryKey) }).catch(() => undefined);
  return updateAccount(data, {
    keys: await keyStateOf(productKey, {
      outcome: opened.outcome,
      beforeHeld,
      previousKey: state.previousKey,
      previousKeyVouched: state.previousKeyVouched,
    }),
  });
}

/** What the account kept of this app's from before it started over, if anything. */
export async function keptArchives(): Promise<KeptArchive[]> {
  return (await adapter().archives())
    .filter((archive) => archive.records > 0)
    .map((archive) => ({
      id: archive.id,
      archivedAt: archive.archivedAt,
      expiresAt: archive.expiresAt,
      records: archive.records,
      byPassword: archive.kdf !== null && Boolean(archive.root?.underPassword || archive.legacy?.underPassword),
      byRecoveryKey: Boolean(archive.root?.underRecoveryKey || archive.legacy?.underRecoveryKey),
    }));
}

/**
 * Brings back what the account kept when it started over: the records,
 * opened with this app's key of then, which only the old password or the old
 * recovery key opens.
 */
export async function bringBack(
  data: VaultData,
  archiveId: string,
  proof: { password: string } | { recoveryKey: string },
): Promise<{ data: VaultData; brought: number }> {
  const accountId = data.account.keys?.accountId;
  if (!accountId) fail('error.server.noProductKey');
  const firstRun = await bindingFirstRun();
  if (!keyWritable(data.account.keys, firstRun)) {
    fail(keyUnconfirmed(data.account.keys, firstRun) ? 'error.keys.unconfirmed' : 'error.keys.replaceDue');
  }
  const api = adapter();
  const archive = (await api.archives()).find((candidate) => candidate.id === archiveId);
  if (!archive) fail('error.server.archiveGone');

  let key: CryptoKey;
  try {
    key = await openArchivedKey(api, { archive, accountId, product: PRODUCT, with: proof });
  } catch (error) {
    if (error instanceof DecryptionError) fail('error.server.archiveWrongKey');
    throw error;
  }

  const held = new Set(data.items.map((item) => item.id));
  const back = [];
  for await (const page of readArchivedRecords(api, archiveId)) {
    for (const record of page) {
      if (record.kind !== 'item' || record.deleted || held.has(record.id)) continue;
      try {
        const item = await recordToItem(record, key);
        back.push({ ...item, rev: Math.max(item.rev, 1), syncedRev: 0 });
        held.add(record.id);
      } catch (error) {
        if (!(error instanceof DecryptionError)) throw error;
      }
    }
  }
  return { data: { ...data, items: [...data.items, ...back] }, brought: back.length };
}

export { keyUnconfirmed, keyWritable, rootsOf };
