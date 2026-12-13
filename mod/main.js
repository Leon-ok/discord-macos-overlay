// Discord Mac Overlay: runs inside Discord's main (Electron) process.
//
// Loaded by a one-line stub in discord_desktop_core/index.js (see scripts/install-mod.sh), before
// Discord's own core code. It injects pip/pip.js into Discord's main window and owns the floating
// call window that script opens: an iOS-style picture in picture that floats over every app and Space,
// appears when Discord isn't focused, can be dragged anywhere and tucked away at a screen edge.
//
// Everything is wrapped so that a failure here can never stop Discord from starting.
"use strict";

const { app, BrowserWindow, Menu, globalShortcut, screen } = require("electron");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const MOD_DIR = __dirname;
const DATA_DIR = path.join(os.homedir(), "Library", "Application Support", "DiscordMacOverlay");
const LOG_DIR = path.join(os.homedir(), "Library", "Logs", "DiscordMacOverlay");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const DEV_FLAG = path.join(DATA_DIR, "dev");
const STUB_MARKER = "discord-mac-overlay loader";
const MESSAGE_PREFIX = "__MAC_OVERLAY__";
const PIP_FRAME_NAME = "MAC_OVERLAY_PIP";

const EDGE_MARGIN = 16; // gap between the window and the screen edges in a corner
const STASH_VISIBLE = 28; // width of the tab left on screen when the window is tucked away
const STASH_THRESHOLD = 0.5; // fraction of the window past a side edge that tucks it away...
const STASH_PROJECTION = 0.1; // ...counting this many seconds of the throw, so only a hard flick at the edge tucks it
const THROW_PROJECTION = 0.3; // how far a throw carries: seconds of release speed (iOS-like deceleration)
const VELOCITY_WINDOW = 80; // milliseconds of pointer movement used to measure the release speed
const MAX_SPRING_SPEED = 3000; // points per second; keeps hard throws from overshooting a lot
const SPRING_RESPONSE = 0.42; // seconds; how quickly the window glides into place
const SPRING_DAMPING = 0.84; // below 1 gives a slight, natural settle
const CLICK_SLOP = 4; // movement under which a press counts as a click
const DOUBLE_CLICK_TIME = 300; // milliseconds a click waits for a second one before returning to the call
const SMALL_LONG_SIDE = 260; // the two sizes a double-click switches between
const LARGE_LONG_SIDE = 480;
const MIN_LONG_SIDE = 150;
const DEFAULT_LONG_SIDE = 300;

// MARK: - Logging

fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
const logStream = fs.createWriteStream(path.join(LOG_DIR, "main.log"), { flags: "a" });

function log(...parts) {
  const text = parts.map((p) => (typeof p === "string" ? p : safeJSON(p))).join(" ");
  logStream.write(`[${new Date().toISOString()}] ${text}\n`);
}

function safeJSON(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function guard(label, fn) {
  return (...args) => {
    try {
      return fn(...args);
    } catch (error) {
      log(`error in ${label}:`, error && error.stack ? error.stack : String(error));
      return undefined;
    }
  };
}

const clamp = (value, min, max) => Math.min(Math.max(value, min), Math.max(min, max));

// MARK: - Persistent state

let state = { x: null, y: null, longSide: DEFAULT_LONG_SIDE, aspect: 16 / 9, stashed: null, showInset: true };
try {
  state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) };
} catch {
  // first run
}

let saveTimer = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    } catch (error) {
      log("could not save state:", String(error));
    }
  }, 300);
}

// MARK: - Discord's main window

let mainContents = null; // webContents of Discord's main window, where pip.js runs

function isMainAppURL(url) {
  return /^https:\/\/(ptb\.|canary\.)?discord\.com\//.test(url) && !/\/popout/.test(url);
}

function callMain(code) {
  if (!mainContents || mainContents.isDestroyed()) return Promise.resolve(undefined);
  return mainContents.executeJavaScript(`window.__macPip && window.__macPip.${code}`, true).catch((error) => {
    log("callMain failed:", code, String(error));
  });
}

