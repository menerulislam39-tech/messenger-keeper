// Messenger Online Keeper — FCA সংস্করণ (v2)
// ব্রাউজার নয় — Facebook Chat API (FCA) দিয়ে সরাসরি Messenger-এর MQTT
// কানেকশনে ঢোকে, online: true দিয়ে সবসময় অনলাইন দেখায়। Goat-Bot-V2-এর
// মতো একই পদ্ধতি, কিন্তু শুধু অনলাইন রাখার ছোট, পরিষ্কার কোড — কোনো
// কমান্ড নেই, কোনো মেসেজ পাঠায় না, শুধু প্রেজেন্স ধরে রাখে।
const express = require('express');
const fs = require('fs');
const path = require('path');
const login = require('@eryxenx/fca');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

const COOKIES_FILE = path.join(__dirname, 'cookies.json');
const PORT = process.env.PORT || 10000;
const startedAt = Date.now();

let api = null;
let stopListening = null;
let loggedIn = false;
let loginInProgress = false;
let listenFailures = 0;
let userId = '';
let mqttAlive = false;
let lastEventAt = 'এখনো না';
let lastLoginAt = 'এখনো না';
let lastError = '';
let loginAttempts = 0;
let loginTimer = null;
let cookiesPresent = false;
let cookieStatus = 'কুকি দেওয়া হয়নি — লগইন হবে না';
let logs = [];

// অনলাইন/অফলাইন হিসাব — নাম, কখন অনলাইন হলো, কখন অফলাইন গেল, কতক্ষণ ছিল
let accountName = '';
let sessionStart = null;
let offlineGraceTimer = null;
let history = [];
const HISTORY_FILE = path.join(__dirname, 'presence_history.json');

function nowTime() {
    return new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Dhaka' });
}

function addLog(msg) {
    const line = `[${nowTime()}] ${msg}`;
    logs.unshift(line);
    if (logs.length > 40) logs.pop();
    console.log(line);
}

function fmtTime(ts) {
    return new Date(ts).toLocaleTimeString('en-US', { timeZone: 'Asia/Dhaka' });
}

function fmtDur(sec) {
    sec = Math.max(0, Math.floor(sec));
    if (sec < 60) return `${sec} সেকেন্ড`;
    const m = Math.floor(sec / 60);
    if (m < 60) return `${m} মিনিট`;
    const h = Math.floor(m / 60);
    return `${h} ঘণ্টা ${m % 60} মিনিট`;
}

function saveHistory() {
    try { fs.writeFileSync(HISTORY_FILE, JSON.stringify(history.slice(0, 50))); } catch (e) {}
}

function loadHistory() {
    try {
        if (fs.existsSync(HISTORY_FILE)) {
            const h = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
            if (Array.isArray(h)) history = h;
        }
    } catch (e) {}
}

function beginSession() {
    if (sessionStart) return;
    sessionStart = Date.now();
    if (offlineGraceTimer) { clearTimeout(offlineGraceTimer); offlineGraceTimer = null; }
    addLog(`অনলাইন শুরু — ${fmtTime(sessionStart)}`);
}

function endSession(reason) {
    if (!sessionStart) return;
    const end = Date.now();
    const dur = Math.floor((end - sessionStart) / 1000);
    history.unshift({ onlineAt: sessionStart, offlineAt: end, durationSec: dur });
    if (history.length > 50) history.pop();
    saveHistory();
    addLog(`অফলাইন গেছে (${reason}) — অনলাইন ছিল ${fmtDur(dur)}`);
    sessionStart = null;
}

// MQTT ছুটলে সাথে সাথে অফলাইন ধরো না — ৬০ সেকেন্ড দেখো; ফিরে এলে সেশন চলবে
function noteOffline() {
    if (offlineGraceTimer || !sessionStart) return;
    const sess = sessionStart;
    offlineGraceTimer = setTimeout(() => {
        offlineGraceTimer = null;
        if (!mqttAlive && sessionStart === sess) endSession('MQTT ছুটে গেছে');
    }, 60 * 1000);
}

