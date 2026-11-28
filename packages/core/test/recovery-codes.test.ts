import { describe, expect, it } from 'vitest';
import {
  addItem,
  createVault,
  exportEncryptedBackup,
  importEncryptedBackup,
  itemFromUri,
  itemToRecord,
  MAX_RECOVERY_CODES,
  mergeRecoveryCodes,
  mergeRecords,
  normalizeItem,
  normalizeRecoveryCodes,
  parseOtpUri,
  parseRecoveryCodesText,
  passphraseKeyring,
  recordToItem,
  sealVault,
  updateItem,
} from '../src/index.js';

describe('2FA backup / recovery codes', () => {
  it('parses pasted lists with bullets, numbers, commas and duplicates', () => {
    const parsed = parseRecoveryCodesText(`
      1. abcd-1234
      2) efgh-5678
      - ijkl-9012
      * abcd-1234
      • mnop-3456, qrst-7890
    `);
    expect(parsed).toEqual([
      { code: 'abcd-1234', used: false },
      { code: 'efgh-5678', used: false },
      { code: 'ijkl-9012', used: false },
      { code: 'mnop-3456', used: false },
      { code: 'qrst-7890', used: false },
    ]);
  });

  it('merges without duplicates and enforces MAX_RECOVERY_CODES', () => {
    const existing = [{ code: 'code-1', used: true }];
    const incoming = Array.from({ length: 60 }, (_, i) => ({ code: `code-${i + 1}`, used: false }));
    const merged = mergeRecoveryCodes(existing, incoming);
    expect(merged).toHaveLength(MAX_RECOVERY_CODES);
    expect(merged[0]).toEqual({ code: 'code-1', used: true });
  });

  it('normalizes untrusted shapes and omits empty lists', () => {
    expect(normalizeRecoveryCodes(null)).toBeUndefined();
    expect(normalizeRecoveryCodes([])).toBeUndefined();
    expect(
      normalizeRecoveryCodes([
        { code: '  1111-2222  ', used: true },
        { code: '   ', used: false },
        { code: 42, used: false },
        { code: '1111-2222', used: false },
        { code: '3333-4444', used: 'yes' },
      ]),
    ).toEqual([
      { code: '1111-2222', used: true },
      { code: '3333-4444', used: false },
    ]);

    const item = normalizeItem({ secret: 'JBSWY3DPEHPK3PXP', recoveryCodes: [] });
    expect('recoveryCodes' in item).toBe(false);
  });

  it('stays encrypted on disk, survives backup/restore and syncs end-to-end', async () => {
    const keyring = await passphraseKeyring('correct-horse-battery');
    const vault = await createVault(keyring);
    const base = itemFromUri(parseOtpUri('otpauth://totp/GitHub:alex?secret=JBSWY3DPEHPK3PXP&issuer=GitHub'));
    let data = addItem(vault.data, base);
    data = updateItem(data, base.id, {
      recoveryCodes: [
        { code: 'GH-1111-AAAA', used: false },
        { code: 'GH-2222-BBBB', used: true },
      ],
    });

    const sealed = await sealVault(vault.file, vault.dataKey, data);
    expect(JSON.stringify(sealed)).not.toContain('GH-1111-AAAA');
    expect(JSON.stringify(sealed)).not.toContain('GH-2222-BBBB');

    const backup = await exportEncryptedBackup(data.items, data.groups, 'backup-pass-1234');
    expect(JSON.stringify(backup)).not.toContain('GH-1111-AAAA');
    const restored = await importEncryptedBackup(backup, 'backup-pass-1234');
    expect(restored.items[0]?.recoveryCodes).toEqual([
      { code: 'GH-1111-AAAA', used: false },
      { code: 'GH-2222-BBBB', used: true },
    ]);

    const record = await itemToRecord(data.items[0]!, vault.dataKey, 'dev-1');
    expect(JSON.stringify(record)).not.toContain('GH-1111-AAAA');
    const reopened = await recordToItem(record, vault.dataKey);
    expect(reopened.recoveryCodes).toEqual(data.items[0]!.recoveryCodes);

    const other = await createVault(keyring);
    const merged = await mergeRecords(other.data, [record], vault.dataKey);
    expect(merged.data.items[0]?.recoveryCodes).toEqual(data.items[0]!.recoveryCodes);

    // Clearing all recovery codes removes the optional property cleanly.
    const cleared = updateItem(data, base.id, { recoveryCodes: [] });
    expect('recoveryCodes' in cleared.items[0]!).toBe(false);
  });
});
