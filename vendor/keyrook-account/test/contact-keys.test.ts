import { describe, expect, it } from 'vitest';
import {
  contactCode,
  DecryptionError,
  exportDataKey,
  generateDataKey,
  newAccountRoot,
  newContactKey,
  newMemberKey,
  newOrgKey,
  openContactKeyWithProduct,
  openContactKeyWithRoot,
  openContactPin,
  openEmergencyGrant,
  openEmergencyKey,
  openEmergencyReadKey,
  openHeldReadKey,
  sealContactKeyToRoot,
  sealContactKeyUnderProduct,
  sealContactPin,
  sealEmergencyBox,
  sealEmergencyGrant,
  sealEmergencyReadKey,
  EMERGENCY_PRODUCTS,
  emergencyReadHeldAad,
  sealOrgKey,
  type ContactKey,
} from '../src/index.js';
import { open, seal } from '../src/crypto/aead.js';

const MINH = 'acc-minh';
const LAN = 'acc-lan';
const HOA = 'acc-hoa';

const refused = (promise: Promise<unknown>) =>
  promise.then(
    () => 'opened',
    (error: Error) => (error instanceof DecryptionError ? 'refused' : `threw: ${error.message}`),
  );

/** Minh names Lan; Hoa is someone else, and `server` a key a hostile server made up. */
async function people() {
  return { minh: await newContactKey(), lan: await newContactKey(), hoa: await newContactKey(), server: await newContactKey() };
}

const sending = (grantor: ContactKey, contactKey: string) => ({ grantor, grantorId: MINH, contactKey, contactId: LAN });
const receiving = (contact: ContactKey, grantorKey: string) => ({ contact, contactId: LAN, grantorKey, grantorId: MINH });

describe('a contact key', () => {
  it('opens with its owner root, and with the product key it was sealed under, for that account alone', async () => {
    const lan = await newContactKey();
    const root = await newAccountRoot();
    const toRoot = await sealContactKeyToRoot(lan, root.publicKey, LAN);
    expect((await openContactKeyWithRoot(toRoot, root, LAN)).publicKey).toBe(lan.publicKey);
    expect(await refused(openContactKeyWithRoot(toRoot, await newAccountRoot(), LAN))).toBe('refused');
    expect(await refused(openContactKeyWithRoot(toRoot, root, HOA))).toBe('refused');

    const passhold = await generateDataKey();
    const authenticator = await generateDataKey();
    const underPasshold = await sealContactKeyUnderProduct(lan, passhold, LAN, 'passhold');
    expect((await openContactKeyWithProduct(underPasshold, passhold, LAN, 'passhold')).publicKey).toBe(lan.publicKey);
    expect(await refused(openContactKeyWithProduct(underPasshold, authenticator, LAN, 'passhold'))).toBe('refused');
    expect(await refused(openContactKeyWithProduct(underPasshold, passhold, LAN, 'authenticator'))).toBe('refused');
    expect(await refused(openContactKeyWithProduct(underPasshold, passhold, HOA, 'passhold'))).toBe('refused');
    // No product may be called `root`, so no product's box reads as the root's.
    await expect(sealContactKeyUnderProduct(lan, passhold, LAN, 'root')).rejects.toThrow('Not a Keyrook product name.');
  });

  it('is not a member key: a family box sealed to the root does not open as one', async () => {
    const root = await newAccountRoot();
    const member = await newMemberKey();
    const { sealMemberKeyToRoot } = await import('../src/index.js');
    const memberBox = await sealMemberKeyToRoot(member, root.publicKey, 'fam-1', LAN);
    expect(await refused(openContactKeyWithRoot(memberBox, root, LAN))).toBe('refused');
  });
});

describe('the contact code', () => {
  it('is the same on both screens, and differs when a server swaps either key', async () => {
    const { minh, lan, server } = await people();
    const onMinhs = await contactCode({ accountId: MINH, contactKey: minh.publicKey }, { accountId: LAN, contactKey: lan.publicKey });
    const onLans = await contactCode({ accountId: LAN, contactKey: lan.publicKey }, { accountId: MINH, contactKey: minh.publicKey });
    expect(onMinhs).toBe(onLans);
    expect(onMinhs).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);

    // The server gave Minh its own key under Lan's name, or Lan its own under Minh's.
    expect(await contactCode({ accountId: MINH, contactKey: minh.publicKey }, { accountId: LAN, contactKey: server.publicKey })).not.toBe(onMinhs);
    expect(await contactCode({ accountId: LAN, contactKey: lan.publicKey }, { accountId: MINH, contactKey: server.publicKey })).not.toBe(onMinhs);
    // The same two keys under other names.
    expect(await contactCode({ accountId: HOA, contactKey: minh.publicKey }, { accountId: LAN, contactKey: lan.publicKey })).not.toBe(onMinhs);
  });

  it('is never made with oneself, nor from something that is not a key', async () => {
    const { minh } = await people();
    await expect(contactCode({ accountId: MINH, contactKey: minh.publicKey }, { accountId: MINH, contactKey: minh.publicKey })).rejects.toThrow('A contact is someone else.');
    await expect(contactCode({ accountId: MINH, contactKey: minh.publicKey }, { accountId: LAN, contactKey: 'AAAA' })).rejects.toThrow('Malformed contact key.');
  });
});