// ---------- কুকি ----------
// Render env (MESSENGER_COOKIES, JSON array) আগে, তারপর cookies.json ফাইল।
// ফাইলে আসল কুকি কখনো Git-এ যাবে না — .gitignore-এ আছে।
// Cookie-Editor "name" দেয়, FCA "key" চায় — এখানেই বদলে নেওয়া হয়।
function readCookies() {
    const fromEnv = (process.env.MESSENGER_COOKIES || '').trim();
    if (fromEnv) {
        try {
            const arr = JSON.parse(fromEnv);
            if (Array.isArray(arr) && arr.length) return { raw: arr, source: 'Render env ✅' };
        } catch (e) { addLog('MESSENGER_COOKIES পড়া যায়নি — JSON ঠিক আছে কি না দেখো'); }
    }
    if (fs.existsSync(COOKIES_FILE)) {
        try {
            const arr = JSON.parse(fs.readFileSync(COOKIES_FILE, 'utf8'));
            if (Array.isArray(arr) && arr.length) return { raw: arr, source: 'cookies.json ✅' };
        } catch (e) { addLog('cookies.json পড়া যায়নি — JSON ঠিক আছে কি না দেখো'); }
    }
    return null;
}

function toAppState(raw) {
    const out = [];
    for (const c of raw) {
        const key = c.key || c.name;
        if (typeof key !== 'string' || typeof c.value !== 'string') continue;
        out.push({
            key,
            value: c.value,
            domain: c.domain || '.facebook.com',
            path: c.path || '/',
            hostOnly: !!c.hostOnly,
            creation: c.creation || new Date().toISOString(),
            lastAccessed: c.lastAccessed || new Date().toISOString(),
        });
    }
    return out;
}

function saveCookiesToFile(cookies) {
    try {
        fs.writeFileSync(COOKIES_FILE, JSON.stringify(cookies, null, 2));
        cookiesPresent = true;
        return true;
    } catch (e) {
        addLog(`কুকি সেভ হয়নি: ${e.message}`);
        return false;
    }
}

// ---------- FCA লগইন ----------
// লগইন ব্যর্থ হলে সার্ভার ক্র্যাশ করবে না — লগে লিখে বিরতি বাড়িয়ে
// আবার চেষ্টা করবে (৩০ সেকেন্ড → ১ মিনিট → ২ মিনিট → ৫ মিনিট)।
function classifyError(err) {
    const m = String((err && err.message) || err || '');
    if (/checkpoint/i.test(m)) return 'Facebook checkpoint চাইছে ❌ — ফোনে Facebook খুলে ভেরিফাই করো';
    if (/login-approval/i.test(m)) return 'Facebook অ্যাপ্রুভাল চাইছে ❌ — ফোনের নোটিফিকেশন দেখো';
    if (/invalid|expired|appstate/i.test(m)) return 'কুকির মেয়াদ শেষ / কুকি ভুল ❌ — নতুন কুকি বসাও';
    if (/ECONN|ETIMEDOUT|ENOTFOUND|network|socket/i.test(m)) return 'নেটওয়ার্ক সমস্যা — আবার চেষ্টা হবে';
    return `লগইন হয়নি: ${m.slice(0, 120)}`;
}

// এরর object-কে পড়ার মতো লেখায় বদলাও — String(err) শুধু "[object Object]" দেয়
function errDetail(err) {
    if (!err) return '(খালি এরর)';
    if (typeof err === 'string') return err.slice(0, 300);
    try {
        const s = JSON.stringify(err);
        if (s && s !== '{}') return s.slice(0, 300);
    } catch (e) {}
    const keys = Object.keys(err || {});
    return `keys: ${keys.join(',')} | ${String(err).slice(0, 200)}`;
}

// MQTT লিসেনার — এরর হলে সাথে সাথে পুরো লগইন নয়: আগে একই সেশনে
// আবার লিসেন করো; ৩ বার পর পর ফেল করলেই পুরো লগইন। (FCA নিজেও
// autoReconnect করে — প্রতিটা এররে নতুন লগইন করলে নতুন কানেকশন
// পুরনোটাকে তাড়িয়ে দেয়, আর লুপ চলতে থাকে।)
function startListener() {
    if (!api) return;
    try {
        if (typeof stopListening === 'function') {
            try { stopListening(); } catch (e) {}
        }
        stopListening = api.listenMqtt((err, event) => {
            if (err) {
                mqttAlive = false;
                listenFailures++;
                addLog(`Listener এরর (${listenFailures}): ${errDetail(err)}`);
                noteOffline();
                if (listenFailures >= 3) {
                    listenFailures = 0;
                    loggedIn = false;
                    addLog('লিসেনার ৩ বার ফেল — আবার লগইন হচ্ছে');
                    scheduleLogin(30 * 1000);
                } else {
                    setTimeout(() => { if (api && loggedIn) startListener(); }, 10 * 1000);
                }
                return;
            }
            listenFailures = 0;
            mqttAlive = true;
            lastEventAt = nowTime();
            if (!sessionStart) beginSession();
            // ইচ্ছে করেই কোনো রিপ্লাই নেই — Keeper শুধু অনলাইন রাখে
        });
        mqttAlive = true;
        if (!sessionStart) beginSession();
    } catch (e) {
        addLog(`Listener চালু হয়নি: ${e.message}`);
        scheduleLogin(30 * 1000);
    }
}

