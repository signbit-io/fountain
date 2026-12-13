import { useMemo, useState } from 'react'
import { useKeystore } from '../lib/keystore'
import { signPsbt, signApproval, classifyMessage, messageFields, networkOf, tidySignbitMessage } from '../lib/key'
import type { NetworkName } from '../lib/key'
import { Button, Label, Textarea, Alert, CopyButton, Mono } from '../components/ui'
import { saveTextFile, readTextFile } from '../lib/download'
import { IS_IOS } from '../lib/platform'
import { QrDisplayModal, QrScanModal } from '../components/QrTransport'
import { decodePsbt, matchVaults, type DecodedPsbt } from '../lib/psbt-decode'
import { readVaultBackups } from '../lib/vaults'
import { readPolicyDiff } from '../lib/policy-diff'
import { useI18n } from '../i18n'

/*
  Sign screen — two jobs, both offline:
   - PSBT co-signing (a vault spend): paste/import/scan the unsigned PSBT, sign with a chosen
     key, copy/export/show-as-QR the co-signed PSBT back to the platform. Standard BIP-174 →
     the platform merges it toward the m-of-n threshold.
   - Policy approval: paste/import/scan the SIGNBIT-POLICY-CHANGE block, sign with the
     enrolled key, copy/export/show-as-QR the base64 signature into the platform's policy page.

  Transports: copy/paste, file import/export, and QR (camera scan in / on-screen QR out —
  lib/qr.ts + components/QrTransport.tsx).
*/

export type Mode = 'psbt' | 'approval'

/**
 * All of the Sign screen's in-progress work (mode/key/input/output) — lifted up to Shell
 * (App.tsx) so switching tabs and back doesn't wipe out a pasted PSBT or a just-produced
 * signature. See SignScreen's own header comment for why this needs to survive a remount.
 */
export type SignScreenState = {
  mode: Mode
  keyId: string
  input: string
  output: string
  /**
   * The label of the key that produced `output`, captured AT SIGNING TIME.
   *
   * ⚠️ NOT read from the key picker at render time. The picker stays live after signing, so
   * changing it would relabel an already-produced signature with a key that had nothing to
   * do with it — on the one screen whose entire job is telling a keyholder which of their
   * keys has signed. It is a property of the OUTPUT, so it is stored with the output and
   * cleared whenever the output is.
   */
  signedWithLabel?: string
}

export const initialSignScreenState: SignScreenState = { mode: 'psbt', keyId: '', input: '', output: '' }

