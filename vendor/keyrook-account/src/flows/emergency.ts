/**
 * Emergency access between any two accounts, as a product's device runs it:
 * its contact key, the code two people compare, the grantor's sealed choice
 * of contact and products, the keys it hands over when it is the grantor's,
 * and what it reads when it is the contact's.
 *
 * Every key it seals to or opens as from is the one its own compared pin
 * holds, never the one the server lists, and never an unchecked pin. A
 * grantor hands over only the products and contact sealed in their own grant
 * choice under their contact key, so the server cannot widen a grant or
 * fabricate one for someone already pinned.
 */
import { DecryptionError, type SealedBox } from '../crypto/aead.js';
import {
  contactCode,
  newContactKey,
  openContactKeyWithProduct,
  openContactPin,
  openEmergencyGrant,
  openEmergencyReadKey,
  sealContactKeyToRoot,
  sealContactKeyUnderProduct,
  sealContactPin,
  sealEmergencyGrant,
  sealEmergencyReadKey,
  EMERGENCY_PRODUCTS,
  type ContactKey,
  type ContactPin,
  type EmergencyGrantChoice,
  type EmergencyReadKey,
} from '../keys/contact.js';
import type { AuthBox } from '../keys/org/authbox.js';
import type { HttpSyncAdapter } from '../sync/http.js';
import type { EmergencyGrant, EmergencyState, EmergencyWait } from '../sync/protocol.js';
import type { RemoteRecord } from '../sync/adapter.js';
import type { ProductKey } from './product-key.js';
import { makeBinding } from '../keys/binding.js';
import type { AccountRoot } from '../keys/root.js';
import { newId } from '../util/id.js';
import { boxFrom, wire } from './wire.js';

/**
 * A key this device does not vouch for, or one to be replaced: nothing is
 * sealed under it, pinned under it, handed over from it or read with it. A
 * key the server's box alone gave may be one the server chose. `vouched` left
 * out counts as not vouched.
 */
const unvouched = (productKey: ProductKey) => productKey.vouched !== true || productKey.mustReplace === true;

const grantTampered = () => new Error('Your choice for this emergency contact does not check out. Name them again.');

function sameProducts(listed: readonly string[], sealed: readonly string[]): boolean {
  if (listed.length !== sealed.length) return false;
  const sorted = [...listed].sort();
  return sorted.every((product, index) => product === sealed[index]);
}

function normaliseKnownProducts(products: readonly string[]): string[] {
  if (!Array.isArray(products) || products.length === 0) throw new Error('Malformed emergency grant.');
  for (const product of products) {
    if (typeof product !== 'string' || !EMERGENCY_PRODUCTS.includes(product)) throw new Error('Not a Keyrook product name.');
  }
  return [...new Set(products)].sort();
}

/**
 * Opens and verifies the grantor's sealed choice for one grant: its ciphertext
 * opens under their contact key for this grantor and grant id, its products
 * match what the server lists and name only known products, and if a contact
 * was already confirmed, the server still lists that same contact.
 */
async function openVerifiedGrant(contactKey: ContactKey, grantorId: string, grant: EmergencyGrant): Promise<EmergencyGrantChoice | null> {
  if (!grant.grantBox) return null;
  let choice: EmergencyGrantChoice;
  try {
    choice = await openEmergencyGrant(contactKey, boxFrom<SealedBox>(grant.grantBox), grantorId, grant.id);
  } catch {
    return null;
  }
  if (choice.contactId !== null && grant.contactId !== choice.contactId) return null;
  if (!sameProducts(grant.products, choice.products)) return null;
  if (choice.products.some((product) => !EMERGENCY_PRODUCTS.includes(product))) return null;
  return choice;
}

/** What a product's device holds of emergency access once it opened its contact key. */
export interface EmergencyOpened {
  state: EmergencyState;
  contactKey: ContactKey;
}

/**
 * The account's contact key, for this product: made and sealed to the root
 * and under this product's key the first time, opened under it after. It
 * answers `needs-root` when another product or the page made the key and
 * this one has no box of it yet: the password, a passkey or the page opens
 * the root and seals one.
 *
 * `root`: the root this device trusts, opened now. A key made with it in hand
 * is bound as it is made; one made without it waits for a sign-in that opens
 * the root, and until then nothing is handed over from it.
 */
