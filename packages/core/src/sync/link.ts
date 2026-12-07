/**
 * The account's link to Passhold (keyrook-account's docs/link.md): a store
 * of its own, under a key only the two apps hold. A code whose switch is on
 * here is copied into it, and Passhold shows it beside the login for the same
 * website; switched off, the copy is deleted. What Passhold adds is taken
 * into this vault, so a code is never only in Passhold. The account page
 * alone turns the link on.
 *
 * A link record has the id of the account it copies, so two of this app's
 * devices taking the same code in make one account, not two.
 *
 * A deletion in the link only switches the code off here: the code stays. A
 * deletion carries nothing but its seal, so one from Passhold looks like a
 * switch turned off on another of this app's devices — and taking either as
 * "delete the code" would let a race between two devices delete it
 * everywhere.
 *
 * Pure, like the engine: no storage, no timers. Run after a cycle's pull, so
 * this device has every account the account holds before it compares.
 */
import {
  openLink,
  PASSHOLD,
  pullLink,
  pushLink,
  resolveConflict,
  sealLinkCode,
  type HttpSyncAdapter,
  type LinkCode,
  type LinkRecord,
  type OpenLink,
  type ProductKey,
} from '@keyrook/account';
import { matchBrand } from '../brand/registry.js';
import { canonicalSecret, isValidBase32 } from '../util/base32.js';
import { toHex, utf8, wipe } from '../util/bytes.js';
import type { PassholdLink, LinkStatus, VaultData, VaultItem } from '../vault/model.js';
import { normalizeItem, updateItem } from '../vault/vault.js';

/** The other app of the link. */
export const LINKED_APP = PASSHOLD;

/** What a link record's id may be: its seal binds it, and refuses anything else. */
const LINK_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** As many as one push takes. */
const BATCH = 100;
/** Websites a code carries for Passhold to match logins against. */
const MAX_WEBSITES = 16;

/**
 * Whether Passhold can show this account's code. Passhold makes time-based
 * codes alone: a counter or Steam's letters would show a wrong one there.
 */
export function canShowInPasshold(item: Pick<VaultItem, 'id' | 'type' | 'secret'>): boolean {
  return item.type === 'totp' && isValidBase32(item.secret) && LINK_ID.test(item.id);
}

/**
 * What a page says of the link, if anything: the switch while it is open;
 * while it is off or not on the plan, a word that sends a person to the
 * account page or names Premium, only while the server sells plans. Before
 * that the page has no Linked apps to send anyone to, and a paid plan is not
 * named at all: production refuses the link's routes to everyone until plans
 * go on sale, and that refusal says Premium. Passhold 0.3.1 asks the same
 * question of the same answer. Only on an account with keys per product: one
 * made before them has no root, and so no link.
 */
export function passholdLinkShown(data: Pick<VaultData, 'account' | 'sync'>): LinkStatus | undefined {
  if (data.account.plan !== 'synced' || !data.account.keys) return undefined;
  const status = data.sync.link?.status;
  if (status === 'open') return status;
  return status && data.sync.plansOffered === true ? status : undefined;
}

/** The websites Passhold matches this code by: the account's own, or else its service's. */
export function websitesOf(item: Pick<VaultItem, 'issuer' | 'domains'>): string[] {
  if (item.domains.length > 0) return item.domains.slice(0, MAX_WEBSITES);
  return (matchBrand(item.issuer)?.domains ?? []).slice(0, MAX_WEBSITES);
}

/** The code as this vault wants the link to hold it; null when it should hold none. */
export function linkCodeOf(item: VaultItem): LinkCode | null {
  if (!item.inPasshold || item.deletedAt !== null || !canShowInPasshold(item)) return null;
  return {
    secret: canonicalSecret(item.secret),
    algorithm: item.algorithm,
    digits: item.digits,
    period: item.period,
    issuer: item.issuer,
    label: item.label,
    websites: websitesOf(item),
    from: 'authenticator',
  };
}

/**
 * A digest of what a code says, whichever app wrote it: the same code
 * written by Passhold is no change to send back.
 */
async function sumOf(code: LinkCode | null): Promise<string | null> {
  if (!code) return null;
  const text = JSON.stringify([
    String(code.secret).toUpperCase().replace(/[^A-Z2-7]/g, ''),
    code.algorithm,
    code.digits,
    code.period,
    code.issuer,
    code.label,
    code.websites,
  ]);
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(text) as BufferSource))).slice(0, 32);
}

