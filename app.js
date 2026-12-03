// snowPact website
// Reads accelerometer data from the helmet sensor (USB or Bluetooth),
// shows the live force, and flags impacts that may cause a concussion.

// ---------- Settings (change these to match your testing) ----------
const WARN_G = 75;          // "Hard impact" starts here (from our design requirements)
const DANGER_G = 95;        // "Severe impact" starts here
const MIN_HIT_MS = 4;       // a hit has to last at least this long to count. Table taps last ~1 ms,
                            // real head impacts in a helmet last about 5-15 ms. Tune this with drop tests.
const IMPACT_END_MS = 150;  // an impact ends once force stays under WARN_G this long
const CHART_SECONDS = 10;   // how much history the chart shows
const STALE_MS = 3000;      // warn if no data arrives for this long
const BAUD_RATE = 115200;   // must match Serial.begin() in the Arduino code
const APP_VERSION = "10";    // shown at the bottom of the page, so you can tell when Vercel has updated

// Bluetooth: "Nordic UART" service, the same UUIDs used in snowpact_ble.ino
const BLE_SERVICE = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
const BLE_TX_CHAR = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";
const BLE_RX_CHAR = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";   // we write "sync" here

// ---------- Page elements ----------
const $ = (id) => document.getElementById(id);
const el = {
    btnUsb: $("btn-usb"), btnBle: $("btn-ble"), btnDemo: $("btn-demo"),
    btnDisconnect: $("btn-disconnect"), btnDismiss: $("btn-dismiss"), btnClear: $("btn-clear"),
    connStatus: $("conn-status"), browserNote: $("browser-note"),
    statusCard: $("status-card"), statusTitle: $("status-title"), statusText: $("status-text"),
    now: $("val-now"), peak: $("val-peak"), count: $("val-count"),
    x: $("val-x"), y: $("val-y"), z: $("val-z"),
    chart: $("chart"), lastMessage: $("last-message"),
    logEmpty: $("log-empty"), logTable: $("log-table"), logBody: $("log-body"),
};

document.querySelectorAll(".t-warn").forEach((s) => (s.textContent = WARN_G));
document.querySelectorAll(".t-danger").forEach((s) => (s.textContent = DANGER_G));
document.querySelectorAll(".app-version").forEach((s) => (s.textContent = APP_VERSION));

// ---------- State ----------
let connection = null;      // { type: "usb" | "ble" | "demo", close: async fn }
let samples = [];           // { t, g } for the chart
let latest = null;          // most recent { x, y, z, g }
let sessionPeak = 0;
let lastDataTime = 0;
let currentImpact = null;   // { start, peak, lastAbove } while an impact is happening
let activeAlert = null;     // the impact shown in the status card until dismissed
let impacts = loadImpacts();
// The helmet numbers every impact it saves. This is the highest number this
// page has already seen, so saved impacts aren't added twice.
let lastSeenId = loadLastSeenId();
// True once the helmet is sending its own record of hits. Then the helmet's
// record is used for the log instead of the page detecting impacts itself.
let helmetLogs = false;
let needsRedraw = true;

// ---------- Browser support ----------
const hasSerial = "serial" in navigator;
const hasBluetooth = "bluetooth" in navigator;
if (!hasSerial) el.btnUsb.disabled = true;
if (!hasBluetooth) el.btnBle.disabled = true;
// iPhones and iPads (including iPads that say they're a Mac)
const isApple = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
if (!hasSerial || !hasBluetooth) {
    el.browserNote.hidden = false;
    el.browserNote.textContent = (isApple && !hasBluetooth)
        ? "Safari and Chrome on iPhone can't connect to Bluetooth devices. " +
          "Get the free Bluefy app from the App Store and open this page in it."
        : (!hasSerial && !hasBluetooth)
            ? "This browser can't connect to the sensor. Use Chrome or Edge on a computer, or Chrome on Android."
            : !hasSerial
                ? (hasBluetooth ? "Connect with Bluetooth. USB only works on a computer." :
                   "USB doesn't work in this browser. Use Chrome or Edge.")
                : "Bluetooth doesn't work in this browser. Use Chrome or Edge.";
}