async function injectMain(webContents) {
  mainContents = webContents;
  const css = fs.readFileSync(path.join(MOD_DIR, "pip", "pip.css"), "utf8");
  const js = fs.readFileSync(path.join(MOD_DIR, "pip", "pip.js"), "utf8");
  await webContents.executeJavaScript(`window.__MAC_PIP_CSS__ = ${JSON.stringify(css)};\n${js}\n;0`, true);
  discordFocused = isDiscordFocused();
  await callMain(`setDiscordFocused(${discordFocused})`);
  await callMain(`setShowInset(${state.showInset !== false})`);
  log("injected pip.js into", webContents.getURL());
}

// MARK: - Hooking Discord's windows

function hookWebContents(webContents) {
  const originalSetHandler = webContents.setWindowOpenHandler;
  let discordHandler = null;

  const handler = guard("window open handler", (details) => {
    if (details.frameName === PIP_FRAME_NAME) {
      return { action: "allow", overrideBrowserWindowOptions: pipWindowOptions() };
    }
    return discordHandler ? discordHandler(details) : { action: "allow" };
  });
  const safeHandler = (details) => handler(details) || { action: "deny" };

  webContents.setWindowOpenHandler = function (discordsHandler) {
    discordHandler = discordsHandler;
    return originalSetHandler.call(this, safeHandler);
  };
  originalSetHandler.call(webContents, safeHandler);

  webContents.on("did-create-window", guard("did-create-window", (win, details) => {
    if (details.frameName === PIP_FRAME_NAME) adoptPip(win);
  }));

  webContents.on("dom-ready", guard("dom-ready", () => {
    if (isMainAppURL(webContents.getURL())) {
      injectMain(webContents).catch((error) => log("inject failed:", String(error && error.stack)));
    }
  }));

  webContents.on("console-message", guard("console-message", (event, _level, message) => {
    handleMessage(typeof message === "string" ? message : event && event.message);
  }));
}

app.on("web-contents-created", guard("web-contents-created", (_event, webContents) => hookWebContents(webContents)));

// MARK: - The floating window

let pip = null; // { win, shown, hovered, drag, anim, fade, hoverTimer }

function pipSize(aspect, longSide = state.longSide) {
  return aspect >= 1
    ? { width: Math.round(longSide), height: Math.round(longSide / aspect) }
    : { width: Math.round(longSide * aspect), height: Math.round(longSide) };
}

// Keeps a window of `size` at `origin` inside `area`, EDGE_MARGIN from every edge.
function clampToArea(area, size, origin) {
  return {
    x: Math.round(clamp(origin.x, area.x + EDGE_MARGIN, area.x + area.width - size.width - EDGE_MARGIN)),
    y: Math.round(clamp(origin.y, area.y + EDGE_MARGIN, area.y + area.height - size.height - EDGE_MARGIN)),
  };
}

// Where a window of `size` placed at `origin` comes to rest: against the nearest of the four screen
// edges, at the same place along that edge.
function edgeOrigin(area, size, origin) {
  const distance = {
    left: origin.x - area.x,
    right: area.x + area.width - (origin.x + size.width),
    top: origin.y - area.y,
    bottom: area.y + area.height - (origin.y + size.height),
  };
  const edge = Object.keys(distance).reduce((a, b) => (distance[b] < distance[a] ? b : a));
  const rest = clampToArea(area, size, origin);
  if (edge === "left") rest.x = area.x + EDGE_MARGIN;
  if (edge === "right") rest.x = area.x + area.width - size.width - EDGE_MARGIN;
  if (edge === "top") rest.y = area.y + EDGE_MARGIN;
  if (edge === "bottom") rest.y = area.y + area.height - size.height - EDGE_MARGIN;
  return rest;
}

function defaultPosition(size) {
  const area = screen.getPrimaryDisplay().workArea;
  return clampToArea(area, size, { x: area.x + area.width, y: area.y + area.height });
}

function pipWindowOptions() {
  const size = pipSize(state.aspect);
  const position = state.x == null ? defaultPosition(size) : { x: state.x, y: state.y };
  return {
    ...size,
    ...position,
    show: false,
    type: "panel", // NSPanel: floats over full-screen apps, joins every Space, never activates Discord
    frame: false,
    roundedCorners: true,
    hasShadow: true,
    backgroundColor: "#000000",
    alwaysOnTop: true,
    focusable: false, // clicking it must not take keyboard focus from the app you're in
    acceptFirstMouse: true, // so clicks reach the page although the window is never active
    resizable: true,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    title: "Discord Call",
  };
}

