import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CURVE, importPublicPoint, publicPointOf } from '../src/crypto/ecdh.js';
import {
  bindingTranscript,
  checkBinding,
  deriveProductKeyCheck,
  deriveRootCheck,
  fromBase64,
  importDataKey,
  keyCheckDigest,
  makeBinding,
  productKeyDigest,
  ROOT_BINDING_INFO,
  ROOT_BINDING_STATEMENT,
  toBase64,
  toHex,
  utf8,
  type AccountRoot,
  type BindingKind,
  type BindingStatement,
} from '../src/index.js';

/**
 * The root's word for a key (docs/product-key-binding.md, The binding):
 * keyrook:v1:root-binding, the HKDF info of the key every binding is made
 * under, and keyrook.root-binding:v1, the first field of its transcript, with
 * the fields after it, their order and their encoding. Frozen on 5 December
 * 2026, before anything was stored under them anywhere but a test. These
 * fixtures were made once, by the code at keyrook-account 14eaaf3, and are
 * never regenerated: this package must keep making the same transcript and
 * the same tag from the same fields.
 *
 * A failure here means a label, a field, its order or its encoding changed,
 * and every binding made since would stop checking, so every key it names
 * would be refused. Put it back. A new format is a new label beside the old
 * one, never a replacement for it.
 */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/root-binding-v1.json', import.meta.url), 'utf8'));
const { inputs, statements } = fixture as {
  inputs: Record<string, string>;
  statements: Record<string, { statement: BindingStatement; transcript: string; tag: string }>;
};

async function fixtureRoot(pkcs8 = inputs.ROOT_PKCS8!): Promise<AccountRoot> {
  const privateKey = await crypto.subtle.importKey('pkcs8', fromBase64(pkcs8) as BufferSource, CURVE, true, ['deriveBits']);
  return { privateKey, publicKey: await publicPointOf(privateKey) };
}

async function otherRoot(): Promise<AccountRoot> {
  const pair = await crypto.subtle.generateKey(CURVE, true, ['deriveBits']);
  return { privateKey: pair.privateKey, publicKey: await publicPointOf(pair.privateKey) };
}

/** The bytes ECDH of the root with itself gives, through HKDF under `info`, as the design spells each key. */
async function underLabel(root: AccountRoot, info: string): Promise<Uint8Array> {
  const point = (await importPublicPoint(root.publicKey))!;
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: point }, root.privateKey, 256);
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0) as BufferSource, info: utf8(info) as BufferSource }, material, 256),
  );
}

async function hmac(keyBytes: Uint8Array, bytes: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey('raw', keyBytes as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toBase64(new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes as BufferSource)));
}

describe('the labels', () => {
  it('are the two the design lists', () => {
    expect(ROOT_BINDING_INFO).toBe('keyrook:v1:root-binding');
    expect(ROOT_BINDING_STATEMENT).toBe('keyrook.root-binding:v1');
  });
});

