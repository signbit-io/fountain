import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

/*
  TAURI JS AND RUST MOVE TOGETHER (0.6.7, Tauri 2.11 → 2.12).

  The JS packages (`@tauri-apps/*`) and the Rust crates are two halves of one bridge: the CLI
  checks before a build that they share a major/minor ("Found version mismatched Tauri
  packages"), and a plugin whose
  JS half calls a command its Rust half does not have fails only at runtime, on the screen that
  saves a file. Both lockfiles are read here so a one-sided bump fails a test instead of a build
  on release day, or a save on a phone.
*/

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function npmVersion(name: string): string {
  const lock = JSON.parse(readFileSync(resolve(repoRoot, 'package-lock.json'), 'utf8'))
  const v = lock.packages?.[`node_modules/${name}`]?.version
  if (!v) throw new Error(`${name} not in package-lock.json`)
  return v
}

function crateVersion(name: string): string {
  const lock = readFileSync(resolve(repoRoot, 'src-tauri/Cargo.lock'), 'utf8')
  const m = lock.match(new RegExp(`\\[\\[package\\]\\]\\r?\\nname = "${name}"\\r?\\nversion = "([^"]+)"`))
  if (!m) throw new Error(`${name} not in Cargo.lock`)
  return m[1]
}

const minor = (v: string) => v.split('.').slice(0, 2).join('.')

describe('TAURI: the JS and Rust halves are on the same line', () => {
  it('tauri (Rust) and @tauri-apps/api (JS) share a major.minor, on the 2.12 line', () => {
    expect(minor(crateVersion('tauri'))).toBe(minor(npmVersion('@tauri-apps/api')))
    expect(minor(crateVersion('tauri'))).toBe('2.12')
    expect(minor(npmVersion('@tauri-apps/cli'))).toBe('2.12')
  })

  it.each([
    ['tauri-plugin-dialog', '@tauri-apps/plugin-dialog'],
    ['tauri-plugin-fs', '@tauri-apps/plugin-fs'],
    ['tauri-plugin-opener', '@tauri-apps/plugin-opener'],
  ])('%s matches %s', (crate, pkg) => {
    expect(minor(crateVersion(crate))).toBe(minor(npmVersion(pkg)))
  })
})

describe('TAURI: the iOS save workaround is still needed', () => {
  /*
    lib/download.ts `saveTextFileIos` stages the real file before calling `save()`, because the
    dialog plugin's iOS `saveFileDialog` exports `Documents/<name>` and CREATES IT EMPTY when it
    is missing. Re-read for 2.8.4 (0.6.7): the only iOS change since 2.7.1 is `initPlugin` going
    `public` for Xcode 27, so the staging stays. This reads the plugin's Swift source from the
    local cargo registry; if it stops writing that empty placeholder, the plugin has changed how
    iOS saves and the workaround must be re-read, not assumed.

    ⚠️ Skips when the crate source is not on this machine (no `cargo fetch` yet).
  */
  const version = crateVersion('tauri-plugin-dialog')
  const registry = join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'registry', 'src')
  const swift = existsSync(registry)
    ? readdirSync(registry)
        .map((d) => join(registry, d, `tauri-plugin-dialog-${version}`, 'ios', 'Sources', 'DialogPlugin.swift'))
        .find((p) => existsSync(p))
    : undefined

  it.skipIf(!swift)(`tauri-plugin-dialog ${version} still exports an empty Documents/<name> on iOS`, () => {
    const src = readFileSync(swift!, 'utf8')
    const save = src.slice(src.indexOf('func saveFileDialog'), src.indexOf('func presentViewController'))
    expect(save).toMatch(/\.documentDirectory/)
    expect(save).toMatch(/try "".write\(to: srcPath/)
    expect(save).toMatch(/\.exportToService/)
  })
})
