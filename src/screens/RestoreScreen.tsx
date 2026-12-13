import { useEffect, useState } from 'react'
import { useKeystore } from '../lib/keystore'
import { Button, Card, Input, PasswordInput, Label, Alert, Mono } from '../components/ui'
import { restoreCandidate, readRestoreCandidate, type RestoreCandidate } from '../lib/storage'
import { BACKUP_TYPE, BACKUP_ACCEPT } from '../lib/backup'
import { readTextFile, MAX_BACKUP_IMPORT_BYTES } from '../lib/download'
import type { EncryptedKeystore } from '../lib/crypto'
import { useI18n } from '../i18n'
import { LocaleSwitcher } from '../components/LocaleSwitcher'
import { BrandLockup } from '../components/Wordmark'

/*
  Restore screen — recover an existing keystore instead of starting fresh. Reached by a subtle
  link on the first-run passphrase screen. Two sources:
   - AUTO: a keystore found in the location NOT currently in use — the common case after the
     app switched to portable storage (empty data/) while the user's real keystore still sits
     in the OS config dir from before. Offered as one click.
   - MANUAL: pick a file with the native dialog — EITHER a full app backup (Settings → Backup:
     keys + saved vault descriptors + prefs, the cross-device path) OR a bare keystore.json.
     Which one it is, is detected from the file's CONTENT (a backup carries a `type` marker),
     never from a mode the user has to choose correctly under pressure.
  Either way we VERIFY the passphrase decrypts the chosen file BEFORE copying it into place —
  so a wrong passphrase (or a bad file) never overwrites the active store.
*/
/*
  🚨 THE WORD TYPED BEFORE A RESTORE REPLACES KEYS THAT ARE ALREADY HERE (security review C4,
  2026-11-28). This screen is reachable from the LOCK screen, so whoever is holding the device
  could replace the keystore on it with no question asked, and an older backup could silently
  replace newer keys. When a keystore already exists (`status` 'locked') the restore now says
  what it replaces, saved vaults included, and waits for this word. A different word from
  RESET and OVERWRITE, so muscle memory from one flow cannot carry into another. Case-sensitive
  on purpose, like the others.
*/
const REPLACE_WORD = 'REPLACE'

// A Tauri command rejects with a plain string, not an Error, so `.message` alone came back empty
// and hid the real reason behind the generic text.
function errorText(e: unknown): string {
  return typeof e === 'string' ? e : ((e as Error)?.message ?? '')
}

