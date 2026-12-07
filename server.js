const express = require('express');
// Render-এ Chrome আলাদা করে ডাউনলোড হয় না, তাই full `puppeteer` নয়:
// `puppeteer-core` + `@sparticuz/chromium` — Chromium node_modules-এর
// সাথেই আসে, Render-এ `npx puppeteer browsers install chrome` লাগে না।
const puppeteer = require('puppeteer-core');
const chromium = require('@sparticuz/chromium');
const fs = require('fs');
const path = require('path');

// WebGL বন্ধ — Messenger-এর জন্য দরকার নেই, RAM বাঁচে
chromium.setGraphicsMode = false;

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

const SESSION_DIR = path.join(__dirname, 'messenger_browser_session');
const STATE_FILE = path.join(__dirname, 'messenger_state.json');
const COOKIES_FILE = path.join(__dirname, 'cookies.json');
const LOGIN_FILE = path.join(__dirname, 'login.json');

let browser = null;
let page = null;
let lastVisitedUrl = 'https://www.messenger.com/';
let lastRefreshTime = 'এখনো হয়নি';
let lastKeepAliveTime = 'এখনো হয়নি';
let loginStatus = 'জানা নেই';
let loginName = '';
let cookiesPresent = false;
// কুকির শেষ ফলাফল — প্যানেল + /ping-এ পরিষ্কার বাংলায় দেখাবে: কুকি আছে কি না,
// বসানো গেছে কি না, লগইন হয়েছে কি না, না হলে কারণ কী।
let lastCookieResult = 'কুকি দেওয়া হয়নি — লগইন হবে না';
let logs = [];

function addLog(msg) {
    const time = new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Dhaka' });
    logs.unshift(`[${time}] ${msg}`);
    if (logs.length > 40) logs.pop();
    console.log(`[${time}] ${msg}`);
}

// আগের লিংক লোড করা
if (fs.existsSync(STATE_FILE)) {
    try {
        const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        if (saved.lastVisitedUrl) lastVisitedUrl = saved.lastVisitedUrl;
    } catch (e) {}
}

function saveState() {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ lastVisitedUrl }, null, 2));
}

