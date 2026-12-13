// Keystore file IO lives in the trusted Rust layer (not the webview) — the encrypted
// blob is written/read here. Encryption itself is done in JS (the audited, tested crypto
// path); Rust only persists opaque bytes to disk. This keeps the file path off the
// webview's reach.
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::Manager;

// The keystore filename carries the `signbit-` prefix so a machine-wide search for
// "signbit" finds a user's keys. A bare "keystore.json" is far too generic to locate
// among the thousands of files an OS accumulates — and this is the ONE file that matters
// on a signer. Matches the naming of the other exported artifacts (signbit-backup-*.sbk,
// signbit-key-*.json), so every file this app writes is findable by the same search.
const KEYSTORE_FILE: &str = "signbit-keystore.json";
// The pre-0.6 filename. READ-ONLY: still resolved so an existing install keeps working,
// never written. See `resolve_keystore_path` for the read-legacy/write-new contract.
const LEGACY_KEYSTORE_FILE: &str = "keystore.json";
// Portable builds keep their data in a `data/` folder next to the executable, so keys
// travel with the app (e.g. on a USB stick). Kept in its own subfolder (not loose beside
// the .exe) so the install dir stays tidy and the folder is easy to copy/back up.
const PORTABLE_DIR: &str = "data";

// Upper bound on a file we're willing to READ into memory. This is NOT a security control —
// the KDF cost is what defends the ciphertext (see crypto.ts), and it is fixed regardless of
// payload size. This cap exists only so a mis-picked multi-gigabyte file can't be slurped into
// RAM on a phone (`read_to_string` buffers the whole thing).
//
// ⚠️ It was 1 MB with the message "too large to be a keystore", sized when this only ever read
// a bare keystore. It now also reads FULL APP BACKUPS, which additionally carry every saved
// vault descriptor: ~2.2 MB at 1000 keys + 1000 vaults. At 1 MB a large but perfectly valid
// backup was rejected *before decryption was attempted* — and it failed on the RESTORE path,
// i.e. exactly when someone has just lost a device. 16 MB clears every realistic backup with
// room to spare while still bounding the read.
const MAX_READ_BYTES: u64 = 16 * 1024 * 1024;

const INCOMPLETE_WRITE: &str = "The file was saved incomplete (the disk may be full). Your \
                                previous data was not replaced. Free up space and try again.";

/// Write a file and VERIFY it landed, WITHOUT EVER TOUCHING THE OLD FILE UNTIL THE NEW ONE IS
/// WHOLE: write a sibling temp file, `sync_all` it, check its byte length, then `rename` it over
/// the target. A failure at any step deletes the temp and leaves the previous file as it was.
///
/// A bare `fs::write` reports Ok on a short write in some conditions (a full disk or a full USB
/// stick on a portable install, which is a first-class deployment here). For a KEYSTORE that is
/// the worst possible silent failure: the user believes their keys are saved. The JS side already
/// does exactly this for exported files (`saveTextFile` in lib/download.ts — the fix for the
/// Android SAF 0-byte data-loss bug); this brings the Rust writes up to the same bar.
///
/// 🚨 **NOT IN PLACE** (security review C9, 2026-11-28). This used to `fs::write` the keystore
/// itself, which TRUNCATES it first: a full disk, a pulled USB stick or a crash mid-write left a
/// short file where the working keystore had been, and the error then said "Your previous data
/// was not replaced", which was false. `rename` within one folder replaces the target in one
/// step on every platform this ships on (Windows replaces an existing file too), so the old
/// keystore is either still there or fully replaced, never half-written.
///
/// 🔒 The temp file is created 0600 (`create_new` + `mode`, Unix), so the ciphertext is never
/// readable by other accounts even for the moment before `owner_only` used to run, and the
/// renamed keystore keeps that mode.
fn write_verified(path: &PathBuf, contents: &str) -> Result<(), String> {
    let name = path
        .file_name()
        .ok_or_else(|| "write failed: no file name".to_string())?
        .to_string_lossy()
        .into_owned();
    let tmp = path.with_file_name(format!(".{name}.tmp"));
    let mut result = Err(INCOMPLETE_WRITE.to_string());
    for _attempt in 0..2 {
        // A temp left by a crash would make `create_new` fail. It is never the live file.
        let _ = fs::remove_file(&tmp);
        result = write_new_file(&tmp, contents.as_bytes());
        if result.is_ok() {
            break; // one retry, then give up loudly
        }
    }
    let result = result.and_then(|()| {
        fs::rename(&tmp, path).map_err(|e| format!("Could not replace the file ({e}). Your previous data was not replaced."))
    });
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    owner_only(path, 0o600);
    sync_dir(path.parent());
    Ok(())
}

