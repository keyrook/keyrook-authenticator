/**
 * A key's chain: each binding names the key it replaced, so a device that
 * holds one key takes another only if a line of bindings, each made by the
 * root it holds now, leads from its own key to the new one. A higher
 * generation alone moves nobody: a stale device that binds its old key at a
 * number a server chose descends from nothing an up-to-date device holds.
 */
import { toBase64, utf8 } from '../util/bytes.js';
import { checkBinding, makeBinding, type BindingKind, type KeyBinding } from './binding.js';
import type { AccountRoot } from './root.js';

/** Where a binding is said: the account, the kind, and the product or family; nothing for the contact key. */
export interface ChainPlace {
  kind: BindingKind;
  accountId: string;
  subject: string;
}

/** Whether the root made this binding, for this place. Wire generations must be positive safe integers, never strings. */
export function bindingChecks(root: AccountRoot, place: ChainPlace, binding: KeyBinding): Promise<boolean> {
  if (typeof binding.generation !== 'number' || !Number.isSafeInteger(binding.generation) || binding.generation < 1) {
    return Promise.resolve(false);
  }
  return checkBinding(root, { ...place, generation: binding.generation, value: binding.value, previous: binding.previous }, binding.tag);
}

/**
 * The links from the key named `from` to `to`, oldest first, each checked
 * with `root`, each one generation above the last; null when no such line
 * exists among `links`. `to` is included; `from`'s own binding is not. A
 * `from` whose generation is not known yet (a key taken over a pairing)
 * takes the line wherever it starts from that key.
 */
export async function chainFrom(
  root: AccountRoot,
  place: ChainPlace,
  from: { value: string; generation: number | null },
  to: KeyBinding,
  links: readonly KeyBinding[],
): Promise<KeyBinding[] | null> {
  const path: KeyBinding[] = [];
  let at = to;
  // At most one step per link offered, and one more for `to`: a loop of bindings ends here.
  for (let step = 0; step <= links.length; step++) {
    if (!(await bindingChecks(root, place, at))) return null;
    path.unshift(at);
    if (at.previous === from.value) {
      if (from.generation !== null && at.generation !== from.generation + 1) return null;
      return path;
    }
    if (at.previous === '' || at.generation <= 1) return null;
    // Every link that could be the one before, each checked in turn: a server can offer a forged one beside the real.
    const candidates = links.filter((link) => link.value === at.previous && link.generation === at.generation - 1);
    let next: KeyBinding | null = null;
    for (const candidate of candidates) {
      if (await bindingChecks(root, place, candidate)) {
        next = candidate;
        break;
      }
    }
    if (!next) return null;
    at = next;
  }
  return null;
}

/**
 * Whether `head`, the root's word for a key, descends from the key named
 * `from`: the key a device held was replaced by its owner, not swapped. A
 * key whose line does not reach back to it is another key, however high its
 * generation.
 */
export async function succeeds(root: AccountRoot, place: ChainPlace, from: string | undefined, head: KeyBinding | undefined, links: readonly KeyBinding[]): Promise<boolean> {
  if (!from || !head || head.value === from) return false;
  return (await chainFrom(root, place, { value: from, generation: null }, head, links)) !== null;
}

/**
 * The line of bindings that ends at `head`, walked back through `links` as
 * far as each one before checks, oldest first, `head` included. Null when
 * `head` itself does not check. What a device that held no key keeps of a
 * chain once it takes the key at its head.
 */
export async function chainBack(root: AccountRoot, place: ChainPlace, head: KeyBinding, links: readonly KeyBinding[]): Promise<KeyBinding[] | null> {
  if (!(await bindingChecks(root, place, head))) return null;
  const path: KeyBinding[] = [head];
  let at = head;
  for (let step = 0; step < links.length && at.previous !== '' && at.generation > 1; step++) {
    let next: KeyBinding | null = null;
    for (const candidate of links.filter((link) => link.value === at.previous && link.generation === at.generation - 1)) {
      if (await bindingChecks(root, place, candidate)) {
        next = candidate;
        break;
      }
    }
    if (!next) break;
    path.unshift(next);
    at = next;
  }
  return path;
}

/**
 * A chain said again by a new root: each link with the same generation, key
 * and previous, so a device a few replacements behind can still walk it once
 * it holds the new root. Only links the old root made are carried.
 */
export async function carryChain(
  from: AccountRoot,
  to: AccountRoot,
  place: ChainPlace,
  chain: readonly KeyBinding[],
): Promise<KeyBinding[]> {
  const carried: KeyBinding[] = [];
  for (const link of chain) {
    if (!(await bindingChecks(from, place, link))) continue;
    const { generation, value, previous } = link;
    carried.push({ generation, value, previous, tag: await makeBinding(to, { ...place, generation, value, previous }) });
  }
  return carried;
}

/** The bindings of `chain` that check under `root`, in order: what a device carries, or keeps, of a chain. */
export async function checkedLinks(root: AccountRoot, place: ChainPlace, chain: readonly KeyBinding[]): Promise<KeyBinding[]> {
  const kept: KeyBinding[] = [];
  for (const link of chain) if (await bindingChecks(root, place, link)) kept.push(link);
  return kept;
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
  );
}

/**
 * A root box in one spelling, digested: what a member or contact binding is
 * stored against, since such a box can be sealed again without any
 * generation moving. The server digests the box it holds the same way.
 */
export async function rootBoxDigest(box: unknown): Promise<string> {
  const bytes = utf8(JSON.stringify(sorted(box)));
  return toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource)));
}
