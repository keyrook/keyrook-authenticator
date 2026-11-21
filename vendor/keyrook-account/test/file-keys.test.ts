import { describe, expect, it } from 'vitest';
import { DecryptionError, openFile, sealedFileSize, sealFile, toBase64 } from '../src/index.js';

/**
 * A file sealed on the device (docs/files.md). What the store and the server
 * hold is theirs to change, so each test here changes it, and what opens must
 * be what was sealed or nothing: a bit, a chunk moved, a chunk from another
 * file, a file cut short or made longer.
 */
const CHUNK = 1024 * 1024;
const FULL = CHUNK + 16;

/** Bytes that are not all alike, so a chunk moved is a chunk changed. */
function bytesOf(size: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 31 + seed + (index >> 8)) & 0xff;
  return bytes;
}

const refused = (fileId: string, key: string, sealed: Uint8Array) => expect(openFile(fileId, key, sealed)).rejects.toBeInstanceOf(DecryptionError);

describe('a file sealed on the device', () => {
  it('opens as it was, whatever its size, and takes the size the server was told', async () => {
    for (const size of [0, 1, 15, 16, CHUNK - 1, CHUNK, CHUNK + 1, 2 * CHUNK, 3 * CHUNK + 512]) {
      const bytes = bytesOf(size);
      const { key, sealed } = await sealFile('file-1', bytes);
      expect(sealed.length, String(size)).toBe(sealedFileSize(size));
      expect(await openFile('file-1', key, sealed)).toEqual(bytes);
    }
  });

  it('shows nothing of what is in it', async () => {
    const text = new TextEncoder().encode('passport number 123456789 '.repeat(100));
    const { key, sealed } = await sealFile('file-1', text);
    expect(Buffer.from(sealed).toString('latin1')).not.toContain('passport');
    expect(Buffer.from(sealed).toString('latin1')).not.toContain(key);
  });

  it('never seals twice under one key: the same file twice shares nothing', async () => {
    const bytes = bytesOf(100);
    const first = await sealFile('file-1', bytes);
    const second = await sealFile('file-1', bytes);
    expect(first.key).not.toBe(second.key);
    expect(Buffer.from(first.sealed).equals(Buffer.from(second.sealed))).toBe(false);
    await refused('file-1', second.key, first.sealed);
  });

  it('refuses a single bit changed, wherever it is', async () => {
    const { key, sealed } = await sealFile('file-1', bytesOf(2 * CHUNK + 100));
    for (const at of [0, 11, CHUNK, FULL - 1, FULL, 2 * FULL, sealed.length - 1]) {
      const changed = sealed.slice();
      changed[at]! ^= 1;
      await refused('file-1', key, changed);
    }
  });

  it('refuses chunks swapped within the file', async () => {
    const { key, sealed } = await sealFile('file-1', bytesOf(3 * CHUNK));
    const swapped = sealed.slice();
    swapped.set(sealed.subarray(FULL, 2 * FULL), 0);
    swapped.set(sealed.subarray(0, FULL), FULL);
    await refused('file-1', key, swapped);
  });

  it('refuses being passed off as another file, under another id', async () => {
    const { key, sealed } = await sealFile('file-1', bytesOf(100));
    await refused('file-2', key, sealed);
  });

  it('refuses a file cut short, at a chunk’s edge or inside one', async () => {
    const { key, sealed } = await sealFile('file-1', bytesOf(3 * CHUNK));
    await refused('file-1', key, sealed.subarray(0, 2 * FULL));
    await refused('file-1', key, sealed.subarray(0, FULL));
    await refused('file-1', key, sealed.subarray(0, 2 * FULL + 100));
    await refused('file-1', key, sealed.subarray(0, 10));
    await refused('file-1', key, new Uint8Array(0));
  });

  it('refuses a file made longer, by a chunk of its own or by bytes', async () => {
    const { key, sealed } = await sealFile('file-1', bytesOf(2 * CHUNK));
    const repeated = new Uint8Array(sealed.length + FULL);
    repeated.set(sealed);
    repeated.set(sealed.subarray(FULL), sealed.length);
    await refused('file-1', key, repeated);
    const padded = new Uint8Array(sealed.length + 1);
    padded.set(sealed);
    await refused('file-1', key, padded);
  });

  it('refuses a key of another length, and an id that would read two ways in the label', async () => {
    const { sealed } = await sealFile('file-1', bytesOf(10));
    await refused('file-1', toBase64(new Uint8Array(16)), sealed);
    await expect(sealFile('a:b', bytesOf(1))).rejects.toThrow('Malformed file id.');
    await expect(openFile('a:b', toBase64(new Uint8Array(32)), sealed)).rejects.toThrow('Malformed file id.');
  });
});
