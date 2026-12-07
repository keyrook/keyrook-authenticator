import type { KdfParams, KeyBinding, RecoveryWrap, SealedBox, SignInProvider } from '@keyrook/account';
import type { OtpAlgorithm, OtpType } from '../otp/types.js';

/**
 * How the data key is protected at rest.
 *
 * - `device`: wrapped by a non-extractable key the browser holds for this
 *   installation. Nothing to type, and the raw key bytes are never reachable
 *   from JavaScript — but it is not hardware-bound, so a local attacker with
 *   file access and know-how can still recover it.
 * - `passphrase`: wrapped by a key derived from a master password. Stronger,
 *   and the only mode that can back zero-knowledge sync.
 */
export type ProtectionMode = 'device' | 'passphrase';

export interface VaultProtection {
  mode: ProtectionMode;
  /** Present for `passphrase` only. */
  kdf: KdfParams | null;
  wrappedKey: SealedBox;
}

/**
 * A master-password vault's second way in: a passkey — the computer's own
 * check of the person, or a security key — (vault/passkey-unlock.ts). All of
 * it safe to read; the key inside is wrapped by one only the passkey's PRF
 * answer makes.
 */
export interface VaultPasskeyUnlock {
  /** The passkey asked for, by id: never one the authenticator picks. */
  credentialId: string;
  /** What the passkey's PRF is asked about, base64: random, one per vault. */
  prfInput: string;
  /** The data key, wrapped by the key the PRF answer makes. */
  wrappedKey: SealedBox;
  createdAt: number;
}

/**
 * Ceiling on a stored custom icon.
 *
 * The sync server refuses a record whose encrypted box exceeds 64 KB, and
 * base64 inflates ciphertext by about a third — so the whole item has to stay
 * comfortably under that. 24 KB leaves room for everything else and is far more
 * than a 128px tile needs; anything approaching it means the re-encoder failed
 * to compress and the picture should be rejected rather than silently break
 * sync later.
 */
export const MAX_ICON_BYTES = 24 * 1024;

/** Bump when the decrypted payload shape changes; see `migrateVaultData`. */
export const VAULT_SCHEMA_VERSION = 1;
/** Bump when the on-disk envelope (kdf/wrapping) changes. */
export const VAULT_FILE_VERSION = 1;

/** One single-use backup/recovery code stored alongside a 2FA account. */
export interface RecoveryCode {
  code: string;
  used: boolean;
}

/** Bounds on stored backup codes so an item stays well under the 64 KB sync record limit. */
export const MAX_RECOVERY_CODES = 50;
export const MAX_RECOVERY_CODE_LENGTH = 64;

/**
 * Clean untrusted backup codes (from a backup file or a remote sync record).
 * Returns undefined when none survive so absent stays absent on existing items.
 */
export function normalizeRecoveryCodes(raw: unknown): RecoveryCode[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const clean: RecoveryCode[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rawCode = (entry as { code?: unknown }).code;
    if (typeof rawCode !== 'string') continue;
    const code = rawCode.trim().slice(0, MAX_RECOVERY_CODE_LENGTH);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    clean.push({ code, used: (entry as { used?: unknown }).used === true });
    if (clean.length >= MAX_RECOVERY_CODES) break;
  }
  return clean.length > 0 ? clean : undefined;
}

/**
 * Parse a pasted list of single-use backup codes (GitHub, Google, Discord, etc.).
 * Strips leading bullet/number markers, deduplicates, and caps at MAX_RECOVERY_CODES.
 */
export function parseRecoveryCodesText(text: string): RecoveryCode[] {
  const seen = new Set<string>();
  const out: RecoveryCode[] = [];
  for (const part of text.split(/[\r\n,;]+/)) {
    const cleaned = part
      .trim()
      .replace(/^(?:[-*•]+|\d+[.)])\s+/, '')
      .trim()
      .slice(0, MAX_RECOVERY_CODE_LENGTH);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push({ code: cleaned, used: false });
    if (out.length >= MAX_RECOVERY_CODES) break;
  }
  return out;
}