/// Create `path` (it must not exist), owner-only on Unix, write all of `bytes`, flush them to
/// the device, and check the length on disk. The handle is closed before returning, which
/// Windows needs before the file can be renamed.
fn write_new_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let not_replaced = |e: std::io::Error| format!("write failed ({e}). Your previous data was not replaced.");
    let mut file = opts.open(path).map_err(not_replaced)?;
    file.write_all(bytes).map_err(not_replaced)?;
    file.sync_all().map_err(not_replaced)?;
    // Compare BYTE length (a Rust str's len() is bytes), not char count.
    let written = file.metadata().map_err(not_replaced)?.len();
    drop(file);
    if written != bytes.len() as u64 {
        return Err(INCOMPLETE_WRITE.into());
    }
    Ok(())
}

/// After a rename, flush the FOLDER too (Unix), or a crash can lose the rename itself. Best
/// effort: Windows cannot open a directory this way and needs nothing extra.
#[cfg(unix)]
fn sync_dir(dir: Option<&Path>) {
    if let Some(dir) = dir {
        if let Ok(d) = fs::File::open(dir) {
            let _ = d.sync_all();
        }
    }
}
#[cfg(not(unix))]
fn sync_dir(_dir: Option<&Path>) {}

/// 🔒 Owner-only permissions on Unix (Linux, macOS, Android): the keystore 0600, its folder
/// 0700. `fs::write` / `create_dir_all` use the umask, usually 0644 / 0755, so on a shared
/// Linux machine other accounts could copy the encrypted keystore and guess its passphrase
/// offline (security review, 2026-11-06, once 0.6.5 shipped a .deb). Best effort: a failure
/// (a FAT USB stick has no modes) leaves the file as the OS made it. Windows: per-user ACLs.
#[cfg(unix)]
fn owner_only(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
}
#[cfg(not(unix))]
fn owner_only(_path: &Path, _mode: u32) {}

/// The directory holding the keystore. PORTABLE-FIRST: if a `data/` folder next to the
/// executable is writable (a USB / unzipped portable build), use it so keys travel with
/// the app. Otherwise fall back to the OS app-config dir (installed builds, read-only
/// locations like Program Files). The choice is made fresh each launch — plugging the same
/// USB into another machine "just works", and an installed copy uses per-user config.
fn keystore_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Some(dir) = portable_dir_if_writable() {
        return Ok(dir);
    }
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("no app config dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir failed: {e}"))?;
    owner_only(&dir, 0o700);
    exclude_from_backup(&dir);
    Ok(dir)
}

/// 🔒 iOS: keep the keystore folder OUT of iCloud and Finder/iTunes backups (security review,
/// 2026-11-28, before Fountain ships on iOS). The app-config folder is Library/Application
/// Support, which iOS backs up by default: the iOS version of Android's `allowBackup`, which is
/// off there for the same reason (cross-platform.adversarial.test.ts). An encrypted keystore in
/// a cloud backup is a copy someone can guess passphrases against offline, forever. Setting
/// `NSURLIsExcludedFromBackupKey` on the FOLDER excludes everything in it, including the file
/// each save renames into place. Set on every resolve, so it holds even if iOS drops it.
///
/// Best effort: if it fails the keystore still works, it is only backed up. The file itself is
/// also given `NSFileProtectionComplete` by the app's entitlements (unreadable while the phone
/// is locked). ⚠️ Not built yet: there is no iOS toolchain on the Windows machine this was
/// written on, so this compiles only when Fountain is next built on a Mac.
#[cfg(target_os = "ios")]
fn exclude_from_backup(dir: &Path) {
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSNumber, NSURLIsExcludedFromBackupKey, NSURL};
    let Some(url) = NSURL::from_directory_path(dir) else {
        return;
    };
    let yes = NSNumber::new_bool(true);
    let value: &AnyObject = &yes;
    // SAFETY: NSURLIsExcludedFromBackupKey takes a boolean NSNumber, which is what is passed, and
    // the key is an immutable static NSString from Foundation.
    let _ = unsafe { url.setResourceValue_forKey_error(Some(value), NSURLIsExcludedFromBackupKey) };
}
#[cfg(not(target_os = "ios"))]
fn exclude_from_backup(_dir: &Path) {}

