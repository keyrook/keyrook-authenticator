import { useEffect, useMemo, useRef, useState } from 'react';
import {
  buildOtpUri,
  canShowInPasshold,
  domainsToRecord,
  editableFamilyVaults,
  familyVaultsOf,
  hasFamilyActivity,
  isValidBase32,
  matchBrand,
  MAX_RECOVERY_CODES,
  mergeRecoveryCodes,
  liveGroups,
  liveItems,
  parseRecoveryCodesText,
  passholdLinkShown,
  restorableDeleted,
  sortItems,
  type FamilyVaultRef,
  type Group,
  type LinkStatus,
  type RecoveryCode,
  type VaultData,
  type VaultItem,
} from '@authx/core';
import { host } from '../host.js';
import type { Mutate } from '../lib/protocol.js';
import { AddSheet } from '../popup/AddSheet.js';
import { BrandMark } from '../components/BrandMark.js';
import { FamilyNotices, VaultSwitcher, type ActiveVault } from '../components/FamilyNotices.js';
import { ICON_ACCEPT, prepareIcon } from '../components/icon-upload.js';
import { ServiceField } from '../components/ServiceField.js';
import { CheckIcon, CopyIcon, PlusIcon, QrIcon, SearchIcon, TrashIcon } from '../components/icons.js';
import { ShareOrMove } from '../components/ShareCodes.js';
import { Button, Callout, Field, cx } from '../components/primitives.js';
import { GroupsPanel } from './GroupsPanel.js';
import { PageHeader, Section, Toggle } from './Section.js';
import { accountPageUrl } from '../lib/links.js';
import { errorText } from '../i18n/error-text.js';
import { useT } from '../i18n/react.js';
import { useBack } from '../lib/back.js';
import { titleOf } from '../i18n/titles.js';