export async function openContactKey(
  api: HttpSyncAdapter,
  productKey: ProductKey,
  root?: AccountRoot,
): Promise<EmergencyOpened | { status: 'needs-root'; state: EmergencyState }> {
  const { accountId, product, key } = productKey;
  if (root && root.publicKey !== productKey.root) throw new Error('The account’s root key is not the one this app trusts. Open this app’s key again first.');
  let state = await api.emergency();
  if (!state.myKey) {
    // Never create a contact key or seal it under a product key this device does not vouch for
    // or one awaiting replacement: a server-chosen product key would let the server open it.
    if (unvouched(productKey)) {
      return { status: 'needs-root', state };
    }
    const made = await newContactKey();
    state = await api.putContactKey({
      publicKey: made.publicKey,
      rootBox: wire(await sealContactKeyToRoot(made, productKey.root, accountId)),
      ...(root
        ? { rootBinding: { generation: 1, previous: '', tag: await makeBinding(root, { kind: 'contact', accountId, subject: '', generation: 1, value: made.publicKey, previous: '' }) } }
        : {}),
      productBoxes: [{ product, box: wire(await sealContactKeyUnderProduct(made, key, accountId, product)) }],
    });
    return { state, contactKey: made };
  }
  if (!state.myKey.box) return { status: 'needs-root', state };
  let opened: ContactKey;
  try {
    opened = await openContactKeyWithProduct(boxFrom(state.myKey.box), key, accountId, product);
  } catch (error) {
    // Under a key this device does not hold, such as one replaced before the box moved: the root opens it again.
    if (error instanceof DecryptionError) return { status: 'needs-root', state };
    throw error;
  }
  // The public half comes from what opened. One the server lists otherwise is its word, and wrong.
  if (opened.publicKey !== state.myKey.publicKey) throw new DecryptionError('The server lists another contact key for this account.');
  return { state, contactKey: opened };
}

/**
 * Names an emergency contact from a product's device, sealing the grantor's
 * choice of contact, products and grant under their contact key before it
 * leaves the device so the server cannot widen it.
 */
export async function nameEmergencyContact(
  api: HttpSyncAdapter,
  opened: EmergencyOpened,
  productKey: ProductKey,
  input: { email: string; waitDays: EmergencyWait; products: string[] },
): Promise<{ opened: EmergencyOpened; grantId: string }> {
  if (unvouched(productKey)) {
    throw new Error('This key isn’t confirmed or must be replaced before trusting an emergency contact.');
  }
  const products = normaliseKnownProducts(input.products);
  const id = newId();
  const email = input.email.trim();
  const grantBox = await sealEmergencyGrant(
    opened.contactKey,
    { contactEmail: email.toLowerCase(), contactId: null, contactKey: null, products },
    productKey.accountId,
    id,
  );
  const state = await api.nameEmergencyContact({ id, email, waitDays: input.waitDays, products, grantBox: wire(grantBox) });
  const created = state.named.find((entry) => entry.id === id);
  if (!created || !(await openVerifiedGrant(opened.contactKey, productKey.accountId, created))) {
    throw grantTampered();
  }
  return { opened: { ...opened, state }, grantId: id };
}

/**
 * Changes an emergency grant's wait or products from a product's device,
 * checking the existing sealed choice first and sealing the updated one under
 * the grantor's contact key.
 */
export async function changeEmergencyContact(
  api: HttpSyncAdapter,
  opened: EmergencyOpened,
  productKey: ProductKey,
  grantId: string,
  input: { waitDays?: EmergencyWait; products?: string[] },
): Promise<EmergencyOpened> {
  if (unvouched(productKey)) {
    throw new Error('This key isn’t confirmed or must be replaced before trusting an emergency contact.');
  }
  const grant = opened.state.named.find((entry) => entry.id === grantId);
  if (!grant) throw new Error('You did not name that contact.');
  const choice = await openVerifiedGrant(opened.contactKey, productKey.accountId, grant);
  if (!choice) throw grantTampered();
  if (input.products !== undefined) {
    const products = normaliseKnownProducts(input.products);
    const grantBox = await sealEmergencyGrant(opened.contactKey, { ...choice, products }, productKey.accountId, grant.id);
    const state = await api.changeEmergencyContact(grant.id, {
      ...(input.waitDays !== undefined ? { waitDays: input.waitDays } : {}),
      products,
      grantBox: wire(grantBox),
    });
    const updated = state.named.find((entry) => entry.id === grant.id);
    const verified = updated && (await openVerifiedGrant(opened.contactKey, productKey.accountId, updated));
    if (!verified || !sameProducts(verified.products, products)) throw grantTampered();
    return { ...opened, state };
  }
  const state = await api.changeEmergencyContact(grant.id, { ...(input.waitDays !== undefined ? { waitDays: input.waitDays } : {}) });
  return { ...opened, state };
}

/** This product's pin of `otherId`, if it has one that opens. */
async function pinOf(state: EmergencyState, productKey: ProductKey, otherId: string): Promise<ContactPin | null> {
  const entry = state.pins.find((pin) => pin.contactId === otherId && pin.product === productKey.product);
  if (!entry) return null;
  try {
    return await openContactPin(productKey.key, boxFrom(entry.box), productKey.accountId, otherId, productKey.product);
  } catch {
    return null;
  }
}

