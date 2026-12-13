import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/*
  The restore screen's two hardening fixes from the 2026-11-28 security review, as source scrapes
  (this repo's tests run without a DOM; the restore SEQUENCE itself is pinned in restore.test.ts).
*/
const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8')
const SRC = read('src/screens/RestoreScreen.tsx')

describe('🚨 C4: a restore over keys already on this device needs the typed word', () => {
  it('a keystore on the device (status locked) means replacing, and REPLACE must be typed', () => {
    expect(SRC).toMatch(/const replacing = status === 'locked'/)
    expect(SRC).toMatch(/const REPLACE_WORD = 'REPLACE'/)
    expect(SRC).toMatch(/const replaceConfirmed = !replacing \|\| typed\.trim\(\) === REPLACE_WORD/)
  })
  it('the warning says what is replaced, and both the button and apply() refuse without the word', () => {
    expect(SRC).toMatch(/\{replacing && \([\s\S]*?t\('restore\.replaceWarning'\)/)
    expect(SRC).toMatch(/disabled=\{busy \|\| !pass \|\| !replaceConfirmed\}/)
    expect(SRC).toMatch(/if \(!chosen \|\| busy \|\| !replaceConfirmed\) return/)
  })
})

describe('🚨 C6: the webview cannot name a file for Rust to read', () => {
  const RS = read('src-tauri/src/lib.rs')
  it('the path-taking read_keystore_at command is gone', () => {
    expect(RS).not.toMatch(/fn read_keystore_at/)
    expect(RS).not.toMatch(/read_keystore_at,/)
  })
  it('read_restore_candidate takes nothing but the app handle and reads the resolved candidate', () => {
    expect(RS).toMatch(/fn read_restore_candidate\(app: tauri::AppHandle\) -> Result<String, String>/)
    const body = RS.slice(RS.indexOf('fn read_restore_candidate('), RS.indexOf('\n}\n', RS.indexOf('fn read_restore_candidate(')))
    expect(body).toMatch(/restore_candidate_path\(&app\)/)
  })
  it('the JS bridge invokes it with no arguments', () => {
    expect(read('src/lib/storage.ts')).toMatch(/invoke<string>\('read_restore_candidate'\)/)
  })
})

describe('C9: a reset also removes a temp copy an interrupted save left behind', () => {
  it('wipe_keystore deletes the write_verified temp file', () => {
    const RS = read('src-tauri/src/lib.rs')
    const wipe = RS.slice(RS.indexOf('fn wipe_keystore('), RS.indexOf('\n}\n', RS.indexOf('fn wipe_keystore(')))
    expect(wipe).toMatch(/fs::remove_file\(dir\.join\(format!\("\.\{KEYSTORE_FILE\}\.tmp"\)\)\)/)
    expect(RS).toMatch(/let tmp = path\.with_file_name\(format!\("\.\{name\}\.tmp"\)\)/)
  })
})