export function RestoreScreen({ onBack }: { onBack: () => void }) {
  const { status, restoreFrom, restoreFromBackup } = useKeystore()
  const { t } = useI18n()
  // A keystore is already on this device (or the boot probe could not tell, which lands on
  // 'locked' too): a restore replaces it, so it needs the typed word.
  const replacing = status === 'locked'
  const [typed, setTyped] = useState('')
  const replaceConfirmed = !replacing || typed.trim() === REPLACE_WORD
  // The chosen source: an auto-detected candidate path or a user-picked file, plus its parsed
  // envelope (read but NOT yet applied — application waits for a verified passphrase).
  // A chosen source is EITHER a raw keystore envelope or a full app-backup file. We sniff which
  // by content (the backup carries a `type` marker) rather than asking the user to know — both
  // are .json, and picking the wrong radio button on a recovery screen is a terrible experience.
  const [chosen, setChosen] = useState<
    { path: string; kind: 'keystore'; store: EncryptedKeystore } | { path: string; kind: 'backup'; raw: string } | null
  >(null)
  // The whole candidate, not just its path — `location` is what lets the offer be explained in
  // words rather than as a raw filesystem path the user has to interpret.
  const [candidate, setCandidate] = useState<RestoreCandidate | null>(null)
  const [pass, setPass] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // Look for an auto-detectable previous keystore on mount.
  useEffect(() => {
    restoreCandidate()
      .then((c) => setCandidate(c))
      .catch(() => setCandidate(null)) // no Tauri shell / nothing found — manual only
  }, [])

  // Sniff the file KIND by content, not by extension or a user-picked mode. A full app backup
  // carries `type: 'signbit-backup'`; a bare keystore envelope has no such marker. `label` is what
  // "Restoring from" shows: the path for the auto-detected file, the file's name for a picked one.
  //
  // Anything that is neither (a photo, a public-key export, a vault descriptor) is refused HERE,
  // with words the user can act on, instead of a raw JSON parse error or, worse, "wrong
  // passphrase" after they type one in.
  function chooseRaw(raw: string, label: string) {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(t('restore.errorNotSignbitFile'))
    }
    if ((parsed as { type?: string } | null)?.type === BACKUP_TYPE) {
      setChosen({ path: label, kind: 'backup', raw })
      return
    }
    // The likeliest wrong pick: a key's public key file (`signbit-key-<label>-<fp>.json`, carries
    // an xpub), which people take for a "key backup". It holds nothing that restores.
    if (typeof (parsed as { xpub?: unknown } | null)?.xpub === 'string') {
      throw new Error(t('restore.errorPublicKeyFile'))
    }
    const ks = parsed as Partial<EncryptedKeystore> | null
    if (!ks || ![ks.ct, ks.salt, ks.iv, ks.tag].every((f) => typeof f === 'string')) {
      throw new Error(t('restore.errorNotSignbitFile'))
    }
    setChosen({ path: label, kind: 'keystore', store: ks as EncryptedKeystore })
  }

  // The auto-detected candidate is a real filesystem path the app found itself (desktop only), so
  // Rust reads it. Rust resolves the path again on its own (`read_restore_candidate` takes none);
  // `path` here is only what "Restoring from" shows.
  async function chooseCandidate(path: string) {
    setError(null)
    setBusy(true)
    try {
      chooseRaw(await readRestoreCandidate(), path)
    } catch (e) {
      setError(errorText(e) || t('restore.errorReadFile'))
    } finally {
      setBusy(false)
    }
  }

  /*
    A user-picked file is read in the webview, the same way the in-app restore reads it
    (BackupTransferScreen). It used to go through the native dialog and a Rust read of the path,
    which runs `std::fs` on the path the dialog returns, and on Android that is a `content://` URI,
    never a file path: EVERY first-launch restore on Android failed with "Could not read that
    keystore file" (found 2026-10-28 with a valid 0.6.4 backup). A backup is `signbit-backup-*.sbk`
    (`.json` before 0.6.5), a keystore `signbit-keystore.json`; the accept list is by extension so a
    renamed file still shows, and empty on Android, where `.sbk` has no MIME type (lib/backup.ts).
  */
  async function pickFile() {
    setError(null)
    const res = await readTextFile({
      accept: BACKUP_ACCEPT,
      maxBytes: MAX_BACKUP_IMPORT_BYTES,
      tooLargeMessage: t('backupTransfer.errorTooLarge', { mb: String(MAX_BACKUP_IMPORT_BYTES / 1024 / 1024) }),
      readErrorMessage: t('restore.errorReadFile'),
    })
    if (res.status === 'cancelled') return
    if (res.status === 'rejected') {
      setError(res.reason)
      return
    }
    try {
      chooseRaw(res.text, res.name)
    } catch (e) {
      setError(errorText(e) || t('restore.errorReadFile'))
    }
  }

  async function apply(e: React.FormEvent) {
    e.preventDefault()
    if (!chosen || busy || !replaceConfirmed) return
    setBusy(true)
    setError(null)
    try {
      // Both paths verify the passphrase BEFORE writing anything, then unlock on success
      // (the app leaves the restore gate automatically once status → unlocked).
      if (chosen.kind === 'backup') {
        await restoreFromBackup(chosen.raw, pass) // keys + vault descriptors + prefs
      } else {
        await restoreFrom(chosen.store, pass) // keystore envelope only
      }
    } catch (e) {
      // A backup can fail for reasons the user can ACT on (a newer app is needed, the file
      // has no keys) — show those verbatim. A plain crypto failure stays generic so it can't
      // be used to probe whether a passphrase was close.
      const msg = (e as Error).message
      setError(chosen.kind === 'backup' && msg && !/wrong passphrase/i.test(msg) ? msg : t('restore.errorWrongPassphrase'))
      setPass('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="relative flex min-h-screen flex-col justify-center overflow-hidden px-4 py-8 supports-[height:100dvh]:min-h-[100dvh] sm:px-5 sm:py-10">
      {/* The brand backdrop (user, 2026-11-08: "our bgs and gradient and color missing"): the
          dot-grid texture and the orange glow, BEHIND the solid cards. The fintech pass took
          them out by mistake; solid means the cards, never the page. */}
      <div className="bg-grid pointer-events-none absolute inset-0" aria-hidden="true" />
      <div className="bg-glow pointer-events-none absolute inset-x-0 top-0 h-96" aria-hidden="true" />

      <div className="relative mx-auto w-full max-w-md sm:max-w-lg lg:max-w-xl">
        <div className="mb-6 animate-fade-in-up">
          <div className="flex items-center justify-between gap-2">
            <BrandLockup />
            <LocaleSwitcher variant="ghost" />
          </div>
          <h1 className="mt-4 text-2xl font-semibold tracking-[-0.03em] text-ink">{t('restore.title')}</h1>
          <p className="mt-1 text-sm text-ink-muted">{t('restore.subtitle')}</p>
        </div>

        <Card className="animate-fade-in-up space-y-4">
          {/* Source pickers — hidden once a file is chosen (then it's just the passphrase). */}
          {!chosen && (
            <div className="space-y-3">
              {/* The auto-detected offer. It used to show a title, a generic subtitle and a raw
                  path — which reads as "we found your keys" and leaves the user to decode
                  %APPDATA%\… themselves.

                  ⚠️ What it actually found is a keystore in the location NOT currently in use.
                  On a portable install that means an older app-data copy predating the move to
                  portable, and the app CANNOT know whether it holds the same keys or opens with
                  the same passphrase — it is encrypted, which is often exactly why the user is
                  on this screen. So the offer now names the folder in words and states the
                  passphrase caveat, instead of implying a guaranteed recovery.

                  The offer is deliberately NOT suppressed after a reset: for someone who really
                  did move from an installed build to portable, this file is their genuine
                  lifeline, and hiding it to spare a different user's confusion is the worse
                  trade. Label it, don't hide it. */}
              {/* Solid row with an orange leading rule (the one suggested thing on this screen),
                  not an orange wash. Hover firms the border; busy goes flat and muted. */}
              {candidate && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => chooseCandidate(candidate.path)}
                  className="relative w-full border border-line bg-surface p-3 pl-4 text-left text-ink transition-colors hover:border-ink/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500 active:translate-y-px disabled:pointer-events-none disabled:text-ink-muted"
                >
                  <span aria-hidden="true" className="absolute inset-y-0 left-0 w-0.5 bg-brand-500" />
                  <div className="text-sm font-semibold">{t('restore.autoTitle')}</div>
                  <div className="mt-0.5 text-xs text-ink-muted">
                    {t(candidate.location === 'appData' ? 'restore.autoFromAppData' : 'restore.autoFromPortable')}
                  </div>
                  <Mono className="mt-1 block break-all text-xs text-ink-muted">{candidate.path}</Mono>
                  <div className="mt-1.5 text-xs leading-snug text-ink-muted">{t('restore.autoPassphraseNote')}</div>
                </button>
              )}
              <Button variant="secondary" className="w-full" disabled={busy} onClick={pickFile}>
                {t('restore.chooseFile')}
              </Button>
              {/* What to look for when there is nothing to auto-detect — the far more common
                  blank first run (new machine, reinstall) where the user's backup is sitting in
                  Downloads or on a USB stick that this app has no view of. `restore_candidate`
                  only ever checks two known folders. Every file the app writes carries the
                  `signbit-` prefix precisely so one machine-wide search finds them all, but that
                  is only useful if the user is told the prefix. */}
              <p className="text-xs leading-snug text-ink-muted">{t('restore.searchHint')}</p>
            </div>
          )}

          {chosen && (
            <form onSubmit={apply} className="space-y-4">
              <div className="border border-line bg-surface p-3">
                <div className="text-[13px] text-ink-muted">{t('restore.restoringFrom')}</div>
                <Mono className="mt-0.5 block break-all text-xs text-ink">{chosen.path}</Mono>
              </div>
              <div>
                <Label>{t('restore.passphrase')}</Label>
                <PasswordInput
                  autoFocus
                  value={pass}
                  onChange={(ev) => setPass(ev.target.value)}
                  autoComplete="current-password"
                />
                <p className="mt-1 text-xs text-ink-muted">{t('restore.passphraseHint')}</p>
              </div>
              {replacing && (
                <div className="space-y-2">
                  <Alert kind="error">{t('restore.replaceWarning')}</Alert>
                  <Label>{t('reset.typeToConfirm', { word: REPLACE_WORD })}</Label>
                  <Input
                    value={typed}
                    onChange={(ev) => setTyped(ev.target.value)}
                    placeholder={REPLACE_WORD}
                    autoCapitalize="characters"
                    autoCorrect="off"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </div>
              )}
              {/* Full-width stack on a phone (the primary on top, where the thumb lands), one row
                  from sm up. */}
              <div className="flex flex-col gap-2 sm:flex-row">
                <Button type="submit" className="w-full sm:w-auto" disabled={busy || !pass || !replaceConfirmed}>
                  {busy ? t('restore.restoring') : t('restore.restoreAndUnlock')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="w-full sm:w-auto"
                  onClick={() => {
                    setChosen(null)
                    setPass('')
                    setTyped('')
                    setError(null)
                  }}
                >
                  {t('restore.pickDifferentFile')}
                </Button>
              </div>
            </form>
          )}

          {error && <Alert kind="error">{error}</Alert>}
        </Card>

        <p className="mt-5 text-center text-xs text-ink-muted">
          <button
            type="button"
            onClick={onBack}
            // min-h-11: the way back off this gate on a phone, so a full tap target there.
            className="inline-flex min-h-11 items-center px-1 text-ink-muted underline decoration-dotted underline-offset-2 transition-colors hover:text-ink sm:min-h-0"
          >
            {t('restore.backToCreate')}
          </button>
        </p>
      </div>
    </div>
  )
}
