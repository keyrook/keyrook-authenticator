import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DecryptionError, exportDataKey, importDataKey, LINK_CODE_KIND, linkIdOf, openLinkCode, openLinkKey } from '../src/index.js';

/**
 * The labels of a link between two products (docs/link.md, Keys):
 * `keyrook.link-key:v1:<account>:<link>:<product>`, what the link key is
 * sealed to under each product's key, and
 * `keyrook.link-record:v1:<account>:<link>:<id>:<rev>` and
 * `keyrook.link-tombstone:v1:` with the same fields, a record and its
 * deletion; with the link's id, its two products' names in order joined by
 * `+`, and a code's kind, `link.code` — frozen on 15 November 2026, before
 * anything is stored under them anywhere but a test. These fixtures were made
 * once, by the code at keyrook-account c7fd1dd, and are never regenerated:
 * Keyrook Authenticator and Passhold each copy this package, and a code one
 * wrote must open in the other.
 *
 * A failure here means a label, a parameter or a format changed. Put it back.
 * A new format is a new label beside the old one, never a replacement for it.
 */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/link-labels.json', import.meta.url), 'utf8'));
const { ACCOUNT_ID, LINK, RECORD_ID, REV, UPDATED_AT, CODE } = fixture.inputs;
const OTHER = '00000000-0000-4000-8000-000000000000';
const productKey = (product: 'authenticator' | 'passhold') => importDataKey(product === 'authenticator' ? fixture.inputs.AUTHENTICATOR_KEY : fixture.inputs.PASSHOLD_KEY);
const opened = async (product: 'authenticator' | 'passhold', accountId = ACCOUNT_ID) => ({
  link: LINK,
  accountId,
  product,
  key: await openLinkKey(fixture.boxes[product], await productKey(product), ACCOUNT_ID, LINK, product),
});

describe('a link', () => {
  it('is named by its two products, in order, whichever names it', () => {
    expect(linkIdOf('passhold', 'authenticator')).toBe(LINK);
    expect(linkIdOf('authenticator', 'passhold')).toBe(LINK);
  });

  it('has its key open from each product’s box (keyrook.link-key:v1)', async () => {
    for (const product of ['authenticator', 'passhold'] as const) {
      expect(await exportDataKey((await opened(product)).key), product).toBe(fixture.inputs.LINK_KEY);
    }
  });

  it('has neither box open for the other product, another account or another link', async () => {
    await expect(openLinkKey(fixture.boxes.authenticator, await productKey('authenticator'), ACCOUNT_ID, LINK, 'passhold')).rejects.toBeInstanceOf(DecryptionError);
    await expect(openLinkKey(fixture.boxes.passhold, await productKey('passhold'), OTHER, LINK, 'passhold')).rejects.toBeInstanceOf(DecryptionError);
    await expect(openLinkKey(fixture.boxes.passhold, await productKey('passhold'), ACCOUNT_ID, linkIdOf('passhold', 'console'), 'passhold')).rejects.toBeInstanceOf(DecryptionError);
  });
});

describe('a link’s records', () => {
  it('open on the other side as the side that wrote them sealed them (keyrook.link-record:v1)', async () => {
    expect(fixture.record.kind).toBe(LINK_CODE_KIND);
    const record = await openLinkCode(await opened('passhold'), fixture.record);
    expect(record).toMatchObject({ id: RECORD_ID, rev: REV, deleted: false, updatedAt: UPDATED_AT, value: CODE });
  });

  it('open as a deletion only under the deletion’s own label (keyrook.link-tombstone:v1)', async () => {
    expect(await openLinkCode(await opened('passhold'), fixture.tombstone)).toMatchObject({ id: RECORD_ID, rev: REV + 1, deleted: true, value: null });
    await expect(openLinkCode(await opened('passhold'), { ...fixture.tombstone, deleted: false })).rejects.toBeInstanceOf(DecryptionError);
    await expect(openLinkCode(await opened('passhold'), { ...fixture.record, deleted: true })).rejects.toBeInstanceOf(DecryptionError);
  });

  it('open at no other revision, id or account', async () => {
    const open = await opened('passhold');
    await expect(openLinkCode(open, { ...fixture.record, rev: REV + 1 })).rejects.toBeInstanceOf(DecryptionError);
    await expect(openLinkCode(open, { ...fixture.record, id: OTHER })).rejects.toBeInstanceOf(DecryptionError);
    await expect(openLinkCode({ ...open, accountId: OTHER }, fixture.record)).rejects.toBeInstanceOf(DecryptionError);
  });
});