describe('a contact pin', () => {
  it('opens for its owner, that contact and that product alone', async () => {
    const { lan } = await people();
    const passhold = await generateDataKey();
    const pin = await sealContactPin(passhold, { contactKey: lan.publicKey, compared: true }, MINH, LAN, 'passhold');
    expect(await openContactPin(passhold, pin, MINH, LAN, 'passhold')).toEqual({ contactKey: lan.publicKey, compared: true });
    expect(await refused(openContactPin(passhold, pin, MINH, HOA, 'passhold'))).toBe('refused');
    expect(await refused(openContactPin(passhold, pin, HOA, LAN, 'passhold'))).toBe('refused');
    expect(await refused(openContactPin(passhold, pin, MINH, LAN, 'authenticator'))).toBe('refused');
    expect(await refused(openContactPin(await generateDataKey(), pin, MINH, LAN, 'passhold'))).toBe('refused');
  });
});

/** As Passhold draws the key its records are sealed under from its product key. */
async function recordsKeyOf(productKey: CryptoKey): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', await crypto.subtle.exportKey('raw', productKey), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: new TextEncoder().encode('passhold:v1:records') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

const text = (value: string) => new TextEncoder().encode(value);

describe('a records key handed over', () => {
  it('is offered for Passhold alone: Authenticator seals its records under its product key itself', async () => {
    expect(EMERGENCY_PRODUCTS).toEqual(['passhold']);
    const { minh, lan } = await people();
    await expect(sealEmergencyReadKey(await generateDataKey(), sending(minh, lan.publicKey), 'authenticator', 1)).rejects.toThrow(
      'That product cannot be read by an emergency contact.',
    );
  });

  it('opens what Passhold sealed under its records key, for the contact alone, from the grantor they pinned, for that product and generation alone', async () => {
    const { minh, lan, hoa } = await people();
    const passhold = await generateDataKey();
    const own = await generateDataKey();
    const box = await sealEmergencyReadKey(passhold, sending(minh, lan.publicKey), 'passhold', 3);
    const to = receiving(lan, minh.publicKey);
    const opened = await openEmergencyReadKey(box, to, 'passhold', 3, own);
    expect(opened.generation).toBe(3);
    const record = await seal(await recordsKeyOf(passhold), text('a login'));
    expect(new TextDecoder().decode(await open(opened.key, record))).toBe('a login');

    expect(await refused(openEmergencyReadKey(box, { ...to, contact: hoa }, 'passhold', 3, own))).toBe('refused');
    expect(await refused(openEmergencyReadKey(box, { ...to, contact: hoa, contactId: HOA }, 'passhold', 3, own))).toBe('refused');
    expect(await refused(openEmergencyReadKey(box, { ...to, grantorKey: hoa.publicKey }, 'passhold', 3, own))).toBe('refused');
    expect(await refused(openEmergencyReadKey(box, { ...to, grantorId: HOA }, 'passhold', 3, own))).toBe('refused');
    // A server that moves a box to another generation's place opens nothing.
    for (const generation of [2, 4]) expect(await refused(openEmergencyReadKey(box, to, 'passhold', generation, own))).toBe('refused');
  });

  it('gives the contact nothing that opens what the grantor seals under the product key itself', async () => {
    const { minh, lan, hoa } = await people();
    const passhold = await generateDataKey();
    const box = await sealEmergencyReadKey(passhold, sending(minh, lan.publicKey), 'passhold', 1);
    const { key } = await openEmergencyReadKey(box, receiving(lan, minh.publicKey), 'passhold', 1, await generateDataKey());

    // The grantor's contact key: with it, every box a third person sealed to the grantor would open.
    const contactBox = await sealContactKeyUnderProduct(minh, passhold, MINH, 'passhold');
    expect(await refused(openContactKeyWithProduct(contactBox, key, MINH, 'passhold'))).toBe('refused');
    // The grantor's pins.
    const pin = await sealContactPin(passhold, { contactKey: hoa.publicKey, compared: true }, MINH, HOA, 'passhold');
    expect(await refused(openContactPin(key, pin, MINH, HOA, 'passhold'))).toBe('refused');
    // Anything else sealed under the product key, such as a family's or a link's key.
    expect(await refused(open(key, await seal(passhold, text('a member key'))))).toBe('refused');
    // Nor is it the product key, in any form.
    expect(key.usages).toEqual(['decrypt']);
    expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
    await expect(seal(key, text('a login Minh never wrote'))).rejects.toThrow();
  });

  it('cannot be made by a server, with a key of its own under the grantor name', async () => {
    const { minh, lan, server } = await people();
    const forged = await sealEmergencyReadKey(await generateDataKey(), sending(server, lan.publicKey), 'passhold', 1);
    expect(await refused(openEmergencyReadKey(forged, receiving(lan, minh.publicKey), 'passhold', 1, await generateDataKey()))).toBe('refused');
  });

  it('is sealed to the key Minh pinned: one the server swapped in opens for the server, never for Lan', async () => {
    const { minh, lan, server } = await people();
    const box = await sealEmergencyReadKey(await generateDataKey(), sending(minh, server.publicKey), 'passhold', 1);
    expect(await refused(openEmergencyReadKey(box, receiving(lan, minh.publicKey), 'passhold', 1, await generateDataKey()))).toBe('refused');
  });

  it('is told apart from every other box between the same two keys, the product key boxes of older copies included', async () => {
    const { minh, lan } = await people();
    const to = receiving(lan, minh.publicKey);
    const own = await generateDataKey();
    const familyBox = await sealEmergencyBox(await newAccountRoot(), { sender: minh, senderId: MINH, recipientKey: lan.publicKey, recipientId: LAN }, 'fam-1');
    expect(await refused(openEmergencyReadKey(familyBox, to, 'passhold', 1, own))).toBe('refused');
    const orgBox = await sealOrgKey(await newOrgKey(), { sender: minh, senderId: MINH, recipientKey: lan.publicKey, recipientId: LAN }, 'fam-1', 1);
    expect(await refused(openEmergencyReadKey(orgBox, to, 'passhold', 1, own))).toBe('refused');
    // A records key's box is not a product key's, and the other way about.
    const readBox = await sealEmergencyReadKey(await generateDataKey(), sending(minh, lan.publicKey), 'passhold', 1);
    expect(await refused(openEmergencyKey(readBox, to, 'passhold'))).toBe('refused');
  });

  it('is never between an account and itself', async () => {
    const { minh } = await people();
    await expect(
      sealEmergencyReadKey(await generateDataKey(), { grantor: minh, grantorId: MINH, contactKey: minh.publicKey, contactId: MINH }, 'passhold', 1),
    ).rejects.toThrow('A contact is someone else.');
  });
});

