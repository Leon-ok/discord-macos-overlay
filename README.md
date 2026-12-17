# Discord Mac Overlay

A floating call window for Discord on macOS, like a FaceTime call on iOS when you leave the app.
While you're in a Discord call and switch to another app, one person's camera floats above
everything, including full-screen games and other desktops. Switch back to Discord and it fades away.

It's a small mod for the Discord desktop app. It doesn't use Vencord or any other client mod.

## What it does

- **Shows one person.** By default it shows whoever is talking on camera, without switching faster
  than every 2.5 seconds. Otherwise it shows the person you focused in Discord's call view. When
  nobody has their camera on, it shows the speaker's profile picture with a green ring while they talk.
  It shows your own camera only when you're alone in the call.
- **Screen shares.** If you're watching someone's screen share, it shows the screen with their camera
  in the corner.
- **Appears when you leave Discord** and hides when you come back. It never takes focus from the app
  you're in.
- **Click** to go back to the call.
- **Drag a corner** to resize it. A grip shows on the corner under the pointer. You can also
  **pinch** on the trackpad.
- **Drag it anywhere.** When you let go, it keeps your throw's momentum and springs to the nearest
  screen edge. Drag it half off the screen, or flick it hard at the edge, to tuck it away. A tab stays
  visible; click the tab to bring it back.
- **Hover** for mute and leave buttons, the person's name, and whether their mic is off.
- **Shows new messages** in the call's chat: in a DM or group DM call, the DM itself. A message
  drops in as a banner at the top, like a notification on iOS, then shrinks into a red badge with the
  number of unread messages. The badge counts what Discord counts: every message in a DM, only
  @mentions in a server's voice channel. It clears when you read the chat in Discord. A DM you muted
  in Discord shows a dot and no banners. While you share your screen, in Streamer Mode, or when the
  window is too small, there's no banner, only the badge. When the window is tucked away, the count
  shows on the tab.
- **Right-click** for a menu:
  - Show: Automatic, a specific person, or someone's screen share. Choosing a screen share you
    aren't watching starts watching it.
  - Camera on Screen Shares.
  - Show Message Previews: turn the banners off and keep only the badge.
  - Return to Call.
  - Hide for This Call.
- **⌃⌥O** hides it for the rest of the call, or shows it while Discord is in front.

## Install

1. Download **Discord-Mac-Overlay.zip** from the
   [latest release](https://github.com/Leon-ok/discord-macos-overlay/releases/latest) and unzip it.
   The app works from any folder; Applications is just a tidy place for it.
2. Open it. The first time, macOS says it can't verify the app, because it isn't notarized by Apple.
   Click **Done**, then go to System Settings → Privacy & Security, scroll down, click **Open Anyway**
   next to Discord Mac Overlay, and confirm.
3. Click **Allow Access…**, then **Allow** in the window that opens. macOS protects Discord's files, and
   this gives the app permission to change them. You only do this once.
4. Click **Install**, then **Restart Discord**.

Open the app again any time to **Update** to a new version or to **Uninstall**. It checks for updates
when it opens. The overlay runs inside Discord, so the app doesn't need to be open, or even kept:
deleting the app doesn't remove the overlay. Use **Uninstall…** for that.

The app makes one change inside Discord: a three-line loader in
`~/Library/Application Support/discord/app-*/modules/discord_desktop_core-*/discord_desktop_core/index.js`.
It saves the original next to it as `index.js.mac-overlay-original`. The mod itself goes in
`~/Library/Application Support/DiscordMacOverlay/mod`. After that, the mod adds the loader to new
Discord versions by itself whenever Discord updates. Uninstalling puts the original back.

You can also install from Terminal: run `./scripts/install-mod.sh` from this repository, or
`./scripts/uninstall-mod.sh` to remove it.

> Modifying the Discord client is against Discord's Terms of Service. This mod also relies on
> Discord's internal code, so a Discord update can break it until it's fixed. It never stops Discord
> from starting: if anything fails, Discord runs without the overlay.

## How it works

| File | Runs in | Does |
| --- | --- | --- |
| `mod/main.js` | Discord's main process | Injects `pip.js` into Discord's window. Turns the window `pip.js` opens into a floating macOS panel that shows on every desktop. Handles showing and hiding, dragging, momentum and springs, resizing, tucking away, the right-click menu and the shortcut. Keeps the loader installed across Discord updates. |
| `mod/pip/pip.js` | Discord's main window | Finds Discord's internal stores (call participants, who is speaking, video streams, unread messages). Picks who to show, opens the floating window and draws it. Shows video by taking its own hold on the same streams Discord's call view uses, so no screen capture is involved. |
| `mod/pip/pip.css` | The floating window | The macOS look: SF Pro, glass controls and the speaking ring. |
| `mod/manifest.json` | | The version number. |
| `installer/` | | The Discord Mac Overlay app (SwiftUI). It installs, updates and uninstalls the mod; the mod is bundled inside it, and newer versions come from this repository's GitHub releases. |

The two parts talk through `console.log` messages starting with `__MAC_OVERLAY__`, which `main.js`
reads from the window's console. Calls go the other way through `window.__macPip`.

The window's position, size and settings are saved in
`~/Library/Application Support/DiscordMacOverlay/state.json`. The log is
`~/Library/Logs/DiscordMacOverlay/main.log`.

## Development

```sh
./scripts/dev-mode.sh on    # Discord loads the mod straight from this repo
./scripts/dev-mode.sh off   # back to a copied install
```

Quit and reopen Discord after switching. In development mode, `main.js` also starts a local
endpoint, bound to 127.0.0.1 and protected by a random token, so you can run code inside Discord:

```sh
node scripts/dev.mjs reload              # reload pip.js and pip.css after editing them
node scripts/dev.mjs window '__macPip.debugState()'
node scripts/dev.mjs pip 'document.documentElement.className'
node scripts/dev.mjs main 'pip.win.getBounds()'
```

Changes to `main.js` take effect when Discord restarts.

## Building and releasing

```sh
./scripts/build-app.sh   # builds dist/Discord Mac Overlay.app, with the current mod inside
./scripts/release.sh     # builds it and publishes a GitHub release for the version in mod/manifest.json
```

To release a new version, raise `version` in `mod/manifest.json`, commit, then run
`./scripts/release.sh`. It uploads the app (`Discord-Mac-Overlay.zip`) and the mod on its own
(`mod.zip`), which installed copies of the app download when you click Update. The app finds
releases through the repository's `origin` remote, and can only download them while the repository
is public.