/// Returns the exe-adjacent `data/` dir IFF we can actually create + write in it; else None.
/// A write probe (not just "is it there") is what makes the auto-detect honest — a folder
/// can exist but be read-only (Program Files, a locked mount), in which case we must fall back.
///
/// 🚨 NEVER ON A PHONE (iOS readiness, 2026-11-12). Portable storage is a desktop idea (a USB
/// stick). On Android the "exe" is the system's app_process, which is read-only, so this
/// already fell through by luck. On the iOS SIMULATOR the app bundle IS writable, so keys
/// would have been written INSIDE the .app and wiped by the next install; on a real iPhone the
/// bundle is read-only and signed. A phone always uses the app's own sandboxed data folder.
fn portable_dir_if_writable() -> Option<PathBuf> {
    if cfg!(mobile) {
        return None;
    }
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let data_dir = exe_dir.join(PORTABLE_DIR);
    fs::create_dir_all(&data_dir).ok()?;
    // 🔒 The same 0700 as the app-config folder (keystore_dir); it was missing here (C9).
    owner_only(&data_dir, 0o700);
    // Probe write access with a temp file, then clean it up. If this fails the location is
    // read-only and we fall back to app-config.
    let probe = data_dir.join(".write-test");
    fs::write(&probe, b"ok").ok()?;
    let _ = fs::remove_file(&probe);
    Some(data_dir)
}

/// The path we WRITE to — always the current `signbit-keystore.json` name.
fn keystore_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(keystore_dir(app)?.join(KEYSTORE_FILE))
}

/// The path to READ from, honouring the legacy filename. READ-BOTH / WRITE-NEW: prefer
/// `signbit-keystore.json`, else fall back to a pre-0.6 `keystore.json` sitting in the SAME
/// directory. Returns None when neither exists (a genuine first run).
///
/// The old file is deliberately never renamed, moved, or deleted — this is a signer, and
/// mutating key material at startup to satisfy a cosmetic rename is a bad trade. An install
/// upgraded in place therefore reads the legacy file until its next save, which writes the new
/// name; from then on the new name wins here and the stale legacy file is simply ignored.
fn existing_keystore_path(app: &tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    let dir = keystore_dir(app)?;
    let current = dir.join(KEYSTORE_FILE);
    if current.exists() {
        return Ok(Some(current));
    }
    let legacy = dir.join(LEGACY_KEYSTORE_FILE);
    if legacy.exists() {
        return Ok(Some(legacy));
    }
    Ok(None)
}

/// Read the encrypted keystore JSON, or `None` if it doesn't exist yet (first run).
#[tauri::command]
fn load_keystore(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let Some(path) = existing_keystore_path(&app)? else {
        return Ok(None);
    };
    fs::read_to_string(&path)
        .map(Some)
        .map_err(|e| format!("read failed: {e}"))
}

/// Write the encrypted keystore JSON (opaque ciphertext envelope from JS). Always writes the
/// CURRENT filename, even when the load came from the legacy one — that's the migration.
#[tauri::command]
fn save_keystore(app: tauri::AppHandle, contents: String) -> Result<(), String> {
    let path = keystore_path(&app)?;
    // Write-VERIFIED: a silently truncated keystore is the worst failure this app has, because
    // the user only discovers it at unlock time on a device they may no longer be able to fix.
    write_verified(&path, &contents)
}

/// Where the keystore is stored, for display in Settings. `portable` = true means it lives
/// next to the app (USB-portable); false = the per-user OS config dir. Only the FOLDER is
/// returned (not the file), and it's non-secret location metadata — no key material.
#[derive(serde::Serialize)]
struct StorageInfo {
    portable: bool,
    dir: String,
}

#[tauri::command]
fn storage_info(app: tauri::AppHandle) -> Result<StorageInfo, String> {
    let portable = portable_dir_if_writable();
    let dir = match &portable {
        Some(d) => d.clone(),
        None => keystore_dir(&app)?,
    };
    Ok(StorageInfo {
        portable: portable.is_some(),
        dir: dir.to_string_lossy().into_owned(),
    })
}