function adoptPip(win) {
  if (pip && !pip.win.isDestroyed()) pip.win.destroy(); // left over from before a reload
  log("floating window created", { id: win.id, bounds: win.getBounds() });
  pip = { win, shown: false, hovered: false, drag: null, anim: null, fade: null, hoverTimer: null };

  win.setAlwaysOnTop(true, "floating");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.setAspectRatio(state.aspect);
  if (!isOnScreen(win.getBounds())) win.setBounds({ ...win.getBounds(), ...defaultPosition(win.getBounds()) });

  // After resizing it by an edge, put it back against the screen edge.
  win.on("resized", guard("resized", () => {
    const b = win.getBounds();
    state.longSide = Math.max(b.width, b.height);
    saveState();
    callMain("onResized()");
    if (!state.stashed && !pip.drag) springTo(edgeOrigin(screen.getDisplayMatching(b).workArea, b, b));
  }));
  win.on("closed", guard("closed", () => {
    if (pip && pip.win === win) {
      clearInterval(pip.hoverTimer);
      stopLoop("anim");
      stopLoop("fade");
      if (pip.drag) pip.drag.loop.stop();
      pip = null;
    }
  }));

  pip.hoverTimer = setInterval(guard("hover", updateHover), 80);
  callMain(`setStashed(${JSON.stringify(state.stashed)})`);
  callMain("sync()");
}

const pipAlive = () => pip && !pip.win.isDestroyed();
const centreOf = (b) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });

function stopLoop(name) {
  if (pip && pip[name]) {
    pip[name].stop();
    pip[name] = null;
  }
}