// ---------- কুকি ----------
// কুকি পড়ো — Render env (MESSENGER_COOKIES, JSON array) আগে, তারপর cookies.json ফাইল।
// ফাইলে আসল কুকি কখনো Git-এ যাবে না — .gitignore-এ আছে।
function readCookies() {
    const fromEnv = (process.env.MESSENGER_COOKIES || '').trim();
    if (fromEnv) {
        try {
            const arr = JSON.parse(fromEnv);
            if (Array.isArray(arr) && arr.length) return arr;
        } catch (e) { addLog('MESSENGER_COOKIES পড়া যায়নি — JSON ঠিক আছে কি না দেখো'); }
    }
    if (fs.existsSync(COOKIES_FILE)) {
        try {
            const arr = JSON.parse(fs.readFileSync(COOKIES_FILE, 'utf8'));
            if (Array.isArray(arr) && arr.length) return arr;
        } catch (e) { addLog('cookies.json পড়া যায়নি — JSON ঠিক আছে কি না দেখো'); }
    }
    return [];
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

// Cookie-Editor-এর Export Puppeteer-এর মতো নয় — sameSite "no_restriction" /
// "unspecified" আর expirationDate / storeId / hostOnly-এর মতো বাড়তি ফিল্ড CDP
// নেয় না, আর একটা খারাপ কুকি থাকলে পুরো setCookie ফেল করে। তাই শুধু
// Puppeteer-এর ফিল্ড রেখে, একটা একটা করে বসাও — একটা নষ্ট হলে বাকিগুলো বসবে।
function sanitizeCookie(c) {
    const out = {};
    if (typeof c.name === 'string') out.name = c.name;
    if (typeof c.value === 'string') out.value = c.value;
    if (typeof c.domain === 'string') out.domain = c.domain;
    if (typeof c.path === 'string') out.path = c.path;
    const exp = (typeof c.expires === 'number') ? c.expires : c.expirationDate;
    if (typeof exp === 'number') out.expires = exp;
    if (typeof c.httpOnly === 'boolean') out.httpOnly = c.httpOnly;
    if (typeof c.secure === 'boolean') out.secure = c.secure;
    const map = { no_restriction: 'None', none: 'None', lax: 'Lax', strict: 'Strict' };
    const ss = map[String(c.sameSite || '').toLowerCase()];
    if (ss && (ss !== 'None' || out.secure)) out.sameSite = ss;
    return out;
}

async function applyCookies() {
    const cookies = readCookies();
    if (!cookies.length) {
        lastCookieResult = 'কুকি নেই — প্যানেল বা Render env-এ কুকি বসাও, নইলে লগইন হবে না';
        return 0;
    }
    if (!page) {
        lastCookieResult = 'ব্রাউজার চালু হয়নি — কুকি বসানো যায়নি';
        return 0;
    }
    let ok = 0, bad = 0, lastErr = '';
    for (const c of cookies) {
        try {
            await page.setCookie(sanitizeCookie(c));
            ok++;
        } catch (e) {
            bad++;
            lastErr = `${c.name || '?'}: ${e.message}`;
            addLog(`কুকি বসানো যায়নি (${c.name || '?'}): ${e.message}`);
        }
    }
    if (ok) {
        cookiesPresent = true;
        lastCookieResult = bad
            ? `${ok}টি কুকি বসেছে, ${bad}টি বসেনি — শেষ এরর: ${lastErr}`
            : `${ok}টি কুকি ঠিকভাবে বসানো হয়েছে ✅ — লগইন চেক চলছে...`;
        addLog(`${ok}টি কুকি বসানো হয়েছে${bad ? `, ${bad}টি বসেনি` : ''}`);
    } else {
        lastCookieResult = `কুকি বসানো যায়নি ❌ — শেষ এরর: ${lastErr}`;
    }
    return ok;
}

// ---------- ইমেইল + পাসওয়ার্ড ----------
// Render env (MESSENGER_EMAIL / MESSENGER_PASSWORD) আগে, তারপর login.json ফাইল।
// ফাইলে আসল পাসওয়ার্ড কখনো Git-এ যাবে না — .gitignore-এ আছে।
function readLogin() {
    const email = (process.env.MESSENGER_EMAIL || '').trim();
    const password = (process.env.MESSENGER_PASSWORD || '').trim();
    if (email && password) return { email, password };
    if (fs.existsSync(LOGIN_FILE)) {
        try {
            const j = JSON.parse(fs.readFileSync(LOGIN_FILE, 'utf8'));
            if (j.email && j.password) return { email: String(j.email), password: String(j.password) };
        } catch (e) { addLog('login.json পড়া যায়নি — JSON ঠিক আছে কি না দেখো'); }
    }
    return null;
}

// ---------- লগইন চেক ----------
// Messenger-এ ঢোকা আছে কি না — কঠিনভাবে দেখো: লগইন ফর্ম (#email) থাকলে
// নিশ্চিত লগইন নেই; চ্যাটের লিংক (a[href^="/t/"]) থাকলেই লগইন আছে।
// (শুধু "Messenger" লেখা দেখে নয় — লগআউট পেজেও ওই লেখা থাকে।)
async function checkLoggedIn() {
    if (!page) return false;
    try {
        const url = page.url() || '';
        if (/login|checkpoint|recover/i.test(url)) return false;
        const state = await page.evaluate(() => {
            if (document.querySelector('#email')) return 'login-form';
            if (document.querySelector('a[href^="/t/"]')) return 'chats';
            return 'unknown';
        });
        return state === 'chats';
    } catch (e) {
        return false;
    }
}

async function refreshLoginStatus() {
    const ok = await checkLoggedIn();
    loginStatus = ok ? 'লগইন আছে ✅' : 'লগইন নেই ❌';
    if (ok) {
        lastCookieResult = 'কুকি কাজ করছে ✅ — লগইন আছে';
        try {
            const cookies = await page.cookies();
            if (cookies.length) saveCookiesToFile(cookies);
        } catch (e) {}
    } else if (cookiesPresent) {
        // কুকি বসানো হয়েছিল কিন্তু Facebook লগইন মানেনি — কারণটা আলাদা করে বলো
        let url = '';
        try { url = page.url() || ''; } catch (e) {}
        if (/checkpoint/i.test(url)) lastCookieResult = 'কুকি বসেছে কিন্তু Facebook checkpoint চাইছে ❌ — ফোনে Facebook খুলে কোড দিয়ে ভেরিফাই করো';
        else lastCookieResult = 'কুকি বসানো হয়েছে কিন্তু Facebook লগইন মানেনি ❌ — অ্যাকাউন্ট লক / কুকির মেয়াদ শেষ হতে পারে; নতুন কুকি বসাও';
    }
    return ok;
}

// ইমেইল+পাসওয়ার্ড দিয়ে লগইন — কুকি না থাকলে ব্যাকআপ পথ।
// সতর্কতা: Facebook Render-এর IP থেকে পাসওয়ার্ড লগইনে অনেক সময় কোড
// (checkpoint) চায় — কোড ছাড়া বট আটকে যাবে। তাই কুকি-ই ভরসার পথ।
async function tryPasswordLogin() {
    const creds = readLogin();
    if (!creds) {
        addLog('ইমেইল+পাসওয়ার্ড নেই — কুকি দাও, বা login.json / env-এ বসাও');
        return false;
    }
    try {
        addLog('ইমেইল+পাসওয়ার্ড দিয়ে লগইন চেষ্টা করা হচ্ছে...');
        await page.goto('https://www.facebook.com/login.php', { waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {});
        await page.type('#email', creds.email, { delay: 30 }).catch(() => {});
        await page.type('#pass', creds.password, { delay: 30 }).catch(() => {});
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {}),
            page.click('#loginbutton').catch(() => page.keyboard.press('Enter')),
        ]);
        const url = page.url() || '';
        if (/checkpoint/i.test(url)) {
            loginStatus = 'কোড লাগবে (checkpoint) ⚠️ — কুকি ব্যবহার করো';
            addLog('Facebook কোড চাইছে (checkpoint) — পাসওয়ার্ড লগইন এখানেই থামলো, কুকি দাও');
            return false;
        }
        return await refreshLoginStatus();
    } catch (e) {
        addLog(`পাসওয়ার্ড লগইন ব্যর্থ: ${e.message}`);
        return false;
    }
}