/// A keystore found in the location NOT currently in use, offered for restore. The common
/// case: the app just switched to portable storage (empty `data/`) but the user's real
/// keystore still sits in the per-user OS config dir from before — so first-run would wrongly
/// look empty. We surface that file so it can be restored instead of starting fresh.
#[derive(serde::Serialize)]
struct RestoreCandidate {
    path: String,
    /// WHICH location this file came from — "appData" or "portable".
    ///
    /// The path alone was being handed to the UI and printed raw, which asks the user to parse
    /// `%APPDATA%\Roaming\io.signbit.fountain\…` and work out what it means. Naming the
    /// location lets the screen say "an older copy in the app-data folder" in words, which is
    /// what makes the offer explicable — especially on a portable install, where a leftover
    /// app-data keystore predates the move to portable and may well be locked with a passphrase
    /// the user no longer has.
    ///
    /// Today this is always "appData" (see the portable-only guard in `restore_candidate`), but
    /// it is reported rather than assumed: the inactive location is a property of how storage
    /// resolved at launch, and a UI that hardcodes "app data" would silently start lying if the
    /// direction is ever reversed.
    location: &'static str,
}

/// The app-config keystore, regardless of whether portable is currently active — checking BOTH
/// the current and legacy filenames, newest name first. Used to look for a "previous" keystore
/// when the active (portable) location is empty. A user upgrading from a pre-0.6 installed build
/// to a portable one has a legacy-named file here, so skipping that name would silently strand it.
fn app_config_keystore_path(app: &tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("no app config dir: {e}"))?;
    for name in [KEYSTORE_FILE, LEGACY_KEYSTORE_FILE] {
        let p = dir.join(name);
        if p.exists() {
            return Ok(Some(p));
        }
    }
    Ok(None)
}

/// If the ACTIVE keystore location has no file but the INACTIVE one does, return that file as
/// a restore candidate. Today that means: running portable with an empty `data/`, while an old
/// keystore still exists in the OS config dir. Returns None when there's nothing to offer
/// (active file exists, or no other copy anywhere).
#[tauri::command]
fn restore_candidate(app: tauri::AppHandle) -> Result<Option<RestoreCandidate>, String> {
    Ok(restore_candidate_path(&app)?.map(|p| RestoreCandidate {
        path: p.to_string_lossy().into_owned(),
        location: "appData",
    }))
}

/// THE ONE place the restore candidate is resolved, shared by `restore_candidate` (which shows
/// it) and `read_restore_candidate` (which reads it), so the two can never disagree.
fn restore_candidate_path(app: &tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    // If the active location already has a keystore under EITHER name, there's nothing to
    // restore into — `load_keystore` will have picked it up.
    if existing_keystore_path(app)?.is_some() {
        return Ok(None);
    }
    // Only meaningful when portable is active (the "other" location is the OS config dir).
    if portable_dir_if_writable().is_none() {
        return Ok(None);
    }
    // The candidate is the OS config dir copy — the only inactive location that exists today
    // (this branch is reached only when portable is active, per the guard above).
    app_config_keystore_path(app)
}

/// Read the auto-detected restore candidate (`restore_candidate`) and return its text, so JS
/// can VERIFY the passphrase decrypts it BEFORE anything is copied into place. Never writes.
///
/// 🚨 **TAKES NO PATH** (security review C6, 2026-11-28). It used to be `read_keystore_at(path)`,
/// which read ANY file the webview named, up to 16 MB: a script running in the webview (an XSS
/// bug, a bad dependency) could read the user's SSH keys or another wallet's files, past the fs
/// plugin's scope. Its only caller ever read the candidate path, so the path is now resolved
/// here, the same way `restore_candidate` resolves it, and nothing else can be read. A file the
/// user picks is read in the webview (RestoreScreen `pickFile`), never through Rust.
///
/// Reads EITHER a bare keystore envelope OR a full app backup (the restore screen sniffs which
/// by content) — so the size bound is MAX_READ_BYTES, not a keystore-sized guess, and the error
/// must not claim the file "isn't a keystore" when a valid backup is exactly what it is.
#[tauri::command]
fn read_restore_candidate(app: tauri::AppHandle) -> Result<String, String> {
    let p = restore_candidate_path(&app)?.ok_or_else(|| "There is no earlier keystore to restore.".to_string())?;
    let meta = fs::metadata(&p).map_err(|e| format!("cannot read that file: {e}"))?;
    if meta.len() > MAX_READ_BYTES {
        return Err(format!(
            "That file is {} MB — larger than the {} MB limit for a keystore or backup file.",
            meta.len() / (1024 * 1024),
            MAX_READ_BYTES / (1024 * 1024)
        ));
    }
    fs::read_to_string(&p).map_err(|e| format!("read failed: {e}"))
}