/** The other side of a grant, from where this account stands. */
const otherOf = (grant: EmergencyGrant, accountId: string) => (grant.grantorId === accountId ? grant.contactId : grant.grantorId);

/**
 * Where a grant stands for this device: `trusted` once its compared pin holds
 * the key the other side has now (and on the grantor side, once the grantor's
 * sealed grant choice also names that contact and key); `compare` when there
 * is a key and no compared pin or matching grant choice; and `waiting` while
 * the other side has no key, or has not accepted.
 */
export async function emergencyTrust(opened: EmergencyOpened, productKey: ProductKey, grant: EmergencyGrant): Promise<'trusted' | 'compare' | 'waiting'> {
  const otherId = otherOf(grant, productKey.accountId);
  if (!otherId || !grant.otherKey) return 'waiting';
  if (grant.grantorId === productKey.accountId) {
    const choice = await openVerifiedGrant(opened.contactKey, productKey.accountId, grant);
    if (!choice || choice.contactId !== grant.contactId || choice.contactKey !== grant.otherKey) return 'compare';
  }
  const pin = await pinOf(opened.state, productKey, otherId);
  return pin && pin.compared && pin.contactKey === grant.otherKey ? 'trusted' : 'compare';
}

/** The code both people see for a grant: from this account's key and the key the server lists for the other. */
export async function emergencyCompareCode(opened: EmergencyOpened, productKey: ProductKey, grant: EmergencyGrant): Promise<string> {
  const otherId = otherOf(grant, productKey.accountId);
  if (!otherId || !grant.otherKey) throw new Error('They have no contact key yet.');
  return contactCode({ accountId: productKey.accountId, contactKey: opened.contactKey.publicKey }, { accountId: otherId, contactKey: grant.otherKey });
}

/**
 * Pins the other side's key as the server lists it now. Only a compared code
 * (`compared === true`) trusts the contact, locks them into the grantor's
 * sealed grant choice, and lets this device hand keys over or open a vault:
 * an unchecked pin never hands over and never replaces a compared pin.
 */
export async function trustEmergencyContact(api: HttpSyncAdapter, opened: EmergencyOpened, productKey: ProductKey, grant: EmergencyGrant, compared: boolean): Promise<EmergencyOpened> {
  if (unvouched(productKey)) {
    throw new Error('This key isn’t confirmed or must be replaced before trusting an emergency contact.');
  }
  const otherId = otherOf(grant, productKey.accountId);
  if (!otherId || !grant.otherKey) throw new Error('They have no contact key yet.');
  let state = opened.state;
  if (grant.grantorId === productKey.accountId) {
    const choice = await openVerifiedGrant(opened.contactKey, productKey.accountId, grant);
    if (!choice) throw grantTampered();
    if (compared) {
      const updatedBox = await sealEmergencyGrant(
        opened.contactKey,
        { contactEmail: choice.contactEmail, contactId: grant.contactId!, contactKey: grant.otherKey, products: choice.products },
        productKey.accountId,
        grant.id,
      );
      state = await api.putEmergencyGrantBox(grant.id, wire(updatedBox));
      const updated = state.named.find((entry) => entry.id === grant.id);
      const verified = updated && (await openVerifiedGrant(opened.contactKey, productKey.accountId, updated));
      if (!verified || verified.contactId !== grant.contactId || verified.contactKey !== grant.otherKey) {
        throw grantTampered();
      }
    }
  }
  const existing = await pinOf(state, productKey, otherId);
  // Whatever key the server lists now, an unchecked pin replaces no compared
  // one: the listing may be a swap, and the compared key would be lost with it.
  if (!compared && existing?.compared) {
    return { ...opened, state };
  }
  const box = await sealContactPin(productKey.key, { contactKey: grant.otherKey, compared }, productKey.accountId, otherId, productKey.product);
  return { ...opened, state: await api.putContactPin(otherId, productKey.product, wire(box)) };
}

/**
 * As the grantor's device syncs: the key this product's records are sealed
 * under, drawn from its product key, handed to each contact whose sealed
 * grant choice checks out under this account's contact key, names this
 * product, and whose key a compared pin of this product holds. One box for the
 * key's generation, and, while this device still moves records off the key it
 * replaced, one for that key's generation too. A grant whose choice does not
 * check out is skipped; one whose contact or key does not match a compared pin
 * is listed in `compare`. Nothing goes from a key this device does not vouch
 * for, nor for a product whose records key cannot be drawn.
 */
