import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { format, placeholdersOf, tagsOf, type Message, type Plural } from '../src/i18n/format.js';
import { KNOWN_MESSAGES, KNOWN_PATTERNS, knownMessage } from '../src/i18n/errors.js';
import { detectLocale, LOADERS, LOCALES } from '../src/i18n/locales.js';
import { en } from '../src/i18n/locales/en.js';
import { de } from '../src/i18n/locales/de.js';

/**
 * What keeps every language saying the same thing: every translation has every
 * message, with the same values and tags in it, and the plural forms its
 * language needs; nothing a person can read is left in the code; and every
 * English sentence that reaches a page from the core or the server has a
 * translation to go to.
 */
const ROOT = resolve(import.meta.dirname, '..');
const REPO = resolve(ROOT, '../..');

// Every language the picker offers, loaded the way a page loads it.
const TRANSLATIONS = Object.fromEntries(
  await Promise.all(Object.entries(LOADERS).map(async ([locale, load]) => [locale, await load()] as const)),
);

describe('the language files', () => {
  it('cover every language the picker offers', () => {
    expect(Object.keys(TRANSLATIONS).sort()).toEqual(LOCALES.filter((locale) => locale !== 'en').sort());
  });

  for (const [locale, dictionary] of Object.entries(TRANSLATIONS)) {
    describe(locale, () => {
      const entries = Object.entries(en) as [keyof typeof en, Message][];

      it('has every message, and nothing else', () => {
        expect(Object.keys(dictionary).sort()).toEqual(Object.keys(en).sort());
      });

      it('keeps every value and tag the English has', () => {
        const wrong = entries.filter(([key, english]) => {
          const theirs = dictionary[key] as Message;
          return (
            JSON.stringify(placeholdersOf(theirs)) !== JSON.stringify(placeholdersOf(english)) ||
            JSON.stringify(tagsOf(theirs)) !== JSON.stringify(tagsOf(english))
          );
        });
        expect(wrong.map(([key]) => key)).toEqual([]);
      });

      it('has the plural forms its language uses, and no empty text', () => {
        const categories = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
        const wrong = entries.filter(([key, english]) => {
          const theirs = dictionary[key] as Message;
          // A message that is only a full stop may be empty: Thai ends a sentence without one.
          if (typeof english === 'string') {
            return typeof theirs !== 'string' || (theirs.trim() === '' && !/^\p{P}+$/u.test(english));
          }
          if (typeof theirs === 'string') return true;
          // `many` and the rest fall back to `other`; `one` is what reads wrong without its own form.
          // Arabic is the exception: a count of two, or of three to ten, takes another word entirely.
          const needed = categories.filter(
            (category) => locale === 'ar' || category === 'one' || category === 'other',
          );
          return needed.some((category) => !(theirs as Plural)[category as keyof Plural]?.trim());
        });
        expect(wrong.map(([key]) => key)).toEqual([]);
      });

      it('formats every message without leaving a placeholder behind', () => {
        const leftover = entries.filter(([key, english]) => {
          const values = Object.fromEntries(placeholdersOf(english).map((name) => [name, name === 'count' ? 2 : 'x']));
          return /\{\w+\}/.test(format(dictionary[key] as Message, locale, values));
        });
        expect(leftover.map(([key]) => key)).toEqual([]);
      });
    });
  }

  // Serbian is written here in Cyrillic, as its file says; sentences added in
  // Latin once went unnoticed for weeks, a screen at a time. Latin is kept only
  // for what has one spelling in every script: names, standards and formats,
  // and what a person types or reads off another screen. The placeholders and
  // tags taken out first are the English message's own, so one made up in the
  // translation cannot carry Latin past the check.
  it('writes Serbian in Cyrillic, but for names that keep their spelling', () => {
    const serbian = TRANSLATIONS.sr as Record<string, Message>;
    const used = new Set<string>();
    const wrong = (Object.entries(en) as [keyof typeof en, Message][]).flatMap(([key, english]) => {
      const message = serbian[key]!;
      const forms = typeof message === 'string' ? [message] : Object.values(message);
      const latin = forms.flatMap((form) => {
        let text = form;
        for (const name of placeholdersOf(english)) text = text.split(`{${name}}`).join(' ');
        for (const tag of tagsOf(english)) text = text.split(`<${tag}>`).join(' ').split(`</${tag}>`).join(' ');
        // Whole words only: "QRкод" or "Googleов" is not the name.
        text = text.replace(LATIN_IN_SERBIAN, (name: string) => (used.add(name), ' '));
        return text.match(/[\p{Script=Latin}\p{Nd}]*\p{Script=Latin}[\p{Script=Latin}\p{Nd}]*/gu) ?? [];
      });
      return latin.length > 0 ? [`${key}: ${[...new Set(latin)].join(' ')}`] : [];
    });
    expect(wrong).toEqual([]);
    // The list stays as short as the file needs: a name no sentence uses goes.
    expect(SERBIAN_LATIN_NAMES.filter((name) => !used.has(name))).toEqual([]);
  });
});

