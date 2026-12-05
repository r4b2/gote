# Audit Fixes (Must + Should) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix audit findings 1–9 of the 2026-12-05 full-repo audit: auto-lock across sleep, wrong-password second-machine setup, duplicate draft notes, unbounded backups, fake settings save, pasted images not autosaved, image re-decryption on every render, listener leak per login, and dead IPC commands.

**Architecture:** Backend fixes stay in the existing layers (`auth.rs`, `app.rs`, `backup.rs`) with `cargo test` coverage, using the existing `Env` test helper in `app.rs`. Frontend fixes are local edits to `frontend/src/main.js` (no framework, no test runner exists), verified by `bun run build` plus a scripted manual check in `tauri dev`.

**Tech Stack:** Rust (Tauri v2, `std::time::SystemTime`, `zip`), vanilla JS (Vite, bun).

**Spec:** The audit findings, restated in "Findings" below (the audit only exists in the chat, so it travels here).

## Findings (spec)

1. Auto-lock fails across suspend: backend sessions use `Instant` (stops during suspend on Linux/macOS); frontend resets `lastActivityTime` on the first mouse move after wake without checking it.
2. `complete_initial_setup` into a synced folder that already has `.gote_config.json` accepts any password, so a second machine silently writes notes under a different key. `set_password` has no guard either.
3. Draft note: `isDraftMode` flips to `false` only after `await CreateNoteWithCategory`, so keystrokes during the await create extra notes.
4. `<notes>/backups/backup-*.zip` is never pruned (grows forever inside the synced folder).
5. "Save Settings" is a placeholder that alerts "Settings saved" and saves nothing.
6. Pasting an image sets `textarea.value` directly; no `input` event, so no autosave and no draft creation.
7. Every `renderNotesList` (after every autosave) decrypts every image again via `GetImageAsDataURL`.
8. Every login calls `startActivityTracking`, adding 5 listeners and a `setInterval` that are never removed.
9. Dead code: 9 unused IPC commands plus unused constants/helpers.

## Global Constraints

- No frontend framework; no new npm packages and no new crates.
- On-disk format must stay byte-compatible with the Go version (note/image JSON, `.gote_config.json`, password hash file).
- Never modify `testdata/go-fixtures/`; tests copy it into temp dirs.
- `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings` must pass (run in `src-tauri/`).
- Commits: Conventional Commits (`type(scope): summary`), **no `Co-Authored-By` or Claude attribution trailer**.
- `CLAUDE.md` and `AGENTS.md` mirror each other: edit both or neither.
- Backend commands: `cd src-tauri && cargo test`. Frontend build check: `cd frontend && bun run build`.

## Review Focus

1. **Stale `password_hash` from an earlier install + brand-new empty notes folder** → setup with a new password must still succeed (Task 3 test `setup_with_stale_local_hash_and_new_folder_succeeds`).
2. **Setup into a synced folder with the correct password** → succeeds and the existing notes are visible (Task 3 test `setup_into_synced_folder_accepts_right_password`).
3. **Unsaved editor text when the idle lock fires after wake** → text stays in the editor; after re-login the next keystroke autosaves it (Task 2 manual step 4).
4. **Backups folder holding the user's own files or a half-written `.zip.tmp`** → pruning leaves them alone (Task 5 test `prune_keeps_newest_backups`).
5. **Pasting an image into an empty new note** → the note gets created with the image reference (Task 7 manual step).

Known and deliberately **not** fixed here (needs a product decision): a synced folder that has `.gote_config.json` but zero notes still accepts any password on a fresh machine (`auth.rs:215`); changing only the notes folder in Settings to another existing synced folder keeps the old local hash/salt.

---

### Task 1: Wall-clock session expiry (backend part of finding 1)

**Files:**
- Modify: `src-tauri/src/auth.rs` (imports, `sessions` field, `create_session`, `validate_session`, `cleanup_expired`, tests)

**Interfaces:**
- Produces: `AuthManager.sessions: HashMap<String, SystemTime>` (private). Public API unchanged.

- [ ] **Step 1: Write the failing test** in `auth.rs` tests:

