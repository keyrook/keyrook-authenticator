/**
 * Signing in with Google or GitHub, from the service worker's side. The design
 * is keyrook-account's docs/provider-sign-in.md; the crypto is
 * @keyrook/account's `sync/pairing.ts`.
 *
 * A provider account has no password. The provider proves who is signing in;
 * the vault key reaches a new browser only from one already signed in (after
 * the person checks both show the same code) or from the recovery key. So
 * after a provider sign-in this browser is in one of three places:
 *
 * - **new**: no account has this identity. Creating one keeps this vault's
 *   data key and issues the recovery key in the same step.
 * - **signed in**: it already holds the account's key — it was in the account
 *   before and signed out — and simply resumes.
 * - **joining**: it holds a session but not the key, and waits for approval or
 *   for the recovery key. What it is waiting with lives in session storage, so
 *   a service worker stopped mid-wait loses nothing.
 *
 * Two more since an account may sign in more than one way (keyrook-account's
 * S20, S21). An account with a second step answers with a ticket before any
 * session, kept here like the rest until the code comes. And Google or GitHub
 * may sign in to an account that has a password: they say who is signing in,
 * and the password opens the key, so that session is ended and the person
 * signs in with the password — never asked to wait for another browser.
 */
import {
  accountRootFromPasskey,
  adoptDataKey,
  createProviderAccount as createKeyrookProviderAccount,
  deriveRecoveryAuthHash,
  deviceKeyring,
  exportDataKey,
  exportPairingKeys,
  heldKeyOf,
  heldOf,
  HttpSyncAdapter,
  importPairingKeys,
  isGeneration,
  keyDigest,
  keyUnconfirmed,
  keyWritable,
  logout,
  newPairingKeys,
  openRecoveryState,
  openRootPin,
  pairingCode,
  passphraseKeyring,
  pinnedOf,
  providerSession,
  rootsOf,
  rootStanding,
  sealVault,
  signInOptions,
  SyncHttpError,
  unconfirmedHeld,
  unwrapPairedDataKey,
  unwrapRecoveryWrap,
  updateAccount,
  verifyPassword,
  wrapDataKeyForPairing,
  DecryptionError,
  fromBase64,
  isWellFormedRecoveryKey,
  openProductKey,
  openRootWithRecoveryKey,
  type AccountKeyState,
  type AccountRoot,
  type HeldBinding,
  type LoginResponse,
  type OwnerProof,
  type PairingSummary,
  type ProductKey,
  type ProviderTicket,
  type SealedBox,
  type SignInProvider,
  type UnlockedVault,
  type VaultData,
  type VaultFile,
} from '@authx/core';
import { platform } from './platform.js';
import { bindingFirstRun } from './storage.js';
import { AppError, fail, knownMessage } from '@authx/ui/i18n/errors.js';
import type { MessageKey } from '@authx/ui/i18n/locales/en.js';
import type {
  PasskeyPrfSent,
  ProviderOffer,
  ProviderOutcome,
  ProviderPending as ProviderPendingView,
  SecondStepAnswer,
} from '@authx/ui/lib/protocol.js';
import { keyStateOf, markReplacementDue, NoKeyToOpen, OpeningOnly, replacementDueFlag } from './keys.js';
import { finishSignInStep } from './second-step.js';
import {
  accountDataAllowed,
  adapter,
  assertCanSignUpWith,
  deviceName,
  markEverythingPending,
  PRODUCT,
  serverFetch,
  storeSession,
} from './sync.js';
import { sessionStart, tokenStore } from './tokens.js';

const PENDING_KEY = 'authx.providerPending';
const APPROVING_KEY = 'authx.approving';
/** A sign-in that left for the provider in the options tab, until it comes back. */
const TAB_FLOW_KEY = 'authx.providerTabFlow';
/**
 * What the server last said it offers. Server settings, nothing of the
 * person's: kept on disk so the sign-in card is drawn whole the first time,
 * not as the email-only card that becomes another one when the answer comes.
 */
const OFFER_KEY = 'authx.providerOffer';

type StoredKeys = Awaited<ReturnType<typeof exportPairingKeys>>;

/**
 * A request to join, as this browser holds it while it waits. The server says
 * who approved and hands the wrap over, and it is not trusted to say either
 * honestly: the approver key is kept from the poll that first named it — the
 * one the shown code is over — and any later answer naming another ends the
 * request. The wrap is kept because the server hands it over once; it opens
 * only with the kept key, and only once the person has said here that the
 * codes match.
 */
interface HeldPairing {
  id: string;
  keys: StoredKeys;
  /** The approver key the code shown here is over. */
  approverKey?: string;
  /** The data key, wrapped for this browser's pairing key; not opened until `confirmed`. */
  wrap?: SealedBox;
  /** The person said, on this browser, that the other device shows the same code. */
  confirmed?: boolean;
}

/** A provider sign-in that has not finished: an account to create, or one to join. */
export type ProviderPending =
  | { kind: 'signup'; provider: SignInProvider; email: string; signupToken: string }
  | {
      kind: 'join';
      /** Unknown when a passkey signed in and the session named no provider: nothing to say, and nothing to ask, of one. */
      provider?: SignInProvider | undefined;
      email: string;
      accountId?: string;
      pairing?: HeldPairing;
      /** A passkey signed in, and opened nothing here (passkey.ts): said on the page, so it reads why. */
      byPasskey?: boolean;
      /** Other live Authenticator sessions reported by GET /account/keys; 0 means no other device can approve. */
      otherDevices?: number;
    }
  /** No session yet: the account asks for a second step, which `ticket` finishes within five minutes. */
  | { kind: 'secondStep'; provider: SignInProvider; ticket: string; passkeys: boolean };

export async function pendingView(): Promise<ProviderPendingView | null> {
  const pending = await pendingProvider();
  if (!pending) return null;
  return {
    kind: pending.kind,
    provider: pending.provider,
    // The address is the account's to say, once there is a session.
    email: pending.kind === 'secondStep' ? '' : pending.email,
    asked: pending.kind === 'join' && Boolean(pending.pairing),
    ...(pending.kind === 'secondStep' ? { passkeys: pending.passkeys } : {}),
    ...(pending.kind === 'join' && pending.byPasskey ? { byPasskey: true } : {}),
    ...(pending.kind === 'join' && pending.otherDevices !== undefined ? { otherDevices: pending.otherDevices } : {}),
  };
}