// ---------- Reading the sensor's text ----------
// The Arduino prints lines like:  "0.05  -0.10  0.98  total: 0.99"
// We pull the numbers out of each line. Any other line (like "*** IMPACT ***")
// is shown as a message from the sensor.
let textBuffer = "";

function handleText(chunk) {
    textBuffer += chunk;
    let newline;
    while ((newline = textBuffer.indexOf("\n")) >= 0) {
        const line = textBuffer.slice(0, newline).trim();
        textBuffer = textBuffer.slice(newline + 1);
        if (line) handleLine(line);
    }
    if (textBuffer.length > 1000) textBuffer = ""; // garbage protection
}

function handleLine(line) {
    const nums = line.match(/-?\d+(?:\.\d+)?/g);

    // Messages about impacts the helmet saved:
    //   "impact: 12"              the helmet just saved impact number 12 (we saw it live)
    //   "log: 13"                 the next number the helmet will use
    //   "saved: 12 120.5 8.2 300" a saved impact: number, peak g, length ms, seconds ago (-1 = unknown)
    if (line.startsWith("impact:") && nums && nums.length === 1) {
        markSeen(parseInt(nums[0], 10));
        return;
    }
    if (line.startsWith("log:") && nums && nums.length === 1) {
        helmetLogs = true;
        // If the helmet's count is lower than ours, its memory was wiped: start over.
        if (parseInt(nums[0], 10) - 1 < lastSeenId) { lastSeenId = 0; saveLastSeenId(); }
        return;
    }
    if (line.startsWith("saved:") && nums && nums.length === 4) {
        handleSaved(parseInt(nums[0], 10), parseFloat(nums[1]), parseFloat(nums[2]), parseInt(nums[3], 10));
        return;
    }
    if (!nums || nums.length < 3) {
        showSensorMessage(line);
        return;
    }
    // A good line has x, y, z and total. Newer sketches add the peak and
    // how long the longest hit lasted:
    //   "0.05  -0.10  0.98  total: 0.99  peak: 1.62  time: 0.00"
    // Anything else is a line that got cut off or mixed up.
    if (nums.length < 4 || nums.length > 6) return;
    if (nums.length >= 5 && !line.includes("peak")) return;
    if (nums.length === 6 && !line.includes("time")) return;
    const x = parseFloat(nums[0]);
    const y = parseFloat(nums[1]);
    const z = parseFloat(nums[2]);
    const g = parseFloat(nums[3]);
    const peak = nums.length >= 5 ? parseFloat(nums[4]) : g;
    const hitMs = nums.length === 6 ? parseFloat(nums[5]) : null;
    if (!isValidReading(x, y, z, g) || !(peak >= 0 && peak <= 700)) return;
    if (hitMs !== null && !(hitMs >= 0 && hitMs < 1000)) return;
    addSample(x, y, z, g, Math.max(peak, g), hitMs);
}

// Throws away garbled readings. The total has to match X, Y and Z,
// and nothing can be bigger than the sensor can measure (about 690 g total at +/- 400 g).
function isValidReading(x, y, z, g) {
    if ([x, y, z, g].some((v) => Number.isNaN(v) || Math.abs(v) > 700)) return false;
    const expected = Math.sqrt(x * x + y * y + z * z);
    return Math.abs(expected - g) <= 0.05 * expected + 0.1;
}

// Bluetooth readings come as one small packet of 2-byte numbers in hundredths:
//   13 bytes: 4, same as below but peak is in tenths of a g, so it isn't capped at 327.7 (current sketch)
//   13 bytes: 3, then X, Y, Z, total (averages), peak and hit length in ms   (earlier sketch)
//   11 bytes: 2, then X, Y, Z, total and peak                               (earlier sketch)
//    9 bytes: 1, then X, Y, Z and total                                     (earlier sketch)
// Anything else is text (a message, or an older sketch sending text lines).
const bleDecoder = new TextDecoder();

