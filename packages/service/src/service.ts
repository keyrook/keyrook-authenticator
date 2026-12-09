/**
 * The vault service — the single writer for the vault. Every page's request
 * comes here (`handle`), and every write goes through one queue.
 *
 * The extension runs it in its MV3 service worker, which is terminated
 * aggressively, so no state is assumed to survive between requests:
 * everything is rehydrated from the platform's storage, with the unwrapped
 * data key coming from its memory when the vault is password-protected, or
 * from the device key when it is not. What the platform is, see platform.ts.
 */
import {
  accountPasswordProblem,
  addFamilyItems,
  addGroup,
  addItem,
  advanceFamilyHotpCounter,
  advanceHotpCounter,
  applyRecoveryState,
  attachPasskeyUnlock,
  attachRecoveryKit,
  createVault,
  DecryptionError,
  deleteFamilyItem,
  deleteGroup,
  deleteItem,
  deriveRecoveryAuthHash,
  deviceKeyring,
  dismissFamilyLeft,
  exportDataKey,
  findFamilyVault,
  heldOf,
  importDataKey,
  isValidBase32,
  keepOlderAuthenticatorWorking,
  keyDigest,
  keyringForFile,
  keyUnconfirmed,
  keyWritable,
  moveGroup,
  moveItemToFamily,
  passphraseKeyring,
  pendingFamilyItems,
  pendingItems,
  hasRecoveryKit,
  readPayload,
  removeRecoveryKit,
  replaceAccountRoot,
  replaceRecoveryKey,
  restoreFamilyItem,
  restoreItem,
  rewrapVault,
  detachPasskeyUnlock,
  fromBase64,
  unlockVaultWithPasskey,
  passkeyUnlockOf,
  PASSKEY_UNLOCK_KINDS,
  sealVault,
  SyncHttpError,
  unlockVault,
  unlockWithRecoveryKey,
  updateAccount,
  updateFamilyItem,
  updateGroup,
  updateItem,
  updateSettings,
  verifyPassword,
  type AccountRoot,
  type Keyring,
  type OwnerProof,
  type ProviderTicket,
  type SignInProvider,
  type UnlockedVault,
  type VaultData,
  type VaultFile,
} from '@authx/core';
import { AppError, fail } from '@authx/ui/i18n/errors.js';
import { trustFamilyKey, unlockFamilyWithPassword } from './family.js';
import { platform, syncEnabled } from './platform.js';
import { createSerialiser } from './serial.js';
import {
  bindAfterUnlock,
  bringBack,
  cancelStartOver,
  confirmRecoveryKey,
  keyStandingOf,
  keyStateOf,
  keptArchives,
  markMustReplaceOnState,
  markReplacementDue,
  movedAddress,
  openTypedRoot,
  productKeyOf,
  replaceAccountKey,
  replacementDue,
  replacementDueFlag,
  rootPasskeyIds,
  secureAccountKey,
  secureAccountKeyView,
  startOverWaiting,
} from './keys.js';
import {
  accountAuthHash,
  accountKeysFor,
  adapter,
  assertKitIsAccounts,
  changeAccountPassword,
  deleteAccount,
  endSession,
  followLocalRecovery,
  hasAccountPassword,
  isSignedIn,
  listDevices,
  markSignedOutElsewhere,
  endedByRemoval,
  removedNotice,
  dismissRemovedNotice,
  prepareSignUp,
  proveAccountPassword,
  publishRecovery,
  recoverAccount,
  revokeDevice,
  runSync,
  SECOND_STEP_MISSING,
  SECOND_STEP_WRONG,
  signIn,
  signOut,
  signUp,
  withheldCause,
} from './sync.js';
import {
  acceptPairing,
  approvePairing,
  cancelProviderSignIn,
  confirmPairing,
  createProviderAccount,
  denyPairing,
  joinWithAccountPasskey,
  joinWithRecoveryKey,
  openPairings,
  ownerProof,
  pairingPasskeyIds,
  pendingView,
  settleOwnerProof,
  pollPairing,
  beginTabFlow,
  providerFlow,
  providerOffer,
  requestPairing,
  setTabOutcome,
  finishProviderStep,
  providerStepTicket,
  startProviderSignIn,
  takeTabFlow,
  type ProviderStart,
  takeTabOutcome,
  ticketFrom,
} from './provider.js';
import { passkeyChallenge, signInWithAccountPasskey } from './passkey.js';
import { ownerSecondStep, secondStepChallenge } from './second-step.js';
import { tokenStore } from './tokens.js';
import type {
  Envelope,
  Mutation,
  OwnerSecondStep,
  PasskeyAsks,
  ProtectionChoice,
  ProviderStartResult,
  Request,
  SignInResult,
  SyncSummary,
  VaultStatus,
} from '@authx/ui/lib/protocol.js';
import {
  bindingFirstRun,
  clearSessionKey,
  clearVaultFile,
  loadSessionKey,
  loadVaultFile,
  markActive,
  saveSessionKey,
  saveVaultFile,
} from './storage.js';

/**
 * What the service answers: everything a page asks but what only the
 * extension can do with the tab it was opened on, which the extension answers
 * itself.
 */
export type VaultRequest = Exclude<Request, { type: `tab/${string}` }>;

const AUTO_LOCK_ALARM = 'authx.autolock';
const SYNC_ALARM = 'authx.sync';
const SYNC_INTERVAL_MINUTES = 5;

/** Warm cache for the lifetime of this worker instance only. */
let cached: UnlockedVault | null = null;

/**
 * How many times the vault has locked. A lock never waits for the queue:
 * requests to the sync server have no timeout, and "Lock now" must not sit
 * behind one that hangs. So a turn that read the session before a lock can
 * finish after it, and everything that puts a session back first checks that
 * no lock came in between — see `keep`.
 */
let locks = 0;
/** `locks` as the running turn found it. Turns never overlap, so one will do. */
let locksAtTurn = 0;

const queue = createSerialiser();

/**
 * Every write runs through here, one at a time. See createSerialiser: the whole
 * read-modify-write has to be inside, or two of them still race on the snapshot
 * they read before taking their turn.
 */
function serial<T>(run: () => Promise<T>): Promise<T> {
  return queue(() => {
    locksAtTurn = locks;
    return run();
  });
}

function lockedDuringTurn(): boolean {
  return locks !== locksAtTurn;
}

/**
 * Leaves `next` as the open session, for a caller holding the write queue —
 * unless the vault locked while the turn ran. Then its write still reaches the
 * disk, sealed like any other, but nothing reopens what the lock closed, and
 * any session opened since goes too: it may have been read before that write.
 */
function keep(next: UnlockedVault): boolean {
  if (lockedDuringTurn()) {
    cached = null;
    return false;
  }
  cached = next;
  return true;
}

/** Keeps a password-protected vault's data key in session memory, on the same terms. */
async function keepSessionKey(dataKey: CryptoKey): Promise<void> {
  const raw = await exportDataKey(dataKey);
  // Checked after the export, which waits, and just before the write: a lock
  // from here on clears the key after it is stored.
  if (!lockedDuringTurn()) await saveSessionKey(raw);
}

/** Read the vault, change it, store it — without anything else interleaving. */
async function mutateVault<T>(
  run: (unlocked: UnlockedVault) => Promise<{ data: VaultData; result: T }>,
): Promise<T> {
  return serial(async () => {
    const unlocked = await getUnlocked();
    if (!unlocked) fail('error.vaultLocked');
    const { data, result } = await run(unlocked);
    await persist(data);
    return result;
  });
}

async function keyringFor(choice: ProtectionChoice): Promise<Keyring> {
  return choice.mode === 'device'
    ? deviceKeyring(await platform().deviceKey.getOrCreate())
    : passphraseKeyring(choice.password);
}

/** Keyring for adopting a new product key ("Secure" or replacement), keeping how this device opens. */
async function keyringForKeyChange(unlocked: UnlockedVault, password?: string): Promise<Keyring> {
  if (unlocked.file.protection.mode === 'device') {
    return deviceKeyring(await platform().deviceKey.getOrCreate());
  }
  if (!password) fail('error.enterCurrentMasterPassword');
  if (!(await verifyPassword(unlocked.file, password))) fail('error.currentPasswordWrong');
  return keyringForFile(unlocked.file, password);
}

/**
 * Device-protected vaults open silently. Password-protected ones open only
 * while the data key is still in session memory.
 */
