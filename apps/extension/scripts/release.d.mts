/** What the phone app's build reads of release.mjs, for one answer on both apps. */
export function accountPageFor(syncApiUrl: string): string;
/** The site the account's passkeys belong to, for that server: the phone app asks Credential Manager for its passkeys. */
export function accountRpFor(syncApiUrl: string): string;