// ডেস্কটপ ব্রাউজার চালু ও সেশন সেভ রাখা
// ব্যর্থ হলে সার্ভার ক্র্যাশ করবে না — লগে লিখে ৩০ সেকেন্ড পর আবার চেষ্টা করবে,
// যাতে / ও /ping চালু থাকে আর Render restart-loop-এ না পড়ে।
let browserStarting = false;
async function initBrowser() {
    if (browser || browserStarting) return;
    browserStarting = true;
    try {
        addLog('Messenger Desktop ব্রাউজার চালু হচ্ছে...');

        browser = await puppeteer.launch({
            // @sparticuz/chromium-এর args-এই --no-sandbox/--single-process
            // ইত্যাদি আছে; শুধু বাড়তি দুটো যোগ করা হলো (ডুপ্লিকেট বাদ দিয়ে)
            args: [...new Set([...chromium.args, '--disable-dev-shm-usage', '--window-size=1366,768'])],
            defaultViewport: chromium.defaultViewport,
            executablePath: await chromium.executablePath(),
            headless: chromium.headless,
            ignoreHTTPSErrors: true,
            userDataDir: SESSION_DIR,
        });

        // Chromium ক্র্যাশ করলে / বন্ধ হলে জানা যাবে, পরের visit-এ আবার চালু হবে
        browser.on('disconnected', () => {
            addLog('ব্রাউজার বন্ধ হয়ে গেছে — পরের চেষ্টায় আবার চালু হবে');
            browser = null;
            page = null;
        });

        const pages = await browser.pages();
        page = pages.length > 0 ? pages[0] : await browser.newPage();

        // অলওয়েজ ডেস্কটপ সাইট সেটআপ
        await page.setUserAgent(
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
        );
        await page.setViewport({ width: 1366, height: 768 });

        // ১. কুকি থাকলে আগে বসাও, তারপর Messenger খোলো
        await applyCookies();
        addLog(`Desktop Site ✅ মোডে ওপেন হচ্ছে: ${lastVisitedUrl}`);
        await page.goto(lastVisitedUrl, { waitUntil: 'networkidle2', timeout: 60000 }).catch(err => {
            addLog(`প্রাথমিক লোড সতর্কতা: ${err.message}`);
        });
        lastRefreshTime = new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Dhaka' });

        // ২. লগইন আছে কি না দেখো — না থাকলে পাসওয়ার্ড দিয়ে চেষ্টা করো
        let ok = await refreshLoginStatus();
        if (!ok) {
            addLog('কুকিতে লগইন হয়নি — পাসওয়ার্ড দিয়ে চেষ্টা করা হচ্ছে...');
            ok = await tryPasswordLogin();
            if (ok) {
                await page.goto(lastVisitedUrl, { waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {});
            }
        }
        if (ok) addLog('Messenger-এ লগইন আছে ✅ — সবুজ অনলাইন দেখাবে');
        else addLog('লগইন হয়নি — প্যানেল থেকে কুকি বসাও');
    } catch (err) {
        browser = null;
        page = null;
        addLog(`ব্রাউজার চালু হয়নি: ${err.message} — ৩০ সেকেন্ড পর আবার চেষ্টা হবে`);
        setTimeout(() => { browserStarting = false; initBrowser(); }, 30 * 1000);
        return;
    }
    browserStarting = false;
}

// লিংকে ভিজিট / রিফ্রেশ করার ফাংশন
async function visitUrl(url) {
    if (browser && !browser.isConnected()) { browser = null; page = null; }
    if (!browser || !page) await initBrowser();
    if (!page) {
        addLog('ব্রাউজার চালু নেই, তাই লিংকে যাওয়া গেল না — আবার চেষ্টা হবে');
        return;
    }
    lastVisitedUrl = url;
    saveState();

    addLog(`লিংকে ভিজিট করা হচ্ছে: ${url}`);
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 }).catch(err => {
        addLog(`লিংক লোড এরর: ${err.message}`);
    });

    lastRefreshTime = new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Dhaka' });
    await refreshLoginStatus();
    addLog(`সফলভাবে লোড/রিফ্রেশ হয়েছে (Desktop Site ✅)`);
}

