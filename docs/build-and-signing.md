# Building & signing VocApp

## Prerequisites

- Rust (rustup, stable) — `cargo` lives in `~/.cargo/bin`, which isn't on `PATH` by default
- Node 20+ / npm
- macOS with Xcode Command Line Tools

## Build

```bash
npm install
npm run tauri dev       # dev run (hot reload)
npm run tauri build     # release .app + .dmg → src-tauri/target/release/bundle/
cd src-tauri && cargo test --lib   # Rust unit tests (SRS)
```

Note: `src-tauri/tauri.conf.json` sets `bundle.macOS.signingIdentity: "VocApp Dev"`, so `npm run tauri build` expects a code-signing identity by that name to exist in your keychain. Create one (see below), rename that field to your own identity, or remove it to fall back to Tauri's default ad-hoc signing. Read the next section before choosing — ad-hoc signing has a real downside for this app.

## Code signing — why it matters here

The app needs the macOS **Accessibility** permission (to read the current text selection). macOS binds a TCC permission grant to the app's **code-signing identity**. With **ad-hoc signing** (Tauri's default) that identity is the exact per-build binary hash, so **every rebuild invalidates the grant** — and worse, the System Settings checkbox keeps showing "on" while the app is actually untrusted. Toggling it doesn't refresh it; only `tccutil reset Accessibility <bundle-id>` or removing the entry does.

**Fix:** sign every build with a **stable local self-signed identity**, so the identity (and therefore the grant) stays constant across rebuilds. You only grant Accessibility once.

## Set up a stable signing identity (recommended, one-time)

1. Generate a self-signed code-signing certificate and import it into your login keychain. The `CN` becomes the identity name — this doc uses `VocApp Dev` to match the default `tauri.conf.json`; pick your own if you prefer, and update `signingIdentity` accordingly.

   ```bash
   openssl req -new -x509 -days 3650 -nodes -keyout key.pem -out cert.pem \
     -subj "/CN=VocApp Dev" \
     -addext "keyUsage=critical,digitalSignature" \
     -addext "extendedKeyUsage=critical,codeSigning" \
     -addext "basicConstraints=critical,CA:false"
   openssl pkcs12 -export -legacy -inkey key.pem -in cert.pem -out cert.p12 -passout pass:vocapp -name "VocApp Dev"
   security import cert.p12 -k ~/Library/Keychains/login.keychain-db -P vocapp -T /usr/bin/codesign
   ```

2. Trust the certificate for code signing (this prompts for confirmation; run it in a normal interactive terminal):

   ```bash
   security add-trusted-cert -r trustRoot -p codeSign -k ~/Library/Keychains/login.keychain-db cert.pem
   ```

3. Build. `npm run tauri build` now signs with `VocApp Dev` automatically.

Keep `key.pem` / `cert.p12` private — they're your signing key, not something to commit.

### Gotcha: the codesign keychain prompt can hang a headless build

The first time codesign uses the key, macOS shows a **"codesign wants to sign using key VocApp Dev"** dialog. In a background or headless build this dialog waits invisibly and the build appears to hang forever. Click **"Always Allow"** once (not just "Allow") and it's remembered. To pre-authorize non-interactively instead:

```bash
security set-key-partition-list -S apple-tool:,apple: -s -k "<your-login-password>" ~/Library/Keychains/login.keychain-db
```

## The .dmg installer (needs an interactive GUI session)

`npm run tauri build` produces two artifacts under `src-tauri/target/release/bundle/`: the `.app` (`macos/VocApp.app`) and a styled `.dmg` installer (`dmg/VocApp_<version>_aarch64.dmg`). The `.dmg` is the one-click download you attach to a GitHub Release.

Tauri builds the `.dmg` with `bundle_dmg.sh`, which mounts a scratch image and runs a **Finder-prettifying AppleScript** (`osascript` driving Finder) to lay out the installer window — icon positions, background, and the drag-to-`Applications` target. That step needs two things a plain background shell doesn't have: a **real GUI login session** (the AppleScript drives Finder, which only exists on an interactive desktop) and **Automation permission** to control Finder (the first run prompts *"… wants to control Finder"* under System Settings → Privacy & Security → Automation — grant it once).

So run the release build from a **normal interactive terminal in your desktop session**. In a headless or backgrounded shell the AppleScript step fails and `bundle_dmg.sh` aborts with an opaque `error running bundle_dmg.sh`; the `.app` is still produced, only the `.dmg` is lost. (Same class of trap as the codesign keychain prompt above — an invisible GUI dialog stalling a non-interactive build.)

Verify the finished image:

```bash
DMG=src-tauri/target/release/bundle/dmg/VocApp_0.4.0_aarch64.dmg
codesign --verify --strict "$DMG"   # signed with "VocApp Dev"
hdiutil verify "$DMG"               # checksum VALID
```

## Install a local build over /Applications

```bash
pkill -f "VocApp.app/Contents/MacOS/vocapp"
rm -rf /Applications/VocApp.app
cp -R src-tauri/target/release/bundle/macos/VocApp.app /Applications/
# If cp raced a .cstemp and broke the signature seal, re-sign in place:
find /Applications/VocApp.app -name "*.cstemp" -delete
codesign --force --deep -s "VocApp Dev" /Applications/VocApp.app
codesign --verify --strict /Applications/VocApp.app   # expect no output
open /Applications/VocApp.app
```

With a stable identity in place, the Accessibility grant survives rebuilds — no re-granting needed after the first time.