describe('each statement', () => {
  it('is the root the fixture names', async () => {
    expect((await fixtureRoot()).publicKey).toBe(fixture.rootPublicKey);
  });

  it('names a product’s key by the digest of its check’s 32 bytes, Keyrook Authenticator’s under authx:v1:key-check', async () => {
    const passhold = await importDataKey(inputs.PASSHOLD_KEY!);
    const authenticator = await importDataKey(inputs.AUTHENTICATOR_KEY!);
    expect(await deriveProductKeyCheck('passhold', passhold)).toBe(fixture.keyChecks.passhold);
    expect(await deriveProductKeyCheck('authenticator', authenticator)).toBe(fixture.keyChecks.authenticator);
    expect(await productKeyDigest('passhold', passhold)).toBe(fixture.digests.passhold);
    expect(await productKeyDigest('authenticator', authenticator)).toBe(fixture.digests.authenticator);
    expect(await productKeyDigest('passhold', await importDataKey(inputs.PASSHOLD_REPLACED_KEY!))).toBe(fixture.digests.passholdReplaced);
    expect(await productKeyDigest('authenticator', await importDataKey(inputs.AUTHENTICATOR_REPLACED_KEY!))).toBe(fixture.digests.authenticatorReplaced);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', fromBase64(fixture.keyChecks.passhold) as BufferSource));
    expect(fixture.digests.passhold).toBe(toBase64(digest));
    expect(fixture.digests.passhold).toHaveLength(44);
  });

  it('makes the same transcript, field by field, and the same tag', async () => {
    const root = await fixtureRoot();
    expect(Object.keys(statements).sort()).toEqual(
      ['authenticatorFirst', 'authenticatorReplacing', 'contactFirst', 'contactReplacing', 'memberFirst', 'memberReplacing', 'passholdFirst', 'passholdReplacing'].sort(),
    );
    for (const [name, { statement, transcript, tag }] of Object.entries(statements)) {
      expect(toHex(await bindingTranscript(statement, root.publicKey)), name).toBe(transcript);
      expect(await makeBinding(root, statement), name).toBe(tag);
      expect(await checkBinding(root, statement, tag), name).toBe(true);
      // The key it is made under, as the design spells it.
      expect(await hmac(await underLabel(root, 'keyrook:v1:root-binding'), await bindingTranscript(statement, root.publicKey)), name).toBe(tag);
    }
  });

  it('carries each field as a string behind its four-byte length, in the order listed', async () => {
    const { statement, transcript } = statements.passholdReplacing!;
    const fields = [
      'keyrook.root-binding:v1',
      'product',
      inputs.ACCOUNT_ID!,
      'passhold',
      fixture.rootPublicKey,
      '2',
      fixture.digests.passhold,
      fixture.digests.passholdReplaced,
    ];
    const parts = fields.map((field) => {
      const bytes = utf8(field);
      return `${bytes.length.toString(16).padStart(8, '0')}${toHex(bytes)}`;
    });
    expect(transcript).toBe(parts.join(''));
    expect(statement.previous).toBe(fixture.digests.passholdReplaced);
    expect(statements.passholdFirst!.statement.previous).toBe('');
    expect(statements.memberReplacing!.statement.subject).toBe(inputs.ORG_ID);
    expect(statements.contactReplacing!.statement.subject).toBe('');
    expect(statements.memberReplacing!.statement.value).toBe(inputs.MEMBER_PUBLIC_KEY);
    expect(statements.contactReplacing!.statement.previous).toBe(inputs.CONTACT_REPLACED_PUBLIC_KEY);
  });
});