/** Append incoming backup codes without duplicating existing entries or exceeding the limit. */
export function mergeRecoveryCodes(
  existing: readonly RecoveryCode[] | undefined,
  incoming: readonly RecoveryCode[],
): RecoveryCode[] {
  const base = normalizeRecoveryCodes(existing) ?? [];
  const seen = new Set(base.map((entry) => entry.code));
  const merged = [...base];
  for (const entry of incoming) {
    const code = entry.code.trim().slice(0, MAX_RECOVERY_CODE_LENGTH);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    merged.push({ code, used: entry.used === true });
    if (merged.length >= MAX_RECOVERY_CODES) break;
  }
  return merged;
}

/**
 * One 2FA account.
 *
 * The sync-related fields (`rev`, `syncedRev`, `deletedAt`, `updatedAt`) are
 * present from v1 even though v1 ships local-only: retrofitting tombstones and
 * revisions onto an existing user base is the painful kind of migration.
 */
export interface VaultItem {
  id: string;
  type: OtpType;
  /** Service name, e.g. "GitHub". */
  issuer: string;
  /** Account within the service, e.g. "alice@example.com". */
  label: string;
  /** Base32. The one genuinely secret field. */
  secret: string;
  algorithm: OtpAlgorithm;
  digits: number;
  period: number;
  counter: number;
  /** Optional user note; never auto-filled anywhere. */
  note: string;
  /**
   * A picture the user chose for this account, as a `data:` URL, overriding
   * whatever mark the service would otherwise get.
   *
   * Stored inside the encrypted payload like everything else, so it syncs and
   * the server never sees it. Always a raster the app produced itself — see
   * `MAX_ICON_BYTES` and the note on re-encoding in the extension's uploader.
   */
  icon: string | null;
  groupId: string | null;
  favorite: boolean;
  /** Origins where this item should be offered for autofill, e.g. ["github.com"]. */
  domains: string[];
  /**
   * Shown in Passhold too, copied into the account's link between the two
   * apps (sync/link.ts). Absent on everything from before the link. The code
   * stays here whatever this says.
   */
  inPasshold?: boolean;
  /**
   * Single-use recovery/backup codes issued with this 2FA account, sealed
   * inside the encrypted vault payload. Absent when none are saved.
   */
  recoveryCodes?: RecoveryCode[];
  createdAt: number;
  updatedAt: number;
  /** Tombstone timestamp. Non-null items are hidden but retained for sync. */
  deletedAt: number | null;
  /** Incremented on every local mutation. */
  rev: number;
  /** Highest `rev` the server has acknowledged. `rev > syncedRev` means dirty. */
  syncedRev: number;
}

export interface Group {
  id: string;
  name: string;
  color: string | null;
  order: number;
  updatedAt: number;
  deletedAt: number | null;
  rev: number;
  syncedRev: number;
}

/**
 * Only two, because only two mean anything here. A "recently used" order would
 * need a per-code timestamp written on every copy, which is either sync churn
 * or a lie about what it sorts by.
 */
export type SortMode = 'added' | 'name';
export type ThemePreference = 'system' | 'light' | 'dark';

export interface VaultSettings {
  /** Minutes of inactivity before the key is dropped. 0 disables auto-lock. */
  autoLockMinutes: number;
  /** Blur codes until the user reveals them — useful on shared screens. */
  hideCodes: boolean;
  sortBy: SortMode;
  theme: ThemePreference;
  /** Offer to fill detected OTP fields on the active tab. */
  autofillEnabled: boolean;
}

export const DEFAULT_SETTINGS: VaultSettings = {
  autoLockMinutes: 15,
  hideCodes: false,
  sortBy: 'added',
  theme: 'system',
  autofillEnabled: true,
};

/**
 * The signed-in account, which doubles as the sync endpoint. `null` email means
 * the vault is local-only and subject to the free-tier item limit.
 */
export interface AccountState {
  email: string | null;
  plan: 'local' | 'synced';
  /**
   * How the account proves who signs in. Absent on vaults signed in before
   * 0.3, which are all password accounts.
   */
  method?: 'password' | 'provider';
  /** For a provider account: which one. */
  provider?: SignInProvider;
  /**
   * Keyrook Authenticator's key on the account, as this device last opened it
   * (keys per product). Absent while the account has no root — every account
   * made before 0.4 — when the vault key is the account's data key as before.
   */
  keys?: AccountKeyState;
}