```rust
#[test]
fn session_expiry_uses_wall_clock() {
    let tmp = tempfile::tempdir().unwrap();
    let mut auth = AuthManager::new(tmp.path().join("h"), tmp.path().join("n"));
    let id = auth.create_session();
    // A suspend: the wall clock passed the expiry while the process was frozen.
    auth.sessions
        .insert(id.clone(), SystemTime::now() - Duration::from_secs(1));
    assert!(!auth.validate_session(&id));
    assert!(!auth.has_session(&id));
}
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `cd src-tauri && cargo test session_expiry_uses_wall_clock`
Expected: compile error `mismatched types` (expected `Instant`, found `SystemTime`).

- [ ] **Step 3: Switch `sessions` to `SystemTime`**

`use std::time::{Duration, SystemTime};` (drop `Instant`). Expiry = `SystemTime::now() + self.session_timeout`; expired when `SystemTime::now() > expires`; `cleanup_expired` retains `now <= *expires`. One-line comment on the field: `// Wall clock: Instant stops during suspend on Linux/macOS, so the lock would never fire after sleep.`

- [ ] **Step 4: Run all tests**

Run: `cd src-tauri && cargo test && cargo clippy --all-targets -- -D warnings && cargo fmt --check`
Expected: all pass (existing `session_expiry` / `session_slides_and_cleanup` still pass).

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/auth.rs
git commit -m "fix(auth): expire sessions by wall clock so sleep counts"
```

---

### Task 2: Activity tracking registers once and locks after sleep (frontend part of finding 1, finding 8)

**Files:**
- Modify: `frontend/src/main.js:142-145` (state), `:1603-1711` (`startActivityTracking`, `startSessionValidation`, `handleVisibilityChange`), `:1746-1763` (`handleAutoLogout`)

**Interfaces:**
- Produces (module-level in `main.js`): `let activityTrackingStarted = false;`, `function idleTooLong(): boolean` (`Date.now() - lastActivityTime >= INACTIVITY_TIMEOUT`), `function resetInactivityTimer(): void` (the current inner `resetTimer`, moved out unchanged).

- [ ] **Step 1: Restructure `startActivityTracking()`**

Every call: `lastActivityTime = Date.now(); resetInactivityTimer();`. Then `if (activityTrackingStarted) return; activityTrackingStarted = true;` and only after that register the 5 activity listeners, `startSessionValidation()` and the `visibilitychange` listener.

- [ ] **Step 2: Check idle time before treating activity as activity**

- Activity listener body: `if (!document.hasFocus()) return; if (currentUser && idleTooLong()) { handleAutoLogout(); return; } resetInactivityTimer(); refreshSession();`
- `handleVisibilityChange`: when visible and `currentUser`, first `if (idleTooLong()) { await handleAutoLogout(); return; }`.
- `startSessionValidation` interval: when `currentUser`, first `if (idleTooLong()) { await handleAutoLogout(); return; }`, then the existing `IsAuthenticated` check.
- `handleAutoLogout`: set `currentUser = null` **before** `await Logout()` so a burst of events triggers only one effective logout.

- [ ] **Step 3: Build**

Run: `cd frontend && bun run build`
Expected: build succeeds, no errors.

- [ ] **Step 4: Manual check in `frontend/node_modules/.bin/tauri dev`**

Temporarily set `INACTIVITY_TIMEOUT = 60 * 1000` (**do not commit this**). Log in, open a note, type text, wait 2 s (autosave), then type one more word and immediately run `systemctl suspend`. Wake after > 60 s and move the mouse: the login screen must show. Log in again: the editor still has the extra word, and typing one character saves it. Log out and in 3 times, then confirm (via a temporary `console.log` in the activity listener, removed afterwards) that one mouse move logs once, not 4 times. Restore `INACTIVITY_TIMEOUT = 30 * 60 * 1000`.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/main.js
git commit -m "fix(ui): lock after sleep and register activity tracking once"
```

---

### Task 3: Setup verifies the password against an existing synced folder (finding 2)

**Files:**
- Modify: `src-tauri/src/auth.rs` (new method), `src-tauri/src/app.rs:225-275` (`complete_initial_setup`), `src-tauri/src/app.rs:277-285` (`set_password`), tests in `app.rs`

**Interfaces:**
- Produces: `AuthManager::has_synced_config(&self) -> bool` (`<notes>/.gote_config.json` exists).
- Error strings (exact): `"password does not match the existing notes in this folder"`, `"password is already set"`.

- [ ] **Step 1: Write the failing tests** in `app.rs` tests (use the existing `Env`, `copy_dir`, `FIXTURES`):

