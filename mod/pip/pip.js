// Discord Mac Overlay: runs in Discord's main window. Injected by main.js.
//
// While you're in a call, this picks one person and shows them in a small floating window, like a call
// on iOS when you leave the app: their camera, or their screen share with their camera in a corner.
// The window is opened from here with window.open so it can share Discord's video streams; main.js
// makes it float, shows it while Discord isn't focused, and handles dragging, tucking it away and the
// right-click menu.
(() => {
  "use strict";

  if (window.__macPip) window.__macPip.destroy();

  const PREFIX = "__MAC_OVERLAY__";
  const PIP_NAME = "MAC_OVERLAY_PIP";
  const MIN_SHOW_MS = 2500; // keep showing someone at least this long before switching to a new speaker
  const BANNER_MS = 4500; // how long a message banner stays before it shrinks into the badge
  const BANNER_MIN_SIZE = { width: 180, height: 110 }; // smaller windows only get the badge
  const send = (action, data = {}) => console.log(PREFIX + JSON.stringify({ action, ...data }));
  const debug = (text) => send("log", { text: String(text) });

  // MARK: - Discord internals

  // Discord loads several webpack runtimes onto one chunk array; the app's is the one with the most modules.
  function appRequire() {
    const chunks = window.webpackChunkdiscord_app;
    if (!chunks) return null;
    const runtimes = [];
    chunks.push([[Symbol("macPip")], {}, (r) => runtimes.push(r)]);
    chunks.pop();
    const size = (r) => Object.keys(r.c || {}).length;
    return runtimes.reduce((a, b) => (size(b) > size(a) ? b : a), runtimes[0]) || null;
  }

  function scanExports(req, visit) {
    for (const mod of Object.values(req.c)) {
      const exported = mod && mod.exports;
      if (!exported || (typeof exported !== "object" && typeof exported !== "function")) continue;
      let keys;
      try {
        keys = Object.keys(exported);
      } catch {
        continue;
      }
      for (const key of keys) {
        let value;
        try {
          value = exported[key];
          if (!value || (typeof value !== "object" && typeof value !== "function")) continue;
          if (typeof value.__macPipProbe__ === "function") continue; // skip catch-all proxies
        } catch {
          continue;
        }
        try {
          visit(value);
        } catch {
          // ignore odd exports
        }
      }
    }
  }

  const STORES = [
    "RTCConnectionStore",
    "ChannelRTCStore",
    "SpeakingStore",
    "UserStore",
    "MediaEngineStore",
    "ChannelStore",
    "GuildMemberStore",
    "VoiceStateStore",
    "VideoStreamStore",
    "ApplicationStreamingStore",
    "ReadStateStore",
    "GuildRoleStore",
    "StreamerModeStore",
  ];
  const REQUIRED = ["RTCConnectionStore", "ChannelRTCStore", "SpeakingStore", "UserStore", "MediaEngineStore"];
  const FUNCTIONS = ["acquireStream", "transitionTo", "watchStream"];

  function loadDiscord() {
    const req = appRequire();
    if (!req) return null;
    const found = { stores: {}, missing: [], types: { STREAM: 0, HIDDEN_STREAM: 1, USER: 2 } };

    // Stores and action objects first: that's cheap, and tells us whether Discord has finished loading.
    scanExports(req, (value) => {
      if (typeof value === "function") return;
      if (typeof value.getName === "function" && typeof value.addChangeListener === "function") {
        const name = value.getName();
        if (STORES.includes(name) && !found.stores[name]) found.stores[name] = value;
        return;
      }
      if (!found.audio && typeof value.toggleSelfMute === "function" && typeof value.toggleSelfDeaf === "function") found.audio = value;
      if (!found.voice && typeof value.selectVoiceChannel === "function" && typeof value.disconnect === "function") found.voice = value;
      // Discord's WindowVisibilityVideoManager, which stops incoming video while Discord is hidden.
      if (!found.videoSaver && typeof value.isIncomingVideoEnabled === "function" && typeof value.setIncomingVideoEnabled === "function") found.videoSaver = value;
      // Participant types: { STREAM: 0, HIDDEN_STREAM: 1, USER: 2, ACTIVITY: 3 }.
      if (typeof value.HIDDEN_STREAM === "number" && typeof value.USER === "number" && typeof value.STREAM === "number") found.types = value;
    });
    found.missing = STORES.filter((n) => !found.stores[n]);
    if (!REQUIRED.every((n) => found.stores[n])) return found;

    // Then the functions we need, by their source.
    scanExports(req, (value) => {
      if (typeof value !== "function" || FUNCTIONS.every((k) => found[k])) return;
      const source = Function.prototype.toString.call(value);
      if (!found.acquireStream && source.includes("addDirectVideoOutputSink") && source.includes("release")) found.acquireStream = value;
      else if (!found.transitionTo && source.includes("transitionTo - Transitioning to")) found.transitionTo = value;
      else if (!found.watchStream && source.includes('type:"STREAM_WATCH",streamKey')) found.watchStream = value;
    });
    found.missing.push(...[...FUNCTIONS, "audio", "voice", "videoSaver"].filter((k) => !found[k]));
    found.ready = !!found.acquireStream;
    return found;
  }

  let d = null;

  // MARK: - Call state

  const state = {
    channelId: null,
    focused: document.hasFocus(), // Discord is the active app (main.js keeps this up to date)
    dismissed: false, // hidden with ⌃⌥O or the menu for this call
    forced: false, // shown with ⌃⌥O even though Discord is focused
    visible: null, // unknown until the first update, so that update always tells main.js
    hovered: false,
    corner: null, // corner the pointer is in, where a press resizes the window (main.js keeps this up to date)
    stashed: null,
    pin: null, // { kind: "user" | "screen", userId } chosen in the menu; null follows who's talking
    showInset: true, // show the person's camera in a corner of their screen share
    view: null, // what's shown, from pickView()
    shownId: null, // user shown in the window
    shownAt: 0,
    aspect: null,
    previews: true, // show new messages in a banner (main.js keeps this up to date)
    unread: { channelId: null, count: 0, dot: false }, // what the badge shows, from unreadState()
    banner: false, // a message banner is showing
  };

  const me = () => d.stores.UserStore.getCurrentUser()?.id;
  const isSpeaking = (userId) => !!d.stores.SpeakingStore.isSpeaking(userId);
  const byLastSpoke = (a, b) => (b.lastSpoke || 0) - (a.lastSpoke || 0);
  const hasCamera = (p) => !!p && p.streamId != null && !(p.voiceState && p.voiceState.selfVideo === false);
  const receiving = (screen) => !!screen && screen.streamId != null; // screen share video is coming in
  const watching = (screen) =>
    receiving(screen) || (!!screen && !!d.stores.ApplicationStreamingStore?.getActiveStreamForStreamKey?.(screen.id));

  // Everyone in the call (USER participants) and their screen shares (STREAM participants).
  function callModel(channelId) {
    const all = d.stores.ChannelRTCStore.getParticipants(channelId) || [];
    const users = all.filter((p) => p.type === d.types.USER && p.user && p.id === p.user.id);
    const screens = all.filter((p) => p.type === d.types.STREAM && p.user);
    const screenOf = (userId) => screens.find((s) => s.user.id === userId) || null;
    return { users, screens, screenOf };
  }

  // A view is one person: their camera, or their screen share with their camera in a corner.
  function makeView(person, screen) {
    const self = person.user.id === me();
    const camera = hasCamera(person) ? person.streamId : null;
    if (screen) {
      return {
        key: `screen:${person.user.id}`,
        person,
        screen: true,
        main: receiving(screen) ? screen.streamId : null,
        inset: state.showInset ? camera : null,
        mirrorMain: false,
        mirrorInset: self,
      };
    }
    return { key: `user:${person.user.id}`, person, screen: false, main: camera, inset: null, mirrorMain: self, mirrorInset: false };
  }

  // Who to show: what you picked in the menu; else what you focused in Discord; else whoever is talking
  // on camera or with a screen share you're watching; else the last of those who spoke; else (nobody
  // on video) whoever is talking. Never yourself unless you're alone. Doesn't switch away from someone
  // within MIN_SHOW_MS.
  function pickView(channelId) {
    const { users, screens, screenOf } = callModel(channelId);
    const self = me();
    const find = (userId) => users.find((p) => p.user.id === userId);

    if (state.pin) {
      const person = find(state.pin.userId);
      const screen = state.pin.kind === "screen" ? screenOf(state.pin.userId) : null;
      if (person && (state.pin.kind !== "screen" || screen)) return makeView(person, screen);
      state.pin = null; // they left, or stopped sharing
    }

    const others = users.filter((p) => p.user.id !== self);
    if (others.length === 0) {
      const alone = find(self);
      return alone ? makeView(alone, null) : null;
    }

    const selectedId = d.stores.ChannelRTCStore.getSelectedParticipantId?.(channelId);
    if (selectedId != null) {
      const screen = screens.find((s) => s.id === selectedId);
      if (receiving(screen) && find(screen.user.id)) return makeView(find(screen.user.id), screen);
      const selected = others.find((p) => p.id === selectedId);
      if (hasCamera(selected)) return makeView(selected, null);
    }

    const watchedScreen = (p) => (receiving(screenOf(p.user.id)) ? screenOf(p.user.id) : null);
    const onVideo = (p) => hasCamera(p) || !!watchedScreen(p);
    const talking = (p) => isSpeaking(p.user.id);
    const current = others.find((p) => p.user.id === state.shownId);
    const recent = Date.now() - state.shownAt < MIN_SHOW_MS;
    let person;
    const visible = others.filter(onVideo);
    if (visible.length > 0) {
      if (current && onVideo(current) && (recent || talking(current))) person = current;
      else person = visible.find(talking) || (current && onVideo(current) ? current : visible.sort(byLastSpoke)[0]);
    } else if (current && (recent || talking(current))) {
      person = current;
    } else {
      person = others.find(talking) || current || others.sort(byLastSpoke)[0];
    }
    return makeView(person, watchedScreen(person));
  }

  function guildId() {
    const channel = d.stores.ChannelStore?.getChannel?.(state.channelId);
    return (channel && channel.guild_id) || null;
  }

  function displayName(user) {
    const nick = guildId() && d.stores.GuildMemberStore?.getNick?.(guildId(), user.id);
    return nick || user.globalName || user.global_name || user.username || "Unknown";
  }

  function avatarURL(user, size = 256) {
    try {
      return user.getAvatarURL(guildId(), size, false);
    } catch {
      return "";
    }
  }

  // MARK: - Floating window

  let pip = null; // the window's WindowProxy
  let ui = null;
  let ticker = null;

  const ICON = (body, stroke = false) =>
    `<svg viewBox="0 0 24 24" aria-hidden="true" fill="${stroke ? "none" : "currentColor"}" stroke="${stroke ? "currentColor" : "none"}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  const MIC = `<rect x="9" y="2.5" width="6" height="11.5" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>`;
  const SLASH = `<path d="M4 3.5l16 17" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>`;
  const ICONS = {
    mic: ICON(MIC),
    micSlash: ICON(MIC + SLASH),
    screen: ICON(`<rect x="2.5" y="4" width="19" height="13" rx="2.2"/><path d="M8.5 20.5h7M12 17v3.5"/>`, true),
    leave: ICON(`<path d="M2.6 13.6c5.2-4.9 13.6-4.9 18.8 0 .5.5.6 1.2.3 1.8l-1 1.8c-.4.6-1.1.9-1.8.6l-2.9-1.1c-.6-.2-1-.8-1-1.5v-1.6a11.5 11.5 0 0 0-6 0v1.6c0 .7-.4 1.3-1 1.5l-2.9 1.1c-.7.3-1.4 0-1.8-.6l-1-1.8c-.3-.6-.2-1.3.3-1.8z"/>`),
    chevron: ICON(`<path d="M9.5 5.5l6.5 6.5-6.5 6.5"/>`, true),
    grip: ICON(`<path d="M19 5v5a9 9 0 0 1-9 9H5"/>`, true), // drawn for the bottom-right corner
    bubble: ICON(`<path d="M12 3.5c-5.2 0-9.5 3.4-9.5 7.7 0 2.4 1.3 4.5 3.4 6-.2 1.3-.9 2.5-1.9 3.4 2.1 0 3.9-.8 5.1-1.8.9.2 1.9.3 2.9.3 5.2 0 9.5-3.4 9.5-7.8S17.2 3.5 12 3.5z"/>`),
  };
  const CORNERS = ["nw", "ne", "sw", "se"];

  const MARKUP = `
    <div id="stage">
      <div class="nocam">
        <div class="nocam-bg"></div>
        <div class="nocam-person"><img class="nocam-avatar" alt=""><div class="nocam-name"></div></div>
      </div>
      <video id="cam" autoplay muted playsinline></video>
      <video id="inset" autoplay muted playsinline></video>
      <div class="ring"></div>
      <div class="chrome">
        <div class="scrim"></div>
        <div class="bottom">
          <div class="caption">
            <span class="caption-icon caption-screen">${ICONS.screen}</span>
            <span class="caption-icon caption-muted">${ICONS.micSlash}</span>
            <span class="caption-name"></span>
          </div>
          <div class="controls glass">
            <button data-action="mute" title="Mute"></button>
            <button class="danger" data-action="leave" title="Leave Call">${ICONS.leave}</button>
          </div>
        </div>
      </div>
      <div class="badge"><span class="badge-glyph">${ICONS.bubble}</span><span class="badge-count"></span></div>
      <div class="banner glass">
        <img class="banner-avatar" alt="">
        <div class="banner-text"><div class="banner-name"></div><div class="banner-message"></div></div>
      </div>
      ${CORNERS.map((corner) => `<div class="corner" data-corner="${corner}">${ICONS.grip}</div>`).join("")}
      <div class="stash"><span class="stash-count"></span>${ICONS.chevron}</div>
    </div>`;

  const actions = {
    mute: () => d.audio && d.audio.toggleSelfMute(),
    leave: () => d.voice && d.voice.disconnect(),
  };

  function ensureWindow() {
    if (pip && !pip.closed && ui && ui.doc === pip.document && ui.doc.getElementById("stage")) return true;
    // An empty URL opens about:blank, or returns the window as it is if it's already open (after a reload).
    pip = window.open("", PIP_NAME, "width=300,height=169");
    if (!pip) {
      debug("could not open the floating window");
      return false;
    }
    releaseVideo(); // attach the streams to the new video elements
    buildUI(pip.document);
    clearInterval(ticker);
    ticker = pip.setInterval(tick, 1000); // the floating window's timers aren't throttled while it's visible
    return true;
  }

  function buildUI(doc) {
    doc.open();
    doc.write(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Discord Call</title><style>${window.__MAC_PIP_CSS__ || ""}</style></head><body>${MARKUP}</body></html>`);
    doc.close();
    const $ = (selector) => doc.querySelector(selector);
    ui = {
      doc,
      root: doc.documentElement,
      stage: $("#stage"),
      video: $("#cam"),
      inset: $("#inset"),
      bg: $(".nocam-bg"),
      avatar: $(".nocam-avatar"),
      nocamName: $(".nocam-name"),
      captionName: $(".caption-name"),
      mute: $('[data-action="mute"]'),
      badge: $(".badge"),
      badgeCount: $(".badge-count"),
      stashCount: $(".stash-count"),
      banner: $(".banner"),
      bannerAvatar: $(".banner-avatar"),
      bannerText: $(".banner-text"),
      bannerName: $(".banner-name"),
      bannerMessage: $(".banner-message"),
    };
    state.banner = false; // a new window starts without the banner, its timer or the badge
    bannerTimer = null;
    state.unread = { channelId: null, count: 0, dot: false };

    // main.js moves the window while the button is down, or resizes it when the press is in a corner.
    let dragging = false;
    ui.stage.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || event.ctrlKey || event.target.closest("button")) return;
      try {
        ui.stage.setPointerCapture(event.pointerId);
      } catch {
        // not capturable
      }
      dragging = true;
      const corner = event.target.closest("[data-corner]");
      send("dragStart", { corner: corner ? corner.dataset.corner : null });
    });
    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      send("dragEnd");
    };
    ui.stage.addEventListener("pointerup", endDrag);
    ui.stage.addEventListener("pointercancel", endDrag);
    ui.stage.addEventListener("lostpointercapture", endDrag);
    // If the release was missed, the next movement shows the button is up.
    ui.stage.addEventListener("pointermove", (event) => {
      if (dragging && !(event.buttons & 1)) endDrag();
    });
    doc.addEventListener(
      "wheel",
      (event) => {
        if (!event.ctrlKey) return; // trackpad pinch
        event.preventDefault();
        send("zoom", { delta: -event.deltaY });
      },
      { passive: false },
    );
    doc.addEventListener("click", (event) => {
      const button = event.target.closest("[data-action]");
      if (!button) return;
      event.stopPropagation();
      try {
        actions[button.dataset.action]?.();
      } catch (error) {
        debug(`${button.dataset.action} failed: ${error}`);
      }
    });
    doc.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      try {
        send("menu", { model: menuModel() });
      } catch (error) {
        debug(`menu failed: ${error && error.stack}`);
      }
    });
    ui.video.addEventListener("resize", () => {
      const { videoWidth: w, videoHeight: h } = ui.video;
      if (w > 0 && h > 0) setAspect(w / h);
    });
    ui.inset.addEventListener("resize", layoutInset);
    pip.addEventListener("resize", layoutInset);
    for (const element of [ui.badge, ui.stashCount, ui.bannerText]) {
      element.addEventListener("animationend", () => element.classList.remove("pop", "bump"));
    }
    applyClasses();
    renderUnread();
  }

  function setAspect(aspect) {
    if (state.aspect && Math.abs(state.aspect - aspect) < 0.01) return;
    state.aspect = aspect;
    send("aspect", { aspect });
  }

  function applyClasses() {
    if (!ui) return;
    ui.root.classList.toggle("hovered", state.hovered);
    for (const corner of CORNERS) ui.root.classList.toggle(`corner-${corner}`, state.corner === corner);
    ui.root.classList.toggle("stashed-left", state.stashed === "left");
    ui.root.classList.toggle("stashed-right", state.stashed === "right");
  }

  // The camera in the corner of a screen share covers about 7% of the window, in the camera's shape.
  function layoutInset() {
    if (!ui || !pip || pip.closed) return;
    const { videoWidth: w, videoHeight: h } = ui.inset;
    if (!w || !h) return;
    const W = pip.innerWidth;
    const H = pip.innerHeight;
    let width = Math.sqrt(W * H * 0.07 * (w / h));
    let height = (width * h) / w;
    const fit = Math.min(1, (W * 0.4) / width, (H * 0.5) / height);
    width *= fit;
    height *= fit;
    ui.inset.style.width = `${Math.round(width)}px`;
    ui.inset.style.height = `${Math.round(height)}px`;
  }

  // MARK: Video

  // Each slot holds one of Discord's video streams: { streamId, handle: { stream, release() } }.
  const slots = { main: { streamId: null, handle: null }, inset: { streamId: null, handle: null } };

  function attach(name, streamId) {
    const slot = slots[name];
    if (streamId === slot.streamId && (slot.handle || !streamId)) return;
    if (slot.handle) slot.handle.release();
    slot.handle = null;
    slot.streamId = streamId;
    if (!ui) return;
    const element = name === "main" ? ui.video : ui.inset;
    if (streamId) {
      slot.handle = d.acquireStream(streamId);
      element.srcObject = slot.handle.stream;
      element.play().catch(() => {});
      reportSizes();
    } else {
      element.srcObject = null;
    }
  }

  function releaseVideo() {
    for (const slot of Object.values(slots)) {
      if (slot.handle) slot.handle.release();
      slot.handle = null;
      slot.streamId = null;
    }
  }

  // Tells Discord the video is being shown, and how big, so it keeps receiving it in good quality even
  // when Discord itself isn't showing it. Never asks for less than `minimum` px on the long side, so it
  // can't lower the quality of Discord's own, larger view of the same video.
  function reportSizes() {
    if (!pip || pip.closed || !state.visible) return;
    const engine = d.stores.MediaEngineStore.getMediaEngine?.();
    const video = engine && engine.Video;
    if (!video || typeof video.onContainerResized !== "function") return;
    const report = (streamId, width, height, minimum) => {
      if (!streamId || !width || !height) return;
      const scale = Math.max(pip.devicePixelRatio || 2, minimum / Math.max(width, height));
      video.onContainerResized(streamId, Math.round(width * scale), Math.round(height * scale));
    };
    report(slots.main.streamId, pip.innerWidth, pip.innerHeight, state.view && state.view.screen ? 1920 : 1280);
    report(slots.inset.streamId, ui.inset.clientWidth || 160, ui.inset.clientHeight || 90, 1280);
  }

  // MARK: Rendering

  function render(view) {
    if (!ui || !view) return;
    const { user } = view.person;
    const name = displayName(user);
    const avatar = avatarURL(user);
    const voice = view.person.voiceState || d.stores.VoiceStateStore?.getVoiceStateForUser?.(user.id) || {};

    ui.captionName.textContent = name;
    ui.nocamName.textContent = view.screen ? `${name}’s Screen` : name;
    if (ui.avatar.getAttribute("src") !== avatar) {
      ui.avatar.src = avatar;
      ui.bg.style.backgroundImage = avatar ? `url("${avatar}")` : "";
    }
    const classes = {
      "has-video": !!view.main,
      "has-inset": !!view.inset,
      screen: view.screen,
      mirror: view.mirrorMain,
      "mirror-inset": view.mirrorInset,
      speaking: isSpeaking(user.id),
      "their-mic-off": !!(voice.selfMute || voice.mute),
    };
    for (const [cls, on] of Object.entries(classes)) ui.root.classList.toggle(cls, on);

    const muted = !!d.stores.MediaEngineStore.isSelfMute();
    if (ui.mute.dataset.muted !== String(muted)) {
      ui.mute.innerHTML = muted ? ICONS.micSlash : ICONS.mic;
      ui.mute.dataset.muted = String(muted);
      ui.mute.classList.toggle("on", muted);
      ui.mute.title = muted ? "Unmute" : "Mute";
    }
  }

  function setVisible(visible) {
    if (visible === state.visible) return;
    state.visible = visible;
    send("visible", { visible });
    videoHoldChanged(visible);
    if (visible) reportSizes();
  }

  // MARK: Keeping video on

  // 30 seconds after Discord's own window stops being visible, Discord stops receiving video to save
  // bandwidth (its WindowVisibilityVideoManager). Audio and speaking keep working, but the overlay
  // would freeze on the last frame. Discord makes an exception for its own call pop-outs; the overlay
  // gets the same one: while it's showing, incoming video can't be turned off.
  let videoHold = null;

  function holdVideo() {
    const saver = d && d.videoSaver;
    if (!saver || videoHold) return;
    try {
      const hadOwn = Object.prototype.hasOwnProperty.call(saver, "setIncomingVideoEnabled");
      const original = saver.setIncomingVideoEnabled;
      saver.setIncomingVideoEnabled = function (enabled) {
        return original.call(this, enabled || state.visible === true);
      };
      videoHold = { saver, original, hadOwn };
    } catch (error) {
      debug(`can't keep video on: ${error}`);
    }
  }

  function videoHoldChanged(visible) {
    if (!videoHold) return;
    const { saver } = videoHold;
    try {
      if (visible) saver.setIncomingVideoEnabled(true);
      else restartCountdown(saver);
    } catch (error) {
      debug(`keeping video on failed: ${error}`);
    }
  }

  // While Discord is still hidden, start its 30-second countdown again, as if Discord had just been hidden.
  function restartCountdown(saver) {
    const timer = saver.disableVideoTimer;
    if (saver.discordVisible !== false || !saver.isIncomingVideoEnabled() || !timer || typeof timer.start !== "function") return;
    timer.start(saver.HIDDEN_WINDOW_DISABLE_VIDEO_DURATION_MS || 30000, () => saver.setIncomingVideoEnabled(false));
  }

  function releaseVideoHold() {
    if (!videoHold) return;
    const { saver, original, hadOwn } = videoHold;
    if (hadOwn) saver.setIncomingVideoEnabled = original;
    else delete saver.setIncomingVideoEnabled;
    videoHold = null;
    try {
      restartCountdown(saver);
    } catch {
      // Discord's own timer takes over again when its window next changes visibility
    }
  }

  function update() {
    if (!d) return;
    const channelId = d.stores.RTCConnectionStore.getChannelId() || null;
    if (channelId !== state.channelId) {
      state.channelId = channelId;
      state.dismissed = false;
      state.forced = false;
      state.pin = null;
      state.shownId = null;
    }
    if (!channelId) {
      setVisible(false);
      hideBanner();
      state.view = null;
      attach("main", null);
      attach("inset", null);
      return;
    }
    if (!ensureWindow()) return;
    const view = pickView(channelId);
    state.view = view;
    if (view && view.person.user.id !== state.shownId) {
      state.shownId = view.person.user.id;
      state.shownAt = Date.now();
    }
    attach("main", view ? view.main : null);
    attach("inset", view ? view.inset : null);
    render(view);
    renderUnread();
    setVisible(!!view && !state.dismissed && (!state.focused || state.forced));
  }

  let updateQueued = false;
  function queueUpdate() {
    if (updateQueued) return;
    updateQueued = true;
    Promise.resolve().then(() => {
      updateQueued = false;
      try {
        update();
      } catch (error) {
        debug(`update failed: ${error && error.stack}`);
      }
    });
  }

  let ticks = 0;
  function tick() {
    queueUpdate();
    if (++ticks % 4 === 0) reportSizes();
  }

  function openCall() {
    if (!state.channelId || !d.transitionTo) return;
    d.transitionTo(`/channels/${guildId() || "@me"}/${state.channelId}`);
  }

  // MARK: Unread messages

  // The call's own chat: the DM itself in a DM or group DM call, the voice channel's chat in a server.
  // The badge counts what Discord badges: every message in a DM, only @mentions in a server, where
  // the chat is busier. A DM you muted in Discord shows a dot and no banners. Discord doesn't mark
  // messages read while it's in the background, so the count grows until you open the chat.
  function isPrivate(channelId) {
    const channel = d.stores.ChannelStore?.getChannel?.(channelId);
    if (!channel) return false;
    return typeof channel.isPrivate === "function" ? channel.isPrivate() : !channel.guild_id;
  }

  function unreadState() {
    const store = d.stores.ReadStateStore;
    const channelId = state.channelId;
    if (!store || !channelId) return { channelId, count: 0, dot: false };
    const count = store.getMentionCount?.(channelId) || 0;
    const dot = count === 0 && isPrivate(channelId) && !!store.hasUnread?.(channelId);
    return { channelId, count, dot };
  }

  function renderUnread() {
    if (!ui || !d) return;
    const before = state.unread;
    const now = unreadState();
    state.unread = now;
    const label = now.count > 99 ? "99+" : now.count > 0 ? String(now.count) : "";
    if (ui.badgeCount.textContent !== label) {
      ui.badgeCount.textContent = label;
      ui.stashCount.textContent = label;
    }
    ui.root.classList.toggle("unread", now.count > 0 || now.dot);
    ui.root.classList.toggle("unread-dot", now.count === 0 && now.dot);
    if (now.count === 0) hideBanner();
    // A new message that didn't get a banner makes the badge, or the tab when tucked away, pop.
    if (now.channelId === before.channelId && now.count > before.count && !state.banner) {
      replay(state.stashed ? ui.stashCount : ui.badge, "pop");
    }
  }

  let unreadQueued = false;
  function queueUnread() {
    if (unreadQueued) return;
    unreadQueued = true;
    Promise.resolve().then(() => {
      unreadQueued = false;
      try {
        renderUnread();
      } catch (error) {
        debug(`unread failed: ${error && error.stack}`);
      }
    });
  }

  function replay(element, animation) {
    element.classList.remove(animation);
    void element.offsetWidth; // restart the animation
    element.classList.add(animation);
  }

  // Runs while Discord dispatches a new message, after its stores have handled it and before the badge
  // updates (queueUnread waits for the dispatch to finish), so a higher count means Discord counted it:
  // not your own, not from someone you blocked, not in a muted DM, and a mention in a server.
  function onMessage(action) {
    try {
      const { channelId, message, optimistic } = action || {};
      if (!d || !ui || !message || optimistic || channelId !== state.channelId || state.unread.channelId !== channelId) return;
      if (unreadState().count <= state.unread.count) return;
      if (state.visible && !state.stashed && previewsAllowed() && BANNER_TYPES.has(message.type || 0)) showBanner(message);
    } catch (error) {
      debug(`message banner failed: ${error && error.stack}`);
    }
  }

  // Ordinary messages and replies; others, such as "added someone to the group", only count.
  const BANNER_TYPES = new Set([0, 19]);

  // No message text on screen while you share your screen or Discord is in Streamer Mode, or when the
  // window is too small for it to fit without covering the person.
  function previewsAllowed() {
    if (!state.previews || !pip || pip.closed) return false;
    if (d.stores.StreamerModeStore?.enabled) return false;
    if (d.stores.ApplicationStreamingStore?.getCurrentUserActiveStream?.()) return false;
    return pip.innerWidth >= BANNER_MIN_SIZE.width && pip.innerHeight >= BANNER_MIN_SIZE.height;
  }

  let bannerTimer = null;

  function showBanner(message) {
    const author = (message.author && d.stores.UserStore.getUser(message.author.id)) || message.author || {};
    const avatar = avatarURL(author, 64);
    ui.bannerName.textContent = (message.member && message.member.nick) || displayName(author);
    if (ui.bannerAvatar.getAttribute("src") !== avatar) ui.bannerAvatar.src = avatar;
    ui.bannerAvatar.style.visibility = avatar ? "" : "hidden";
    ui.bannerMessage.replaceChildren(...previewNodes(message));
    if (state.banner) replay(ui.bannerText, "bump"); // a newer message replaces the one showing
    state.banner = true;
    ui.root.classList.add("banner-shown");
    scheduleBannerHide(BANNER_MS);
  }

  // The banner stays while the pointer is over the window, like a notification you're reading.
  function scheduleBannerHide(delay) {
    if (bannerTimer) pip.clearTimeout(bannerTimer);
    // The floating window's timers keep running while Discord is in the background.
    bannerTimer = pip.setTimeout(() => {
      bannerTimer = null;
      if (state.hovered) scheduleBannerHide(500);
      else hideBanner();
    }, delay);
  }

  function hideBanner() {
    if (bannerTimer && pip && !pip.closed) pip.clearTimeout(bannerTimer);
    bannerTimer = null;
    state.banner = false;
    if (ui) ui.root.classList.remove("banner-shown");
  }

  // The message as plain text: mentions and emoji by name, no Markdown, spoilers blanked out.
  function previewNodes(message) {
    const text = previewText(message);
    const nodes = [];
    const parts = text.split(/\|\|([\s\S]+?)\|\|/);
    parts.forEach((part, i) => {
      if (i % 2 === 0) {
        if (part) nodes.push(ui.doc.createTextNode(part));
        return;
      }
      const spoiler = ui.doc.createElement("span");
      spoiler.className = "spoiler";
      spoiler.textContent = "\u00a0".repeat(Math.min(14, Math.max(4, part.length)));
      nodes.push(spoiler);
    });
    return nodes;
  }

  function previewText(message) {
    const content = (message.content || "").trim();
    if (!content) return attachmentText(message);
    if (/^https?:\/\/(\S+\.)?(tenor\.com|giphy\.com)\/\S+$/.test(content)) return "Sent a GIF";
    const userName = (id) => {
      const user = d.stores.UserStore.getUser(id) || (message.mentions || []).find((u) => u.id === id);
      return user ? displayName(user) : "someone";
    };
    const roleName = (id) => {
      const role = guildId() && d.stores.GuildRoleStore?.getRole?.(guildId(), id);
      return (role && role.name) || "role";
    };
    const channelName = (id) => d.stores.ChannelStore?.getChannel?.(id)?.name || "channel";
    const time = (seconds) => new Date(Number(seconds) * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    const text = content
      .replace(/```(?:[\w+-]*\n)?([\s\S]*?)```/g, "$1")
      .replace(/<@!?(\d+)>/g, (_, id) => `@${userName(id)}`)
      .replace(/<@&(\d+)>/g, (_, id) => `@${roleName(id)}`)
      .replace(/<#(\d+)>/g, (_, id) => `#${channelName(id)}`)
      .replace(/<a?:(\w+):\d+>/g, ":$1:")
      .replace(/<t:(-?\d+)(?::\w)?>/g, (_, seconds) => time(seconds))
      .replace(/\[([^\]\n]+)\]\(<?https?:\/\/[^)\s]+>?\)/g, "$1")
      .replace(/^(?:>>> |> |#{1,3} |-# )/gm, "")
      .replace(/\*\*|__|~~|`/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return text || attachmentText(message);
  }

  function attachmentText(message) {
    const files = message.attachments || [];
    if ((message.flags || 0) & 8192) return "Sent a voice message";
    if (files.length > 0) {
      const kind = (file) => String(file.content_type || "").split("/")[0];
      const n = files.length;
      if (files.every((f) => kind(f) === "image")) return n === 1 ? "Sent a photo" : `Sent ${n} photos`;
      if (files.every((f) => kind(f) === "video")) return n === 1 ? "Sent a video" : `Sent ${n} videos`;
      return n === 1 ? `Sent ${files[0].filename || "a file"}` : `Sent ${n} files`;
    }
    const stickers = message.sticker_items || message.stickers || [];
    if (stickers.length > 0) return stickers[0].name ? `Sent a sticker: ${stickers[0].name}` : "Sent a sticker";
    if (message.poll) return message.poll.question && message.poll.question.text ? `Poll: ${message.poll.question.text}` : "Sent a poll";
    if ((message.message_snapshots || []).length > 0) return "Forwarded a message";
    return "Sent a message";
  }

  // MARK: Menu

  // What the right-click menu offers: follow who's talking, or pin a person or their screen share.
  function menuModel() {
    if (!d || !state.channelId) return null;
    const { users, screenOf } = callModel(state.channelId);
    const self = me();
    const pinned = (kind, userId) => !!state.pin && state.pin.kind === kind && state.pin.userId === userId;
    const people = users
      .map((p) => ({ p, self: p.user.id === self, name: displayName(p.user) }))
      .sort((a, b) => a.self - b.self || a.name.localeCompare(b.name));
    const entries = [];
    for (const { p, self: isSelf, name } of people) {
      if (!isSelf || hasCamera(p)) entries.push({ kind: "user", userId: p.user.id, label: isSelf ? "You" : name, checked: pinned("user", p.user.id) });
      const screen = screenOf(p.user.id);
      if (screen && !isSelf) {
        entries.push({ kind: "screen", userId: p.user.id, label: `${name}’s Screen`, watching: watching(screen), checked: pinned("screen", p.user.id) });
      }
    }
    return { auto: !state.pin, entries, showInset: state.showInset };
  }

  function choose(choice) {
    if (!choice || !choice.kind) {
      state.pin = null;
    } else {
      state.pin = { kind: choice.kind, userId: choice.userId };
      const screen = choice.kind === "screen" && state.channelId ? callModel(state.channelId).screenOf(choice.userId) : null;
      if (screen && !watching(screen) && d.watchStream) d.watchStream(screen.stream, { noFocus: true });
    }
    state.shownAt = 0;
    queueUpdate();
  }

  // MARK: - Start

  const listening = [];
  let dispatcher = null; // Discord's Flux dispatcher, for new messages
  function start() {
    const watched = ["RTCConnectionStore", "ChannelRTCStore", "SpeakingStore", "MediaEngineStore", "VoiceStateStore", "VideoStreamStore", "ApplicationStreamingStore"];
    for (const name of watched) {
      const store = d.stores[name];
      if (store) {
        store.addChangeListener(queueUpdate);
        listening.push(store);
      }
    }
    const readStates = d.stores.ReadStateStore;
    if (readStates) {
      readStates.addChangeListener(queueUnread);
      dispatcher = readStates._dispatcher;
      if (dispatcher && typeof dispatcher.subscribe === "function") dispatcher.subscribe("MESSAGE_CREATE", onMessage);
      else dispatcher = null;
    }
    holdVideo();
    debug(`ready${d.missing.length ? ` (not found: ${d.missing.join(", ")})` : ""}`);
    queueUpdate();
  }

  let attempts = 0;
  const waiting = setInterval(() => {
    attempts++;
    const found = loadDiscord();
    if (found && found.ready) {
      clearInterval(waiting);
      d = found;
      start();
    } else if (attempts === 120) {
      clearInterval(waiting);
      debug(`gave up waiting for Discord (missing: ${found ? found.missing.join(", ") : "webpack"})`);
    }
  }, 1000);

  // MARK: - Interface for main.js

  window.__macPip = {
    setDiscordFocused(focused) {
      state.focused = focused;
      queueUpdate();
    },
    setHovered(hovered) {
      state.hovered = hovered;
      applyClasses();
    },
    setCorner(corner) {
      state.corner = corner;
      applyClasses();
    },
    setStashed(side) {
      state.stashed = side;
      if (side) hideBanner();
      applyClasses();
    },
    setShowPreviews(show) {
      state.previews = !!show;
      if (!state.previews) hideBanner();
    },
    setShowInset(show) {
      state.showInset = !!show;
      queueUpdate();
    },
    choose,
    onResized: reportSizes,
    openCall,
    toggle() {
      if (state.visible) {
        state.dismissed = true;
        state.forced = false;
      } else {
        state.dismissed = false;
        state.forced = true;
      }
      queueUpdate();
    },
    sync() {
      send("visible", { visible: state.visible });
      if (state.aspect) send("aspect", { aspect: state.aspect });
    },
    debugState() {
      const view = state.view && { key: state.view.key, main: state.view.main, inset: state.view.inset };
      const saver = d && d.videoSaver;
      const incomingVideo = saver ? { enabled: saver.isIncomingVideoEnabled(), discordVisible: saver.discordVisible, held: !!videoHold } : null;
      return { ...state, view, slots: { main: slots.main.streamId, inset: slots.inset.streamId }, incomingVideo, ready: !!d, missing: d && d.missing, window: !!pip && !pip.closed };
    },
    destroy() {
      clearInterval(waiting);
      clearInterval(ticker);
      for (const store of listening) store.removeChangeListener(queueUpdate);
      if (d && d.stores.ReadStateStore) d.stores.ReadStateStore.removeChangeListener(queueUnread);
      if (dispatcher) dispatcher.unsubscribe("MESSAGE_CREATE", onMessage);
      hideBanner();
      releaseVideo();
      releaseVideoHold();
      delete window.__macPip;
    },
  };
})();
