// The app around LCARS, when there is one. Jellyfin's iPhone app (jellyfin-expo) and LG TV app
// (jellyfin-webos) show the server's web client inside them and offer it a `window.NativeShell`,
// as they do for jellyfin-web (official components/apphost.js, scripts/shell.js): who the device
// is, a native video player on the iPhone, fullscreen (which turns the iPhone to landscape),
// opening links, and leaving the app. The LG app adds it after the page starts, so it's looked
// up each time, never once at load.

const shell = () => window.NativeShell || null;
const host = () => shell()?.AppHost || null;
const call = (fn, ...a) => { try { return fn?.(...a); } catch (e) { console.warn('NativeShell:', e); return undefined; } };

export const native = {
  get present() { return !!shell(); },
  /** "tv" (the LG app), "mobile" (the iPhone app), or null. */
  layout: () => call(host()?.getDefaultLayout?.bind(host())) || null,
  supports: cmd => !!call(host()?.supports?.bind(host()), cmd),
  deviceName: () => call(host()?.deviceName?.bind(host())) || null,
  appName: () => call(host()?.appName?.bind(host())) || null,
  enableFullscreen: () => call(shell()?.enableFullscreen?.bind(shell())),
  disableFullscreen: () => call(shell()?.disableFullscreen?.bind(shell())),
  /** Opens a link in the app's browser; false when there's no app to ask. */
  openUrl(url) {
    const s = shell();
    if (!s?.openUrl) return false;
    call(s.openUrl.bind(s), url, '_blank');
    return true;
  },
  /** An outside link: the app's browser when in an app, else a new tab. */
  openExternal(url) { if (!native.openUrl(url)) window.open(url, '_blank', 'noopener,noreferrer'); },
  canExit: () => !!host()?.exit && native.supports('exit'),
  exit: () => call(host()?.exit?.bind(host())),
  canSelectServer: () => typeof shell()?.selectServer === 'function',
  selectServer: () => call(shell()?.selectServer?.bind(shell())),
};

/**
 * The app's own video player (the iPhone app's, when its "native video player" setting is on),
 * as a player plugin made the way jellyfin-web makes them (official pluginManager.js): the
 * shell names plugins in getPlugins(), `window[name]()` returns the class, and the class is
 * given an events hub and a playbackManager it calls back.
 */
let videoPlugin;
export async function nativeVideoPlayer(hooks) {
  const s = shell();
  if (!s?.getPlugins) return null;
  // The desktop app's plugins are built for jellyfin-web's player and input manager; LCARS uses
  // its bridge instead (engine-mpv.js, desktopInput below).
  if (desktopApp()) return null;
  if (videoPlugin === undefined) {
    videoPlugin = null;
    for (const name of call(s.getPlugins.bind(s)) || []) {
      try {
        const make = window[name];
        if (typeof make !== 'function') continue;
        const Cls = await make();
        if (typeof Cls !== 'function') continue;
        const p = new Cls({ events, playbackManager, loading: { show() {}, hide() {} }, appSettings: {}, globalize: { translate: k => k } });
        // The iPhone app's player (engine-native.js follows its interface). The desktop app's mpv
        // plugin is skipped here: LCARS drives mpv's bridge directly (engine-mpv.js).
        if (p.type === 'mediaplayer' && p.name === 'ExpoVideoPlayer' && p.canPlayMediaType?.('Video')) { videoPlugin = p; break; }
      } catch (e) { console.warn('NativeShell plugin', name, e); }
    }
  }
  if (!videoPlugin) return null;
  if (hooks) playbackManager.onStop = hooks.onStop;
  return videoPlugin;
}
/** Jellyfin Desktop (formerly Jellyfin Media Player): its Qt bridge is on its way. */
export const desktopApp = () => !!window.apiPromise && !!window.jmpInfo;

