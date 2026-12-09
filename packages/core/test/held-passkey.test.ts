import { describe, expect, it } from 'vitest';
import {
  accountRootFromPasskey,
  newAccountRoot,
  randomBytes,
  toBase64Url,
  wrapRootUnderPasskey,
  type AccountKeysResponse,
} from '../src/index.js';

describe('accountRootFromPasskey', () => {
  const accountId = 'acc_test_passkey';
  const credId = toBase64Url(Uint8Array.from({ length: 32 }, (_, i) => i + 1));

  function apiReturning(response: AccountKeysResponse) {
    return {
      accountKeys: async () => response,
    };
  }

  it('opens the account root when the passkey wrap matches credentialId and PRF', async () => {
    const root = await newAccountRoot();
    const prf = randomBytes(32);
    const wrap = await wrapRootUnderPasskey(root, prf, accountId, credId);
    const api = apiReturning({
      accountId,
      root: { publicKey: root.publicKey, generation: 1, recoveryWrap: null, passwordWrap: null, sheetVerifiedAt: null },
      box: null,
      passkeyWraps: [{ id: credId, rootWrap: wrap }],
    });

    const opened = await accountRootFromPasskey(api, accountId, { credentialId: credId, prf });
    expect(opened).not.toBeNull();
    expect(opened!.root.publicKey).toBe(root.publicKey);
    expect(opened!.reportedRoot).toBe(root.publicKey);
  });

  it('returns null when PRF is missing, wrong length, or wrong secret', async () => {
    const root = await newAccountRoot();
    const prf = randomBytes(32);
    const wrap = await wrapRootUnderPasskey(root, prf, accountId, credId);
    const api = apiReturning({
      accountId,
      root: { publicKey: root.publicKey, generation: 1, recoveryWrap: null, passwordWrap: null, sheetVerifiedAt: null },
      box: null,
      passkeyWraps: [{ id: credId, rootWrap: wrap }],
    });

    expect(await accountRootFromPasskey(api, accountId, { credentialId: credId, prf: null })).toBeNull();
    expect(await accountRootFromPasskey(api, accountId, { credentialId: credId, prf: new Uint8Array(16) })).toBeNull();
    expect(await accountRootFromPasskey(api, accountId, { credentialId: credId, prf: randomBytes(32) })).toBeNull();
    expect(await accountRootFromPasskey(api, accountId, { credentialId: 'other-cred', prf })).toBeNull();
  });

  it('rejects when accountId mismatches and returns null when server omits passkeyWraps', async () => {
    const root = await newAccountRoot();
    const prf = randomBytes(32);
    const wrap = await wrapRootUnderPasskey(root, prf, accountId, credId);

    await expect(
      accountRootFromPasskey(
        apiReturning({
          accountId: 'acc_other',
          root: { publicKey: root.publicKey, generation: 1, recoveryWrap: null, passwordWrap: null, sheetVerifiedAt: null },
          box: null,
          passkeyWraps: [{ id: credId, rootWrap: wrap }],
        }),
        accountId,
        { credentialId: credId, prf },
      ),
    ).rejects.toThrow('The server answered for another account.');

    expect(
      await accountRootFromPasskey(
        apiReturning({
          accountId,
          root: { publicKey: root.publicKey, generation: 1, recoveryWrap: null, passwordWrap: null, sheetVerifiedAt: null },
          box: null,
        }),
        accountId,
        { credentialId: credId, prf },
      ),
    ).toBeNull();
  });

  it('reports both the unwrapped root and server-claimed root so callers detect mismatches', async () => {
    const realRoot = await newAccountRoot();
    const claimedRoot = await newAccountRoot();
    const prf = randomBytes(32);
    const wrap = await wrapRootUnderPasskey(realRoot, prf, accountId, credId);
    const api = apiReturning({
      accountId,
      root: { publicKey: claimedRoot.publicKey, generation: 2, recoveryWrap: null, passwordWrap: null, sheetVerifiedAt: null },
      box: null,
      passkeyWraps: [{ id: credId, rootWrap: wrap }],
    });

    const opened = await accountRootFromPasskey(api, accountId, { credentialId: credId, prf });
    expect(opened).not.toBeNull();
    expect(opened!.root.publicKey).toBe(realRoot.publicKey);
    expect(opened!.reportedRoot).toBe(claimedRoot.publicKey);
    expect(opened!.root.publicKey).not.toBe(opened!.reportedRoot);
  });
});
