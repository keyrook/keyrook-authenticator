import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DecryptionError, fileChunkAad, fromBase64, openFile, sealedFileSize, toBase64 } from '../src/index.js';

/**
 * The label of a file's chunks (docs/files.md, Sealing a file):
 * `keyrook.file:v1:<file>:<index>:<count>`, with the format it binds — chunks
 * of 1 MiB, each sealed by AES-256-GCM with a 16-byte tag, under a key made
 * for the one file, its nonce the chunk's index in the last four of twelve
 * bytes — frozen on 15 November 2026, before anything is stored under it
 * anywhere but a test. These fixtures were made once, by the code at
 * keyrook-account c7fd1dd, and are never regenerated: an attachment one copy
 * of this package sealed must open on a device that copied another.
 *
 * A file of two chunks would make a fixture of over a megabyte, so this keeps
 * its last chunk and the digest of all of it, and builds the first chunk again
 * as the format above says it is.
 *
 * A failure here means a label, a parameter or a format changed. Put it back.
 * A new format is a new label beside the old one, never a replacement for it.
 */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/file-labels.json', import.meta.url), 'utf8'));
const { SMALL_ID, SMALL, LARGE_ID, LARGE_SIZE } = fixture.inputs;
const CHUNK = 1024 * 1024;

async function firstChunk(): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', fromBase64(fixture.large.key) as BufferSource, 'AES-GCM', false, ['encrypt']);
  const iv = new Uint8Array(12);
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: new TextEncoder().encode(`keyrook.file:v1:${LARGE_ID}:0:2`) as BufferSource, tagLength: 128 },
    key,
    new Uint8Array(CHUNK) as BufferSource,
  );
  return new Uint8Array(sealed);
}

describe('a file', () => {
  it('of one chunk opens (keyrook.file:v1)', async () => {
    expect(new TextDecoder().decode(await openFile(SMALL_ID, fixture.small.key, fromBase64(fixture.small.sealed)))).toBe(SMALL);
  });

  it('of two chunks is the size it was, and opens whole', async () => {
    expect(sealedFileSize(LARGE_SIZE)).toBe(fixture.large.sealedLength);
    expect(new TextDecoder().decode(fileChunkAad(LARGE_ID, 1, 2))).toBe(`keyrook.file:v1:${LARGE_ID}:1:2`);
    const first = await firstChunk();
    const last = fromBase64(fixture.large.lastChunk);
    const sealed = new Uint8Array(first.length + last.length);
    sealed.set(first);
    sealed.set(last, first.length);
    expect(sealed.length).toBe(fixture.large.sealedLength);
    expect(toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', sealed)))).toBe(fixture.large.sha256);
    expect(await openFile(LARGE_ID, fixture.large.key, sealed)).toEqual(new Uint8Array(LARGE_SIZE));
  });

  it('opens as no other file', async () => {
    await expect(openFile(LARGE_ID, fixture.small.key, fromBase64(fixture.small.sealed))).rejects.toBeInstanceOf(DecryptionError);
  });
});