async function getUnlocked(): Promise<UnlockedVault | null> {
  if (cached) return cached;

  // Often outside the queue — `status` is — so a lock or a turn can land
  // while this reads. A lock wins: start again from what it left, which for a
  // password-protected vault is no key. A session a turn kept meanwhile is
  // newer than the file read here, and stays.
  const before = locks;
  const opened = await openFromStorage();
  if (locks !== before) return getUnlocked();
  cached ??= opened;
  return cached;
}

async function openFromStorage(): Promise<UnlockedVault | null> {
  const file = await loadVaultFile();
  if (!file) return null;

  try {
    if (file.protection.mode === 'device') {
      const deviceKey = await platform().deviceKey.get();
      if (!deviceKey) return null;
      return await unlockVault(file, deviceKeyring(deviceKey));
    }

    const rawKey = await loadSessionKey();
    if (!rawKey) return null;

    const dataKey = await importDataKey(rawKey);
    return { file, dataKey, data: await readPayload(file, dataKey) };
  } catch {
    // A key that no longer opens the file means the vault was replaced or
    // reset elsewhere. Treat it as locked rather than surfacing a crash.
    await clearSessionKey();
    return null;
  }
}

async function status(): Promise<VaultStatus> {
  const file = await loadVaultFile();
  if (!file) return { state: 'uninitialized' };

  const hasRecovery = hasRecoveryKit(file);
  const unlocked = await getUnlocked();
  if (unlocked) return unlockedStatus(unlocked);

  // A device-protected vault whose device key is gone cannot be opened by any
  // password. Say so plainly instead of showing a prompt that cannot work —
  // unless a recovery kit exists, which is exactly the case it is for.
  if (file.protection.mode === 'device' && !(await platform().deviceKey.get())) {
    return { state: 'unrecoverable', hasRecovery };
  }
  // What each passkey that opens it is asked: both safe to show, since only
  // the passkey's answer opens anything.
  const passkeys: PasskeyAsks = {};
  for (const kind of PASSKEY_UNLOCK_KINDS) {
    const unlock = passkeyUnlockOf(file, kind);
    if (unlock) passkeys[kind] = { credentialId: unlock.credentialId, prfInput: unlock.prfInput };
  }
  return { state: 'locked', hasRecovery, ...(Object.keys(passkeys).length ? { passkeys } : {}) };
}

/** Seals and stores `data`, for a caller holding the write queue. */
async function persist(data: VaultData): Promise<UnlockedVault> {
  const unlocked = cached;
  if (!unlocked) fail('error.vaultLocked');

  const file = await sealVault(unlocked.file, unlocked.dataKey, data);
  await saveVaultFile(file);
  const next = { ...unlocked, file, data };
  keep(next);
  broadcastChange();
  return next;
}

function broadcastChange(): void {
  platform().announceChange();
}

async function scheduleAutoLock(file: VaultFile, minutes: number): Promise<void> {
  await platform().timers.clear(AUTO_LOCK_ALARM);
  // There is nothing to lock when the key comes from the device itself.
  if (file.protection.mode !== 'passphrase' || minutes <= 0) return;
  platform().timers.once(AUTO_LOCK_ALARM, minutes);
}

async function lock(): Promise<void> {
  locks += 1;
  cached = null;
  await clearSessionKey();
  await platform().timers.clear(AUTO_LOCK_ALARM);
  await platform().showLocked(true);
  broadcastChange();
}

async function openSession(unlocked: UnlockedVault): Promise<VaultStatus> {
  // A lock that came while this turn opened the vault came after the request
  // to open it, and wins.
  if (!keep(unlocked)) return status();
  if (unlocked.file.protection.mode === 'passphrase') await keepSessionKey(unlocked.dataKey);
  await markActive();
  await scheduleAutoLock(unlocked.file, unlocked.data.settings.autoLockMinutes);
  // Again after those waits, or the toolbar would say unlocked over a lock.
  if (lockedDuringTurn()) return status();
  await platform().showLocked(false);
  // Only the page that asked gets the answer. Any other one open — the
  // Settings tab a new install opens, a locked one left behind — is drawing
  // the setup or unlock screen, and would keep drawing it until reloaded.
  broadcastChange();
  return unlockedStatus(unlocked);
}

async function unlockedStatus(unlocked: UnlockedVault): Promise<VaultStatus> {
  const { file, data } = unlocked;
  const firstRun = await bindingFirstRun();
  const due = isSignedIn(data) ? await replacementDueFlag() : false;
  return {
    state: 'unlocked',
    data,
    protection: file.protection.mode,
    hasRecovery: hasRecoveryKit(file),
    // The kit on this device is the account's when the root's sheet was
    // verified here (rooted accounts), or on legacy rootless accounts when
    // the local kit matches the last one published or adopted.
    accountRecovery:
      isSignedIn(data) &&
      (data.account.keys !== undefined
        ? data.account.keys.sheetVerifiedAt !== null
        : file.recovery !== null && file.recovery.createdAt === data.sync.recoveryAt),
    passkeys: {
      platform: passkeyUnlockOf(file, 'platform') !== null,
      securityKey: passkeyUnlockOf(file, 'securityKey') !== null,
    },
    ...(isSignedIn(data) ? { keyStanding: keyStandingOf(data.account.keys, firstRun, due) } : {}),
  };
}

/** Applies a mutation. There is no cap on how many accounts a vault holds. */
function applyMutation(data: VaultData, mutation: Mutation): { data: VaultData } {
  switch (mutation.op) {
    case 'items/add':
      return { data: mutation.items.reduce((acc, item) => addItem(acc, item), data) };
    case 'items/update':
      return { data: updateItem(data, mutation.id, mutation.patch) };
    case 'items/delete':
      return { data: deleteItem(data, mutation.id) };
    case 'items/restore': {
      // An entry with no key is the deletion of an account this vault never
      // had, which builds before 0.4 kept. Restored, it is an account that
      // makes no codes, and the next sync sends it to every device.
      const item = data.items.find((entry) => entry.id === mutation.id);
      if (item && !isValidBase32(item.secret)) fail('error.restoreEmpty');
      return { data: restoreItem(data, mutation.id) };
    }
    case 'items/advanceCounter':
      return { data: advanceHotpCounter(data, mutation.id) };
    case 'groups/add':
      return { data: addGroup(data, mutation.name) };
    case 'groups/rename':
      return { data: updateGroup(data, mutation.id, { name: mutation.name.trim() || 'Untitled group' }) };
    case 'groups/delete':
      return { data: deleteGroup(data, mutation.id) };
    case 'groups/move':
      return { data: moveGroup(data, mutation.id, mutation.direction) };
    case 'settings/update':
      return { data: updateSettings(data, mutation.patch) };
    case 'family/items/add':
      requireEditableFamilyVault(data, mutation.orgId, mutation.vaultId);
      return { data: addFamilyItems(data, mutation.orgId, mutation.vaultId, mutation.items) };
    case 'family/items/update':
      requireEditableFamilyVault(data, mutation.orgId, mutation.vaultId);
      return { data: updateFamilyItem(data, mutation.orgId, mutation.vaultId, mutation.id, mutation.patch) };
    case 'family/items/delete':
      requireEditableFamilyVault(data, mutation.orgId, mutation.vaultId);
      return { data: deleteFamilyItem(data, mutation.orgId, mutation.vaultId, mutation.id) };
    case 'family/items/restore': {
      const vault = requireEditableFamilyVault(data, mutation.orgId, mutation.vaultId);
      const item = vault.items.find((entry) => entry.id === mutation.id);
      if (item && !isValidBase32(item.secret)) fail('error.restoreEmpty');
      return { data: restoreFamilyItem(data, mutation.orgId, mutation.vaultId, mutation.id) };
    }
    case 'family/items/advanceCounter':
      requireEditableFamilyVault(data, mutation.orgId, mutation.vaultId);
      return { data: advanceFamilyHotpCounter(data, mutation.orgId, mutation.vaultId, mutation.id) };
    case 'family/items/moveToFamily':
      requireEditableFamilyVault(data, mutation.orgId, mutation.vaultId);
      return { data: moveItemToFamily(data, mutation.id, mutation.orgId, mutation.vaultId) };
    case 'family/dismissLeft':
      return { data: dismissFamilyLeft(data, mutation.orgId) };
  }
}

function requireEditableFamilyVault(data: VaultData, orgId: string, vaultId: string) {
  const found = findFamilyVault(data, orgId, vaultId);
  if (!found) fail('error.family.notFound');
  if (!found.vault.canEdit) fail('error.family.viewOnly');
  return found.vault;
}