function handleBluetoothPacket(view) {
    const marker = view.byteLength > 0 ? view.getUint8(0) : 0;
    // 11 bytes: 5, then a saved impact: number, peak (tenths of a g),
    // length (hundredths of a ms), seconds ago (4 bytes, -1 = unknown)
    if (view.byteLength === 11 && marker === 5) {
        handleSaved(view.getUint16(1, true), view.getInt16(3, true) / 10,
            view.getInt16(5, true) / 100, view.getInt32(7, true));
        return;
    }
    if ((view.byteLength === 13 && (marker === 3 || marker === 4)) || (view.byteLength === 11 && marker === 2) ||
        (view.byteLength === 9 && marker === 1)) {
        const x = view.getInt16(1, true) / 100;
        const y = view.getInt16(3, true) / 100;
        const z = view.getInt16(5, true) / 100;
        const g = view.getInt16(7, true) / 100;
        const peak = marker === 4 ? view.getInt16(9, true) / 10
                   : marker >= 2 ? view.getInt16(9, true) / 100 : g;
        const hitMs = marker >= 3 ? view.getInt16(11, true) / 100 : null;
        if (isValidReading(x, y, z, g) && peak >= 0 && (hitMs === null || hitMs >= 0)) {
            addSample(x, y, z, g, Math.max(peak, g), hitMs);
        }
        return;
    }
    handleText(bleDecoder.decode(view));
}

function showSensorMessage(line) {
    el.lastMessage.hidden = false;
    el.lastMessage.textContent = "Sensor says: " + line;
}

// ---------- Processing samples ----------
// g is the steady (average) force, shown as "Right now".
// peak is the strongest single reading, used for the chart and for impacts,
// so a short hit is never averaged away.
// hitMs is how long the hit lasted (null if the sketch doesn't send it).
function addSample(x, y, z, g, peak = g, hitMs = null) {
    const t = performance.now();
    lastDataTime = t;
    latest = { x, y, z, g };
    samples.push({ t, g: peak });
    if (peak > sessionPeak) sessionPeak = peak;

    // Impact detection: start when force passes WARN_G, keep the highest value,
    // finish once force has stayed below WARN_G for IMPACT_END_MS.
    if (peak >= WARN_G) {
        if (!currentImpact) currentImpact = { start: Date.now(), peak, lastAbove: t, hitMs: null };
        currentImpact.peak = Math.max(currentImpact.peak, peak);
        currentImpact.lastAbove = t;
    }
    if (currentImpact && hitMs !== null) {
        currentImpact.hitMs = Math.max(currentImpact.hitMs || 0, hitMs);
    }
    needsRedraw = true;
}

function checkImpactFinished() {
    if (currentImpact && performance.now() - currentImpact.lastAbove > IMPACT_END_MS) {
        const hit = currentImpact;
        currentImpact = null;
        // The helmet keeps its own record and sends each hit, so don't log it twice.
        if (helmetLogs) return;
        const peakRounded = Math.round(hit.peak * 10) / 10;

        // Too short to be a head impact (like tapping the sensor on a table): ignore it.
        if (hit.hitMs !== null && hit.hitMs < MIN_HIT_MS) {
            el.lastMessage.hidden = false;
            el.lastMessage.textContent = `Ignored a ${peakRounded} g tap at ${formatTime(hit.start)}. ` +
                `It lasted ${formatMs(hit.hitMs)}, too short to be a head impact.`;
            return;
        }

        const impact = {
            time: hit.start,
            peak: peakRounded,
            level: hit.peak >= DANGER_G ? "danger" : "warn",
            hitMs: hit.hitMs,
        };
        impacts.unshift(impact);
        // Demo hits show up while the demo runs but aren't saved to the real history.
        if (connection && connection.type === "demo") impact.demo = true;
        saveImpacts();
        // Keep the worst alert showing until the user clears it.
        if (!activeAlert || impact.level === "danger" || activeAlert.level !== "danger") {
            activeAlert = impact;
        }
        notifyPhone(impact);
        renderLog();
        needsRedraw = true;
    }
}

