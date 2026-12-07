import { useState } from 'react';
import { errorText } from '../i18n/error-text.js';
import { useT } from '../i18n/react.js';
import { send, type KeySecureView, type KeyStanding } from '../lib/protocol.js';
import { PasswordField } from './password.js';
import { Button, Callout, Field, cx } from './primitives.js';

/**
 * Notices for Keyrook Authenticator's product key binding:
 * - `unconfirmed`: key opened from a box without a verified root binding; read-only until confirmed or secured here.
 * - `replace`: account asked to replace the key; read-only until the user supplies the password or recovery key.
 */
export function KeyNotices({
  standing,
  hasPassword,
  onDone,
  className,
}: {
  standing?: KeyStanding | undefined;
  hasPassword: boolean;
  onDone?: () => void;
  className?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<KeySecureView | null>(null);
  const [bySheet, setBySheet] = useState(!hasPassword);
  const [password, setPassword] = useState('');
  const [recoveryKey, setRecoveryKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!standing || standing === 'bound') return null;

  const reset = () => {
    setOpen(false);
    setView(null);
    setPassword('');
    setRecoveryKey('');
    setError(null);
  };

  const openSecure = async () => {
    setError(null);
    setBusy(true);
    try {
      const checked = await send({ type: 'key/secureView' });
      setView(checked);
      setBySheet(!hasPassword);
      setOpen(true);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const submitSecure = async () => {
    setError(null);
    setBusy(true);
    try {
      await send({
        type: 'key/secure',
        ...(bySheet ? { recoveryKey: recoveryKey.trim() } : { password }),
        andEnd: Boolean(view && (view.link || view.linkUnread)),
      });
      reset();
      onDone?.();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const submitReplace = async () => {
    setError(null);
    setBusy(true);
    try {
      await send({
        type: 'key/replace',
        ...(bySheet ? { recoveryKey: recoveryKey.trim() } : { password }),
      });
      reset();
      onDone?.();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const ready = bySheet ? recoveryKey.trim().length > 0 : password.length > 0;

  if (standing === 'unconfirmed') {
    const endsLink = Boolean(view && (view.link || view.linkUnread));
    return (
      <div data-testid="key-notices" className={cx('flex flex-col gap-2', className)}>
        <Callout tone="warning">
          <p className="font-medium">{t('key.unconfirmedTitle')}</p>
          <p className="mt-0.5 text-[12px]">{t('key.unconfirmedBody')}</p>
          {error && !open && <p className="mt-1.5 text-[12px] text-red-600 dark:text-red-300">{error}</p>}
          {!open ? (
            <div className="mt-2">
              <Button
                size="sm"
                variant="secondary"
                data-testid="key-secure-open"
                disabled={busy}
                onClick={() => void openSecure()}
              >
                {t('key.secure')}
              </Button>
            </div>
          ) : (
            <div data-testid="key-secure" className="mt-2.5 flex flex-col gap-2.5">
              {view && view.skipped > 0 ? (
                <p data-testid="key-secure-skipped" className="text-[12px] font-medium">
                  {t('key.secureSkipped', { count: view.skipped })}
                </p>
              ) : (
                <>
                  <p className="text-[12px]">{t('key.secureBody')}</p>
                  {view?.link && <p className="text-[12px]">{t('key.secureEndsLink')}</p>}
                  {!view?.link && view?.linkUnread && <p className="text-[12px]">{t('key.secureEndsLinkUnread')}</p>}
                  {bySheet ? (
                    <Field
                      label={t('recover.keyLabel')}
                      data-testid="key-recovery"
                      value={recoveryKey}
                      onChange={(event) => setRecoveryKey(event.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  ) : (
                    <PasswordField
                      data-testid="key-password"
                      label={t('create.password')}
                      value={password}
                      onChange={setPassword}
                      autoComplete="current-password"
                    />
                  )}
                  {hasPassword && (
                    <button
                      type="button"
                      className="self-start text-[12px] underline underline-offset-2"
                      onClick={() => {
                        setBySheet((current) => !current);
                        setError(null);
                      }}
                    >
                      {t(bySheet ? 'key.usePassword' : 'key.useRecoveryKey')}
                    </button>
                  )}
                  {error && <p className="text-[12px] text-red-600 dark:text-red-300">{error}</p>}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      data-testid="key-secure-go"
                      disabled={busy || !ready}
                      onClick={() => void submitSecure()}
                    >
                      {t(endsLink ? 'key.secureAndEnd' : 'key.secure')}
                    </Button>
                    <Button size="sm" variant="secondary" disabled={busy} onClick={reset}>
                      {t('common.cancel')}
                    </Button>
                  </div>
                </>
              )}
              {view && view.skipped > 0 && (
                <div>
                  <Button size="sm" variant="secondary" onClick={reset}>
                    {t('common.cancel')}
                  </Button>
                </div>
              )}
            </div>
          )}
        </Callout>
      </div>
    );
  }

  return (
    <div data-testid="key-notices" className={cx('flex flex-col gap-2', className)}>
      <Callout tone="warning">
        <p className="font-medium">{t('key.replaceTitle')}</p>
        <p className="mt-0.5 text-[12px]">{t('key.replaceBody')}</p>
        {!open ? (
          <div className="mt-2">
            <Button
              size="sm"
              variant="secondary"
              data-testid="key-replace-open"
              onClick={() => {
                setBySheet(!hasPassword);
                setOpen(true);
              }}
            >
              {t('key.replace')}
            </Button>
          </div>
        ) : (
          <div className="mt-2.5 flex flex-col gap-2.5">
            {bySheet ? (
              <Field
                label={t('recover.keyLabel')}
                data-testid="key-recovery"
                value={recoveryKey}
                onChange={(event) => setRecoveryKey(event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            ) : (
              <PasswordField
                data-testid="key-password"
                label={t('create.password')}
                value={password}
                onChange={setPassword}
                autoComplete="current-password"
              />
            )}
            {hasPassword && (
              <button
                type="button"
                className="self-start text-[12px] underline underline-offset-2"
                onClick={() => {
                  setBySheet((current) => !current);
                  setError(null);
                }}
              >
                {t(bySheet ? 'key.usePassword' : 'key.useRecoveryKey')}
              </button>
            )}
            {error && <p className="text-[12px] text-red-600 dark:text-red-300">{error}</p>}
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                data-testid="key-replace-go"
                disabled={busy || !ready}
                onClick={() => void submitReplace()}
              >
                {t('key.replace')}
              </Button>
              <Button size="sm" variant="secondary" disabled={busy} onClick={reset}>
                {t('common.cancel')}
              </Button>
            </div>
          </div>
        )}
      </Callout>
    </div>
  );
}
