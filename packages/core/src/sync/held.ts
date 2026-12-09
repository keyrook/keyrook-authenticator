/**
 * Keyrook Authenticator's side of the root's word for its key (keyrook-account's
 * docs/product-key-binding.md, "Keyrook Authenticator").
 *
 * A box sealed to the account's root proves no sender: anyone, the server
 * included, can seal to the root's public half. So Authenticator takes its key
 * from a box as the account's only once the root's word for it (a binding,
 * which only the root's holder can make) checks, or when this device already
 * holds that key and vouches for it: it made it here, took it over a pairing
 * the person confirmed, opened it from a box whose binding checked, or held it
 * before this build's grandfathering date.
 *
 * Older builds' wrap under the password (`protectedKey`) is NOT evidence:
 * older builds wrote it from whatever key the box held. Joining with it leaves
 * the key unbound, and no unbound key ever writes `keepOlderAuthenticatorWorking`.
 */
import {
  AUTHENTICATOR,
  DecryptionError,
  linkIdOf,
  openRootWithPasskey,
  openRootWithPassword,
  PASSHOLD,
  productKeyDigest,
  SyncHttpError,
  type AccountKeys,
  type AccountRoot,
  type BindingOutcome,
  type HeldKey,
  type HttpSyncAdapter,
  type KeyBinding,
  type ProductKey,
} from '@keyrook/account';
import type { AccountKeyState, HeldBinding } from '../vault/model.js';

/**
 * Last moment a key held from before this build is grandfathered as this
 * device's own (owner decision 9: fixed at 4 February 2027 across every app
 * on 7 December 2026); compared against when this build first ran locally,
 * never the server's clock.
 */
export const GRANDFATHER_UNTIL = Date.UTC(2027, 1, 4);

const ROOTS_LEFT_KEPT = 256;

/** Positive safe integer check for root/key generation numbers received from disk or the server. */
export function isGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** Digest binding a `HeldBinding` to one exact product key so trust never transfers to another key. */
export function keyDigest(key: CryptoKey): Promise<string> {
  return productKeyDigest(AUTHENTICATOR, key);
}

/** Fail-closed read-only `HeldBinding`, preserving sticky `mustReplace` and key `digest` when known. */
export function unconfirmedHeld(extra?: { mustReplace?: boolean; digest?: string }): HeldBinding {
  return {
    vouched: false,
    generation: null,
    chain: [],
    replacedChecks: [],
    bound: false,
    ...(extra?.mustReplace ? { mustReplace: true } : {}),
    ...(extra?.digest ? { digest: extra.digest } : {}),
  };
}

/** The roots this vault took, oldest first, ending with the one currently pinned. */
export function rootsOf(state: Pick<AccountKeyState, 'root' | 'rootsLeft'> | null | undefined): string[] {
  if (!state?.root) return [];
  return [...(state.rootsLeft ?? []).filter((root) => root !== state.root), state.root];
}

/** What `openProductKey` is told of this device's root history. */
export function pinnedOf(state: Pick<AccountKeyState, 'root' | 'rootsLeft'> | null | undefined): { root: string; roots: string[] } | undefined {
  return state?.root ? { root: state.root, roots: rootsOf(state) } : undefined;
}

/**
 * What this vault holds of the root's word for its key. Absent `held` on a
 * rooted `AccountKeyState` from before this build is grandfathered only while
 * this build first ran before `GRANDFATHER_UNTIL`. Malformed or tampered key
 * state fails closed to unconfirmed (read-only), never writable.
 */
export function heldOf(
  state:
    | (Pick<AccountKeyState, 'keyGeneration' | 'held'> & Partial<Pick<AccountKeyState, 'accountId' | 'root' | 'rootGeneration'>>)
    | null
    | undefined,
  firstRunAt: number,
): HeldBinding | null {
  if (!state) return null;
  const malformed =
    !isGeneration(state.keyGeneration) ||
    (state.rootGeneration !== undefined && !isGeneration(state.rootGeneration)) ||
    (state.accountId !== undefined && state.accountId.length === 0) ||
    (state.root !== undefined && state.root.length === 0);
  if (malformed) {
    return unconfirmedHeld({
      mustReplace: state.held?.mustReplace === true,
      digest: state.held?.digest,
    });
  }
  if (state.held) return state.held;
  return {
    vouched: firstRunAt < GRANDFATHER_UNTIL,
    generation: state.keyGeneration,
    chain: [],
    replacedChecks: [],
    bound: false,
  };
}