export async function pendingProvider(): Promise<ProviderPending | null> {
  return ((await platform().memory.get(PENDING_KEY)) as ProviderPending | undefined) ?? null;
}

async function setPending(pending: ProviderPending | null): Promise<void> {
  if (pending) await platform().memory.set(PENDING_KEY, pending);
  else await platform().memory.remove(PENDING_KEY);
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const isOffer = (value: unknown): value is ProviderOffer =>
  typeof value === 'object' &&
  value !== null &&
  Array.isArray((value as ProviderOffer).providers) &&
  typeof (value as ProviderOffer).inTab === 'boolean';

/** An answer kept by a build from before passkeys says nothing of them, which is no. */
const asOffer = (known: ProviderOffer): ProviderOffer => ({
  ...known,
  passkeys: known.passkeys === true,
  secondStep: known.secondStep === true,
});

/**
 * What the official server offers, said without asking it: on Firefox before
 * the person has let anything be sent, the sign-in card is drawn from this,
 * and the click on one of its buttons is what asks (docs/firefox.md, Data
 * consent). By the window, since only Firefox asks.
 */
export const OFFER_UNASKED: ProviderOffer = { providers: ['google', 'github'], inTab: false, passkeys: false, secondStep: true };

/** Asks the server, and remembers the answer for next time. */
export async function refreshProviderOffer(): Promise<ProviderOffer> {
  // Not even this, before the person has said yes: it names the build and
  // its version, which Firefox counts as data sent.
  if (!(await accountDataAllowed())) return OFFER_UNASKED;
  // Briefly: a server that does not answer should leave the email forms, not
  // a card waiting on it.
  const named = serverFetch();
  const { providers, byMessage, byApp, passkeys, secondStep } = await signInOptions(platform().syncApiUrl, (input, init) =>
    named(input, { ...init, signal: AbortSignal.timeout(5_000) }),
  );
  // An app has no tab to come back to, and a server that cannot hand the
  // answer back to it offers the app no provider at all: the browser it would
  // end in is not the app.
  // Firefox's return page can hand nothing to a tab, whatever the server says
  // it can do for Chrome's.
  const offer: ProviderOffer =
    platform().signInReturn === 'app'
      ? { providers: byApp ? providers : [], inTab: false, passkeys, secondStep }
      : { providers, inTab: byMessage && platform().signInReturn !== 'window', passkeys, secondStep };
  await platform().disk.set(OFFER_KEY, offer);
  return offer;
}

/**
 * The last answer at once, while a fresh one is fetched for next time; the
 * server's answer only the first time, when there is no last one.
 */
export async function providerOffer(): Promise<ProviderOffer> {
  if (!(await accountDataAllowed())) return OFFER_UNASKED;
  const known = await platform().disk.get(OFFER_KEY);
  const fresh = refreshProviderOffer();
  if (isOffer(known)) {
    void fresh.catch(() => undefined);
    return asOffer(known);
  }
  return fresh.catch(() => ({ providers: [], inTab: false, passkeys: false }));
}

/** Where a sign-in starts: our server, which sends the person on to the provider. */
async function flowStart(
  provider: SignInProvider,
  purpose: 'signin' | 'reauth',
  returnBy: 'redirect' | 'message',
): Promise<{ url: string; state: string; verifier: string }> {
  // The window or the tab opens the server's address itself, past
  // serverFetch's check: so the check is made here too.
  if (!(await accountDataAllowed())) fail('error.accountData.withheld');
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const back: Record<string, string> =
    platform().signInReturn === 'app'
      ? { return: 'app', app: platform().clientId }
      : { ext: platform().clientId, ...(returnBy === 'message' ? { return: 'message' } : {}) };
  const url = `${platform().syncApiUrl}/oauth/${provider}/start?${new URLSearchParams({
    ...back,
    challenge,
    state,
    purpose,
  })}`;
  return { url, state, verifier };
}

/**
 * The browser's own sign-in window, through our server, back to this
 * extension's `chromiumapp.org` address with a ticket. The verifier never
 * leaves this function except to redeem that ticket.
 *
 * Re-authenticating uses it always: the change that asked for it is waiting
 * on the page. Signing in uses it only with a server that cannot hand the
 * answer back to a tab.
 */
export async function providerFlow(provider: SignInProvider, purpose: 'signin' | 'reauth'): Promise<ProviderTicket> {
  const { url, state, verifier } = await flowStart(provider, purpose, 'redirect');

  let redirect: string | undefined;
  try {
    redirect = await platform().signInWindow(url);
  } catch {
    // Closing the window is the common case, and the browser's message for it
    // ("The user did not approve access") reads like a failure. It is not one.
    fail('error.signinCancelled');
  }
  const answer = new URLSearchParams(new URL(redirect ?? 'about:blank').hash.slice(1));
  if (answer.get('state') !== state) fail('error.signinStateMismatch');
  return ticketFrom(answer, provider, verifier);
}

/**
 * Signing in in the options tab itself: the tab goes to the provider — whose
 * own page lists the accounts already signed in to this browser — and comes
 * back. The verifier waits in session memory, since this worker may well be
 * stopped while the person chooses.
 */
export async function beginTabFlow(provider: SignInProvider): Promise<string> {
  const { url, state, verifier } = await flowStart(provider, 'signin', 'message');
  await platform().memory.set(TAB_FLOW_KEY, { provider, state, verifier });
  return url;
}

/**
 * The sign-in an answer from the server's return page belongs to, taken so it
 * cannot be answered twice; null — and nothing taken — when it is not the one
 * this browser is waiting for.
 */
export async function takeTabFlow(
  answer: URLSearchParams,
): Promise<{ provider: SignInProvider; verifier: string } | null> {
  const flow = (await platform().memory.get(TAB_FLOW_KEY)) as
    | { provider: SignInProvider; state: string; verifier: string }
    | undefined;
  if (!flow || answer.get('state') !== flow.state) return null;
  await platform().memory.remove(TAB_FLOW_KEY);
  return { provider: flow.provider, verifier: flow.verifier };
}

const OUTCOME_KEY = 'authx.providerOutcome';

/** Kept for the account page the tab comes back to. */
export async function setTabOutcome(outcome: ProviderOutcome): Promise<void> {
  await platform().memory.set(OUTCOME_KEY, outcome);
}

/** Said once: a page opened later has nothing to report. */
export async function takeTabOutcome(): Promise<ProviderOutcome | null> {
  const outcome = (await platform().memory.get(OUTCOME_KEY)) as ProviderOutcome | undefined;
  if (!outcome) return null;
  await platform().memory.remove(OUTCOME_KEY);
  return outcome;
}

/** The ticket in a provider's answer, or why there is none. */
export function ticketFrom(answer: URLSearchParams, provider: SignInProvider, verifier: string): ProviderTicket {
  const error = answer.get('error');
  if (error === 'refused') {
    // The server relays the provider's reason in English; the page translates
    // the ones it knows.
    const reason = answer.get('message');
    if (reason) throw new Error(reason);
    fail('error.provider.refusedBy', { provider: label(provider) });
  }
  if (error === 'denied') fail('error.signinCancelled');
  if (error) fail('error.provider.unreachable', { provider: label(provider) });
  const ticket = answer.get('ticket');
  if (!ticket) fail('error.signinUnfinished');
  return { ticket, verifier };
}

export const label = (provider: SignInProvider) => (provider === 'github' ? 'GitHub' : 'Google');

/**
 * Proves that `dataKey` is this account's Authenticator key — via the rooted
 * product pin (accounts with an account root), or via the legacy sealed kit
 * state for accounts created before roots. Never accepts an older root than
 * this device's local record (`rootsLeft`), and records a generation only from
 * a binding checked or made (a paired key is vouched with `generation: null`).
 */
async function verifyAccountKey(
  dataKey: CryptoKey,
  existingKeys: AccountKeyState | undefined,
  { fromPairing = false, currentKey, accountId }: { fromPairing?: boolean; currentKey?: CryptoKey; accountId?: string } = {},
): Promise<{ ok: true; keys?: AccountKeyState; mustReplace: boolean } | { ok: false; otherDevices?: number }> {
  const held = await adapter().accountKeys().catch(() => null);
  const firstRun = await bindingFirstRun();
  if (held?.box && held.root) {
    if (!isGeneration(held.root.generation) || !isGeneration(held.box.keyGeneration)) {
      return { ok: false, ...(held.otherDevices !== undefined ? { otherDevices: held.otherDevices } : {}) };
    }
    try {
      const pin = await openRootPin(dataKey, held.box.pin, held.accountId, PRODUCT);
      if (pin.root === held.root.publicKey) {
        const sameAccount = existingKeys?.accountId === held.accountId ? existingKeys : undefined;
        const priorRoots = sameAccount ? rootsOf(sameAccount) : [];
        if (priorRoots.length > 0) {
          const standing = rootStanding(priorRoots, pin.root);
          // Never go back to a root this device moved off; a new root requires explicit confirmation (pairing or recovery key).
          if (standing === 'older' || (standing === 'new' && !fromPairing)) {
            return { ok: false, ...(held.otherDevices !== undefined ? { otherDevices: held.otherDevices } : {}) };
          }
        }
        const rootsLeft = priorRoots.filter((root) => root !== pin.root);
        const newDigest = await keyDigest(dataKey);
        const priorDigest = sameAccount?.held?.digest ?? (currentKey ? await keyDigest(currentKey) : undefined);
        // Trust only stays with the exact same key (matched by digest); never transfer key A's vouching to key B.
        const sameKey = Boolean(sameAccount && sameAccount.root === pin.root && priorDigest !== undefined && priorDigest === newDigest);
        const priorHeld = sameKey ? heldOf(sameAccount, firstRun) : null;
        let heldBinding: HeldBinding;
        if (fromPairing) {
          // Confirmed over a pairing code: vouched, generation stays null until a binding checks under the root.
          heldBinding = {
            vouched: true,
            generation: null,
            chain: [],
            replacedChecks: [],
            bound: false,
            digest: newDigest,
            ...(priorHeld?.mustReplace ? { mustReplace: true } : {}),
          };
        } else if (sameKey && priorHeld) {
          heldBinding = { ...priorHeld, digest: newDigest };
        } else {
          heldBinding = unconfirmedHeld({ digest: newDigest });
        }
        const mustReplace = held.box.mustReplace === true || heldBinding.mustReplace === true;
        if (mustReplace) heldBinding = { ...heldBinding, mustReplace: true };
        return {
          ok: true,
          keys: {
            accountId: held.accountId,
            root: pin.root,
            ...(rootsLeft.length ? { rootsLeft } : {}),
            rootGeneration: held.root.generation,
            keyGeneration: held.box.keyGeneration,
            sheetVerifiedAt: pin.sheetVerifiedAt,
            held: heldBinding,
          },
          mustReplace,
        };
      }
    } catch {
      // Not the key in the box.
    }
    return { ok: false, ...(held.otherDevices !== undefined ? { otherDevices: held.otherDevices } : {}) };
  }
  // Never fall back to a legacy rootless verification when this vault already pinned a rooted account
  // and `/account/keys` errored, the pending join has no `accountId` (from a prior build), or the server
  // hid root/box for that account: doing so would either downgrade the rooted account or carry key A's trust onto key B.
  if (
    existingKeys &&
    (!held || !accountId || held.accountId === existingKeys.accountId || accountId === existingKeys.accountId)
  ) {
    return { ok: false, ...(held?.otherDevices !== undefined ? { otherDevices: held.otherDevices } : {}) };
  }
  const head = await adapter().pull(0);
  if (head.recovery) {
    try {
      await openRecoveryState(dataKey, head.recovery);
      return { ok: true, mustReplace: false };
    } catch {
      // Not the legacy key either.
    }
  }
  return { ok: false, ...(held?.otherDevices !== undefined ? { otherDevices: held.otherDevices } : {}) };
}

function signedInData(data: VaultData, email: string, provider: SignInProvider | undefined): VaultData {
  return updateAccount(markEverythingPending(data, email), { method: 'provider', provider });
}

export type ProviderStart =
  | { kind: 'new'; email: string }
  | { kind: 'signedIn'; file: VaultFile; data: VaultData }
  | { kind: 'join'; email: string; otherDevices?: number }
  | { kind: 'password'; provider: SignInProvider; email: string }
  | { kind: 'secondStep'; passkeys: boolean };

/**
 * Redeems a sign-in's ticket. For the vault's write queue: the provider's
 * window, which can stay open for minutes, is `providerFlow` and comes first.
 */
export async function startProviderSignIn(
  unlocked: UnlockedVault,
  provider: SignInProvider,
  ticket: ProviderTicket,
): Promise<ProviderStart> {
  const answer = await providerSession(
    platform().syncApiUrl,
    { ...ticket, secondStep: true, deviceId: unlocked.data.sync.deviceId, deviceName: deviceName() },
    serverFetch(),
  ).catch((error: unknown) => {
    if (error instanceof SyncHttpError && error.code === 'email_taken') throw new Error(error.message);
    throw error;
  });

  if (answer.status === 'new') {
    await setPending({ kind: 'signup', provider, email: answer.email, signupToken: answer.signupToken });
    return { kind: 'new', email: answer.email };
  }
  if (answer.status === 'second_step') {
    await setPending({ kind: 'secondStep', provider, ticket: answer.secondStep.ticket, passkeys: answer.secondStep.passkeys });
    return { kind: 'secondStep', passkeys: answer.secondStep.passkeys };
  }
  // Adding this identity to an account with a password is the account page's;
  // the server answers so to that page alone, but a product is told the same.
  if (answer.status === 'link') fail('error.server.emailTakenPassword', { email: answer.email });
  return withProviderSession(unlocked, provider, answer.session);
}

/** The server's word that a second step's ticket is gone. */
const STEP_EXPIRED = 'That sign-in has expired. Sign in again.';

/** Finishes the sign-in waiting at its second step, then goes on as any provider sign-in does. */
export async function finishProviderStep(unlocked: UnlockedVault, answer: SecondStepAnswer): Promise<ProviderStart> {
  const pending = await pendingProvider();
  if (pending?.kind !== 'secondStep') fail('error.secondStep.expired');
  const session = await finishSignInStep(pending.ticket, answer).catch(async (error: unknown) => {
    // Its ticket is spent or past its five minutes: the sign-in starts again.
    // A wrong code leaves it, for the few tries the server allows.
    if (error instanceof SyncHttpError && error.message === STEP_EXPIRED) await setPending(null);
    throw error;
  });
  return withProviderSession(unlocked, pending.provider, session);
}

/** The ticket of the Google or GitHub sign-in waiting at its second step. */
export async function providerStepTicket(): Promise<string> {
  const pending = await pendingProvider();
  if (pending?.kind !== 'secondStep') fail('error.secondStep.expired');
  return pending.ticket;
}

/** Where a session from Google or GitHub leaves this browser. */
async function withProviderSession(
  unlocked: UnlockedVault,
  provider: SignInProvider,
  session: Pick<LoginResponse, 'accessToken' | 'refreshToken' | 'account'>,
): Promise<ProviderStart> {
  const email = session.account.email;
  if (session.account.method === 'password') {
    // Who is signing in is proved; what opens the key is the password, and a
    // vault signed in to a password account opens with it or its device key.
    // So this session is ended unused, and the password signs in.
    await setPending(null);
    await logout(platform().syncApiUrl, session.refreshToken, serverFetch()).catch(() => undefined);
    return { kind: 'password', provider, email };
  }
  return joinWithSession(unlocked, provider, session);
}

/**
 * Where a session on an account with no password leaves this device, once
 * nothing it came with opened the key: signed in, if this vault has had the
 * key all along, or waiting for another device or the recovery key. Google or
 * GitHub end here, and so does a passkey that opened nothing (passkey.ts):
 * either way the session is kept, and the key comes as on any new device.
 */
export async function joinWithSession(
  unlocked: UnlockedVault,
  provider: SignInProvider | undefined,
  session: Pick<LoginResponse, 'accessToken' | 'refreshToken' | 'account'>,
  { byPasskey = false }: { byPasskey?: boolean } = {},
): Promise<Extract<ProviderStart, { kind: 'signedIn' | 'join' }>> {
  const email = session.account.email;
  await storeSession(session);
  // Signed in here before, then out: this vault already has the key.
  const verified = await verifyAccountKey(unlocked.dataKey, unlocked.data.account.keys, {
    currentKey: unlocked.dataKey,
    accountId: session.account.id,
  });
  if (verified.ok) {
    await setPending(null);
    const base = signedInData(unlocked.data, email, provider);
    let nextKeys: AccountKeyState | undefined = verified.keys;
    if (!nextKeys && unlocked.data.account.keys) {
      const existing = unlocked.data.account.keys;
      const localDigest = await keyDigest(unlocked.dataKey);
      const sameKey =
        existing.accountId === session.account.id && (!existing.held?.digest || existing.held.digest === localDigest);
      nextKeys = sameKey ? existing : undefined;
    }
    const data = updateAccount(base, { keys: nextKeys });
    if (verified.mustReplace) await markReplacementDue(true);
    return { kind: 'signedIn', file: await sealVault(unlocked.file, unlocked.dataKey, data), data };
  }
  const otherDevices = verified.otherDevices;
  await setPending({
    kind: 'join',
    provider,
    email,
    accountId: session.account.id,
    ...(byPasskey ? { byPasskey } : {}),
    ...(otherDevices !== undefined ? { otherDevices } : {}),
  });
  return { kind: 'join', email, ...(otherDevices !== undefined ? { otherDevices } : {}) };
}

/**
 * Creates the provider account with an account root and this vault's data key.
 * When `password` is chosen, the account opens with that master password on
 * every device and app without needing pairing or the recovery key.
 */
export async function createProviderAccount(
  unlocked: UnlockedVault,
  password?: string,
): Promise<{ file: VaultFile; data: VaultData; recoveryKey: string }> {
  const pending = await pendingProvider();
  if (pending?.kind !== 'signup') fail('error.signupPendingExpired');
  if (password !== undefined) await assertCanSignUpWith(unlocked, password);

  const made = await createKeyrookProviderAccount(
    { baseUrl: platform().syncApiUrl, fetcher: serverFetch() },
    {
      signupToken: pending.signupToken,
      product: PRODUCT,
      existingKey: unlocked.dataKey,
      ...(password !== undefined ? { password } : {}),
      deviceId: unlocked.data.sync.deviceId,
      deviceName: deviceName(),
    },
  ).catch((error: unknown) => {
    if (error instanceof SyncHttpError && error.code === 'email_taken') throw new Error(error.message);
    throw error;
  });
  await storeSession(made.session);
  await setPending(null);

  const signed =
    password !== undefined
      ? updateAccount(markEverythingPending(unlocked.data, pending.email), {
          method: 'password',
          provider: pending.provider,
          keys: await keyStateOf(made.productKey, { outcome: 'made' }),
        })
      : updateAccount(signedInData(unlocked.data, pending.email, pending.provider), {
          keys: await keyStateOf(made.productKey, { outcome: 'made' }),
        });
  const data = { ...signed, sync: { ...signed.sync, pendingRecoveryKey: made.recoveryKey } };
  return {
    file: await sealVault(unlocked.file, unlocked.dataKey, data),
    data,
    recoveryKey: made.recoveryKey,
  };
}

/** Gives up on a sign-in in progress; a joining browser's session goes too. */
export async function cancelProviderSignIn(): Promise<boolean> {
  const pending = await pendingProvider();
  await setPending(null);
  if (pending?.kind === 'join' && pending.pairing) {
    await adapter().denyPairing(pending.pairing.id).catch(() => {});
  }
  return pending?.kind === 'join';
}

/**
 * Adopts the account's key once it is proved to be the account's: by the
 * account's rooted pin or legacy sealed kit, for a key handed over by another
 * device or this app's own recovery kit; or, with `opened`, by the account's
 * root, which the recovery key opened here and which opened the key.
 */
async function adopt(
  unlocked: UnlockedVault,
  pending: Extract<ProviderPending, { kind: 'join' }>,
  dataKey: CryptoKey,
  password: string | undefined,
  opened?: { keys: AccountKeyState; mustReplace: boolean },
  options?: { fromPairing?: boolean },
) {
  let resolved = opened;
  if (!resolved) {
    const verified = await verifyAccountKey(dataKey, unlocked.data.account.keys, {
      fromPairing: options?.fromPairing === true,
      currentKey: unlocked.dataKey,
      accountId: pending.accountId,
    });
    if (!verified.ok) fail('error.pairingWrongKey');
    if (verified.keys) resolved = { keys: verified.keys, mustReplace: verified.mustReplace };
  }
  let keyring;
  if (unlocked.file.protection.mode === 'passphrase') {
    if (!password || !(await verifyPassword(unlocked.file, password))) {
      fail('error.joinNeedsMasterPassword');
    }
    keyring = await passphraseKeyring(password);
  } else {
    keyring = deviceKeyring(await platform().deviceKey.getOrCreate());
  }
  const signed = signedInData(unlocked.data, pending.email, pending.provider);
  let nextKeys: AccountKeyState | undefined = resolved?.keys;
  if (!nextKeys && unlocked.data.account.keys) {
    // When no rooted key state was returned (legacy path), drop prior `account.keys`
    // unless `pending.accountId` is present and matches both the account and key digest.
    // A pending join saved from a prior build without `accountId` is treated as a different account.
    const existing = unlocked.data.account.keys;
    const newDigest = await keyDigest(dataKey);
    const priorDigest = existing.held?.digest ?? (await keyDigest(unlocked.dataKey));
    const sameAccount = Boolean(pending.accountId) && existing.accountId === pending.accountId;
    if (sameAccount && newDigest === priorDigest) nextKeys = existing;
  }
  const data = updateAccount(signed, { keys: nextKeys });
  const file = await adoptDataKey(unlocked.file, keyring, dataKey, data);
  if (resolved) await markReplacementDue(resolved.mustReplace);
  else if (!nextKeys) await markReplacementDue(false);
  await setPending(null);
  return { file, dataKey, data };
}

// --- The browser that asks --------------------------------------------------

/**
 * Asks the account's other browsers to let this one in. A vault that locks
 * with a master password needs it to take the account's key, so it is checked
 * here, before anyone is asked to approve.
 */
export async function requestPairing(unlocked: UnlockedVault, password?: string): Promise<{ id: string }> {
  const pending = await pendingProvider();
  if (pending?.kind !== 'join') fail('error.signInFirst');
  if (unlocked.file.protection.mode === 'passphrase' && !(password && (await verifyPassword(unlocked.file, password)))) {
    fail('error.notThisVaultsPassword');
  }
  // One request at a time: asking again replaces the last one on the server too.
  const keys = await newPairingKeys();
  const { id } = await adapter().requestPairing({ publicKey: keys.publicKey, deviceName: deviceName() });
  await setPending({ ...pending, pairing: { id, keys: await exportPairingKeys(keys) } });
  return { id };
}

export type PairingProgress =
  | { state: 'waiting' }
  /** Both devices show `code`; `confirmed` once the person has said so here. */
  | { state: 'compare'; code: string; confirmed: boolean }
  | { state: 'joined'; file: VaultFile; dataKey: CryptoKey; data: VaultData };

type Joining = Extract<ProviderPending, { kind: 'join' }>;

/** The request this browser is waiting on, with what it has kept of it. */
async function heldPairing(unlocked: UnlockedVault, password: string | undefined) {
  const pending = await pendingProvider();
  if (pending?.kind !== 'join' || !pending.pairing) fail('error.nothingWaiting');
  // Before asking: a vault that cannot take the key once it opens would have
  // to ask the other browser all over again.
  if (unlocked.file.protection.mode === 'passphrase' && !password) {
    fail('error.joinNeedsMasterPassword');
  }
  return { pending, pairing: pending.pairing };
}

/**
 * The server answered for another approver than the one whose code was shown,
 * or opened a wrap with nothing in it: the request ends here and on the
 * server, and nothing it carried is opened.
 */
async function forged(pending: Joining, id: string): Promise<never> {
  await setPending({ ...pending, pairing: undefined });
  await adapter().denyPairing(id).catch(() => {});
  fail('error.pairingForgedAsk');
}

/**
 * Opens the kept wrap with the kept approver key — never one the server names
 * later — once the person has said here that the codes match.
 */
async function openHeld(unlocked: UnlockedVault, pending: Joining, pairing: HeldPairing, password: string | undefined) {
  const { approverKey } = pairing;
  if (approverKey === undefined) fail('error.nothingWaiting');
  const keys = await importPairingKeys(pairing.keys);
  const code = await pairingCode(pairing.id, keys.publicKey, approverKey);
  if (!pairing.confirmed || !pairing.wrap) return { state: 'compare' as const, code, confirmed: Boolean(pairing.confirmed) };
  let dataKey: CryptoKey;
  try {
    dataKey = await unwrapPairedDataKey(keys, pairing.id, approverKey, pairing.wrap);
  } catch (error) {
    if (error instanceof DecryptionError) return forged(pending, pairing.id);
    throw error;
  }
  return { state: 'joined' as const, ...(await adopt(unlocked, pending, dataKey, password, undefined, { fromPairing: true })) };
}

export async function pollPairing(unlocked: UnlockedVault, password?: string): Promise<PairingProgress> {
  const { pending, pairing } = await heldPairing(unlocked, password);
  // Already handed over: the server has forgotten it, and has nothing more to say.
  if (pairing.wrap) return openHeld(unlocked, pending, pairing, password);

  let status;
  try {
    status = await adapter().pairingStatus(pairing.id);
  } catch (error) {
    if (error instanceof SyncHttpError && error.code === 'not_found') {
      await setPending({ ...pending, pairing: undefined });
      fail('error.pairingExpired');
    }
    throw error;
  }
  // Once a code is shown, the approver it is over is the only one: a server
  // that names another, or none, is answering for someone else. An honest one
  // never does — a request is accepted once, and a denied one is gone.
  if (pairing.approverKey !== undefined && status.approverKey !== pairing.approverKey) {
    return forged(pending, pairing.id);
  }
  if (status.status === 'waiting' || !status.approverKey) return { state: 'waiting' };

  const held: HeldPairing = {
    ...pairing,
    approverKey: status.approverKey,
    ...(status.status === 'approved' && status.wrap ? { wrap: status.wrap } : {}),
  };
  // Kept before the code is shown: it is the code's key from here on.
  if (held.approverKey !== pairing.approverKey || held.wrap !== pairing.wrap) {
    await setPending({ ...pending, pairing: held });
  }
  return openHeld(unlocked, pending, held, password);
}

/**
 * The person's answer, on this browser, to whether the other device shows the
 * code this one does. Yes opens the wrap if it is here, or waits for it; no
 * ends the request on the server too.
 */
export async function confirmPairing(
  unlocked: UnlockedVault,
  matches: boolean,
  password?: string,
): Promise<PairingProgress | null> {
  const { pending, pairing } = await heldPairing(unlocked, password);
  // Nothing has been shown to say yes to.
  if (pairing.approverKey === undefined) fail('error.nothingWaiting');
  if (!matches) {
    await setPending({ ...pending, pairing: undefined });
    await adapter().denyPairing(pairing.id).catch(() => {});
    return null;
  }
  const held: HeldPairing = { ...pairing, confirmed: true };
  await setPending({ ...pending, pairing: held });
  return openHeld(unlocked, pending, held, password);
}

/**
 * This app's key, opened with the account's own recovery key on an account
 * with a root — the sheet the account page or another Keyrook app printed:
 * it opens the root here, from the wrap the server keeps, and the root this
 * app's key. Never sent; the server cannot make a wrap that opens under it.
 * Null when the account has no root, the key does not open its wrap, or the
 * account holds no key of this app's to open — it may still be this app's
 * own kit, from before keys per product, which then has its turn.
 */
async function openedByAccountRecoveryKey(
  unlocked: UnlockedVault,
  recoveryKey: string,
): Promise<{ dataKey: CryptoKey; keys: AccountKeyState; mustReplace: boolean } | null> {
  if (!isWellFormedRecoveryKey(recoveryKey)) return null;
  const normalApi = new HttpSyncAdapter({ baseUrl: platform().syncApiUrl, tokens: tokenStore, fetcher: serverFetch() });
  const held = await normalApi.accountKeys();
  // The account this session is for, and no other the server names.
  const signedInAs = (await sessionStart.get())?.accountId;
  if (!held.root?.recoveryWrap || (signedInAs !== undefined && held.accountId !== signedInAs)) return null;
  let root;
  try {
    root = await openRootWithRecoveryKey(held.root.recoveryWrap, recoveryKey, held.accountId);
  } catch (error) {
    if (error instanceof DecryptionError) return null;
    throw error;
  }
  // Only block creating Authenticator's first box when the account still holds
  // an unmigrated pre-root Authenticator key (hasLegacyKey === true) so old
  // synced records are never orphaned. Accounts created by Passhold or the
  // account page have hasLegacyKey === false and safely join right away.
  const api =
    !held.box && held.hasLegacyKey === true
      ? new OpeningOnly({ baseUrl: platform().syncApiUrl, tokens: tokenStore, fetcher: serverFetch() })
      : normalApi;
  const firstRun = await bindingFirstRun();
  const heldState = unlocked.data.account.keys;
  const localDigest = await keyDigest(unlocked.dataKey);
  const sameAccount = heldState?.accountId === held.accountId ? heldState : undefined;
  const beforeHeld = sameAccount ? heldOf(sameAccount, firstRun) : null;
  const sameLocalKey = Boolean(beforeHeld && (!beforeHeld.digest || beforeHeld.digest === localDigest));
  const heldKey = sameAccount ? heldKeyOf(unlocked.dataKey, beforeHeld, localDigest) : undefined;
  const mustReplaceFlag = await replacementDueFlag();
  const mustReplaceKey =
    !heldKey && sameLocalKey && (beforeHeld?.mustReplace === true || mustReplaceFlag) ? unlocked.dataKey : undefined;
  const pinned = pinnedOf(sameAccount);
  // Only a fresh local key (no prior account state) or an already-vouched key for this account may be bound as existingKey.
  const existingKeyVouched =
    !heldState ||
    (Boolean(sameAccount) && beforeHeld?.vouched === true && sameLocalKey && !beforeHeld.mustReplace && !mustReplaceFlag);
  const existingOnly = Boolean(sameAccount && !heldKey && held.root.publicKey === sameAccount.root);
  let opened;
  try {
    opened = await openProductKey(api, {
      accountId: held.accountId,
      product: PRODUCT,
      unlockWith: { root },
      existingKey: unlocked.dataKey,
      existingKeyVouched,
      ...(existingOnly ? { existingOnly: true } : {}),
      recoveryKeyTyped: true,
      ...(heldKey ? { held: heldKey } : {}),
      ...(mustReplaceKey ? { mustReplaceKey } : {}),
      ...(pinned ? { pinned } : {}),
    });
    if (
      opened.status === 'refused' &&
      opened.reason === 'chain' &&
      pinned &&
      rootStanding(pinned.roots, root.publicKey) === 'new'
    ) {
      opened = await openProductKey(api, {
        accountId: held.accountId,
        product: PRODUCT,
        unlockWith: { root },
        existingKey: unlocked.dataKey,
        existingKeyVouched: false,
        recoveryKeyTyped: true,
        pinned,
      });
    }
  } catch (error) {
    if (error instanceof NoKeyToOpen) return null;
    throw error;
  }
  // Another product replaced the root, and this app's key has not followed:
  // only a device that holds it can seal it to the new one.
  if (opened.status === 'awaiting-confirmation') fail('error.keys.awaitingConfirmation');
  if (opened.status === 'refused') fail('error.keys.refused');
  if (opened.status !== 'open' && opened.status !== 'joined') return null;
  await normalApi.recoveryChecked({ rootRecoveryAuthHash: await deriveRecoveryAuthHash(recoveryKey) }).catch(() => undefined);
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
    dataKey: productKey.key,
    keys: await keyStateOf(productKey, {
      outcome: opened.outcome,
      beforeHeld: sameOpenedKey ? beforeHeld : null,
      ...(previousKey ? { previousKey, previousKeyVouched } : {}),
    }),
    mustReplace,
  };
}

