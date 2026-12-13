/**
 * Emergency access between any two accounts: a contact key per account, the
 * code two people compare once, what each side pins, and the product keys one
 * hands the other.
 *
 * A contact key is an ECDH P-256 pair, as a member key is. Its private half
 * is sealed to the account's root, and under each product's key so that
 * product's devices use it without asking for the password. Its public half
 * sits on the server, and is taken from there only once two people compared
 * the code made from both halves; from then on each side's own pin, sealed
 * under its own product's key, says whose key it is.
 *
 * What is handed over is the key a product's records are sealed under, drawn
 * from its product key: never the root, and never the product key, which
 * seals much else of the account. The contact reads that product's records and
 * nothing more. Each key goes in an authenticated box from the grantor's
 * contact key to the contact's, so it opens for that contact alone, and only
 * as from the grantor whose key the contact pinned. A server holds no contact key's private half, so it can
 * make none of these boxes.
 */
import { DecryptionError, open, openJson, seal, sealJson, type SealedBox } from '../crypto/aead.js';
import { CURVE, importPublicPoint, publicPointOf, transcript } from '../crypto/ecdh.js';
import { toBase64, utf8, wipe } from '../util/bytes.js';
import { crockfordEncode, group } from '../util/crockford.js';
import { openAuthBox, openKeyFromAuthBox, sealAuthBox, type AuthBox } from './org/authbox.js';
import { assertAccountId, assertProductName, PASSHOLD } from './product.js';
import type { AccountRoot } from './root.js';

/** HKDF info: a contact key's private half sealed to its owner's root. */
export const CONTACT_ROOT_BOX_INFO = 'keyrook:v1:contact-root-box';
/** The first field of the transcript the contact code is the digest of. */
export const CONTACT_CONFIRM = 'keyrook:v1:contact-confirm';
/** HKDF info: a product's key handed to an emergency contact. */
export const EMERGENCY_KEY_BOX_INFO = 'keyrook:v1:emergency-key-box';
/** HKDF info: a grantor's sealed choice of contact, products and grant, under their own contact key. */
export const EMERGENCY_GRANT_INFO = 'keyrook:v1:emergency-grant';
/** HKDF info: the key a product's records are sealed under, handed to an emergency contact. */
export const EMERGENCY_READ_BOX_INFO = 'keyrook:v1:emergency-read-box';

const GRANT_ID = /^[A-Za-z0-9_-]{1,64}$/;

function assertGrantId(grantId: string): void {
  if (typeof grantId !== 'string' || !GRANT_ID.test(grantId)) throw new Error('Malformed emergency grant id.');
}

/** AAD of a grantor's sealed choice for one emergency grant, under their own contact key. */
export function emergencyGrantAad(grantorId: string, grantId: string): Uint8Array {
  assertAccountId(grantorId);
  assertGrantId(grantId);
  return utf8(`keyrook.emergency-grant:v1:${grantorId}:${grantId}`);
}

/** What a contact key is sealed under: its owner's root, or a product's key. */
export type ContactKeyUnder = 'root' | string;

/** AAD of a contact key's private half, under the root or under one product's key. */
export function contactKeyAad(accountId: string, under: ContactKeyUnder): Uint8Array {
  assertAccountId(accountId);
  // A product named `root` would read as the root's box: no product may be.
  if (under !== 'root') assertProductName(under);
  return utf8(`keyrook.contact-key:v1:${accountId}:${under}`);
}

/** AAD of one side's pin of the other's contact key, under one of its own products' keys. */
export function contactPinAad(accountId: string, contactId: string, product: string): Uint8Array {
  assertAccountId(accountId);
  assertAccountId(contactId);
  assertProductName(product);
  if (accountId === contactId) throw new Error('A contact is someone else.');
  return utf8(`keyrook.contact-pin:v1:${accountId}:${contactId}:${product}`);
}