/**
 * What this device vouches for of Authenticator's key (`sync/held.ts`): whether
 * it made the key, took it over a confirmed pairing, opened it from a box
 * whose binding checked, or held it before this build's grandfathering date.
 * `generation` is recorded only from a binding checked or made, never from
 * the server's box number alone; `chain` is the whole chain of bindings from
 * the root; `replacedChecks` are the key checks of keys this device replaced.
 */
export interface HeldBinding {
  vouched: boolean;
  generation: number | null;
  chain: KeyBinding[];
  replacedChecks: string[];
  /** True once a binding for this key has checked or been made under the current root. */
  bound: boolean;
  /** True while the account asked to replace this key and it has not been replaced yet. */
  mustReplace?: boolean;
  /** Digest of the exact product key this record vouches for (`productKeyDigest`). */
  digest?: string;
}

/**
 * What this device knows of the account's keys. The root is the one it
 * pinned, and `rootsLeft` are every root it moved off before it (oldest
 * first): a server that later reports an older root, or none, is refused.
 */
export interface AccountKeyState {
  accountId: string;
  /** The root's public half this device trusts. */
  root: string;
  /** Roots this vault moved off, oldest first: never taken back. */
  rootsLeft?: string[];
  rootGeneration: number;
  keyGeneration: number;
  /** When the recovery key was last seen protecting this product, or null. */
  sheetVerifiedAt: number | null;
  /**
   * What this device vouches for of the current vault key. Absent on vaults
   * written before this build: grandfathered only while this build first ran
   * before `GRANDFATHER_UNTIL`.
   */
  held?: HeldBinding;
  /**
   * The key this one replaced, raw, while records sealed under it may still
   * be on the server: kept until every record has gone up under the new one.
   * Inside the sealed payload, like every secret here.
   */
  previousKey?: string;
  /**
   * True when `previousKey` is named in the root's chain (an ordinary key
   * replacement), false when "Secure" replaced an unconfirmed key: nothing
   * except items moves across from an unvouched key.
   */
  previousKeyVouched?: boolean;
}

export const DEFAULT_ACCOUNT: AccountState = {
  email: null,
  plan: 'local',
};

export interface SyncState {
  /** Stable per-installation id; the server uses it to attribute changes. */
  deviceId: string;
  /** Server revision this device has fully caught up to. */
  serverRev: number;
  lastSyncAt: number | null;
  /**
   * `issuedAt` of the newest account recovery-kit state this device has
   * applied or uploaded; 0 when the account has none that it knows of. A
   * state no newer than this is a replay and is ignored. Equal to the local
   * kit's `createdAt` exactly when that kit is also the account's.
   */
  recoveryAt?: number;
  /**
   * A freshly issued recovery key kept sealed inside the encrypted vault until
   * its owner confirms they saved it, so signing up with an empty vault does
   * not trap them before adding their first code. Never synced to the server,
   * and cleared as soon as the key is saved or replaced.
   */
  pendingRecoveryKey?: string;
  /**
   * The server's history this device is in step with. Absent until the first
   * sync. A different value means the server was restored from a backup.
   */
  epoch?: string;
  /** The link to Passhold, as this device last saw it (sync/link.ts). Absent until a cycle first asks. */
  link?: PassholdLink;
  /**
   * Whether the server said it sells plans (`offered`, `GET /account/billing`)
   * when a cycle last asked; absent before it first answers. While it does
   * not, nothing of the link is said here unless the link is open
   * (`passholdLinkShown`): the server's word, never a date in the code.
   */
  plansOffered?: boolean;
}

/** Whether the account's link to Passhold is on: `off` until the account page turns it on, `premium` while the plan does not hold it. */
export type LinkStatus = 'open' | 'off' | 'premium';