/** Joining with the recovery key instead, when no other browser is left. */
export async function joinWithRecoveryKey(unlocked: UnlockedVault, recoveryKey: string, password?: string) {
  const pending = await pendingProvider();
  if (pending?.kind !== 'join') fail('error.signInFirst');
  const byRoot = await openedByAccountRecoveryKey(unlocked, recoveryKey);
  if (byRoot) {
    if (pending.pairing) await adapter().denyPairing(pending.pairing.id).catch(() => {});
    return adopt(unlocked, pending, byRoot.dataKey, password, byRoot);
  }
  let dataKey: CryptoKey;
  try {
    const { wrap } = await adapter().recoveryWrap({ recoveryAuthHash: await deriveRecoveryAuthHash(recoveryKey) });
    dataKey = await unwrapRecoveryWrap(wrap, recoveryKey);
  } catch (error) {
    if (error instanceof SyncHttpError && error.code === 'forbidden') fail('error.recoveryKeyWrong');
    if (error instanceof DecryptionError) fail('error.recoveryKeyWrong');
    throw error;
  }
  if (pending.pairing) await adapter().denyPairing(pending.pairing.id).catch(() => {});
  return adopt(unlocked, pending, dataKey, password);
}

/** Credential ids of unlocking passkeys on the account being joined, if any. */
export async function pairingPasskeyIds(): Promise<string[]> {
  const pending = await pendingProvider();
  if (pending?.kind !== 'join') return [];
  try {
    const api = new HttpSyncAdapter({ baseUrl: platform().syncApiUrl, tokens: tokenStore, fetcher: serverFetch() });
    const held = await api.accountKeys();
    const signedInAs = (await sessionStart.get())?.accountId;
    if (signedInAs !== undefined && held.accountId !== signedInAs) return [];
    return (held.passkeyWraps ?? []).map((entry) => entry.id);
  } catch {
    return [];
  }
}