// প্রতি ২ মিনিট পর পর ব্রাউজারে হালকা অ্যাক্টিভিটি (অনলাইন প্রেজেন্স সচল রাখার চেষ্টা —
// W যেমন WhatsApp-এ ১০ সেকেন্ড পর পর presence পাঠায়, এটা Messenger ওয়েবের সেই কাজ)
setInterval(async () => {
    if (!page) return;
    try {
        const x = 150 + Math.floor(Math.random() * 400);
        const y = 150 + Math.floor(Math.random() * 350);
        await page.mouse.move(x, y);
        await page.evaluate(() => {
            window.scrollBy(0, 15);
            window.scrollBy(0, -15);
        });
        lastKeepAliveTime = new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Dhaka' });
        // লগইন ছুটে গেলে কুকি দিয়ে আবার ঢোকার চেষ্টা
        const ok = await checkLoggedIn();
        if (!ok) {
            loginStatus = 'লগইন নেই ❌ — কুকি দিয়ে আবার ঢোকা হচ্ছে...';
            addLog('লগইন ছুটে গেছে — কুকি দিয়ে আবার ঢোকা হচ্ছে');
            await applyCookies();
            await page.goto(lastVisitedUrl, { waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {});
            await refreshLoginStatus();
        } else {
            loginStatus = 'লগইন আছে ✅';
        }
    } catch (err) {
        addLog(`Keep-Alive সতর্কতা: ${err.message}`);
        // সেশন বন্ধ হয়ে গেলে শুধু লগ নয় — ব্রাউজার রিসেট করে আবার চালু করো,
        // নাহলে ৫ মিনিটের রিফ্রেশও মরা পেজেই চেষ্টা করতে থাকবে
        if (/Session closed|Target closed|Protocol error|disconnected/i.test(err.message)) {
            if (browser) await browser.close().catch(() => {});
            browser = null;
            page = null;
            await initBrowser();
        }
    }
}, 2 * 60 * 1000);

// প্রতি ৫ মিনিট পর পর লাস্ট ভিজিট করা লিংকে ঢোকা (5 * 60 * 1000 ms)
// পেজ লোড ৫ মিনিটের বেশি নিলে পরের রিফ্রেশ আগেরটার উপর উঠবে না — গার্ড।
let refreshing = false;
setInterval(async () => {
    if (refreshing) return;
    refreshing = true;
    try {
        addLog('৫ মিনিট পূর্ণ হয়েছে — লাস্ট Messenger লিংক রিফ্রেশ করা হচ্ছে...');
        await visitUrl(lastVisitedUrl);
    } finally {
        refreshing = false;
    }
}, 5 * 60 * 1000);

// ওয়েব ড্যাশবোর্ড
app.get('/', (req, res) => {
    const hasSession = fs.existsSync(SESSION_DIR);
    const cookieSrc = (process.env.MESSENGER_COOKIES || '').trim() ? 'Render env ✅'
        : fs.existsSync(COOKIES_FILE) ? 'cookies.json ✅' : 'নেই ❌';
    const loginSrc = (process.env.MESSENGER_EMAIL || '').trim() ? 'Render env ✅'
        : fs.existsSync(LOGIN_FILE) ? 'login.json ✅' : 'নেই ❌';
    res.send(`
    <!DOCTYPE html>
    <html lang="bn">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Messenger Online Keeper</title>
        <style>
            body { font-family: sans-serif; background: #0b1120; color: #f8fafc; padding: 20px; max-width: 720px; margin: auto; }
            .card { background: #1e293b; padding: 18px; border-radius: 12px; margin-bottom: 16px; border: 1px solid #334155; }
            .badge { background: #065f46; color: #6ee7b7; padding: 4px 10px; border-radius: 6px; font-weight: bold; }
            input, textarea { width: 100%; padding: 10px; border-radius: 6px; border: 1px solid #475569; background: #0f172a; color: #fff; margin: 10px 0; box-sizing: border-box; }
            textarea { min-height: 120px; font-family: monospace; font-size: 12px; }
            button { padding: 10px 16px; border: none; border-radius: 6px; cursor: pointer; font-weight: bold; margin-right: 8px; margin-top: 4px; }
            .btn-go { background: #0084ff; color: white; }
            .btn-refresh { background: #059669; color: white; }
            .btn-del { background: #dc2626; color: white; }
            .log-box { background: #020617; padding: 12px; border-radius: 6px; font-family: monospace; font-size: 13px; max-height: 280px; overflow-y: auto; }
            .shot { max-width: 100%; border-radius: 8px; border: 1px solid #334155; }
        </style>
    </head>
    <body>
        <h2>🟢 Messenger Online Keeper</h2>

        <div class="card">
            <p><strong>লগইন:</strong> ${loginStatus}</p>
            <p><strong>কুকি:</strong> ${cookieSrc}</p>
            <p><strong>কুকির অবস্থা:</strong> ${lastCookieResult}</p>
            <p><strong>ইমেইল+পাসওয়ার্ড:</strong> ${loginSrc}</p>
            <p><strong>Saved Session:</strong> ${hasSession ? 'Saved & Active ✅' : 'Not Saved ❌'}</p>
            <p><strong>Last Link:</strong> <a href="${lastVisitedUrl}" target="_blank" style="color:#38bdf8;">${lastVisitedUrl}</a></p>
            <p><strong>Last Refresh:</strong> ${lastRefreshTime} (প্রতি ৫ মিনিট পর পর)</p>
            <p><strong>Last Keep-Alive:</strong> ${lastKeepAliveTime} (প্রতি ২ মিনিট পর পর)</p>
            <p><a href="/screenshot" target="_blank" style="color:#38bdf8;">📸 এখনকার স্ক্রিনশট দেখো</a> — লগইন হয়েছে কি না, সবুজ ডট দেখাচ্ছে কি না, এখানেই দেখা যাবে।</p>
        </div>

        <div class="card">
            <h3>🍪 কুকি বসাও</h3>
            <p>Messenger-এ লগইন করা ব্রাউজার থেকে কুকি (JSON array) এখানে পেস্ট করো — সেভ হলে ব্রাউজার আবার চালু হয়ে কুকি দিয়ে ঢুকবে। কুকি-ই ভরসার পথ; পাসওয়ার্ডে অনেক সময় কোড চায়।</p>
            <form method="POST" action="/save-cookies">
                <textarea name="cookies" placeholder='[{"name":"c_user","value":"...","domain":".facebook.com","path":"/"}, ...]'></textarea>
                <button type="submit" class="btn-go">কুকি সেভ করো</button>
            </form>
            <form method="POST" action="/delete-cookies" style="display:inline;" onsubmit="return confirm('সেভ করা কুকি মুছে ফেলবে?');">
                <button type="submit" class="btn-del">কুকি মুছুন 🗑️</button>
            </form>
        </div>

        <div class="card">
            <form method="POST" action="/browse">
                <label><strong>Messenger / Chat লিংক দিন (লাস্ট লিংক হিসেবে সেভ হবে ও ৫ মিনিট পর পর ঢুকবে):</strong></label>
                <input type="url" name="url" placeholder="https://www.messenger.com/t/..." required value="${lastVisitedUrl}">
                <button type="submit" class="btn-go">লিংক সেট ও ব্রাউজ করুন</button>
            </form>

            <div style="margin-top: 12px;">
                <form method="POST" action="/refresh-now" style="display:inline;">
                    <button type="submit" class="btn-refresh">এখনই রিফ্রেশ করুন</button>
                </form>
                <form method="POST" action="/delete-session" style="display:inline;" onsubmit="return confirm('আপনি কি সেভ করা Messenger সেশন ডিলিট করতে চান?');">
                    <button type="submit" class="btn-del">সেশন ডিলিট করুন 🗑️</button>
                </form>
            </div>
        </div>

        <div class="card">
            <h3>Live Activity Logs</h3>
            <div class="log-box">
                ${logs.map(l => `<div>${l}</div>`).join('')}
            </div>
        </div>
    </body>
    </html>
    `);
});

// কুকি সেভ করা (প্যানেল থেকে পেস্ট)
app.post('/save-cookies', async (req, res) => {
    const raw = String(req.body.cookies || '').trim();
    if (!raw) return res.redirect('/');
    try {
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr) || !arr.length) throw new Error('খালি array');
        saveCookiesToFile(arr);
        addLog(`${arr.length}টি কুকি প্যানেল থেকে সেভ হয়েছে — ব্রাউজার আবার চালু হচ্ছে`);
        if (browser) await browser.close().catch(() => {});
        browser = null;
        page = null;
        await initBrowser();
    } catch (e) {
        addLog(`কুকি সেভ হয়নি — JSON array ঠিক আছে কি না দেখো: ${e.message}`);
    }
    res.redirect('/');
});

