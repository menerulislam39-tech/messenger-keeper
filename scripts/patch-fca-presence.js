// FCA presence patch (postinstall) — v2.3.0 + v2.4.0
//
// Problem: the keeper's MQTT stays up, but Facebook never shows the
// account as "Active" — the profile badge freezes at the user's own
// last manual activity ("Active Xm ago").
//
// Root cause found in @eryxenx/fca's MQTT handshake
// (src/api/socket/core/connectMqtt.js): the session payload says
//   fg: false, no_auto_fg: true
// i.e. "this session is NOT in the foreground, and don't auto-mark it
// as foreground" — even though chat_on is true and /foreground_state
// is published as true afterwards. Facebook therefore never counts
// the session as an active foreground session.
//
// Fix: flip both flags so the session presents as a foreground web
// client (fg: true, no_auto_fg: false). This runs as a postinstall
// step because node_modules is NOT deployed — Render runs `npm install`
// fresh, so the patch must be applied there, on every install.
//
// Safety: the patch is string-exact and idempotent. If the FCA file or
// the target strings are not found (e.g. a future FCA version changed
// them), it logs a warning and exits 0 so the install never breaks.
const fs = require('fs');
const path = require('path');

const target = path.join(__dirname, '..', 'node_modules', '@eryxenx', 'fca', 'src', 'api', 'socket', 'core', 'connectMqtt.js');

const replacements = [
    // NOTE: match with the preceding "chat_on: chatOn, " context — a bare
    // "fg: false" would also match inside "no_auto_fg: false" and corrupt it.
    ['chat_on: chatOn, fg: false', 'chat_on: chatOn, fg: true'],
    ['no_auto_fg: true', 'no_auto_fg: false'],
];

// v2.4.0: re-publish foreground state every 5 min. FCA publishes
// /foreground_state only ONCE at connect, but Facebook treats
// "available" as soft state — minutes after login the account falls
// out of "Active now" and the profile badge freezes at "Active Xm
// ago". A real foreground web client stays available; this timer
// keeps the session's availability fresh. Anchored on the single
// /set_client_settings publish line inside publishSync().
const fgAnchor = '        mqttClient.publish("/set_client_settings", JSON.stringify({ make_user_available_when_in_foreground: true }), { qos: 1 });';
const fgRefresh = fgAnchor + `
        // Keeper patch (v2.4.0): refresh foreground state every 5 min so
        // Facebook keeps counting this session as an active foreground
        // session. Uses ctx.mqttClient (current client, survives
        // reconnects); guarded so repeated connects never stack timers.
        if (!ctx._fgRefreshInterval) {
          ctx._fgRefreshInterval = setInterval(function () {
            try {
              const c = ctx.mqttClient;
              if (c && c.connected && !ctx._ending) {
                c.publish("/foreground_state", JSON.stringify({ foreground: chatOn }), { qos: 1 });
                c.publish("/set_client_settings", JSON.stringify({ make_user_available_when_in_foreground: true }), { qos: 1 });
              }
            } catch (e) {}
          }, 5 * 60 * 1000);
          if (ctx._fgRefreshInterval.unref) ctx._fgRefreshInterval.unref();
        }`;

try {
    if (!fs.existsSync(target)) {
        console.log('[patch-fca-presence] FCA connectMqtt.js not found, skipping.');
        process.exit(0);
    }
    let src = fs.readFileSync(target, 'utf8');
    let changed = 0;
    for (const [from, to] of replacements) {
        if (src.includes(from)) {
            src = src.split(from).join(to);
            changed++;
            console.log(`[patch-fca-presence] patched: ${from} -> ${to}`);
        } else if (src.includes(to)) {
            console.log(`[patch-fca-presence] already patched: ${to}`);
        } else {
            console.warn(`[patch-fca-presence] WARNING: pattern not found: ${from}`);
        }
    }
    // Foreground refresh timer (v2.4.0) — appended after the anchor line.
    if (src.includes('ctx._fgRefreshInterval')) {
        console.log('[patch-fca-presence] already patched: foreground refresh timer');
    } else if (src.includes(fgAnchor)) {
        src = src.split(fgAnchor).join(fgRefresh);
        changed++;
        console.log('[patch-fca-presence] patched: foreground refresh timer added');
    } else {
        console.warn('[patch-fca-presence] WARNING: foreground anchor not found');
    }
    if (changed > 0) {
        fs.writeFileSync(target, src);
        console.log(`[patch-fca-presence] done (${changed} replacement(s)).`);
    } else {
        console.log('[patch-fca-presence] nothing to change.');
    }
} catch (e) {
    console.warn(`[patch-fca-presence] WARNING: ${e.message} — continuing without the patch.`);
}
process.exit(0);
