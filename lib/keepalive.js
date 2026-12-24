'use strict';

/**
 * "Stay online" toggle.
 *
 * When enabled:
 *  1. The server pings itself (or rather its own public URL) every 10 minutes,
 *     which keeps a Render free-tier instance from being spun down after 15
 *     idle minutes. Self-pings count as traffic for Render's idle detector
 *     because they go through the public RENDER_EXTERNAL_URL.
 *  2. The job manager stops auto-deleting finished downloads, so your zip/cbz
 *     files stay available for re-downloading until you turn the toggle off
 *     (or the server actually restarts / redeploys — Render's disk is
 *     ephemeral, so a restart always wipes temp files; nothing can survive it).
 *
 * Locally (no RENDER_EXTERNAL_URL) the pinger is a no-op but the toggle still
 * controls file retention.
 */

const pingIntervalMs = 10 * 60 * 1000; // 10 min < Render's 15-min idle timeout

const state = {
  enabled: false,
  timer: null,
  lastPingAt: null,
  lastPingStatus: 'never pinged',
};

function externalUrl() {
  return process.env.RENDER_EXTERNAL_URL || null;
}

async function pingSelf() {
  const url = externalUrl();
  if (!url) {
    state.lastPingAt = Date.now();
    state.lastPingStatus = 'skipped (no RENDER_EXTERNAL_URL — running locally)';
    return;
  }
  try {
    const res = await fetch(`${url.replace(/\/$/, '')}/api/ping`, {
      headers: { 'User-Agent': 'mangadex-cbz-scraper-keepalive' },
    });
    state.lastPingAt = Date.now();
    state.lastPingStatus = `HTTP ${res.status}`;
  } catch (err) {
    state.lastPingAt = Date.now();
    state.lastPingStatus = `error: ${err.message}`;
  }
}

function isEnabled() {
  return state.enabled;
}

/** Enable/disable. onDisable/onEnable are called so the caller can adjust file TTLs. */
function setKeepAlive(enabled, { onDisable, onEnable } = {}) {
  if (enabled === state.enabled) return;
  state.enabled = !!enabled;
  if (state.enabled) {
    if (!state.timer) state.timer = setInterval(pingSelf, pingIntervalMs);
    state.timer.unref();
    pingSelf(); // ping immediately on enable
    if (typeof onEnable === 'function') onEnable();
  } else {
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
    if (typeof onDisable === 'function') onDisable();
  }
}

function status() {
  return {
    enabled: state.enabled,
    lastPingAt: state.lastPingAt,
    lastPingStatus: state.lastPingStatus,
    canPing: !!externalUrl(),
    pingIntervalMs,
  };
}

module.exports = { setKeepAlive, isEnabled, status, pingSelf };