```rust
#[test]
fn setup_into_synced_folder_rejects_wrong_password() {
    let env = Env::new();
    copy_dir(&Path::new(FIXTURES).join("notes"), &env.notes());
    let mut core = AppCore::startup(env.config_path());
    let err = core
        .complete_initial_setup(env.notes().to_str().unwrap(), env.hash().to_str().unwrap(), "wrongpass1", "wrongpass1")
        .unwrap_err();
    assert_eq!(err.to_string(), "password does not match the existing notes in this folder");
    assert!(!env.config_path().exists());
    assert!(!env.hash().exists());
}

#[test]
fn setup_into_synced_folder_accepts_right_password() {
    // same setup, password "testpass123" -> Ok, and core.get_all_notes() is not empty
}

#[test]
fn setup_with_stale_local_hash_and_new_folder_succeeds() {
    let env = Env::new();
    env.set_up(); // leaves a password_hash for "secret1" at env.hash()
    let mut core = AppCore::startup(env.tmp.path().join("cfg2").join("config"));
    let fresh = env.tmp.path().join("fresh-notes");
    core.complete_initial_setup(fresh.to_str().unwrap(), env.hash().to_str().unwrap(), "other22", "other22")
        .unwrap();
    assert!(core.is_authenticated());
}

#[test]
fn set_password_refuses_when_already_set() {
    let env = Env::new();
    let mut core = env.set_up();
    assert_eq!(core.set_password("newpass1").unwrap_err().to_string(), "password is already set");
}
```

- [ ] **Step 2: Run them and confirm the failures**

Run: `cd src-tauri && cargo test -- setup_ set_password_refuses`
Expected: `setup_into_synced_folder_rejects_wrong_password` and `set_password_refuses_when_already_set` FAIL (setup returns Ok / set_password returns Ok); the other two already pass and must keep passing.

- [ ] **Step 3: Implement**