/**
 * What Serbian keeps in Latin letters: names of products and companies, of the
 * icon sets the app credits, standards and file formats, and what a person
 * types or reads as it is — addresses, a key's name, an example address.
 */
const SERBIAN_LATIN_NAMES = [
  'Keyrook', 'Authenticator', 'Passhold', 'Premium',
  'Google', 'Google Play', 'GitHub', 'Chrome', 'Firefox', 'Edge', 'Microsoft', 'Windows Hello', 'Touch ID',
  'Steam Guard', 'Steam Desktop', 'Aegis', 'Authy', 'Bitwarden', '1Password', 'Proton', 'Ente Auth',
  '2FAS', 'andOTP', 'FreeOTP', 'Apple Passwords',
  'Simple Icons', 'LobeHub Icons', 'SVG Logos', 'CoreUI Brands', 'Arcticons', 'Font Awesome Free', 'CC0', 'CC BY',
  '2FA', 'QR', 'PIN', 'NFC', 'USB', 'OATH', 'HOTP', 'TOTP', 'RFC', 'URI', 'AES', 'GCM', 'PBKDF2', 'base32',
  'otpauth', 'PNG', 'JPEG', 'WebP', 'GIF', 'BMP', 'PDF', 'CSV', 'json', 'txt', 'MB', 'maFile', 'maFiles',
  'manifest.json', 'activeTab', 'about:addons', 'chrome://extensions/shortcuts', 'account.keyrook.com',
  'github.com', 'gist.github.com', 'you@example.com', 'A–Z', 'Esc',
];
const LATIN_IN_SERBIAN = new RegExp(
  `(?<![\\p{L}\\p{Nd}])(?:${[...SERBIAN_LATIN_NAMES]
    // Longest first, so "Google Play" is taken whole before "Google".
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))
    .join('|')})(?![\\p{L}\\p{Nd}])`,
  'gu',
);

describe('choosing a language', () => {
  it('takes the first the browser lists that the extension speaks', () => {
    expect(detectLocale(['de-AT', 'en'])).toBe('de');
    expect(detectLocale(['es-MX', 'pt-BR', 'en'])).toBe('es');
    expect(detectLocale(['ja'])).toBe('ja');
    expect(detectLocale(['vi', 'ru'])).toBe('vi');
    expect(detectLocale(['ar-EG'])).toBe('ar');
    expect(detectLocale(['ru', 'uk'])).toBe('ru');
    expect(detectLocale(['yo', 'zu'])).toBe('en');
  });

  it('finds a language under the older tags browsers still send', () => {
    expect(detectLocale(['nb-NO'])).toBe('no');
    expect(detectLocale(['nn'])).toBe('no');
    expect(detectLocale(['iw'])).toBe('he');
    expect(detectLocale(['in-ID'])).toBe('id');
    expect(detectLocale(['tl-PH'])).toBe('fil');
  });

  it('gives the Brazilian Portuguese to every reader of Portuguese', () => {
    expect(detectLocale(['pt-BR'])).toBe('pt-BR');
    expect(detectLocale(['pt-PT', 'en'])).toBe('pt-BR');
    expect(detectLocale(['pt'])).toBe('pt-BR');
  });

  it('gives Traditional Chinese to Taiwan and Hong Kong, and Simplified to everyone else', () => {
    expect(detectLocale(['zh-TW'])).toBe('zh-TW');
    expect(detectLocale(['zh-HK'])).toBe('zh-TW');
    expect(detectLocale(['zh-Hant'])).toBe('zh-TW');
    expect(detectLocale(['zh-CN', 'fr'])).toBe('zh-CN');
    expect(detectLocale(['zh-SG'])).toBe('zh-CN');
    expect(detectLocale(['zh'])).toBe('zh-CN');
  });

  it('picks the plural form by the count, in each language', () => {
    const message = en['vault.count'];
    expect(format(message, 'en', { count: 1 })).toBe('1 account');
    expect(format(message, 'en', { count: 1200 })).toBe('1,200 accounts');
    expect(format(de['vault.count'], 'de', { count: 1200 })).toContain('1.200');
  });
});