function scheduleLogin(delayMs) {
    if (loginTimer) return;
    loginTimer = setTimeout(() => {
        loginTimer = null;
        attemptLogin();
    }, delayMs);
}

function loginPromise(appState) {
    return new Promise((resolve, reject) => {
        login(
            { appState },
            {
                online: true,          // সবসময় অনলাইন দেখাবে — এটাই Keeper-এর কাজ
                listenEvents: true,
                selfListen: false,     // নিজের মেসেজে রিঅ্যাক্ট নয়
                autoReconnect: true,
                updatePresence: true,
                autoMarkRead: false,   // পড়া দেখাবে না — শুধু অনলাইন
                autoMarkDelivery: false,
            },
            (err, a) => (err ? reject(err) : resolve(a))
        );
    });
}

async function attemptLogin() {
    if (loginInProgress) return;
    loginInProgress = true;
    try {
        // পুরনো সেশন শেষ করো (আবার লগইন মানেই আগের কানেকশন গেছে)
        if (sessionStart) endSession('আবার লগইন হচ্ছে');
        // পুরনো লিসেনার থামাও — নইলে পুরনো কানেকশনের এরর নতুন লগইনকে তাড়ায়
        try { if (typeof stopListening === 'function') stopListening(); } catch (e) {}
        stopListening = null;
        api = null;
        loggedIn = false;
        mqttAlive = false;
        listenFailures = 0;
        loginAttempts++;
        lastLoginAt = nowTime();
        const found = readCookies();
        if (!found) {
            cookiesPresent = false;
            cookieStatus = 'কুকি নেই — Render env-এ MESSENGER_COOKIES বসাও, নইলে লগইন হবে না';
            addLog('কুকি নেই — লগইন চেষ্টা হয়নি, ১ মিনিট পর আবার দেখা হবে');
            scheduleLogin(60 * 1000);
            return;
        }
        const appState = toAppState(found.raw);
        const keys = appState.map((c) => c.key);
        for (const need of ['c_user', 'xs', 'datr']) {
            if (!keys.includes(need)) {
                cookieStatus = `কুকিতে ${need} নেই ❌ — পুরো Cookie Export বসাও`;
                addLog(cookieStatus);
                scheduleLogin(5 * 60 * 1000);
                return;
            }
        }
        cookiesPresent = true;
        cookieStatus = `${appState.length}টি কুকি পাওয়া গেছে (${found.source}) — লগইন চেষ্টা চলছে...`;
        addLog(`FCA লগইন চেষ্টা ${loginAttempts} — ${appState.length}টি কুকি (${found.source})`);
        try {
            const a = await loginPromise(appState);
            api = a;
            userId = String(a.getCurrentUserID ? a.getCurrentUserID() : '');
            loggedIn = true;
            mqttAlive = true;
            lastError = '';
            cookieStatus = 'কুকি কাজ করছে ✅ — লগইন আছে';
            addLog(`Messenger-এ লগইন আছে ✅ — সবুজ অনলাইন দেখাবে (ID: ${userId})`);
            // সেশন রিফ্রেশ হলে নতুন কুকি ফাইলে সেভ হবে (Render রিস্টার্টে ফাইল মুছে
            // যায় — স্থায়ী কুকি Render env-এই রাখতে হবে)
            try {
                if (typeof a.sessionGuard === 'function') {
                    a.sessionGuard(COOKIES_FILE, { interval: 3 * 60 * 1000, debounce: 30 * 1000 });
                }
            } catch (e) {}
            // অ্যাকাউন্টের নাম আনো — ID-র বদলে নাম দেখাবে
            try {
                if (typeof a.getUserInfo === 'function') {
                    a.getUserInfo([userId], (err, ret) => {
                        if (!err && ret && ret[userId] && ret[userId].name) {
                            accountName = ret[userId].name;
                            addLog(`অ্যাকাউন্ট: ${accountName}`);
                        }
                    });
                }
            } catch (e) {}
            beginSession();
            startListener();
        } catch (err) {
            loggedIn = false;
            mqttAlive = false;
            lastError = classifyError(err);
            cookieStatus = lastError;
            addLog(`FCA লগইন ব্যর্থ: ${lastError}`);
            const backoff = [30, 60, 120, 300][Math.min(loginAttempts - 1, 3)] * 1000;
            scheduleLogin(backoff);
        }
    } finally {
        loginInProgress = false;
    }
}

