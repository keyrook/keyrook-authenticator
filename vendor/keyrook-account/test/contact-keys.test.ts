import { describe, expect, it } from 'vitest';
import {
  contactCode,
  DecryptionError,
  emergencyHeldAad,
  exportDataKey,
  generateDataKey,
  newAccountRoot,
  newContactKey,
  newMemberKey,
  newOrgKey,
  openContactKeyWithProduct,
  openContactKeyWithRoot,
  openContactPin,
  openEmergencyKey,
  openHeldEmergencyKey,
  openHeldEmergencyKeyDrawn,
  sealContactKeyToRoot,
  sealContactKeyUnderProduct,
  sealContactPin,
  sealEmergencyBox,
  sealEmergencyKey,
  sealHeldEmergencyKey,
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

describe('a product key handed over', () => {
  it('opens for the contact alone, as from the grantor they pinned, for that product alone', async () => {
    const { minh, lan, hoa, server } = await people();
    const passhold = await generateDataKey();
    const box = await sealEmergencyKey(passhold, sending(minh, lan.publicKey), 'passhold');
    const to = receiving(lan, minh.publicKey);
    expect(await exportDataKey(await openEmergencyKey(box, to, 'passhold'))).toBe(await exportDataKey(passhold));

    // Someone else holding it, or said to be someone else.
    expect(await refused(openEmergencyKey(box, { ...to, contact: hoa }, 'passhold'))).toBe('refused');
    expect(await refused(openEmergencyKey(box, { ...to, contact: hoa, contactId: HOA }, 'passhold'))).toBe('refused');
    // From someone other than the grantor Lan pinned.
    expect(await refused(openEmergencyKey(box, { ...to, grantorKey: hoa.publicKey }, 'passhold'))).toBe('refused');
    expect(await refused(openEmergencyKey(box, { ...to, grantorId: HOA }, 'passhold'))).toBe('refused');
    // Read as another product's key: the grantor chose Passhold alone.
    expect(await refused(openEmergencyKey(box, to, 'authenticator'))).toBe('refused');
  });

  it('cannot be made by a server, with a key of its own under the grantor name', async () => {
    const { minh, lan, server } = await people();
    const forged = await sealEmergencyKey(await generateDataKey(), sending(server, lan.publicKey), 'passhold');
    expect(await refused(openEmergencyKey(forged, receiving(lan, minh.publicKey), 'passhold'))).toBe('refused');
  });

  it('is sealed to the key Minh pinned: one the server swapped in opens for the server, never for Lan', async () => {
    const { minh, lan, server } = await people();
    // Minh skipped the code, and pinned the server's key as Lan's.
    const box = await sealEmergencyKey(await generateDataKey(), sending(minh, server.publicKey), 'passhold');
    expect(await refused(openEmergencyKey(box, receiving(lan, minh.publicKey), 'passhold'))).toBe('refused');
  });

  it('is told apart from every other box between the same two keys', async () => {
    const { minh, lan } = await people();
    const to = receiving(lan, minh.publicKey);
    // A family's emergency box hands over a root, and a family key's box a family key: neither is this.
    const familyBox = await sealEmergencyBox(await newAccountRoot(), { sender: minh, senderId: MINH, recipientKey: lan.publicKey, recipientId: LAN }, 'fam-1');
    expect(await refused(openEmergencyKey(familyBox, to, 'passhold'))).toBe('refused');
    const orgBox = await sealOrgKey(await newOrgKey(), { sender: minh, senderId: MINH, recipientKey: lan.publicKey, recipientId: LAN }, 'fam-1', 1);
    expect(await refused(openEmergencyKey(orgBox, to, 'passhold'))).toBe('refused');
  });

  it('is never between an account and itself', async () => {
    const { minh } = await people();
    await expect(sealEmergencyKey(await generateDataKey(), { grantor: minh, grantorId: MINH, contactKey: minh.publicKey, contactId: MINH }, 'passhold')).rejects.toThrow(
      'A contact is someone else.',
    );
  });
});

describe("a grantor's key kept on the contact's device", () => {
  it('opens under the contact own product key, for that grantor and product, and only reads', async () => {
    const own = await generateDataKey();
    const grantors = await generateDataKey();
    const held = await sealHeldEmergencyKey(own, grantors, LAN, MINH, 'passhold');
    const opened = await openHeldEmergencyKey(own, held, LAN, MINH, 'passhold');

    // It opens what the grantor sealed.
    const record = await seal(grantors, new TextEncoder().encode('a login'));
    expect(new TextDecoder().decode(await open(opened, record))).toBe('a login');
    // And seals nothing, nor leaves the device as bytes.
    expect(opened.usages).toEqual(['decrypt']);
    expect(opened.extractable).toBe(false);

    expect(await refused(openHeldEmergencyKey(own, held, LAN, HOA, 'passhold'))).toBe('refused');
    expect(await refused(openHeldEmergencyKey(own, held, HOA, MINH, 'passhold'))).toBe('refused');
    expect(await refused(openHeldEmergencyKey(own, held, LAN, MINH, 'authenticator'))).toBe('refused');
    expect(await refused(openHeldEmergencyKey(await generateDataKey(), held, LAN, MINH, 'passhold'))).toBe('refused');
  });

  /** As a product draws its records' key from its product key: HKDF-SHA256 to AES-GCM, here with a zero salt. */
  const drawing = { salt: new Uint8Array(32), info: 'passhold:v1:records' };
  async function drawnAsTheProductDoes(productKey: CryptoKey, with_ = drawing): Promise<CryptoKey> {
    const base = await crypto.subtle.importKey('raw', await crypto.subtle.exportKey('raw', productKey), 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: with_.salt as BufferSource, info: new TextEncoder().encode(with_.info) as BufferSource },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  }

  it('opens as the key a product draws from it, and that key only reads too', async () => {
    const own = await generateDataKey();
    const grantors = await generateDataKey();
    const held = await sealHeldEmergencyKey(own, grantors, LAN, MINH, 'passhold');
    const drawn = await openHeldEmergencyKeyDrawn(own, held, LAN, MINH, 'passhold', drawing);

    // It opens what the grantor's product sealed under the key it draws.
    const record = await seal(await drawnAsTheProductDoes(grantors), new TextEncoder().encode('a login'));
    expect(new TextDecoder().decode(await open(drawn, record))).toBe('a login');

    // And seals nothing, nor gives its bytes or the product key's away.
    expect(drawn.usages).toEqual(['decrypt']);
    expect(drawn.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', drawn)).rejects.toThrow();
    await expect(seal(drawn, new TextEncoder().encode('a login Minh never wrote'))).rejects.toThrow();
    await expect(crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: new Uint8Array(0) }, drawn, { name: 'AES-GCM', length: 256 }, false, ['encrypt'])).rejects.toThrow();
  });

  it('opens nothing drawn another way, nothing sealed straight under the product key, and only for that grantor and product', async () => {
    const own = await generateDataKey();
    const grantors = await generateDataKey();
    const held = await sealHeldEmergencyKey(own, grantors, LAN, MINH, 'passhold');
    const record = await seal(await drawnAsTheProductDoes(grantors), new TextEncoder().encode('a login'));

    const otherInfo = await openHeldEmergencyKeyDrawn(own, held, LAN, MINH, 'passhold', { ...drawing, info: 'passhold:v1:wallet' });
    const otherSalt = await openHeldEmergencyKeyDrawn(own, held, LAN, MINH, 'passhold', { ...drawing, salt: new Uint8Array(32).fill(1) });
    expect(await refused(open(otherInfo, record))).toBe('refused');
    expect(await refused(open(otherSalt, record))).toBe('refused');
    // The key itself and the key drawn from it are two keys: neither opens the other's.
    expect(await refused(open(await openHeldEmergencyKey(own, held, LAN, MINH, 'passhold'), record))).toBe('refused');
    const straight = await seal(grantors, new TextEncoder().encode('a code'));
    expect(await refused(open(await openHeldEmergencyKeyDrawn(own, held, LAN, MINH, 'passhold', drawing), straight))).toBe('refused');

    expect(await refused(openHeldEmergencyKeyDrawn(own, held, LAN, HOA, 'passhold', drawing))).toBe('refused');
    expect(await refused(openHeldEmergencyKeyDrawn(own, held, HOA, MINH, 'passhold', drawing))).toBe('refused');
    expect(await refused(openHeldEmergencyKeyDrawn(own, held, LAN, MINH, 'authenticator', drawing))).toBe('refused');
    expect(await refused(openHeldEmergencyKeyDrawn(await generateDataKey(), held, LAN, MINH, 'passhold', drawing))).toBe('refused');
  });

  it('opens nothing kept there that is not a product key, either way', async () => {
    const own = await generateDataKey();
    for (const length of [16, 31, 33, 64]) {
      const held = await seal(own, new Uint8Array(length).fill(7), emergencyHeldAad(LAN, MINH, 'passhold'));
      expect(await refused(openHeldEmergencyKey(own, held, LAN, MINH, 'passhold')), `${length}`).toBe('refused');
      expect(await refused(openHeldEmergencyKeyDrawn(own, held, LAN, MINH, 'passhold', drawing)), `${length}`).toBe('refused');
    }
  });
});
