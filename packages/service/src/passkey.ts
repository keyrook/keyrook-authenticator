/**
 * Signing in to the Keyrook account with one of its passkeys, from the vault
 * service's side. The passkeys belong to the account's page; a page of this
 * app touches one (`Host.accountPasskeys`: the browser in the extension,
 * Credential Manager on Android) and hands the answer here with the PRF
 * answer apart. The server gets what it checks of the answer
 * (`passkeyCredential`), never the PRF answer: that opens the account's root
 * here, and the root this app's key, as the password does. The design is
 * keyrook-account's docs/console.md, S17, and for the phone its
 * docs/phone-apps.md, section 3.
 *
 * A passkey always signs in. It opens the root only when a PRF answer came
 * back and opens the wrap the account page made; a provider may answer no PRF
 * (Android leaves PRF to each one), and a server may hand over a wrap that
 * opens nothing. Then the person goes on the way their account opens on any
 * new device: an account with a password, with its password — that session
 * is ended, and the password form has the address; one with none waits for a
 * device already signed in, or the recovery key, keeping the session the
 * passkey began, as after Google or GitHub (provider.ts). Nothing on the
 * device is touched until a key has opened.
 *
 * Narrower than the password, on purpose:
 *
 * - Only a vault that opens with the device key, and goes on doing so. A vault
 *   with a master password makes it the account's password when it signs in —
 *   one password, never a third — and taking the account's key means sealing
 *   the vault again under that password. A touch can do neither.
 * - Only this app's key already on the account. Without one, a password
 *   sign-in seals the key every build before 0.4 used, which only the password
 *   opens; a passkey could only seal this vault's own, and every record
 *   already synced under the other would stop opening.
 */
import {
  adoptDataKey,
  DecryptionError,
  deviceKeyring,
  exportDataKey,
  fromBase64,
  heldKeyOf,
  heldOf,
  HttpSyncAdapter,
  keyDigest,
  logout,
  openProductKey,
  openRootWithPasskey,
  passkeyCredential,
  passkeySignIn,
  passkeySignInOptions,
  pinnedOf,
  updateAccount,
  type AccountKeyState,
  type AccountRoot,
  type LoginResponse,
  type PasskeySignInOptions,
  type PasskeySignInResponse,
  type ProductKey,
  type SignInProvider,
  type TokenStore,
  type UnlockedVault,
  type VaultData,
  type VaultFile,
} from '@authx/core';
import { fail } from '@authx/ui/i18n/errors.js';
import type { PasskeyTouchSent } from '@authx/ui/lib/protocol.js';
import { keyStateOf, markReplacementDue, NoKeyToOpen, OpeningOnly, replacementDueFlag } from './keys.js';
import { platform, syncEnabled } from './platform.js';
import { joinWithSession, type ProviderStart } from './provider.js';
import { bindingFirstRun } from './storage.js';
import { deviceName, markEverythingPending, memoryTokens, PRODUCT, serverFetch, storeSession } from './sync.js';

/** A challenge to sign in with, from the server, for this extension's origin or this app. */
export function passkeyChallenge(): Promise<PasskeySignInOptions> {
  if (!syncEnabled()) fail('error.syncUnavailable');
  return passkeySignInOptions(platform().syncApiUrl, serverFetch());
}