/**
 * The held key as `openProductKey` takes it: only one this device vouches for,
 * and when a digest is recorded, only the exact same key (never another key).
 */
export function heldKeyOf(key: CryptoKey, held: HeldBinding | null, digest?: string): HeldKey | undefined {
  if (!held?.vouched) return undefined;
  if (held.digest && digest && held.digest !== digest) return undefined;
  return {
    key,
    generation: held.generation,
    chain: held.chain,
    replacedChecks: held.replacedChecks,
    ...(held.mustReplace ? { mustReplace: true } : {}),
  };
}

/** Reconstructs `ProductKey` from `AccountKeyState` and the open vault's key. */
export function productKeyOfState(state: AccountKeyState, key: CryptoKey, firstRunAt: number): ProductKey {
  const held = heldOf(state, firstRunAt);
  return {
    accountId: state.accountId,
    product: AUTHENTICATOR,
    key,
    keyGeneration: state.keyGeneration,
    root: state.root,
    rootGeneration: state.rootGeneration,
    sheetVerifiedAt: state.sheetVerifiedAt,
    vouched: held?.vouched === true,
    chain: held?.chain ?? [],
    roots: rootsOf(state),
    replacedChecks: held?.replacedChecks ?? [],
    ...(held?.mustReplace ? { mustReplace: true } : {}),
  };
}

/**
 * What to keep of a key a flow just opened, made, or replaced. A generation is
 * recorded only from a binding checked or made; an unvouched key records none.
 * `mustReplace` is sticky for the same key (even if unvouched or dropped by the
 * server) and clears only when the key itself changes.
 */
export function heldAfter(
  productKey: ProductKey,
  outcome: BindingOutcome,
  before: HeldBinding | null = null,
  digest?: string,
): HeldBinding {
  const vouched = productKey.vouched === true;
  const bound = vouched && (outcome === 'checked' || outcome === 'made');
  const sameKey = Boolean(before && (!before.digest || !digest || before.digest === digest));
  const mustReplace = productKey.mustReplace === true || (sameKey && before?.mustReplace === true);
  const keptDigest = digest ?? (sameKey ? before?.digest : undefined);
  return {
    vouched,
    generation: bound ? productKey.keyGeneration : vouched && sameKey ? (before?.generation ?? null) : null,
    chain: [...(productKey.chain ?? [])],
    replacedChecks: [...(productKey.replacedChecks ?? [])],
    bound,
    ...(mustReplace ? { mustReplace: true } : {}),
    ...(keptDigest ? { digest: keptDigest } : {}),
  };
}

/** A key this device just made and bound in the same request (sign-up, replace, secure). */
export function heldMade(productKey: ProductKey, digest?: string): HeldBinding {
  return heldAfter(productKey, 'made', null, digest);
}

/**
 * Whether this vault may seal and send anything under its account key:
 * rootless legacy accounts have no product-key box to bind; rooted accounts
 * may write only when this device vouches for the key and no replacement is due.
 */
export function keyWritable(state: AccountKeyState | null | undefined, firstRunAt: number): boolean {
  if (!state) return true;
  const held = heldOf(state, firstRunAt);
  return Boolean(held?.vouched && !held.mustReplace);
}

/** Whether the key is an unconfirmed rooted key (read-only until secured or confirmed). */
export function keyUnconfirmed(state: AccountKeyState | null | undefined, firstRunAt: number): boolean {
  if (!state) return false;
  return heldOf(state, firstRunAt)?.vouched !== true;
}

/** Opens the account root from password keys or returns an already-opened root. */
export async function accountRootFor(
  api: HttpSyncAdapter,
  accountId: string,
  unlockWith: { keys: AccountKeys } | { root: AccountRoot },
): Promise<AccountRoot> {
  if ('root' in unlockWith) return unlockWith.root;
  const held = await api.accountKeys();
  if (held.accountId !== accountId) throw new Error('The server answered for another account.');
  if (!held.root?.passwordWrap) throw new Error('This account has no password to open its keys with.');
  const root = await openRootWithPassword(held.root.passwordWrap, unlockWith.keys, accountId);
  if (root.publicKey !== held.root.publicKey) throw new Error('The server reported an account key other than the one that opened.');
  return root;
}