/** AAD of a product's key handed from a grantor to their contact. */
export function emergencyKeyAad(grantorId: string, contactId: string, product: string): Uint8Array {
  assertAccountId(grantorId);
  assertAccountId(contactId);
  assertProductName(product);
  if (grantorId === contactId) throw new Error('A contact is someone else.');
  return utf8(`keyrook.emergency-key:v1:${grantorId}:${contactId}:${product}`);
}

/** AAD of a grantor's product key as the contact's device keeps it, under the contact's own product key. */
export function emergencyHeldAad(contactId: string, grantorId: string, product: string): Uint8Array {
  assertAccountId(contactId);
  assertAccountId(grantorId);
  assertProductName(product);
  if (grantorId === contactId) throw new Error('A contact is someone else.');
  return utf8(`keyrook.emergency-held:v1:${contactId}:${grantorId}:${product}`);
}

export interface ContactKey {
  /** Extractable, so it can be sealed again under another product's key. Never stored as it is. */
  privateKey: CryptoKey;
  /** The raw public point, base64: what the server holds and the other side pins. */
  publicKey: string;
}

/** A contact key's private half sealed to the owner's root, with an ephemeral key. */
export interface ContactRootBox {
  epk: string;
  iv: string;
  ct: string;
}

/** A new contact key, made the first time an account names or accepts a contact. */
export async function newContactKey(): Promise<ContactKey> {
  const pair = await crypto.subtle.generateKey(CURVE, true, ['deriveBits']);
  return { privateKey: pair.privateKey, publicKey: await publicPointOf(pair.privateKey) };
}

/** Checks a contact key's public half, from the server or a pin, is a point on the curve. */
export async function assertContactPublicKey(publicKey: string): Promise<void> {
  if (typeof publicKey !== 'string' || !(await importPublicPoint(publicKey))) throw new Error('Malformed contact key.');
}

async function rootBoxKey(privateKey: CryptoKey, peer: string, epk: string, root: string): Promise<CryptoKey> {
  const point = await importPublicPoint(peer);
  if (!point) throw new Error('Malformed account key.');
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: point }, privateKey, 256);
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: transcript(epk, root) as BufferSource, info: utf8(CONTACT_ROOT_BOX_INFO) as BufferSource },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function sealPrivateHalf(contact: ContactKey, key: CryptoKey, aad: Uint8Array): Promise<SealedBox> {
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', contact.privateKey));
  try {
    return await seal(key, pkcs8, aad);
  } finally {
    wipe(pkcs8);
  }
}

async function openPrivateHalf(box: SealedBox, key: CryptoKey, aad: Uint8Array): Promise<ContactKey> {
  const pkcs8 = await open(key, box, aad);
  try {
    const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8 as BufferSource, CURVE, true, ['deriveBits']);
    // The public half comes from what opened, never from the server.
    return { privateKey, publicKey: await publicPointOf(privateKey) };
  } catch (error) {
    if (error instanceof DecryptionError) throw error;
    throw new DecryptionError('That is not a contact key.');
  } finally {
    wipe(pkcs8);
  }
}

/** Seals a contact key's private half to the owner's root: only the root's public half is needed. */
export async function sealContactKeyToRoot(contact: ContactKey, rootPublicKey: string, accountId: string): Promise<ContactRootBox> {
  const aad = contactKeyAad(accountId, 'root');
  const ephemeral = await crypto.subtle.generateKey(CURVE, false, ['deriveBits']);
  const epk = toBase64(new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey)));
  const key = await rootBoxKey(ephemeral.privateKey, rootPublicKey, epk, rootPublicKey);
  return { epk, ...(await sealPrivateHalf(contact, key, aad)) };
}

/** Opens a contact key with the owner's root. One for another root or account fails as a `DecryptionError`. */
export async function openContactKeyWithRoot(box: ContactRootBox, root: AccountRoot, accountId: string): Promise<ContactKey> {
  const aad = contactKeyAad(accountId, 'root');
  let key: CryptoKey;
  try {
    key = await rootBoxKey(root.privateKey, box.epk, box.epk, root.publicKey);
  } catch {
    throw new DecryptionError('That contact key was not sealed to this account.');
  }
  return openPrivateHalf(box, key, aad);
}

