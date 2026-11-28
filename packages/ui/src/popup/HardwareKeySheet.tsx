import { useCallback, useEffect, useState } from 'react';
import { formatCode, totpWindow } from '@authx/core';
import { BrandMark } from '../components/BrandMark.js';
import { CountdownRing } from '../components/CountdownRing.js';
import { useCopy, useNow } from '../components/hooks.js';
import { ArrowLeftIcon, CheckIcon, CopyIcon, KeyIcon, RefreshIcon } from '../components/icons.js';
import { Button, Callout, Spinner, cx } from '../components/primitives.js';
import { host, type HardwareOathEntry } from '../host.js';
import { errorText } from '../i18n/error-text.js';
import { useT } from '../i18n/react.js';
import { useBack } from '../lib/back.js';
import { BackgroundError } from '../lib/protocol.js';

type Phase = 'checking' | 'unsupported' | 'disabled' | 'scanning' | 'ready' | 'error';

/**
 * Reads YKOATH 2FA codes from an NFC hardware security key (YubiKey, Keyrook
 * Key, Nitrokey, etc.) on Android. Secrets never leave the security key: each
 * TOTP step expires cleanly and prompts a fresh tap when needed.
 */
export function HardwareKeySheet({ onClose }: { onClose: () => void }) {
  const t = useT();
  const reader = host().hardwareOath;
  const [phase, setPhase] = useState<Phase>('checking');
  const [entries, setEntries] = useState<HardwareOathEntry[]>([]);
  const [readAt, setReadAt] = useState<number>(0);
  const [singleTarget, setSingleTarget] = useState<HardwareOathEntry | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = useNow();
  const { copiedId, copy } = useCopy();

  const close = useCallback(() => {
    void reader?.cancelScan();
    onClose();
  }, [reader, onClose]);

  useBack(true, close);

  const startScan = useCallback(async () => {
    if (!reader) {
      setPhase('unsupported');
      return;
    }
    setError(null);
    setSingleTarget(null);
    setPhase('checking');
    const availability = await reader.isAvailable();
    if (!availability.supported) {
      setPhase('unsupported');
      return;
    }
    if (!availability.enabled) {
      setPhase('disabled');
      return;
    }
    setPhase('scanning');
    try {
      const result = await reader.scanCodes(Math.floor(Date.now() / 1000));
      setEntries(result.entries);
      setReadAt(result.timestamp);
      setPhase('ready');
    } catch (cause) {
      if (cause instanceof BackgroundError && cause.key === 'error.nfc.cancelled') return;
      if (typeof cause === 'object' && cause !== null && 'key' in cause && (cause as { key?: string }).key === 'error.nfc.cancelled') {
        return;
      }
      setError(errorText(cause));
      setPhase('error');
    }
  }, [reader]);

  const calculateSingle = useCallback(
    async (entry: HardwareOathEntry) => {
      if (!reader) return;
      setError(null);
      setSingleTarget(entry);
      setPhase('scanning');
      try {
        const result = await reader.calculateOne({
          id: entry.id,
          isHotp: entry.kind === 'hotp',
          period: entry.period,
          timestamp: Math.floor(Date.now() / 1000),
        });
        setEntries((prev) =>
          prev.map((row) => (row.id === entry.id ? { ...row, code: result.code } : row)),
        );
        setReadAt(result.timestamp);
        setSingleTarget(null);
        setPhase('ready');
      } catch (cause) {
        if (typeof cause === 'object' && cause !== null && 'key' in cause && (cause as { key?: string }).key === 'error.nfc.cancelled') {
          setSingleTarget(null);
          setPhase('ready');
          return;
        }
        setSingleTarget(null);
        setError(errorText(cause));
        setPhase('error');
      }
    },
    [reader],
  );

  useEffect(() => {
    void startScan();
    return () => {
      void reader?.cancelScan();
    };
  }, [startScan, reader]);

  const nowSec = Math.floor(now / 1000);
  const titleOfEntry = (entry: HardwareOathEntry) => entry.issuer || entry.account || entry.id;
  const isExpired = (entry: HardwareOathEntry) =>
    entry.kind === 'totp' &&
    entry.code !== null &&
    readAt > 0 &&
    Math.floor(nowSec / entry.period) !== Math.floor(readAt / entry.period);

  return (
    <div className="fixed inset-0 z-30 flex flex-col bg-white animate-fade-in dark:bg-neutral-950">
      <header className="flex min-h-16 items-center gap-1 border-b border-neutral-100 px-2 dark:border-neutral-900">
        <button
          type="button"
          onClick={close}
          aria-label={t('common.back')}
          className="grid h-12 w-12 shrink-0 place-items-center rounded-full text-[24px] text-neutral-700 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-900"
        >
          <ArrowLeftIcon />
        </button>
        <h1 className="min-w-0 flex-1 truncate text-[19px] font-medium">{t('nfc.title')}</h1>
        {phase === 'ready' && (
          <button
            type="button"
            onClick={() => void startScan()}
            aria-label={t('nfc.scanAgain')}
            title={t('nfc.scanAgain')}
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full text-[20px] text-neutral-600 active:bg-neutral-100 dark:text-neutral-300 dark:active:bg-neutral-900"
          >
            <RefreshIcon />
          </button>
        )}
      </header>

      <div className="flex-1 overflow-y-auto px-5 py-6 scrollarea">
        {phase === 'checking' && (
          <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
            <Spinner className="h-6 w-6 text-brand-500" />
          </div>
        )}

        {phase === 'unsupported' && (
          <div className="mx-auto max-w-sm pt-10">
            <Callout tone="warning">{t('error.nfc.unsupported')}</Callout>
          </div>
        )}

        {phase === 'disabled' && (
          <div className="mx-auto flex max-w-sm flex-col gap-4 pt-10">
            <Callout tone="warning">{t('error.nfc.disabled')}</Callout>
            <Button variant="primary" onClick={() => void startScan()}>
              {t('nfc.tryAgain')}
            </Button>
          </div>
        )}

        {phase === 'scanning' && (
          <div className="mx-auto flex max-w-sm flex-col items-center gap-5 pt-14 text-center">
            <div className="grid h-24 w-24 place-items-center rounded-full bg-brand-50 text-[40px] text-brand-600 ring-8 ring-brand-500/10 dark:bg-brand-500/15 dark:text-brand-300">
              <KeyIcon />
            </div>
            <div>
              <h2 className="text-[18px] font-semibold">
                {singleTarget
                  ? t('nfc.holdForOne', { name: titleOfEntry(singleTarget) })
                  : t('nfc.holdTitle')}
              </h2>
              <p className="mt-1.5 text-[14px] leading-relaxed text-neutral-600 dark:text-neutral-400">
                {t('nfc.holdBody')}
              </p>
            </div>
            <Button
              variant="secondary"
              onClick={() => {
                void reader?.cancelScan();
                if (singleTarget && entries.length > 0) {
                  setSingleTarget(null);
                  setPhase('ready');
                } else {
                  close();
                }
              }}
            >
              {t('common.cancel')}
            </Button>
          </div>
        )}

        {phase === 'error' && (
          <div className="mx-auto flex max-w-sm flex-col gap-4 pt-10">
            <Callout tone="danger">{error ?? t('error.nfc.failed')}</Callout>
            <div className="flex gap-2">
              <Button variant="primary" className="flex-1" onClick={() => void startScan()}>
                {t('nfc.tryAgain')}
              </Button>
              <Button variant="secondary" onClick={close}>
                {t('common.close')}
              </Button>
            </div>
          </div>
        )}

        {phase === 'ready' && (
          <>
            <p className="mb-3 text-[12.5px] text-neutral-500 dark:text-neutral-400">
              {t('nfc.readOnlyNote')}
            </p>
            {entries.length === 0 ? (
              <p className="py-12 text-center text-[14px] text-neutral-500 dark:text-neutral-400">
                {t('nfc.empty')}
              </p>
            ) : (
              <ul className="-mx-5 divide-y divide-neutral-100 dark:divide-neutral-900">
                {entries.map((entry) => {
                  const expired = isExpired(entry);
                  const window_ = totpWindow(entry.period, now);
                  const canTapToCopy = entry.code !== null && !expired;
                  const copied = copiedId === entry.id;
                  return (
                    <li key={entry.id} className="flex items-center gap-3.5 px-5 py-3">
                      <BrandMark issuer={entry.issuer} label={entry.account} domains={[]} icon={null} size={38} />
                      <div className="min-w-0 flex-1">
                        <p dir="auto" className="truncate text-[14.5px] font-medium text-neutral-900 dark:text-neutral-100">
                          {titleOfEntry(entry)}
                        </p>
                        {entry.issuer && entry.account && (
                          <p dir="auto" className="truncate text-[12.5px] text-neutral-500 dark:text-neutral-400">
                            {entry.account}
                          </p>
                        )}
                        {canTapToCopy ? (
                          <button
                            type="button"
                            onClick={() => void copy(entry.id, entry.code!)}
                            className="code-digits mt-0.5 text-start text-[26px] leading-tight font-semibold tracking-[0.06em] text-brand-600 dark:text-brand-300"
                          >
                            {formatCode(entry.code!)}
                          </button>
                        ) : expired ? (
                          <p className="mt-1 text-[12.5px] text-yellow-700 dark:text-yellow-300">
                            {t('nfc.expired')}
                          </p>
                        ) : (
                          <p className="mt-1 text-[12.5px] text-neutral-500 dark:text-neutral-400">
                            {entry.kind === 'hotp' ? t('nfc.hotpPrompt') : t('nfc.touchPrompt')}
                          </p>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {canTapToCopy ? (
                          <>
                            <button
                              type="button"
                              onClick={() => void copy(entry.id, entry.code!)}
                              aria-label={copied ? t('row.copied') : t('row.copy')}
                              className={cx(
                                'grid h-10 w-10 place-items-center rounded-full text-[18px]',
                                copied
                                  ? 'text-green-600 dark:text-green-400'
                                  : 'text-neutral-500 active:bg-neutral-100 dark:text-neutral-400 dark:active:bg-neutral-800',
                              )}
                            >
                              {copied ? <CheckIcon /> : <CopyIcon />}
                            </button>
                            {entry.kind === 'totp' && (
                              <CountdownRing remaining={window_.remaining} period={entry.period} />
                            )}
                          </>
                        ) : (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() =>
                              void (expired ? startScan() : calculateSingle(entry))
                            }
                          >
                            {t('nfc.tapKey')}
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>

      {copiedId && (
        <div
          role="status"
          className="pointer-events-none fixed start-5 bottom-6 z-40 rounded-xl bg-neutral-900 px-4 py-3 text-[13.5px] font-medium text-white shadow-raised animate-fade-in dark:bg-neutral-100 dark:text-neutral-900"
        >
          {t('row.copied')}
        </div>
      )}
    </div>
  );
}
