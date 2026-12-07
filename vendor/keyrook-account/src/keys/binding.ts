/**
 * The root's word for a key: a statement only the account's root can make,
 * naming a product's key, a family member key or the contact key, so a device
 * that opens one from a box sealed to the root can tell a key the account
 * made from one anyone sealed to the root's public half.
 *
 * A box proves no sender: anyone, the server included, can seal to a public
 * half. And a pin sealed under the key it names proves nothing a server that
 * chose the key could not seal as well. A binding is a MAC under a key only
 * the root's private half derives, so whoever holds no root makes none.
 *
 * Each statement names the account, the kind and its subject, the root it was
 * made under, the key's generation, the key, and the key it replaced: so a
 * binding moved to another account, product, family, root, generation or
 * place in the chain checks nowhere else.
 */
import { importPublicPoint, publicPointOf, transcript } from '../crypto/ecdh.js';
import { fromBase64, toBase64, utf8 } from '../util/bytes.js';
import { assertAccountId, assertProductName, deriveProductKeyCheck } from './product.js';
import type { AccountRoot } from './root.js';

/** HKDF info: the key every binding is made under, from the root alone. */
export const ROOT_BINDING_INFO = 'keyrook:v1:root-binding';
/** The first field of every binding's transcript. Its second is the kind. */
export const ROOT_BINDING_STATEMENT = 'keyrook.root-binding:v1';

export type BindingKind = 'product' | 'member' | 'contact';

const KINDS: readonly BindingKind[] = ['product', 'member', 'contact'];
/** A SHA-256 digest or an HMAC-SHA-256 tag in standard base64 with padding. */
const DIGEST = /^[A-Za-z0-9+/]{43}=$/;
/** A generation as the statement writes it: the decimal of a safe integer, one or more, nothing else. */
const CANONICAL_GENERATION = /^[1-9][0-9]*$/;

/**
 * What the root says of one key. `value` and `previous` are what the
 * transcript carries: for a product, the digest of the key's check
 * (`productKeyDigest`); for a member or the contact key, its public half.
 */
export interface BindingStatement {
  kind: BindingKind;
  accountId: string;
  /** The product's name, the family's id, or nothing for the contact key. */
  subject: string;
  generation: number | string;
  value: string;
  /** The key this one replaced, in the same form as `value`, or `''` for one that replaced none. */
  previous: string;
}

/** A binding as it travels: the statement's own fields beside the tag, under the root the receiver holds. */
export interface KeyBinding {
  generation: number;
  value: string;
  previous: string;
  tag: string;
}

function canonicalBase64(text: string, bytes: number): boolean {
  let raw: Uint8Array;
  try {
    raw = fromBase64(text);
  } catch {
    return false;
  }
  return raw.length === bytes && toBase64(raw) === text;
}

/** The generation as the statement writes it. Anything but the one spelling of a positive safe integer is refused. */
export function bindingGeneration(generation: number | string): string {
  if (typeof generation === 'number') {
    if (!Number.isSafeInteger(generation) || generation < 1) throw new Error('Malformed key generation.');
    return String(generation);
  }
  if (typeof generation !== 'string' || !CANONICAL_GENERATION.test(generation) || !Number.isSafeInteger(Number(generation))) {
    throw new Error('Malformed key generation.');
  }
  return generation;
}

async function assertValue(kind: BindingKind, value: string): Promise<void> {
  if (kind === 'product') {
    if (!DIGEST.test(value) || !canonicalBase64(value, 32)) throw new Error('Malformed binding.');
    return;
  }
  // A public half as `publicPointOf` writes it: the one spelling of a point on the curve.
  if (!canonicalBase64(value, 65) || !(await importPublicPoint(value))) throw new Error('Malformed binding.');
}

/**
 * The bytes a binding's tag is over, each field behind its length. A field
 * that could be read two ways is refused before anything is made or checked.
 */
export async function bindingTranscript(statement: BindingStatement, root: string): Promise<Uint8Array> {
  const { kind, accountId, subject, value, previous } = statement;
  if (!KINDS.includes(kind)) throw new Error('Malformed binding.');
  assertAccountId(accountId);
  if (kind === 'product') assertProductName(subject);
  else if (kind === 'member') assertAccountId(subject);
  else if (subject !== '') throw new Error('Malformed binding.');
  if (!canonicalBase64(root, 65) || !(await importPublicPoint(root))) throw new Error('Malformed account key.');
  await assertValue(kind, value);
  if (previous !== '') await assertValue(kind, previous);
  if (previous === value) throw new Error('Malformed binding.');
  return transcript(ROOT_BINDING_STATEMENT, kind, accountId, subject, root, bindingGeneration(statement.generation), value, previous);
}

/**
 * The key bindings are made under: ECDH of the root with itself, through
 * HKDF under a label of its own, as the root check and the page's pin key
 * are. Only the root's holder computes it, and the root check, another HKDF
 * output of the same secret, says nothing of it.
 */
async function bindingKey(root: AccountRoot, publicKey: string): Promise<CryptoKey> {
  const point = await importPublicPoint(publicKey);
  if (!point) throw new Error('Malformed account key.');
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: point }, root.privateKey, 256);
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0) as BufferSource, info: utf8(ROOT_BINDING_INFO) as BufferSource },
    material,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign', 'verify'],
  );
}

/**
 * The root's public half from its private half, never from what a server or
 * a caller says it is: a statement names the root that made it.
 */
function rootOf(root: AccountRoot): Promise<string> {
  return publicPointOf(root.privateKey);
}

/** Makes the root's word for a key. */
export async function makeBinding(root: AccountRoot, statement: BindingStatement): Promise<string> {
  const publicKey = await rootOf(root);
  const bytes = await bindingTranscript(statement, publicKey);
  const tag = await crypto.subtle.sign('HMAC', await bindingKey(root, publicKey), bytes as BufferSource);
  return toBase64(new Uint8Array(tag));
}

/**
 * Whether the root made this statement. A tag of any other length or in any
 * other spelling of base64 checks nothing; a statement with a field that
 * could be read two ways is refused as one that does not check.
 */
export async function checkBinding(root: AccountRoot, statement: BindingStatement, tag: string): Promise<boolean> {
  if (typeof tag !== 'string' || !DIGEST.test(tag) || !canonicalBase64(tag, 32)) return false;
  const publicKey = await rootOf(root);
  let bytes: Uint8Array;
  try {
    bytes = await bindingTranscript(statement, publicKey);
  } catch {
    return false;
  }
  return crypto.subtle.verify('HMAC', await bindingKey(root, publicKey), fromBase64(tag) as BufferSource, bytes as BufferSource);
}

/**
 * What a product's statement names its key by: SHA-256 over the 32 bytes of
 * the key's check, in standard base64. The check lets a request replace a
 * box, so the statement, which is kept in the clear, carries its digest.
 */
export async function keyCheckDigest(keyCheck: string): Promise<string> {
  if (!canonicalBase64(keyCheck, 32)) throw new Error('Malformed binding.');
  return toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', fromBase64(keyCheck) as BufferSource)));
}

/** What a product's statement names a key by, from the key itself. */
export async function productKeyDigest(product: string, key: CryptoKey): Promise<string> {
  return keyCheckDigest(await deriveProductKeyCheck(product, key));
}