/** The 32 bytes a passkey's PRF answered, or null for one that answered nothing that could unlock. */
function prfOf(prf: unknown): Uint8Array | null {
  if (typeof prf !== 'string') return null;
  try {
    const bytes = fromBase64(prf);
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}

/** What a page sent, checked for shape: the service is the vault's writer, and trusts no page's word for that. */
function assertTouch(touch: PasskeyTouchSent): void {
  const answer = touch?.answer as Partial<PasskeyTouchSent['answer']> | undefined;
  if (
    typeof touch?.challengeId !== 'string' ||
    typeof answer?.id !== 'string' ||
    typeof answer.rawId !== 'string' ||
    typeof answer.response !== 'object' ||
    answer.response === null
  ) {
    fail('error.passkey.unchecked');
  }
}

/** The way back for an account this passkey cannot open here: its password, or its provider. */
function refuse(session: LoginResponse): never {
  const email = session.account.email;
  fail(session.account.method === 'provider' ? 'error.passkey.noUnlockProvider' : 'error.passkey.noUnlock', { email });
}

/** Ends a session this sign-in began and cannot use, briefly and at best: the refusal is what the person needs. */
async function endUnused(tokens: TokenStore): Promise<void> {
  const held = await tokens.get();
  if (!held) return;
  const named = serverFetch();
  await logout(platform().syncApiUrl, held.refreshToken, (input, init) =>
    named(input, { ...init, signal: AbortSignal.timeout(5_000) }),
  ).catch(() => undefined);
}

/**
 * The root, opened here with the passkey's PRF answer; null when there is
 * nothing to open it with — no PRF answer, no wrap — or the wrap does not open
 * under this answer. That is a server handing over a wrap made for another
 * passkey or account, or a provider whose PRF answer is not the one the
 * account page was given: either way it opens nothing, and the person goes on
 * as with no PRF. The root's public half comes from what opened, never from
 * the server (`openRootWithPasskey`).
 */
async function rootOf(session: PasskeySignInResponse, prf: Uint8Array | null): Promise<AccountRoot | null> {
  if (!session.passkey.rootWrap || !prf) return null;
  try {
    return await openRootWithPasskey(session.passkey.rootWrap, prf, session.account.id, session.passkey.id);
  } catch (error) {
    if (error instanceof DecryptionError) return null;
    throw error;
  }
}

/**
 * Which of Google and GitHub a change to an account with no password is
 * confirmed with. The session names them; the one this vault last signed in
 * with stays first while it is still among them. A server from before names
 * none, and then only that one is known. The server is not trusted with more
 * than a name this app knows.
 */
function providerOf(session: LoginResponse, before: VaultData['account']): SignInProvider | undefined {
  const email = session.account.email;
  const named = Array.isArray(session.account.providers)
    ? session.account.providers.filter((name): name is SignInProvider => name === 'google' || name === 'github')
    : undefined;
  const known = before.method === 'provider' && before.email?.toLowerCase() === email.toLowerCase() ? before.provider : undefined;
  return named ? (known && named.includes(known) ? known : named[0]) : known;
}

/**
 * This app's key on the account, opened with the root the passkey's PRF
 * answer opened. Throws, after ending the session, whatever does not open it.
 */
async function openWithRoot(
  unlocked: UnlockedVault,
  session: LoginResponse,
  root: AccountRoot,
  tokens: TokenStore,
): Promise<{ key: CryptoKey; keys: AccountKeyState; mustReplace: boolean }> {
  const normalApi = new HttpSyncAdapter({ baseUrl: platform().syncApiUrl, tokens, fetcher: serverFetch() });
  const firstRun = await bindingFirstRun();
  const heldState = unlocked.data.account.keys;
  const localDigest = await keyDigest(unlocked.dataKey);
  const sameAccount = heldState?.accountId === session.account.id ? heldState : undefined;
  const beforeHeld = sameAccount ? heldOf(sameAccount, firstRun) : null;
  const sameLocalKey = Boolean(beforeHeld && (!beforeHeld.digest || beforeHeld.digest === localDigest));
  const held = sameAccount ? heldKeyOf(unlocked.dataKey, beforeHeld, localDigest) : undefined;
  const mustReplaceFlag = await replacementDueFlag();
  const mustReplaceKey =
    !held && sameLocalKey && (beforeHeld?.mustReplace === true || mustReplaceFlag) ? unlocked.dataKey : undefined;
  const pinned = pinnedOf(sameAccount);
  // Only a fresh local key (no prior account state) or an already-vouched key for this account may be bound as existingKey.
  const existingKeyVouched =
    !heldState ||
    (Boolean(sameAccount) && beforeHeld?.vouched === true && sameLocalKey && !beforeHeld.mustReplace && !mustReplaceFlag);
  try {
    const serverState = await normalApi.accountKeys();
    const existingOnly = Boolean(sameAccount && !held && (!serverState.root || serverState.root.publicKey === sameAccount.root));
    const api =
      !serverState.box && serverState.hasLegacyKey === true
        ? new OpeningOnly({ baseUrl: platform().syncApiUrl, tokens, fetcher: serverFetch() })
        : normalApi;
    const opened = await openProductKey(api, {
      accountId: session.account.id,
      product: PRODUCT,
      unlockWith: { root },
      existingKey: unlocked.dataKey,
      existingKeyVouched,
      ...(existingOnly ? { existingOnly: true } : {}),
      ...(held ? { held } : {}),
      ...(mustReplaceKey ? { mustReplaceKey } : {}),
      ...(pinned ? { pinned } : {}),
    });
    // Another product replaced the root, and this app's key has not
    // followed: as after a password, only a device that holds it can.
    if (opened.status === 'awaiting-confirmation') fail('error.keys.awaitingConfirmation');
    if (opened.status === 'confirm-root') fail('error.keys.confirmRoot');
    if (opened.status === 'refused') fail('error.keys.refused');
    // No root to open it with, though the passkey opened one: the server's
    // account and its wrap disagree, and the password sorts it out.
    if (opened.status !== 'open' && opened.status !== 'joined') refuse(session);
    const openedDigest = await keyDigest(opened.productKey.key);
    const sameOpenedKey = Boolean(sameAccount && (beforeHeld?.digest ? beforeHeld.digest === openedDigest : openedDigest === localDigest));
    const mustReplace =
      (opened.status === 'open' && opened.mustReplace === true) ||
      (sameOpenedKey && (beforeHeld?.mustReplace === true || mustReplaceFlag));
    const productKey: ProductKey = mustReplace ? { ...opened.productKey, mustReplace: true } : opened.productKey;
    let previousKey = sameOpenedKey ? sameAccount?.previousKey : undefined;
    let previousKeyVouched = sameOpenedKey ? sameAccount?.previousKeyVouched : undefined;
    if (!previousKey && opened.status === 'open' && opened.previousKey) {
      previousKey = await exportDataKey(opened.previousKey);
      const prevDigest = await keyDigest(opened.previousKey);
      previousKeyVouched = (productKey.chain ?? []).some((entry) => entry.value === prevDigest);
    }
    return {
      key: productKey.key,
      keys: await keyStateOf(productKey, {
        outcome: opened.outcome,
        beforeHeld: sameOpenedKey ? beforeHeld : null,
        ...(previousKey ? { previousKey, previousKeyVouched } : {}),
      }),
      mustReplace,
    };
  } catch (error) {
    await endUnused(tokens);
    if (error instanceof NoKeyToOpen) refuse(session);
    throw error;
  }
}

/**
 * Where a passkey leaves this device: with this app's key opened by its PRF
 * answer, ready to be adopted; or, on an account with no password whose key
 * it could not open, signed in and joining as after Google or GitHub — or
 * signed straight back in, for a vault that already had the key.
 */
export type PasskeySignedIn =
  | { kind: 'opened'; file: VaultFile; dataKey: CryptoKey; data: VaultData }
  | Extract<ProviderStart, { kind: 'signedIn' | 'join' }>;

/**
 * Joins the account a passkey signs in to. The vault takes this app's key on
 * the account, as with the password, and keeps opening with the device key;
 * the account's password, if it has one, is untouched and still the only
 * other.
 */
export async function signInWithAccountPasskey(unlocked: UnlockedVault, touch: PasskeyTouchSent): Promise<PasskeySignedIn> {
  if (!syncEnabled()) fail('error.syncUnavailable');
  if (unlocked.file.protection.mode !== 'device') fail('error.passkey.masterPassword');
  assertTouch(touch);
  const prf = prfOf(touch.prf);
  // What the server checks of the answer, by name, and nothing else: never
  // the extension results Credential Manager or the browser wrote, which
  // hold the PRF answer (`passkeyCredential`).
  const session = await passkeySignIn(
    platform().syncApiUrl,
    {
      challengeId: touch.challengeId,
      credential: passkeyCredential(touch.answer),
      deviceId: unlocked.data.sync.deviceId,
      deviceName: deviceName(),
    },
    serverFetch(),
  );
  // Kept only once there is somewhere for it: a key that opened, or a join.
  const tokens = memoryTokens(session);
  let root: AccountRoot | null;
  try {
    // A server answering for another passkey says nothing this app takes.
    if (session.passkey.id !== touch.answer.id) fail('error.account.serverMismatch');
    root = await rootOf(session, prf);
  } catch (error) {
    await endUnused(tokens);
    throw error;
  }

  if (!root) {
    // It signed in, and opens nothing here: no PRF, a wrap that does not
    // open, or one dropped since the root was replaced (the account page
    // turns that back on). The account's own way in, then.
    if (session.account.method === 'provider') {
      const { accessToken, refreshToken, account } = session;
      return joinWithSession(unlocked, providerOf(session, unlocked.data.account), { accessToken, refreshToken, account }, { byPasskey: true });
    }
    await endUnused(tokens);
    refuse(session);
  }

  const opened = await openWithRoot(unlocked, session, root, tokens);
  await storeSession({ ...(await tokens.get())!, account: session.account });
  await markReplacementDue(opened.mustReplace);

  const email = session.account.email;
  let data = updateAccount(markEverythingPending(unlocked.data, email), { keys: opened.keys });
  if (session.account.method === 'provider') {
    // A change to the account is confirmed by signing in again with one of
    // its providers, so the vault needs one.
    data = updateAccount(data, { method: 'provider', provider: providerOf(session, unlocked.data.account) });
  }
  return {
    kind: 'opened',
    file: await adoptDataKey(unlocked.file, deviceKeyring(await platform().deviceKey.getOrCreate()), opened.key, data),
    dataKey: opened.key,
    data,
  };
}