// ---------- Impacts saved on the helmet ----------
function markSeen(id) {
    if (id > lastSeenId) { lastSeenId = id; saveLastSeenId(); }
}

// A hit the helmet saved: either one that just happened (0 seconds ago) or
// one from while the page wasn't connected. Hits over WARN_G that last at
// least MIN_HIT_MS are impacts and raise the alert. Smaller ones are logged
// as minor hits.
function handleSaved(id, peak, hitMs, secondsAgo) {
    helmetLogs = true;
    if (!(id > lastSeenId) || !(peak >= 0 && peak <= 700)) return;
    markSeen(id);
    if (connection && connection.type === "demo") return;
    const isImpact = peak >= WARN_G && !(hitMs !== null && hitMs < MIN_HIT_MS);
    const hit = {
        time: secondsAgo >= 0 ? Date.now() - secondsAgo * 1000 : null,
        peak: Math.round(peak * 10) / 10,
        level: !isImpact ? "minor" : peak >= DANGER_G ? "danger" : "warn",
        hitMs,
        missed: secondsAgo !== 0,
    };
    impacts.push(hit);
    impacts.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
    saveImpacts();
    if (isImpact) {
        if (!activeAlert || hit.level === "danger" || activeAlert.level !== "danger") {
            activeAlert = hit;
        }
        notifyPhone(hit);
    }
    renderLog();
    needsRedraw = true;
}

// ---------- Phone notifications ----------
// Shows a notification when an impact is logged, so you see it even if you're
// in another app. Phones pause the page when they're locked or the browser
// is in the background, so this only works while the page is running.
let swRegistration = null;
if ("serviceWorker" in navigator) {
    // Android Chrome needs a service worker (sw.js) to show notifications.
    navigator.serviceWorker.register("sw.js").then((reg) => (swRegistration = reg)).catch(() => {});
}

// Asks for permission the first time you connect. Must run from a button tap.
function askForNotifications() {
    try {
        if ("Notification" in window && Notification.permission === "default") {
            Notification.requestPermission();
        }
    } catch { /* this browser doesn't support notifications */ }
}

function notifyPhone(impact) {
    const title = impact.level === "danger" ? "snowPact: Stop skiing" : "snowPact: Hard impact";
    const when = impact.time != null ? " at " + formatTime(impact.time) : "";
    const body = `${impact.peak} g hit${lasting(impact)}${when}. ` +
        (impact.level === "danger" ? "Get checked before you ski again." : "Take a break and watch for symptoms.");
    try { if (navigator.vibrate) navigator.vibrate([400, 150, 400]); } catch {}
    try {
        if (!("Notification" in window) || Notification.permission !== "granted") return;
        const options = { body, tag: "snowpact-impact", renotify: true, requireInteraction: true };
        if (swRegistration) swRegistration.showNotification(title, options);
        else new Notification(title, options);
    } catch { /* notifications not available here */ }
}

function loadLastSeenId() {
    try { return parseInt(localStorage.getItem("snowpact-last-id"), 10) || 0; }
    catch { return 0; }
}
function saveLastSeenId() {
    try { localStorage.setItem("snowpact-last-id", String(lastSeenId)); }
    catch { /* storage not available */ }
}

// ---------- Status card ----------
function setStatus(kind, title, text) {
    el.statusCard.className = "sign sign-" + kind;
    const shape = kind === "off" || kind === "stale" ? "off" : kind;
    document.getElementById("status-shape").setAttribute("href", "#shape-" + shape);
    el.statusTitle.textContent = title;
    el.statusText.textContent = text;
}