async function requireUnlocked(): Promise<UnlockedVault> {
  if (!syncEnabled()) fail('error.syncUnavailable');
  const unlocked = await getUnlocked();
  if (!unlocked) fail('error.vaultLocked');
  return unlocked;
}

async function scheduleSync(): Promise<void> {
  await platform().timers.clear(SYNC_ALARM);
  platform().timers.every(SYNC_ALARM, SYNC_INTERVAL_MINUTES);
}


/**
 * The server has ended this device's session. Recorded in the vault — keeping
 * the address, so the sign-in form can say which account — rather than left as
 * a vault that believes it is signed in with no session behind it. For a
 * caller already holding the write queue.
 */
async function endSessionInTurn(unlocked: UnlockedVault, error?: unknown): Promise<SessionEnd> {
  await platform().timers.clear(SYNC_ALARM);
  if (!isSignedIn(unlocked.data)) return 'error.signedOutElsewhere';
  // Removed by the account's owner, and this device could check it: the
  // account's codes come off. Anything less — no proof, one that fails — is
  // an ordinary end, and keeps them.
  if (error instanceof SyncHttpError && error.code === 'device_removed') {
    const removed = await endedByRemoval(unlocked, error.proof);
    if (removed) {
      await persist(removed);
      return 'error.removedFromAccount';
    }
  }
  await persist(await markSignedOutElsewhere(unlocked.data));
  return 'error.signedOutElsewhere';
}

/** What a page is told when this device's session is over. */
type SessionEnd = 'error.signedOutElsewhere' | 'error.removedFromAccount';

/**
 * Runs an account call outside the write queue — listing or removing devices —
 * and records a rejected session the same way a sync cycle would. Whichever
 * call meets the 401 first clears the tokens, so every one of them has to.
 */
async function withSession<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (sessionEnded(error)) {
      let ended: SessionEnd = 'error.signedOutElsewhere';
      await serial(async () => {
        const unlocked = await getUnlocked();
        if (unlocked) ended = await endSessionInTurn(unlocked, error);
      });
      fail(ended);
    }
    throw error;
  }
}

/**
 * The server's word that this device's session is over: ended, or issued
 * under a key another device of this app has since replaced. Either way the
 * device signs in again, and gets the key the account has now.
 */
const KEY_REPLACED = 'This product’s key was replaced on another device. Sign in again.';
function sessionEnded(error: unknown): boolean {
  if (!(error instanceof SyncHttpError)) return false;
  // Only the session's own 401. A 401 for a wrong proof — the password of
  // before a start-over, say — is that answer, not a reason to sign out.
  if (error.status === 401) return error.code === 'unauthorized' || error.code === 'device_removed';
  return error.status === 403 && error.message === KEY_REPLACED;
}

/**
 * One cycle, for a caller already holding the write queue. Installs the
 * account's recovery kit if a newer one arrived, and notices when the server
 * has ended this device's session so the settings page can say so.
 *
 * Then, when the account asks for a new key — its recovery key leaked — a
 * vault that opens with the device key replaces it here, and a second cycle
 * sends everything up under the new one. A vault with a master password
 * waits for the password: sealing it again needs it (see `vault/unlock`).
 */
async function syncInTurn(unlocked: UnlockedVault, options?: { unlockWith?: { root: AccountRoot } }) {
  // Signed in with no session left: another call already met the 401.
  if (!(await tokenStore.get())) {
    await endSessionInTurn(unlocked);
    fail('error.signedOutElsewhere');
  }

  let current = unlocked;
  if (await replacementDue(current.data, false, current.dataKey).catch(() => false)) {
    const firstRun = await bindingFirstRun();
    const marked = markMustReplaceOnState(current.data, firstRun, await keyDigest(current.dataKey));
    if (marked !== current.data) {
      current = await persist(marked);
    }
  }

  let done = await cycleInTurn(current, options);
  // If the account asks to replace our key (including a fresh check right before pushing),
  // record `mustReplace` inside the sealed vault so writes stop across restarts until replaced.
  if (await replacementDue(done.unlocked.data, false, done.unlocked.dataKey).catch(() => false)) {
    const firstRun = await bindingFirstRun();
    const marked = markMustReplaceOnState(done.unlocked.data, firstRun, await keyDigest(done.unlocked.dataKey));
    if (marked !== done.unlocked.data) {
      done = { ...done, unlocked: await persist(marked) };
    }
  }
  return { ...done, unlocked: await followAddressInTurn(done.unlocked) };
}

/**
 * Takes the account's new address once the server says it moved
 * (`movedAddress`). Never fails what it follows: within the hour it is asked
 * again.
 */
async function followAddressInTurn(unlocked: UnlockedVault): Promise<UnlockedVault> {
  const moved = await movedAddress(unlocked.data).catch(() => null);
  return moved ? persist(updateAccount(unlocked.data, { email: moved })) : unlocked;
}

/**
 * The vault's data as the account is reached now, for proving the password:
 * an address moved within the hour has not reached the vault yet, and the old
 * one would have the right password refused. Taken for the proof alone; the
 * vault takes it in its next cycle.
 */
async function reachedNow(data: VaultData): Promise<VaultData> {
  const moved = await movedAddress(data, true).catch(() => null);
  return moved ? updateAccount(data, { email: moved }) : data;
}

async function cycleInTurn(unlocked: UnlockedVault, options?: { unlockWith?: { root: AccountRoot }; readOnly?: boolean }) {
  let outcome;
  try {
    outcome = await runSync(unlocked, options);
  } catch (error) {
    if (sessionEnded(error)) fail(await endSessionInTurn(unlocked, error));
    throw error;
  }

  if (outcome.recovery) {
    keep({ ...unlocked, file: applyRecoveryState(unlocked.file, outcome.recovery) });
  }
  return { unlocked: await persist(outcome.data), summary: outcome.summary };
}

/**
 * Replaces this app's key on the account, in the turn, with the root in hand,
 * and keeps the vault sealed under the new one from that moment.
 */
async function replaceKeyInTurn(unlocked: UnlockedVault, keyring: Keyring, root: AccountRoot): Promise<UnlockedVault> {
  const replaced = await replaceAccountKey(unlocked, keyring, root);
  await saveVaultFile(replaced.file);
  const next: UnlockedVault = { file: replaced.file, dataKey: replaced.dataKey, data: replaced.data };
  keep(next);
  if (replaced.file.protection.mode === 'passphrase') await keepSessionKey(replaced.dataKey);
  broadcastChange();
  return next;
}

/**
 * Runs one cycle if there is an account to run it against. Returns null rather
 * than throwing when there is not, so the periodic alarm stays quiet.
 */
async function syncNow() {
  if (!syncEnabled()) return null;

  // Inside the same queue as every other write. A cycle takes as long as the
  // network does, and anything the user changes meanwhile would otherwise be
  // overwritten by the snapshot the sync started from.
  return serial(async () => {
    const unlocked = await getUnlocked();
    if (!unlocked || !isSignedIn(unlocked.data)) return null;
    return (await syncInTurn(unlocked)).summary;
  });
}

/**
 * The first cycle after joining an account. Its outcome is reported beside the
 * sign-in, never instead of it: by now the device *is* signed in, and a network
 * hiccup here once surfaced as "sign-in failed" on a device that had succeeded.
 */