function underProduct(accountId: string, product: string): Uint8Array {
  if (product === 'root') throw new Error('Not a Keyrook product name.');
  return contactKeyAad(accountId, product);
}

/** Seals a contact key's private half under a product's key, for that product's devices. */
export async function sealContactKeyUnderProduct(contact: ContactKey, productKey: CryptoKey, accountId: string, product: string): Promise<SealedBox> {
  return sealPrivateHalf(contact, productKey, underProduct(accountId, product));
}

/** Opens a contact key with a product's key. One for another product or account fails as a `DecryptionError`. */
export async function openContactKeyWithProduct(box: SealedBox, productKey: CryptoKey, accountId: string, product: string): Promise<ContactKey> {
  return openPrivateHalf(box, productKey, underProduct(accountId, product));
}

/** One side of a contact: an account and its contact key's public half. */
export interface ContactParty {
  accountId: string;
  contactKey: string;
}

/**
 * The code two people compare once: fifteen Crockford characters, the digest
 * of both accounts and both contact keys, in account order, so either screen
 * makes the same one. A server that swapped either key shows two codes that
 * differ. Seventy-five bits, as a family's join code has, so the server cannot
 * search for a key of its own that gives the same code.
 */
export async function contactCode(one: ContactParty, other: ContactParty): Promise<string> {
  assertAccountId(one.accountId);
  assertAccountId(other.accountId);
  if (one.accountId === other.accountId) throw new Error('A contact is someone else.');
  await assertContactPublicKey(one.contactKey);
  await assertContactPublicKey(other.contactKey);
  const [first, second] = one.accountId < other.accountId ? [one, other] : [other, one];
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      'SHA-256',
      transcript(CONTACT_CONFIRM, first.accountId, first.contactKey, second.accountId, second.contactKey) as BufferSource,
    ),
  );
  return group(crockfordEncode(digest.subarray(0, 10)).slice(0, 15), 5);
}

/** What one side keeps of the other once the code matched, or was skipped. */
export interface ContactPin {
  /** The other side's contact key, as it was when the two compared. */
  contactKey: string;
  /** Whether the two compared the code, or confirmed without it. */
  compared: boolean;
}

/** Seals a pin of `contactId`'s key under one of the owner's products' keys. */
export async function sealContactPin(productKey: CryptoKey, pin: ContactPin, accountId: string, contactId: string, product: string): Promise<SealedBox> {
  await assertContactPublicKey(pin.contactKey);
  return sealJson(productKey, { contactKey: pin.contactKey, compared: pin.compared === true }, contactPinAad(accountId, contactId, product));
}

/** Opens a pin. One for another account, contact or product, or under another key, fails as a `DecryptionError`. */
export async function openContactPin(productKey: CryptoKey, box: SealedBox, accountId: string, contactId: string, product: string): Promise<ContactPin> {
  const pin = await openJson<{ contactKey?: unknown; compared?: unknown }>(productKey, box, contactPinAad(accountId, contactId, product));
  if (typeof pin?.contactKey !== 'string' || typeof pin.compared !== 'boolean') throw new Error('Malformed contact pin.');
  await assertContactPublicKey(pin.contactKey);
  return { contactKey: pin.contactKey, compared: pin.compared };
}

/**
 * What the grantor chose for one emergency grant, sealed under their own
 * contact key so the server cannot widen the products, fabricate a grant for
 * someone already pinned, or swap who accepted it.
 *
 * When first named, `contactId` and `contactKey` are null. Once both sides
 * compare the code, the grantor seals them in: nothing is handed over until
 * both match what the grantor confirmed.
 */
