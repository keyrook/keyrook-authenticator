/**
 * Changing what opens the account (the key design, sections 5 and 6): the
 * password, the recovery key, and the root itself. Each one checks the root
 * it opens against what the server reports before wrapping anything new.
 */
import { generateDataKey, sealDataKey, wrapDataKey } from '../crypto/aead.js';
import { makeBinding, productKeyDigest, type KeyBinding } from '../keys/binding.js';
import type { SealedBox } from '../crypto/aead.js';
import { sealProductBox } from '../keys/box.js';
import { openMemberKeyWithProduct, sealMemberKeyToRoot, sealMemberKeyUnderProduct, type MemberKey } from '../keys/org/member.js';
import { sealRootPin } from '../keys/pin.js';
import { AUTHENTICATOR, deriveProductKeyCheck } from '../keys/product.js';
import {
  deriveRootCheck,
  newAccountRoot,
  openRootWithPassword,
  openRootWithRecoveryKey,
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
import { generateRecoveryKey } from '../sync/kit.js';
import { recoverRoot, recoverRootReset, type HttpSyncAdapter } from '../sync/http.js';
import type { AccountKeysResponse, LoginResponse, ProviderTicket, SecondStepProof } from '../sync/protocol.js';
import { deriveRecoveryAuthHash } from '../sync/recovery.js';
import { chainBack } from '../keys/chain.js';
import { assertRootRecord, takeRoot } from '../keys/roots.js';
import { openProductKey, type AccountServer, type HeldKey, type OpenedProductKey, type ProductKey } from './product-key.js';

/**
 * A chain said again by a new root, link by link, with the same generation,
 * key and previous: the links this device checked or made under the root it
 * held, now the new root's word too.
 */
async function sayAgain(root: AccountRoot, place: { kind: 'product' | 'member'; accountId: string; subject: string }, chain: readonly KeyBinding[]): Promise<KeyBinding[]> {
  const said: KeyBinding[] = [];
  for (const { generation, value, previous } of chain) said.push({ generation, value, previous, tag: await makeBinding(root, { ...place, generation, value, previous }) });
  return said;
}

const asSent = (chain: readonly KeyBinding[]) => {
  const head = chain.at(-1)!;
  const links = chain.slice(0, -1);
  return { generation: head.generation, previous: head.previous, tag: head.tag, ...(links.length ? { links } : {}) };
};

function assertStrongPassword(password: string): void {
  const problem = accountPasswordProblem(password);
  if (problem) throw new Error(problem);
}

async function heldFor(api: HttpSyncAdapter, accountId: string): Promise<AccountKeysResponse & { root: NonNullable<AccountKeysResponse['root']> }> {
  const held = await api.accountKeys();
  if (held.accountId !== accountId) throw new Error('The server answered for another account.');
  if (!held.root) throw new Error('The server says this account has no root key, but this device has seen one.');
  return held as AccountKeysResponse & { root: NonNullable<AccountKeysResponse['root']> };
}

function assertReported(root: AccountRoot, held: { root: { publicKey: string } }): void {
  if (root.publicKey !== held.root.publicKey) throw new Error('The server reported an account key other than the one that opened.');
}

async function newPasswordKeys(password: string, kdf?: AccountKdfParams) {
  assertStrongPassword(password);
  const params = kdf ?? newAccountKdfParams();
  return { kdf: params, keys: await deriveAccountKeys(password, params) };
}

/**
 * A forgotten password, with the recovery key and the code emailed to the
 * address (`requestRecoveryCode` first). The recovery key opens the root; the
 * new password wraps it; then this product's key opens as after any sign-in,
 * the recovery key counting as seen here.
 */
export async function recoverAccount(
  server: AccountServer,
  input: {
    email: string;
    recoveryKey: string;
    code: string;
    newPassword: string;
    product: string;
    deviceId: string;
    deviceName: string;
    kdf?: AccountKdfParams;
    /** The key this device holds of this product and vouches for, if any. */
    held?: HeldKey;
    /** The roots this device took, as it keeps them itself. */
    pinned?: { root: string; roots?: string[] };
  },
  /** The product's own adapter for the new session: its token store, its fetcher. */
  connect: (session: LoginResponse) => HttpSyncAdapter,
): Promise<{ session: LoginResponse; kdf: AccountKdfParams; keys: AccountKeys; opened: OpenedProductKey }> {
  const recoveryAuthHash = await deriveRecoveryAuthHash(input.recoveryKey);
  const found = await recoverRoot(server.baseUrl, { email: input.email, recoveryAuthHash }, server.fetcher);
  const root = await openRootWithRecoveryKey(found.recoveryWrap, input.recoveryKey, found.accountId);
  // An older root's recovery key, its wrap replayed, opens a root this device moved off: refused before anything is written.
  if (input.pinned) {
    const record = input.pinned.roots?.length ? await assertRootRecord(input.pinned.roots) : [input.pinned.root];
    takeRoot(record, root.publicKey, 'recovery-key');
  }
  const { kdf, keys } = await newPasswordKeys(input.newPassword, input.kdf);
  const session = await recoverRootReset(
    server.baseUrl,
    {
      email: input.email,
      recoveryAuthHash,
      code: input.code,
      rootCheck: await deriveRootCheck(root),
      authHash: keys.authHash,
      kdf,
      rootPasswordWrap: await wrapRootUnderPassword(root, keys, found.accountId),
      deviceId: input.deviceId,
      deviceName: input.deviceName,
    },
    server.fetcher,
  );
  if (session.account.id !== found.accountId) throw new Error('The server answered for another account.');
  const opened = await openProductKey(connect(session), {
    accountId: found.accountId,
    product: input.product,
    unlockWith: { root },
    recoveryKeyTyped: true,
    ...(input.held ? { held: input.held } : {}),
    ...(input.pinned ? { pinned: input.pinned } : {}),
  });
  return { session, kdf, keys, opened };
}

/**
 * A new password, from a device signed in with the current one. On an account
 * with a root it wraps the root; on one without, which only Keyrook
 * Authenticator uses, it wraps Authenticator's key as it always did. Every
 * other session ends; Authenticator then keeps its older builds working with
 * `keepOlderAuthenticatorWorking`.
 */
export async function changeAccountPassword(
  api: HttpSyncAdapter,
  input: {
    accountId: string;
    product: string;
    keys: AccountKeys;
    newPassword: string;
    /** Keyrook Authenticator's key, on an account without a root. */
    productKey?: ProductKey;
    kdf?: AccountKdfParams;
    /** On an account with a second step, beside the password (`secondStepProof`). */
    secondStep?: SecondStepProof;
  },
): Promise<{ kdf: AccountKdfParams; keys: AccountKeys }> {
  const step = input.secondStep ? { secondStep: input.secondStep } : {};
  const held = await api.accountKeys();
  if (held.accountId !== input.accountId) throw new Error('The server answered for another account.');
  const next = await newPasswordKeys(input.newPassword, input.kdf);
  if (held.root) {
    if (!held.root.passwordWrap) throw new Error('This account has no password to open its keys with.');
    const root = await openRootWithPassword(held.root.passwordWrap, input.keys, input.accountId);
    assertReported(root, held as { root: { publicKey: string } });
    await api.changePassword({
      currentAuthHash: input.keys.authHash,
      authHash: next.keys.authHash,
      kdf: next.kdf,
      rootPasswordWrap: await wrapRootUnderPassword(root, next.keys, input.accountId),
      ...step,
    });
  } else {
    if (input.product !== AUTHENTICATOR || !input.productKey) throw new Error('This account has no root key yet.');
    await api.changePassword({
      currentAuthHash: input.keys.authHash,
      authHash: next.keys.authHash,
      kdf: next.kdf,
      protectedKey: await wrapDataKey(next.keys.stretchedKey, input.productKey.key),
      ...step,
    });
  }
  return next;
}

/**
 * A new recovery key, which retires the last (section 5). Opened with the
 * password, or the current recovery key and a fresh provider sign-in on an
 * account without one. `keepsRecoveryKey`: the recovery key given is Keyrook
 * Authenticator's kit's, typed again so it protects every product too.
 * `newRecoveryKey`: one `generateRecoveryKey` made that the person has already
 * saved and typed back. Without it a key is made here and set at once, before
 * anyone has kept it.
 */
export async function replaceRecoveryKey(
  api: HttpSyncAdapter,
  input: {
    productKey: ProductKey;
    with: { keys: AccountKeys } | { recoveryKey: string; reauth: ProviderTicket };
    /** On an account with a second step, beside the password or the sign-in (`secondStepProof`). */
    secondStep?: SecondStepProof;
  } & (
    | {
        /** The recovery key of Keyrook Authenticator's kit, to wrap the root under instead of a new one. */
        keepsRecoveryKey?: string;
        newRecoveryKey?: never;
      }
    | {
        /** A new recovery key, shown and typed back before this is asked. */
        newRecoveryKey?: string;
        keepsRecoveryKey?: never;
      }
  ),
): Promise<{ recoveryKey: string | null; productKey: ProductKey }> {
  const { accountId, product, key } = input.productKey;
  const held = await heldFor(api, accountId);
  let root: AccountRoot;
  if ('keys' in input.with) {
    if (!held.root.passwordWrap) throw new Error('This account has no password to open its keys with.');
    root = await openRootWithPassword(held.root.passwordWrap, input.with.keys, accountId);
  } else {
    if (!held.root.recoveryWrap) throw new Error('This account has no recovery key yet.');
    root = await openRootWithRecoveryKey(held.root.recoveryWrap, input.with.recoveryKey, accountId);
  }
  assertReported(root, held);

  const sheet = input.keepsRecoveryKey ?? input.newRecoveryKey ?? generateRecoveryKey();
  await api.setRootRecovery({
    recoveryWrap: await wrapRootUnderRecoveryKey(root, sheet, accountId),
    recoveryAuthHash: await deriveRecoveryAuthHash(sheet),
    rootCheck: await deriveRootCheck(root),
    ...(input.keepsRecoveryKey !== undefined ? { keepsRecoveryKey: true } : {}),
    ...('keys' in input.with ? { authHash: input.with.keys.authHash } : { reauth: input.with.reauth }),
    ...(input.secondStep ? { secondStep: input.secondStep } : {}),
  });

  let productKey = input.productKey;
  // This product saw the recovery key made, or typed, here: its pin says so.
  // A pin names a root; one sealed to an older root waits for confirmation.
  // Nothing is written from an unvouched key or one flagged to be replaced.
  if (productKey.root === root.publicKey && held.box && productKey.vouched !== false && !productKey.mustReplace && held.box.mustReplace !== true) {
    const now = Date.now();
    const updated = await api.updateBox({
      box: held.box.box,
      pin: await sealRootPin(key, { root: root.publicKey, sheetVerifiedAt: now }, accountId, product),
      keyCheck: await deriveProductKeyCheck(product, key),
      rootGeneration: held.root.generation,
      keyGeneration: productKey.keyGeneration,
    });
    productKey = { ...productKey, keyGeneration: updated.box?.keyGeneration ?? productKey.keyGeneration, sheetVerifiedAt: now };
  }
  return { recoveryKey: input.keepsRecoveryKey === undefined ? sheet : null, productKey };
}

/**
 * Replaces the account's root, from a device holding this product's key
 * (section 5): the recovery key leaked, was lost on an account without a
 * password, or the password is forgotten while this device is open. The old
 * recovery key opens nothing afterwards; other products seal to the new root
 * once the person confirms it on each.
 *
 * `newProductKey`: the recovery key leaked, so this product's key is replaced
 * too. The device keeps the old key until every record is sealed again under
 * the new one and pushed with a higher revision — in that order, or records
 * are lost (section 5).
 *
 * `newRecoveryKey`: one `generateRecoveryKey` made that the person has already
 * saved and typed back; without it one is made here, and is the only key to
 * the new root the moment this returns.
 *
 * Each family's member key this product holds is sealed again to the new
 * root in the same step, and, with a new product key, under that key once the
 * root is replaced.
 */
export async function replaceAccountRoot(
  api: HttpSyncAdapter,
  input: {
    productKey: ProductKey;
    method: 'password' | 'provider';
    proof:
      | { keys: AccountKeys }
      | { reauth: ProviderTicket; newPassword?: string; kdf?: AccountKdfParams }
      | { code: string; newPassword: string; kdf?: AccountKdfParams };
    newProductKey?: boolean;
    /** A new recovery key, shown and typed back before this is asked. */
    newRecoveryKey?: string;
    /** On an account with a second step, beside the password or the sign-in (`secondStepProof`); a code sent to the address needs none. */
    secondStep?: SecondStepProof;
    /**
     * For each family, the member key's chain this device checked under the
     * root it held (`ProductFamily.memberChain`). A member key is carried to
     * the new root only with its chain: the server takes the whole set or
     * nothing, so without every one, the root is replaced on the account page.
     */
    memberChains?: Record<string, KeyBinding[]>;
  },
): Promise<{
  productKey: ProductKey;
  recoveryKey: string;
  password?: { kdf: AccountKdfParams; keys: AccountKeys };
  /** Families whose member key is not under the new product key yet: `openFamily` with `previousKey` seals it there. */
  unsealed?: string[];
}> {
  const { accountId, product } = input.productKey;
  const root = await newAccountRoot();
  const recoveryKey = input.newRecoveryKey ?? generateRecoveryKey();
  const password = 'newPassword' in input.proof && input.proof.newPassword !== undefined ? await newPasswordKeys(input.proof.newPassword, input.proof.kdf) : undefined;
  const wrapKeys = password?.keys ?? ('keys' in input.proof ? input.proof.keys : null);
  if (input.method === 'password' && !wrapKeys) throw new Error('A password account’s root must be wrapped under the password.');
  const key = input.newProductKey ? await generateDataKey() : input.productKey.key;
  const now = Date.now();
  const held = await api.accountKeys();
  if (held.accountId !== accountId) throw new Error('The server answered for another account.');
  const members: { orgId: string; member: MemberKey }[] = [];
  for (const entry of held.memberKeyBoxes ?? []) {
    try {
      members.push({ orgId: entry.orgId, member: await openMemberKeyWithProduct(entry.box as unknown as SealedBox, input.productKey.key, entry.orgId, accountId, product) });
    } catch {
      throw new Error('Your key for your family does not open with this app’s key. Nothing was changed.');
    }
  }
  // With the password, the root being replaced opens here, and each member key's binding is checked with it.
  let before: AccountRoot | null = null;
  if (members.length > 0 && 'keys' in input.proof && held.root?.passwordWrap && held.root.publicKey === input.productKey.root) {
    try {
      before = await openRootWithPassword(held.root.passwordWrap, input.proof.keys, accountId);
    } catch {
      before = null;
    }
    if (before && before.publicKey !== input.productKey.root) before = null;
  }
  const memberRootBoxes = [];
  for (const { orgId, member } of members) {
    // Only a member key whose binding this device checked is carried, and with it its chain.
    let chain = Object.hasOwn(input.memberChains ?? {}, orgId) ? input.memberChains![orgId]! : [];
    // A chain the device kept is checked again where the old root is open: kept is not the same as checked.
    if (chain.length > 0 && before) {
      const statement = ({ generation, value, previous, tag }: KeyBinding) => ({ generation, value, previous, tag });
      const place = { kind: 'member' as const, accountId, subject: orgId };
      if (!(await chainBack(before, place, statement(chain.at(-1)!), chain.slice(0, -1).map(statement)))) chain = [];
    }
    if (chain.length === 0 && before) {
      const { me } = await api.org(orgId);
      const head = me.rootBinding;
      if (head && head.value === member.publicKey) {
        const statement = ({ generation, value, previous, tag }: KeyBinding) => ({ generation, value, previous, tag });
        chain = (await chainBack(before, { kind: 'member', accountId, subject: orgId }, statement(head), (me.rootChain ?? []).map(statement))) ?? [];
      }
    }
    if (chain.length === 0 || chain.at(-1)!.value !== member.publicKey || !input.productKey.vouched) {
      throw new Error('Your key for a family can’t be carried from this app. Replace your account key on the account page instead. Nothing was changed.');
    }
    const said = await sayAgain(root, { kind: 'member', accountId, subject: orgId }, chain);
    memberRootBoxes.push({ orgId, box: { ...(await sealMemberKeyToRoot(member, root.publicKey, orgId, accountId)) }, binding: asSent(said) });
  }
  // This product's key is bound under the new root only if it was made now, or this device vouches for it
  // and neither this device nor the server's /account/keys response marked it for replacement.
  const place = { kind: 'product' as const, accountId, subject: product };
  const value = await productKeyDigest(product, key);
  const mustReplace = !input.newProductKey && (input.productKey.mustReplace === true || held.box?.mustReplace === true);
  let chain: KeyBinding[] = [];
  if (input.newProductKey) {
    const previous = await productKeyDigest(product, input.productKey.key);
    const generation = input.productKey.keyGeneration + 1;
    chain = [{ generation, value, previous, tag: await makeBinding(root, { ...place, generation, value, previous }) }];
  } else if (input.productKey.vouched && !mustReplace) {
    const kept = (input.productKey.chain ?? []).filter((link) => link.generation <= input.productKey.keyGeneration);
    const own = kept.at(-1);
    const previous = own && own.value === value ? own.previous : '';
    chain = [
      ...(await sayAgain(root, place, own && own.value === value ? kept.slice(0, -1) : [])),
      {
        generation: input.productKey.keyGeneration,
        value,
        previous,
        tag: await makeBinding(root, { ...place, generation: input.productKey.keyGeneration, value, previous }),
      },
    ];
  }

  const replaced = await api.rotateRoot({
    publicKey: root.publicKey,
    rootCheck: await deriveRootCheck(root),
    passwordWrap: wrapKeys ? await wrapRootUnderPassword(root, wrapKeys, accountId) : null,
    recoveryWrap: await wrapRootUnderRecoveryKey(root, recoveryKey, accountId),
    recoveryAuthHash: await deriveRecoveryAuthHash(recoveryKey),
    box: await sealProductBox(key, root.publicKey, accountId, product),
    pin: await sealRootPin(key, { root: root.publicKey, sheetVerifiedAt: now }, accountId, product),
    keyCheck: await deriveProductKeyCheck(product, key),
    ...(input.newProductKey
      ? { previousKeyCheck: await deriveProductKeyCheck(product, input.productKey.key), previous: await sealDataKey(key, input.productKey.key) }
      : {}),
    ...(chain.length ? { binding: asSent(chain) } : {}),
    memberRootBoxes,
    ...('keys' in input.proof ? { authHash: input.proof.keys.authHash } : {}),
    ...('reauth' in input.proof ? { reauth: input.proof.reauth } : {}),
    ...(input.secondStep && !('code' in input.proof) ? { secondStep: input.secondStep } : {}),
    ...(password && 'code' in input.proof
      ? { code: input.proof.code, newPassword: { authHash: password.keys.authHash, kdf: password.kdf } }
      : password
        ? { newPassword: { authHash: password.keys.authHash, kdf: password.kdf } }
        : {}),
  });
  if (replaced.accountId !== accountId || replaced.root?.publicKey !== root.publicKey) {
    throw new Error('The server answered for another account.');
  }
  // The old product key opens the member key's box under it no more. The root is replaced by now: a family
  // not sealed again here is said, not thrown, so the device still keeps the new root and key.
  const unsealed: string[] = [];
  if (input.newProductKey) {
    for (const { orgId, member } of members) {
      try {
        await api.putOrgProductBox(orgId, product, { box: { ...(await sealMemberKeyUnderProduct(member, key, orgId, accountId, product)) } });
      } catch {
        unsealed.push(orgId);
      }
    }
  }
  return {
    ...(unsealed.length > 0 ? { unsealed } : {}),
    productKey: {
      accountId,
      product,
      key,
      keyGeneration: replaced.box?.keyGeneration ?? input.productKey.keyGeneration,
      root: root.publicKey,
      rootGeneration: replaced.root.generation,
      sheetVerifiedAt: now,
      vouched: input.newProductKey === true || input.productKey.vouched === true,
      chain,
      // Made here: the one root this device takes without being asked.
      roots: takeRoot(input.productKey.roots ?? [input.productKey.root], root.publicKey, 'made-here'),
      replacedChecks: input.newProductKey
        ? [...(input.productKey.replacedChecks ?? []), await deriveProductKeyCheck(product, input.productKey.key)]
        : (input.productKey.replacedChecks ?? []),
      ...(mustReplace ? { mustReplace: true } : {}),
    },
    recoveryKey,
    ...(password ? { password } : {}),
  };
}