export async function handOverEmergencyKeys(
  api: HttpSyncAdapter,
  opened: EmergencyOpened,
  productKey: ProductKey,
  previous?: { key: CryptoKey; generation: number },
): Promise<{ opened: EmergencyOpened; handed: string[]; compare: string[] }> {
  if (unvouched(productKey) || !EMERGENCY_PRODUCTS.includes(productKey.product)) {
    return { opened, handed: [], compare: [] };
  }
  const keys = [{ key: productKey.key, generation: productKey.keyGeneration }];
  if (previous && previous.generation === productKey.keyGeneration - 1) keys.push(previous);
  let state = opened.state;
  const handed: string[] = [];
  const compare: string[] = [];
  for (const grant of state.named) {
    if (!grant.contactId || !grant.otherKey) continue;
    const choice = await openVerifiedGrant(opened.contactKey, productKey.accountId, grant);
    if (!choice || !choice.products.includes(productKey.product)) continue;
    const missing = keys.filter(
      ({ generation }) => !(grant.readBoxes ?? []).some((box) => box.product === productKey.product && box.generation === generation),
    );
    if (missing.length === 0) continue;
    if (choice.contactId !== grant.contactId || choice.contactKey !== grant.otherKey) {
      compare.push(grant.id);
      continue;
    }
    const pin = await pinOf(state, productKey, grant.contactId);
    if (!pin || !pin.compared || pin.contactKey !== grant.otherKey) {
      compare.push(grant.id);
      continue;
    }
    for (const { key, generation } of missing) {
      const box = await sealEmergencyReadKey(
        key,
        { grantor: opened.contactKey, grantorId: productKey.accountId, contactKey: choice.contactKey, contactId: choice.contactId },
        productKey.product,
        generation,
      );
      state = await api.putEmergencyKeyBox(grant.id, productKey.product, generation, wire(box));
    }
    handed.push(grant.id);
  }
  return { opened: { ...opened, state }, handed, compare };
}

/**
 * On the contact's device, once access is open: the key the grantor's records
 * of this product are sealed under, opened as from the grantor this device
 * pinned after comparing the code, and every record of theirs the server
 * hands over. Read only: the key only decrypts, nothing here writes, and the
 * server takes no write.
 *
 * `grantorKey` is the newest generation handed over; `previousKey` the one
 * before, while the grantor still moves records off it, or null. `held` keeps
 * each under this device's own product key, for `openHeldReadKey` later.
 * Nothing is read with, or kept under, a key this device does not vouch for.
 */
export async function readEmergencyVault(
  api: HttpSyncAdapter,
  opened: EmergencyOpened,
  productKey: ProductKey,
  grant: EmergencyGrant,
): Promise<
  | { status: 'compare' }
  | { status: 'nothing' }
  | { status: 'open'; grantorKey: CryptoKey; previousKey: CryptoKey | null; held: { generation: number; held: SealedBox }[]; records: RemoteRecord[] }
> {
  if (unvouched(productKey)) throw new Error('This key isn’t confirmed yet. Open it on a device where it is, or secure it here.');
  if (!EMERGENCY_PRODUCTS.includes(productKey.product)) return { status: 'nothing' };
  const pin = await pinOf(opened.state, productKey, grant.grantorId);
  if (!pin || !pin.compared) return { status: 'compare' };
  const { boxes } = await api.emergencyBoxes(grant.id);
  const to = { contact: opened.contactKey, contactId: productKey.accountId, grantorKey: pin.contactKey, grantorId: grant.grantorId };
  const read: EmergencyReadKey[] = [];
  for (const entry of boxes) {
    if (entry.product !== productKey.product || !Number.isSafeInteger(entry.generation) || entry.generation < 1) continue;
    if (read.some((each) => each.generation === entry.generation)) continue;
    try {
      read.push(await openEmergencyReadKey(boxFrom<AuthBox>(entry.box), to, productKey.product, entry.generation, productKey.key));
    } catch (error) {
      // A box that does not open as from the pinned grantor is not theirs: skipped, never read with.
      if (!(error instanceof DecryptionError)) throw error;
    }
  }
  read.sort((a, b) => b.generation - a.generation);
  const [newest, before] = read;
  if (!newest) return { status: 'nothing' };
  const records: RemoteRecord[] = [];
  let since = 0;
  for (;;) {
    const page = await api.emergencyPull(grant.id, since);
    records.push(...page.records);
    if (!page.hasMore || page.records.length === 0) break;
    since = page.records[page.records.length - 1]!.serverRev;
  }
  return {
    status: 'open',
    grantorKey: newest.key,
    previousKey: before && before.generation === newest.generation - 1 ? before.key : null,
    held: read.map(({ generation, held }) => ({ generation, held })),
    records,
  };
}