// Watchdog — প্রতি ১ মিনিটে দেখো MQTT বেঁচে আছে কি না; মরে গেলে আবার লগইন
setInterval(() => {
    if (loggedIn && !mqttAlive) {
        addLog('MQTT কানেকশন ছুটে গেছে — আবার লগইন হচ্ছে');
        loggedIn = false;
        scheduleLogin(10 * 1000);
    } else if (!loggedIn && !loginTimer) {
        scheduleLogin(10 * 1000);
    }
}, 60 * 1000);

process.on('uncaughtException', (err) => {
    addLog(`সতর্কতা (ক্র্যাশ হয়নি): ${String((err && err.message) || err).slice(0, 120)}`);
});

// ---------- প্যানেল ----------
// FCA-তে ব্রাউজার নেই, তাই স্ক্রিনশট নেই — লগইন স্ট্যাটাস + লগেই সব দেখা যাবে।
app.get('/', (req, res) => {
    const found = readCookies();
    const cookieSrc = found ? found.source : 'নেই ❌';
    const uptimeMin = Math.floor((Date.now() - startedAt) / 60000);
    res.send(`
    <!DOCTYPE html>
    <html lang="bn">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Messenger Online Keeper (FCA)</title>
        <style>
            body { font-family: sans-serif; background: #0b1120; color: #f8fafc; padding: 20px; max-width: 720px; margin: auto; }
            .card { background: #1e293b; padding: 18px; border-radius: 12px; margin-bottom: 16px; border: 1px solid #334155; }
            textarea { width: 100%; padding: 10px; border-radius: 6px; border: 1px solid #475569; background: #0f172a; color: #fff; margin: 10px 0; box-sizing: border-box; min-height: 120px; font-family: monospace; font-size: 12px; }
            button { padding: 10px 16px; border: none; border-radius: 6px; cursor: pointer; font-weight: bold; margin-right: 8px; margin-top: 4px; }
            .btn-go { background: #0084ff; color: white; }
            .btn-refresh { background: #059669; color: white; }
            .log-box { background: #020617; padding: 12px; border-radius: 6px; font-family: monospace; font-size: 13px; max-height: 280px; overflow-y: auto; }
        </style>
    </head>
    <body>
        <h2>🟢 Messenger Online Keeper (FCA)</h2>

        <div class="card">
            <p><strong>অ্যাকাউন্ট:</strong> ${accountName || '(নাম আসছে...)'} ${userId ? `(ID: ${userId})` : ''}</p>
            <p><strong>লগইন:</strong> ${loggedIn ? 'লগইন আছে ✅' : 'লগইন নেই ❌'}</p>
            <p><strong>কুকি:</strong> ${cookieSrc}</p>
            <p><strong>কুকির অবস্থা:</strong> ${cookieStatus}</p>
            <p><strong>MQTT কানেকশন:</strong> ${mqttAlive ? 'চালু ✅ — অনলাইন দেখাচ্ছে' : 'বন্ধ ❌'}</p>
            <p><strong>এখন:</strong> ${sessionStart ? `অনলাইন ✅ — ${fmtTime(sessionStart)} থেকে, ${fmtDur((Date.now() - sessionStart) / 1000)} ধরে` : 'অফলাইন ❌'}</p>
            <p><strong>শেষ ইভেন্ট:</strong> ${lastEventAt}</p>
            <p><strong>শেষ লগইন চেষ্টা:</strong> ${lastLoginAt} (${loginAttempts} বার)</p>
            <p><strong>আপটাইম:</strong> ${uptimeMin} মিনিট</p>
            <p>এটা FCA মোড — ব্রাউজার নেই, তাই স্ক্রিনশট নেই। Messenger অ্যাপের মতো সরাসরি কানেক্ট হয়ে অনলাইন দেখায়।</p>
        </div>

        <div class="card">
            <h3>🕒 অনলাইন / অফলাইন হিসাব</h3>
            <p>এই হিসাব এই চালু থাকার সময়ের — সার্ভার রিস্টার্ট হলে নতুন করে শুরু হবে।</p>
            ${history.length ? `<table style="width:100%;border-collapse:collapse;font-size:14px;">
                <tr><th style="text-align:left;border-bottom:1px solid #475569;padding:6px;">অনলাইন হয়েছিল</th><th style="text-align:left;border-bottom:1px solid #475569;padding:6px;">অফলাইন গেছে</th><th style="text-align:left;border-bottom:1px solid #475569;padding:6px;">কতক্ষণ ছিল</th></tr>
                ${history.slice(0, 10).map((h) => `<tr><td style="padding:6px;">${fmtTime(h.onlineAt)}</td><td style="padding:6px;">${fmtTime(h.offlineAt)}</td><td style="padding:6px;">${fmtDur(h.durationSec)}</td></tr>`).join('')}
            </table>` : '<p>এখনো কোনো শেষ হওয়া সেশন নেই — প্রথমবার অফলাইন গেলেই এখানে লেখা হবে।</p>'}
        </div>

        <div class="card">
            <h3>🍪 কুকি বসাও</h3>
            <p>Yandex + Cookie-Editor দিয়ে facebook.com-এর কুকি Export (JSON) এখানে পেস্ট করো। এটা শুধু পরীক্ষার জন্য — স্থায়ীভাবে Render env-এ MESSENGER_COOKIES বসাও, কারণ রিস্টার্টে ফাইলের কুকি মুছে যায়।</p>
            <form method="POST" action="/save-cookies">
                <textarea name="cookies" placeholder='[{"name":"c_user","value":"...","domain":".facebook.com","path":"/"}, ...]'></textarea>
                <button type="submit" class="btn-go">কুকি সেভ করো</button>
            </form>
            <form method="POST" action="/refresh-now" style="display:inline;">
                <button type="submit" class="btn-refresh">এখনই লগইন চেষ্টা করো</button>
            </form>
        </div>

        <div class="card">
            <h3>Live Activity Logs</h3>
            <div class="log-box">
                ${logs.map((l) => `<div>${l}</div>`).join('')}
            </div>
        </div>
    </body>
    </html>
    `);
});