/**
 * Joining a provider account by opening its root locally with an unlocking
 * account passkey's PRF answer. Unlike a recovery key, a passkey's PRF does
 * not change across root rotations, so a new unpinned root is refused with
 * `error.keys.confirmRoot` rather than accepted silently.
 */
export async function joinWithAccountPasskey(
  unlocked: UnlockedVault,
  passkey: PasskeyPrfSent,
  password?: string,
) {
  const pending = await pendingProvider();
  if (pending?.kind !== 'join') fail('error.signInFirst');
  if (unlocked.file.protection.mode === 'passphrase') {
    if (!password) fail('error.joinNeedsMasterPassword');
    if (!(await verifyPassword(unlocked.file, password))) fail('error.notThisVaultsPassword');
  }
  let prf: Uint8Array | null = null;
  if (typeof passkey?.prf === 'string') {
    try {
      const bytes = fromBase64(passkey.prf);
      prf = bytes.length === 32 ? bytes : null;
    } catch {
      prf = null;
    }
  }
  if (!prf || typeof passkey?.credentialId !== 'string') fail('error.passkey.noUnlockProvider');

  const normalApi = new HttpSyncAdapter({ baseUrl: platform().syncApiUrl, tokens: tokenStore, fetcher: serverFetch() });
  const held = await normalApi.accountKeys();
  const signedInAs = (await sessionStart.get())?.accountId;
  if (!held.root || (signedInAs !== undefined && held.accountId !== signedInAs)) {
    fail('error.passkey.noUnlockProvider');
  }
  const unwrapped = await accountRootFromPasskey(normalApi, held.accountId, { credentialId: passkey.credentialId, prf });
  if (!unwrapped) fail('error.passkey.noUnlockProvider');
  if (unwrapped.root.publicKey !== unwrapped.reportedRoot) {
    throw new Error('The server reported an account key other than the one that opened.');
  }
  const root: AccountRoot = unwrapped.root;

  const api =
    !held.box && held.hasLegacyKey === true
      ? new OpeningOnly({ baseUrl: platform().syncApiUrl, tokens: tokenStore, fetcher: serverFetch() })
      : normalApi;
  const firstRun = await bindingFirstRun();
  const heldState = unlocked.data.account.keys;
  const localDigest = await keyDigest(unlocked.dataKey);
  const sameAccount = heldState?.accountId === held.accountId ? heldState : undefined;
  if (sameAccount?.rootsLeft?.includes(root.publicKey)) fail('error.keys.refused');
  const beforeHeld = sameAccount ? heldOf(sameAccount, firstRun) : null;
  const sameLocalKey = Boolean(beforeHeld && (!beforeHeld.digest || beforeHeld.digest === localDigest));
  const heldKey = sameAccount ? heldKeyOf(unlocked.dataKey, beforeHeld, localDigest) : undefined;
  const mustReplaceFlag = await replacementDueFlag();
  const mustReplaceKey =
    !heldKey && sameLocalKey && (beforeHeld?.mustReplace === true || mustReplaceFlag) ? unlocked.dataKey : undefined;
  const pinned = pinnedOf(sameAccount);
  const existingKeyVouched =
    !heldState ||
    (Boolean(sameAccount) && beforeHeld?.vouched === true && sameLocalKey && !beforeHeld.mustReplace && !mustReplaceFlag);
  const existingOnly = Boolean(sameAccount && !heldKey && held.root.publicKey === sameAccount.root);
  let opened;
  try {
    opened = await openProductKey(api, {
      accountId: held.accountId,
      product: PRODUCT,
      unlockWith: { root },
      existingKey: unlocked.dataKey,
      existingKeyVouched,
      ...(existingOnly ? { existingOnly: true } : {}),
      ...(heldKey ? { held: heldKey } : {}),
      ...(mustReplaceKey ? { mustReplaceKey } : {}),
      ...(pinned ? { pinned } : {}),
    });
  } catch (error) {
    if (error instanceof NoKeyToOpen) fail('error.passkey.noUnlockProvider');
    throw error;
  }
  if (opened.status === 'awaiting-confirmation') fail('error.keys.awaitingConfirmation');
  if (opened.status === 'confirm-root') fail('error.keys.confirmRoot');
  if (opened.status === 'refused') fail('error.keys.refused');
  if (opened.status !== 'open' && opened.status !== 'joined') fail('error.passkey.noUnlockProvider');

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
  const byRoot = {
    dataKey: productKey.key,
    keys: await keyStateOf(productKey, {
      outcome: opened.outcome,
      beforeHeld: sameOpenedKey ? beforeHeld : null,
      ...(previousKey ? { previousKey, previousKeyVouched } : {}),
    }),
    mustReplace,
  };
  if (pending.pairing) await adapter().denyPairing(pending.pairing.id).catch(() => {});
  return adopt(unlocked, pending, byRoot.dataKey, password, byRoot);
}