export interface EmergencyGrantChoice {
  /** The address the grantor named, trimmed and lower-case. */
  contactEmail: string;
  /** The contact's account id once confirmed by code comparison, or null before. */
  contactId: string | null;
  /** The contact's public key once confirmed by code comparison, or null before. */
  contactKey: string | null;
  /** The products the grantor chose, sorted and distinct. */
  products: string[];
}

/**
 * The key a grantor seals their own grant choices under: ECDH of their contact
 * key with itself, through HKDF under a label of its own. Only a holder of the
 * grantor's contact key derives it, and its public point comes from the
 * private half alone.
 */
async function grantChoiceKey(contact: ContactKey): Promise<CryptoKey> {
  const publicKey = await publicPointOf(contact.privateKey);
  const point = await importPublicPoint(publicKey);
  if (!point) throw new Error('Malformed contact key.');
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: point }, contact.privateKey, 256));
  try {
    const material = await crypto.subtle.importKey('raw', shared as BufferSource, 'HKDF', false, ['deriveKey']);
    return await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0) as BufferSource, info: utf8(EMERGENCY_GRANT_INFO) as BufferSource },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  } finally {
    wipe(shared);
  }
}

async function normaliseGrantChoice(choice: EmergencyGrantChoice, grantorId: string, strict: boolean): Promise<EmergencyGrantChoice> {
  if (!choice || typeof choice.contactEmail !== 'string') throw new Error('Malformed emergency grant.');
  const contactEmail = choice.contactEmail.trim().toLowerCase();
  if ((strict && choice.contactEmail !== contactEmail) || !contactEmail || contactEmail.length > 254 || !contactEmail.includes('@')) {
    throw new Error('Malformed emergency grant.');
  }
  const contactId = choice.contactId === null ? null : typeof choice.contactId === 'string' ? choice.contactId : undefined;
  const contactKey = choice.contactKey === null ? null : typeof choice.contactKey === 'string' ? choice.contactKey : undefined;
  if (contactId === undefined || contactKey === undefined || (contactId === null) !== (contactKey === null)) {
    throw new Error('Malformed emergency grant.');
  }
  if (contactId !== null) {
    assertAccountId(contactId);
    if (contactId === grantorId) throw new Error('A contact is someone else.');
    await assertContactPublicKey(contactKey!);
  }
  if (!Array.isArray(choice.products) || choice.products.length === 0) throw new Error('Malformed emergency grant.');
  for (const product of choice.products) {
    if (typeof product !== 'string') throw new Error('Malformed emergency grant.');
    if (product === 'root') throw new Error('Not a Keyrook product name.');
    assertProductName(product);
  }
  const products = [...new Set(choice.products)].sort();
  if (strict && (products.length !== choice.products.length || products.some((product, index) => product !== choice.products[index]))) {
    throw new Error('Malformed emergency grant.');
  }
  return { contactEmail, contactId, contactKey, products };
}

/** Seals the grantor's choice for one emergency grant under their own contact key. */
export async function sealEmergencyGrant(
  contact: ContactKey,
  choice: EmergencyGrantChoice,
  grantorId: string,
  grantId: string,
): Promise<SealedBox> {
  const aad = emergencyGrantAad(grantorId, grantId);
  const clean = await normaliseGrantChoice(choice, grantorId, false);
  return sealJson(await grantChoiceKey(contact), clean, aad);
}

/**
 * Opens the grantor's sealed choice for one emergency grant. One for another
 * grantor, another grant, or sealed under another key fails as a `DecryptionError`.
 */
export async function openEmergencyGrant(
  contact: ContactKey,
  box: SealedBox,
  grantorId: string,
  grantId: string,
): Promise<EmergencyGrantChoice> {
  const aad = emergencyGrantAad(grantorId, grantId);
  const raw = await openJson<EmergencyGrantChoice>(await grantChoiceKey(contact), box, aad);
  return normaliseGrantChoice(raw, grantorId, true);
}