/** Which link key this is, so a link made again under another is noticed. */
async function keyIdOf(key: CryptoKey): Promise<string> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
  try {
    return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', raw as BufferSource))).slice(0, 32);
  } finally {
    wipe(raw);
  }
}

const ALGORITHMS = new Set(['SHA1', 'SHA256', 'SHA512']);
/** Two labels at least: `example.com`, not `com`. */
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

/**
 * A code from the link, made safe to keep: the other app holds the link key,
 * but what it wrote is still checked like a backup's. Null for one that
 * could never make a code.
 */
function usable(code: LinkCode): LinkCode | null {
  if (typeof code.secret !== 'string' || !isValidBase32(code.secret)) return null;
  const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, 256) : '');
  return {
    secret: canonicalSecret(code.secret),
    algorithm: ALGORITHMS.has(code.algorithm) ? code.algorithm : 'SHA1',
    digits: Number.isInteger(code.digits) && code.digits >= 6 && code.digits <= 10 ? code.digits : 6,
    period: Number.isInteger(code.period) && code.period > 0 && code.period <= 300 ? code.period : 30,
    issuer: text(code.issuer),
    label: text(code.label),
    // Taken in as the account's recorded websites, which the shortcut fills
    // on unseen: a host name each, never a pattern or a bare suffix.
    websites: code.websites
      .filter((site): site is string => typeof site === 'string' && site.length <= 253 && HOST.test(site.toLowerCase()))
      .map((site) => site.toLowerCase())
      .slice(0, MAX_WEBSITES),
    from: text(code.from),
  };
}

const sameList = (one: readonly string[], other: readonly string[]) =>
  one.length === other.length && one.every((entry, index) => entry === other[index]);

export interface LinkOutcome {
  data: VaultData;
  status: LinkStatus;
  /** Accounts this pass added or changed here, which the next cycle sends to this app's other devices. */
  changed: number;
  pushed: number;
  /** Records that would not open, or held no usable code: set aside, never acted on. */
  rejected: number;
}

export interface LinkOptions {
  api: HttpSyncAdapter;
  /** This app's key on the account. */
  productKey: ProductKey;
  /** The key it replaced, while that is kept: the link key is sealed again under the new one. */
  previousKey?: CryptoKey;
  /** Called right before pushing link records; returning false skips pushing cleanly. */
  beforePush?: () => Promise<boolean>;
  maxPages?: number;
}

