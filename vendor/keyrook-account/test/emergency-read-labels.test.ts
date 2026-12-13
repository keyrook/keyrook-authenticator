import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { openJson } from '../src/crypto/aead.js';
import { CURVE, publicPointOf } from '../src/crypto/ecdh.js';
import { DecryptionError, fromBase64, importDataKey, openEmergencyKey, openEmergencyReadKey, openHeldReadKey, type ContactKey } from '../src/index.js';

/**
 * The labels of a records key handed to an emergency contact: the HKDF info
 * `keyrook:v1:emergency-read-box`, the AAD
 * `keyrook.emergency-read:v1:<grantor>:<contact>:<product>:<generation>`, and,
 * as the contact's device keeps it under its own product key,
 * `keyrook.emergency-read-held:v1:<contact>:<grantor>:<product>:<generation>`;
 * with Passhold's records key drawn by HKDF-SHA256, a salt of 32 zero bytes
 * and the info `passhold:v1:records`. These fixtures were made once and are
 * never regenerated: a key one copy of this package handed over must keep
 * opening on a device or page that copied another.
 *
 * A failure here means a label, a parameter or a format changed. Put it back.
 * A new format is a new label beside the old one, never a replacement for it.
 */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/emergency-read-labels.json', import.meta.url), 'utf8'));
const { GRANTOR_ID, CONTACT_ID, PRODUCT, GENERATION } = fixture.inputs;
const OTHER = '00000000-0000-4000-8000-000000000000';

async function pair(pkcs8: string): Promise<ContactKey> {
  const privateKey = await crypto.subtle.importKey('pkcs8', fromBase64(pkcs8) as BufferSource, CURVE, true, ['deriveBits']);
  return { privateKey, publicKey: await publicPointOf(privateKey) };
}

const recipient = async () => ({
  contact: await pair(fixture.inputs.CONTACT_CONTACT_PKCS8),
  contactId: CONTACT_ID,
  grantorKey: fixture.publicKeys.grantorContact,
  grantorId: GRANTOR_ID,
});
const contactProductKey = () => importDataKey(fixture.inputs.CONTACT_PRODUCT_KEY);

describe('a records key handed to an emergency contact', () => {
  it('opens from the grantor, and reads what Passhold sealed under its records key (keyrook:v1:emergency-read-box, keyrook.emergency-read:v1)', async () => {
    const { key } = await openEmergencyReadKey(fixture.readBox, await recipient(), PRODUCT, GENERATION, await contactProductKey());
    expect(await openJson(key, fixture.sample)).toEqual({ name: 'Bank', password: 'read by whoever is named' });
  });

  it('opens as the contact device kept it (keyrook.emergency-read-held:v1)', async () => {
    const key = await openHeldReadKey(await contactProductKey(), fixture.held, CONTACT_ID, GRANTOR_ID, PRODUCT, GENERATION);
    expect(await openJson(key, fixture.sample)).toEqual({ name: 'Bank', password: 'read by whoever is named' });
  });

  it('opens for no other grantor, contact, generation, or as a product key box', async () => {
    const to = await recipient();
    const own = await contactProductKey();
    await expect(openEmergencyReadKey(fixture.readBox, { ...to, grantorId: OTHER }, PRODUCT, GENERATION, own)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openEmergencyReadKey(fixture.readBox, { ...to, contactId: OTHER }, PRODUCT, GENERATION, own)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openEmergencyReadKey(fixture.readBox, to, PRODUCT, GENERATION + 1, own)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openEmergencyKey(fixture.readBox, to, PRODUCT)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openHeldReadKey(own, fixture.held, CONTACT_ID, GRANTOR_ID, PRODUCT, GENERATION - 1)).rejects.toBeInstanceOf(DecryptionError);
  });
});