/** The grantor's side of a handover: their contact key, and the contact's from their pin. */
export interface EmergencySender {
  grantor: ContactKey;
  grantorId: string;
  /** From the grantor's pin of the contact, never from the server. */
  contactKey: string;
  contactId: string;
}

/** The contact's side: their contact key, and the grantor's from their pin. */
export interface EmergencyRecipient {
  contact: ContactKey;
  contactId: string;
  /** From the contact's pin of the grantor, never from the server. */
  grantorKey: string;
  grantorId: string;
}

/**
 * Opens a product's key as older copies of this code handed it over. Nothing
 * hands one over any more: a contact is given a records key instead
 * (`sealEmergencyReadKey`). Kept so what was sealed under these labels still
 * opens. One for anyone else, from anyone else, for another product, or
 * tampered with, fails as a `DecryptionError`.
 */
export async function openEmergencyKey(box: AuthBox, to: EmergencyRecipient, product: string): Promise<CryptoKey> {
  return openKeyFromAuthBox(
    box,
    { recipient: to.contact, recipientId: to.contactId, senderKey: to.grantorKey, senderId: to.grantorId },
    EMERGENCY_KEY_BOX_INFO,
    emergencyKeyAad(to.grantorId, to.contactId, product),
  );
}

/**
 * How a product draws the key its records are sealed under from its product
 * key, when it does not seal under the product key itself: HKDF-SHA256 with
 * this salt and info, to an AES-GCM key of 256 bits.
 */
export interface KeyDrawing {
  salt: Uint8Array;
  info: string;
}

async function openHeldRaw<T>(ownProductKey: CryptoKey, box: SealedBox, contactId: string, grantorId: string, product: string, use: (raw: Uint8Array) => Promise<T>): Promise<T> {
  const raw = await open(ownProductKey, box, emergencyHeldAad(contactId, grantorId, product));
  try {
    if (raw.length !== 32) throw new DecryptionError('That is not a product key.');
    return await use(raw);
  } finally {
    wipe(raw);
  }
}

/** Opens a grantor's product key as older copies of this code kept it on a contact's device. Not extractable, and it only decrypts. */
export async function openHeldEmergencyKey(ownProductKey: CryptoKey, box: SealedBox, contactId: string, grantorId: string, product: string): Promise<CryptoKey> {
  return openHeldRaw(ownProductKey, box, contactId, grantorId, product, (raw) =>
    crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['decrypt']),
  );
}

/**
 * The products whose records an emergency contact may read, and how each
 * draws the key its records are sealed under from its product key. A contact
 * is handed that key, never the product key: the product key also seals the
 * account's contact key, its pins, its family and link keys and more, none of
 * which a contact is given. A product that seals its records under its product
 * key itself has no key to hand over that reads them alone, so it is not here.
 */
const EMERGENCY_DRAWINGS: Readonly<Record<string, () => KeyDrawing>> = Object.freeze({
  // HKDF-SHA256 with a salt of 32 zero bytes, as Passhold draws its records key.
  [PASSHOLD]: () => ({ salt: new Uint8Array(32), info: 'passhold:v1:records' }),
});

/** The products an emergency contact may be given, sorted. */
export const EMERGENCY_PRODUCTS: readonly string[] = Object.freeze(Object.keys(EMERGENCY_DRAWINGS).sort());

function assertGeneration(generation: number): void {
  if (!Number.isSafeInteger(generation) || generation < 1) throw new Error('Malformed key generation.');
}

function drawingOf(product: string): KeyDrawing {
  assertProductName(product);
  const drawing = Object.prototype.hasOwnProperty.call(EMERGENCY_DRAWINGS, product) ? EMERGENCY_DRAWINGS[product] : undefined;
  if (!drawing) throw new Error('That product cannot be read by an emergency contact.');
  return drawing();
}