// কুকি মুছুন
app.post('/delete-cookies', async (req, res) => {
    if (fs.existsSync(COOKIES_FILE)) fs.rmSync(COOKIES_FILE, { force: true });
    cookiesPresent = false;
    addLog('cookies.json মোছা হয়েছে (Render env-এর কুকি থাকলে সেটা আলাদা করে মুছতে হবে)');
    res.redirect('/');
});

// এখনকার স্ক্রিনশট — লগইন হয়েছে কি না দেখার জন্য
app.get('/screenshot', async (req, res) => {
    if (!page) return res.status(503).send('ব্রাউজার চালু নেই — একটু পরে আবার দেখো');
    try {
        const shot = await page.screenshot({ type: 'png' });
        res.set('Content-Type', 'image/png');
        // puppeteer 23 screenshot() Uint8Array দেয় — Buffer না বানালে
        // Express সেটাকে JSON object হিসেবে পাঠায়, ছবি আসে না
        res.send(Buffer.from(shot));
    } catch (e) {
        res.status(500).send(`স্ক্রিনশট হয়নি: ${e.message}`);
    }
});

// নতুন লিংক সেট করা
app.post('/browse', async (req, res) => {
    const { url } = req.body;
    if (url) {
        await visitUrl(url);
    }
    res.redirect('/');
});