- `auth.rs`: `pub fn has_synced_config(&self) -> bool`.
- `complete_initial_setup`: after the length/match checks and the `create_dir_all` calls, and **before** `save_to(&self.config_path)`, build a throwaway `AuthManager::new(hash_path.clone(), notes_path.clone())`. If `has_synced_config()` and `!verify_password(password)`, return the mismatch error. The rest of the function stays as is (after a passed check, `store_password_hash` reuses the folder's salt and rewrites the local hash, which is correct).
- `set_password`: return `"password is already set"` when `!auth.is_first_time_setup()`.

- [ ] **Step 4: Run all tests and lints**

Run: `cd src-tauri && cargo test && cargo clippy --all-targets -- -D warnings && cargo fmt --check`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/auth.rs src-tauri/src/app.rs
git commit -m "fix(auth): verify setup password against an existing synced folder"
```

---

### Task 4: No duplicate notes while the draft is being created (finding 3)

**Files:**
- Modify: `frontend/src/main.js:1062-1088` (draft branch of the editor `input` handler), `:1156-1206` (draft branch of `saveCurrentNote`)

- [ ] **Step 1: Claim the draft before awaiting**

In both places: set `isDraftMode = false` immediately before `await callAPI(() => CreateNoteWithCategory(...))`; in the `catch`, set `isDraftMode = true` again.

- [ ] **Step 2: Save keystrokes typed during the create**

In the `input` handler, after `currentNote = newNote` (and the list update), replace the bare `return` with `noteContent.dispatchEvent(new Event("input")); return;` so the normal autosave path compares `noteContent.value` with `currentNote.content` and saves the rest.

- [ ] **Step 3: Build**

Run: `cd frontend && bun run build`
Expected: succeeds.

- [ ] **Step 4: Manual check in `tauri dev`**

Ctrl+N, hold a letter key for ~1 s, wait 2 s, close the editor. Exactly one new note exists and it holds all typed characters. In `<notes dir>`, only one new `<id>.json` file appeared.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/main.js
git commit -m "fix(ui): create a draft note only once while typing"
```

---

### Task 5: Prune old backups (finding 4)

**Files:**
- Modify: `src-tauri/src/backup.rs` (new const + fn, call in `backup_notes` after the rename, tests)

**Interfaces:**
- Produces: `pub const BACKUPS_TO_KEEP: usize = 14;` and `pub fn prune_old_backups(backups_dir: &Path, keep: usize) -> io::Result<usize>` (returns how many files it deleted). Only file names matching `backup-*.zip` count; they are sorted by name (the `YYYYMMDD-HHMM` stamp sorts chronologically) and all but the newest `keep` are deleted.

- [ ] **Step 1: Write the failing tests**

```rust
#[test]
fn prune_keeps_newest_backups() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    for day in 1..=16 {
        fs::write(dir.join(format!("backup-202601{day:02}-0900.zip")), "z").unwrap();
    }
    fs::write(dir.join("notes.txt"), "mine").unwrap();
    fs::write(dir.join("backup-20260120-0900.zip.tmp"), "partial").unwrap();
    assert_eq!(prune_old_backups(dir, 14).unwrap(), 2);
    assert!(!dir.join("backup-20260101-0900.zip").exists());
    assert!(!dir.join("backup-20260102-0900.zip").exists());
    assert!(dir.join("backup-20260103-0900.zip").exists());
    assert!(dir.join("notes.txt").exists());
    assert!(dir.join("backup-20260120-0900.zip.tmp").exists());
}

#[test]
fn backup_notes_prunes_old_backups() {
    // notes dir from fixtures; pre-create backups/backup-202001{01..=14}-0000.zip,
    // call backup_notes, then exactly BACKUPS_TO_KEEP backup-*.zip remain and
    // backup-20200101-0000.zip is gone.
}
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `cd src-tauri && cargo test prune`
Expected: compile error, `prune_old_backups` not found.

- [ ] **Step 3: Implement `prune_old_backups` and call it**

In `backup_notes`, after the successful `fs::rename`: `if let Err(e) = prune_old_backups(&backups_dir, BACKUPS_TO_KEEP) { log::warn!("backup: pruning old backups failed: {e}"); }` (a pruning failure must not fail the backup).

- [ ] **Step 4: Run all tests and lints**

Run: `cd src-tauri && cargo test && cargo clippy --all-targets -- -D warnings && cargo fmt --check`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/backup.rs
git commit -m "fix(backup): keep only the newest 14 backups"
```

---

### Task 6: Settings "Save" actually saves (finding 5)

**Files:**
- Modify: `src-tauri/src/app.rs:476` (`update_settings`) + tests, `frontend/src/main.js:1774-1778` (`handleSaveSettings`)

**Interfaces:**
- Consumes: `UpdateSettings(notesPath, passwordHashPath)` from `api.js` (exists), `handleAutoLogout()` (Task 2 version).

- [ ] **Step 1: Write the failing test**

```rust
#[test]
fn update_settings_requires_login() {
    let env = Env::new();
    let mut core = env.set_up();
    core.logout();
    let other = env.tmp.path().join("elsewhere");
    let err = core.update_settings(other.to_str().unwrap(), "").unwrap_err();
    assert!(err.to_string().contains("session expired"));
    assert_eq!(core.get_settings().notes_path, env.notes().to_str().unwrap());
    assert!(!other.exists());
}
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `cd src-tauri && cargo test update_settings_requires_login`
Expected: FAIL (`update_settings` returns Ok).

- [ ] **Step 3: Add `self.require_auth()?;` as the first line of `update_settings`**

- [ ] **Step 4: Run backend tests**

Run: `cd src-tauri && cargo test && cargo clippy --all-targets -- -D warnings && cargo fmt --check`
Expected: all pass (existing `update_settings_logs_out` is logged in, so it still passes).

- [ ] **Step 5: Wire the frontend**

`handleSaveSettings`: `await callAPI(() => UpdateSettings(notesPathInput.value.trim(), passwordHashPathInput.value.trim()))`. On error (unless the message contains `session expired`): `alert("Failed to save settings: " + error.message)` and return. On success: `closeEditor()`, hide `settingsScreen`, `alert("Settings saved. Please log in again.")`, then `await handleAutoLogout()`.

- [ ] **Step 6: Build and manual check**

Run: `cd frontend && bun run build` (succeeds). In `tauri dev`: Settings → set the notes directory to a new empty temp folder (leave the hash path as is) → Save → the login screen shows. Log in with the same password: the note list is empty (new folder), and `~/.config/gote/config` holds the new path. Set it back afterwards.

- [ ] **Step 7: Commit**

```bash
git add src-tauri/src/app.rs frontend/src/main.js
git commit -m "fix(settings): save storage paths instead of a fake confirmation"
```

---

### Task 7: Pasted images trigger autosave (finding 6)

**Files:**
- Modify: `frontend/src/main.js:1899-1910` (`insertTextAtCursor`)

- [ ] **Step 1: Fire `input` after inserting**

Last line of `insertTextAtCursor`: `textArea.dispatchEvent(new Event("input"));` (programmatic `.value` changes fire no event).

- [ ] **Step 2: Build and manual check**

Run: `cd frontend && bun run build` (succeeds). In `tauri dev`: Ctrl+N, paste a screenshot without typing anything, wait 2 s, close the window from the title bar. Restart and log in: the note with the image exists.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/main.js
git commit -m "fix(editor): autosave after pasting an image"
```

---

### Task 8: Cache decrypted image data URLs (finding 7)

**Files:**
- Modify: `frontend/src/main.js:766-802` (`loadImagesInDOM`), `:1746-1763` (`handleAutoLogout`), `:1780-1792` (`handleLogout`)

**Interfaces:**
- Produces: module-level `const imageDataUrlCache = new Map(); // id -> data URL`.

- [ ] **Step 1: Use the cache**

In `loadImagesInDOM`: take the data URL from `imageDataUrlCache` when present; otherwise `await GetImageAsDataURL(imageId)` and store it. Above the declaration: `// shortcut: unbounded, holds every viewed image until logout; switch to a small LRU if memory becomes a problem.`

- [ ] **Step 2: Drop decrypted images on logout**

Call `imageDataUrlCache.clear()` in `handleAutoLogout` and `handleLogout` (Task 6's settings save goes through `handleAutoLogout`).

- [ ] **Step 3: Build and manual check**

Run: `cd frontend && bun run build` (succeeds). In `tauri dev` with devtools open: open a category with an image note, then edit another note in that category and pause typing 3 times. `Successfully loaded image <id>` logs once per image, not once per autosave. Log out and in: it logs once more.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/main.js
git commit -m "perf(ui): decrypt each image once per session"
```

---

### Task 9: Remove dead commands and helpers (finding 9)

**Files:**
- Modify: `frontend/src/api.js`, `frontend/src/main.js` (imports, `blobToBase64`, `window.*` globals), `frontend/src/constants.js`, `src-tauri/src/commands.rs`, `src-tauri/src/lib.rs` (`generate_handler!`), `src-tauri/src/app.rs`, `src-tauri/src/config.rs`, `src-tauri/src/note_store.rs`, `CLAUDE.md`, `AGENTS.md`

**Interfaces:**
- Keeps: `update_settings` (used since Task 6), `AppCore::permanently_delete_inner` and `ImageStore::delete_image` (image cleanup on permanent delete), `ImageStore::list_images`.

- [ ] **Step 1: Remove the IPC surface of the 9 unused commands**

`get_all_notes`, `search_notes`, `create_note`, `delete_note`, `get_image`, `delete_image`, `list_images`, `cleanup_orphaned_images`, `get_image_stats`: delete the `#[tauri::command]` wrapper in `commands.rs`, the `generate_handler!` entry in `lib.rs`, the `api.js` wrapper (`GetAllNotes`, `SearchNotes`, `CreateNote`, `DeleteNote`, `GetImage`, `DeleteImage`, `ListImages`, `CleanupOrphanedImages`, `GetImageStats`) and the matching `main.js` imports.

- [ ] **Step 2: Remove the now-unused `AppCore` methods**

Delete `search_notes`, `delete_note`, `get_image`, `delete_image`, `cleanup_orphaned_images`, `get_image_stats`, `referenced_images`, and the `ImageData` / `ImageStats` structs, plus the tests that only exercise them. `get_all_notes`, `create_note` and `list_images` are used by many tests: move them into a `#[cfg(test)] impl AppCore { ... }` block in `app.rs` instead of rewriting those tests.

- [ ] **Step 3: Remove other dead code**

- `config.rs`: `Config::load`, `Config::save`, `Config::defaults_for_home` and its test.
- `note_store.rs`: `NoteStore::data_dir`, `move_to_corrupted` and its two tests.
- `constants.js`: `CSS_CLASSES`, `ELEMENT_IDS`, `MESSAGES`, `KEYBOARD_SHORTCUTS`, `STORAGE_KEYS` (keep `UI_CONSTANTS`); fix the `main.js` import.
- `main.js`: `blobToBase64`, and `window.clearSearch`, `window.createNewNote`, `window.hideImageModal` with their comments.
- `CLAUDE.md` and `AGENTS.md` line 52: drop "; `move_to_corrupted` moves one to `corrupted/`".

- [ ] **Step 4: Prove nothing still references them**

Run: `grep -rnE 'GetAllNotes|SearchNotes|CreateNote\b|DeleteNote\b|GetImage\b|DeleteImage|ListImages|CleanupOrphanedImages|GetImageStats|blobToBase64|move_to_corrupted|defaults_for_home|data_dir\(\)|CSS_CLASSES|ELEMENT_IDS|MESSAGES' frontend/src src-tauri/src CLAUDE.md AGENTS.md`
Expected: no output.

- [ ] **Step 5: Full verification**

Run: `cd src-tauri && cargo test && cargo clippy --all-targets -- -D warnings && cargo fmt --check && cd ../frontend && bun run build`
Expected: all pass. Then in `tauri dev`: log in, create, edit, trash, restore, permanently delete a note with an image, paste an image, create a backup — no console errors.

- [ ] **Step 6: Commit**

```bash
git add -A frontend/src src-tauri/src CLAUDE.md AGENTS.md
git commit -m "refactor: remove unused commands and helpers"
```