describe("a grantor's records key kept on the contact's device", () => {
  it('opens under the contact own product key, for that grantor, product and generation, and only reads', async () => {
    const { minh, lan } = await people();
    const own = await generateDataKey();
    const passhold = await generateDataKey();
    const box = await sealEmergencyReadKey(passhold, sending(minh, lan.publicKey), 'passhold', 2);
    const { held } = await openEmergencyReadKey(box, receiving(lan, minh.publicKey), 'passhold', 2, own);
    const kept = await openHeldReadKey(own, held, LAN, MINH, 'passhold', 2);
    const record = await seal(await recordsKeyOf(passhold), text('a login'));
    expect(new TextDecoder().decode(await open(kept, record))).toBe('a login');
    expect(kept.usages).toEqual(['decrypt']);
    expect(kept.extractable).toBe(false);

    expect(await refused(openHeldReadKey(own, held, LAN, HOA, 'passhold', 2))).toBe('refused');
    expect(await refused(openHeldReadKey(own, held, HOA, MINH, 'passhold', 2))).toBe('refused');
    expect(await refused(openHeldReadKey(own, held, LAN, MINH, 'passhold', 1))).toBe('refused');
    expect(await refused(openHeldReadKey(await generateDataKey(), held, LAN, MINH, 'passhold', 2))).toBe('refused');
  });

  it('opens nothing kept there that is not a key', async () => {
    const own = await generateDataKey();
    for (const length of [16, 31, 33, 64]) {
      const held = await seal(own, new Uint8Array(length).fill(7), emergencyReadHeldAad(LAN, MINH, 'passhold', 1));
      expect(await refused(openHeldReadKey(own, held, LAN, MINH, 'passhold', 1)), `${length}`).toBe('refused');
    }
  });
});