/// Commit a restore: copy the chosen keystore text into the ACTIVE keystore location. Called
/// only AFTER JS has verified the passphrase decrypts it, so we never overwrite the active
/// store with a file the user can't open. Writes the envelope text verbatim.
#[tauri::command]
fn restore_keystore(app: tauri::AppHandle, contents: String) -> Result<(), String> {
    let path = keystore_path(&app)?;
    // Write-VERIFIED — this one OVERWRITES the active keystore, so a short write here would
    // replace working keys with an unopenable file. JS has already proven the passphrase opens
    // the source, so the only remaining risk is the write itself; don't leave it unchecked.
    write_verified(&path, &contents)
}

/// Delete the keystore from the ACTIVE location — the "reset this device" wipe, called only
/// after the UI's two confirmation gates. This is the one command that destroys key material,
/// and it is reachable from the LOCK screen (by definition by someone who cannot prove they
/// own the data), so its contract is deliberately narrow.
///
/// ⚠️ Deletes BOTH filenames in the active dir. `existing_keystore_path` is read-both /
/// write-new, so a pre-0.6 install can have `keystore.json` sitting beside (or instead of)
/// `signbit-keystore.json`. Removing only the current name would leave the legacy file behind,
/// and the very next `load_keystore` would resolve to it — the app would reopen still locked,
/// to the same passphrase the user just told us they'd lost. A reset that doesn't reset is
/// worse than no reset at all.
///
/// Only the ACTIVE location is touched. A keystore in the inactive location (the portable /
/// app-config pair) is left alone on purpose: it's the same file `restore_candidate` offers as
/// a recovery route, and this command's job is to unblock first-run, not to erase every copy
/// on the machine. Missing files are not an error — the wipe is idempotent, so a retry after a
/// partial failure always converges.
#[tauri::command]
fn wipe_keystore(app: tauri::AppHandle) -> Result<(), String> {
    let dir = keystore_dir(&app)?;
    for name in [KEYSTORE_FILE, LEGACY_KEYSTORE_FILE] {
        let path = dir.join(name);
        if !path.exists() {
            continue;
        }
        fs::remove_file(&path).map_err(|e| format!("could not delete {name}: {e}"))?;
    }
    // A temp copy `write_verified` left behind if the app died mid-save holds ciphertext too.
    let _ = fs::remove_file(dir.join(format!(".{KEYSTORE_FILE}.tmp")));
    // Verify the erase the same way writes are verified: report success only when the files are
    // provably gone. A remove_file that reports Ok while the file survives (a lock, a
    // permissions quirk) would tell the user their keys were destroyed when they were not —
    // the exact inverse of the write-verify failure, and just as bad to get wrong.
    if existing_keystore_path(&app)?.is_some() {
        return Err("The keystore could not be deleted (a file may be in use). Nothing was \
                    reset — close any other copy of this app and try again."
            .into());
    }
    Ok(())
}

/*
  iOS Save-As (2026-11-12). The dialog plugin's iOS `save()` cannot hand back a path to write
  into: iOS only offers "export THIS file to where the user chooses". So the plugin exports the
  file `Documents/<fileName>` from the app's own container, creating it EMPTY when it is not
  there, and the app then writes to the returned location, which on iOS is outside the app's
  sandbox. The result is an empty file in Files. These two commands put the real contents at
  that exact path FIRST (the plugin only creates the empty file when none exists), so what gets
  exported is the real file, then remove the staged copy afterwards. lib/download.ts drives it.

  ⚠️ iOS only. On every other platform they refuse, so a desktop build has no command that
  writes into the user's Documents folder. The name must be a bare file name.
*/
#[cfg(target_os = "ios")]
fn staged_export_path(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    use tauri::Manager;
    if name.is_empty() || name.len() > 200 || name.contains('/') || name.contains('\\') || name.starts_with('.') {
        return Err("invalid file name".into());
    }
    let dir = app.path().document_dir().map_err(|e| format!("no documents dir: {e}"))?;
    Ok(dir.join(name))
}

