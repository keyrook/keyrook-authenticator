import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CURVE, publicPointOf } from '../src/crypto/ecdh.js';
import { DecryptionError, fromBase64, newContactKey, openEmergencyGrant, type ContactKey } from '../src/index.js';

/**
 * The labels of a grantor's sealed emergency grant choice (docs/emergency.md):
 * the HKDF info `keyrook:v1:emergency-grant` and the AAD
 * `keyrook.emergency-grant:v1:<grantor>:<grant>` — frozen before anything is
 * stored under them anywhere but a test. These fixtures were made once and are
 * never regenerated: a grant choice one copy of this package sealed must keep
 * opening on a device or page that copied another.
 *
 * A failure here means a label, a parameter or a format changed. Put it back.
 * A new format is a new label beside the old one, never a replacement for it.
 */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/emergency-grant-labels.json', import.meta.url), 'utf8'));
const { GRANTOR_ID, CONTACT_ID, GRANT_ID, CONTACT_EMAIL, GRANTOR_CONTACT_PKCS8, CONTACT_PUBLIC_KEY } = fixture.inputs;
const OTHER = '00000000-0000-4000-8000-000000000000';

async function grantorContact(): Promise<ContactKey> {
  const privateKey = await crypto.subtle.importKey('pkcs8', fromBase64(GRANTOR_CONTACT_PKCS8) as BufferSource, CURVE, true, ['deriveBits']);
  return { privateKey, publicKey: await publicPointOf(privateKey) };
}

describe('a grantor’s sealed emergency grant choice', () => {
  it('opens before confirmation under the grantor’s contact key (keyrook:v1:emergency-grant, keyrook.emergency-grant:v1)', async () => {
    expect(await openEmergencyGrant(await grantorContact(), fixture.namedBox, GRANTOR_ID, GRANT_ID)).toEqual({
      contactEmail: CONTACT_EMAIL,
      contactId: null,
      contactKey: null,
      products: ['passhold'],
    });
  });

  it('opens after confirmation with contact id and key locked in', async () => {
    expect(await openEmergencyGrant(await grantorContact(), fixture.confirmedBox, GRANTOR_ID, GRANT_ID)).toEqual({
      contactEmail: CONTACT_EMAIL,
      contactId: CONTACT_ID,
      contactKey: CONTACT_PUBLIC_KEY,
      products: ['authenticator', 'passhold'],
    });
  });

  it('opens for no other grantor, grant or contact key', async () => {
    const contact = await grantorContact();
    await expect(openEmergencyGrant(contact, fixture.confirmedBox, OTHER, GRANT_ID)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openEmergencyGrant(contact, fixture.confirmedBox, GRANTOR_ID, OTHER)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openEmergencyGrant(await newContactKey(), fixture.confirmedBox, GRANTOR_ID, GRANT_ID)).rejects.toBeInstanceOf(DecryptionError);
  });
});