// Calls step(now) once per frame of the display the window is on, until it returns false. Ticks are
// aligned to the display's refresh rate so every frame gets exactly one update, which keeps motion smooth.
function frameLoop(step) {
  const display = pipAlive() ? screen.getDisplayMatching(pip.win.getBounds()) : screen.getPrimaryDisplay();
  const period = 1000 / clamp(display.displayFrequency || 60, 30, 240);
  const start = performance.now();
  let last = -1;
  let timer = null;
  let stopped = false;
  const tick = guard("frame", () => {
    if (stopped) return;
    const now = performance.now();
    const frame = Math.floor((now - start) / period);
    if (frame !== last) {
      last = frame;
      if (step(now) === false) {
        stopped = true;
        return;
      }
    }
    timer = setTimeout(tick, Math.max(1, Math.ceil(start + (frame + 1) * period - now)));
  });
  tick();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

// Shows or hides the window with a short fade, like macOS's own picture in picture.
function setPipVisible(visible) {
  if (!pipAlive() || pip.shown === visible) return;
  const { win } = pip;
  pip.shown = visible;
  if (visible) {
    if (!win.isVisible()) {
      if (!isOnScreen(win.getBounds())) {
        state.stashed = null;
        win.setBounds({ ...win.getBounds(), ...defaultPosition(win.getBounds()) });
        callMain("setStashed(null)");
      }
      win.setOpacity(0);
      win.setAlwaysOnTop(true, "floating");
      win.showInactive();
    }
    fade(1, 180);
  } else {
    fade(0, 140, () => pipAlive() && !pip.shown && pip.win.hide());
  }
}

function fade(to, duration, done) {
  const { win } = pip;
  const from = win.getOpacity();
  const start = performance.now();
  stopLoop("fade");
  pip.fade = frameLoop((now) => {
    if (win.isDestroyed()) return false;
    const t = Math.min(1, (now - start) / duration);
    win.setOpacity(from + (to - from) * (1 - Math.pow(1 - t, 2)));
    if (t < 1) return true;
    if (pip) pip.fade = null;
    if (done) done();
    return false;
  });
}

function isOnScreen(b) {
  return screen.getAllDisplays().some((d) => {
    const a = d.bounds;
    return b.x + b.width > a.x + 8 && b.x < a.x + a.width - 8 && b.y + b.height > a.y + 8 && b.y < a.y + a.height - 8;
  });
}

function rememberPosition(b) {
  state.x = b.x;
  state.y = b.y;
  saveState();
}

// The page can't see the mouse reliably in a window that never becomes key, so hover is tracked here.
function updateHover() {
  if (!pipAlive() || !pip.win.isVisible()) return;
  const p = screen.getCursorScreenPoint();
  const b = pip.win.getBounds();
  const inside = !!pip.drag || (p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height);
  if (inside !== pip.hovered) {
    pip.hovered = inside;
    callMain(`setHovered(${inside})`);
  }
}

// Where the window goes when it changes to `size`: against the screen edges it touches, otherwise
// around its centre.
function anchoredBounds(size) {
  const b = pip.win.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  const near = EDGE_MARGIN + 4;
  const place = (start, length, newLength, areaStart, areaLength) => {
    if (start - areaStart <= near) return start;
    if (areaStart + areaLength - (start + length) <= near) return start + length - newLength;
    return start + (length - newLength) / 2;
  };
  const origin = clampToArea(area, size, { x: place(b.x, b.width, size.width, area.x, area.width), y: place(b.y, b.height, size.height, area.y, area.height) });
  if (state.stashed === "left") origin.x = area.x - size.width + STASH_VISIBLE;
  if (state.stashed === "right") origin.x = area.x + area.width - STASH_VISIBLE;
  return { ...origin, ...size };
}

function resizeAnchored(size) {
  const bounds = anchoredBounds(size);
  pip.win.setBounds(bounds);
  rememberPosition(bounds);
}

const maxLongSide = (area) => Math.min(area.width, area.height) * 0.7;

// Double-click: switch between a small and a large window, like double-tapping picture in picture on iOS.
function toggleSize() {
  if (!pipAlive() || state.stashed) return;
  const b = pip.win.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  const current = Math.max(b.width, b.height);
  const large = Math.min(LARGE_LONG_SIDE, maxLongSide(area));
  state.longSide = current < (SMALL_LONG_SIDE + large) / 2 ? large : SMALL_LONG_SIDE;
  saveState();
  springTo(anchoredBounds(pipSize(state.aspect, state.longSide)));
}

// Changes the window's shape when a different camera is shown.
function setAspect(aspect) {
  if (!pipAlive() || !(aspect > 0.2 && aspect < 5)) return;
  if (Math.abs(aspect - state.aspect) < 0.01) return;
  state.aspect = aspect;
  stopLoop("anim");
  const b = pip.win.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  pip.win.setAspectRatio(aspect);
  resizeAnchored(pipSize(aspect, Math.min(Math.max(b.width, b.height), maxLongSide(area))));
}

// Pinch on the trackpad to resize.
function zoom(delta) {
  if (!pipAlive() || state.stashed || pip.drag) return;
  stopLoop("anim");
  const b = pip.win.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  state.longSide = clamp(Math.max(b.width, b.height) * Math.exp(delta * 0.01), MIN_LONG_SIDE, maxLongSide(area));
  resizeAnchored(pipSize(state.aspect, state.longSide));
  callMain("onResized()");
}

// Moves (and, if `target` has a size, resizes) the window on a spring, starting at `velocity` (points per
// second), so a throw carries on naturally and eases into place.
function springTo(target, velocity = { x: 0, y: 0 }) {
  if (!pipAlive()) return;
  stopLoop("anim");
  const { win } = pip;
  const from = win.getBounds();
  const omega = (2 * Math.PI) / SPRING_RESPONSE;
  const zeta = SPRING_DAMPING;
  const omegaD = omega * Math.sqrt(1 - zeta * zeta);
  const axis = (start, end, v) => {
    const x0 = start - end;
    const b = (clamp(v, -MAX_SPRING_SPEED, MAX_SPRING_SPEED) + zeta * omega * x0) / omegaD;
    return { end, x0, b, amplitude: Math.hypot(x0, b) };
  };
  const end = { width: from.width, height: from.height, ...target };
  const ax = axis(from.x, end.x, velocity.x);
  const ay = axis(from.y, end.y, velocity.y);
  const aw = axis(from.width, end.width, 0);
  const ah = axis(from.height, end.height, 0);
  const resizing = end.width !== from.width || end.height !== from.height;
  const started = performance.now();
  pip.anim = frameLoop((now) => {
    if (!pipAlive()) return false;
    const t = (now - started) / 1000;
    const decay = Math.exp(-zeta * omega * t);
    const at = (a) => a.end + decay * (a.x0 * Math.cos(omegaD * t) + a.b * Math.sin(omegaD * t));
    const done = Math.max(ax.amplitude, ay.amplitude, aw.amplitude, ah.amplitude) * decay < 0.3;
    const next = done ? end : { x: Math.round(at(ax)), y: Math.round(at(ay)), width: Math.round(at(aw)), height: Math.round(at(ah)) };
    const b = win.getBounds();
    if (next.x !== b.x || next.y !== b.y || next.width !== b.width || next.height !== b.height) win.setBounds(next);
    if (!done) return true;
    pip.anim = null;
    rememberPosition(next);
    if (resizing) callMain("onResized()");
    return false;
  });
}

// MARK: Dragging, throwing, tucking away and clicking

function dragStart() {
  if (!pipAlive()) return;
  stopLoop("anim");
  if (pip.drag) pip.drag.loop.stop();
  const cursor = screen.getCursorScreenPoint();
  const b = pip.win.getBounds();
  const drag = { offsetX: cursor.x - b.x, offsetY: cursor.y - b.y, startX: cursor.x, startY: cursor.y, moved: false, samples: [] };
  pip.drag = drag;
  drag.loop = frameLoop((now) => dragTick(drag, now));
}

// Follows the pointer exactly, once per display frame, and remembers recent positions for the throw.
function dragTick(drag, now) {
  if (!pipAlive()) return false;
  const c = screen.getCursorScreenPoint();
  drag.samples.push({ x: c.x, y: c.y, t: now });
  while (drag.samples.length > 2 && now - drag.samples[0].t > 120) drag.samples.shift();
  if (!drag.moved && Math.hypot(c.x - drag.startX, c.y - drag.startY) > CLICK_SLOP) {
    drag.moved = true;
    cancelPendingClick();
    if (state.stashed) {
      state.stashed = null;
      callMain("setStashed(null)");
    }
  }
  if (!drag.moved) return true;
  const b = pip.win.getBounds();
  const x = c.x - drag.offsetX;
  const y = c.y - drag.offsetY;
  if (x !== b.x || y !== b.y) pip.win.setBounds({ x, y, width: b.width, height: b.height });
  return true;
}

// The pointer's speed over the last moments of the drag, in points per second.
function releaseVelocity(drag) {
  const now = performance.now();
  const c = screen.getCursorScreenPoint();
  const samples = [...drag.samples, { x: c.x, y: c.y, t: now }].filter((s) => now - s.t <= VELOCITY_WINDOW);
  if (samples.length < 2) return { x: 0, y: 0 };
  const first = samples[0];
  const last = samples[samples.length - 1];
  const dt = Math.max(16, last.t - first.t) / 1000;
  return { x: (last.x - first.x) / dt, y: (last.y - first.y) / dt };
}

function dragEnd() {
  if (!pipAlive() || !pip.drag) return;
  const drag = pip.drag;
  drag.loop.stop();
  pip.drag = null;
  if (!drag.moved) {
    handleClick();
  } else {
    settle(releaseVelocity(drag));
  }
}

// After a drag, like iOS: work out where the throw would carry the window, then glide to the nearest
// screen edge from there, or tuck the window away at the left or right edge.
function settle(velocity) {
  const b = pip.win.getBounds();
  const projected = { x: b.x + velocity.x * THROW_PROJECTION, y: b.y + velocity.y * THROW_PROJECTION };
  const centre = centreOf({ ...b, ...projected });
  const area = screen.getDisplayNearestPoint({ x: Math.round(centre.x), y: Math.round(centre.y) }).workArea;

  // Tucking away only counts a little of the throw, so it takes dragging it half off the screen or a
  // hard flick while it's already at the edge.
  const stashX = b.x + velocity.x * STASH_PROJECTION;
  let side = null;
  if (area.x - stashX > b.width * STASH_THRESHOLD) side = "left";
  else if (stashX + b.width - (area.x + area.width) > b.width * STASH_THRESHOLD) side = "right";

  const target = edgeOrigin(area, b, projected);
  if (side === "left") target.x = area.x - b.width + STASH_VISIBLE;
  if (side === "right") target.x = area.x + area.width - STASH_VISIBLE;
  if (side !== state.stashed) {
    state.stashed = side;
    callMain(`setStashed(${JSON.stringify(side)})`);
  }
  saveState();
  springTo(target, velocity);
}

// A click on a tucked-away window brings it back. Otherwise a click takes you back to the call, once
// it's clear no second click is coming, and a double-click switches between the small and large size.
let pendingClick = null;
let ignoreClicksUntil = 0;

function cancelPendingClick() {
  clearTimeout(pendingClick);
  pendingClick = null;
}

function handleClick() {
  if (Date.now() < ignoreClicksUntil) return;
  if (pendingClick) {
    cancelPendingClick();
    toggleSize();
    return;
  }
  if (state.stashed) {
    ignoreClicksUntil = Date.now() + DOUBLE_CLICK_TIME; // a double-click on the tab just brings it back
    const b = pip.win.getBounds();
    const tab = { x: state.stashed === "left" ? b.x + b.width - STASH_VISIBLE / 2 : b.x + STASH_VISIBLE / 2, y: b.y + b.height / 2 };
    const area = screen.getDisplayNearestPoint({ x: Math.round(tab.x), y: Math.round(tab.y) }).workArea;
    const x = state.stashed === "left" ? area.x : area.x + area.width - b.width; // clamped in from the edge below
    state.stashed = null;
    saveState();
    callMain("setStashed(null)");
    springTo(clampToArea(area, b, { x, y: b.y }));
    return;
  }
  pendingClick = setTimeout(guard("click", () => {
    pendingClick = null;
    callMain("openCall()");
    showDiscord();
  }), DOUBLE_CLICK_TIME);
}

// MARK: Right-click menu

// A native menu: who to show, the window's size, and returning to or hiding the call.
function showMenu(model) {
  if (!pipAlive() || !model) return;
  const choose = (choice) => () => callMain(`choose(${JSON.stringify(choice)})`);
  const b = pip.win.getBounds();
  const large = Math.max(b.width, b.height) >= (SMALL_LONG_SIDE + LARGE_LONG_SIDE) / 2;
  const people = model.entries.map((entry) => ({
    label: entry.label,
    sublabel: entry.kind === "screen" && !entry.watching ? "Starts watching the stream" : undefined,
    type: "checkbox",
    checked: !!entry.checked,
    click: choose({ kind: entry.kind, userId: entry.userId }),
  }));
  const template = (header) => [
    header("Show"),
    { label: "Automatic", sublabel: "Whoever is talking", type: "checkbox", checked: !!model.auto, click: choose(null) },
    ...people,
    { type: "separator" },
    { label: "Large Size", type: "checkbox", checked: large, click: guard("size", toggleSize) },
    {
      label: "Camera on Screen Shares",
      type: "checkbox",
      checked: state.showInset !== false,
      click: guard("inset", () => {
        state.showInset = state.showInset === false;
        saveState();
        callMain(`setShowInset(${state.showInset})`);
      }),
    },
    { type: "separator" },
    { label: "Return to Call", click: guard("return", () => {
      callMain("openCall()");
      showDiscord();
    }) },
    { label: "Hide for This Call", accelerator: "Control+Alt+O", registerAccelerator: false, click: () => callMain("toggle()") },
  ];
  let menu;
  try {
    menu = Menu.buildFromTemplate(template((label) => ({ type: "header", label })));
  } catch {
    menu = Menu.buildFromTemplate(template((label) => ({ label, enabled: false }))); // Electron without section headers
  }
  menu.popup({ window: pip.win });
}

function showDiscord() {
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents === mainContents);
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  app.focus({ steal: true });
  win.focus();
}

