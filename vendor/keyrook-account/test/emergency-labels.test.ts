import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CURVE, publicPointOf } from '../src/crypto/ecdh.js';
import {
  contactCode,
  DecryptionError,
  fromBase64,
  importDataKey,
  openContactKeyWithProduct,
  openContactKeyWithRoot,
  openContactPin,
  openEmergencyKey,
  openHeldEmergencyKey,
  openJson,
  type ContactKey,
} from '../src/index.js';

/**
 * The labels of emergency access between any two accounts
 * (docs/emergency.md, Keys): the HKDF infos and transcript field
 * `keyrook:v1:contact-root-box`, `keyrook:v1:contact-confirm` and
 * `keyrook:v1:emergency-key-box`, and the inputs
 * `keyrook.contact-key:v1:<account>:root|<product>`,
 * `keyrook.contact-pin:v1:<account>:<contact>:<product>`,
 * `keyrook.emergency-key:v1:<grantor>:<contact>:<product>` and
 * `keyrook.emergency-held:v1:<contact>:<grantor>:<product>` — frozen on
 * 15 November 2026, before anything is stored under them anywhere but a test.
 * These fixtures were made once, by the code at keyrook-account c7fd1dd, and
 * are never regenerated: a contact key, a pin or a handed-over key that one
 * copy of this package sealed must keep opening on a device that copied
 * another, or someone named loses what they were given on the day it counts.
 *
 * A failure here means a label, a parameter or a format changed. Put it back.
 * A new format is a new label beside the old one, never a replacement for it.
 */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/emergency-labels.json', import.meta.url), 'utf8'));
const { GRANTOR_ID, CONTACT_ID, PRODUCT } = fixture.inputs;
const keys = fixture.publicKeys;
const OTHER = '00000000-0000-4000-8000-000000000000';

async function pair(pkcs8: string): Promise<ContactKey> {
  const privateKey = await crypto.subtle.importKey('pkcs8', fromBase64(pkcs8) as BufferSource, CURVE, true, ['deriveBits']);
  return { privateKey, publicKey: await publicPointOf(privateKey) };
}
const grantorRoot = () => pair(fixture.inputs.GRANTOR_ROOT_PKCS8);
const contact = () => pair(fixture.inputs.CONTACT_CONTACT_PKCS8);
const grantorKey = () => importDataKey(fixture.inputs.GRANTOR_PRODUCT_KEY);
const contactKey = () => importDataKey(fixture.inputs.CONTACT_PRODUCT_KEY);
const recipient = async () => ({ contact: await contact(), contactId: CONTACT_ID, grantorKey: keys.grantorContact, grantorId: GRANTOR_ID });

describe('a contact key', () => {
  it('opens from its box under the root (keyrook:v1:contact-root-box, keyrook.contact-key:v1:<account>:root)', async () => {
    expect((await openContactKeyWithRoot(fixture.contactRootBox, await grantorRoot(), GRANTOR_ID)).publicKey).toBe(keys.grantorContact);
  });

  it('opens from its box under a product’s key (keyrook.contact-key:v1:<account>:<product>)', async () => {
    expect((await openContactKeyWithProduct(fixture.contactProductBox, await grantorKey(), GRANTOR_ID, PRODUCT)).publicKey).toBe(keys.grantorContact);
  });

  it('opens for no other account or product', async () => {
    await expect(openContactKeyWithRoot(fixture.contactRootBox, await grantorRoot(), OTHER)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openContactKeyWithProduct(fixture.contactProductBox, await grantorKey(), GRANTOR_ID, 'authenticator')).rejects.toBeInstanceOf(DecryptionError);
  });
});

describe('the code two people compare', () => {
  it('is made the same way, on either screen (keyrook:v1:contact-confirm)', async () => {
    const grantor = { accountId: GRANTOR_ID, contactKey: keys.grantorContact };
    const named = { accountId: CONTACT_ID, contactKey: keys.contactContact };
    expect(await contactCode(grantor, named)).toBe(fixture.code);
    expect(await contactCode(named, grantor)).toBe(fixture.code);
  });
});

describe('a pin of the other side', () => {
  it('opens under the product’s key it was sealed under (keyrook.contact-pin:v1)', async () => {
    expect(await openContactPin(await contactKey(), fixture.pin, CONTACT_ID, GRANTOR_ID, PRODUCT)).toEqual({ contactKey: keys.grantorContact, compared: true });
  });

  it('opens for no other account, contact or product', async () => {
    const changes: [string, string, string][] = [[OTHER, GRANTOR_ID, PRODUCT], [CONTACT_ID, OTHER, PRODUCT], [CONTACT_ID, GRANTOR_ID, 'authenticator'], [GRANTOR_ID, CONTACT_ID, PRODUCT]];
    for (const [account, other, product] of changes) {
      await expect(openContactPin(await contactKey(), fixture.pin, account, other, product), `${account} ${other} ${product}`).rejects.toBeInstanceOf(DecryptionError);
    }
  });
});

describe('a product’s key handed over', () => {
  it('opens for the contact, as from the grantor, and reads what that key sealed (keyrook:v1:emergency-key-box, keyrook.emergency-key:v1)', async () => {
    const key = await openEmergencyKey(fixture.emergencyKeyBox, await recipient(), PRODUCT);
    expect(await openJson(key, fixture.sample)).toEqual({ name: 'Bank', password: 'kept for whoever is named' });
  });

  it('opens for no other product, and as from nobody else', async () => {
    await expect(openEmergencyKey(fixture.emergencyKeyBox, await recipient(), 'authenticator')).rejects.toBeInstanceOf(DecryptionError);
    await expect(openEmergencyKey(fixture.emergencyKeyBox, { ...(await recipient()), grantorId: OTHER }, PRODUCT)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openEmergencyKey(fixture.emergencyKeyBox, { ...(await recipient()), grantorKey: keys.contactContact }, PRODUCT)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('opens as the contact’s device keeps it, under its own product’s key (keyrook.emergency-held:v1)', async () => {
    const held = await openHeldEmergencyKey(await contactKey(), fixture.heldBox, CONTACT_ID, GRANTOR_ID, PRODUCT);
    expect(await openJson(held, fixture.sample)).toEqual({ name: 'Bank', password: 'kept for whoever is named' });
    await expect(openHeldEmergencyKey(await contactKey(), fixture.heldBox, GRANTOR_ID, CONTACT_ID, PRODUCT)).rejects.toBeInstanceOf(DecryptionError);
  });
});
