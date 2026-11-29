import { useState } from 'react';
import { recoveryKitDocument } from '@authx/core';
import { CheckIcon } from '../components/icons.js';
import { Button, Callout } from '../components/primitives.js';
import { host } from '../host.js';
import { useT } from '../i18n/react.js';

/**
 * A freshly issued recovery key.
 *
 * Saving it takes one clear action — downloading the sheet (or printing /
 * sharing it on a phone) unlocks Continue at once; copying it or writing it on
 * paper unlocks Continue with a single confirmation box. When `onDefer` is
 * offered, the caller keeps the key sealed inside the vault until its owner
 * saves it later.
 */
export function RecoveryKeySheet({
  recoveryKey,
  onDone,
  onDefer,
  wide = false,
  apart,
}: {
  recoveryKey: string;
  onDone: () => void;
  /** Optional "Save later" path when the key stays sealed inside the vault. */
  onDefer?: () => void;
  /** Full-width actions, for a narrow card rather than a settings row. */
  wide?: boolean;
  /**
   * What, with this key, opens the account — the email, or the Google or
   * GitHub account it signs in with — to say it must be kept apart from.
   * Absent for a vault signed in to nothing, whose key opens only itself.
   */
  apart?: 'password' | 'provider';
}) {
  const t = useT();
  const [downloaded, setDownloaded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [confirmed, setConfirmed] = useState(false);

  function downloadSheet() {
    void host().saveFile(
      'keyrook-recovery-key.txt',
      new Blob([recoveryKitDocument(recoveryKey)], { type: 'text/plain' }),
    );
    setDownloaded(true);
    setConfirmed(true);
  }

  function printSheet() {
    host().print();
    setConfirmed(true);
  }

  function copyKey() {
    void host().copy(recoveryKey);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    // Printed alone: the stylesheet hides the rest of the page and the buttons.
    <div className="recovery-print flex flex-col gap-3">
      <code className="code-digits block rounded-xl bg-neutral-100 px-4 py-3.5 text-center text-[15px] font-semibold dark:bg-neutral-900">
        <KeyHalves recoveryKey={recoveryKey} />
      </code>
      {/* Grown to fill the card, and wrapped rather than squeezed: in a long
          language three labels do not fit one row of a narrow card. */}
      <div className={wide ? 'flex flex-wrap gap-2 [&>*]:grow' : 'flex flex-wrap gap-2'}>
        <Button variant={downloaded ? 'secondary' : 'primary'} onClick={downloadSheet}>
          {downloaded && <CheckIcon className="text-green-700 dark:text-green-300" />}
          {downloaded ? t('sheet.downloaded') : t('sheet.download')}
        </Button>
        <Button onClick={printSheet}>{t('sheet.print')}</Button>
        <Button onClick={copyKey}>
          {copied && <CheckIcon className="text-green-700 dark:text-green-300" />}
          {copied ? t('row.copied') : t('sheet.copy')}
        </Button>
      </div>
      <Callout tone="warning">
        {apart === 'provider' ? t('sheet.apartProvider') : apart === 'password' ? t('sheet.apart') : t('sheet.once')}
      </Callout>
      <label className="flex cursor-pointer items-center gap-2.5 text-[13px] text-neutral-700 select-none dark:text-neutral-300">
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)}
          className="h-4 w-4 rounded accent-brand-600"
        />
        <span>{t('sheet.kept')}</span>
      </label>
      <div className={wide ? 'flex flex-col gap-2' : 'flex flex-wrap items-center gap-2'}>
        <Button
          variant="primary"
          className={wide ? 'w-full' : undefined}
          disabled={!confirmed}
          onClick={onDone}
        >
          {t('common.continue')}
        </Button>
        {onDefer && (
          <Button variant="ghost" className={wide ? 'w-full' : undefined} onClick={onDefer}>
            {t('sheet.saveLater')}
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * The key in two halves of four groups, so a narrow box breaks it between
 * groups rather than inside one — a sheet copied by hand from "…E4GE-Y" and
 * "5AD…" is a key typed wrong later.
 */
function KeyHalves({ recoveryKey }: { recoveryKey: string }) {
  const groups = recoveryKey.split('-');
  const middle = Math.ceil(groups.length / 2);
  return (
    <>
      <span className="inline-block">{groups.slice(0, middle).join('-')}-</span>
      <span className="inline-block">{groups.slice(middle).join('-')}</span>
    </>
  );
}