// MARK: - Discord focus

// The floating window shows while Discord isn't the app you're using.
let discordFocused = false;
let focusTimer = null;

function isDiscordFocused() {
  const focused = BrowserWindow.getFocusedWindow();
  return !!focused && !(pip && focused === pip.win);
}

function updateFocus() {
  clearTimeout(focusTimer);
  focusTimer = setTimeout(guard("focus", () => {
    const now = isDiscordFocused();
    if (now === discordFocused) return;
    discordFocused = now;
    callMain(`setDiscordFocused(${now})`);
  }), 80);
}

for (const event of ["browser-window-focus", "browser-window-blur", "did-become-active", "did-resign-active"]) {
  app.on(event, guard(event, updateFocus));
}

// MARK: - Messages from pip.js

function handleMessage(message) {
  if (typeof message !== "string" || !message.startsWith(MESSAGE_PREFIX)) return;
  let payload;
  try {
    payload = JSON.parse(message.slice(MESSAGE_PREFIX.length));
  } catch {
    return;
  }
  switch (payload.action) {
    case "visible":
      setPipVisible(!!payload.visible);
      break;
    case "aspect":
      setAspect(Number(payload.aspect));
      break;
    case "dragStart":
      dragStart();
      break;
    case "dragEnd":
      dragEnd();
      break;
    case "zoom":
      zoom(Number(payload.delta) || 0);
      break;
    case "showDiscord":
      showDiscord();
      break;
    case "menu":
      showMenu(payload.model);
      break;
    case "log":
      log("[pip]", payload.text);
      break;
    default:
      log("unknown message", payload);
  }
}