/** One pass over the link: read what changed there, take it in, send what changed here. */
export async function syncLink(data: VaultData, options: LinkOptions): Promise<LinkOutcome> {
  const { api, productKey, previousKey, maxPages = 100 } = options;
  const known = data.sync.link;
  const opened = await openLink(api, productKey, LINKED_APP, previousKey);

  if (opened.status !== 'open') {
    // Off: the link and every record in it are gone, and so is what this
    // device knew of them; turned on again, every code switched on goes up
    // again. Premium: nothing was deleted, and it is all there again when
    // the plan comes back. Either way every code is still here.
    const link: PassholdLink =
      opened.status === 'off' ? { status: 'off', serverRev: 0, records: {} } : { ...(known ?? { serverRev: 0, records: {} }), status: 'premium' };
    return { data: { ...data, sync: { ...data.sync, link } }, status: opened.status, changed: 0, pushed: 0, rejected: 0 };
  }

  const open: OpenLink = opened.link;
  const key = await keyIdOf(open.key);
  const fresh = known?.key !== key;
  const records: PassholdLink['records'] = fresh ? {} : { ...known.records };
  let since = fresh ? 0 : known.serverRev;
  let epoch = fresh ? undefined : known.epoch;
  let working = data;
  let changed = 0;
  let pushed = 0;
  let rejected = 0;

  const itemOf = (id: string) => working.items.find((item) => item.id === id);
  const change = (id: string, patch: Partial<VaultItem>) => {
    working = updateItem(working, id, patch);
    changed += 1;
  };

  /**
   * A record newer than this device last saw. A code with a change here not
   * yet sent clashes with it, and is settled as a sync settles a clash; a
   * clean one takes it.
   */
  const take = async (record: LinkRecord) => {
    const seen = records[record.id];
    if (seen && record.rev <= seen.rev) return;
    const theirs = record.value ? usable(record.value) : null;
    if (record.value && !theirs) {
      // Read past, and never taken: a code of this device's own under its id
      // still goes up over it.
      records[record.id] = { rev: record.rev, sum: seen ? seen.sum : null };
      rejected += 1;
      return;
    }
    const item = itemOf(record.id);
    const mine = item ? await sumOf(linkCodeOf(item)) : null;
    const pending = mine !== (seen ? seen.sum : null);
    const sum = await sumOf(theirs);
    records[record.id] = { rev: record.rev, sum };

    if (
      pending &&
      item &&
      resolveConflict({ updatedAt: item.updatedAt, deleted: mine === null }, { updatedAt: record.updatedAt, deleted: record.deleted }) === 'local'
    ) {
      // This device's goes up, a revision above theirs.
      return;
    }
    if (!theirs) {
      if (item?.inPasshold) change(item.id, { inPasshold: false });
      return;
    }
    if (mine === sum) return;
    if (!item) {
      // Added in Passhold, or by another of this app's devices before its
      // account reached this one: kept here, under the same id.
      const taken = normalizeItem({
        id: record.id,
        type: 'totp',
        issuer: theirs.issuer,
        label: theirs.label,
        secret: theirs.secret,
        algorithm: theirs.algorithm,
        digits: theirs.digits,
        period: theirs.period,
        domains: theirs.websites,
        rev: 1,
        syncedRev: 0,
      });
      working = { ...working, items: [...working.items, { ...taken, inPasshold: true }] };
      changed += 1;
      return;
    }
    change(item.id, {
      issuer: theirs.issuer,
      label: theirs.label,
      secret: theirs.secret,
      algorithm: theirs.algorithm,
      digits: theirs.digits,
      period: theirs.period,
      inPasshold: true,
      // Passhold shows it, so it is not deleted here.
      deletedAt: null,
      // Websites the service's own already gave are not written in as the account's.
      ...(sameList(theirs.websites, websitesOf(item)) ? {} : { domains: theirs.websites }),
    });
  };

  /** After a restore: the revision of each record the server still holds. */
  let held: Map<string, number> | null = null;
  for (let page = 0; page < maxPages; page++) {
    let pulled = await pullLink(api, open, { since, epoch: epoch ?? null });
    if (page === 0 && pulled.restored) {
      // The server's history is not the one this device read: read it all
      // again, and send back whatever it lost.
      held = new Map();
      if (since !== 0) pulled = await pullLink(api, open, { since: 0 });
    }
    epoch = pulled.epoch;
    for (const record of pulled.records) {
      held?.set(record.id, record.rev);
      await take(record);
    }
    for (const record of pulled.unreadable) held?.set(record.id, record.rev);
    rejected += pulled.unreadable.length;
    since = pulled.serverRev;
    if (!pulled.hasMore) break;
  }
  if (held) {
    for (const [id, seen] of Object.entries(records)) {
      // A digest no code has: whatever this device holds goes up again.
      if (seen.sum !== null && (held.get(id) ?? 0) < seen.rev) records[id] = { rev: seen.rev, sum: '' };
    }
  }

  const writes: { id: string; rev: number; value: LinkCode | null; updatedAt: number; sum: string | null }[] = [];
  const present = new Set<string>();
  for (const item of working.items) {
    if (!LINK_ID.test(item.id)) continue;
    present.add(item.id);
    const code = linkCodeOf(item);
    const sum = await sumOf(code);
    const seen = records[item.id];
    if (sum === (seen ? seen.sum : null)) continue;
    writes.push({ id: item.id, rev: (seen?.rev ?? 0) + 1, value: code, updatedAt: item.updatedAt, sum });
  }
  // Gone from this vault altogether — purged long after deletion: its copy goes too.
  for (const [id, seen] of Object.entries(records)) {
    if (!present.has(id) && seen.sum !== null) writes.push({ id, rev: seen.rev + 1, value: null, updatedAt: Date.now(), sum: null });
  }

  if (writes.length > 0 && (!options.beforePush || (await options.beforePush()))) {
    for (let start = 0; start < writes.length; start += BATCH) {
      const batch = writes.slice(start, start + BATCH);
      const sealed = await Promise.all(batch.map((write) => sealLinkCode(open, write)));
      // The cursor stays where the pull left it: what the other app wrote
      // between that pull and this push is read next time.
      const result = await pushLink(api, open, sealed, since);
      const sent = new Map(batch.map((write) => [write.id, write]));
      for (const { id, rev } of result.accepted) {
        records[id] = { rev, sum: sent.get(id)?.sum ?? null };
        pushed += 1;
      }
      for (const record of result.conflicts) await take(record);
      rejected += result.unreadable.length;
    }
  }

  const link: PassholdLink = { status: 'open', key, serverRev: since, ...(epoch !== undefined ? { epoch } : {}), records };
  return { data: { ...working, sync: { ...working.sync, link } }, status: 'open', changed, pushed, rejected };
}
