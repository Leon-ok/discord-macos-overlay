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
- **Click** to go back to the call. **Double-click** to switch between a small and a large size.
  **Pinch** on the trackpad, or drag an edge, to resize.
- **Drag it anywhere.** When you let go, it keeps your throw's momentum and springs to the nearest
  screen edge. Drag it half off the screen, or flick it hard at the edge, to tuck it away. A tab stays
  visible; click the tab to bring it back.
- **Hover** for mute and leave buttons, the person's name, and whether their mic is off.
- **Right-click** for a menu:
  - Show: Automatic, a specific person, or someone's screen share. Choosing a screen share you
    aren't watching starts watching it.
  - Large Size.
  - Camera on Screen Shares.
  - Return to Call.
  - Hide for This Call.
- **⌃⌥O** hides it for the rest of the call, or shows it while Discord is in front.

## Install

```sh
./scripts/install-mod.sh
```

Run this in Terminal. macOS protects Discord's files from other apps, so if Terminal can't open
them, allow it when asked, or give Terminal Full Disk Access in System Settings → Privacy & Security.
Then quit and reopen Discord.

The script makes one change inside Discord: a three-line loader in
`~/Library/Application Support/discord/app-*/modules/discord_desktop_core-*/discord_desktop_core/index.js`.
It saves the original next to it as `index.js.mac-overlay-original`. The mod itself is copied to
`~/Library/Application Support/DiscordMacOverlay/mod`. After that, the mod adds the loader to new
Discord versions by itself whenever Discord updates.

To remove it, run `./scripts/uninstall-mod.sh` in Terminal and reopen Discord.

> Modifying the Discord client is against Discord's Terms of Service. This mod also relies on
> Discord's internal code, so a Discord update can break it until it's fixed. It never stops Discord
> from starting: if anything fails, Discord runs without the overlay.

## How it works

| File | Runs in | Does |
| --- | --- | --- |
| `mod/main.js` | Discord's main process | Injects `pip.js` into Discord's window. Turns the window `pip.js` opens into a floating macOS panel that shows on every desktop. Handles showing and hiding, dragging, momentum and springs, tucking away, the right-click menu and the shortcut. Keeps the loader installed across Discord updates. |
| `mod/pip/pip.js` | Discord's main window | Finds Discord's internal stores (call participants, who is speaking, video streams). Picks who to show, opens the floating window and draws it. Shows video by taking its own hold on the same streams Discord's call view uses, so no screen capture is involved. |
| `mod/pip/pip.css` | The floating window | The macOS look: SF Pro, glass controls and the speaking ring. |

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