export function AccountsPanel({
  data,
  mutate,
  scanOnOpen = false,
  onScanOpened,
}: {
  data: VaultData;
  mutate: Mutate;
  /** Open straight onto the camera: the popup sent the user here to grant it. */
  scanOnOpen?: boolean;
  onScanOpened?: () => void;
}) {
  const t = useT();
  const [adding, setAdding] = useState<'choose' | 'camera' | null>(scanOnOpen ? 'camera' : null);

  useEffect(() => {
    if (scanOnOpen) onScanOpened?.();
    // Mount only: the request is taken the first time this panel appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [editing, setEditing] = useState<VaultItem | null>(null);
  const [sharing, setSharing] = useState<VaultItem | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const [activeVault, setActiveVault] = useState<ActiveVault>(null);

  const familyVaults = useMemo(() => familyVaultsOf(data), [data]);
  const editableShared = useMemo(() => editableFamilyVaults(data), [data]);
  const selectedShared = useMemo(
    () =>
      activeVault
        ? familyVaults.find((entry) => entry.orgId === activeVault.orgId && entry.vault.id === activeVault.vaultId) ?? null
        : null,
    [activeVault, familyVaults],
  );
  useEffect(() => {
    if (activeVault && !selectedShared) setActiveVault(null);
  }, [activeVault, selectedShared]);
  const canEditHere = selectedShared ? selectedShared.vault.canEdit : true;
  const familyActive = hasFamilyActivity(data);

  const sourceItems = selectedShared ? selectedShared.vault.items : data.items;
  const items = useMemo(
    () =>
      sortItems(
        selectedShared ? sourceItems.filter((item) => item.deletedAt === null) : liveItems(data),
        data.settings.sortBy,
      ),
    [selectedShared, sourceItems, data],
  );
  const [query, setQuery] = useState('');
  // The same match as the popup's search, so an account found there is found here.
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return items;
    return items.filter((item) => `${item.issuer} ${item.label} ${item.note}`.toLowerCase().includes(needle));
  }, [items, query]);
  // An entry with no key is the deletion of an account this vault never had,
  // which builds before 0.4 kept: nothing in it to bring back, so it is not
  // offered — restoring one made an account with no codes on every device.
  // Nor is one whose code is still live elsewhere here, as a code moved into
  // a shared vault is: it read as deleted, and Restore made a second account.
  const deleted = useMemo(
    () =>
      canEditHere
        ? restorableDeleted(
            sourceItems.filter((item) => item.deletedAt !== null && isValidBase32(item.secret)),
            data,
          ).sort((a, b) => b.deletedAt! - a.deletedAt!)
        : [],
    [canEditHere, sourceItems, data],
  );
  // Signed in, the removal reaches the other devices at their next sync; not
  // signed in, there are none yet, and it waits for sync to be switched on.
  const synced = Boolean(data.account.email) && data.account.plan === 'synced';

  return (
    <>
      <PageHeader
        title={t('accounts.title')}
        description={t('accounts.description')}
        action={
          canEditHere ? (
            <Button variant="primary" onClick={() => setAdding('choose')}>
              <PlusIcon /> {t('add.submit')}
            </Button>
          ) : undefined
        }
      />

      {familyVaults.length > 0 && (
        <VaultSwitcher
          vaults={familyVaults}
          active={activeVault}
          onSelect={(next) => {
            setActiveVault(next);
            setConfirmingDelete(null);
          }}
          className="mb-3"
        />
      )}

      {familyActive && <FamilyNotices data={data} mutate={mutate} className="mb-3" />}

      {selectedShared && !selectedShared.vault.canEdit && (
        <div className="mb-3">
          <Callout tone="info">{t('family.viewOnlyHint')}</Callout>
        </div>
      )}

      {/* Only once there is enough to search: an empty box over three
          accounts is clutter. */}
      {items.length > 5 && (
        <div className="relative mb-3">
          <SearchIcon className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-[16px] text-neutral-400" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('vault.search')}
            aria-label={t('vault.search')}
            className="h-10 w-full rounded-xl border border-neutral-200 bg-white ps-9 pe-3 text-[13.5px] placeholder:text-neutral-400 focus:border-brand-500 dark:border-neutral-800 dark:bg-neutral-900"
          />
        </div>
      )}

      <Section>
        {items.length === 0 ? (
          <p className="px-4 py-10 text-center text-[13px] text-neutral-400">
            {selectedShared ? t('family.empty') : t('accounts.empty')}
          </p>
        ) : shown.length === 0 ? (
          <p className="px-4 py-10 text-center text-[13px] text-neutral-400">{t('vault.noMatch', { query })}</p>
        ) : (
          <ul>
            {shown.map((item) => (
              <li
                key={item.id}
                // A phone's large text left a name five letters wide beside
                // three buttons: there they go under it instead.
                className="flex items-center gap-3.5 border-b border-neutral-100 px-4 py-3 last:border-b-0 app:flex-wrap app:gap-y-1 dark:border-neutral-900"
              >
                <BrandMark
                  issuer={item.issuer}
                  label={item.label}
                  domains={item.domains}
                  icon={item.icon}
                  size={30}
                />
                <div className="min-w-0 flex-1 app:min-w-[55%]">
                  <p dir="auto" className="truncate text-[13px] font-medium rtl:text-right">
                    {titleOf(item)}
                  </p>
                  <p className="truncate text-[12px] text-neutral-600 dark:text-neutral-400">
                    {/* With no issuer the title already is the label; saying
                        it again underneath is noise, as the popup knows. */}
                    {titleOf(item) !== item.label && (
                      <>
                        {item.label || '—'}
                        <span className="mx-1.5 text-neutral-300 dark:text-neutral-700">·</span>
                      </>
                    )}
                    {item.type === 'steam'
                      ? t('accounts.steam')
                      : t('accounts.digits', { type: item.type.toUpperCase(), digits: item.digits })}
                    {item.type === 'hotp'
                      ? t('accounts.counter', { counter: String(item.counter) })
                      : t('accounts.period', { seconds: item.period })}
                    {item.algorithm !== 'SHA1' && ` · ${item.algorithm}`}
                  </p>
                </div>

                {item.recoveryCodes && item.recoveryCodes.length > 0 && (
                  <span
                    className={cx(
                      'hidden shrink-0 rounded-full px-2 py-0.5 text-[11px] sm:inline',
                      item.recoveryCodes.some((entry) => !entry.used)
                        ? 'bg-neutral-100 text-neutral-600 dark:bg-neutral-900 dark:text-neutral-400'
                        : 'bg-yellow-100 text-yellow-800 dark:bg-yellow-500/15 dark:text-yellow-300',
                    )}
                  >
                    {t('editor.backupCodesLeft', {
                      remaining: item.recoveryCodes.filter((entry) => !entry.used).length,
                      total: item.recoveryCodes.length,
                    })}
                  </span>
                )}

                {item.domains.length > 0 && (
                  <span className="hidden shrink-0 rounded-full bg-neutral-100 px-2 py-0.5 text-[11px] text-neutral-600 sm:inline dark:bg-neutral-900 dark:text-neutral-400">
                    {item.domains[0]}
                    {item.domains.length > 1 && ` +${item.domains.length - 1}`}
                  </span>
                )}

                <div className="flex shrink-0 items-center gap-1.5 app:ms-auto">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setSharing(item)}
                    aria-label={t('accounts.moveNamed', { name: titleOf(item) })}
                    title={t('row.shareHint')}
                  >
                    <QrIcon />
                  </Button>
                  {canEditHere && (
                    <>
                      <Button size="sm" onClick={() => setEditing(item)}>
                        {t('accounts.edit')}
                      </Button>
                      {confirmingDelete === item.id ? (
                        <>
                          <Button
                            size="sm"
                            variant="danger"
                            onClick={async () => {
                              await mutate(
                                selectedShared
                                  ? { op: 'family/items/delete', orgId: selectedShared.orgId, vaultId: selectedShared.vault.id, id: item.id }
                                  : { op: 'items/delete', id: item.id },
                              );
                              setConfirmingDelete(null);
                            }}
                          >
                            {t('common.delete')}
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setConfirmingDelete(null)}>
                            {t('common.cancel')}
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={t('accounts.deleteNamed', { name: titleOf(item) })}
                          onClick={() => setConfirmingDelete(item.id)}
                        >
                          <TrashIcon />
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>

      {deleted.length > 0 && (
        <Section
          title={t('accounts.deleted.title')}
          description={t(synced ? 'accounts.deleted.descriptionSynced' : 'accounts.deleted.description')}
        >
          <ul>
            {deleted.map((item) => (
              <li
                key={item.id}
                className="flex items-center gap-4 border-b border-neutral-100 px-4 py-3 last:border-b-0 dark:border-neutral-900"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-medium text-neutral-600 line-through dark:text-neutral-400">
                    {titleOf(item)}
                  </p>
                  <p className="text-[12px] text-neutral-400 dark:text-neutral-500">
                    {t('accounts.deleted.on', { date: new Date(item.deletedAt!).toLocaleDateString(t.locale) })}
                  </p>
                </div>
                <Button
                  size="sm"
                  onClick={() =>
                    void mutate(
                      selectedShared
                        ? { op: 'family/items/restore', orgId: selectedShared.orgId, vaultId: selectedShared.vault.id, id: item.id }
                        : { op: 'items/restore', id: item.id },
                    )
                  }
                >
                  {t('accounts.restore')}
                </Button>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {!selectedShared && <GroupsPanel data={data} mutate={mutate} />}

      {adding && canEditHere && (
        <Modal onClose={() => setAdding(null)}>
          <AddSheet
            hostname={null}
            onAdd={(newItems) =>
              mutate(
                selectedShared
                  ? { op: 'family/items/add', orgId: selectedShared.orgId, vaultId: selectedShared.vault.id, items: newItems }
                  : { op: 'items/add', items: newItems },
              )
            }
            onClose={() => setAdding(null)}
            initialMode={adding}
            // Options is a real tab, so it survives the camera permission
            // prompt stealing focus. The popup does not, and does not ask.
            camera
            pageScan={false}
            existing={sourceItems}
          />
        </Modal>
      )}

      {sharing && (
        <Modal size="fit" onClose={() => setSharing(null)}>
          <div className="p-6">
            <h2 className="text-[16px] font-semibold">{t('accounts.moveNamed', { name: titleOf(sharing) })}</h2>
            {sharing.issuer && sharing.label && (
              <p className="mt-0.5 mb-4 text-[12.5px] text-neutral-600 dark:text-neutral-400">{sharing.label}</p>
            )}
            <div className={sharing.issuer && sharing.label ? '' : 'mt-4'}>
              <ShareOrMove item={sharing} />
            </div>
            <div className="mt-4 flex justify-end">
              <Button size="sm" variant="ghost" onClick={() => setSharing(null)}>
                {t('common.close')}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {editing && canEditHere && (
        <Modal size="form" onClose={() => setEditing(null)}>
          <ItemEditor
            item={editing}
            groups={selectedShared ? [] : liveGroups(data)}
            link={selectedShared ? undefined : passholdLinkOf(data)}
            sharedVaults={selectedShared ? undefined : editableShared}
            onMoveToFamily={
              selectedShared
                ? undefined
                : async (orgId, vaultId) => {
                    await mutate({ op: 'family/items/moveToFamily', id: editing.id, orgId, vaultId });
                    setEditing(null);
                  }
            }
            onSave={async (patch) => {
              await mutate(
                selectedShared
                  ? { op: 'family/items/update', orgId: selectedShared.orgId, vaultId: selectedShared.vault.id, id: editing.id, patch }
                  : { op: 'items/update', id: editing.id, patch },
              );
              setEditing(null);
            }}
            onCancel={() => setEditing(null)}
          />
        </Modal>
      )}
    </>
  );
}

/**
 * The height is fixed, not fitted to content, because the add sheet lays itself
 * out absolutely inside it. So it comes in two sizes. The account editor needs
 * about 820px to show every field; at the add sheet's 560px it was cut off at
 * "Note", its Group and setup key below with no scrollbar on macOS to say so.
 * Its own size fits it whole on most screens, and a smaller screen still
 * scrolls.
 */
const MODAL_HEIGHT = {
  sheet: 'h-[min(640px,calc(100vh-3rem))]',
  form: 'h-[min(840px,calc(100vh-3rem))]',
  // As tall as its content: a QR code and a few buttons.
  fit: 'max-h-[calc(100vh-3rem)] overflow-y-auto',
} as const;

export function Modal({
  children,
  onClose,
  size = 'sheet',
}: {
  children: React.ReactNode;
  onClose: () => void;
  size?: keyof typeof MODAL_HEIGHT;
}) {
  useBack(true, onClose);
  return (
    // A dialog is cut paper laid on the page: an ink line round it and a hard
    // shadow down and to the right. In dark mode the shadow is black on night
    // and separates nothing, so a heavier scrim and a lighter line do.
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-6 animate-fade-in dark:bg-black/70"
      onClick={onClose}
      role="presentation"
    >
      <div
        className={cx(
          'relative w-full max-w-[420px] overflow-hidden rounded-2xl bg-white shadow-floating ring-1 ring-neutral-900 dark:bg-neutral-900 dark:ring-neutral-600',
          MODAL_HEIGHT[size],
        )}
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        {children}
      </div>
    </div>
  );
}

/**
 * What the editor says of the link to Passhold, if anything: core's
 * `passholdLinkShown`, which says nothing while the server sells no plans
 * unless the link is open.
 */
export function passholdLinkOf(data: VaultData): LinkStatus | undefined {
  return passholdLinkShown(data);
}

export function ItemEditor({
  item,
  groups,
  link,
  sharedVaults,
  onMoveToFamily,
  onSave,
  onCancel,
}: {
  item: VaultItem;
  groups: Group[];
  /** The account's link to Passhold, when there is one to speak of. */
  link?: LinkStatus;
  /** Editable family collections this personal item can be moved into. */
  sharedVaults?: FamilyVaultRef[];
  onMoveToFamily?: (orgId: string, vaultId: string) => Promise<void>;
  onSave: (patch: Partial<VaultItem>) => Promise<void>;
  onCancel: () => void;
}) {
  const t = useT();
  const [inPasshold, setInPasshold] = useState(item.inPasshold === true);
  const [moveTarget, setMoveTarget] = useState(() =>
    sharedVaults && sharedVaults.length > 0 ? `${sharedVaults[0]!.orgId}:${sharedVaults[0]!.vault.id}` : '',
  );
  const [moving, setMoving] = useState(false);
  const [issuer, setIssuer] = useState(item.issuer);
  const [label, setLabel] = useState(item.label);
  const [note, setNote] = useState(item.note);
  const [groupId, setGroupId] = useState(item.groupId);
  const [domains, setDomains] = useState(item.domains.join(', '));
  const [icon, setIcon] = useState(item.icon);
  const [iconError, setIconError] = useState<string | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<RecoveryCode[]>(() => item.recoveryCodes ?? []);
  const [backupOpen, setBackupOpen] = useState(false);
  const [draftCodes, setDraftCodes] = useState('');
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);
  const pickIcon = useRef<HTMLInputElement>(null);
  const remainingBackup = recoveryCodes.filter((entry) => !entry.used).length;

  const commitDraftCodes = () => {
    const parsed = parseRecoveryCodesText(draftCodes);
    if (parsed.length === 0) return;
    setRecoveryCodes((prev) => mergeRecoveryCodes(prev, parsed));
    setDraftCodes('');
  };

  return (
    <form
      className="flex h-full flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        const finalCodes = draftCodes.trim()
          ? mergeRecoveryCodes(recoveryCodes, parseRecoveryCodesText(draftCodes))
          : recoveryCodes;
        void onSave({
          issuer: issuer.trim(),
          label: label.trim(),
          note: note.trim(),
          groupId,
          icon,
          recoveryCodes: finalCodes,
          // Only while the link is open: elsewhere the switch is not shown, and stays as it was.
          ...(link === 'open' ? { inPasshold } : {}),
          domains: domains
            .split(',')
            .map((entry) => entry.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
            .filter(Boolean),
        });
      }}
    >
      <header className="border-b border-neutral-100 px-5 py-4 dark:border-neutral-900">
        <h2 className="text-[15px] font-semibold">{t('editor.title')}</h2>
      </header>

      <div className="flex flex-1 flex-col gap-3 overflow-y-auto px-5 py-4 scrollarea">
        <div className="flex items-center gap-3.5">
          <BrandMark
            issuer={issuer}
            label={label}
            domains={item.domains}
            icon={icon}
            size={44}
          />
          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-medium">{t('editor.picture')}</p>
            <p className="mt-0.5 text-[12px] leading-relaxed text-neutral-600 dark:text-neutral-400">
              {icon ? t('editor.pictureOwn') : t('editor.pictureNone')}
            </p>
          </div>
          <div className="flex shrink-0 gap-2">
            <Button size="sm" onClick={() => pickIcon.current?.click()}>
              {icon ? t('editor.replace') : t('editor.choose')}
            </Button>
            {icon && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setIcon(null);
                  setIconError(null);
                }}
              >
                {t('common.remove')}
              </Button>
            )}
          </div>
          <input
            ref={pickIcon}
            type="file"
            accept={ICON_ACCEPT}
            className="hidden"
            onChange={async (event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (!file) return;
              setIconError(null);
              try {
                setIcon(await prepareIcon(file));
              } catch (cause) {
                setIconError(errorText(cause));
              }
            }}
          />
        </div>

        {iconError && <Callout tone="danger">{iconError}</Callout>}

        <ServiceField
          value={issuer}
          onChange={(next) => setIssuer(next)}
          onPick={(brand) => {
            // Only fill the websites field if the user has not curated it.
            // The settings tab has no page of the service open to go by.
            if (domains.trim().length === 0) setDomains(domainsToRecord(brand, null).join(', '));
          }}
        />
        <Field label={t('add.account')} value={label} onChange={(event) => setLabel(event.target.value)} />
        <Field
          label={t('editor.websites')}
          value={domains}
          onChange={(event) => setDomains(event.target.value)}
          placeholder={t('editor.websitesPlaceholder')}
          hint={t('editor.websitesHint')}
        />
        {link && canShowInPasshold(item) && (
          <div className="rounded-xl border border-neutral-200 p-3 dark:border-neutral-800">
            {link === 'open' ? (
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-[13px] font-medium">{t('link.show')}</p>
                  <p className="mt-0.5 text-[12px] text-neutral-600 dark:text-neutral-400">{t('link.showHint')}</p>
                </div>
                <Toggle
                  label={t('link.show')}
                  checked={inPasshold}
                  onChange={(next) => {
                    setInPasshold(next);
                    // Passhold matches a login by these, so a code with none
                    // gets its service's, here to see and change before saving.
                    const brand = matchBrand(issuer);
                    if (next && domains.trim().length === 0 && brand) setDomains(domainsToRecord(brand, null).join(', '));
                  }}
                />
              </div>
            ) : (
              <p className="text-[12px] leading-relaxed text-neutral-600 dark:text-neutral-400">
                {link === 'premium' ? (
                  t('link.premium')
                ) : (
                  <>
                    {t('link.off')}{' '}
                    <a
                      href={accountPageUrl('links')}
                      target="_blank"
                      rel="noreferrer"
                      className="font-medium text-neutral-800 underline underline-offset-2 dark:text-neutral-200"
                    >
                      {t('accountPage.open')}
                    </a>
                  </>
                )}
              </p>
            )}
          </div>
        )}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label={t('editor.note')} value={note} onChange={(event) => setNote(event.target.value)} />

          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="item-group"
              className="text-[13px] font-medium text-neutral-700 dark:text-neutral-300"
            >
              {t('editor.group')}
            </label>
            <select
              id="item-group"
              value={groupId ?? ''}
              onChange={(event) => setGroupId(event.target.value || null)}
              className="h-10 rounded-xl border border-neutral-200 bg-white px-2.5 text-sm dark:border-neutral-800 dark:bg-neutral-900"
            >
              <option value="">{t('editor.ungrouped')}</option>
              {groups.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
            </select>
          </div>
          {groups.length === 0 && (
            <p className="text-[12px] text-neutral-600 dark:text-neutral-400 sm:col-span-2">
              {t('editor.noGroups')}
            </p>
          )}
        </div>

        {sharedVaults && sharedVaults.length > 0 && onMoveToFamily && (
          <div className="rounded-xl border border-neutral-200 p-3 dark:border-neutral-800">
            <p className="text-[13px] font-medium">{t('family.moveTitle')}</p>
            <p className="mt-0.5 text-[12px] leading-relaxed text-neutral-600 dark:text-neutral-400">
              {t('family.moveHint')}
            </p>
            <div className="mt-2.5 flex items-center gap-2">
              <select
                value={moveTarget}
                onChange={(event) => setMoveTarget(event.target.value)}
                aria-label={t('family.moveTitle')}
                className="h-9 min-w-0 flex-1 rounded-lg border border-neutral-200 bg-white px-2.5 text-[13px] dark:border-neutral-700 dark:bg-neutral-900"
              >
                {sharedVaults.map((entry) => (
                  <option key={`${entry.orgId}:${entry.vault.id}`} value={`${entry.orgId}:${entry.vault.id}`}>
                    {entry.vault.name}
                  </option>
                ))}
              </select>
              <Button
                size="sm"
                variant="secondary"
                disabled={moving || !moveTarget}
                onClick={async () => {
                  const sep = moveTarget.indexOf(':');
                  if (sep < 0) return;
                  setMoving(true);
                  try {
                    await onMoveToFamily(moveTarget.slice(0, sep), moveTarget.slice(sep + 1));
                  } finally {
                    setMoving(false);
                  }
                }}
              >
                {t('family.moveButton')}
              </Button>
            </div>
          </div>
        )}

        {/* Sensitive per-account material grouped in one bordered card:
            single-use backup codes and the underlying setup key stay hidden
            until explicitly revealed. */}
        <div className="divide-y divide-neutral-200 rounded-xl border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
          <div className="px-3 py-2.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-[13px] font-medium">{t('editor.backupCodes')}</p>
                <p
                  className={cx(
                    'mt-0.5 text-[12px]',
                    recoveryCodes.length > 0 && remainingBackup === 0
                      ? 'text-yellow-700 dark:text-yellow-300'
                      : 'text-neutral-600 dark:text-neutral-400',
                  )}
                >
                  {recoveryCodes.length > 0
                    ? t('editor.backupCodesLeft', { remaining: remainingBackup, total: recoveryCodes.length })
                    : t('editor.backupCodesHint')}
                </p>
              </div>
              <Button size="sm" onClick={() => setBackupOpen((value) => !value)}>
                {backupOpen
                  ? t('editor.hide')
                  : recoveryCodes.length > 0
                    ? t('editor.reveal')
                    : t('editor.backupCodesAdd')}
              </Button>
            </div>
            {backupOpen && (
              <div className="mt-3 flex flex-col gap-2.5">
                {recoveryCodes.length > 0 && (
                  <ul className="flex flex-col gap-1.5">
                    {recoveryCodes.map((entry) => (
                      <li
                        key={entry.code}
                        className="flex items-center gap-2 rounded-lg bg-neutral-100 px-2.5 py-1.5 dark:bg-neutral-800/70"
                      >
                        <input
                          type="checkbox"
                          checked={entry.used}
                          aria-label={entry.used ? t('editor.backupCodesMarkUnused') : t('editor.backupCodesMarkUsed')}
                          onChange={() =>
                            setRecoveryCodes((prev) =>
                              prev.map((row) => (row.code === entry.code ? { ...row, used: !row.used } : row)),
                            )
                          }
                          className="h-4 w-4 shrink-0 cursor-pointer accent-brand-500"
                        />
                        <code
                          className={cx(
                            'code-digits min-w-0 flex-1 break-all text-[12.5px]',
                            entry.used && 'text-neutral-400 line-through dark:text-neutral-500',
                          )}
                        >
                          {entry.code}
                        </code>
                        <button
                          type="button"
                          onClick={() => {
                            void host().copy(entry.code);
                            setCopiedCode(entry.code);
                            setTimeout(() => setCopiedCode((cur) => (cur === entry.code ? null : cur)), 1400);
                          }}
                          aria-label={copiedCode === entry.code ? t('row.copied') : t('editor.backupCodesCopy')}
                          className={cx(
                            'rounded-md p-1 text-[14px] transition',
                            copiedCode === entry.code
                              ? 'text-green-600 dark:text-green-400'
                              : 'text-neutral-500 hover:bg-neutral-200 hover:text-neutral-800 dark:hover:bg-neutral-700 dark:hover:text-neutral-100',
                          )}
                        >
                          {copiedCode === entry.code ? <CheckIcon /> : <CopyIcon />}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setRecoveryCodes((prev) => prev.filter((row) => row.code !== entry.code))
                          }
                          aria-label={t('editor.backupCodesRemove')}
                          className="rounded-md p-1 text-[14px] text-neutral-500 transition hover:bg-neutral-200 hover:text-red-600 dark:hover:bg-neutral-700 dark:hover:text-red-300"
                        >
                          <TrashIcon />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {recoveryCodes.length < MAX_RECOVERY_CODES && (
                  <div className="flex flex-col gap-2">
                    <textarea
                      rows={3}
                      value={draftCodes}
                      onChange={(event) => setDraftCodes(event.target.value)}
                      placeholder={t('editor.backupCodesPlaceholder')}
                      aria-label={t('editor.backupCodesPlaceholder')}
                      className="code-digits w-full rounded-lg border border-neutral-200 bg-white px-2.5 py-2 text-[12px] placeholder:font-sans placeholder:text-neutral-400 focus:border-brand-500 dark:border-neutral-700 dark:bg-neutral-900"
                    />
                    <div className="flex justify-end">
                      <Button
                        size="sm"
                        disabled={draftCodes.trim().length === 0}
                        onClick={commitDraftCodes}
                      >
                        {t('editor.backupCodesAddButton')}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* "Setup key", the name the add sheet gives the same secret. This
              was once titled "Recovery key" — which is what Security calls the
              key that opens the whole vault. Two of the app's most sensitive
              things shared one name, and someone looking for the vault's could
              reveal this instead. */}
          <div className="px-3 py-2.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-[13px] font-medium">{t('editor.setupKey')}</p>
                <p className="mt-0.5 text-[12px] text-neutral-600 dark:text-neutral-400">
                  {t('editor.setupKeyHint')}
                </p>
              </div>
              <Button size="sm" onClick={() => setRevealed((value) => !value)}>
                {revealed ? t('editor.hide') : t('editor.reveal')}
              </Button>
            </div>
            {revealed && (
              <div className="mt-3 flex flex-col gap-2">
                <code className="block break-all rounded-lg bg-neutral-100 px-3 py-2 text-[12px] dark:bg-neutral-900">
                  {item.secret}
                </code>
                {/* No link can be made without a key; trying threw, and the page went blank. */}
                {isValidBase32(item.secret) && (
                  <code className="block break-all rounded-lg bg-neutral-100 px-3 py-2 text-[11px] text-neutral-600 dark:bg-neutral-900 dark:text-neutral-400">
                    {buildOtpUri(item)}
                  </code>
                )}
                <Callout tone="warning">
                  {t('editor.revealWarning')}
                </Callout>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* The shadow casts upward over the fields: on a screen too short for
          the whole form, it is the only sign — macOS hides scrollbars until
          they move — that there is more above the buttons. Hard, like every
          shadow in the brand. */}
      <footer
        className={cx(
          'relative flex justify-end gap-2 border-t border-neutral-200 px-5 py-4',
          'shadow-[0_-3px_0_var(--kr-neutral-100)] dark:border-neutral-700 dark:shadow-[0_-3px_0_var(--kr-neutral-800)]',
        )}
      >
        <Button onClick={onCancel}>{t('common.cancel')}</Button>
        <Button type="submit" variant="primary">
          {t('editor.save')}
        </Button>
      </footer>
    </form>
  );
}