function renderStatus() {
    el.btnDismiss.hidden = !activeAlert;

    if (activeAlert) {
        const when = activeAlert.time != null
            ? "at " + formatTime(activeAlert.time)
            : "before the helmet was last switched off";
        const missed = activeAlert.missed ? " It was saved by the helmet while your phone wasn't connected." : "";
        if (activeAlert.level === "danger") {
            setStatus("danger", "Stop skiing",
                `${activeAlert.peak} g hit${lasting(activeAlert)} ${when}.${missed} High chance of concussion. ` +
                "Tell someone and get checked before you ski again.");
        } else {
            setStatus("warn", "Hard impact",
                `${activeAlert.peak} g hit${lasting(activeAlert)} ${when}.${missed} Could cause a concussion. ` +
                "Take a break and watch for headache, dizziness or confusion.");
        }
        return;
    }
    if (!connection) {
        setStatus("off", "Not monitoring", "Connect the helmet to start.");
        return;
    }
    if (!latest) {
        setStatus("stale", "Connected", "Waiting for the first reading.");
        return;
    }
    if (performance.now() - lastDataTime > STALE_MS) {
        setStatus("stale", "No data from sensor",
            "Nothing received for a few seconds. Check the battery and wiring.");
        return;
    }
    setStatus("ok", "All clear", "No hard impacts.");
}

// ---------- Numbers ----------
function renderNumbers() {
    const f = (v) => (v == null ? "--" : (Math.abs(v) < 0.05 ? 0 : v).toFixed(1));
    el.now.textContent = latest ? f(latest.g) : "--";
    el.x.textContent = latest ? f(latest.x) : "--";
    el.y.textContent = latest ? f(latest.y) : "--";
    el.z.textContent = latest ? f(latest.z) : "--";
    el.peak.textContent = latest ? f(sessionPeak) : "--";
    el.count.textContent = impactCount();
}

// Counts real impacts only, not minor hits.
function impactCount() {
    return impacts.filter((i) => i.level !== "minor").length;
}

// ---------- Chart ----------
function drawChart() {
    const canvas = el.chart;
    const ratio = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = 240;
    if (canvas.width !== Math.round(width * ratio)) {
        canvas.width = Math.round(width * ratio);
        canvas.height = Math.round(height * ratio);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const left = 40, right = 10, top = 10, bottom = 26;
    const plotW = width - left - right;
    const plotH = height - top - bottom;
    const now = performance.now();
    const windowMs = CHART_SECONDS * 1000;

    // Drop old samples
    while (samples.length && samples[0].t < now - windowMs) samples.shift();

    // Y range: always show the danger line, grow if a bigger hit happens
    let maxG = DANGER_G * 1.2;
    for (const s of samples) if (s.g > maxG) maxG = s.g;
    const step = maxG > 200 ? 50 : 25;
    maxG = Math.ceil(maxG / step) * step;

    const yFor = (g) => top + plotH - (g / maxG) * plotH;
    const xFor = (t) => left + plotW - ((now - t) / windowMs) * plotW;

    // Grid + labels
    ctx.font = "13px Barlow, Arial, sans-serif";
    ctx.fillStyle = "#5e6a78";
    ctx.strokeStyle = "#eceef0";
    ctx.lineWidth = 1;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let g = 0; g <= maxG; g += step) {
        const y = yFor(g);
        ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(left + plotW, y); ctx.stroke();
        ctx.fillText(String(g), left - 8, y);
    }
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (let s = 0; s <= CHART_SECONDS; s += 2) {
        const x = left + plotW - (s / CHART_SECONDS) * plotW;
        ctx.fillText(s === 0 ? "now" : `-${s}s`, x, top + plotH + 6);
    }

    // Threshold lines
    const dashed = (g, color) => {
        ctx.save();
        ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.setLineDash([6, 4]);
        ctx.beginPath(); ctx.moveTo(left, yFor(g)); ctx.lineTo(left + plotW, yFor(g)); ctx.stroke();
        ctx.restore();
    };
    dashed(WARN_G, "#e07a10");
    dashed(DANGER_G, "#c4261d");

    // Force line
    if (samples.length) {
        ctx.strokeStyle = "#14233a";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        samples.forEach((s, i) => {
            const x = xFor(s.t), y = yFor(s.g);
            i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        });
        ctx.stroke();
    }
}