// এখনই রিফ্রেশ করা
app.post('/refresh-now', async (req, res) => {
    await visitUrl(lastVisitedUrl);
    res.redirect('/');
});

// সেশন ডিলিট করা
app.post('/delete-session', async (req, res) => {
    addLog('সেশন ডিলিট করা হচ্ছে...');
    if (browser) {
        await browser.close().catch(() => {});
        browser = null;
        page = null;
    }
    if (fs.existsSync(SESSION_DIR)) {
        fs.rmSync(SESSION_DIR, { recursive: true, force: true });
    }
    addLog('সেশন ডিলিট সম্পন্ন! নতুন করে ব্রাউজার চালু হচ্ছে...');
    await initBrowser();
    res.redirect('/');
});

// Cron / Ping এন্ডপয়েন্ট
app.get('/ping', (req, res) => {
    res.json({
        status: 'online',
        loggedIn: loginStatus,
        cookiesPresent,
        cookieStatus: lastCookieResult,
        desktopSite: true,
        lastVisitedUrl,
        lastRefreshTime,
        lastKeepAliveTime
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    addLog(`সার্ভার চালু হয়েছে পোর্ট ${PORT}-এ`);
    // await নয় — ব্রাউজার ব্যর্থ হলেও সার্ভার চালু থাকবে, initBrowser নিজে retry করবে
    initBrowser().catch(err => addLog(`ব্রাউজার চালু হয়নি: ${err.message}`));
});