// The desktop app's own input (media keys, its remote, MPRIS) as LCARS's media keys.
const HOST_ACTIONS = { play_pause: 'playpause', play: 'play', pause: 'pause', stop: 'stop', next: 'next', previous: 'previous',
  seek_forward: 'fastforward', seek_backward: 'rewind' };
let inputHooked = false;
export async function desktopInput(onKey) {
  if (inputHooked || !desktopApp()) return;
  inputHooked = true;
  const api = await window.apiPromise;
  api?.input?.hostInput?.connect?.(actions => {
    for (const a of [].concat(actions || [])) if (HOST_ACTIONS[a]) onKey(HOST_ACTIONS[a]);
  });
}

/** The plugin found by nativeVideoPlayer(), once it has looked (null until then, or if none). */
export const readyVideoPlugin = () => videoPlugin || null;

// The events hub plugins fire into (official utils/events.ts): handlers get ({type}, ...args).
const handlers = new Map(); // obj -> Map(type -> Set(fn))
export const events = {
  on(obj, type, fn) {
    if (!handlers.has(obj)) handlers.set(obj, new Map());
    const m = handlers.get(obj);
    if (!m.has(type)) m.set(type, new Set());
    m.get(type).add(fn);
  },
  off(obj, type, fn) { handlers.get(obj)?.get(type)?.delete(fn); },
  trigger(obj, type, args = []) {
    for (const fn of [...(handlers.get(obj)?.get(type) || [])]) {
      try { fn({ type }, ...(Array.isArray(args) ? args : [args])); } catch (e) { console.warn(e); }
    }
  },
};
// The part of jellyfin-web's playbackManager a plugin calls: stop(player) when someone closes the
// native player.
const playbackManager = { onStop: null, stop(player) { this.onStop?.(player); } };

/**
 * window.Emby.Page: the iPhone app's Home tab and back gesture call goHome(), back() and
 * canGoBack() on it (official appRouter.js, used by the app's ExpoRouterShim).
 */
export function exposeRouter({ canGoBack, back, goHome }) {
  window.Emby = window.Emby || {};
  window.Emby.Page = { canGoBack, back, goHome };
}

/**
 * The desktop app's own settings (audio output and downmix, mpv, hardware decoding, its window),
 * which jellyfin-web shows as Client Settings (the app's nativeshell.js showSettingsModal). The
 * app describes them itself: jmpInfo.sections (shown sections, ordered), jmpInfo.settingsDescriptions
 * ({section: [{key, displayName, help, options: [{value, title}], inputType}]}) and
 * jmpInfo.settings, whose properties save through the app's bridge when set, once
 * window.initCompleted has resolved. Null outside the app.
 */
export async function desktopSettings() {
  const j = window.jmpInfo;
  if (!desktopApp() || !j) return null;
  // Until the bridge is up the settings are plain copies, and setting one saves nothing.
  await Promise.race([window.initCompleted, new Promise(r => setTimeout(r, 5000))]).catch(() => {});
  if (!j.settingsDescriptions || !j.settings) return null;
  const order = [...(j.sections || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map(s => s.key);
  // A section's settings now: the app sends new ones as others change (S/PDIF or HDMI adds the
  // passthrough switches).
  const settingsOf = key => (j.settingsDescriptions[key] || []).filter(d => d?.key && j.settings[key] && d.key in j.settings[key]);
  const listen = (list, fn) => {
    if (!Array.isArray(list)) return () => {};
    const cb = section => fn(section);
    list.push(cb);
    return () => { const i = list.indexOf(cb); if (i >= 0) list.splice(i, 1); };
  };
  return {
    sections: order.filter(k => settingsOf(k).length),
    settingsOf,
    get: (section, key) => j.settings[section]?.[key],
    set(section, key, value) { j.settings[section][key] = value; },
    /** Calls fn(section) when the app changes a section's values; returns the unsubscribe. */
    onChange: fn => listen(j.settingsUpdate, fn),
    /** Calls fn(section) when the app changes which settings a section has. */
    onDescriptions: fn => listen(j.settingsDescriptionsUpdate, fn),
  };
}