// ---------- Impact log ----------
function renderLog() {
    el.logEmpty.hidden = impacts.length > 0;
    el.logTable.hidden = impacts.length === 0;
    el.logBody.innerHTML = "";
    for (const imp of impacts) {
        const tr = document.createElement("tr");
        const label = imp.level === "danger" ? "Severe impact" : imp.level === "warn" ? "Hard impact" : "Minor hit";
        const shape = imp.level === "minor" ? "ok" : imp.level;
        tr.innerHTML = `<td>${formatDateTime(imp.time)}</td><td class="num">${imp.peak.toFixed(1)} g${imp.hitMs != null ? ", " + formatMs(imp.hitMs) : ""}</td>` +
            `<td><svg class="row-shape"><use href="#shape-${shape}"/></svg>${label}</td>`;
        if (imp.level === "minor") tr.style.color = "#5e6a78";
        el.logBody.appendChild(tr);
    }
    el.count.textContent = impactCount();
}

function loadImpacts() {
    try { return JSON.parse(localStorage.getItem("snowpact-impacts")) || []; }
    catch { return []; }
}
function saveImpacts() {
    try { localStorage.setItem("snowpact-impacts", JSON.stringify(impacts.filter((i) => !i.demo).slice(0, 500))); }
    catch { /* storage not available, history just won't be saved */ }
}

function formatMs(ms) {
    return (Math.round(ms * 10) / 10) + " ms";
}
function lasting(impact) {
    return impact.hitMs != null ? " lasting " + formatMs(impact.hitMs) : "";
}

function formatTime(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
}
function formatDateTime(ms) {
    if (ms == null) return "Earlier, time unknown";
    const d = new Date(ms);
    return d.toLocaleDateString([], { month: "short", day: "numeric" }) + ", " + formatTime(ms);
}

// ---------- Connections ----------
async function connectUsb() {
    try {
        const port = await navigator.serial.requestPort();
        await port.open({ baudRate: BAUD_RATE });
        const decoder = new TextDecoderStream();
        const pipeDone = port.readable.pipeTo(decoder.writable).catch(() => {});
        const reader = decoder.readable.getReader();
        let open = true;

        startConnection("usb", "Connected over USB", async () => {
            open = false;
            try { await reader.cancel(); } catch {}
            await pipeDone;
            try { await port.close(); } catch {}
        });

        // Ask the helmet for impacts it saved while we weren't connected.
        setTimeout(async () => {
            try {
                const writer = port.writable.getWriter();
                await writer.write(new TextEncoder().encode("sync\n"));
                writer.releaseLock();
            } catch { /* older sketch, or already disconnected */ }
        }, 500);

        (async () => {
            try {
                while (open) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    if (value) handleText(value);
                }
            } catch (err) {
                console.error(err);
            }
            if (open) endConnection("USB connection lost. Check the cable.");
        })();
    } catch (err) {
        if (err.name !== "NotFoundError") showError("Couldn't connect by USB: " + err.message +
            " Close the Arduino Serial Monitor if it is open.");
    }
}

async function connectBluetooth() {
    try {
        const device = await navigator.bluetooth.requestDevice({
            filters: [{ services: [BLE_SERVICE] }, { namePrefix: "snowPact" }],
            optionalServices: [BLE_SERVICE],
        });
        el.connStatus.textContent = "Connecting to " + (device.name || "sensor") + "...";
        const server = await device.gatt.connect();
        const service = await server.getPrimaryService(BLE_SERVICE);
        const tx = await service.getCharacteristic(BLE_TX_CHAR);
        const onData = (e) => handleBluetoothPacket(e.target.value);
        tx.addEventListener("characteristicvaluechanged", onData);
        await tx.startNotifications();

        let open = true;
        device.addEventListener("gattserverdisconnected", () => {
            if (open) endConnection("Bluetooth connection lost. Is the helmet on and nearby?");
        });
        startConnection("ble", "Connected to " + (device.name || "sensor") + " over Bluetooth", async () => {
            open = false;
            tx.removeEventListener("characteristicvaluechanged", onData);
            try { device.gatt.disconnect(); } catch {}
        });

        // Ask the helmet for impacts it saved while we weren't connected.
        try {
            const rx = await service.getCharacteristic(BLE_RX_CHAR);
            await rx.writeValue(new TextEncoder().encode("sync\n"));
        } catch { /* older sketch without saved impacts */ }
    } catch (err) {
        if (err.name !== "NotFoundError") showError("Couldn't connect by Bluetooth: " + err.message);
        else el.connStatus.textContent = connection ? el.connStatus.textContent : "Not connected";
    }
}

