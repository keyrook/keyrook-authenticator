import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DecryptionError, openSendBody, readSendLink, sendAccessHash, sendKeys, sendLinkUrl } from '../src/index.js';

/**
 * The labels of Send (docs/send.md, Keys): `keyrook:v1:send`, HKDF's salt and
 * the first field of each of its infos (`content`, `access`, and `salt` for a
 * password, stretched at the account's PBKDF2 settings), and
 * `keyrook.send:v1:<id>:body`, what the body is sealed to; with the link's
 * fragment, `#<id>.<secret>` and `.p` when a password is asked for — frozen
 * on 15 November 2026, before anything is stored under them anywhere but a
 * test. These fixtures were made once, by the code at keyrook-account
 * c7fd1dd, and are never regenerated: a link one copy of this package made
 * must open on a page built from another, and the server must keep matching
 * the access token it was given the hash of.
 *
 * A failure here means a label, a parameter or a format changed. Put it back.
 * A new format is a new label beside the old one, never a replacement for it.
 */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/send-labels.json', import.meta.url), 'utf8'));
const { PAGE, PASSWORD, ID, SECRET, GUARDED_ID, GUARDED_SECRET, BODY } = fixture.inputs;
const plain = { id: ID, secret: SECRET, password: false };
const guarded = { id: GUARDED_ID, secret: GUARDED_SECRET, password: true };

describe('a Send link', () => {
  it('is written and read the same way', () => {
    expect(sendLinkUrl(PAGE, plain)).toBe(fixture.url);
    expect(sendLinkUrl(PAGE, guarded)).toBe(fixture.guardedUrl);
    expect(readSendLink(new URL(fixture.url).hash)).toEqual(plain);
    expect(readSendLink(new URL(fixture.guardedUrl).hash)).toEqual(guarded);
  });
});

describe('what a link opens', () => {
  it('derives the same access token, whose hash the server keeps, and opens the body (keyrook:v1:send, keyrook.send:v1:<id>:body)', async () => {
    const { contentKey, access } = await sendKeys(plain);
    expect(access).toBe(fixture.access);
    expect(await sendAccessHash(access)).toBe(fixture.accessHash);
    expect(await openSendBody(contentKey, ID, fixture.body)).toEqual(BODY);
  });

  it('with its password, the same token and body; with another, neither', async () => {
    const right = await sendKeys(guarded, PASSWORD);
    expect(right.access).toBe(fixture.guardedAccess);
    expect(await openSendBody(right.contentKey, GUARDED_ID, fixture.guardedBody)).toEqual({ text: BODY.text });
    const wrong = await sendKeys(guarded, `${PASSWORD}.`);
    expect(wrong.access).not.toBe(fixture.guardedAccess);
    await expect(openSendBody(wrong.contentKey, GUARDED_ID, fixture.guardedBody)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('opens under no other id', async () => {
    const { contentKey } = await sendKeys(plain);
    await expect(openSendBody(contentKey, GUARDED_ID, fixture.body)).rejects.toBeInstanceOf(DecryptionError);
  });
});
