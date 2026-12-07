# 🟢 Messenger Online Keeper

Messenger সবসময় অনলাইন রাখে — W যেমন WhatsApp-এ presence পাঠায়,
এটা তেমনই Messenger ওয়েবে ডেস্কটপ ব্রাউজার খোলা রেখে প্রতি ২ মিনিটে
হালকা নাড়াচাড়া করে, ৩০ মিনিটে রিফ্রেশ করে। সবুজ Active ডট দেখাবে।

## লগইন — দুটো পথ (কুকি-ই ভরসা)

### ১. কুকি (সবচেয়ে ভালো)
- `cookies.json` — `cookies.example.json` দেখে বানাও, আসল মান বসাও।
  **আসল কুকি কখনো Git-এ যাবে না** — `.gitignore`-এ আছে।
- Render-এ চালাতে `MESSENGER_COOKIES` env var-এ পুরো JSON array বসাও
  (env var-ই Render-এর পথ; ফাইল শুধু লোকাল চালানোর জন্য)।
- প্যানেল থেকেও কুকি পেস্ট করা যায় (🍪 কুকি বসাও) — সেভ হলে ব্রাউজার
  আবার চালু হয়ে কুকি দিয়ে ঢুকবে।
- কুকি পাবার উপায়: লগইন করা ব্রাউজারে Cookie-Editor এক্সটেনশন দিয়ে
  facebook.com-এর কুকি Export করো। Android-এ Chrome-এ এক্সটেনশন চলে
  না — Yandex Browser (Play Store) নামাও, Chrome Web Store থেকে
  Cookie-Editor যোগ করো, তারপর facebook.com খুলে Export করো।
  (Kiwi Browser আর নেই — ২০২৫-এ বন্ধ হয়ে গেছে, নামিও না।)
  দরকারি কুকি: `c_user`, `xs`, `sb`, `datr`।

### ২. ইমেইল + পাসওয়ার্ড (ব্যাকআপ)
- `login.json` — `login.example.json` দেখে বানাও। আসল পাসওয়ার্ড
  কখনো Git-এ যাবে না — `.gitignore`-এ আছে।
- Render-এ চালাতে `MESSENGER_EMAIL` + `MESSENGER_PASSWORD` env var বসাও।
- ⚠️ সতর্কতা: Facebook Render-এর IP থেকে পাসওয়ার্ড লগইনে অনেক সময়
  কোড (checkpoint) চায় — কোড ছাড়া বট আটকে যাবে, লগইন হবে না।
  বারবার চেষ্টা করলে অ্যাকাউন্ট লকও হতে পারে। তাই কুকি-ই ব্যবহার করো।

## চালু করার ধাপ

১. GitHub-এ খালি repo বানাও: `menerulislam39-tech/messenger-keeper`
২. এই কোড আপলোড করো
৩. Render-এ New → Blueprint → repo সিলেক্ট করো (render.yaml থেকে
   `messenger-keeper` সার্ভিস বানাবে)
৪. Render-এ সার্ভিসের Environment-এ বসাও:
   - `MESSENGER_COOKIES` — কুকির JSON array (সবচেয়ে ভালো), অথবা
   - `MESSENGER_EMAIL` + `MESSENGER_PASSWORD`
   (মানগুলো কাউকে দিও না, চ্যাটে পাঠিও না)
৫. প্যানেল খুলে দেখো: লগইন আছে কি না, আর 📸 স্ক্রিনশটে সবুজ ডট দেখা
   যাচ্ছে কি না। লগইন না থাকলে প্যানেলের 🍪 কুকি বসাও-তে পেস্ট করো।

## প্যানেল

- `/` — স্ট্যাটাস, কুকি পেস্ট, লিংক সেট, রিফ্রেশ, সেশন ডিলিট, লগ
- `/screenshot` — এখনকার স্ক্রিনশট (লগইন হয়েছে কি না দেখা যায়)
- `/ping` — JSON স্ট্যাটাস (Render health check)

## ফাইল

- `server.js` — Express + puppeteer-core + @sparticuz/chromium
- `cookies.example.json` / `login.example.json` — খালি ছক
- `package.json`, `render.yaml`, `.gitignore`