describe('these fixtures notice a change', () => {
  const fields: (keyof BindingStatement)[] = ['kind', 'accountId', 'subject', 'generation', 'value', 'previous'];

  /** Values of each kind's shape, to move a field to: what fails is the tag, or the field's place. */
  const pool = (kind: BindingKind): string[] =>
    kind === 'product'
      ? [fixture.digests.passhold, fixture.digests.passholdReplaced, fixture.digests.authenticator, fixture.digests.authenticatorReplaced]
      : [inputs.MEMBER_PUBLIC_KEY!, inputs.MEMBER_REPLACED_PUBLIC_KEY!, inputs.CONTACT_PUBLIC_KEY!, inputs.CONTACT_REPLACED_PUBLIC_KEY!];

  function moved(statement: BindingStatement, field: keyof BindingStatement): BindingStatement {
    const fresh = pool(statement.kind).find((value) => value !== statement.value && value !== statement.previous)!;
    switch (field) {
      case 'kind':
        return { ...statement, kind: statement.kind === 'member' ? 'contact' : 'member' };
      case 'accountId':
        return { ...statement, accountId: '00000000-0000-4000-8000-000000000000' };
      case 'subject':
        if (statement.kind === 'product') return { ...statement, subject: statement.subject === 'passhold' ? 'authenticator' : 'passhold' };
        return { ...statement, subject: statement.kind === 'member' ? '00000000-0000-4000-8000-000000000000' : inputs.ORG_ID! };
      case 'generation':
        return { ...statement, generation: Number(statement.generation) + 1 };
      case 'value':
        return { ...statement, value: fresh };
      case 'previous':
        return { ...statement, previous: statement.previous === '' ? fresh : '' };
    }
  }

  it('because changing any one field fails', async () => {
    const root = await fixtureRoot();
    for (const [name, { statement, tag }] of Object.entries(statements)) {
      for (const field of fields) {
        const changed = moved(statement, field);
        expect(changed, `${name}.${field}`).not.toEqual(statement);
        expect(await checkBinding(root, changed, tag), `${name}.${field}`).toBe(false);
      }
    }
  });

  it('because another root checks none of them, and makes other tags', async () => {
    const other = await otherRoot();
    for (const [name, { statement, tag }] of Object.entries(statements)) {
      expect(await checkBinding(other, statement, tag), name).toBe(false);
      expect(await makeBinding(other, statement), name).not.toBe(tag);
    }
  });

  it('because the same fields under another kind fail', async () => {
    const root = await fixtureRoot();
    const kinds: BindingKind[] = ['product', 'member', 'contact'];
    const { statement, tag } = statements.memberReplacing!;
    for (const kind of kinds.filter((each) => each !== statement.kind)) {
      const subject = kind === 'contact' ? '' : kind === 'product' ? 'passhold' : statement.subject;
      expect(await checkBinding(root, { ...statement, kind, subject }, tag), kind).toBe(false);
    }
    const product = statements.passholdFirst!;
    expect(await checkBinding(root, { ...product.statement, kind: 'member', subject: inputs.ORG_ID! }, product.tag)).toBe(false);
  });

  it('because a generation is written one way: 01, +1 and 1.0 are refused', async () => {
    const root = await fixtureRoot();
    const { statement, tag } = statements.passholdFirst!;
    expect(await checkBinding(root, { ...statement, generation: '1' }, tag)).toBe(true);
    for (const generation of ['01', '+1', '1.0', ' 1', '1e0', '0', '-1', '']) {
      await expect(bindingTranscript({ ...statement, generation }, root.publicKey), generation).rejects.toThrow('Malformed key generation.');
      expect(await checkBinding(root, { ...statement, generation }, tag), generation).toBe(false);
      await expect(makeBinding(root, { ...statement, generation }), generation).rejects.toThrow();
    }
    for (const generation of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      await expect(bindingTranscript({ ...statement, generation }, root.publicKey), String(generation)).rejects.toThrow('Malformed key generation.');
    }
  });

  it('because a product’s value is over the check’s 32 bytes, in base64: over its base64 text, or in hex, it fails', async () => {
    const root = await fixtureRoot();
    const { statement, tag } = statements.passholdFirst!;
    const check = fixture.keyChecks.passholdReplaced as string;
    expect(await keyCheckDigest(check)).toBe(statement.value);
    const overText = toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(check) as BufferSource)));
    expect(await checkBinding(root, { ...statement, value: overText }, tag)).toBe(false);
    const inHex = toHex(fromBase64(statement.value));
    expect(await checkBinding(root, { ...statement, value: inHex }, tag)).toBe(false);
    await expect(bindingTranscript({ ...statement, value: inHex }, root.publicKey)).rejects.toThrow('Malformed binding.');
  });

  it('because a tag in another spelling or of another length checks nothing', async () => {
    const root = await fixtureRoot();
    const { statement, tag } = statements.passholdReplacing!;
    const raw = fromBase64(tag);
    const urlSafe = tag.replace(/\+/g, '-').replace(/\//g, '_');
    for (const bad of [tag.slice(0, -1), tag.replace(/=$/, ''), `${tag}=`, toBase64(raw.subarray(0, 31)), toBase64(new Uint8Array([...raw, 0])), toHex(raw), ` ${tag}`]) {
      expect(await checkBinding(root, statement, bad), bad).toBe(false);
    }
    if (urlSafe !== tag) expect(await checkBinding(root, statement, urlSafe)).toBe(false);
    // The last character of 32 bytes in base64 carries two bits nothing reads: a spelling that sets them is another spelling.
    const last = tag.charAt(42);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const sibling = alphabet.charAt(alphabet.indexOf(last) ^ 1);
    expect(await checkBinding(root, statement, `${tag.slice(0, 42)}${sibling}=`)).toBe(false);
  });

  it('because the binding key is neither the root check nor the page’s pin key made from the same root', async () => {
    const root = await fixtureRoot();
    const binding = await underLabel(root, 'keyrook:v1:root-binding');
    const rootCheck = await underLabel(root, 'keyrook:v1:root-check');
    const pagePin = await underLabel(root, 'keyrook:v1:org-page-pin');
    expect(toBase64(rootCheck)).toBe(await deriveRootCheck(root));
    expect(toHex(binding)).not.toBe(toHex(rootCheck));
    expect(toHex(binding)).not.toBe(toHex(pagePin));
    const { statement, tag } = statements.passholdFirst!;
    const bytes = await bindingTranscript(statement, root.publicKey);
    expect(await hmac(rootCheck, bytes)).not.toBe(tag);
    expect(await hmac(pagePin, bytes)).not.toBe(tag);
  });
});