#[tauri::command]
fn stage_export_file(app: tauri::AppHandle, name: String, contents: String) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        let path = staged_export_path(&app, &name)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
        }
        return write_verified(&path, &contents);
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, name, contents);
        Err("only used on iOS".into())
    }
}

#[tauri::command]
fn unstage_export_file(app: tauri::AppHandle, name: String) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        let path = staged_export_path(&app, &name)?;
        if path.exists() {
            fs::remove_file(&path).map_err(|e| format!("remove failed: {e}"))?;
        }
        return Ok(());
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, name);
        Err("only used on iOS".into())
    }
}

/// 🔒 Hide the window from screenshots, screen recording and screen sharing WHILE THE 24 WORDS
/// ARE ON SCREEN (security review C10, 2026-11-28). Android sets FLAG_SECURE window-wide, but the
/// desktop window had no protection while a seed showed. It is switched on only for the seed
/// screens (KeysScreen word grid and key import, `useSeedScreenGuard` in lib/screen-protect.ts), not the whole app, because
/// Fountain is filmed for the guides and tutorials. Windows: WDA_EXCLUDEFROMCAPTURE; macOS:
/// NSWindowSharingNone; Linux has no equivalent, so it does nothing there. A no-op on phones:
/// Android's flag already covers the whole window, and iOS has none (KeysScreen closes the
/// words when the app is hidden instead).
///
/// A command of our own rather than the window plugin's permission, so the webview gains this
/// one switch and nothing else from the window API.
#[tauri::command]
fn set_seed_protection(window: tauri::WebviewWindow, on: bool) -> Result<(), String> {
    #[cfg(desktop)]
    {
        window.set_content_protected(on).map_err(|e| format!("could not protect the window: {e}"))?;
    }
    #[cfg(mobile)]
    {
        let _ = (window, on);
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![
            load_keystore,
            save_keystore,
            storage_info,
            restore_candidate,
            read_restore_candidate,
            restore_keystore,
            wipe_keystore,
            stage_export_file,
            unstage_export_file,
            set_seed_protection
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh, empty folder under the OS temp dir for one test.
    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("fountain-write-verified-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn writes_a_new_file_and_replaces_an_old_one_whole() {
        let dir = scratch("replace");
        let path = dir.join(KEYSTORE_FILE);
        write_verified(&path, "first").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "first");
        write_verified(&path, "second, longer").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "second, longer");
        // No temp file is left beside it.
        let names: Vec<_> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from(KEYSTORE_FILE)]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_stale_temp_from_a_crash_does_not_block_the_next_save() {
        let dir = scratch("stale");
        let path = dir.join(KEYSTORE_FILE);
        fs::write(dir.join(format!(".{KEYSTORE_FILE}.tmp")), "half a keystore").unwrap();
        write_verified(&path, "whole").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "whole");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 🚨 C9: a failed write must leave the previous keystore exactly as it was, so the error's
    /// "Your previous data was not replaced" is true. The temp path is made unusable (a folder
    /// sits where the temp file would go), which fails the write before the rename.
    #[test]
    fn a_failed_write_leaves_the_previous_file_untouched() {
        let dir = scratch("fail");
        let path = dir.join(KEYSTORE_FILE);
        fs::write(&path, "the working keystore").unwrap();
        fs::create_dir_all(dir.join(format!(".{KEYSTORE_FILE}.tmp")).join("blocker")).unwrap();
        let err = write_verified(&path, "a new keystore").unwrap_err();
        assert!(err.contains("not replaced"), "{err}");
        assert_eq!(fs::read_to_string(&path).unwrap(), "the working keystore");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn the_keystore_is_owner_only_from_the_moment_it_exists() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("mode");
        let path = dir.join(KEYSTORE_FILE);
        write_verified(&path, "secret").unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        // The temp file itself is 0600 FROM CREATION, before anything later sets the mode
        // (write_verified also calls owner_only, which would hide a missing `mode(0o600)`).
        let tmp = dir.join(".created.tmp");
        write_new_file(&tmp, b"secret").unwrap();
        assert_eq!(fs::metadata(&tmp).unwrap().permissions().mode() & 0o777, 0o600);
        let _ = fs::remove_dir_all(&dir);
    }
}