/** What this device knows of the link. Its own, like the rest of `SyncState`: never synced. */
export interface PassholdLink {
  status: LinkStatus;
  /** Which link key the rest is about. A link turned off and on again has a new one, and this device starts again. */
  key?: string;
  /** How far this device has read the link's records. */
  serverRev: number;
  epoch?: string;
  /**
   * Each record of the link as this device last read or wrote it: its
   * revision, and a digest of the code (null once deleted). A code here that
   * differs is a change to send; a record above its revision, one to take.
   */
  records: Record<string, { rev: number; sum: string | null }>;
}

/** Someone the family's roster dropped since this device last looked. */
export interface FamilyDeparture {
  accountId: string;
  /** Their display name or email when noticed, falling back to accountId. */
  name: string;
  at: number;
}

/** Someone in the family whose key this device has not pinned yet. */
export interface FamilyComparePrompt {
  accountId: string;
  name: string;
  memberKey: string;
  code: string;
}

/** One shared 2FA collection in a family. */
export interface FamilyCollectionVault {
  id: string;
  name: string;
  /** False when the person is set to view-only on this collection. */
  canEdit: boolean;
  items: VaultItem[];
}

/** What this device holds of one family, sealed inside the encrypted vault. */
export interface FamilyVaultState {
  orgId: string;
  name: string;
  role: 'owner' | 'member';
  /** What this device pinned of the family's roster, sealed under this app's key. */
  pinned: SealedBox | null;
  serverRev: number;
  epoch?: string;
  /** True when this app has no box of the member key yet (unlock with password or account page). */
  needsRoot?: boolean;
  /** Set when a member's key changed and must be compared before taking anything from them. */
  compare?: FamilyComparePrompt;
  /** People who left the family, shown until dismissed. */
  left: FamilyDeparture[];
  /** Shared 2FA collections of this app that the person opens. */
  vaults: FamilyCollectionVault[];
}

/** The decrypted contents of the vault. Never leaves memory unencrypted. */
export interface VaultData {
  schemaVersion: number;
  items: VaultItem[];
  groups: Group[];
  settings: VaultSettings;
  account: AccountState;
  sync: SyncState;
  /** Shared 2FA vaults from the account's family, absent when not in one. */
  families?: FamilyVaultState[];
}

/**
 * The at-rest envelope. Everything outside `payload` and `wrappedKey` is
 * plaintext, so it must stay free of anything that identifies the user.
 */
export interface VaultFile {
  format: 'authx.vault';
  version: number;
  /** Stable id, bound into the AEAD as associated data. */
  id: string;
  protection: VaultProtection;
  /** Null until the user issues a recovery kit. */
  recovery: RecoveryWrap | null;
  /**
   * Opening with Touch ID, Windows Hello and the like. Absent or null when
   * not turned on; a file from before it says nothing.
   */
  platformUnlock?: VaultPasskeyUnlock | null;
  /** Opening with a security key and its PIN, the same way, beside it. */
  securityKeyUnlock?: VaultPasskeyUnlock | null;
  /** `VaultData`, encrypted under the data key. */
  payload: SealedBox;
  createdAt: number;
  updatedAt: number;
}

export function isVaultFile(value: unknown): value is VaultFile {
  if (typeof value !== 'object' || value === null) return false;
  const file = value as Partial<VaultFile>;
  return (
    file.format === 'authx.vault' &&
    typeof file.version === 'number' &&
    typeof file.id === 'string' &&
    typeof file.protection === 'object' &&
    file.protection !== null &&
    typeof file.payload === 'object'
  );
}

/** Display name for an item, falling back sensibly when fields are blank. */
export function itemTitle(item: Pick<VaultItem, 'issuer' | 'label'>): string {
  return item.issuer || item.label || 'Untitled';
}

export function itemSubtitle(item: Pick<VaultItem, 'issuer' | 'label'>): string {
  return item.issuer ? item.label : '';
}

/**
 * Whether a value is safe to render as an account's picture.
 *
 * Only raster data URLs the app could have produced. SVG is excluded on
 * purpose: it can carry script and external references, and nothing here needs
 * it — every stored icon has been through a canvas and come out as pixels.
 */
export function isStoredIcon(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value) &&
    value.length <= MAX_ICON_BYTES
  );
}