// কুকি সেভ করা (প্যানেল থেকে পেস্ট) — সেভ হলে সাথে সাথে লগইন চেষ্টা
app.post('/save-cookies', async (req, res) => {
    const raw = String(req.body.cookies || '').trim();
    if (!raw) return res.redirect('/');
    try {
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr) || !arr.length) throw new Error('খালি array');
        saveCookiesToFile(arr);
        addLog(`${arr.length}টি কুকি প্যানেল থেকে সেভ হয়েছে — লগইন চেষ্টা হচ্ছে`);
        scheduleLogin(1000);
    } catch (e) {
        addLog(`কুকি সেভ হয়নি — JSON array ঠিক আছে কি না দেখো: ${e.message}`);
    }
    res.redirect('/');
});

// এখনই লগইন চেষ্টা করা — লগইন থাকলে কিছু করবে না (সেশন ভাঙবে না)
app.post('/refresh-now', (req, res) => {
    if (!loggedIn) {
        addLog('এখনই লগইন চেষ্টা করা হচ্ছে...');
        scheduleLogin(1000);
    }
    res.redirect('/');
});

// UptimeRobot / Render health-check এন্ডপয়েন্ট
app.get('/ping', (req, res) => {
    res.json({
        status: 'online',
        mode: 'fca',
        accountName: accountName || null,
        loggedIn: loggedIn ? 'লগইন আছে ✅' : 'লগইন নেই ❌',
        userId: userId || null,
        mqttAlive,
        cookiesPresent,
        cookieStatus,
        onlineSince: sessionStart ? new Date(sessionStart).toISOString() : null,
        onlineSec: sessionStart ? Math.floor((Date.now() - sessionStart) / 1000) : 0,
        history: history.slice(0, 10).map((h) => ({
            onlineAt: new Date(h.onlineAt).toISOString(),
            offlineAt: new Date(h.offlineAt).toISOString(),
            durationSec: h.durationSec,
        })),
        lastEventAt,
        lastLoginAt,
        loginAttempts,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    });
});

app.listen(PORT, () => {
    loadHistory();
    addLog(`সার্ভার চালু হয়েছে পোর্ট ${PORT}-এ (FCA মোড)`);
    // লগইন ব্যর্থ হলেও সার্ভার চালু থাকবে — attemptLogin নিজে retry করবে
    scheduleLogin(2000);
});