async function firstSync(): Promise<{ sync: SyncSummary | null; syncError: string | null }> {
  try {
    return { sync: await syncNow(), syncError: null };
  } catch (error) {
    return { sync: null, syncError: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Redeems a provider's ticket in the write queue, and says where that left
 * this browser: signed in, or with an account to create or one to join.
 */
async function completeProviderSignIn(provider: SignInProvider, ticket: ProviderTicket): Promise<ProviderStartResult> {
  return providerStarted((unlocked) => startProviderSignIn(unlocked, provider, ticket));
}

/**
 * Runs a step of a provider sign-in in the write queue — redeeming its ticket,
 * or finishing its second step — and says where it left this browser.
 */
async function providerStarted(step: (unlocked: UnlockedVault) => Promise<ProviderStart>): Promise<ProviderStartResult> {
  const outcome = await serial(async () => {
    const unlocked = await requireUnlocked();
    if (isSignedIn(unlocked.data)) fail('error.alreadySignedIn');
    const started = await step(unlocked);
    if (started.kind === 'signedIn') {
      await saveVaultFile(started.file);
      keep({ ...unlocked, file: started.file, data: started.data });
      broadcastChange();
      await scheduleSync();
    }
    return started;
  });
  if (outcome.kind === 'signedIn') return { kind: 'signedIn', status: await status(), ...(await firstSync()) };
  broadcastChange();
  if (outcome.kind === 'secondStep') return { kind: 'secondStep', passkeys: outcome.passkeys };
  if (outcome.kind === 'password') return outcome;
  if (outcome.kind === 'join') {
    return { kind: 'join', email: outcome.email, ...(outcome.otherDevices !== undefined ? { otherDevices: outcome.otherDevices } : {}) };
  }
  return { kind: outcome.kind, email: outcome.email };
}

/**
 * Takes the account's data key, for a caller holding the write queue. Like a
 * password sign-in, the key changes: a vault with a master password keeps it
 * in session memory, and one with a device key reads it through that.
 */
async function adoptInTurn(joined: { file: VaultFile; dataKey: CryptoKey; data: VaultData }): Promise<void> {
  await saveVaultFile(joined.file);
  keep({ file: joined.file, dataKey: joined.dataKey, data: joined.data });
  if (joined.file.protection.mode === 'passphrase') await keepSessionKey(joined.dataKey);
  broadcastChange();
  await scheduleSync();
}

async function joinedResult(): Promise<SignInResult> {
  return { status: await status(), ...(await firstSync()) };
}

/**
 * Publishes a change to the account's recovery kit and applies it here. Syncs
 * first, so the change is ordered after any another device already made. The
 * caller brings proof of the account password: see `publishRecovery`.
 */
async function changeAccountKit(
  current: UnlockedVault,
  proof: OwnerProof,
  secondStep: OwnerSecondStep | undefined,
  change: (
    unlocked: UnlockedVault,
    issuedAt: number,
  ) => Promise<{ file: VaultFile; recoveryKey: string | null }>,
): Promise<string | null> {
  const { unlocked } = await syncInTurn(current);
  await assertKitIsAccounts(unlocked.data);
  // Never behind the newest state this device has seen, whatever its clock.
  const issuedAt = Math.max(Date.now(), (unlocked.data.sync.recoveryAt ?? 0) + 1);
  const { file, recoveryKey } = await change(unlocked, issuedAt);

  await publishRecovery(unlocked.dataKey, proof, file.recovery, recoveryKey, issuedAt, await ownerSecondStep(secondStep));

  const { pendingRecoveryKey: _drop, ...baseSync } = unlocked.data.sync;
  void _drop;
  const data = {
    ...unlocked.data,
    sync: {
      ...baseSync,
      recoveryAt: issuedAt,
      ...(recoveryKey ? { pendingRecoveryKey: recoveryKey } : {}),
    },
  };
  const sealed = await sealVault(file, unlocked.dataKey, data);
  await saveVaultFile(sealed);
  keep({ ...unlocked, file: sealed, data });
  broadcastChange();
  return recoveryKey;
}

/**
 * What a change to the signed-in account needs, worked out before any
 * serialised turn: the account password's proof, or for a provider account a
 * fresh sign-in in the provider's window. Null when not signed in.
 */
async function accountProofIfSignedIn(password: string | undefined): Promise<OwnerProof | null> {
  const unlocked = await getUnlocked();
  if (!unlocked) fail('error.vaultLocked');
  if (!isSignedIn(unlocked.data)) return null;
  return ownerProof(unlocked.data, async () => {
    if (!password) fail('error.enterAccountPassword');
    return accountAuthHash(await reachedNow(unlocked.data), password);
  });
}

/**
 * Makes a change on the owner's proof (`accountProofIfSignedIn`), and settles
 * a Google or GitHub sign-in in it: asked again for the code alone, the same
 * one is sent, with no second trip to the provider. Every change on that
 * proof goes through here: one that did not would leave a sign-in the server
 * refused kept, and send it again.
 */
async function onOwnerProof<T>(password: string | undefined, change: (proof: OwnerProof | null) => Promise<T>): Promise<T> {
  const proof = await accountProofIfSignedIn(password);
  let result: T;
  try {
    result = await change(proof);
  } catch (error) {
    await settleOwnerProof(proof, error);
    throw error;
  }
  await settleOwnerProof(proof);
  return result;
}

/** Issues a kit whose `createdAt` is the account state's `issuedAt`. */
async function issueKit(synced: UnlockedVault, issuedAt: number) {
  const issued = await attachRecoveryKit(synced.file, synced.dataKey);
  return {
    file: { ...issued.file, recovery: { ...issued.file.recovery!, createdAt: issuedAt } },
    recoveryKey: issued.recoveryKey,
  };
}

/** A password-protected vault's new password takes effect here, at once. */
async function relockWith(unlocked: UnlockedVault, password: string): Promise<void> {
  const file = await rewrapVault(unlocked.file, unlocked.dataKey, await passphraseKeyring(password));
  await saveVaultFile(file);
  keep({ ...unlocked, file });
  await keepSessionKey(unlocked.dataKey);
  await scheduleAutoLock(file, unlocked.data.settings.autoLockMinutes);
}

// --- Request routing --------------------------------------------------------

export async function handle(request: VaultRequest): Promise<unknown> {
  try {
    return await answer(request);
  } catch (error) {
    // Firefox would not let a request leave: that is what to tell the person,
    // not that the server could not be reached (sync.ts, serverFetch).
    throw withheldCause(error) ?? error;
  }
}

async function answer(request: VaultRequest): Promise<unknown> {
  switch (request.type) {
    case 'vault/status':
      return status();

    // The check that no vault exists is in the turn too. Two surfaces pressing
    // "Just start" together would otherwise both find none and both make one,
    // each with a device key of its own: the key store keeps one key, storage
    // keeps one vault, and when they are not a pair the vault opens only until
    // this worker stops.
    case 'vault/create':
      return serial(async () => {
        if (await loadVaultFile()) fail('error.vaultExists');
        const unlocked = await createVault(await keyringFor(request.protection));
        await saveVaultFile(unlocked.file);
        return openSession(unlocked);
      });

    // Nothing is written, but the file read here is the one every later write
    // seals over. Read outside the queue, a recovery finishing in another
    // surface meanwhile — its new password, its new kit — would be put back by
    // the next write.
    case 'vault/unlock': {
      let replaced = false;
      const opened = await serial(async () => {
        const file = await loadVaultFile();
        if (!file) fail('error.noVault');
        let keyring: Keyring;
        let unlocked: UnlockedVault;
        try {
          keyring = await keyringForFile(file, request.password);
          unlocked = await unlockVault(file, keyring);
        } catch (error) {
          if (error instanceof DecryptionError) fail('error.wrongMasterPassword');
          throw error;
        }
        const shown = await openSession(unlocked);
        // The password is here, so a grandfathered key can be bound once and a
        // key the account asked to replace can be replaced with the root.
        if (shown.state === 'unlocked' && isSignedIn(unlocked.data) && hasAccountPassword(unlocked.data) && cached === unlocked) {
          let current = unlocked;
          let changed = false;
          try {
            const boundKeys = await bindAfterUnlock(current, request.password);
            if (boundKeys && cached === current) {
              current = await persist(updateAccount(current.data, { keys: boundKeys }));
              changed = true;
            }
          } catch {
            // Offline or refused: tried again at the next unlock.
          }
          try {
            if (cached === current && (await replacementDue(current.data, false, current.dataKey))) {
              const firstRun = await bindingFirstRun();
              const marked = markMustReplaceOnState(current.data, firstRun, await keyDigest(current.dataKey));
              if (marked !== current.data) {
                // Seal `mustReplace` onto disk BEFORE opening the root so a failed root fetch never drops the flag.
                current = await persist(marked);
                changed = true;
              }
              if (cached === current && !keyUnconfirmed(current.data.account.keys, firstRun)) {
                const root = await openTypedRoot(current.data, { password: request.password });
                await replaceKeyInTurn(current, keyring, root);
                replaced = true;
              }
            }
          } catch {
            // Tried again the next time the password opens the vault.
          }
          if (changed && !replaced) return status();
        }
        return replaced ? status() : shown;
      });
      // Everything goes up again under the new key.
      if (replaced) void syncNow().catch(() => undefined);
      return opened;
    }

    // The passkey's answer opens the vault as the password does, but it is not
    // the password: a key the account asked to replace waits for that.
    case 'vault/unlockWithPasskey':
      return serial(async () => {
        const file = await loadVaultFile();
        if (!file) fail('error.noVault');
        let unlocked: UnlockedVault;
        try {
          unlocked = await unlockVaultWithPasskey(file, request.kind, fromBase64(request.prf));
        } catch (error) {
          if (error instanceof DecryptionError) fail('error.passkeyUnlock.failed');
          throw error;
        }
        return openSession(unlocked);
      });

    // A new way in needs the owner, as every change of who can open the vault
    // does: the password, checked in the same turn that writes the file. The
    // other kind's way in is left as it is.
    case 'vault/enablePasskeyUnlock':
      return serial(async () => {
        const unlocked = await getUnlocked();
        if (!unlocked) fail('error.vaultLocked');
        if (unlocked.file.protection.mode !== 'passphrase') fail('error.notPassphraseVault');
        if (!(await verifyPassword(unlocked.file, request.password))) fail('error.wrongMasterPassword');
        // Another tab may have turned this kind on meanwhile; its passkey goes
        // back, as a turned-off one does, for the page to forget.
        const replaced = passkeyUnlockOf(unlocked.file, request.kind)?.credentialId ?? null;
        const file = await attachPasskeyUnlock(unlocked.file, request.kind, unlocked.dataKey, {
          credentialId: request.credentialId,
          prfInput: request.prfInput,
          prf: fromBase64(request.prf),
        });
        // Proven before it is kept: an answer that does not open what it
        // wraps would leave a way in that is no way in.
        await unlockVaultWithPasskey(file, request.kind, fromBase64(request.prf));
        await saveVaultFile(file);
        keep({ ...unlocked, file });
        broadcastChange();
        return replaced && replaced !== request.credentialId ? { credentialId: replaced } : null;
      });

    // Taking a way in away needs nobody's leave. The passkey's id goes back,
    // for the page to tell the device it is no longer used.
    case 'vault/disablePasskeyUnlock':
      return serial(async () => {
        const unlocked = await getUnlocked();
        if (!unlocked) fail('error.vaultLocked');
        const credentialId = passkeyUnlockOf(unlocked.file, request.kind)?.credentialId ?? null;
        const file = detachPasskeyUnlock(unlocked.file, request.kind);
        await saveVaultFile(file);
        keep({ ...unlocked, file });
        broadcastChange();
        return credentialId ? { credentialId } : null;
      });

    // Read-only: the stored file is opened with the password and thrown away.
    // Nothing is written and no session changes, so it needs no turn in the
    // serialiser.
    case 'vault/confirmPassword': {
      const file = await loadVaultFile();
      if (!file) fail('error.noVault');
      try {
        await unlockVault(file, await keyringForFile(file, request.password));
        return undefined;
      } catch (error) {
        if (error instanceof DecryptionError) fail('error.wrongMasterPassword');
        throw error;
      }
    }

    case 'vault/lock':
      return lock();

    case 'vault/mutate':
      return mutateVault(async (unlocked) => {
        if (isSignedIn(unlocked.data) && request.mutation.op !== 'settings/update') {
          const firstRun = await bindingFirstRun();
          if (!keyWritable(unlocked.data.account.keys, firstRun) || (unlocked.data.account.keys && (await replacementDueFlag()))) {
            fail(keyUnconfirmed(unlocked.data.account.keys, firstRun) ? 'error.keys.unconfirmed' : 'error.keys.replaceDue');
          }
        }
        const { data } = applyMutation(unlocked.data, request.mutation);
        if (request.mutation.op === 'settings/update') {
          await scheduleAutoLock(unlocked.file, data.settings.autoLockMinutes);
        }
        return { data, result: undefined };
      });

    case 'vault/setProtection':
      return serial(async () => {
      const unlocked = await getUnlocked();
      if (!unlocked) fail('error.vaultLocked');
      // A Google or GitHub account has no password for this one to equal.
      const signedIn = hasAccountPassword(unlocked.data);

      // Proving knowledge of the current password is required before it can be
      // replaced or removed — otherwise anyone at an unlocked screen could
      // silently downgrade the vault's protection.
      if (unlocked.file.protection.mode === 'passphrase') {
        if (!request.currentPassword) fail('error.enterCurrentMasterPassword');
        if (!(await verifyPassword(unlocked.file, request.currentPassword))) {
          fail('error.currentPasswordWrong');
        }
      }

      // Signed in, a vault either opens with the device key or with the account
      // password — never a third one.
      if (signedIn && request.next.mode === 'passphrase') {
        if (unlocked.file.protection.mode === 'passphrase') {
          // A new password here is a new account password. The account first:
          // if the server refuses, nothing has changed here either.
          await changeAccountPassword(
            { ...unlocked, data: await reachedNow(unlocked.data) },
            request.currentPassword!,
            request.next.password,
          );
        } else {
          // Starting to lock a device-key vault: only with the account password.
          await proveAccountPassword(await reachedNow(unlocked.data), request.next.password);
        }
      }

      const file = await rewrapVault(unlocked.file, unlocked.dataKey, await keyringFor(request.next));
      await saveVaultFile(file);
      keep({ ...unlocked, file });

      if (request.next.mode === 'passphrase') {
        await keepSessionKey(unlocked.dataKey);
      } else {
        await clearSessionKey();
      }
      await scheduleAutoLock(file, unlocked.data.settings.autoLockMinutes);
      broadcastChange();
      return undefined;
      });

    case 'vault/createRecoveryKit':
      // Proved before the turn, not in it: a provider's sign-in window can be
      // open for minutes, and the vault must not wait on it.
      return onOwnerProof(request.password, (proof) => serial(async () => {
        const unlocked = await getUnlocked();
        if (!unlocked) fail('error.vaultLocked');

        // Signed in, the kit is the account's: the server gets it first, and
        // if it cannot, no key is shown that would only half work.
        if (isSignedIn(unlocked.data)) {
          if (unlocked.data.account.keys) {
            const secondStep = await ownerSecondStep(request.secondStep);
            const { unlocked: synced } = await syncInTurn(unlocked);
            const keysState = synced.data.account.keys!;
            const firstRun = await bindingFirstRun();
            const beforeHeld = heldOf(keysState, firstRun);
            const dueFlag = await replacementDueFlag();
            const issuedAt = Math.max(Date.now(), (synced.data.sync.recoveryAt ?? 0) + 1);
            let nextProductKey: ReturnType<typeof productKeyOf>;
            let recoveryKey: string;
            try {
              if (hasAccountPassword(synced.data)) {
                if (!request.password) fail('error.enterAccountPassword');
                const { keys } = await accountKeysFor(synced.data.account.email, request.password);
                const replaced = await replaceRecoveryKey(adapter(), {
                  productKey: productKeyOf(keysState, synced.dataKey, firstRun, dueFlag),
                  with: { keys },
                  ...(secondStep ? { secondStep } : {}),
                });
                nextProductKey = replaced.productKey;
                recoveryKey = replaced.recoveryKey!;
              } else {
                if (!proof || !('reauth' in proof)) fail('error.providerHasNoPassword');
                const replaced = await replaceAccountRoot(adapter(), {
                  productKey: productKeyOf(keysState, synced.dataKey, firstRun, dueFlag),
                  method: 'provider',
                  proof: { reauth: proof.reauth },
                  ...(secondStep ? { secondStep } : {}),
                });
                nextProductKey = replaced.productKey;
                recoveryKey = replaced.recoveryKey;
              }
            } catch (error) {
              if (error instanceof DecryptionError) fail('error.accountPasswordWrong');
              if (error instanceof SyncHttpError && error.code === 'forbidden') {
                if (error.message === SECOND_STEP_MISSING) fail('error.secondStep.missing');
                if (hasAccountPassword(synced.data) && error.message !== SECOND_STEP_WRONG) {
                  fail('error.accountPasswordWrong');
                }
                throw new Error(error.message);
              }
              throw error;
            }
            if (nextProductKey.mustReplace) await markReplacementDue(true);
            const { pendingRecoveryKey: _drop, ...baseSync } = synced.data.sync;
            void _drop;
            const data = updateAccount(
              { ...synced.data, sync: { ...baseSync, recoveryAt: issuedAt, pendingRecoveryKey: recoveryKey } },
              {
                keys: await keyStateOf(nextProductKey, {
                  outcome: nextProductKey.vouched && !nextProductKey.mustReplace ? 'made' : 'unbound',
                  beforeHeld,
                  previousKey: keysState.previousKey,
                  previousKeyVouched: keysState.previousKeyVouched,
                }),
              },
            );
            const sealed = await sealVault(synced.file, synced.dataKey, data);
            await saveVaultFile(sealed);
            keep({ ...synced, file: sealed, data });
            broadcastChange();
            return { recoveryKey };
          }
          const recoveryKey = await changeAccountKit(unlocked, proof!, request.secondStep, issueKit);
          return { recoveryKey: recoveryKey! };
        }

        // Reissuing replaces any previous kit, so an old printed sheet stops
        // working the moment a new one is made.
        const { file, recoveryKey } = await attachRecoveryKit(unlocked.file, unlocked.dataKey);
        await saveVaultFile(file);
        keep({ ...unlocked, file });
        broadcastChange();
        return { recoveryKey };
      }));

    case 'vault/removeRecoveryKit':
      return onOwnerProof(request.password, (proof) => serial(async () => {
        const unlocked = await getUnlocked();
        if (!unlocked) fail('error.vaultLocked');

        // Removed from the account too, and so from every other device: the
        // usual reason to remove a kit is that the sheet has gone missing.
        if (isSignedIn(unlocked.data)) {
          await changeAccountKit(unlocked, proof!, request.secondStep, async (synced) => ({
            file: removeRecoveryKit(synced.file),
            recoveryKey: null,
          }));
          return undefined;
        }

        const file = removeRecoveryKit(unlocked.file);
        const { pendingRecoveryKey: _drop, ...sync } = unlocked.data.sync;
        void _drop;
        const data = unlocked.data.sync.pendingRecoveryKey ? { ...unlocked.data, sync } : unlocked.data;
        const sealed = data !== unlocked.data ? await sealVault(file, unlocked.dataKey, data) : file;
        await saveVaultFile(sealed);
        keep({ ...unlocked, file: sealed, data });
        broadcastChange();
        return undefined;
      }));

    case 'vault/confirmRecoveryKey':
      return serial(async () => {
        const unlocked = await getUnlocked();
        if (!unlocked) fail('error.vaultLocked');
        const pendingKey = unlocked.data.sync.pendingRecoveryKey;
        if (!pendingKey) return undefined;
        if (unlocked.data.account.keys) {
          await adapter()
            .recoveryChecked({ rootRecoveryAuthHash: await deriveRecoveryAuthHash(pendingKey) })
            .catch(() => undefined);
        }
        const { pendingRecoveryKey: _drop, ...sync } = unlocked.data.sync;
        void _drop;
        const data = { ...unlocked.data, sync };
        const file = await sealVault(unlocked.file, unlocked.dataKey, data);
        await saveVaultFile(file);
        keep({ ...unlocked, file, data });
        broadcastChange();
        return undefined;
      });

    case 'vault/recover':
      return serial(async () => {
        const file = await loadVaultFile();
        if (!file) fail('error.noVault');

        let opened;
        try {
          opened = await unlockWithRecoveryKey(file, request.recoveryKey);
        } catch (error) {
          if (error instanceof DecryptionError) fail('error.recoveryKeyNoMatch');
          throw error;
        }

        // A signed-in vault's new password becomes the account's too, so it has
        // to be strong enough to leave the device. Choosing the device key
        // instead leaves the account's password as it was.
        const signedIn = hasAccountPassword(opened.data);
        if (signedIn && request.next.mode === 'passphrase') {
          const problem = accountPasswordProblem(request.next.password);
          if (problem) fail('error.accountPasswordWeak');
        }

        // Re-protect before handing back a session. Leaving the vault opened but
        // still wrapped by the key its owner lost would put them right back where
        // they started on the next lock.
        let reprotected = await rewrapVault(
          opened.file,
          opened.dataKey,
          await keyringFor(request.next),
        );

        // Bring the account along. If the kit used here is not the account's,
        // the account keeps its old password — so this device signs out rather
        // than carry on under a password that no longer matches it.
        let data = opened.data;
        if (signedIn && request.next.mode === 'passphrase') {
          const followed = await followLocalRecovery(
            opened.data,
            request.recoveryKey,
            opened.dataKey,
            request.next.password,
          );
          if (!followed) {
            await platform().timers.clear(SYNC_ALARM);
            data = await markSignedOutElsewhere(opened.data);
            reprotected = await sealVault(reprotected, opened.dataKey, data);
          }
        }

        await saveVaultFile(reprotected);
        return openSession({ file: reprotected, dataKey: opened.dataKey, data });
      });

    // After whatever write is under way, not beside it. A sync or another
    // surface's change finishing after the erase would save the vault back, on
    // a browser its owner was told now holds nothing — and, for a vault that
    // opens with the device key, under a key already destroyed.
    case 'vault/reset':
      return serial(async () => {
        await clearVaultFile();
        await platform().deviceKey.destroy();
        await tokenStore.clear();
        await platform().timers.clear(SYNC_ALARM);
        await lock();
        return undefined;
      });

    case 'account/startSignUp':
      return prepareSignUp(await requireUnlocked(), request.email, request.password);

    case 'account/signUp': {
      let recoveryKey: string | null = null;
      await serial(async () => {
        const unlocked = await requireUnlocked();
        const result = await signUp(unlocked, request.email, request.password, request.code);
        await saveVaultFile(result.file);
        keep({ ...unlocked, file: result.file, data: result.data });
        // Said now, not left to the first sync's save: if that sync fails,
        // every open page would otherwise still show a signed-out vault.
        broadcastChange();
        await scheduleSync();
        recoveryKey = result.recoveryKey;
      });
      const first = await firstSync();
      return { status: await status(), recoveryKey, ...first };
    }

    case 'account/signIn': {
      const asked = await serial(async () => {
        const unlocked = await requireUnlocked();
        const result = await signIn(unlocked, request.email, request.password, request.secondStep, request.recoveryKey);
        // Nothing changed yet: the page asks for the second step or root confirmation and comes back.
        if ('secondStep' in result || 'confirmRoot' in result) return result;
        await saveVaultFile(result.file);
        keep({ file: result.file, dataKey: result.dataKey, data: result.data });
        // The data key changed. A password-protected vault keeps it in session
        // memory; a device-key vault reads it through the device key instead.
        if (result.file.protection.mode === 'passphrase') await keepSessionKey(result.dataKey);
        // Said now, not left to the first sync's save: if that sync fails,
        // every open page would otherwise still show a signed-out vault.
        broadcastChange();
        await scheduleSync();
        return null;
      });
      if (asked) return asked;
      const first = await firstSync();
      return { status: await status(), ...first };
    }

    case 'account/secondStepChallenge': {
      if (isSignedIn((await requireUnlocked()).data)) fail('error.alreadySignedIn');
      const ticket = request.ticket ?? (await providerStepTicket());
      return secondStepChallenge(ticket);
    }

    case 'account/passkeyChallenge':
      if (isSignedIn((await requireUnlocked()).data)) fail('error.alreadySignedIn');
      return passkeyChallenge();

    case 'account/passkeySignIn': {
      const joining = await serial(async () => {
        const unlocked = await requireUnlocked();
        if (isSignedIn(unlocked.data)) fail('error.alreadySignedIn');
        const signed = await signInWithAccountPasskey(unlocked, request.touch);
        // The vault keeps opening with the device key, which now opens the
        // account's key: like any join, in the turn that read the vault.
        if (signed.kind === 'opened') await adoptInTurn(signed);
        else if (signed.kind === 'signedIn') {
          await saveVaultFile(signed.file);
          keep({ ...unlocked, file: signed.file, data: signed.data });
          broadcastChange();
          await scheduleSync();
        } else return signed;
        return null;
      });
      if (joining) {
        // Signed in, and waiting for the key as after Google or GitHub.
        broadcastChange();
        const pending = await pendingView();
        return {
          kind: 'join',
          email: joining.email,
          ...(pending?.provider ? { provider: pending.provider } : {}),
          ...(pending?.otherDevices !== undefined ? { otherDevices: pending.otherDevices } : {}),
        };
      }
      return joinedResult();
    }

    case 'account/recover': {
      const outcome = await serial(async () => {
        const unlocked = await requireUnlocked();
        const result = await recoverAccount(unlocked, request.email, request.recoveryKey, request.password, request.code);
        if (result.kind === 'needCode') return result;
        await saveVaultFile(result.file);
        keep({ file: result.file, dataKey: result.dataKey, data: result.data });
        // As with joining: the data key changed, and a password-protected vault
        // now opens with the new account password.
        if (result.file.protection.mode === 'passphrase') await keepSessionKey(result.dataKey);
        // Said now, not left to the first sync's save: if that sync fails,
        // every open page would otherwise still show a signed-out vault.
        broadcastChange();
        await scheduleSync();
        return result;
      });
      if (outcome.kind === 'needCode') return { needCode: true as const };
      const first = await firstSync();
      return { status: await status(), ...first };
    }

    case 'account/changePassword':
      return serial(async () => {
        const unlocked = await getUnlocked();
        if (!unlocked) fail('error.vaultLocked');
        if (!isSignedIn(unlocked.data)) fail('error.notSignedIn');
        if (!hasAccountPassword(unlocked.data)) fail('error.providerHasNoPassword');
        const locksWithPassword = unlocked.file.protection.mode === 'passphrase';
        if (locksWithPassword && !(await verifyPassword(unlocked.file, request.currentPassword))) {
          fail('error.currentPasswordWrong');
        }
        // The account first, so a refusal leaves both exactly as they were.
        await changeAccountPassword(unlocked, request.currentPassword, request.nextPassword);
        // A vault that locks with the account password locks with the new one.
        if (locksWithPassword) await relockWith(unlocked, request.nextPassword);
        broadcastChange();
        return undefined;
      });

    case 'account/signOut':
      // Signing out takes the codes off this browser, so whatever it changed
      // must reach the account first: one cycle to send it, and no sign-out
      // while anything is still waiting — offline, or past the account's
      // ceiling — or the only copy of that change goes with the rest.
      return serial(async () => {
        let unlocked = await requireUnlocked();
        const hasPending = (data: VaultData) =>
          pendingItems(data).length > 0 || pendingFamilyItems(data).length > 0;
        if (isSignedIn(unlocked.data) && hasPending(unlocked.data)) {
          try {
            unlocked = (await syncInTurn(unlocked)).unlocked;
          } catch (error) {
            // Signed out elsewhere already: the vault keeps everything, and
            // that is what the page should say.
            if (error instanceof AppError && (error.key === 'error.signedOutElsewhere' || error.key === 'error.removedFromAccount')) {
              throw error;
            }
            fail('error.signOutUnsynced');
          }
        }
        if (hasPending(unlocked.data)) fail('error.signOutUnsynced');
        await platform().timers.clear(SYNC_ALARM);
        await persist(await signOut(unlocked.data));
      });

    case 'account/devices':
      await requireUnlocked();
      return withSession(listDevices);

    case 'account/revokeDevice': {
      const unlocked = await requireUnlocked();
      return withSession(() => revokeDevice(unlocked, request.id));
    }

    case 'account/removedNotice':
      return removedNotice();

    case 'account/dismissRemovedNotice':
      return dismissRemovedNotice();

    case 'account/delete':
      return onOwnerProof(request.password, (proof) =>
        withSession(() =>
          mutateVault(async (unlocked) => {
            const data = await deleteAccount(unlocked.data, proof!);
            await platform().timers.clear(SYNC_ALARM);
            return { data, result: undefined };
          }),
        ),
      );

    case 'provider/offered':
      return syncEnabled() ? providerOffer() : { providers: [], inTab: false, passkeys: false };

    case 'provider/pending': {
      const unlocked = await getUnlocked();
      return unlocked && !isSignedIn(unlocked.data) ? pendingView() : null;
    }

    case 'provider/begin':
      if (isSignedIn((await requireUnlocked()).data)) fail('error.alreadySignedIn');
      return { url: await beginTabFlow(request.provider) };

    case 'provider/outcome':
      return takeTabOutcome();

    case 'provider/start':
      if (isSignedIn((await requireUnlocked()).data)) fail('error.alreadySignedIn');
      // The provider's window first, outside the queue: it can stay open for
      // minutes, and nothing else may wait on it.
      return completeProviderSignIn(request.provider, await providerFlow(request.provider, 'signin'));

    case 'provider/create': {
      const recoveryKey = await serial(async () => {
        const unlocked = await requireUnlocked();
        if (isSignedIn(unlocked.data)) fail('error.alreadySignedIn');
        const result = await createProviderAccount(unlocked, request.password);
        await saveVaultFile(result.file);
        keep({ ...unlocked, file: result.file, data: result.data });
        // Said now, not left to the first sync's save: if that sync fails,
        // every open page would otherwise still show a signed-out vault.
        broadcastChange();
        await scheduleSync();
        return result.recoveryKey;
      });
      return { status: await status(), recoveryKey, ...(await firstSync()) };
    }

    case 'provider/secondStep':
      return providerStarted((unlocked) => finishProviderStep(unlocked, request.answer));

    case 'provider/cancel':
      await serial(async () => {
        // A browser that was joining holds a session it never used. One that
        // signed in some other way meanwhile keeps the session it has.
        const joining = await cancelProviderSignIn();
        const unlocked = await getUnlocked();
        if (joining && unlocked && !isSignedIn(unlocked.data)) await endSession();
      });
      broadcastChange();
      return undefined;

    case 'pairing/request':
      return requestPairing(await requireUnlocked(), request.password);

    case 'pairing/poll': {
      // In the queue: an approval replaces this vault's key with the account's.
      const progress = await serial(async () => {
        const unlocked = await requireUnlocked();
        const polled = await pollPairing(unlocked, request.password);
        if (polled.state === 'joined') await adoptInTurn(polled);
        return polled;
      });
      if (progress.state !== 'joined') return progress;
      return { state: 'joined', ...(await joinedResult()) };
    }

    case 'pairing/confirm': {
      // In the queue as the poll is: a yes may open the key that already arrived.
      const progress = await serial(async () => {
        const unlocked = await requireUnlocked();
        const confirmed = await confirmPairing(unlocked, request.matches, request.password);
        if (confirmed?.state === 'joined') await adoptInTurn(confirmed);
        return confirmed;
      });
      if (progress === null) return undefined;
      if (progress.state !== 'joined') return progress;
      return { state: 'joined', ...(await joinedResult()) };
    }

    case 'pairing/recover':
      await serial(async () => {
        const unlocked = await requireUnlocked();
        await adoptInTurn(await joinWithRecoveryKey(unlocked, request.recoveryKey, request.password));
      });
      return joinedResult();

    case 'pairing/passkeys': {
      const unlocked = await requireUnlocked();
      if (unlocked.file.protection.mode !== 'device') return [];
      return pairingPasskeyIds();
    }

    case 'pairing/passkey':
      await serial(async () => {
        const unlocked = await requireUnlocked();
        await adoptInTurn(await joinWithAccountPasskey(unlocked, request.passkey, request.password));
      });
      return joinedResult();

    case 'pairing/list': {
      const unlocked = await requireUnlocked();
      // Only a provider account's browsers join by approval; a password
      // account's type the password.
      if (!isSignedIn(unlocked.data) || unlocked.data.account.method !== 'provider') return [];
      return withSession(openPairings);
    }

    case 'pairing/accept':
      await requireUnlocked();
      return withSession(() => acceptPairing(request.id));

    case 'pairing/approve': {
      const unlocked = await requireUnlocked();
      if (!isSignedIn(unlocked.data)) fail('error.notSignedIn');
      return withSession(() => approvePairing(unlocked, request.id));
    }

    case 'pairing/deny':
      await requireUnlocked();
      return withSession(() => denyPairing(request.id));

    case 'account/archives':
      return withSession(() => keptArchives());

    case 'account/confirmRecoveryKey':
      return withSession(() =>
        mutateVault(async (unlocked) => {
          if (!isSignedIn(unlocked.data)) fail('error.notSignedIn');
          return { data: await confirmRecoveryKey(unlocked.data, unlocked.dataKey, request.recoveryKey), result: undefined };
        }),
      );

    case 'account/rotateRoot':
      return onOwnerProof(undefined, (proof) =>
        serial(async () => {
          const unlocked = await getUnlocked();
          if (!unlocked) fail('error.vaultLocked');
          if (!isSignedIn(unlocked.data)) fail('error.notSignedIn');
          if (!unlocked.data.account.keys || unlocked.data.account.method !== 'provider') fail('error.kitOnAccountPage');
          if (!proof || !('reauth' in proof)) fail('error.providerHasNoPassword');
          if (request.newPassword !== undefined && accountPasswordProblem(request.newPassword)) {
            fail('error.accountPasswordWeak');
          }
          const secondStep = await ownerSecondStep(request.secondStep);
          const firstRun = await bindingFirstRun();
          const beforeHeld = heldOf(unlocked.data.account.keys, firstRun);
          const dueFlag = await replacementDueFlag();
          let replaced: Awaited<ReturnType<typeof replaceAccountRoot>>;
          try {
            replaced = await replaceAccountRoot(adapter(), {
              productKey: productKeyOf(unlocked.data.account.keys, unlocked.dataKey, firstRun, dueFlag),
              method: 'provider',
              proof: {
                reauth: proof.reauth,
                ...(request.newPassword !== undefined ? { newPassword: request.newPassword } : {}),
              },
              ...(secondStep ? { secondStep } : {}),
            });
          } catch (error) {
            if (error instanceof SyncHttpError && error.code === 'forbidden' && error.message === SECOND_STEP_MISSING) {
              fail('error.secondStep.missing');
            }
            throw error;
          }
          if (replaced.productKey.mustReplace) await markReplacementDue(true);
          if (replaced.password && replaced.productKey.vouched === true && !replaced.productKey.mustReplace) {
            await keepOlderAuthenticatorWorking(adapter(), { keys: replaced.password.keys, productKey: replaced.productKey }).catch(() => undefined);
          }
          const { pendingRecoveryKey: _drop, ...baseSync } = unlocked.data.sync;
          void _drop;
          const nextAccount = updateAccount(
            { ...unlocked.data, sync: baseSync },
            {
              keys: await keyStateOf(replaced.productKey, {
                outcome: replaced.productKey.vouched && !replaced.productKey.mustReplace ? 'made' : 'unbound',
                beforeHeld,
                previousKey: unlocked.data.account.keys.previousKey,
                previousKeyVouched: unlocked.data.account.keys.previousKeyVouched,
              }),
              ...(replaced.password ? { method: 'password' } : {}),
            },
          );
          let file = unlocked.file;
          if (request.newPassword !== undefined && file.protection.mode === 'passphrase') {
            file = await rewrapVault(file, unlocked.dataKey, await passphraseKeyring(request.newPassword));
          }
          const sealed = await sealVault(file, unlocked.dataKey, nextAccount);
          await saveVaultFile(sealed);
          keep({ ...unlocked, file: sealed, data: nextAccount });
          broadcastChange();
          return { recoveryKey: replaced.recoveryKey };
        }),
      );

    case 'account/startOverWaiting': {
      const unlocked = await requireUnlocked();
      if (!isSignedIn(unlocked.data)) return null;
      const pending = await withSession(() => startOverWaiting(unlocked.data, request.fresh === true));
      // The Sync page asks as it opens, and shows the address: one moved on
      // the account page is shown from then, not from the next cycle.
      if (request.fresh === true) {
        await serial(async () => {
          const current = await getUnlocked();
          if (current && isSignedIn(current.data)) await followAddressInTurn(current);
        });
      }
      return pending;
    }

    case 'account/cancelStartOver': {
      const unlocked = await requireUnlocked();
      if (!isSignedIn(unlocked.data)) fail('error.notSignedIn');
      return withSession(() => cancelStartOver(unlocked.data));
    }

    case 'account/bringBack':
      return withSession(() =>
        mutateVault(async (unlocked) => {
          if (!isSignedIn(unlocked.data)) fail('error.notSignedIn');
          const proof = request.password !== undefined ? { password: request.password } : request.recoveryKey !== undefined ? { recoveryKey: request.recoveryKey } : fail('error.recoveryKeyMalformed');
          const { data, brought } = await bringBack(unlocked.data, request.archiveId, proof);
          return { data, result: { brought } };
        }),
      ).then(async (result) => {
        // Sent now, rather than at the next alarm.
        await syncNow().catch(() => undefined);
        return result;
      });

    case 'account/sync': {
      const summary = await syncNow();
      if (!summary) fail('error.notSignedIn');
      return summary;
    }

    case 'key/rootPasskeys':
      return withSession(async () => {
        const unlocked = await requireUnlocked();
        if (!isSignedIn(unlocked.data) || unlocked.file.protection.mode !== 'device') return [];
        return rootPasskeyIds(unlocked.data);
      });

    case 'key/secureView':
      return withSession(async () => {
        const unlocked = await requireUnlocked();
        if (!isSignedIn(unlocked.data)) fail('error.notSignedIn');
        return secureAccountKeyView(unlocked);
      });

    case 'key/secure':
      return withSession(async () => {
        let root: AccountRoot | null = null;
        await serial(async () => {
          const unlocked = await requireUnlocked();
          if (!isSignedIn(unlocked.data)) fail('error.notSignedIn');
          const keyring = await keyringForKeyChange(unlocked, request.password);
          root = await openTypedRoot(unlocked.data, {
            ...(request.password ? { password: request.password } : {}),
            ...(request.recoveryKey ? { recoveryKey: request.recoveryKey } : {}),
            ...(request.passkey ? { passkey: request.passkey } : {}),
          });
          const secured = await secureAccountKey(unlocked, keyring, root, { andEnd: request.andEnd === true });
          await adoptInTurn(secured);
        });
        await serial(async () => {
          const unlocked = await getUnlocked();
          if (unlocked && isSignedIn(unlocked.data)) {
            await syncInTurn(unlocked, root ? { unlockWith: { root } } : undefined);
          }
        });
      });

    case 'key/replace':
      return withSession(async () => {
        await serial(async () => {
          const unlocked = await requireUnlocked();
          if (!isSignedIn(unlocked.data)) fail('error.notSignedIn');
          const keyring = await keyringForKeyChange(unlocked, request.password);
          const root = await openTypedRoot(unlocked.data, {
            ...(request.password ? { password: request.password } : {}),
            ...(request.recoveryKey ? { recoveryKey: request.recoveryKey } : {}),
            ...(request.passkey ? { passkey: request.passkey } : {}),
          });
          await replaceKeyInTurn(unlocked, keyring, root);
        });
        await syncNow();
      });

    case 'family/trustMember':
      return withSession(() =>
        mutateVault(async (unlocked) => ({
          data: await trustFamilyKey(unlocked, request.orgId, request.accountId, request.memberKey),
          result: undefined,
        })),
      );

    case 'family/unlock':
      return withSession(() =>
        mutateVault(async (unlocked) => ({
          data: await unlockFamilyWithPassword(unlocked, request.orgId, request.password),
          result: undefined,
        })),
      );

    case 'activity/ping': {
      const unlocked = await getUnlocked();
      if (!unlocked) return undefined;
      await markActive();
      await scheduleAutoLock(unlocked.file, unlocked.data.settings.autoLockMinutes);
      return undefined;
    }
  }
}

// --- What the platform calls --------------------------------------------------

/**
 * A request's outcome as it crosses to the page: the value, or why not, with
 * the key the page translates — the service has no language of its own.
 */
export async function toEnvelope(work: Promise<unknown>): Promise<Envelope<unknown>> {
  try {
    return { ok: true, value: await work };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      // The page says it in its own language; see i18n/errors.ts.
      ...(error instanceof AppError ? { key: error.key, values: error.values } : {}),
    };
  }
}

/** A timer the service set has fired. */
export function onTimer(name: string): void {
  if (name === AUTO_LOCK_ALARM) void lock();
  if (name === SYNC_ALARM) {
    // A failed background sync is not worth surfacing: the next tick retries,
    // and an offline laptop should not produce an error the user cannot act on.
    void syncNow().catch(() => undefined);
  }
}

/**
 * A sign-in made in a tab has come back with the sync server's answer, which
 * is worth nothing without the verifier kept here. Finishes the sign-in this
 * browser is waiting for and keeps what it came to for the account page;
 * false, with nothing touched, for any other.
 */
export async function finishTabSignIn(answer: URLSearchParams): Promise<boolean> {
  const flow = await takeTabFlow(answer);
  if (!flow) return false;
  try {
    const result = await completeProviderSignIn(flow.provider, ticketFrom(answer, flow.provider, flow.verifier));
    // A new account, a join or a second step is what `provider/pending`
    // already says; an account that signs in with its password is not.
    if (result.kind === 'signedIn' || result.kind === 'password') await setTabOutcome(result);
  } catch (error) {
    // Backing out at the provider is a choice, not something to report.
    if (!(error instanceof AppError && error.key === 'error.signinCancelled')) {
      await setTabOutcome({
        kind: 'error',
        message: error instanceof Error ? error.message : String(error),
        ...(error instanceof AppError ? { key: error.key, values: error.values } : {}),
      });
    }
  }
  return true;
}

/** The open vault's data, for the platform's own shortcuts; null while it is locked. */
export async function unlockedData(): Promise<VaultData | null> {
  return (await getUnlocked())?.data ?? null;
}
