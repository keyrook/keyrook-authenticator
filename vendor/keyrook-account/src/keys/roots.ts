/**
 * The roots a device has trusted, in the order it took them, kept by the
 * device itself.
 *
 * The password and a passkey open whatever root the server still keeps a
 * wrap of, and a product's pin on the server names a root without saying
 * when: either can hand a device a root it moved off. So the record a device
 * keeps is the only word on which root is current, and it only grows. A root
 * it moved off is never taken back, whatever opens it. A root it never had is
 * taken only on the recovery key typed on this device or a code two screens
 * compared, never on the password or a passkey alone: those open an older
 * root as readily as the newest.
 */
import { assertRootPublicKey } from './root.js';

/** How the person confirmed a root this device never had. */
export type RootConfirmation = 'recovery-key' | 'code' | 'made-here';

/** Where a root stands against a device's record: the last one taken, one it moved off, or one it never had. */
export type RootStanding = 'current' | 'older' | 'new';

/** The most roots a record keeps: far more than any account changes its root. */
const MOST_ROOTS = 1024;

/** A root this device moved off, opened again: never taken back. */
export class OlderRootRefused extends Error {
  constructor() {
    super('This is an account key this device moved off. It is not taken back.');
    this.name = 'OlderRootRefused';
  }
}

/** A root this device never had, opened by the password or a passkey alone. */
export class NewRootUnconfirmed extends Error {
  constructor() {
    super('This account key is new to this device. Type your recovery key here, or compare a code with a device already on it.');
    this.name = 'NewRootUnconfirmed';
  }
}

/** A record as a device stored it, checked before it is believed: a list of distinct root public halves. */
export async function assertRootRecord(roots: unknown): Promise<string[]> {
  if (!Array.isArray(roots) || roots.length > MOST_ROOTS) throw new Error('Malformed root record.');
  const seen = new Set<string>();
  for (const root of roots) {
    if (typeof root !== 'string' || seen.has(root)) throw new Error('Malformed root record.');
    await assertRootPublicKey(root);
    seen.add(root);
  }
  return [...roots] as string[];
}

export function rootStanding(roots: readonly string[], root: string): RootStanding {
  const at = roots.lastIndexOf(root);
  if (at === -1) return 'new';
  return at === roots.length - 1 ? 'current' : 'older';
}

/**
 * The record once `root` is taken: unchanged for the current root, one longer
 * for a new root the person confirmed. An older root, or a new one nobody
 * confirmed, is refused. A device with no record yet takes the root it
 * opened: nothing it holds can tell an older root from the newest.
 */
export function takeRoot(roots: readonly string[], root: string, confirmedBy?: RootConfirmation): string[] {
  if (roots.length === 0) return [root];
  const standing = rootStanding(roots, root);
  if (standing === 'current') return [...roots];
  if (standing === 'older') throw new OlderRootRefused();
  if (!confirmedBy) throw new NewRootUnconfirmed();
  return [...roots, root];
}