// --- The browser that approves ----------------------------------------------

type Approving = Record<string, { keys: StoredKeys; requesterKey: string }>;

async function approving(): Promise<Approving> {
  return ((await platform().memory.get(APPROVING_KEY)) as Approving | undefined) ?? {};
}

export function openPairings(): Promise<PairingSummary[]> {
  return adapter().openPairings();
}

/**
 * Starts approving a request: sends this browser's key, and returns the code
 * computed over both. The requester's key is kept as it was when the code was
 * shown, so approving later wraps for exactly that key — a key swapped in
 * between would be a different code.
 */
export async function acceptPairing(id: string): Promise<{ code: string }> {
  const request = (await openPairings()).find((pairing) => pairing.id === id);
  if (!request) fail('error.pairingEnded');
  const keys = await newPairingKeys();
  const code = await pairingCode(id, request.requesterKey, keys.publicKey);
  await adapter().acceptPairing(id, keys.publicKey);
  await platform().memory.set(APPROVING_KEY, {
    ...(await approving()),
    [id]: { keys: await exportPairingKeys(keys), requesterKey: request.requesterKey },
  });
  return { code };
}

/** The person said the codes match: send the data key, wrapped for that browser alone. Only a key this device vouches for may be paired. */
export async function approvePairing(unlocked: UnlockedVault, id: string): Promise<void> {
  const firstRun = await bindingFirstRun();
  if (!keyWritable(unlocked.data.account.keys, firstRun) || (unlocked.data.account.keys && (await replacementDueFlag()))) {
    fail(keyUnconfirmed(unlocked.data.account.keys, firstRun) ? 'error.keys.unconfirmed' : 'error.keys.replaceDue');
  }
  const all = await approving();
  const held = all[id];
  if (!held) fail('error.approveAgain');
  const wrap = await wrapDataKeyForPairing(unlocked.dataKey, await importPairingKeys(held.keys), id, held.requesterKey);
  await adapter().approvePairing(id, wrap);
  delete all[id];
  await platform().memory.set(APPROVING_KEY, all);
}