// MARK: - Global shortcut

app.whenReady().then(guard("shortcut", () => {
  const ok = globalShortcut.register("Control+Alt+O", guard("toggle", () => callMain("toggle()")));
  log("shortcut Control+Alt+O:", ok ? "registered" : "unavailable");
}));

// MARK: - Staying installed across Discord updates

// Each Discord update installs a fresh app-<version> folder. Discord can write there, so we patch
// new versions as they appear and the overlay survives updates.
function stubSource() {
  const target = path.join(DATA_DIR, "mod", "main.js");
  return `// ${STUB_MARKER}\ntry { require(${JSON.stringify(target)}); } catch (e) { console.error("[MacOverlay] failed to load", e); }\nmodule.exports = require("./core.asar");\n`;
}

function patchInstalledVersions() {
  // Only while the mod is installed: after an uninstall, a Discord that's still running must not put the
  // loader back when it quits.
  if (!fs.existsSync(path.join(DATA_DIR, "mod", "main.js"))) return;
  const root = path.join(os.homedir(), "Library", "Application Support", "discord");
  for (const appDir of fs.readdirSync(root).filter((n) => /^app-\d/.test(n))) {
    const modules = path.join(root, appDir, "modules");
    if (!fs.existsSync(modules)) continue;
    for (const moduleDir of fs.readdirSync(modules).filter((n) => n.startsWith("discord_desktop_core"))) {
      const index = path.join(modules, moduleDir, "discord_desktop_core", "index.js");
      if (!fs.existsSync(index)) continue;
      const current = fs.readFileSync(index, "utf8");
      if (current.includes(STUB_MARKER)) continue;
      fs.writeFileSync(`${index}.mac-overlay-original`, current);
      fs.writeFileSync(index, stubSource());
      log("patched", index);
    }
  }
}

