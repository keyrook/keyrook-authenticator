import { describe, expect, it } from 'vitest';
import { newMemberKey, ownKeyEvidence, trustedOrgPin, type OrgPin } from '../src/index.js';

/**
 * What a pin says of the person's own member key is said of that key alone,
 * and a product's box the root's word does not name is only read with
 * (docs/product-key-binding.md, Member and contact keys).
 */
const ME = 'acc-minh';
const LAN = 'acc-lan';

describe('the evidence for one’s own member key', () => {
  it('from a product’s box, the root’s word naming another key: read with alone, never written with', async () => {
    const box = (await newMemberKey()).publicKey;
    expect(ownKeyEvidence(null, ME, box, 'product', 'other')).toBe('seen');
    // From the root box the same word is refused outright.
    expect(() => ownKeyEvidence(null, ME, box, 'root', 'other')).toThrow('Your key for your family is not the one your account vouches for. Nothing was changed.');
  });

  it('a pin that said bound of one key says nothing of the key that takes its place', async () => {
    const first = (await newMemberKey()).publicKey;
    const second = (await newMemberKey()).publicKey;
    const pin: OrgPin = { version: 1, generation: 1, keys: { [ME]: first }, own: 'bound' };
    const changed = trustedOrgPin(pin, ME, second, ME);
    expect(changed.own).toBeUndefined();
    expect(ownKeyEvidence(changed, ME, second, 'product')).toBe('before');
    // Someone else's key compared leaves what it said of one's own.
    const theirs = trustedOrgPin(pin, LAN, second, ME);
    expect(theirs.own).toBe('bound');
    expect(ownKeyEvidence(theirs, ME, first, 'root', 'none')).toBe('bound');
  });
});
