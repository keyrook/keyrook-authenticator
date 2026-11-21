import { describe, expect, it } from 'vitest';
import {
  DecryptionError,
  exportDataKey,
  generateDataKey,
  linkIdOf,
  newLinkKey,
  openLinkKey,
  openLinkRecord,
  openLinkTombstone,
  productsOfLink,
  sealLinkKey,
  sealLinkRecord,
  sealLinkTombstone,
} from '../src/index.js';

/**
 * A link's keys (docs/link.md): its id the two products in order, its key
 * sealed under one product's key for that account, link and product alone,
 * and each record and deletion bound to its place and revision.
 */
const LINK = 'authenticator+passhold';

describe('a link id', () => {
  it('is its two products in order, and nothing else reads as one', () => {
    expect(linkIdOf('passhold', 'authenticator')).toBe(LINK);
    expect(productsOfLink(LINK)).toEqual(['authenticator', 'passhold']);
    for (const link of ['passhold+authenticator', 'passhold', 'a+b+c', 'Passhold+authenticator', 'passhold+passhold', '+passhold', 'authenticator+']) {
      expect(productsOfLink(link), link).toBeNull();
    }
    expect(() => linkIdOf('passhold', 'passhold')).toThrow('A link is between two different apps.');
  });
});

describe('a link key under a product’s key', () => {
  it('opens for that account, link and product alone, even under the same key', async () => {
    const productKey = await generateDataKey();
    const key = await newLinkKey();
    const box = await sealLinkKey(key, productKey, 'minh', LINK, 'passhold');
    expect(await exportDataKey(await openLinkKey(box, productKey, 'minh', LINK, 'passhold'))).toBe(await exportDataKey(key));
    for (const [accountId, link, product] of [
      ['lan', LINK, 'passhold'],
      ['minh', LINK, 'authenticator'],
      ['minh', 'authenticator+keyrook-send', 'authenticator'],
    ] as const) {
      await expect(openLinkKey(box, productKey, accountId, link, product), `${accountId} ${link} ${product}`).rejects.toBeInstanceOf(DecryptionError);
    }
    await expect(openLinkKey(box, await generateDataKey(), 'minh', LINK, 'passhold')).rejects.toBeInstanceOf(DecryptionError);
    await expect(sealLinkKey(key, productKey, 'minh', LINK, 'keyrook-send')).rejects.toThrow('That app is not one of this link’s.');
  });
});

describe('a link’s records', () => {
  it('open at their own place and revision, and a deletion never as a record nor the other way', async () => {
    const key = await newLinkKey();
    const place = { accountId: 'minh', link: LINK, id: 'code-1', rev: 3 };
    const record = await sealLinkRecord(key, { secret: 'JBSWY3DPEHPK3PXP' }, place);
    expect(await openLinkRecord(key, record, place)).toEqual({ secret: 'JBSWY3DPEHPK3PXP' });
    for (const at of [{ ...place, rev: 4 }, { ...place, id: 'code-2' }, { ...place, accountId: 'lan' }]) {
      await expect(openLinkRecord(key, record, at), JSON.stringify(at)).rejects.toBeInstanceOf(DecryptionError);
    }
    const gone = await sealLinkTombstone(key, place);
    await openLinkTombstone(key, gone, place);
    await expect(openLinkTombstone(key, record, place)).rejects.toBeInstanceOf(DecryptionError);
    await expect(openLinkRecord(key, gone, place)).rejects.toBeInstanceOf(DecryptionError);
  });
});