export function SignScreen({
  network,
  state,
  onStateChange,
  onNavigateToVaults,
}: {
  network: NetworkName
  state: SignScreenState
  onStateChange: (next: SignScreenState) => void
  /** Jump to the Vaults tab — used by the fee summary's "save this vault's descriptor" hint. */
  onNavigateToVaults: () => void
}) {
  const { entries, mnemonicFor, exportPublic } = useKeystore()
  const { t } = useI18n()
  const { mode, keyId, input, output, signedWithLabel } = state
  const setKeyId = (id: string) => onStateChange({ ...state, keyId: id })
  const setInput = (v: string) => {
    setTidied(false)
    onStateChange({ ...state, input: v })
  }
  // ⚠️ Label travels WITH the output, always. Clearing one without the other is how a
  // stale key name outlives the signature it described.
  // `input`: the tidied message, set in the SAME update (two calls would each spread the old state).
  const setOutput = (v: string, signedWithLabel?: string, input = state.input) =>
    onStateChange({ ...state, input, output: v, signedWithLabel: v ? signedWithLabel : undefined })
  const [error, setError] = useState<string | null>(null)
  const [tidied, setTidied] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [showingQr, setShowingQr] = useState(false)

  /*
    ⚠️ With more than one key, an unset selection must NOT silently resolve to entries[0]:
    once mainnet and testnet keys can coexist, the fallback could quietly hand the user a
    mainnet key at the exact moment before an irreversible action. A single key is unambiguous,
    so the convenience is kept there.
  */
  // Each key's master fingerprint for the picker, derived once per keystore change (not per render).
  const fingerprints = useMemo(() => {
    const out: Record<string, string> = {}
    for (const e of entries) {
      try {
        out[e.id] = exportPublic(e.id).masterFingerprint
      } catch {
        // A key that cannot derive still lists by name; signing surfaces the real error.
      }
    }
    return out
  }, [entries, exportPublic])

  /*
    Mainnet keys first in the picker, then the rest, each group keeping its own order
    (user, 2026-10-02). Display order only: with several keys nothing is pre-selected
    (see activeKey below), so a mainnet key on top is never picked by default.
  */
  const pickerOrder = useMemo(
    () => [...entries.filter((e) => networkOf(e) === 'mainnet'), ...entries.filter((e) => networkOf(e) !== 'mainnet')],
    [entries],
  )

  const activeKey = entries.find((e) => e.id === keyId) ?? (entries.length === 1 ? entries[0] : undefined)

  /*
    THE network for every key-specific operation on this screen — the key's own stamp, never
    the app's toggle. Deriving/signing against the toggle would use a different derivation path
    than the key was enrolled with (see lib/key.ts networkOf).
  */
  const keyNetwork = activeKey ? networkOf(activeKey) : network

  /*
    🚨 **THE EXACT BYTES THE SIGN BUTTON SIGNS**, and the ONLY text every field below is read
    from. A SignBit message is tidied (`tidySignbitMessage`) before signing; reading the kind and
    the destination from the raw paste instead let a claim with its `to:` line joined on show no
    destination, then sign the platform's exact claim (security review, 2026-11-06).
  */
  const toSign = useMemo(() => (mode === 'psbt' ? input.trim() : tidySignbitMessage(input)), [mode, input])

  // What kind of message is pasted? Display only — see the Alert below and
  // `classifyMessage`'s own note on why recognition must never become permission.
  const messageKind = useMemo(() => classifyMessage(toSign), [toSign])

  /*
    🚨 **THE DESTINATION AN INHERITANCE CLAIM COMMITS TO.** Read from the same trimmed
    bytes `signApproval` hashes (see `messageFields`), never from anywhere else — this is the
    `psbt-decode` rule for messages: what is displayed and what is signed must be the same
    bytes, or the screen can be made to describe something the signature does not say.
  */
  const claimTo = useMemo(
    () => (messageKind === 'inheritanceClaim' ? (messageFields(toSign).to ?? '') : ''),
    [messageKind, toSign],
  )

  /*
    🚨 **"WHAT YOU WILL SIGN" IS `toSign`, SHOWN WHOLE, BEFORE THE SIGN BUTTON** (security review
    C7, 2026-11-28). The box above shows the raw paste in six rows, and tidying drops blank lines
    and runs of spaces, so a message padded with empty lines showed its harmless first lines in
    the box and kept `newOwner:` or `diff:` below the fold, then tidied back into the platform's
    exact message and signed it. The exact bytes are now printed in full, never in a scrolling
    box, and the policy change's `diff:` also as rows (lib/policy-diff.ts), from the same bytes.
  */
  const policyDiff = useMemo(() => (mode === 'approval' && messageKind === 'policyChange' ? readPolicyDiff(toSign) : null), [mode, messageKind, toSign])
  const willTidy = mode === 'approval' && toSign !== input.trim()

  // The fingerprint of the key about to sign: the review proves every input that names it.
  const signingFingerprint = activeKey ? fingerprints[activeKey.id] : undefined

  // Pre-sign decode: show what a pasted/imported/scanned PSBT actually does — recomputed
  // independently from its own bytes, never trusting any label in the PSBT itself (see
  // lib/psbt-decode.ts). Only meaningful in PSBT mode; a policy approval isn't a PSBT.
  const review = useMemo(() => {
    if (mode !== 'psbt' || !input.trim()) return null
    /*
      ⚠️ Decoded at the KEY'S network, not the app's. Addresses are rendered from the network's
      HRP, so decoding a mainnet PSBT as testnet prints `tb1q…` for what is really a `bc1q…`
      address — the user would "verify" a recipient that does not exist. Pre-sign verification
      is the point of this panel, so it must agree with the key that is about to sign.
    */
    const match = matchVaults(input.trim(), keyNetwork, readVaultBackups())
    const result = decodePsbt(input.trim(), keyNetwork, match.changeDescriptor, signingFingerprint)
    if ('reason' in result) return result
    /*
      Change is classified against ONE vault, so a PSBT drawing inputs from two of them, or from
      one saved vault and coins no saved vault accounts for, is a shape this panel cannot fully
      describe. matchVaults gives such a spend no change branch at all (security review C1,
      2026-11-28: a decoy input from another vault made its address read as "Change"), and the
      panel says why instead of "no change descriptor".
    */
    return { ...result, matchedVaults: match.vaults, allInputsMatched: match.allInputsMatched }
  }, [mode, input, keyNetwork, signingFingerprint])

  /*
    🚨 **A PSBT THE REVIEW REFUSES IS A PSBT THIS SCREEN WILL NOT SIGN** (2026-10-04). The
    refusal used to be dropped here (`return null`): the panel vanished, nothing said why, and
    the Sign button stayed live, so one edited field switched the review off. It is now shown
    where the panel would be, and Sign is disabled. `signPsbt` refuses the same PSBTs on its own.
  */
  const refused = review !== null && 'reason' in review

  function run() {
    setError(null)
    setOutput('')
    if (!activeKey) {
      setError(t('sign.errorNoKey'))
      return
    }
    if (mode === 'psbt' && refused) {
      setError(t('sign.decodeRefused'))
      return
    }
    /* A SignBit message with its lines joined or indented signs different bytes and the
       platform refuses it. One press tidies and signs (user, 2026-11-01: a second press was
       a step for nothing), and the box is replaced with the tidied text in the same update
       as the signature, so what was signed is still what is on screen. Only whitespace
       changes (`tidySignbitMessage`). */
    /* 🚨 A claim moves an inheritance to its `to:` address. Every claim the platform builds has
       one, so a claim with none on screen is not signed: the user would be approving a
       destination they never saw. */
    if (mode !== 'psbt' && messageKind === 'inheritanceClaim' && !claimTo) {
      setError(t('sign.claimNoDestination'))
      return
    }
    const text = toSign
    const changed = mode !== 'psbt' && text !== input.trim()
    try {
      const mnemonic = mnemonicFor(activeKey.id)
      // The KEY'S network. signPsbt additionally refuses a PSBT whose own derivation paths
      // belong to the other network (lib/bitcoin-network.ts assertPsbtCoinType).
      const result =
        mode === 'psbt' ? signPsbt(mnemonic, keyNetwork, text) : signApproval(mnemonic, keyNetwork, text)
      setOutput(result, activeKey.label, changed ? text : input)
      setTidied(changed)
    } catch (e) {
      setError((e as Error).message)
    }
  }

  async function importFile() {
    const res = await readTextFile({
      // iOS filters its picker by file TYPE and has none for `.psbt`, so a .psbt file could
      // show greyed out there. Every file instead; a wrong pick fails to parse (lib/backup.ts).
      accept: IS_IOS ? '' : '.psbt,.txt,text/plain',
      tooLargeMessage: t('sign.errorFileTooLarge'),
      readErrorMessage: t('sign.errorReadFile'),
    })
    if (res.status === 'ok') {
      setInput(res.text.trim())
      setError(null)
    } else if (res.status === 'rejected') {
      setError(res.reason)
    }
    // 'cancelled' → no-op (user closed the picker)
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h2 className="text-2xl font-semibold tracking-[-0.03em] text-ink">{t('sign.title')}</h2>
        <p className="text-sm text-ink-muted">{t('sign.subtitle')}</p>
      </div>

      {/* Mode tabs. Selected = ink fill, not orange: orange on this screen is the Sign action.
          Full width on a phone (two equal halves), inline from `sm`. */}
      <div className="flex w-full divide-x divide-line border border-line bg-surface-2 sm:inline-flex sm:w-auto">
        {(['psbt', 'approval'] as Mode[]).map((m) => (
          <button
            key={m}
            aria-pressed={mode === m}
            onClick={() => {
              // ⚠️ Clears `signedWithLabel` too — this bypasses setOutput, so forgetting it
              // would leave the previous signature's key name attached to a blank output.
              onStateChange({ ...state, mode: m, input: '', output: '', signedWithLabel: undefined })
              setError(null)
            }}
            className={`min-h-11 flex-1 px-4 py-2 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500 sm:min-h-0 sm:flex-none ${mode === m ? 'bg-ink text-surface' : 'text-ink-muted hover:bg-ink/[0.025] hover:text-ink'}`}
          >
            {m === 'psbt' ? t('sign.modePsbt') : t('sign.modeApproval')}
          </button>
        ))}
      </div>

      {/* The signing panel: everything up to the Sign action, in the order it is read, with the
          Sign action alone in the ruled footer. */}
      <div className="card overflow-hidden animate-fade-in-up">
        <div className="space-y-4 p-4 sm:p-5">
          <div>
            <Label>{t('sign.signingKey')}</Label>
            <select
              value={activeKey?.id ?? ''}
              onChange={(e) => setKeyId(e.target.value)}
              className="w-full border border-line bg-surface px-3 py-2.5 text-sm text-ink outline-none focus:border-brand-500/60"
            >
              {entries.length === 0 && <option value="">{t('sign.noKeysOption')}</option>}
              {/* No key chosen yet and several to choose from — the user must pick deliberately
                  rather than inherit whichever happens to be first (see activeKey above). */}
              {entries.length > 1 && !activeKey && <option value="">{t('sign.chooseKeyOption')}</option>}
              {pickerOrder.map((e) => (
                // The network is part of the key's identity here: this is the last screen before
                // an irreversible action, and "Ledger backup" alone doesn't say whether signing
                // with it moves real money.
                // Name first (what people pick by), then the fingerprint, which tells two keys
                // with similar names apart and matches what the platform shows for each key.
                <option key={e.id} value={e.id}>
                  {e.label}{fingerprints[e.id] ? ` (${fingerprints[e.id]})` : ''} · {networkOf(e)}
                </option>
              ))}
            </select>
            {/* No extra mainnet warning here on purpose. The option above already reads
                "<label> — mainnet", and getting onto mainnet at all required a confirm modal.
                A third restatement on every signature is the kind of thing people stop seeing. */}
          </div>

          <div>
            {/* flex-wrap: translated action labels (fr "Importer un fichier") + the field label
                can't share one 360px row — the actions wrap under the label instead of crushing
                it. Touch-sized (min-h-9) actions since these are primary mobile entry points. */}
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
              <Label>{mode === 'psbt' ? t('sign.psbtLabel') : t('sign.approvalLabel')}</Label>
              <div className="flex gap-2">
                <Button variant="ghost" className="min-h-9 px-2 py-1 text-xs" onClick={() => setScanning(true)}>
                  {t('sign.scanQr')}
                </Button>
                <Button variant="ghost" className="min-h-9 px-2 py-1 text-xs" onClick={importFile}>
                  {t('sign.importFile')}
                </Button>
              </div>
            </div>
            <Textarea
              rows={6}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={mode === 'psbt' ? t('sign.psbtPlaceholder') : t('sign.approvalPlaceholder')}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
          </div>

          {review &&
            ('reason' in review ? (
              <div className="border border-line bg-surface">
                <div className="border-b border-line px-4 py-3">
                  <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">{t('sign.decodeTitle')}</h3>
                </div>
                <div className="p-4">
                  <Alert kind="error">
                    <span className="block">{t('sign.decodeRefused')}</span>
                    <span className="mt-1 block break-words font-mono text-xs">{review.reason}</span>
                  </Alert>
                </div>
              </div>
            ) : (
              <PsbtDecodeSummary decoded={review} onNavigateToVaults={onNavigateToVaults} />
            ))}

          {/*
            What IS this message? Shown in message mode as soon as there is text to classify.

            ⚠️ Recognition, never permission — `signApproval` signs anything, and this app must
            not refuse a message the platform introduced after this build shipped (it used to,
            which is how SIGNBIT-VAULT-IMPORT arrived as "doesn't look like a SignBit approval
            block"). What protects the user is SEEING what they are about to sign, so an
            unrecognised message is labelled honestly rather than blocked.
          */}
          {mode === 'approval' && input.trim() && (
            <>
              <Alert kind={messageKind === 'unknown' ? 'error' : messageKind === 'unknownSignbit' ? 'warn' : 'ok'}>
                {t(`sign.messageKind.${messageKind}`)}
              </Alert>
              {/*
                ⚠️ Only for text we do NOT recognise. The stake is not obvious from the screen:
                this tab signs with the account's 0/0 child, which is also a key in the vault's
                multisig script — the same key that authorises spends. Signing an unknown string
                is safe against a forged SPEND (a transaction sighash is a hash of binary tx
                bytes, not of UTF-8 text, so the two domains do not overlap), but it is still a
                signature from a funds-controlling key, given to whoever asked for it. A user
                being talked into signing "just a message" deserves to be told that plainly.
                This is a WARNING, never a refusal — see KNOWN_MESSAGES: recognition, never
                permission, so a message type newer than this build must still be signable.
              */}
              {messageKind === 'unknown' && <Alert kind="error">{t('sign.messageKindUnknownStake')}</Alert>}
              {/*
                🚨 **THE ONE MESSAGE WHOSE EFFECT IS THAT COINS MOVE**, so the destination is
                pulled out of the payload and shown on its own rather than left for the reader
                to find in the raw text. Signing this authorises a sweep of the vault to this
                address, and it cannot be recalled.
                ⚠️ `break-all` because a bech32 address is long and must be checkable character
                by character; truncating it would defeat the reason it is here.
              */}
              {messageKind === 'inheritanceClaim' && claimTo && (
                <Alert kind="warn">
                  <span className="block">{t('sign.inheritanceStake')}</span>
                  <span className="mt-1 block break-all font-mono text-sm">{claimTo}</span>
                </Alert>
              )}
            </>
          )}

          {mode === 'approval' && input.trim() && (
            <div className="space-y-2">
              {willTidy && <Alert kind="info">{t('sign.messageWillTidy')}</Alert>}
              {policyDiff && policyDiff.length > 0 && (
                <div className="border border-line bg-surface">
                  <div className="border-b border-line px-3 py-2 text-[13px] font-semibold text-ink">{t('sign.policyDiffTitle')}</div>
                  <ul className="divide-y divide-line">
                    {policyDiff.map((row, i) => (
                      <li key={i} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 px-3 py-2 text-sm">
                        <span className="font-mono text-xs font-semibold text-ink">{row.field}</span>
                        <span className="break-all font-mono text-xs text-ink-muted">
                          {row.from ?? t('sign.policyDiffNone')} → {row.to ?? t('sign.policyDiffNone')}
                        </span>
                        {row.direction !== 'other' && (
                          <span className="ml-auto text-xs text-ink-muted">
                            {row.direction === 'loosen' ? t('sign.policyDiffLoosen') : t('sign.policyDiffTighten')}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <Label>{t('sign.whatYouWillSign')}</Label>
              <pre className="whitespace-pre-wrap break-all border border-line bg-surface p-3 font-mono text-xs leading-5 text-ink">{toSign}</pre>
            </div>
          )}

          {tidied && <Alert kind="info">{t('sign.messageTidied')}</Alert>}
          {error && <Alert kind="error">{error}</Alert>}
          {/*
            A SignBit message pasted on the Payment tab: OFFER the Message tab, never switch or
            sign by itself. 🚨 An automatic switch would let a sender who promised "a payment"
            land the user one tap from signing a MESSAGE, and one message type (an inheritance
            claim) moves coins. Moving the text over is all this does; the Message tab then shows
            what the message is, with its own warnings, before anything is signed.
            ⚠️ Offered as soon as the text is there, not after a failed Sign: the review refuses
            a message on this tab, so the Sign button that used to produce the error is disabled.
          */}
          {mode === 'psbt' && messageKind !== 'unknown' && (
            <Button
              variant="secondary"
              className="w-full sm:w-auto"
              onClick={() => {
                onStateChange({ ...state, mode: 'approval', output: '', signedWithLabel: undefined })
                setError(null)
              }}
            >
              {t('sign.openAsMessage')}
            </Button>
          )}
        </div>
        <div className="border-t border-line px-4 py-4 sm:px-5">
          {/* Full-width on a phone (the screen's one primary action, easy thumb reach);
              auto-width inline button back at sm+. The one orange thing on this screen. */}
          <Button className="min-h-11 w-full sm:w-auto" onClick={run} disabled={!input.trim() || !activeKey || refused}>
            {mode === 'psbt' ? t('sign.signPsbtButton') : t('sign.signApprovalButton')}
          </Button>
        </div>
      </div>

      {output && (
        <div className="card overflow-hidden animate-fade-in-up">
          <div className="space-y-3 p-4 sm:p-5">
            {/*
              Names the key that SIGNED — on a vault where one holder runs several keys (the
              3-of-5 story this app exists for), "Co-signed" alone does not say WHICH, so a
              keyholder cannot tell what they still owe without decoding the PSBT again.

              ⚠️ Reads `signedWithLabel`, CAPTURED AT SIGNING TIME — never `activeKey`, which
              follows the picker and would relabel this signature if the dropdown were changed
              afterwards.
            */}
            <Alert kind="ok">
              {mode === 'psbt'
                ? signedWithLabel
                  ? t('sign.resultPsbtWithKey', { key: signedWithLabel })
                  : t('sign.resultPsbt')
                : signedWithLabel
                  ? t('sign.resultApprovalWithKey', { key: signedWithLabel })
                  : t('sign.resultApproval')}
            </Alert>
            <div>
              <Label>{mode === 'psbt' ? t('sign.outputPsbtLabel') : t('sign.outputApprovalLabel')}</Label>
              <Textarea rows={6} readOnly value={output} className="text-emerald-700 dark:text-emerald-300" />
            </div>
          </div>
          <div className="flex flex-wrap gap-2 border-t border-line px-4 py-3 sm:px-5">
            <CopyButton value={output} />
            <Button variant="secondary" className="px-2.5 py-1.5 text-xs" onClick={() => setShowingQr(true)}>
              {t('sign.showQr')}
            </Button>
            {/* Native Save-As dialog in the app (blob download in a browser tab). A PSBT saves
                as .psbt (base64 text), an approval signature as .txt. */}
            <Button
              variant="secondary"
              className="px-2.5 py-1.5 text-xs"
              disabled={exporting}
              onClick={async () => {
                setError(null)
                setExporting(true)
                try {
                  const name = mode === 'psbt' ? 'signbit-cosigned.psbt' : 'signbit-approval.txt'
                  const filters =
                    mode === 'psbt'
                      ? [{ name: 'PSBT', extensions: ['psbt', 'txt'] }]
                      : [{ name: 'Signature', extensions: ['txt'] }]
                  await saveTextFile(name, output, filters)
                } catch (e) {
                  setError((e as Error).message || t('sign.errorSaveFile'))
                } finally {
                  setExporting(false)
                }
              }}
            >
              {exporting ? t('sign.exportFileSaving') : t('sign.exportFile')}
            </Button>
          </div>
        </div>
      )}

      <QrScanModal
        open={scanning}
        onClose={() => setScanning(false)}
        onScanned={(text) => {
          setInput(text)
          setError(null)
          setScanning(false)
        }}
      />
      <QrDisplayModal open={showingQr} onClose={() => setShowingQr(false)} text={output} />
    </div>
  )
}

/*
  Pre-sign decode summary — shown right above the Sign button so the user sees exactly what
  they're about to authorize before their key signs anything. Every value here is computed
  independently from the PSBT's own bytes (lib/psbt-decode.ts); nothing is trusted from a label
  inside the PSBT. Change classification needs a cached vault descriptor (lib/vaults.ts) — when
  none matches, outputs are shown plainly as "unknown" rather than guessed.
*/
function PsbtDecodeSummary({
  decoded,
  onNavigateToVaults,
}: {
  decoded: DecodedPsbt & { matchedVaults: number; allInputsMatched: boolean }
  onNavigateToVaults: () => void
}) {
  const { t } = useI18n()
  const hasNotes = decoded.feeLooksWrong || decoded.matchedVaults > 1 || !decoded.changeClassified
  // One saved vault, but not every input is from it: the spend also draws on coins this device
  // knows nothing about, so its change cannot be told apart (matchVaults, C1).
  const foreignInputs = decoded.matchedVaults === 1 && !decoded.allInputsMatched

  /*
    A statement panel: ruled header, one ruled row per output, the fee as the closing row, then
    the notes. Solid page surface, since the panel sits inside a card. Order and content are
    exactly what they were; only the layout changed.
  */
  return (
    <div className="border border-line bg-surface">
      <div className="border-b border-line px-4 py-3">
        <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">{t('sign.decodeTitle')}</h3>
      </div>
      <ul className="divide-y divide-line">
        {/*
          🚨 **THE ADDRESS IS SHOWN IN FULL, WRAPPED, NEVER TRUNCATED** (2026-10-04). It shared
          one ellipsized line with the badge and the amount, which left 2 to 14 characters of it
          on a phone and never the checksum at its end, so an address ground to match the first
          few characters passed review. Mono wraps anywhere (`break-all`); the amount takes its
          own line below `sm`.
        */}
        {decoded.outputs.map((o, i) => (
          <li key={i} className="flex flex-col gap-1.5 px-4 py-3 text-sm sm:flex-row sm:items-start sm:justify-between sm:gap-4">
            <div className="flex min-w-0 items-start gap-2">
              <ChangeBadge kind={o.change} />
              <Mono className="min-w-0 leading-5 text-ink">{o.address}</Mono>
            </div>
            <span className="shrink-0 font-mono text-sm font-semibold tabular-nums text-ink sm:text-right">{o.amountSats.toLocaleString()} sats</span>
          </li>
        ))}
      </ul>
      <div className="flex items-center justify-between gap-3 border-t border-line bg-ink/[0.02] px-4 py-3 text-sm">
        <span className="text-ink-muted">{t('sign.decodeFee')}</span>
        <span className={decoded.feeLooksWrong ? 'font-mono font-semibold tabular-nums text-rose-600 dark:text-rose-400' : 'font-mono font-semibold tabular-nums text-ink'}>
          {decoded.feeSats.toLocaleString()} sats
        </span>
      </div>
      {hasNotes && (
        <div className="space-y-2 border-t border-line px-4 py-3">
          {/*
            The fee is the figure a value-understating PSBT distorts, and it is the only one the
            user has no independent way to check — output amounts they can read, but an input's
            real value lives on-chain. Say so in words rather than relying on the colour alone.
          */}
          {decoded.feeLooksWrong && <Alert kind="error">{t('sign.decodeFeeAlarm')}</Alert>}
          {/*
            Inputs from more than one cached vault, or from one saved vault and coins it does not
            account for: no output is labelled change (matchVaults), so say plainly why, rather
            than letting the panel imply a single-vault transaction.
          */}
          {decoded.matchedVaults > 1 && <Alert kind="warn">{t('sign.decodeMultiVault')}</Alert>}
          {foreignInputs && <Alert kind="warn">{t('sign.decodeForeignInputs')}</Alert>}
          {/*
            Degraded mode says WHY. "Not saved on this device" was printed even when the vault WAS
            saved but had no (usable) change descriptor, which sent people to save it again.
          */}
          {!decoded.changeClassified && decoded.matchedVaults <= 1 && !foreignInputs && (
            <p className="text-[13px] text-ink-muted">
              {decoded.matchedVaults > 0 ? t('sign.decodeNoChangeDescriptor') : t('sign.decodeNoChangeInfo')}{' '}
              <button
                type="button"
                onClick={onNavigateToVaults}
                className="font-medium text-ink underline underline-offset-2 hover:text-ink-muted"
              >
                {decoded.matchedVaults > 0 ? t('sign.decodeAddChangeDescriptor') : t('sign.decodeGoToVaults')}
              </button>
            </p>
          )}
        </div>
      )}
    </div>
  )
}

function ChangeBadge({ kind }: { kind: 'recipient' | 'change' | 'unknown' }) {
  const { t } = useI18n()
  // Square tags. The recipient, the output that leaves, is the firm one (ink border and text);
  // change and unknown stay muted. No orange fill: orange on this screen is the Sign action.
  const styles =
    kind === 'change'
      ? 'border-line text-ink-muted'
      : kind === 'recipient'
        ? 'border-ink/40 text-ink'
        : 'border-line text-ink-muted'
  const label =
    kind === 'change' ? t('sign.decodeChange') : kind === 'recipient' ? t('sign.decodeRecipient') : t('sign.decodeUnknown')
  return (
    <span className={`inline-flex h-5 shrink-0 items-center border px-1.5 text-xs font-semibold leading-none ${styles}`}>
      {label}
    </span>
  )
}