const patchQuietly = guard("patch versions", patchInstalledVersions);
patchQuietly();
setInterval(patchQuietly, 10 * 60 * 1000);
app.on("before-quit", patchQuietly);

// MARK: - Development

// With ~/Library/Application Support/DiscordMacOverlay/dev present, a local, token-protected endpoint
// lets scripts/dev.mjs evaluate code in Discord, to inspect it and reload the overlay while developing.
function startDevServer() {
  if (!fs.existsSync(DEV_FLAG)) return;
  const token = crypto.randomBytes(24).toString("hex");
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || req.headers["x-token"] !== token) {
      res.writeHead(403).end();
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { target, code } = JSON.parse(body);
        let result;
        if (target === "main") {
          // eslint-disable-next-line no-eval
          result = await eval(code);
        } else {
          const contents = target === "pip" ? pipAlive() && pip.win.webContents : mainContents;
          if (!contents) throw new Error(`no ${target} window`);
          result = await contents.executeJavaScript(code, true);
        }
        res.writeHead(200, { "content-type": "application/json" }).end(safeJSON({ ok: true, result }));
      } catch (error) {
        res.writeHead(200, { "content-type": "application/json" }).end(safeJSON({ ok: false, error: String(error && error.stack ? error.stack : error) }));
      }
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const info = { port: server.address().port, token };
    fs.writeFileSync(path.join(DATA_DIR, "dev-server.json"), JSON.stringify(info), { mode: 0o600 });
    log("dev server listening on", info.port);
  });
}

// Reinjects pip.js / pip.css, for development.
function reload() {
  if (!mainContents) return "no main window";
  return injectMain(mainContents).then(() => "reloaded");
}

app.whenReady().then(guard("dev server", startDevServer));

let modVersion = "unknown";
try {
  modVersion = JSON.parse(fs.readFileSync(path.join(MOD_DIR, "manifest.json"), "utf8")).version;
} catch {
  // no manifest
}
log(`loaded ${modVersion} (Discord ${app.getVersion()}, Electron ${process.versions.electron}, mod at ${MOD_DIR})`);