/** AAD of a product's records key, of one generation of its product key, handed from a grantor to their contact. */
export function emergencyReadAad(grantorId: string, contactId: string, product: string, generation: number): Uint8Array {
  assertAccountId(grantorId);
  assertAccountId(contactId);
  assertProductName(product);
  assertGeneration(generation);
  if (grantorId === contactId) throw new Error('A contact is someone else.');
  return utf8(`keyrook.emergency-read:v1:${grantorId}:${contactId}:${product}:${generation}`);
}

/** AAD of a grantor's records key as the contact's device keeps it, under the contact's own product key. */
export function emergencyReadHeldAad(contactId: string, grantorId: string, product: string, generation: number): Uint8Array {
  assertAccountId(contactId);
  assertAccountId(grantorId);
  assertProductName(product);
  assertGeneration(generation);
  if (grantorId === contactId) throw new Error('A contact is someone else.');
  return utf8(`keyrook.emergency-read-held:v1:${contactId}:${grantorId}:${product}:${generation}`);
}

/** The records key a product draws from its product key, as raw bytes the caller wipes. */
async function drawRecordsKey(productKey: CryptoKey, product: string): Promise<Uint8Array> {
  const drawing = drawingOf(product);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', productKey));
  try {
    const material = await crypto.subtle.importKey('raw', raw as BufferSource, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: drawing.salt as BufferSource, info: utf8(drawing.info) as BufferSource },
        material,
        256,
      ),
    );
  } finally {
    wipe(raw);
  }
}

const readOnly = (raw: Uint8Array) => crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['decrypt']);

/**
 * The key a product's records are sealed under, drawn from one generation of
 * its product key, sealed from the grantor's contact key to the contact's.
 * The product key itself never leaves.
 */
export async function sealEmergencyReadKey(productKey: CryptoKey, from: EmergencySender, product: string, generation: number): Promise<AuthBox> {
  const aad = emergencyReadAad(from.grantorId, from.contactId, product, generation);
  const raw = await drawRecordsKey(productKey, product);
  try {
    return await sealAuthBox(from.grantor, from.contactKey, raw, EMERGENCY_READ_BOX_INFO, aad);
  } finally {
    wipe(raw);
  }
}

/** A grantor's records key on the contact's device: one that only decrypts, and the box it is kept in there. */
export interface EmergencyReadKey {
  generation: number;
  /** Not extractable, and it only decrypts. */
  key: CryptoKey;
  /** Sealed under the contact's own product key, for `openHeldReadKey` on a later run. */
  held: SealedBox;
}

/**
 * Opens a records key handed over, as from the grantor's pinned contact key,
 * and seals it under the contact's own product key to keep. One for anyone
 * else, from anyone else, for another product or generation, or tampered
 * with, fails as a `DecryptionError`.
 */
export async function openEmergencyReadKey(
  box: AuthBox,
  to: EmergencyRecipient,
  product: string,
  generation: number,
  ownProductKey: CryptoKey,
): Promise<EmergencyReadKey> {
  drawingOf(product);
  const aad = emergencyReadAad(to.grantorId, to.contactId, product, generation);
  const raw = await openAuthBox(to.contact, to.grantorKey, box, EMERGENCY_READ_BOX_INFO, aad);
  try {
    if (raw.length !== 32) throw new DecryptionError('That box does not hold a key.');
    const held = await seal(ownProductKey, raw, emergencyReadHeldAad(to.contactId, to.grantorId, product, generation));
    return { generation, key: await readOnly(raw), held };
  } finally {
    wipe(raw);
  }
}

/** Opens what `openEmergencyReadKey` kept: a key that only decrypts. */
export async function openHeldReadKey(
  ownProductKey: CryptoKey,
  held: SealedBox,
  contactId: string,
  grantorId: string,
  product: string,
  generation: number,
): Promise<CryptoKey> {
  drawingOf(product);
  const raw = await open(ownProductKey, held, emergencyReadHeldAad(contactId, grantorId, product, generation));
  try {
    if (raw.length !== 32) throw new DecryptionError('That is not a records key.');
    return await readOnly(raw);
  } finally {
    wipe(raw);
  }
}
