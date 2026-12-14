const express = require('express');
const QRCode = require('qrcode');
const fs = require('fs');
const pdfParse = require('pdf-parse');

process.on('uncaughtException', (err) => {
    console.error('⚠️ Uncaught Exception:', err?.message || err);
});
process.on('unhandledRejection', (err) => {
    console.error('⚠️ Unhandled Rejection:', err?.message || err);
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let makeWASocket, useMultiFileAuthState, fetchLatestWaWebVersion, Browsers, DisconnectReason, downloadMediaMessage;
async function loadBaileys() {
    if (makeWASocket) return;
    const b = await import('baileys');
    makeWASocket = typeof b.makeWASocket === 'function'
        ? b.makeWASocket
        : (typeof b.default === 'function' ? b.default : b.default?.default);
    useMultiFileAuthState = b.useMultiFileAuthState;
    fetchLatestWaWebVersion = b.fetchLatestWaWebVersion;
    Browsers = b.Browsers;
    DisconnectReason = b.DisconnectReason;
    downloadMediaMessage = b.downloadMediaMessage;
}

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

let sock = null;
let isWaConnected = false;
let isConnecting = false;
let lastCloseReason = 'initializing';
let reconnectTimer = null;
let discoveredChannels = new Map();

// ==================== কনফিগারেশন (01540503092 ফিক্সড) ====================
const FIXED_PHONE = "8801540503092";
const ADMIN_NUMBER = `${FIXED_PHONE}@s.whatsapp.net`;

const API_KEYS = process.env.API_KEYS
    ? process.env.API_KEYS.split(',').map(k => k.trim()).filter(Boolean)
    : [];

const DEFAULT_MODELS = "qwen3.5,glm-5.3-flash,gemma4:31b,gpt-oss:120b,gpt-oss:20b,nemotron-3-super,deepseek-v4-flash";
const MODELS = (process.env.LLM_MODELS || process.env.LLM_MODEL || DEFAULT_MODELS)
    .split(',')
    .map(m => m.trim())
    .filter(Boolean);

const LLM_API_URL = process.env.LLM_API_URL || "https://ollama.com/v1/chat/completions";

const pausedUsers = new Map();
const botSentMessageIds = new Set();

const KNOWN_INVITES = [
    "0029VbCsrU6IHphJ1G2Ctv0X",
    "0029VbDN5b3CsU9XlRYVRq0s",
    "0029VbDIfE217EmxC6bLbb3A"
];

// ==================== মাস্টার অন/অফ সুইচ (bot_status.json) ====================
const BOT_STATUS_FILE = './bot_status.json';

function isBotGloballyActive() {
    if (!fs.existsSync(BOT_STATUS_FILE)) return true;
    try {
        const data = JSON.parse(fs.readFileSync(BOT_STATUS_FILE, 'utf-8'));
        return data.active !== false;
    } catch (e) {
        return true;
    }
}

function setGlobalBotStatus(status) {
    try {
        fs.writeFileSync(BOT_STATUS_FILE, JSON.stringify({ active: status, time: Date.now() }, null, 2));
    } catch (e) {}
}

// ==================== ChatFilter.json ====================
const CHAT_FILTER_FILE = './ChatFilter.json';

function getStoppedUsersList() {
    if (!fs.existsSync(CHAT_FILTER_FILE)) return new Set();
    try {
        const raw = fs.readFileSync(CHAT_FILTER_FILE, 'utf-8');
        const data = JSON.parse(raw);
        return new Set(Array.isArray(data) ? data : []);
    } catch (e) {
        return new Set();
    }
}

function addStoppedUser(jid) {
    const list = getStoppedUsersList();
    list.add(jid);
    try {
        fs.writeFileSync(CHAT_FILTER_FILE, JSON.stringify(Array.from(list), null, 2));
    } catch (e) {}
}

function isChatFiltered(jid) {
    const list = getStoppedUsersList();
    return list.has(jid);
}

// ==================== টেক্সট ফাইল থেকে মেসেজ পড়া ====================
function getFileContent(fileName, defaultText) {
    const path = `./${fileName}`;
    if (fs.existsSync(path)) {
        try {
            const content = fs.readFileSync(path, 'utf-8').trim();
            if (content.length > 0) return content;
        } catch (e) {}
    }
    return defaultText;
}

// ==================== সার্কুলার স্ক্র্যাপার ও রিয়েল-টাইম সার্চ ====================
const JOB_SITES = [
    "https://bdgovtjob.net/wp-json/wp/v2/posts",
    "https://bdgovtnotice.com/wp-json/wp/v2/posts",
    "https://projobsbd.com/wp-json/wp/v2/posts"
];

function cleanHTML(html) {
    return html.replace(/<[^>]*>?/gm, '').replace(/\n\s*\n/g, '\n').trim();
}

async function fetchLastTwoMonthsJobs() {
    console.log("🔄 সার্কুলার স্ক্র্যাপিং শুরু হচ্ছে...");
    const twoMonthsAgo = new Date();
    twoMonthsAgo.setDate(twoMonthsAgo.getDate() - 60);

    let allJobs = [];
    for (const site of JOB_SITES) {
        let page = 1;
        let keepFetching = true;
        while (keepFetching && page <= 3) {
            try {
                const res = await fetch(`${site}?per_page=15&page=${page}`, { signal: AbortSignal.timeout(8000) });
                if (!res.ok) break;
                const posts = await res.json();
                if (!Array.isArray(posts) || posts.length === 0) break;

                for (const post of posts) {
                    const postDate = new Date(post.date);
                    if (postDate < twoMonthsAgo) {
                        keepFetching = false;
                        break;
                    }
                    allJobs.push({
                        title: post.title?.rendered || '',
                        date: String(post.date || '').split('T')[0],
                        details: cleanHTML(post.content?.rendered || post.excerpt?.rendered || "").slice(0, 1000),
                        link: post.link || ''
                    });
                }
                page++;
            } catch (err) {
                break;
            }
        }
    }
    try {
        fs.writeFileSync('./jobs.json', JSON.stringify(allJobs, null, 2));
        console.log(`✅ ${allJobs.length} টি চলতি সার্কুলার লোড হয়েছে!`);
    } catch (e) {}
}

async function searchJobOnline(userMessage) {
    const cleanQuery = userMessage
        .replace(/(আবেদন|কিভাবে|করব|করতে|চাই|চাকরি|নিয়োগ|সার্কুলার|সম্পর্কে|জানতে|ভাই|বট|হবে|কি|আছে|তথ্য|প্লিজ)/gi, '')
        .trim();

    if (cleanQuery.length < 3) return null;

    if (fs.existsSync('./jobs.json')) {
        try {
            const jobs = JSON.parse(fs.readFileSync('./jobs.json', 'utf-8'));
            for (const job of jobs) {
                if (job.title.toLowerCase().includes(cleanQuery.toLowerCase())) {
                    return `বিজ্ঞপ্তি: ${job.title}\nবিস্তারিত: ${job.details}`;
                }
            }
        } catch (e) {}
    }

    const encoded = encodeURIComponent(cleanQuery);
    for (const site of JOB_SITES) {
        try {
            const res = await fetch(`${site}?search=${encoded}&per_page=1`, { signal: AbortSignal.timeout(3000) });
            if (res.ok) {
                const posts = await res.json();
                if (posts && posts.length > 0) {
                    const p = posts[0];
                    const fullText = cleanHTML(p.content?.rendered || p.excerpt?.rendered || "");
                    return `বিজ্ঞপ্তি: ${p.title.rendered}\nনিয়মাবলী: ${fullText.slice(0, 1500)}`;
                }
            }
        } catch (err) {}
    }
    return null;
}

// ==================== এআই ক্লাসিফায়ার ====================
async function classifyJobMethod(articleText, base64Image = null) {
    const systemPrompt = `
You are a strict job application method classifier.
Read the job circular and classify the application method into EXACTLY ONE category:
1. ONLINE (If applied via website, online portal, or teletalk online form)
2. FORM (If applied by sending physical form/documents via POST OFFICE / ডাকযোগে / কুরিয়ার)
3. WALKIN (If walk-in interview, or must physically visit office for interview/document submission on specified dates)
4. BSL (If it is from BOESL / বোয়েসেল for overseas employment)

CRITICAL RULE:
Respond with ONLY ONE WORD: ONLINE, FORM, WALKIN, or BSL.
`;

    let userContent;
    if (base64Image) {
        userContent = [
            { type: "text", text: "Classify this job circular: ONLINE, FORM, WALKIN, or BSL?" },
            { type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64Image}` } }
        ];
    } else {
        userContent = `Job Circular Content:\n${articleText}`;
    }

    for (let k = 0; k < API_KEYS.length; k++) {
        const currentKey = API_KEYS[k];
        for (let m = 0; m < MODELS.length; m++) {
            const currentModel = MODELS[m];
            try {
                const res = await fetch(LLM_API_URL, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "Authorization": `Bearer ${currentKey}`
                    },
                    body: JSON.stringify({
                        model: currentModel,
                        messages: [
                            { role: "system", content: systemPrompt },
                            { role: "user", content: userContent }
                        ],
                        temperature: 0.0
                    })
                });

                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const data = await res.json();
                let result = data.choices?.[0]?.message?.content?.trim().toUpperCase() || "";
                result = result.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

                if (result.includes("WALKIN") || result.includes("WALK-IN")) return "WALKIN";
                if (result.includes("FORM") || result.includes("POST") || result.includes("DAK")) return "FORM";
                if (result.includes("BSL") || result.includes("BOESL")) return "BSL";
                if (result.includes("ONLINE")) return "ONLINE";
            } catch (err) {}
        }
    }
    return "ONLINE";
}

// ==================== হোয়াটসঅ্যাপ কানেকশন ও হ্যান্ডলার ====================
async function syncKnownChannels() {
    if (!sock || !isWaConnected) return;
    for (const code of KNOWN_INVITES) {
        try {
            const meta = await sock.newsletterMetadata('invite', code);
            if (meta && meta.id) {
                discoveredChannels.set(meta.id, meta.name || code);
                discoveredChannels.set(code, meta.id);
            }
        } catch (err) {}
    }
}

function scheduleReconnect(ms = 4000) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectToWhatsApp();
    }, ms);
}

async function waitForConnection(timeoutMs = 25000) {
    const start = Date.now();
    if (!isWaConnected && !isConnecting && !reconnectTimer) {
        connectToWhatsApp();
    }
    while (Date.now() - start < timeoutMs) {
        if (sock && isWaConnected) return true;
        if (app.locals.qr) return false;
        await sleep(500);
    }
    return Boolean(sock && isWaConnected);
}

async function waitForPairingReady(timeoutMs = 10000) {
    const start = Date.now();
    if (!sock && !isConnecting && !reconnectTimer) {
        connectToWhatsApp();
    }
    while (Date.now() - start < timeoutMs) {
        if (isWaConnected) return true;
        if (sock && app.locals.qr) return true;
        await sleep(400);
    }
    return Boolean(sock);
}

async function connectToWhatsApp() {
    if (isConnecting) return;
    isConnecting = true;
    try {
        await loadBaileys();
        const { state, saveCreds } = await useMultiFileAuthState('baileys_auth');
        let version;
        try {
            const latest = await fetchLatestWaWebVersion();
            version = latest?.version;
        } catch (e) {
            console.log('⚠️ fetchLatestWaWebVersion failed:', e?.message || e);
        }

        const prevSock = sock;
        if (prevSock) {
            sock = null;
            try { prevSock.ws?.close(); } catch (e) {}
        }

        const socketOpts = {
            auth: state,
            browser: Browsers ? Browsers.ubuntu('Chrome') : ['Ubuntu', 'Chrome', '22.04.4'],
            printQRInTerminal: false,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 25000,
            syncFullHistory: false,
            markOnlineOnConnect: false
        };
        if (version) socketOpts.version = version;

        const mySock = makeWASocket(socketOpts);
        sock = mySock;

        mySock.ev.on('creds.update', saveCreds);

        mySock.ev.on('call', async (calls) => {
            if (sock !== mySock || !isBotGloballyActive() || !isWaConnected) return;

            for (const call of calls) {
                if (call.status === 'offer') {
                    const callerJid = call.from;
                    if (isChatFiltered(callerJid)) continue;

                    try {
                        await mySock.sendPresenceUpdate('composing', callerJid);
                        await sleep(1500);
                    } catch (e) {}
                    const sentMsg = await mySock.sendMessage(callerJid, {
                        text: "দয়া করে কল না দিয়ে আপনার বিষয়টি মেসেজে লিখে জানান ভাই, আমরা মেসেজেই সাহায্য করব।"
                    });
                    if (sentMsg?.key?.id) botSentMessageIds.add(sentMsg.key.id);
                }
            }
        });

        mySock.ev.on('messages.upsert', async (m) => {
            if (sock !== mySock || !m || !m.messages || m.type !== 'notify') return;

            for (const msg of m.messages) {
                const jid = msg.key?.remoteJid;
                const msgId = msg.key?.id;
                if (!jid) continue;

                const timestamp = (msg.messageTimestamp?.low || msg.messageTimestamp || 0) * 1000;
                if (timestamp && (Date.now() - timestamp > 60000)) continue;

                if (jid.endsWith('@newsletter') || jid.startsWith('120363')) {
                    discoveredChannels.set(jid, jid);
                    continue;
                }
                if (jid.endsWith('@g.us') || jid === 'status@broadcast') continue;

                if (botSentMessageIds.has(msgId)) {
                    botSentMessageIds.delete(msgId);
                    continue;
                }

                const text = (msg.message?.conversation || msg.message?.extendedTextMessage?.text || msg.message?.imageMessage?.caption || msg.message?.documentMessage?.caption || "").trim();

                if (msg.key.fromMe) {
                    const cleanCmd = text.toLowerCase();
                    if (cleanCmd === "#off") { setGlobalBotStatus(false); return; }
                    if (cleanCmd === "#on") { setGlobalBotStatus(true); return; }
                    if (cleanCmd === "#stop") { addStoppedUser(jid); pausedUsers.set(jid, Infinity); return; }
                    pausedUsers.set(jid, Date.now() + 30 * 60 * 1000);
                    continue;
                }

                if (!isBotGloballyActive()) continue;
                if (isChatFiltered(jid)) continue;

                if (pausedUsers.has(jid)) {
                    if (Date.now() < pausedUsers.get(jid)) continue;
                    pausedUsers.delete(jid);
                }

                let base64Image = null;
                let extractedPdfText = "";

                if (msg.message?.imageMessage) {
                    try {
                        const buffer = await downloadMediaMessage(msg, 'buffer', {});
                        base64Image = buffer.toString('base64');
                    } catch (e) {}
                }

                if (msg.message?.documentMessage && msg.message.documentMessage.mimetype === 'application/pdf') {
                    try {
                        const buffer = await downloadMediaMessage(msg, 'buffer', {});
                        const pdfData = await pdfParse(buffer);
                        extractedPdfText = pdfData.text.slice(0, 2000);
                    } catch (e) {}
                }

                if (!text && !base64Image && !extractedPdfText) continue;

                const isActualJobInquiry = /(চাকরি|নিয়োগ|নিয়োগ|সার্কুলার|আবেদন|বিজ্ঞপ্তি|ভ্যাকেন্সি|জব|পদ|বোয়েসেল|বোয়েসেল|boesl|apply|circular|job|vacancy|post)/i.test(text) || base64Image !== null || extractedPdfText.length > 0;

                if (!isActualJobInquiry) {
                    let greetingReply = "";

                    if (/সালাম|আসসালামু|assalam|salam|slm/i.test(text)) {
                        greetingReply = "ওয়ালাইকুম আসসালাম।";
                    } else if (/কি খবর|ki khobor|ki obostha|কি অবস্থা/i.test(text)) {
                        greetingReply = "আলহামদুলিল্লাহ ভালো ভাই, আপনার কি খবর? কোনো চাকরির বিষয়ে সাহায্য লাগলে বলুন।";
                    } else if (/কেমন আছেন|kemon asen|kmn asen|ভালো আছেন/i.test(text)) {
                        greetingReply = "আলহামদুলিল্লাহ, ভালো আছি।";
                    } else if (/^(হাই|হ্যালো|hello|hi|hlw|helo|ভাই|vai|bhai|ভাইয়া)[\s!?.]*$/i.test(text)) {
                        greetingReply = "জি ভাই, বলুন কীভাবে সাহায্য করতে পারি?";
                    } else {
                        greetingReply = "জি ভাই, কোনো চাকরির আবেদন বা সার্কুলার নিয়ে সাহায্য লাগলে জানান।";
                    }

                    try { await mySock.sendPresenceUpdate('composing', jid); } catch (e) {}
                    await sleep(1500);
                    const sent = await mySock.sendMessage(jid, { text: greetingReply });
                    if (sent?.key?.id) botSentMessageIds.add(sent.key.id);
                    try { await mySock.sendPresenceUpdate('paused', jid); } catch (e) {}
                    continue;
                }

                try { await mySock.sendPresenceUpdate('composing', jid); } catch (e) {}

                let methodCategory = "ONLINE";

                if (/বোয়েসেল|বোয়েসেল|boesl/i.test(text)) {
                    methodCategory = "BSL";
                } else if (base64Image || extractedPdfText) {
                    methodCategory = await classifyJobMethod(extractedPdfText, base64Image);
                } else {
                    const article = await searchJobOnline(text);
                    if (article) {
                        methodCategory = await classifyJobMethod(article, null);
                    } else {
                        methodCategory = await classifyJobMethod(text, null);
                    }
                }

                let finalReply = "";
                if (methodCategory === "WALKIN") {
                    finalReply = getFileContent("walkin.txt", "এটি সরাসরি অফিসে গিয়ে ইন্টারভিউ দিতে হবে বা কাগজপত্র জমা দিতে হবে। অনলাইনে আবেদন করা যাবে না।");
                } else if (methodCategory === "FORM") {
                    finalReply = getFileContent("form.txt", "এটি ডাকযোগে বা কুরিয়ারে আবেদন ফরম পাঠাতে হবে। অনলাইনে আবেদন করা যাবে না।");
                } else if (methodCategory === "BSL") {
                    finalReply = getFileContent("bsl.txt", "বোয়েসেলের এই নিয়োগে তাদের নিয়ম অনুযায়ী আবেদন সম্পন্ন করতে হবে।");
                } else {
                    finalReply = getFileContent("online.txt", "হ্যাঁ ভাই, এটা আমরা অনলাইনে আবেদন করে দিতে পারব। আপনার প্রয়োজনীয় কাগজপত্র পাঠিয়ে দিন।");
                }

                await sleep(2000);

                const sent = await mySock.sendMessage(jid, { text: finalReply });
                if (sent?.key?.id) botSentMessageIds.add(sent.key.id);
                try { await mySock.sendPresenceUpdate('paused', jid); } catch (e) {}

                addStoppedUser(jid);
                pausedUsers.set(jid, Infinity);
                console.log(`✅ [ডেলিভারি সম্পন্ন] ${jid} কে ${methodCategory} পাঠানো হয়েছে এবং লক করা হয়েছে।`);
            }
        });

        mySock.ev.on('connection.update', (update) => {
            if (sock !== mySock) return;
            const { connection, qr, lastDisconnect } = update;
            if (qr) {
                app.locals.qr = qr;
                isWaConnected = false;
                isConnecting = false;
                lastCloseReason = 'waiting_for_qr_scan';
                console.log('📱 New QR Code generated. Open /qr to scan.');
            }

            if (connection === 'close') {
                isWaConnected = false;
                isConnecting = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const errMsg = lastDisconnect?.error?.message || 'unknown';
                lastCloseReason = `${statusCode || 'err'}: ${errMsg}`;
                console.log(`❌ WhatsApp Connection Closed -> ${lastCloseReason}`);

                if (statusCode === DisconnectReason?.loggedOut || statusCode === 401 || statusCode === 405) {
                    console.log('🧹 Clearing invalid baileys_auth session...');
                    if (fs.existsSync('baileys_auth')) {
                        fs.rmSync('baileys_auth', { recursive: true, force: true });
                    }
                    app.locals.qr = null;
                }
                scheduleReconnect(4000);
            } else if (connection === 'open') {
                isWaConnected = true;
                isConnecting = false;
                app.locals.qr = null;
                lastCloseReason = 'connected';
                console.log('✅ WhatsApp Connected Successfully!');
                setTimeout(() => { syncKnownChannels(); }, 3000);
            }
        });
    } catch (err) {
        isWaConnected = false;
        isConnecting = false;
        lastCloseReason = err?.message || 'connect_error';
        console.log('❌ connectToWhatsApp error:', lastCloseReason);
        scheduleReconnect(5000);
    }
}

// ==================== রুট, স্ট্যাটাস, পেয়ারিং ও চ্যানেল API ====================
app.get('/', (req, res) => {
    res.json({ ok: true, connected: isWaConnected, phone: FIXED_PHONE, lastCloseReason });
});

app.get('/status', (req, res) => {
    res.json({
        connected: isWaConnected,
        connecting: isConnecting,
        hasQr: Boolean(app.locals.qr),
        phone: FIXED_PHONE,
        lastCloseReason,
        channels: discoveredChannels.size
    });
});

app.get('/pair', async (req, res) => {
    try {
        let phone = (req.query.phone || FIXED_PHONE).replace(/[^0-9]/g, '');
        if (phone.startsWith('01') && phone.length === 11) {
            phone = '88' + phone;
        }
        if (!phone || phone.length < 10) {
            phone = FIXED_PHONE;
        }

        if (isWaConnected) {
            return res.send('<h2 style="font-family:sans-serif;text-align:center;color:green;">✅ WhatsApp is Already Connected!</h2>');
        }

        await waitForPairingReady(10000);
        if (!sock) {
            return res.send('<meta http-equiv="refresh" content="2"><h3 style="text-align:center;">Socket initializing... অপেক্ষা করুন।</h3>');
        }

        if (sock.authState?.creds?.registered) {
            return res.send('<h3 style="font-family:sans-serif;text-align:center;">আগের অসম্পূর্ণ সেশন পাওয়া গেছে। <a href="/reset">এখানে ক্লিক করে Reset (/reset)</a> করে আবার /pair খুলুন।</h3>');
        }

        const code = await sock.requestPairingCode(phone);

        res.send(`
            <div style="font-family:sans-serif;text-align:center;padding:40px;">
                <h2>ক্যামেরা ছাড়া লিংক করার পেয়ারিং কোড:</h2>
                <p style="color:#374151;font-size:18px;">Number: <b>+${phone}</b></p>
                <div style="background:#25D366;color:white;display:inline-block;padding:15px 30px;border-radius:12px;font-size:36px;letter-spacing:6px;font-weight:bold;margin:20px 0;">
                    ${code}
                </div>
                <div style="font-size:16px;line-height:1.8;max-width:520px;margin:auto;text-align:left;background:#f9f9f9;padding:20px;border-radius:10px;border:1px solid #ddd;">
                    <b>ফোনে যেভাবে কোডটি বসাবেন:</b><br>
                    ১. WhatsApp খুলুন ➡️ ৩ ডট মেনু (বা Settings)।<br>
                    ২. <b>Linked devices</b> ➡️ <b>Link a device</b> এ চাপুন।<br>
                    ৩. একদম নিচে <b>"Link with phone number instead"</b> (বা নম্বর দিয়ে লিংক করুন)-এ চাপুন।<br>
                    ৪. উপরের এই ৮ অক্ষরের কোডটি ২০ সেকেন্ডের মধ্যে বসিয়ে দিন।<br><br>
                    <i>সমস্যা হলে <a href="/reset">Reset (/reset)</a> দিয়ে নতুন কোড নিন অথবা <a href="/qr">QR স্ক্যান (/qr)</a> করুন।</i>
                </div>
            </div>
        `);
    } catch (err) {
        res.send('<h3>Pairing Code Error: ' + err.message + ' — <a href="/reset">সেশন রিসেট (/reset) করুন</a></h3>');
    }
});

app.get('/reset', (req, res) => {
    try {
        isWaConnected = false;
        isConnecting = false;
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        const prevSock = sock;
        sock = null;
        if (prevSock) {
            try { prevSock.ws?.close(); } catch (e) {}
        }
        if (fs.existsSync('baileys_auth')) {
            fs.rmSync('baileys_auth', { recursive: true, force: true });
        }
        app.locals.qr = null;
        lastCloseReason = 'manual_reset';
        connectToWhatsApp();
        res.send('<h2 style="font-family:sans-serif;text-align:center;color:blue;">🔄 সেশন রিসেট হয়েছে! ৪ সেকেন্ড পর <a href="/qr">QR স্ক্যান করুন</a> অথবা <a href="/pair">কোড দিয়ে লিংক করুন</a>।</h2>');
    } catch (e) {
        res.send('Reset error: ' + e.message);
    }
});

app.get('/qr', async (req, res) => {
    if (isWaConnected) {
        return res.send('<h2 style="font-family:sans-serif;text-align:center;color:green;">✅ WhatsApp is Already Connected!</h2>');
    }
    if (app.locals.qr) {
        const qrImage = await QRCode.toDataURL(app.locals.qr);
        return res.send(`<h2 style="font-family:sans-serif;text-align:center;">Scan with WhatsApp:</h2><div style="text-align:center;"><img src="${qrImage}"/></div><p style="text-align:center;"><a href="/pair">ক্যামেরা ছাড়া কোড (+${FIXED_PHONE}) দিয়ে লিংক করতে চাইলে এখানে ক্লিক করুন</a></p>`);
    }
    return res.send(`<meta http-equiv="refresh" content="3"><h2 style="font-family:sans-serif;text-align:center;color:#d97706;">⏳ WhatsApp সংযুক্ত হচ্ছে... (Status: ${lastCloseReason})</h2><p style="text-align:center;">কয়েক সেকেন্ড অপেক্ষা করুন অথবা <a href="/reset">সেশন রিসেট (/reset) করুন</a></p>`);
});

async function getJidFromInvite(code) {
    try {
        let clean = String(code || '').replace('https://whatsapp.com/channel/', '').replace('@newsletter', '').trim();
        if (clean.startsWith('120363')) return clean.endsWith('@newsletter') ? clean : `${clean}@newsletter`;
        if (discoveredChannels.has(clean)) return discoveredChannels.get(clean);

        try {
            const res = await sock.newsletterMetadata('invite', clean);
            if (res && res.id) {
                discoveredChannels.set(res.id, res.name || res.id);
                discoveredChannels.set(clean, res.id);
                return res.id;
            }
        } catch (err) {}

        if (discoveredChannels.size > 0) {
            const keys = Array.from(discoveredChannels.keys()).filter(k => k.startsWith('120363'));
            if (keys.length > 0) return keys[0];
        }
    } catch (err) {}
    return null;
}

app.post('/send', async (req, res) => {
    try {
        const { channel_id, text, images } = req.body;
        const ready = await waitForConnection(25000);
        if (!ready || !sock || !isWaConnected) {
            return res.status(503).json({
                status: 'error',
                error: `WhatsApp socket not connected (${lastCloseReason}). Please scan /qr or /pair.`
            });
        }

        let targetJid = await getJidFromInvite(channel_id);
        if (!targetJid) return res.status(400).json({ status: 'error', error: 'Could not resolve JID' });

        if (images && Array.isArray(images) && images.length > 0) {
            const mainBuffer = Buffer.from(images[0], 'base64');
            await sock.sendMessage(targetJid, { image: mainBuffer, caption: text });

            for (let i = 1; i < images.length; i++) {
                await sleep(1200);
                const buffer = Buffer.from(images[i], 'base64');
                await sock.sendMessage(targetJid, { image: buffer });
            }
        } else {
            await sock.sendMessage(targetJid, { text: text });
        }

        res.json({ status: 'success', message: 'Posted to channel successfully!', jid: targetJid });
    } catch (error) {
        const msg = error?.message || String(error);
        console.log('❌ /send error:', msg);
        if (msg.toLowerCase().includes('connection closed')) {
            isWaConnected = false;
            lastCloseReason = msg;
            scheduleReconnect(2000);
        }
        res.status(500).json({ status: 'error', error: msg });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
    connectToWhatsApp();
    setTimeout(() => { fetchLastTwoMonthsJobs().catch(() => {}); }, 15000);
    setInterval(() => { fetchLastTwoMonthsJobs().catch(() => {}); }, 12 * 60 * 60 * 1000);
});
