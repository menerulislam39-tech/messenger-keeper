// FCA presence patch (postinstall) — v2.3.0 + v2.4.0 + v2.6.0
//
// Problem: the keeper's MQTT stays up, but Facebook never shows the
// account as "Active" — the profile badge freezes at the user's own
// last manual activity ("Active Xm ago"), and never flips to
// "Active now", not even once.
//
// Causes found in @eryxenx/fca's source:
//  (1) MQTT handshake (src/api/socket/core/connectMqtt.js): the session
//      payload says `fg: false, no_auto_fg: true` — "not foreground,
//      don't auto-mark foreground" — even though chat_on is true.
//  (2) /foreground_state is published ONLY ONCE at connect, but
//      Facebook treats "available" as soft state that expires.
//  (3) MQTT device ID (module/loginHelper.js): the session's device ID
//      comes from the login page's MqttWebDeviceID; when the page
//      doesn't carry it (checkpoint/stripped page) clientId is "" — a
//      session with NO device ID may never count as an active device
//      for presence. Fall back to a deterministic UUID derived from
//      the userID, so every login presents the SAME device. Only fires
//      when the page gives nothing; a real page value is untouched.
//
// This runs as a postinstall step because node_modules is NOT
// deployed — Render runs `npm install` fresh, so the patch must be
// applied there, on every install.
//
// Safety: every replacement is string-exact and idempotent. If a file
// or target string is not found (e.g. a future FCA version changed
// them), it logs a warning and exits 0 so the install never breaks.
const fs = require('fs');
const path = require('path');

const fcaRoot = path.join(__dirname, '..', 'node_modules', '@eryxenx', 'fca');

const jobs = [
    {
        file: path.join(fcaRoot, 'src', 'api', 'socket', 'core', 'connectMqtt.js'),
        replacements: [
            // NOTE: match with the preceding "chat_on: chatOn, " context —
            // a bare "fg: false" would also match inside "no_auto_fg:
            // false" and corrupt it.
            ['chat_on: chatOn, fg: false', 'chat_on: chatOn, fg: true'],
            ['no_auto_fg: true', 'no_auto_fg: false'],
        ],
    },
    {
        file: path.join(fcaRoot, 'module', 'loginHelper.js'),
        replacements: [
            // (3a) compute the fallback device ID just before ctxMain is
            // built. getFrom/userID/html are all in scope there.
            [
                '        const ctxMain = {',
                `        // Keeper patch (v2.6.0): stable MQTT device ID — see header (3).
        const _extractedDeviceId = getFrom(html, '["MqttWebDeviceID",[],{"clientID":"', '"}') || "";
        const _fallbackDeviceId = (function () { var h = require("crypto").createHash("md5").update(String(userID || "0")).digest("hex"); return h.slice(0, 8) + "-" + h.slice(8, 12) + "-4" + h.slice(13, 16) + "-8" + h.slice(17, 20) + "-" + h.slice(20, 32); })();
        global.__fcaDeviceSource = _extractedDeviceId ? "page" : "fallback";
        const ctxMain = {`,
            ],
            // (3b) use it in the clientId field.
            [
                `          clientId: getFrom(html, '["MqttWebDeviceID",[],{"clientID":"', '"}') || "",`,
                '          clientId: _extractedDeviceId || _fallbackDeviceId,',
            ],
        ],
    },
];

// v2.4.0: re-publish foreground state every 5 min. Anchored on the
// single /set_client_settings publish line inside publishSync().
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
    let totalChanged = 0;
    for (const job of jobs) {
        if (!fs.existsSync(job.file)) {
            console.log(`[patch-fca-presence] not found, skipping: ${job.file}`);
            continue;
        }
        let src = fs.readFileSync(job.file, 'utf8');
        let changed = 0;
        for (const [from, to] of job.replacements) {
            // Check the patched form FIRST: for the ctxMain job the
            // replacement text ends with the same `from` line, so a
            // from-first check would re-apply (and duplicate) it.
            if (src.includes(to)) {
                console.log('[patch-fca-presence] already patched (target present).');
            } else if (src.includes(from)) {
                src = src.split(from).join(to);
                changed++;
                console.log(`[patch-fca-presence] patched: ${from.slice(0, 60)}...`);
            } else {
                console.warn(`[patch-fca-presence] WARNING: pattern not found: ${from.slice(0, 80)}`);
            }
        }
        // Foreground refresh timer — connectMqtt.js only.
        if (job.file.endsWith('connectMqtt.js')) {
            if (src.includes('ctx._fgRefreshInterval')) {
                console.log('[patch-fca-presence] already patched: foreground refresh timer');
            } else if (src.includes(fgAnchor)) {
                src = src.split(fgAnchor).join(fgRefresh);
                changed++;
                console.log('[patch-fca-presence] patched: foreground refresh timer added');
            } else {
                console.warn('[patch-fca-presence] WARNING: foreground anchor not found');
            }
        }
        if (changed > 0) {
            fs.writeFileSync(job.file, src);
            console.log(`[patch-fca-presence] ${path.basename(job.file)}: ${changed} replacement(s).`);
            totalChanged += changed;
        }
    }
    console.log(`[patch-fca-presence] done (${totalChanged} replacement(s) total).`);
} catch (e) {
    console.warn(`[patch-fca-presence] WARNING: ${e.message} — continuing without the patch.`);
}
process.exit(0);