describe("the grantor's sealed emergency grant choice", () => {
  const GRANT_1 = 'grant-1';
  const GRANT_2 = 'grant-2';

  it('opens for the grantor, that grant and that contact key alone, both before and after confirming the contact', async () => {
    const { minh, lan, hoa } = await people();
    // Named, before acceptance / comparison.
    const named = await sealEmergencyGrant(
      minh,
      { contactEmail: '  Lan@Example.com ', contactId: null, contactKey: null, products: ['passhold', 'authenticator', 'passhold'] },
      MINH,
      GRANT_1,
    );
    expect(await openEmergencyGrant(minh, named, MINH, GRANT_1)).toEqual({
      contactEmail: 'lan@example.com',
      contactId: null,
      contactKey: null,
      products: ['authenticator', 'passhold'],
    });

    // Confirmed, with contact id and contact public key locked in.
    const confirmed = await sealEmergencyGrant(
      minh,
      { contactEmail: 'lan@example.com', contactId: LAN, contactKey: lan.publicKey, products: ['passhold'] },
      MINH,
      GRANT_1,
    );
    expect(await openEmergencyGrant(minh, confirmed, MINH, GRANT_1)).toEqual({
      contactEmail: 'lan@example.com',
      contactId: LAN,
      contactKey: lan.publicKey,
      products: ['passhold'],
    });

    // Wrong grant id, wrong grantor id, or another contact key.
    expect(await refused(openEmergencyGrant(minh, confirmed, MINH, GRANT_2))).toBe('refused');
    expect(await refused(openEmergencyGrant(minh, confirmed, HOA, GRANT_1))).toBe('refused');
    expect(await refused(openEmergencyGrant(lan, confirmed, MINH, GRANT_1))).toBe('refused');
    expect(await refused(openEmergencyGrant(hoa, confirmed, MINH, GRANT_1))).toBe('refused');

    // Derives the sealing key from privateKey alone, ignoring a spoofed publicKey field on ContactKey.
    expect(await openEmergencyGrant({ privateKey: minh.privateKey, publicKey: hoa.publicKey }, confirmed, MINH, GRANT_1)).toEqual({
      contactEmail: 'lan@example.com',
      contactId: LAN,
      contactKey: lan.publicKey,
      products: ['passhold'],
    });
  });

  it('refuses malformed choices, half-bound contacts, self-contact, empty or invalid products, and other boxes', async () => {
    const { minh, lan } = await people();
    // Half-bound contactId / contactKey.
    await expect(
      sealEmergencyGrant(minh, { contactEmail: 'lan@example.com', contactId: LAN, contactKey: null, products: ['passhold'] }, MINH, GRANT_1),
    ).rejects.toThrow('Malformed emergency grant.');
    await expect(
      sealEmergencyGrant(minh, { contactEmail: 'lan@example.com', contactId: null, contactKey: lan.publicKey, products: ['passhold'] }, MINH, GRANT_1),
    ).rejects.toThrow('Malformed emergency grant.');
    // Self-contact.
    await expect(
      sealEmergencyGrant(minh, { contactEmail: 'minh@example.com', contactId: MINH, contactKey: minh.publicKey, products: ['passhold'] }, MINH, GRANT_1),
    ).rejects.toThrow('A contact is someone else.');
    // Bad contact public key.
    await expect(
      sealEmergencyGrant(minh, { contactEmail: 'lan@example.com', contactId: LAN, contactKey: 'AAAA', products: ['passhold'] }, MINH, GRANT_1),
    ).rejects.toThrow('Malformed contact key.');
    // Empty products or invalid product names.
    await expect(
      sealEmergencyGrant(minh, { contactEmail: 'lan@example.com', contactId: null, contactKey: null, products: [] }, MINH, GRANT_1),
    ).rejects.toThrow('Malformed emergency grant.');
    await expect(
      sealEmergencyGrant(minh, { contactEmail: 'lan@example.com', contactId: null, contactKey: null, products: ['root'] }, MINH, GRANT_1),
    ).rejects.toThrow('Not a Keyrook product name.');
    await expect(
      sealEmergencyGrant(minh, { contactEmail: 'lan@example.com', contactId: null, contactKey: null, products: ['NOT A PRODUCT'] }, MINH, GRANT_1),
    ).rejects.toThrow('Not a Keyrook product name.');
    // Bad email or bad grant id.
    await expect(
      sealEmergencyGrant(minh, { contactEmail: 'not-an-email', contactId: null, contactKey: null, products: ['passhold'] }, MINH, GRANT_1),
    ).rejects.toThrow('Malformed emergency grant.');
    await expect(
      sealEmergencyGrant(minh, { contactEmail: 'lan@example.com', contactId: null, contactKey: null, products: ['passhold'] }, MINH, 'bad/id'),
    ).rejects.toThrow('Malformed emergency grant id.');
    // Domain separation: a contact pin or contact key box never opens as a grant choice.
    const passhold = await generateDataKey();
    const pin = await sealContactPin(passhold, { contactKey: lan.publicKey, compared: true }, MINH, LAN, 'passhold');
    expect(await refused(openEmergencyGrant(minh, pin, MINH, GRANT_1))).toBe('refused');
  });
});