export async function denyPairing(id: string): Promise<void> {
  await adapter().denyPairing(id);
  const all = await approving();
  delete all[id];
  await platform().memory.set(APPROVING_KEY, all);
}

// --- Proving the owner --------------------------------------------------------

/**
 * A Google or GitHub sign-in made to prove the owner, until the server spends
 * it. It spends one only once the second step is right too (keyrook-account
 * eb96706), so a change refused for a missing or wrong code is asked again
 * with the same sign-in, not with another trip to the provider.
 */
const REAUTH_KEY = 'authx.ownerReauth';
/** The server's two minutes from issuing it, less the trip back and a request's time. */
const REAUTH_FOR = 100_000;

interface KeptReauth {
  provider: SignInProvider;
  email: string | null;
  reauth: ProviderTicket;
  until: number;
  /** Set only by `settleOwnerProof`: until then, nothing says the server left it unspent. */
  stepRefused: boolean;
}

/**
 * What a change to the account needs: the password on a password account, a
 * fresh sign-in with the provider on a provider account — or the one a change
 * just made, while only its second step was refused (`settleOwnerProof`).
 */
export async function ownerProof(data: VaultData, authHash: () => Promise<string>): Promise<OwnerProof> {
  if (data.account.method === 'provider') {
    // Signed in with a passkey, which does not say whose sign-in the account
    // is: there is no password to ask for, and no provider to ask either.
    if (!data.account.provider) fail('error.providerHasNoPassword');
    const provider = data.account.provider;
    const kept = (await platform().memory.get(REAUTH_KEY)) as KeptReauth | undefined;
    if (kept?.stepRefused && kept.provider === provider && kept.email === data.account.email && Date.now() < kept.until) {
      return { reauth: kept.reauth };
    }
    const reauth = await providerFlow(provider, 'reauth');
    const keep: KeptReauth = { provider, email: data.account.email, reauth, until: Date.now() + REAUTH_FOR, stepRefused: false };
    await platform().memory.set(REAUTH_KEY, keep);
    return { reauth };
  }
  return { authHash: await authHash() };
}

/** Refusals of the second step alone, the server's or this app's before sending: the sign-in beside them is unspent. */
const STEP_REFUSED = new Set<MessageKey>([
  'error.secondStep.missing',
  'error.secondStep.wrongCode',
  'error.secondStep.used',
  'error.recoveryKeyMalformed',
]);

/**
 * What became of a change made on `proof`, with what it threw if it failed.
 * A sign-in in it is kept for the next try only when the second step alone
 * was refused; made, or refused for anything else, it is forgotten — the
 * server may have spent it — and the next try signs in again.
 */
export async function settleOwnerProof(proof: OwnerProof | null, error?: unknown): Promise<void> {
  if (!proof || !('reauth' in proof)) return;
  const key = error instanceof AppError ? error.key : error instanceof Error ? knownMessage(error.message)?.key : undefined;
  const kept = (await platform().memory.get(REAUTH_KEY)) as KeptReauth | undefined;
  if (key !== undefined && STEP_REFUSED.has(key) && kept?.reauth.ticket === proof.reauth.ticket) {
    const refused: KeptReauth = { ...kept, stepRefused: true };
    await platform().memory.set(REAUTH_KEY, refused);
    return;
  }
  await platform().memory.remove(REAUTH_KEY);
}
