import { useState } from 'react';
import type { FamilyVaultRef, VaultData } from '@authx/core';
import { host } from '../host.js';
import { errorText } from '../i18n/error-text.js';
import { useT } from '../i18n/react.js';
import { accountPageUrl } from '../lib/links.js';
import { send, type Mutate } from '../lib/protocol.js';
import { LockIcon, UsersIcon } from './icons.js';
import { PasswordField } from './password.js';
import { Button, Callout, cx } from './primitives.js';

export type ActiveVault = { orgId: string; vaultId: string } | null;

/**
 * Compact horizontal vault switcher shown only when the account has at least
 * one shared family 2FA collection. Solo users never see this strip.
 */
export function VaultSwitcher({
  vaults,
  active,
  onSelect,
  className,
}: {
  vaults: FamilyVaultRef[];
  active: ActiveVault;
  onSelect: (next: ActiveVault) => void;
  className?: string;
}) {
  const t = useT();
  if (vaults.length === 0) return null;

  const isSelected = (orgId: string, vaultId: string) =>
    active !== null && active.orgId === orgId && active.vaultId === vaultId;

  return (
    <div
      role="tablist"
      aria-label={t('family.vaultsLabel')}
      className={cx(
        'flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        className,
      )}
    >
      <button
        type="button"
        role="tab"
        aria-selected={active === null}
        onClick={() => onSelect(null)}
        className={cx(
          'inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-medium transition-colors',
          active === null
            ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
            : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800',
        )}
      >
        {t('family.personal')}
      </button>
      {vaults.map(({ orgId, vault }) => {
        const selected = isSelected(orgId, vault.id);
        return (
          <button
            key={`${orgId}:${vault.id}`}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onSelect({ orgId, vaultId: vault.id })}
            className={cx(
              'inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-medium transition-colors',
              selected
                ? 'bg-brand-600 text-white dark:bg-brand-500 dark:text-white'
                : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800',
            )}
          >
            <UsersIcon className="h-3.5 w-3.5 shrink-0" />
            <span className="max-w-[140px] truncate">{vault.name}</span>
            {!vault.canEdit && (
              <LockIcon className="h-3 w-3 shrink-0 opacity-75" aria-label={t('family.viewOnly')} />
            )}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Surfaces actionable family notices:
 * - someone left the family (roster drop) so secrets can be rotated
 * - a member's key changed and must be compared on two screens before trusting
 * - this app needs the family key handed over once (password or account page)
 */
export function FamilyNotices({
  data,
  mutate,
  className,
}: {
  data: VaultData;
  mutate: Mutate;
  className?: string;
}) {
  const t = useT();
  const families = data.families ?? [];
  const [passwords, setPasswords] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorByOrg, setErrorByOrg] = useState<Record<string, string>>({});

  const hasAny = families.some((f) => f.left.length > 0 || f.needsRoot || f.compare);
  if (!hasAny) return null;

  const hasPassword = data.account.method !== 'provider';

  return (
    <div className={cx('flex flex-col gap-2', className)}>
      {families.map((family) => {
        const err = errorByOrg[family.orgId];
        return (
          <div key={family.orgId} className="flex flex-col gap-2 empty:hidden">
            {family.left.length > 0 && (
              <Callout tone="warning">
                <p className="font-medium">
                  {t('family.leftTitle', {
                    names: family.left.map((d) => d.name).join(', '),
                    family: family.name,
                  })}
                </p>
                <p className="mt-0.5 text-[12px]">{t('family.leftBody')}</p>
                <div className="mt-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void mutate({ op: 'family/dismissLeft', orgId: family.orgId })}
                  >
                    {t('family.dismiss')}
                  </Button>
                </div>
              </Callout>
            )}

            {family.compare && (
              <Callout tone="warning">
                <p className="font-medium">
                  {t('family.compareTitle', { name: family.compare.name })}
                </p>
                <p className="mt-0.5 text-[12px]">
                  {t('family.compareBody', { name: family.compare.name })}
                </p>
                <div className="mt-2 flex flex-wrap gap-1.5 font-mono text-[13px] font-semibold">
                  {family.compare.code.split('-').map((group, idx) => (
                    <span
                      key={idx}
                      className="rounded-md bg-white/80 px-2 py-0.5 ring-1 ring-yellow-300 dark:bg-neutral-900/80 dark:ring-yellow-500/40"
                    >
                      {group}
                    </span>
                  ))}
                </div>
                {err && <p className="mt-1.5 text-[12px] text-red-600 dark:text-red-300">{err}</p>}
                <div className="mt-2.5 flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busyId === `trust:${family.orgId}`}
                    onClick={async () => {
                      setBusyId(`trust:${family.orgId}`);
                      setErrorByOrg((prev) => ({ ...prev, [family.orgId]: '' }));
                      try {
                        await send({
                          type: 'family/trustMember',
                          orgId: family.orgId,
                          accountId: family.compare!.accountId,
                          memberKey: family.compare!.memberKey,
                        });
                      } catch (cause) {
                        setErrorByOrg((prev) => ({ ...prev, [family.orgId]: errorText(cause) }));
                      } finally {
                        setBusyId(null);
                      }
                    }}
                  >
                    {t('family.compareMatch')}
                  </Button>
                </div>
              </Callout>
            )}

            {family.needsRoot && (
              <Callout tone="info">
                <p className="font-medium">{t('family.needsKeyTitle', { family: family.name })}</p>
                <p className="mt-0.5 text-[12px]">{t('family.needsKeyBody')}</p>
                {hasPassword ? (
                  <form
                    className="mt-2 flex flex-col gap-2"
                    onSubmit={async (event) => {
                      event.preventDefault();
                      const pwd = passwords[family.orgId] ?? '';
                      if (!pwd) return;
                      setBusyId(`unlock:${family.orgId}`);
                      setErrorByOrg((prev) => ({ ...prev, [family.orgId]: '' }));
                      try {
                        await send({ type: 'family/unlock', orgId: family.orgId, password: pwd });
                        setPasswords((prev) => ({ ...prev, [family.orgId]: '' }));
                      } catch (cause) {
                        setErrorByOrg((prev) => ({ ...prev, [family.orgId]: errorText(cause) }));
                      } finally {
                        setBusyId(null);
                      }
                    }}
                  >
                    <PasswordField
                      label={t('protect.accountPassword')}
                      value={passwords[family.orgId] ?? ''}
                      onChange={(value) =>
                        setPasswords((prev) => ({ ...prev, [family.orgId]: value }))
                      }
                      autoComplete="current-password"
                    />
                    {err && <p className="text-[12px] text-red-600 dark:text-red-300">{err}</p>}
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="primary"
                        type="submit"
                        disabled={busyId === `unlock:${family.orgId}` || !(passwords[family.orgId] ?? '')}
                      >
                        {t('family.unlockSubmit')}
                      </Button>
                      <button
                        type="button"
                        onClick={() => void host().openUrl(accountPageUrl('family'))}
                        className="text-[12px] font-medium underline underline-offset-2"
                      >
                        {t('family.openAccountPage')}
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="mt-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void host().openUrl(accountPageUrl('family'))}
                    >
                      {t('family.openAccountPage')}
                    </Button>
                  </div>
                )}
              </Callout>
            )}
          </div>
        );
      })}
    </div>
  );
}