/** A passkey's credential id and 32-byte PRF output used to open the account root locally. */
export interface PasskeyPrfInput {
  credentialId: string;
  prf: Uint8Array | null;
}

/**
 * Opens the account's root from the passkey wrap returned by `GET /account/keys`,
 * checking the account id and returning both the locally derived root and the
 * root public key the server reported so callers can enforce local root pinning
 * before accepting it. Returns `null` when no PRF answer or matching wrap is
 * available, or when the wrap fails to decrypt under this passkey's PRF answer.
 */
export async function accountRootFromPasskey(
  api: HttpSyncAdapter,
  accountId: string,
  passkey: PasskeyPrfInput,
): Promise<{ root: AccountRoot; reportedRoot: string } | null> {
  if (!passkey.prf || passkey.prf.length !== 32) return null;
  const held = await api.accountKeys();
  if (held.accountId !== accountId) throw new Error('The server answered for another account.');
  if (!held.root) return null;
  const wrap = held.passkeyWraps?.find((entry) => entry.id === passkey.credentialId);
  if (!wrap) return null;
  try {
    const root = await openRootWithPasskey(wrap.rootWrap, passkey.prf, accountId, wrap.id);
    return { root, reportedRoot: held.root.publicKey };
  } catch (error) {
    if (error instanceof DecryptionError) return null;
    throw error;
  }
}

/** Reads and validates a stored chain of bindings. */
export function cleanChain(value: unknown): KeyBinding[] {
  if (!Array.isArray(value)) return [];
  const chain: KeyBinding[] = [];
  for (const entry of value.slice(-256)) {
    const link = entry as Partial<KeyBinding> | null;
    if (
      link &&
      Number.isSafeInteger(link.generation) &&
      (link.generation as number) >= 1 &&
      typeof link.value === 'string' &&
      link.value.length <= 128 &&
      typeof link.previous === 'string' &&
      link.previous.length <= 128 &&
      typeof link.tag === 'string' &&
      link.tag.length <= 64
    ) {
      chain.push({ generation: link.generation as number, value: link.value, previous: link.previous, tag: link.tag });
    }
  }
  return chain;
}

/** Reads and validates stored `HeldBinding` from disk. */
export function cleanHeld(value: unknown): HeldBinding | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.vouched !== 'boolean') return undefined;
  const generation =
    raw.generation === null
      ? null
      : Number.isSafeInteger(raw.generation) && (raw.generation as number) >= 1
        ? (raw.generation as number)
        : undefined;
  if (generation === undefined) return undefined;
  const replacedChecks = Array.isArray(raw.replacedChecks)
    ? raw.replacedChecks.filter((check): check is string => typeof check === 'string' && check.length > 0 && check.length <= 64).slice(-256)
    : [];
  const digest = typeof raw.digest === 'string' && raw.digest.length > 0 && raw.digest.length <= 128 ? raw.digest : undefined;
  return {
    vouched: raw.vouched,
    generation,
    chain: cleanChain(raw.chain),
    replacedChecks,
    bound: raw.vouched && raw.bound === true,
    ...(raw.mustReplace === true ? { mustReplace: true } : {}),
    ...(digest ? { digest } : {}),
  };
}

/** Roots left behind, deduplicated and bounded. */
export function rootsLeftOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const roots = [...new Set(value.filter((root): root is string => typeof root === 'string' && root.length > 0 && root.length <= 128))];
  return roots.length ? roots.slice(-ROOTS_LEFT_KEPT) : undefined;
}

/**
 * Checks what is sealed under Authenticator's key besides items (specifically
 * the link with Passhold). Securing an unconfirmed key does not carry the link
 * across — it is ended only at the person's choice.
 */
export async function authenticatorKeyUses(api: HttpSyncAdapter): Promise<{ links: string[]; linkUnread: boolean }> {
  const id = linkIdOf(AUTHENTICATOR, PASSHOLD);
  const link = await api.link(id).then(
    (state) => (state.products.includes(AUTHENTICATOR) ? 'held' : 'none'),
    (error: unknown) => {
      if (error instanceof SyncHttpError && error.status === 403 && error.code === 'forbidden') return 'unread' as const;
      if (error instanceof SyncHttpError && (error.status === 404 || error.status === 501 || error.code === 'not_offered')) return 'none' as const;
      throw error;
    },
  );
  return { links: link === 'none' ? [] : [id], linkUnread: link === 'unread' };
}