/** Every file under a directory with one of these endings. */
function files(dir: string, endings: string[]): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path, endings);
    return endings.some((ending) => name.endsWith(ending)) ? [path] : [];
  });
}

describe('English that comes from elsewhere', () => {
  it('names only messages that exist', () => {
    const keys = new Set(Object.keys(en));
    const unknown = [...Object.values(KNOWN_MESSAGES), ...KNOWN_PATTERNS.map(([, key]) => key)].filter(
      (key) => !keys.has(key),
    );
    expect(unknown).toEqual([]);
  });

  /**
   * Thrown somewhere a page can show it, but not something a person meets:
   * a programming error, or a guard against a malformed file the friendlier
   * checks above it already refuse.
   */
  const INTERNAL = new Set([
    'KDF iteration count is below the safe minimum',
    'Hex string has odd length',
    'Invalid hex string',
    'digits must be between 6 and 10',
    'period must be positive',
    'Malformed pairing key.',
    'A pairing needs two different keys.',
    'The server returned too short a salt.',
    'Account KDF iteration count is below the safe minimum',
    'Malformed recovery state.',
    'scrypt N must be a power of two',
    // A server that hands out KDF settings the client refuses is a hostile
    // one; the refusal is the protection, and its wording is for the log.
    'Unsupported KDF: 12',
    'Unsupported account KDF: 12',
    'The server asked for an unsupported KDF: 12',
    'The server asked for 12 KDF iterations, ',
    // @keyrook/account's keys per product, which this app does not use yet.
    // When it does (0.4), the refusals a person can meet get translations.
    'Malformed account id.',
    'Malformed account key.',
    'Malformed root pin.',
    'Not a Keyrook product name.',
    // A removal proof's guards on this device's own values, which it always
    // sends well formed; what the server sent never throws.
    'Malformed device id.',
    'Malformed removal time.',
    'Malformed sign-in time.',
    'That box was not sealed to this account.',
    'That is not an account key.',
    // A shared link's: the share page shows these, in English like the page,
    // and the app offers only what it can make.
    'Only time-based codes can be shared for a while.',
    'Not a length a link can be made for.',
    'This link has no codes in it.',
    'This link is damaged.',
    'This link was made by a newer version of Keyrook Authenticator.',
    // A caller using the flows wrongly, which this app's code never does.
    'A password account’s root must be wrapped under the password.',
    'Keyrook Authenticator makes an account without a root.',
    'Only Keyrook Authenticator has older builds to keep working.',
    // The server's answers to the account page, or to a product calling what
    // only the page may; this app calls none of it.
    'Only the account page can ask for this.',
    'Only the account page reads every product’s key box.',
    'The account page cannot do that.',
    // Asking to start an account over, which this app never does: Passhold
    // and the account page do (keyrook-account's design, section 10).
    'This account already starts over on 12.',
    'Update this app to start the account over: it now takes effect a week after it is asked for.',
    // Cancelling one that another device cancelled first: done either way.
    'This account has no start over waiting.',
    // Passkeys are added, listed, removed and given the root on the account
    // page alone, and this app never proves the owner with one: what only
    // those can meet. A malformed id is a server's, refused for the log.
    'Add a passkey on account.keyrook.com.',
    'That passkey is already on a Keyrook account.',
    'That passkey is not on this account.',
    'This account already has 10 passkeys. Remove one before adding another.',
    'That passkey does not unlock this account. Confirm with the password instead.',
    'The passkey’s wrap did not open again. Nothing was changed.',
    'That passkey did not confirm it is you. Try again.',
    'This account has no passkey.',
    'Malformed passkey id.',
    // The account page's alone: setting up the keys of an account only this
    // app used, the ways to sign in added and removed, two-step sign-in
    // turned on and off.
    'Confirm with the password, or the recovery key and a sign-in with Google or GitHub.',
    'Keyrook Authenticator’s key is not under this password yet. Open Keyrook Authenticator once, then try again.',
    'This account has no key of Keyrook Authenticator’s to set its keys up from.',
    'That Google or GitHub account already signs in to another Keyrook account.',
    'That Google or GitHub account has another email address than this Keyrook account.',
    'That sign-in is not on this account.',
    'This account already has a password.',
    'This account already signs in with an account of that provider.',
    'This account already signs in with it.',
    'This is the only way to sign in to this account.',
    'Start turning on two-step sign-in again.',
    'Two-step sign-in is already off.',
    'Two-step sign-in is already on.',
    'Two-step sign-in is not offered yet.',
    // Naming the account (keyrook-account's S22): this app never sets a name,
    // so it never meets the server's refusal of one.
    'A name may hold letters, spaces, apostrophes, hyphens and full stops, up to 64 characters.',
    // Moving the account to a new address (keyrook-account's U2) is the
    // account page's: this app never asks for it, only learns the address
    // from GET /account/keys.
    'That is already this account’s address.',
    // Families (keyrook-account's docs/family.md): made, joined, shared and
    // recovered on the account page, or by a product sharing through one.
    // This app shows no family and calls no /orgs or /auth/family-recovery
    // route. Three ride on what it does call, and it meets none of them:
    // deleting an account that alone organises a family, and replacing the
    // root, are the account page's; replacing this app's key refuses only a
    // member key's box under it, which this app never puts and the server
    // takes from no other. When it shares a group of codes, what a person can
    // meet there gets translations, and `ProductFamily.left` gets a sentence
    // of this app's own: naming whoever the roster dropped is the only way a
    // server's putting someone out is seen.
    'A collection needs a name of up to 128 characters.',
    'A collection’s key goes only to confirmed members of the family. Load the family again.',
    'A collection’s new key goes only to those already in it. Load the family again.',
    'A collection’s new key must go to everyone still in it, and to nobody else. Load the family again.',
    'A family has at most 2 organisers, counting those invited.',
    'A family has at most 6 people, counting those invited.',
    'A family has at most 64 collections.',
    'A free family has at most 2 collections.',
    'A new family’s roster is its first: version 1, generation 1.',
    'A new organiser needs the family’s recovery key. Load the family again.',
    'A record stays in the collection it was made in.',
    'An app makes only its own collections.',
    'An app puts only its own box here.',
    'An organiser can step down only themselves.',
    'An organiser’s word goes only to confirmed members of the family. Load the family again.',
    'Ask another organiser of your family to help you.',
    'Ask for it first: it opens a week after you ask, if they do not refuse.',
    'Emergency access is not part of a free family.',
    'Emergency access is only between members of a family.',
    'Families are not offered yet.',
    'It is not open yet: it opens a week after you asked, if they do not refuse.',
    'Malformed collection holders.',
    'Malformed collection name.',
    'Malformed family pin.',
    'Malformed family record.',
    'Malformed family roster.',
    'Malformed join code.',
    'Malformed key generation.',
    'Malformed member key.',
    'Malformed record revision.',
    'Malformed roster version.',
    'No organiser of your family can help you back in now.',
    'Nobody has handed your account’s key over yet.',
    'Nobody is asking for your emergency access.',
    'Nobody named you their emergency contact here.',
    'Nobody vouches for their own key.',
    'Only a family can be made here.',
    'Only an organiser of this family can do that.',
    'Only someone already confirmed can be made an organiser.',
    'Only someone confirmed in the family can do that.',
    'Only the account page can do that.',
    'Only the account page keeps that.',
    'Recovery by an organiser is already on in this family. Load the family again.',
    'Recovery by an organiser is not on in this family. Load the family again.',
    'Recovery by an organiser is not on in your family.',
    'Recovery by an organiser is not part of a free family.',
    'Someone else in the family has just become its organiser. Load the family again.',
    'Someone has already helped them. Load the family again.',
    'Someone in your family has a key this browser has not seen. Compare codes with them first.',
    'Someone left this family, and its key must be changed first. Load the family again.',
    'Someone there already holds this collection’s key. Load the family again.',
    'Someone who held this collection’s key is gone, and it must be changed first. Load the family again.',
    'That address is already in this family.',
    'That address is already invited.',
    'That box does not hold a key.',
    'That box does not hold a recovery key.',
    'That box does not hold an account key.',
    'That box is not from a member key.',
    'That collection belongs to another Keyrook product.',
    'That collection id is taken. Make the collection again.',
    'That collection’s key has changed. Load the family again.',
    'That family id is taken. Make the family again.',
    'That family roster is older than one this device has seen.',
    'That family roster was not made by anyone in the family.',
    'That is not a member key.',
    'That is not one of this family’s collections, or its key has changed. Load the family again.',
    'That is not the collection key’s next generation. Load the family again.',
    'That is not the family key’s next generation. Load the family again.',
    'That is not the recovery key in use. Load the family again.',
    'That is not the recovery key the family’s roster lists.',
    'That is not the recovery key’s next generation. Load the family again.',
    'That key did not come from the organiser whose code you checked. Nothing was changed.',
    'That member key was not sealed to this account.',
    'That person is not in this family.',
    'That person is not waiting to be confirmed.',
    'That record is under a key you do not hold.',
    'That request is over. Ask again.',
    'That request is over. Load the family again.',
    'That roster is not for the family key in use. Load the family again.',
    'That roster is not for the new family key. Load the family again.',
    'That roster is not the next one. Load the family again.',
    'The account’s root key is not the one this app trusts. Open this app’s key again first.',
    'The family’s list of members does not name that person. Load the family again.',
    'The family’s list of members does not name who sent you its key.',
    'The family’s list of members names another key for you.',
    'The key handed over is not this account’s. Ask again.',
    'The key was handed over by someone this page showed no code for. Nothing was changed.',
    'The new family key must go to everyone in the family, and to nobody else. Load the family again.',
    'The recovery key must go to every organiser of the family, and to nobody else. Load the family again.',
    'The server reported an account key other than the one handed over.',
    'The server sent the key of someone else. Nothing was handed over.',
    'There is no invitation to your address for that family.',
    'There is no such collection in this family.',
    'There is no such family, or you are not in it.',
    'There is no such invitation.',
    'They already have that role.',
    'They refused less than a day ago. You can ask again tomorrow.',
    'They refused your request.',
    'This app’s key for your family changed. Look again.',
    'This family’s key does not need changing. Load the family again.',
    'You are already in a family.',
    'You are not confirmed in this family yet.',
    'You are the only organiser of your family. Make another member an organiser first.',
    'You do not hold this family’s key yet: an organiser confirms you first.',
    'You do not hold your family’s recovery key. Load the family again.',
    'You have asked already.',
    'You left a family less than 12 months ago, and can join another 12 months after leaving.',
    'Your account’s keys changed while you waited. Ask again.',
    'Your emergency contact is someone else in the family.',
    'Your emergency contact must be someone whose code was compared when they joined.',
    'Your key for your family does not open with this account’s root. Nothing was changed.',
    'Your key for your family does not open with this app’s key. Nothing was changed.',
    // The link to Passhold (keyrook-account's docs/link.md). Its pass after
    // each cycle is quiet: a refusal leaves the switch as it was, and every
    // code here, and the next cycle tries again; off and Premium are said in
    // this app's own words (`link.off`, `link.premium`). The account page
    // alone turns it on, and this app writes only its own records, at their
    // own ids.
    'That link is between two other apps.',
    'These apps are linked already.',
    'A code is written by the app that writes it.',
    'A link is between two different apps.',
    'Malformed link key.',
    'Malformed link record.',
    'Malformed link.',
    'That app is not one of this link’s.',
    'The link’s key does not open with this app’s key.',
    'Sign in to both apps with this account first: each needs a key of its own to hold the link’s.',
    // Plans are bought on the account page, and this app sells nothing.
    'Payment is not available right now. Try again later.',
    'Plans are bought on the account page.',
    'Plans are not sold here yet.',
    'That is not from Paddle.',
    'There is no such plan.',
    'This family already has Premium.',
    'You already have Premium.',
    // And in an iPhone app by Apple's in-app purchase: Passhold's, once it has one.
    'Plans are not sold in the App Store yet.',
    'That is not from Apple.',
    'This plan was bought through the App Store: change or cancel it in your Apple account.',
    // A web page's session — the web vault's — approving the account page:
    // this app's sessions are an app's, never a page's.
    'Approve the account page from an app. A web page cannot.',
    // Files, Send and breach alerts are Passhold's and the page's: this app
    // calls none of their routes.
    'Keyrook has no room for more files just now. Try again later.',
    'Breach alerts are not offered yet.',
    'Breach alerts are part of Premium.',
    'The breach check is not answering. Try again later.',
    'Watching your address is not offered yet.',
    'Files are not offered yet.',
    'That file has not arrived yet.',
    'That file id is taken. Send the file again.',
    'That file is not the size it said. Send it again.',
    'That file is too large.',
    'There is no such file.',
    'Your plan keeps no files.',
    'That would take you past what your plan keeps.',
    'Malformed file id.',
    'The file could not be fetched. Try again.',
    'The file could not be sent. Try again.',
    'Send is not offered yet.',
    'Send is part of Premium.',
    'Sending files is not offered yet.',
    'That Send’s id is taken. Make it again.',
    'There is no such Send.',
    'This link has run out, or the password is not right.',
    'A Send holds at most 10 files.',
    'A Send needs text, an item or a file.',
    'Malformed Send.',
    'That file is not part of this Send.',
    'That is not a Keyrook Send link.',
    'That text is too long to send.',
    'Type the password.',
    // Emergency access between any two accounts, and the contact keys it
    // hands product keys over with: set up and used on the account page.
    // The one this app could meet — replacing its key while a contact holds
    // it — is refused before anything changes, and said by the page.
    'A product hands over its own key.',
    'A product keeps its own box of the contact key.',
    'A product keeps its own pins.',
    'Ask for it first: it opens once the wait is over, if they do not refuse.',
    'It is not open yet: it opens once the wait is over, if they do not refuse.',
    'Emergency access is part of Premium.',
    'Nobody named this address as their emergency contact.',
    'That person is not your emergency contact, nor you theirs.',
    'They did not share this product with you.',
    'They have no contact key yet.',
    'They have no contact key yet: it is made the next time they open Keyrook.',
    'They have not accepted yet.',
    'They named you already, under another address.',
    'This account has another contact key.',
    'You can name up to 12 emergency contacts.',
    'You did not choose that product for this contact.',
    'You did not name that contact.',
    'You named this address already.',
    'Your emergency contact is someone else.',
    'A contact is someone else.',
    'Malformed contact key.',
    'Malformed contact pin.',
    'That contact key was not sealed to this account.',
    'That is not a contact key.',
    'That is not a product key.',
    'The server lists another contact key for this account.',
    'This account’s contact key does not open here. Open a Keyrook app signed in to this account, then try again.',
    // The grantor's sealed choice of contact and products, and the key that
    // only reads records handed over in place of the product key.
    'That emergency grant id is taken. Name them again.',
    'Malformed emergency grant id.',
    'Malformed emergency grant.',
    'That is not a records key.',
    'That product cannot be read by an emergency contact.',
    'Your choice for this emergency contact does not check out. Name them again.',
    // View-only administration in a family's shared vaults happens on
    // account.keyrook.com; user-facing refusals when this app writes a
    // view-only vault are mapped in errors.ts (`error.family.viewOnly`,
    // `error.family.notFound`).
    'Let them edit each vault they can only view first: an organiser can edit every vault.',
    'The other organiser gives each view only vault you let people into new keys first, on account.keyrook.com.',
    'They can edit this vault already. Load the family again.',
    'View only is not on for this vault. Load the family again.',
    'View only is not part of a free family.',
    'An organiser can always edit, and only someone let into a vault can be set to view it.',
    'Malformed write key.',
    'Only someone let into this vault can be set to view it.',
    'Only someone who may edit this vault can let another edit it.',
    'That record is not signed by anyone who may edit this vault.',
    'They are not in this vault.',
    'This vault’s list of who is in it does not open. Load the family again.',
    'You do not hold this vault’s key.',
    // Agents and enrolled machines belong to Passhold alone: this app holds
    // no agent authority and calls none of the /agents or /machines routes.
    'A machine lasts from a day to a year.',
    'A token machine is renewed with the token it has now.',
    'Agent vaults hold up to 12 items together.',
    'Agents are already turned on for this account.',
    'Agents are not offered here yet.',
    'Agents are not turned on for this account.',
    'Agents start afresh only once Passhold’s key was replaced.',
    'Agents were stopped when Passhold’s key was replaced.',
    'An agent is shown a value only when the person allows it each time.',
    'An enrolled machine keeps its own credential.',
    'Five invitations are already waiting. Finish or let one expire first.',
    'Five requests are already waiting.',
    'Malformed agent authority.',
    'Malformed agent directory.',
    'Malformed agent item.',
    'Malformed inbox entry.',
    'Malformed item version.',
    'Malformed log entry.',
    'Malformed log sequence.',
    'Malformed machine answer.',
    'Malformed machine grant.',
    'Malformed machine invitation.',
    'Malformed machine key.',
    'Malformed machine pin.',
    'Malformed machine request.',
    'Malformed machine token.',
    'Malformed sealed box.',
    'Malformed time.',
    'Malformed vault name.',
    'No move to Passhold’s new key is under way.',
    'Only Passhold holds the agent authority.',
    'Only the Passhold app or extension can do that.',
    'Passhold’s key changed on another device. Sign in again.',
    'Remove this machine first.',
    'Replace the keys the agent could read first.',
    'That invitation already exists.',
    'That is not this account’s Passhold key.',
    'That item changed on another device. Try again.',
    'That item is too large.',
    'That item key is not the one Passhold trusts.',
    'That machine already exists.',
    'That machine credential is not valid.',
    'That machine was not given that item.',
    'That record is older than one this device has seen.',
    'That token is not this machine’s.',
    'That vault already exists.',
    'That was not signed by this account’s Passhold.',
    'The agent directory does not match what this device trusts.',
    'The agents are already under Passhold’s key.',
    'The agents have not all moved to Passhold’s new key yet.',
    'The codes do not match. Start enrollment again.',
    'The free plan’s agent requests for today are used up. They start again at 00:00 UTC.',
    'The item keys have not been replaced yet.',
    'The list of machines does not check out. Nothing is shown.',
    'The machines changed on another device. Try again.',
    'The server acknowledged log entries this machine did not send.',
    'The server sent pages that do not follow each other.',
    'The server sent something older than this machine has seen.',
    'There is no such machine.',
    'There is no such vault.',
    'This account has reached its daily agent request limit. Try again at 00:00 UTC.',
    'This account has reached its daily machine creation limit. Try again at 00:00 UTC.',
    'This account was restored. Enroll this machine again in Passhold.',
    'This invitation has expired. Start enrollment again.',
    'This machine has expired. Enroll it again in Passhold.',
    'This machine has reached its hourly request limit. Try again in 12 seconds.',
    'This machine is already confirmed.',
    'This machine sends its log at most once a minute. Try again in 12 seconds.',
    'This machine was removed.',
    'This machine’s log is still kept.',
    'This machine’s token was replaced. Use the new token.',
    'This plan allows up to 12 agent vaults.',
    'This plan allows up to 12 machines.',
    'This request expired or was already answered.',
    'Three requests were denied. Resume this machine in Passhold.',
    'Turn agents on in Passhold first.',
    'What a start over put aside can only be read.',
    // Passhold Send and Inbox messages (never shown by Keyrook Authenticator).
    'Free accounts allow Sends up to 7 days.',
    'Free accounts allow up to 12 opens per Send.',
    'Sending files is part of Premium.',
    'That inbox entry already exists.',
    'The inbox is full. Accept or dismiss waiting items in Passhold first.',
    'You have reached the active Send limit for your plan.',
    'The server returned an inbox receipt for another entry.',
  ]);

  // In the core, anything thrown. The server's sentences come from its kit,
  // below: only what goes back to a browser, a refusal from a route or a
  // provider's, relayed — its start-up and backup messages are for the
  // operator's terminal.
  const thrown = /new (?:Error|DecryptionError)\(\s*(['`])((?:(?!\1).)+)\1/g;

  const translated = (text: string) =>
    // A template's values are matched by shape: try it with a number in.
    INTERNAL.has(text.replace(/\$\{[^}]+\}/g, '12')) || knownMessage(text.replace(/\$\{[^}]+\}/g, '12')) !== null;

  it('has a translation for every sentence @authx/core sends', () => {
    const dir = resolve(REPO, 'packages/core/src');
    const missing: string[] = [];
    for (const file of files(dir, ['.ts'])) {
      for (const match of readFileSync(file, 'utf8').matchAll(thrown)) {
        if (!translated(match[2]!)) missing.push(`${relative(REPO, file)}: ${match[2]}`);
      }
    }
    expect(missing).toEqual([]);
  });

  // The account server and @keyrook/account are keyrook-account's. Its kit
  // lists every sentence they can show a person, found with the same two
  // patterns as above (vendor/keyrook-account-kit, copied by `npm run
  // account`). The published source has no kit, and nothing of the server's
  // to translate.
  const KIT_MESSAGES = resolve(REPO, 'vendor/keyrook-account-kit/messages.json');
  it.skipIf(!existsSync(KIT_MESSAGES))('has a translation for every sentence the account server sends', () => {
    const { server, account } = JSON.parse(readFileSync(KIT_MESSAGES, 'utf8')) as { server: string[]; account: string[] };
    expect(server.length).toBeGreaterThan(0);
    const missing = [...server.map((text) => `server: ${text}`), ...account.map((text) => `account: ${text}`)].filter(
      (entry) => !translated(entry.slice(entry.indexOf(': ') + 2)),
    );
    expect(missing).toEqual([]);
  });
});

/**
 * Text a person reads, written straight into a component. Each of these was
 * once a sentence that stayed English in a German page.
 */
describe('the pages', () => {
  const ATTRIBUTES = new Set(['label', 'title', 'placeholder', 'aria-label', 'description', 'hint', 'subtitle', 'alt', 'footnote', 'badge', 'cancelLabel', 'withoutNativeReader', 'term', 'detail']);
  /** Not words: names, units, a code, an example key. */
  const ALLOWED = /^(?:[\s\d.,:;·•–—+%×/()[\]{}|→←↑↓▲▼'"“”‘’!?#&*@=_-]|AES-256-GCM|Alt|Shift|A|GitHub|Google|SHA-?\d*|otpauth:\/\/[\w/:.?=&@%-]*|JBSW[\w ]*|[X-]{4,}|000000|Keyrook|\d+ s)*$/;

  /**
   * Never shown: a failure of the browser's own key store, which leaves the
   * vault locked rather than saying anything; and an English message that
   * only travels with a key that is shown instead.
   */
  const QUIET = new Set([
    'Could not open the key store.',
    'Key store request failed.',
    'Key store transaction aborted.',
    'No response from the background service worker.',
  ]);

  /** Three or more words from a capital: how every sentence on these pages begins. */
  const SENTENCE = /^[A-Z][a-z’']+(?:[ ,][\w’'.,—-]+){2,}/;

  function hardcoded(file: string): string[] {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const found: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isJsxText(node)) {
        const text = node.getText().trim();
        if (/[A-Za-z]{2,}/.test(text) && !ALLOWED.test(text)) found.push(text);
      }
      // A sentence anywhere else: in a ternary, a state setter, a table.
      if (
        ts.isStringLiteralLike(node) &&
        SENTENCE.test(node.text) &&
        !ts.isImportDeclaration(node.parent) &&
        !knownMessage(node.text) &&
        !QUIET.has(node.text)
      ) {
        found.push(node.text);
      }
      if (ts.isJsxAttribute(node) && ATTRIBUTES.has(node.name.getText()) && node.initializer) {
        const value = ts.isStringLiteral(node.initializer)
          ? node.initializer.text
          : ts.isJsxExpression(node.initializer) && node.initializer.expression && ts.isStringLiteralLike(node.initializer.expression)
            ? node.initializer.expression.text
            : null;
        if (value && /[a-z]{3,}/.test(value) && !ALLOWED.test(value)) found.push(`${node.name.getText()}="${value}"`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found.map((text) => `${relative(REPO, file)}: ${text}`);
  }

  // The screens, and what each app wraps them in: its entry points, its host.
  it('say nothing that is not in a language file', () => {
    const sources = [resolve(ROOT, 'src'), resolve(REPO, 'apps/extension/src')];
    const pages = sources.flatMap((dir) => files(dir, ['.tsx', '.ts'])).filter(
      (file) =>
        !file.includes('/i18n/') &&
        !file.includes('/background/') &&
        !file.endsWith('.d.ts') &&
        // Service names, generated from the icon sets.
        !file.endsWith('brand-icons.ts'),
    );
    expect(pages.flatMap(hardcoded)).toEqual([]);
  });
});