function connectDemo() {
    // Fake sensor: about 1 g of normal movement, and every ~6 seconds either
    // a real impact (lasting 6-14 ms) or a quick tap (1 ms, which gets ignored).
    let nextImpact = performance.now() + 3000;
    let impactSamples = [];
    const timer = setInterval(() => {
        const now = performance.now();
        if (now > nextImpact) {
            const peak = 50 + Math.random() * 80; // 50 to 130 g
            const hitMs = Math.random() < 0.35 ? 1 : 6 + Math.random() * 8;
            impactSamples = hitMs > 2
                ? [[peak * 0.6, hitMs * 0.5], [peak, hitMs], [peak * 0.3, hitMs]]
                : [[peak, hitMs]];
            nextImpact = now + 5000 + Math.random() * 3000;
        }
        const g = 1 + (Math.random() - 0.5) * 0.1;
        const x = (Math.random() - 0.5) * 0.1, y = (Math.random() - 0.5) * 0.1;
        const z = Math.sqrt(Math.max(g * g - x * x - y * y, 0));
        const [peak, hitMs] = impactSamples.length ? impactSamples.shift() : [g + Math.random(), 0];
        handleLine(`${x.toFixed(2)}  ${y.toFixed(2)}  ${z.toFixed(2)}  total: ${g.toFixed(2)}` +
            `  peak: ${peak.toFixed(2)}  time: ${hitMs.toFixed(2)}`);
    }, 50);
    startConnection("demo", "Demo data, no sensor", async () => clearInterval(timer));
}

function startConnection(type, message, close) {
    connection = { type, close };
    samples = [];
    latest = null;
    sessionPeak = 0;
    textBuffer = "";
    helmetLogs = false;
    lastDataTime = performance.now();
    el.connStatus.textContent = message;
    el.lastMessage.hidden = true;
    setButtons();
}

async function disconnect(message) {
    if (!connection) return;
    const c = connection;
    connection = null;
    try { await c.close(); } catch {}
    if (c.type === "demo") {
        impacts = impacts.filter((i) => !i.demo);
        if (activeAlert && activeAlert.demo) activeAlert = null;
        renderLog();
    }
    el.connStatus.textContent = message || "Disconnected";
    setButtons();
}

function endConnection(message) {
    disconnect(message);
}

function showError(message) {
    el.connStatus.textContent = message;
}

function setButtons() {
    const on = !!connection;
    el.btnUsb.hidden = on;
    el.btnBle.hidden = on;
    el.btnDemo.hidden = on;
    el.btnDisconnect.hidden = !on;
}

// ---------- Buttons ----------
el.btnUsb.addEventListener("click", () => { askForNotifications(); connectUsb(); });
el.btnBle.addEventListener("click", () => { askForNotifications(); connectBluetooth(); });
el.btnDemo.addEventListener("click", () => { askForNotifications(); connectDemo(); });
el.btnDisconnect.addEventListener("click", () => disconnect());
el.btnDismiss.addEventListener("click", () => { activeAlert = null; needsRedraw = true; });
el.btnClear.addEventListener("click", () => {
    impacts = [];
    saveImpacts();
    renderLog();
    renderNumbers();
});

// ---------- Update loop ----------
// Data can arrive hundreds of times a second, so the screen updates
// at most 30 times a second instead of on every reading.
renderLog();
setInterval(() => {
    checkImpactFinished();
    renderStatus();
    if (needsRedraw || connection) {
        renderNumbers();
        drawChart();
        needsRedraw = false;
    }
}, 33);
window.addEventListener("resize", drawChart);
