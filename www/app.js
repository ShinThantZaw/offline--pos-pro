const APP_VERSION = "v2.0";
const SCHEMA_VERSION = 8;
const KEY = "pos_pro_db";
const IMG_DB_NAME = "pos_media_db";
const IMG_STORE = "images";

const DB_INIT = {
  meta: { appVersion: APP_VERSION, schemaVersion: SCHEMA_VERSION, updatedAt: new Date().toISOString() },
  shop: { name: "X-Mart Pro", phone: "", address: "", footer: "ဝယ်ယူအားပေးမှုကို ကျေးဇူးတင်ပါသည်။" },
  settings: { autoAddScan: true, taxRate: 0, currency: "MMK", receiptWidth: "58mm", pinCode: "", beepOnScan: true },
  activeSession: null,
  sessions: [],
  products: [
    { id: "p1", sku: "8850001", name: "Sample Item", category: "General", unit: "pcs", cost: 1000, price: 1500, stock: 20, reorder: 5, hasImage: false }
  ],
  customers: [],
  vendors: [],
  pos: [],
  sales: [],
  ledger: [],
  heldBills: [],
  audit: []
};

// --- IndexedDB Media ---
let imgDbPromise = null;
function openImgDB() {
  if (imgDbPromise) return imgDbPromise;
  imgDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(IMG_DB_NAME, 1);
    req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(IMG_STORE)) req.result.createObjectStore(IMG_STORE); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return imgDbPromise;
}
const imgUrlCache = new Map();
let pendingDraftBlob = null, pendingDraftUrl = "";

async function saveItemImage(productId, blob) {
  const idb = await openImgDB();
  await new Promise((resolve, reject) => {
    const tx = idb.transaction(IMG_STORE, "readwrite");
    tx.objectStore(IMG_STORE).put(blob, productId);
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
  });
  if (imgUrlCache.has(productId)) URL.revokeObjectURL(imgUrlCache.get(productId));
  imgUrlCache.set(productId, URL.createObjectURL(blob));
}

async function getItemImageUrl(productId) {
  if (imgUrlCache.has(productId)) return imgUrlCache.get(productId);
  try {
    const idb = await openImgDB();
    const blob = await new Promise((resolve, reject) => {
      const tx = idb.transaction(IMG_STORE, "readonly");
      const req = tx.objectStore(IMG_STORE).get(productId);
      req.onsuccess = () => resolve(req.result || null); req.onerror = () => reject(req.error);
    });
    if (!blob) return "";
    const url = URL.createObjectURL(blob);
    imgUrlCache.set(productId, url);
    return url;
  } catch { return ""; }
}

async function compressPhoto(file, maxSide = 720, quality = 0.78) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise(resolve => canvas.toBlob(b => resolve(b || file), "image/jpeg", quality));
}

// --- Migration ---
function normalizeSession(s) {
  if (!s) return null;
  return {
    cashSales: 0,
    paySales: Number(s.paySales ?? s.walletSales ?? 0),
    cardSales: 0,
    creditSales: 0,
    otherIncome: 0,
    cashExpense: 0,
    ...s
  };
}

function migrateDB(raw) {
  let db = { ...structuredClone(DB_INIT), ...(raw || {}) };
  const ver = Number(raw?.meta?.schemaVersion || 1);
  if (ver < 2) { db.products = (db.products || []).map(p => ({ sku: "", category: "General", unit: "pcs", reorder: 5, ...p })); db.heldBills = db.heldBills || []; db.audit = db.audit || []; }
  if (ver < 3) db.settings = { ...structuredClone(DB_INIT.settings), ...(db.settings || {}) };
  if (ver < 4) db.shop = { ...structuredClone(DB_INIT.shop), ...(db.shop || {}) };
  if (ver < 5) db.products = (db.products || []).map(p => ({ hasImage: Boolean(p.hasImage), ...p }));
  if (ver < 6) {
    db.sessions = db.sessions || [];
    db.activeSession = db.activeSession || null;
    db.ledger = db.ledger || [];
    if ((raw?.expenses || []).length && !db.ledger.length) {
      db.ledger = raw.expenses.map(e => ({ id: e.id, date: e.date, type: "EXPENSE", category: e.category || "Other", title: e.title, amount: Number(e.amount || 0), sessionId: null }));
    }
  }
  if (ver < 7) db.sales = (db.sales || []).map(s => ({ ...s, method: s.method === "WALLET" ? "PAY" : s.method }));
  if (ver < 8) {
    db.customers = db.customers || [];
    db.vendors = db.vendors || [];
    db.settings = { ...structuredClone(DB_INIT.settings), ...(db.settings || {}) };
    db.shop = { ...structuredClone(DB_INIT.shop), ...(db.shop || {}) };
  }
  db.activeSession = normalizeSession(db.activeSession);
  db.sessions = (db.sessions || []).map(normalizeSession);
  delete db.expenses;
  db.meta = { appVersion: APP_VERSION, schemaVersion: SCHEMA_VERSION, updatedAt: new Date().toISOString() };
  return db;
}

function loadDB() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "null");
    return migrateDB(raw || JSON.parse(localStorage.getItem("pos_pro_db_v1") || "null"));
  } catch { return structuredClone(DB_INIT); }
}

let db = loadDB();
let cart = [];
let activeProductId = db.products[0]?.id || null;
let camStream = null, scanTimer = null, detector = null, lastScannedCode = "", lastScannedAt = 0, torchOn = false;
let accountPeriod = "DAILY";

function logAudit(msg) { db.audit.unshift({ at: new Date().toISOString(), msg }); db.audit = db.audit.slice(0, 200); }
function saveDB() { db.meta.updatedAt = new Date().toISOString(); localStorage.setItem(KEY, JSON.stringify(db)); renderAll(); }

function playScanFeedback() {
  if (!db.settings?.beepOnScan) return;
  try { navigator.vibrate?.(60); } catch {}
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine"; osc.frequency.value = 1046;
    gain.gain.value = 0.08;
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start(); setTimeout(() => { osc.stop(); ctx.close(); }, 90);
  } catch {}
}

// --- Session Open / Close ---
document.getElementById("btn-open-session").onclick = () => {
  if (db.activeSession) return alert("Session ဖွင့်ပြီးသား ဖြစ်ပါသည်");
  const openingCash = Math.max(0, Number(document.getElementById("opening-cash").value || 0));
  db.activeSession = {
    id: "SES-" + Date.now(), openedAt: new Date().toISOString(),
    openingCash, cashSales: 0, paySales: 0, cardSales: 0, creditSales: 0, otherIncome: 0, cashExpense: 0
  };
  document.getElementById("opening-cash").value = "";
  logAudit(`Opened ${db.activeSession.id} (Opening ${openingCash})`);
  saveDB();
};

document.getElementById("btn-close-session").onclick = () => {
  const s = db.activeSession; if (!s) return;
  const rawClosing = document.getElementById("closing-cash").value;
  if (rawClosing === "") return alert("Closing Cash ရေတွက်ငွေ ထည့်ပေးပါ");
  const closingCash = Math.max(0, Number(rawClosing));
  const expectedCash = s.openingCash + s.cashSales + s.otherIncome - s.cashExpense;
  const diff = closingCash - expectedCash;
  const closed = { ...s, closedAt: new Date().toISOString(), closingCash, expectedCash, diff };
  db.sessions.push(closed);
  db.activeSession = null;
  document.getElementById("closing-cash").value = "";
  logAudit(`Closed ${s.id} (Expected ${expectedCash}, Actual ${closingCash}, Diff ${diff})`);
  saveDB();
  showSessionReceipt(closed);
};

function showSessionReceipt(s) {
  const shop = db.shop || {};
  const wClass = db.settings?.receiptWidth === "80mm" ? "w80" : "";
  const el = document.getElementById("thermal-receipt");
  el.className = `thermal-paper ${wClass}`;
  el.innerHTML = `
    <div class="tr-center tr-bold" style="font-size:15px">${escapeHtml(shop.name || "X-Mart Pro")}</div>
    <div class="tr-center">END OF SESSION REPORT</div>
    <div class="tr-hr"></div>
    <div class="tr-row"><span>Session:</span><strong>${escapeHtml(s.id)}</strong></div>
    <div class="tr-row"><span>Closed:</span><span>${new Date(s.closedAt).toLocaleString()}</span></div>
    <div class="tr-hr"></div>
    <div class="tr-row"><span>Opening Cash</span><span>${Number(s.openingCash).toLocaleString()}</span></div>
    <div class="tr-row"><span>Cash Sales</span><span>${Number(s.cashSales).toLocaleString()}</span></div>
    <div class="tr-row"><span>Pay Sales</span><span>${Number(s.paySales || 0).toLocaleString()}</span></div>
    <div class="tr-row"><span>Card Sales</span><span>${Number(s.cardSales || 0).toLocaleString()}</span></div>
    <div class="tr-row"><span>Credit Sales</span><span>${Number(s.creditSales || 0).toLocaleString()}</span></div>
    <div class="tr-row"><span>+ Other Income</span><span>${Number(s.otherIncome).toLocaleString()}</span></div>
    <div class="tr-row"><span>- Cash Expense</span><span>${Number(s.cashExpense).toLocaleString()}</span></div>
    <div class="tr-hr"></div>
    <div class="tr-row tr-bold"><span>Expected Cash</span><span>${Number(s.expectedCash).toLocaleString()}</span></div>
    <div class="tr-row tr-bold"><span>Actual Cash</span><span>${Number(s.closingCash).toLocaleString()}</span></div>
    <div class="tr-row tr-bold"><span>Diff (Over/Short)</span><span>${Number(s.diff).toLocaleString()}</span></div>
    <div class="tr-hr"></div><div class="tr-center">${escapeHtml(shop.footer || "ကျေးဇူးတင်ပါသည်။")}</div>
  `;
  document.getElementById("receipt-modal").classList.remove("hidden");
}

// --- Tabs ---
document.querySelectorAll("#tabs button").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#tabs button").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".tab").forEach(t => t.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById("tab-" + btn.dataset.tab).classList.add("active");
    if (btn.dataset.tab !== "sales") stopCameraScan();
    if (btn.dataset.tab === "account") renderAccount();
  });
});

// --- Custom Expense & Other Income ---
document.getElementById("btn-toggle-ledger-form").onclick = () => document.getElementById("form-ledger").classList.toggle("hidden");

document.getElementById("form-ledger").addEventListener("submit", e => {
  e.preventDefault();
  const type = document.getElementById("ldg-type").value;
  const category = document.getElementById("ldg-cat").value.trim() || (type === "INCOME" ? "Other Income" : "Other");
  const title = document.getElementById("ldg-title").value.trim();
  const amount = Math.max(0, Number(document.getElementById("ldg-amount").value || 0));
  const entry = { id: (type === "INCOME" ? "INC-" : "EXP-") + Date.now(), date: new Date().toISOString(), type, category, title, amount, sessionId: db.activeSession?.id || null };
  db.ledger.push(entry);
  if (db.activeSession) {
    if (type === "INCOME") db.activeSession.otherIncome += amount;
    else db.activeSession.cashExpense += amount;
  }
  logAudit(`${type} [${category}]: ${title} (${amount})`);
  e.target.reset(); saveDB();
});

function deleteLedgerEntry(id) {
  const idx = db.ledger.findIndex(x => x.id === id); if (idx < 0) return;
  const removed = db.ledger[idx];
  if (db.activeSession && removed.sessionId === db.activeSession.id) {
    if (removed.type === "INCOME") db.activeSession.otherIncome = Math.max(0, db.activeSession.otherIncome - removed.amount);
    else db.activeSession.cashExpense = Math.max(0, db.activeSession.cashExpense - removed.amount);
  }
  db.ledger.splice(idx, 1);
  logAudit(`Deleted ${removed.type} ${removed.id} (${removed.amount})`);
  saveDB();
}

// --- Photo Preview ---
document.getElementById("p-img").addEventListener("change", async e => {
  const file = e.target.files[0]; if (!file) return;
  pendingDraftBlob = await compressPhoto(file);
  if (pendingDraftUrl) URL.revokeObjectURL(pendingDraftUrl);
  pendingDraftUrl = URL.createObjectURL(pendingDraftBlob);
  const prev = document.getElementById("p-img-preview");
  prev.src = pendingDraftUrl; prev.classList.remove("hidden");
});

// --- Shop & Settings ---
document.getElementById("form-shop").addEventListener("submit", e => {
  e.preventDefault();
  db.shop = {
    name: document.getElementById("shop-name").value.trim() || "X-Mart Pro",
    phone: document.getElementById("shop-phone").value.trim(),
    address: document.getElementById("shop-address").value.trim(),
    footer: document.getElementById("shop-footer").value.trim() || "ကျေးဇူးတင်ပါသည်။"
  };
  logAudit(`Updated shop: ${db.shop.name}`); saveDB(); alert("ဆိုင်အချက်အလက် သိမ်းပြီးပါပြီ");
});

document.getElementById("form-pos-settings").addEventListener("submit", e => {
  e.preventDefault();
  db.settings = {
    ...db.settings,
    taxRate: Math.max(0, Math.min(100, Number(document.getElementById("cfg-tax").value || 0))),
    currency: document.getElementById("cfg-currency").value.trim() || "MMK",
    receiptWidth: document.getElementById("cfg-width").value,
    pinCode: document.getElementById("cfg-pin").value,
    beepOnScan: document.getElementById("cfg-beep").checked
  };
  logAudit("Updated X-Mart Pro settings"); saveDB(); alert("Settings သိမ်းပြီးပါပြီ");
});

// --- Customers & Vendors ---
document.getElementById("form-customer").addEventListener("submit", e => {
  e.preventDefault();
  const id = document.getElementById("cust-id").value || ("C-" + Date.now());
  const rec = {
    id,
    name: document.getElementById("cust-name").value.trim(),
    phone: document.getElementById("cust-phone").value.trim(),
    address: document.getElementById("cust-addr").value.trim(),
    creditLimit: Math.max(0, Number(document.getElementById("cust-limit").value || 0))
  };
  const idx = db.customers.findIndex(x => x.id === id);
  if (idx >= 0) db.customers[idx] = rec; else db.customers.push(rec);
  document.getElementById("cust-id").value = ""; e.target.reset();
  logAudit(`Saved customer: ${rec.name}`); saveDB();
});

document.getElementById("form-vendor").addEventListener("submit", e => {
  e.preventDefault();
  const id = document.getElementById("vend-id").value || ("V-" + Date.now());
  const rec = {
    id,
    name: document.getElementById("vend-name").value.trim(),
    phone: document.getElementById("vend-phone").value.trim(),
    address: document.getElementById("vend-addr").value.trim(),
    note: document.getElementById("vend-note").value.trim()
  };
  const idx = db.vendors.findIndex(x => x.id === id);
  if (idx >= 0) db.vendors[idx] = rec; else db.vendors.push(rec);
  document.getElementById("vend-id").value = ""; e.target.reset();
  logAudit(`Saved vendor: ${rec.name}`); saveDB();
});

document.getElementById("po-vendor-select").addEventListener("change", e => {
  const v = db.vendors.find(x => x.id === e.target.value);
  if (v) document.getElementById("po-supplier").value = v.name;
});
document.getElementById("customer-select").addEventListener("change", e => {
  const c = db.customers.find(x => x.id === e.target.value);
  if (c) document.getElementById("customer-name").value = c.name;
});

function editCustomer(id) {
  const c = db.customers.find(x => x.id === id); if (!c) return;
  document.getElementById("cust-id").value = c.id;
  document.getElementById("cust-name").value = c.name;
  document.getElementById("cust-phone").value = c.phone || "";
  document.getElementById("cust-addr").value = c.address || "";
  document.getElementById("cust-limit").value = c.creditLimit || "";
}
function editVendor(id) {
  const v = db.vendors.find(x => x.id === id); if (!v) return;
  document.getElementById("vend-id").value = v.id;
  document.getElementById("vend-name").value = v.name;
  document.getElementById("vend-phone").value = v.phone || "";
  document.getElementById("vend-addr").value = v.address || "";
  document.getElementById("vend-note").value = v.note || "";
}

// --- Barcode Scan ---
const autoAddCheckbox = document.getElementById("auto-add-scan");
autoAddCheckbox.addEventListener("change", () => { db.settings.autoAddScan = autoAddCheckbox.checked; saveDB(); });

function clearSearchAfterSelect() {
  const s = document.getElementById("search-item");
  const b = document.getElementById("barcode-input");
  s.value = "";
  b.value = "";
  renderProductsGrid();
  b.focus();
}

function handleBarcodeMatch(rawCode, source = "scan") {
  const code = String(rawCode || "").trim(); if (!code) return;
  const now = Date.now();
  if (code === lastScannedCode && now - lastScannedAt < 1500) return;
  lastScannedCode = code; lastScannedAt = now;
  const prod = db.products.find(p => String(p.sku || "").trim().toLowerCase() === code.toLowerCase() || p.name.toLowerCase() === code.toLowerCase());
  const statusEl = document.getElementById("scanner-status");
  if (!prod) { activeProductId = null; renderActiveStockCard(null, `Barcode "${code}" မတွေ့ပါ`); statusEl.textContent = `Not found (${source}): ${code}`; return; }
  playScanFeedback();
  activeProductId = prod.id; renderActiveStockCard(prod); renderProductsGrid();
  if (autoAddCheckbox.checked) { addToCart(prod.id, true); statusEl.textContent = `Scanned (${source}): ${prod.name} • Stock: ${prod.stock} ${prod.unit}`; }
}

document.getElementById("barcode-input").addEventListener("keydown", e => {
  if (e.key === "Enter") { e.preventDefault(); handleBarcodeMatch(e.target.value, "manual"); e.target.value = ""; }
});

async function getDetector() {
  if (!("BarcodeDetector" in window)) return null;
  try { return new BarcodeDetector({ formats: ["ean_13","ean_8","upc_a","upc_e","code_128","code_39","qr_code","itf","codabar","data_matrix"] }); } catch { return new BarcodeDetector(); }
}

async function startCameraScan() {
  const statusEl = document.getElementById("scanner-status");
  if (!navigator.mediaDevices?.getUserMedia) return (statusEl.textContent = "Camera API မရပါ");
  detector = await getDetector();
  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
    const video = document.getElementById("cam-video"); video.srcObject = camStream;
    try {
      const track = camStream.getVideoTracks()[0];
      const caps = track.getCapabilities?.();
      if (caps?.focusMode?.includes("continuous")) await track.applyConstraints({ advanced: [{ focusMode: "continuous" }] });
    } catch {}
    document.getElementById("scanner-box").classList.remove("hidden");
    statusEl.textContent = detector ? "Camera active (HD + Autofocus)" : "Camera active (Scan Image သုံးနိုင်သည်)";
    if (detector) {
      clearInterval(scanTimer);
      scanTimer = setInterval(async () => {
        if (!camStream || video.readyState < 2) return;
        try { const codes = await detector.detect(video); if (codes?.length) handleBarcodeMatch(codes[0].rawValue, "camera"); } catch {}
      }, 280);
    }
  } catch (err) { statusEl.textContent = `Camera error: ${err.message || err}`; }
}

async function toggleTorch() {
  if (!camStream) return;
  try {
    const track = camStream.getVideoTracks()[0];
    torchOn = !torchOn;
    await track.applyConstraints({ advanced: [{ torch: torchOn }] });
    document.getElementById("scanner-status").textContent = `Torch ${torchOn ? "ON" : "OFF"}`;
  } catch { document.getElementById("scanner-status").textContent = "Torch မရပါ"; }
}

function stopCameraScan() {
  clearInterval(scanTimer); scanTimer = null; torchOn = false;
  if (camStream) { camStream.getTracks().forEach(t => t.stop()); camStream = null; }
  document.getElementById("scanner-box").classList.add("hidden");
  document.getElementById("scanner-status").textContent = "Camera off";
}
document.getElementById("btn-cam-toggle").addEventListener("click", startCameraScan);
document.getElementById("btn-cam-stop").addEventListener("click", stopCameraScan);
document.getElementById("btn-cam-torch").addEventListener("click", toggleTorch);
document.getElementById("barcode-file").addEventListener("change", async e => {
  const file = e.target.files[0]; if (!file) return;
  detector = detector || (await getDetector());
  if (!detector) return alert("Offline BarcodeDetector မပါပါ");
  const codes = await detector.detect(await createImageBitmap(file));
  if (codes?.length) handleBarcodeMatch(codes[0].rawValue, "image");
  e.target.value = "";
});

// --- Inventory & PO ---
document.getElementById("form-product").addEventListener("submit", async e => {
  e.preventDefault();
  const id = document.getElementById("p-id").value || ("p_" + Date.now());
  const old = db.products.find(p => p.id === id);
  let hasImage = Boolean(old?.hasImage);
  if (pendingDraftBlob) { await saveItemImage(id, pendingDraftBlob); hasImage = true; }
  const item = {
    id, sku: document.getElementById("p-sku").value.trim(), name: document.getElementById("p-name").value.trim(),
    category: document.getElementById("p-cat").value.trim() || "General", unit: document.getElementById("p-unit").value.trim() || "pcs",
    cost: Number(document.getElementById("p-cost").value), price: Number(document.getElementById("p-price").value),
    stock: Number(document.getElementById("p-stock").value), reorder: Number(document.getElementById("p-reorder").value || 0), hasImage
  };
  const idx = db.products.findIndex(p => p.id === id);
  if (idx >= 0) db.products[idx] = item; else db.products.push(item);
  pendingDraftBlob = null; document.getElementById("p-id").value = ""; document.getElementById("p-img-preview").classList.add("hidden");
  activeProductId = item.id; logAudit(`Saved item: ${item.name} (Stock ${item.stock})`); e.target.reset(); saveDB();
});

async function editProduct(id) {
  const p = db.products.find(x => x.id === id); if (!p) return;
  ["id","sku","name","category","unit","cost","price","stock","reorder"].forEach(k => {
    const el = document.getElementById("p-" + (k === "category" ? "cat" : k));
    if (el) el.value = p[k] ?? "";
  });
  const prev = document.getElementById("p-img-preview");
  const url = p.hasImage ? await getItemImageUrl(p.id) : "";
  if (url) { prev.src = url; prev.classList.remove("hidden"); } else prev.classList.add("hidden");
  document.querySelector('#tabs button[data-tab="inventory"]').click();
}

document.getElementById("form-adj").addEventListener("submit", e => {
  e.preventDefault();
  const p = db.products.find(x => x.id === document.getElementById("adj-product").value); if (!p) return;
  const delta = Number(document.getElementById("adj-qty").value), reason = document.getElementById("adj-reason").value.trim(), before = p.stock;
  p.stock = Math.max(0, p.stock + delta); activeProductId = p.id;
  logAudit(`Adj ${p.name}: ${before} -> ${p.stock} (${reason})`); e.target.reset(); saveDB();
});

function applyPOEffects(po) {
  const p = db.products.find(x => x.id === po.pid);
  if (p && !po.stockApplied) {
    const before = p.stock; p.stock += po.qty; p.cost = Math.round(po.cost / Math.max(1, po.qty));
    po.stockApplied = true; logAudit(`PO stock +${po.qty} ${p.name}: ${before} -> ${p.stock}`);
  }
  if (!po.expenseApplied) {
    const entry = { id: "E-" + po.id, date: new Date().toISOString(), type: "EXPENSE", category: "PO", title: `${po.id} (${po.supplier}): ${po.product} x${po.qty}`, amount: po.cost, sessionId: db.activeSession?.id || null };
    db.ledger.push(entry);
    if (db.activeSession) db.activeSession.cashExpense += po.cost;
    po.expenseApplied = true;
  }
}

document.getElementById("form-po").addEventListener("submit", e => {
  e.preventDefault();
  const p = db.products.find(x => x.id === document.getElementById("po-product").value); if (!p) return;
  const po = {
    id: "PO-" + Date.now(), date: new Date().toISOString(),
    vendorId: document.getElementById("po-vendor-select").value || null,
    supplier: document.getElementById("po-supplier").value.trim(),
    pid: p.id, product: p.name, qty: Number(document.getElementById("po-qty").value),
    cost: Number(document.getElementById("po-cost").value),
    status: document.getElementById("po-status").value, stockApplied: false, expenseApplied: false
  };
  if (po.status === "RECEIVED") applyPOEffects(po);
  db.pos.push(po); activeProductId = p.id; logAudit(`Opened ${po.id} (${po.status})`); e.target.reset(); saveDB();
});
function receivePO(id) { const po = db.pos.find(x => x.id === id); if (!po || po.status === "RECEIVED") return; po.status = "RECEIVED"; applyPOEffects(po); saveDB(); }
function deleteDraftPO(id) {
  const po = db.pos.find(x => x.id === id);
  if (!po || po.status === "RECEIVED" || po.stockApplied) return;
  db.pos = db.pos.filter(x => x.id !== id);
  logAudit(`Deleted DRAFT ${id}`); saveDB();
}

// --- Cart & Sales ---
function addToCart(id, fromScan = false) {
  activeProductId = id; const p = db.products.find(x => x.id === id); renderActiveStockCard(p);
  if (!p || p.stock <= 0) return alert("လက်ကျန် မရှိပါ");
  const row = cart.find(c => c.id === id);
  if (row) { if (row.qty >= p.stock) return alert("လက်ကျန်ထက် ကျော်နေပါတယ်"); row.qty++; }
  else cart.push({ id: p.id, name: p.name, cost: p.cost, price: p.price, qty: 1 });
  renderCart(); renderProductsGrid();
  if (!fromScan && document.getElementById("search-item").value.trim()) clearSearchAfterSelect();
}
function changeQty(id, d) {
  activeProductId = id; const row = cart.find(c => c.id === id); const p = db.products.find(x => x.id === id); if (!row || !p) return;
  const next = row.qty + d; if (next <= 0) cart = cart.filter(c => c.id !== id); else if (next <= p.stock) row.qty = next;
  renderActiveStockCard(p); renderCart();
}
document.getElementById("btn-clear-cart").onclick = () => { cart = []; document.getElementById("paid-amount").value = ""; renderCart(); };
document.getElementById("discount-input").oninput = renderCart;
document.getElementById("paid-amount").oninput = renderCart;
document.getElementById("pay-method").onchange = renderCart;
document.getElementById("btn-hold").onclick = () => { if (!cart.length) return; db.heldBills.push({ id: "H-" + Date.now(), items: [...cart], customer: document.getElementById("customer-name").value }); cart = []; saveDB(); };
function resumeBill(id) { const h = db.heldBills.find(x => x.id === id); if (!h) return; cart = [...h.items]; if (cart[0]) activeProductId = cart[0].id; document.getElementById("customer-name").value = h.customer || ""; db.heldBills = db.heldBills.filter(x => x.id !== id); saveDB(); }

function calcCartTotals() {
  const subtotal = cart.reduce((s, c) => s + c.price * c.qty, 0);
  const discount = Math.min(subtotal, Math.max(0, Number(document.getElementById("discount-input").value || 0)));
  const taxable = Math.max(0, subtotal - discount);
  const taxRate = Number(db.settings?.taxRate || 0);
  const tax = Math.round(taxable * (taxRate / 100));
  const total = taxable + tax;
  return { subtotal, discount, tax, total };
}

document.getElementById("btn-checkout").onclick = () => {
  if (!db.activeSession) return alert("အရောင်းမစခင် Open Session ကို အရင်ဖွင့်ပေးပါ");
  if (!cart.length) return alert("ဘောင်ချာထဲ ပစ္စည်းမရှိပါ");
  for (const item of cart) { const p = db.products.find(x => x.id === item.id); if (!p || p.stock < item.qty) return alert(`${item.name} လက်ကျန် မလုံလောက်ပါ`); }

  const { subtotal, discount, tax, total } = calcCartTotals();
  const method = document.getElementById("pay-method").value;
  const rawPaid = document.getElementById("paid-amount").value;
  const paid = rawPaid === "" ? (method === "CREDIT" ? 0 : total) : Number(rawPaid || 0);
  if (method === "CASH" && paid < total) return alert(`ပေးငွေ မလုံလောက်ပါ။ ကျသင့်ငွေ ${total} ဖြစ်ပါသည်။`);

  const change = method === "CASH" ? Math.max(0, paid - total) : 0;
  const cogs = cart.reduce((s, c) => {
    const prod = db.products.find(p => p.id === c.id);
    return s + Number(c.cost ?? prod?.cost ?? 0) * c.qty;
  }, 0);
  const customerId = document.getElementById("customer-select").value || null;
  const customer = document.getElementById("customer-name").value.trim() || "Walk-in";

  cart.forEach(item => {
    const p = db.products.find(x => x.id === item.id);
    if (p) { const before = p.stock; p.stock = Math.max(0, p.stock - item.qty); logAudit(`Sale deduct ${p.name}: ${before} -> ${p.stock} (-${item.qty})`); }
  });

  if (method === "CASH") db.activeSession.cashSales += total;
  else if (method === "PAY") db.activeSession.paySales += total;
  else if (method === "CARD") db.activeSession.cardSales += total;
  else if (method === "CREDIT") db.activeSession.creditSales += total;

  const sale = {
    id: "S-" + Date.now(), date: new Date().toISOString(), sessionId: db.activeSession.id,
    customerId, customer, method, items: cart.map(c => ({ ...c })), subtotal, discount, tax, total, paid, change, cogs, status: "PAID", stockApplied: true
  };
  db.sales.push(sale);
  cart = []; document.getElementById("discount-input").value = ""; document.getElementById("paid-amount").value = ""; document.getElementById("customer-name").value = ""; document.getElementById("customer-select").value = "";
  saveDB(); showReceipt(sale.id);
};

function refundSale(id) {
  const s = db.sales.find(x => x.id === id); if (!s || s.status === "REFUNDED") return;
  if (s.stockApplied) {
    s.items.forEach(item => {
      const p = db.products.find(x => x.id === item.id);
      if (p) { const before = p.stock; p.stock += item.qty; logAudit(`Refund restore ${p.name}: ${before} -> ${p.stock}`); }
    });
    s.stockApplied = false;
  }
  if (db.activeSession && s.sessionId === db.activeSession.id) {
    if (s.method === "CASH") db.activeSession.cashSales = Math.max(0, db.activeSession.cashSales - s.total);
    else if (s.method === "PAY") db.activeSession.paySales = Math.max(0, db.activeSession.paySales - s.total);
    else if (s.method === "CARD") db.activeSession.cardSales = Math.max(0, db.activeSession.cardSales - s.total);
    else if (s.method === "CREDIT") db.activeSession.creditSales = Math.max(0, db.activeSession.creditSales - s.total);
  }
  s.status = "REFUNDED";
  logAudit(`Refunded ${s.id} (${s.total})`);
  saveDB();
}

function showReceipt(saleId) {
  const s = db.sales.find(x => x.id === saleId); if (!s) return;
  const shop = db.shop || {};
  const wClass = db.settings?.receiptWidth === "80mm" ? "w80" : "";
  const el = document.getElementById("thermal-receipt");
  el.className = `thermal-paper ${wClass}`;
  const rowsHtml = s.items.map(i => `<div class="tr-row"><span>${escapeHtml(i.name)} x${i.qty}</span><span>${(i.price * i.qty).toLocaleString()}</span></div>`).join("");
  el.innerHTML = `
    <div class="tr-center tr-bold" style="font-size:15px">${escapeHtml(shop.name || "X-Mart Pro")}</div>
    <div class="tr-center">Tel: ${escapeHtml(shop.phone || "-")}</div>
    <div class="tr-hr"></div>
    <div class="tr-row"><span>Bill No:</span><strong>${escapeHtml(s.id)}</strong></div>
    <div class="tr-row"><span>Date:</span><span>${new Date(s.date).toLocaleString()}</span></div>
    <div class="tr-row"><span>Cust:</span><span>${escapeHtml(s.customer)} (${s.method})</span></div>
    <div class="tr-hr"></div>${rowsHtml}<div class="tr-hr"></div>
    <div class="tr-row"><span>Subtotal</span><span>${Number(s.subtotal).toLocaleString()}</span></div>
    <div class="tr-row"><span>Discount</span><span>-${Number(s.discount).toLocaleString()}</span></div>
    <div class="tr-row"><span>Tax</span><span>${Number(s.tax || 0).toLocaleString()}</span></div>
    <div class="tr-row tr-bold" style="font-size:14px"><span>TOTAL</span><span>${Number(s.total).toLocaleString()}</span></div>
    <div class="tr-row"><span>Paid</span><span>${Number(s.paid ?? s.total).toLocaleString()}</span></div>
    <div class="tr-row tr-bold"><span>Change</span><span>${Number(s.change ?? 0).toLocaleString()}</span></div>
    <div class="tr-hr"></div><div class="tr-center">${escapeHtml(shop.footer || "ကျေးဇူးတင်ပါသည်။")}</div>
  `;
  document.getElementById("receipt-modal").classList.remove("hidden");
}
document.getElementById("btn-close-receipt").onclick = () => document.getElementById("receipt-modal").classList.add("hidden");

// Event delegation
document.getElementById("sales-history").addEventListener("click", e => {
  const btn = e.target.closest("button[data-action]"); if (!btn) return;
  if (btn.dataset.action === "receipt") showReceipt(btn.dataset.id);
  if (btn.dataset.action === "refund") refundSale(btn.dataset.id);
});
document.getElementById("cart-list").addEventListener("click", e => {
  const btn = e.target.closest("button[data-qty]");
  const row = e.target.closest("[data-pid]");
  if (btn && row) return changeQty(row.dataset.pid, Number(btn.dataset.qty));
  if (row) {
    activeProductId = row.dataset.pid;
    renderActiveStockCard(db.products.find(x => x.id === activeProductId) || null);
    renderProductsGrid();
  }
});
document.getElementById("session-history").addEventListener("click", e => {
  const btn = e.target.closest("button[data-sid]"); if (!btn) return;
  const s = db.sessions.find(x => x.id === btn.dataset.sid);
  if (s) showSessionReceipt(s);
});

// --- Account (Period, Excel Grid, Export .xls) ---
document.querySelectorAll(".period-btn").forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll(".period-btn").forEach(b => { b.classList.remove("active"); b.classList.add("dark"); b.classList.remove("sky"); });
    btn.classList.add("active");
    accountPeriod = btn.dataset.period;
    const now = new Date();
    const to = todayStr();
    const d = new Date(now);
    if (accountPeriod === "DAILY") d.setDate(now.getDate());
    else if (accountPeriod === "WEEKLY") d.setDate(now.getDate() - 7);
    else if (accountPeriod === "MONTHLY") d.setDate(now.getDate() - 30);
    else if (accountPeriod === "YEARLY") d.setFullYear(now.getFullYear() - 1);
    document.getElementById("acc-from").value = d.toISOString().slice(0, 10);
    document.getElementById("acc-to").value = to;
    renderAccount();
  };
});
["acc-view", "acc-from", "acc-to", "acc-search"].forEach(id => {
  document.getElementById(id).addEventListener("input", renderAccount);
  document.getElementById(id).addEventListener("change", renderAccount);
});

function buildAccountRows() {
  const view = document.getElementById("acc-view").value;
  const from = document.getElementById("acc-from").value;
  const to = document.getElementById("acc-to").value;
  const q = (document.getElementById("acc-search").value || "").toLowerCase();
  const inAccRange = iso => { const d = (iso || "").slice(0, 10); return (!from || d >= from) && (!to || d <= to); };

  if (view === "RECEIVABLE") {
    const rows = db.sales.filter(s => s.method === "CREDIT" && s.status !== "REFUNDED" && inAccRange(s.date))
      .map(s => ({ id: s.id, date: s.date, party: s.customer, type: "RECEIVABLE", note: `${s.items.length} items`, amount: s.total }));
    return rows.filter(r => !q || `${r.id} ${r.party} ${r.note}`.toLowerCase().includes(q));
  }
  if (view === "PAYABLE") {
    const rows = db.pos.filter(po => inAccRange(po.date))
      .map(po => ({ id: po.id, date: po.date, party: po.supplier, type: po.status, note: `${po.product} x${po.qty}`, amount: po.cost }));
    return rows.filter(r => !q || `${r.id} ${r.party} ${r.note}`.toLowerCase().includes(q));
  }
  if (view === "PNL") {
    const sales = db.sales.filter(s => s.status !== "REFUNDED" && inAccRange(s.date));
    const led = db.ledger.filter(e => inAccRange(e.date));
    const rev = sales.reduce((s, x) => s + x.total, 0);
    const cogs = sales.reduce((s, x) => s + (x.cogs || 0), 0);
    const inc = led.filter(e => e.type === "INCOME").reduce((s, x) => s + x.amount, 0);
    const exp = led.filter(e => e.type !== "INCOME").reduce((s, x) => s + x.amount, 0);
    const gross = rev - cogs;
    const net = gross + inc - exp;
    return [
      { id: "PNL-1", date: `${from || "ALL"} ~ ${to || "NOW"}`, party: "Sales", type: "REVENUE", note: "Gross Sales (excl. refunded)", amount: rev },
      { id: "PNL-2", date: `${from || "ALL"} ~ ${to || "NOW"}`, party: "Inventory", type: "COGS", note: "Cost of Goods Sold", amount: -cogs },
      { id: "PNL-3", date: `${from || "ALL"} ~ ${to || "NOW"}`, party: "Gross", type: "SUBTOTAL", note: "Gross Profit", amount: gross },
      { id: "PNL-4", date: `${from || "ALL"} ~ ${to || "NOW"}`, party: "Ledger", type: "INCOME", note: "Other Income", amount: inc },
      { id: "PNL-5", date: `${from || "ALL"} ~ ${to || "NOW"}`, party: "Ledger", type: "EXPENSE", note: "Expenses (incl. PO)", amount: -exp },
      { id: "PNL-6", date: `${from || "ALL"} ~ ${to || "NOW"}`, party: "Net", type: "PROFIT", note: "Net Profit / Loss", amount: net }
    ];
  }

  const combined = [
    ...db.sales.filter(s => s.status !== "REFUNDED" && inAccRange(s.date)).map(s => ({ id: s.id, date: s.date, party: s.customer, type: `SALE-${s.method}`, note: `${s.items.length} items`, amount: s.total })),
    ...db.ledger.filter(e => inAccRange(e.date)).map(e => ({ id: e.id, date: e.date, party: e.category, type: e.type, note: e.title, amount: e.type === "INCOME" ? e.amount : -e.amount }))
  ].sort((a, b) => b.date.localeCompare(a.date));
  return combined.filter(r => !q || `${r.id} ${r.party} ${r.type} ${r.note}`.toLowerCase().includes(q));
}

function renderAccount() {
  const rows = buildAccountRows();
  const sum = rows.reduce((s, r) => s + Number(r.amount || 0), 0);
  document.getElementById("acc-kpi").innerHTML = `Period: <strong>${accountPeriod}</strong> | Rows: <strong>${rows.length}</strong> | Net Total: <strong>${sum.toLocaleString()} ${escapeHtml(db.settings?.currency || "MMK")}</strong>`;
  document.getElementById("acc-table").innerHTML = `
    <thead><tr><th>#</th><th>Ref ID</th><th>Date / Time</th><th>Type</th><th>Party / Cat</th><th>Description</th><th class="num">Amount</th></tr></thead>
    <tbody>${rows.map((r, i) => `
      <tr>
        <td>${i + 1}</td>
        <td><strong>${escapeHtml(r.id)}</strong></td>
        <td>${escapeHtml(r.date.includes("T") ? new Date(r.date).toLocaleString() : r.date)}</td>
        <td>${escapeHtml(r.type)}</td>
        <td>${escapeHtml(r.party)}</td>
        <td>${escapeHtml(r.note)}</td>
        <td class="num"><strong>${Number(r.amount).toLocaleString()}</strong></td>
      </tr>
    `).join("") || `<tr><td colspan="7">No records</td></tr>`}</tbody>
  `;
}

document.getElementById("btn-export-xls").onclick = () => {
  const tableHtml = document.getElementById("acc-table").outerHTML;
  const html = `<html><head><meta charset="utf-8"/></head><body>${tableHtml}</body></html>`;
  downloadFile(html, `xmart-pro-${accountPeriod.toLowerCase()}-${todayStr()}.xls`, "application/vnd.ms-excel");
};

// --- Finance & Export ---
document.getElementById("btn-fin-today").onclick = () => { const t = todayStr(); document.getElementById("fin-from").value = t; document.getElementById("fin-to").value = t; renderFinance(); };
document.getElementById("btn-fin-all").onclick = () => { document.getElementById("fin-from").value = ""; document.getElementById("fin-to").value = ""; renderFinance(); };
document.getElementById("fin-from").onchange = renderFinance; document.getElementById("fin-to").onchange = renderFinance;
document.getElementById("btn-export-json").onclick = () => downloadFile(JSON.stringify(db, null, 2), `xmart-backup-${todayStr()}.json`, "application/json");
document.getElementById("btn-export-csv").onclick = () => {
  const rows = [["ID","Date","Session","Customer","Method","Status","Subtotal","Discount","Tax","Total","Paid","Change"]];
  db.sales.forEach(s => rows.push([s.id,s.date,s.sessionId || "",s.customer,s.method,s.status,s.subtotal,s.discount,s.tax || 0,s.total,s.paid ?? s.total,s.change ?? 0]));
  downloadFile(rows.map(r => r.map(v => `"${String(v).replaceAll('"','""')}"`).join(",")).join("\n"), `xmart-sales-${todayStr()}.csv`, "text/csv");
};
document.getElementById("file-import").addEventListener("change", async e => { const f = e.target.files[0]; if (!f) return; db = migrateDB(JSON.parse(await f.text())); logAudit("Imported JSON backup"); saveDB(); });

function todayStr() { return new Date().toISOString().slice(0, 10); }
function escapeHtml(s) { return String(s ?? "").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;"); }
function downloadFile(content, name, type) { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([content], { type })); a.download = name; a.click(); }

async function hydrateVisibleImages() {
  for (const img of document.querySelectorAll("img[data-pid]")) {
    const url = await getItemImageUrl(img.dataset.pid);
    if (url) { img.src = url; img.classList.remove("hidden"); }
  }
}

async function renderActiveStockCard(prod, errText = "") {
  const nameEl = document.getElementById("active-item-name"), statusEl = document.getElementById("active-item-status"), imgEl = document.getElementById("active-item-img");
  if (!prod) { nameEl.textContent = errText || "Item မရွေးရသေးပါ"; statusEl.textContent = errText ? "Not Found" : "Ready"; statusEl.className = "pill neutral"; imgEl.classList.add("hidden"); ["active-item-stock","active-item-price","active-item-cost","active-item-sku"].forEach(id => document.getElementById(id).textContent = "-"); return; }
  const isLow = prod.stock <= (prod.reorder || 0);
  nameEl.textContent = prod.name; statusEl.textContent = prod.stock <= 0 ? "Out of Stock" : (isLow ? "Low Stock" : "In Stock"); statusEl.className = "pill " + (isLow ? "low" : "ok");
  document.getElementById("active-item-stock").textContent = `${prod.stock} ${prod.unit}`; document.getElementById("active-item-price").textContent = prod.price; document.getElementById("active-item-cost").textContent = prod.cost; document.getElementById("active-item-sku").textContent = prod.sku || "-";
  const url = prod.hasImage ? await getItemImageUrl(prod.id) : "";
  if (url) { imgEl.src = url; img.classList.remove("hidden"); } else imgEl.classList.add("hidden");
}

function renderCart() {
  const { subtotal, discount, tax, total } = calcCartTotals();
  const method = document.getElementById("pay-method").value, paidInput = document.getElementById("paid-amount"), paid = Number(paidInput.value || 0);
  const change = method === "CASH" ? Math.max(0, paid - total) : 0;
  document.getElementById("cart-list").innerHTML = cart.map(c => `<div class="cart-row" data-pid="${c.id}"><span>${escapeHtml(c.name)} (${c.price}) = <strong>${(c.price * c.qty).toLocaleString()}</strong></span><div><button class="small-btn" data-qty="-1">-</button><strong> ${c.qty} </strong><button class="small-btn green" data-qty="1">+</button></div></div>`).join("") || "<p>Cart empty</p>";
  document.getElementById("cart-sub").textContent = subtotal.toLocaleString();
  document.getElementById("cart-disc").textContent = discount.toLocaleString();
  document.getElementById("cart-tax").textContent = tax.toLocaleString();
  document.getElementById("cart-total").textContent = total.toLocaleString();
  document.getElementById("cart-change").textContent = change.toLocaleString();
  document.getElementById("pay-short-note").textContent = (total > 0 && method === "CASH" && paidInput.value !== "" && paid < total) ? `ပေးငွေ ${(total - paid).toLocaleString()} လိုနေသေးသည်` : "";
}

function inRange(iso) { const d = iso.slice(0, 10), from = document.getElementById("fin-from").value, to = document.getElementById("fin-to").value; return (!from || d >= from) && (!to || d <= to); }

function renderFinance() {
  const sales = db.sales.filter(s => s.status !== "REFUNDED" && inRange(s.date));
  const entries = db.ledger.filter(e => inRange(e.date));
  const grossSales = sales.reduce((s, x) => s + x.total, 0);
  const cashSum = sales.filter(x => x.method === "CASH").reduce((s, x) => s + x.total, 0);
  const paySum = sales.filter(x => x.method === "PAY").reduce((s, x) => s + x.total, 0);
  const cardSum = sales.filter(x => x.method === "CARD").reduce((s, x) => s + x.total, 0);
  const creditDue = sales.filter(x => x.method === "CREDIT").reduce((s, x) => s + x.total, 0);
  const cogs = sales.reduce((s, x) => s + (x.cogs || 0), 0);
  const otherIncome = entries.filter(e => e.type === "INCOME").reduce((s, x) => s + x.amount, 0);
  const totalExpense = entries.filter(e => e.type !== "INCOME").reduce((s, x) => s + x.amount, 0);
  const stockVal = db.products.reduce((s, p) => s + p.cost * p.stock, 0);
  const netProfit = (grossSales + otherIncome - cogs) - totalExpense;

  document.getElementById("finance-summary").innerHTML = `
    <p>Sales: <strong>${grossSales.toLocaleString()}</strong> (Cash: ${cashSum.toLocaleString()} | Pay: ${paySum.toLocaleString()} | Card: ${cardSum.toLocaleString()} | Credit: ${creditDue.toLocaleString()})</p>
    <p>Other Income: <strong>${otherIncome.toLocaleString()}</strong> | Expenses (incl. PO): <strong>${totalExpense.toLocaleString()}</strong> | COGS: <strong>${cogs.toLocaleString()}</strong></p>
    <p>Net Profit: <strong>${netProfit.toLocaleString()}</strong> | Stock Valuation: <strong>${stockVal.toLocaleString()}</strong></p>
  `;
}

function renderProductsGrid() {
  const q = (document.getElementById("search-item").value || "").toLowerCase(), cat = document.getElementById("filter-cat").value;
  const filtered = db.products.filter(p => (cat === "ALL" || p.category === cat) && (p.name.toLowerCase().includes(q) || String(p.sku || "").toLowerCase().includes(q)));
  document.getElementById("sales-products").innerHTML = filtered.map(p => `<button class="item-btn ${p.id === activeProductId ? "selected" : ""} ${p.stock <= p.reorder ? "low" : ""}" onclick="addToCart('${p.id}')">${p.hasImage ? `<img class="item-thumb hidden" data-pid="${p.id}" alt="${escapeHtml(p.name)}" />` : ""}<strong>${escapeHtml(p.name)}</strong><br><small>${escapeHtml(p.sku || "")}</small><br>${p.price} / ${escapeHtml(p.unit)} | Stock: <strong>${p.stock}</strong></button>`).join("");
  hydrateVisibleImages();
}

function renderAll() {
  document.title = db.shop?.name || "X-Mart Pro";
  document.getElementById("header-shop-name").textContent = db.shop?.name || "X-Mart Pro";
  document.getElementById("app-version-label").textContent = `${APP_VERSION} • Schema v${SCHEMA_VERSION} (X-Mart Pro)`;
  document.getElementById("shop-name").value = db.shop?.name || "";
  document.getElementById("shop-phone").value = db.shop?.phone || "";
  document.getElementById("shop-address").value = db.shop?.address || "";
  document.getElementById("shop-footer").value = db.shop?.footer || "";
  document.getElementById("cfg-tax").value = db.settings?.taxRate ?? 0;
  document.getElementById("cfg-currency").value = db.settings?.currency || "MMK";
  document.getElementById("cfg-width").value = db.settings?.receiptWidth || "58mm";
  document.getElementById("cfg-beep").checked = Boolean(db.settings?.beepOnScan ?? true);
  autoAddCheckbox.checked = Boolean(db.settings?.autoAddScan ?? true);

  const s = db.activeSession, badge = document.getElementById("session-badge");
  if (s) {
    badge.textContent = "Session: OPEN"; badge.classList.add("open");
    document.getElementById("session-status-title").textContent = `Session ဖွင့်ထားသည် (${s.id})`;
    document.getElementById("session-meta").textContent = `Open: ${new Date(s.openedAt).toLocaleTimeString()}`;
    document.getElementById("session-open-box").classList.add("hidden");
    document.getElementById("session-close-box").classList.remove("hidden");
    const expected = s.openingCash + s.cashSales + s.otherIncome - s.cashExpense;
    document.getElementById("session-live-stats").innerHTML = `Opening: <strong>${s.openingCash.toLocaleString()}</strong> | Cash: <strong>${s.cashSales.toLocaleString()}</strong> | Pay: <strong>${(s.paySales || 0).toLocaleString()}</strong> | Card: <strong>${(s.cardSales || 0).toLocaleString()}</strong> | Credit: <strong>${(s.creditSales || 0).toLocaleString()}</strong> | +Income: <strong>${s.otherIncome.toLocaleString()}</strong> | -Exp: <strong>${s.cashExpense.toLocaleString()}</strong> | Expected Cash: <strong>${expected.toLocaleString()}</strong>`;
  } else {
    badge.textContent = "Session: CLOSED"; badge.classList.remove("open");
    document.getElementById("session-status-title").textContent = "Session ပိတ်ထားသည် (Closed)";
    document.getElementById("session-meta").textContent = "Checkout အတွက် Open နှိပ်ပါ";
    document.getElementById("session-open-box").classList.remove("hidden");
    document.getElementById("session-close-box").classList.add("hidden");
  }

  const cat = document.getElementById("filter-cat").value, cats = [...new Set(db.products.map(p => p.category))];
  document.getElementById("filter-cat").innerHTML = `<option value="ALL">All Categories</option>` + cats.map(c => `<option ${c === cat ? "selected" : ""}>${escapeHtml(c)}</option>`).join("");
  document.getElementById("cat-datalist").innerHTML = cats.map(c => `<option value="${escapeHtml(c)}">`).join("");
  const lowCount = db.products.filter(p => p.stock <= p.reorder).length;
  document.getElementById("alert-badge").textContent = lowCount ? `Low Stock: ${lowCount}` : "";

  const custOpts = `<option value="">Walk-in Customer</option>` + db.customers.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("");
  document.getElementById("customer-select").innerHTML = custOpts;
  document.getElementById("po-vendor-select").innerHTML = `<option value="">-- Vendor ရွေးပါ (Optional) --</option>` + db.vendors.map(v => `<option value="${v.id}">${escapeHtml(v.name)}</option>`).join("");

  renderActiveStockCard(db.products.find(p => p.id === activeProductId) || db.products[0] || null);
  renderProductsGrid();

  document.getElementById("held-bills").innerHTML = db.heldBills.map(h => `<button class="small-btn sky" onclick="resumeBill('${h.id}')">Resume ${h.id} (${h.items.length})</button>`).join(" ");
  document.getElementById("sales-history").innerHTML = db.sales.slice().reverse().slice(0, 20).map(s => `<div class="list-row"><div><strong>${s.id}</strong> (${escapeHtml(s.customer)}, ${s.method}) — ${Number(s.total).toLocaleString()} | Paid ${Number(s.paid ?? s.total).toLocaleString()} | Chg ${Number(s.change ?? 0).toLocaleString()} [${s.status}]</div><div><button class="small-btn sky" data-action="receipt" data-id="${s.id}">Receipt</button>${s.status !== "REFUNDED" ? `<button class="small-btn dark" data-action="refund" data-id="${s.id}">Refund</button>` : ""}</div></div>`).join("");

  document.getElementById("inventory-list").innerHTML = db.products.map(p => `<div class="card list-row"><div class="inv-left">${p.hasImage ? `<img class="inv-thumb hidden" data-pid="${p.id}" alt="${escapeHtml(p.name)}" />` : ""}<div><strong>${escapeHtml(p.name)}</strong> (${escapeHtml(p.category)}) — Cost: ${p.cost}, Price: ${p.price}, <strong>Stock: ${p.stock} ${escapeHtml(p.unit)}</strong></div></div><button class="small-btn green" onclick="editProduct('${p.id}')">Edit</button></div>`).join("");
  hydrateVisibleImages();

  const opts = db.products.map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("");
  document.getElementById("po-product").innerHTML = opts; document.getElementById("adj-product").innerHTML = opts;
  document.getElementById("po-list").innerHTML = db.pos.slice().reverse().map(po => `<div class="card list-row"><div><strong>${po.id}</strong> — ${escapeHtml(po.supplier)} | ${escapeHtml(po.product)} x${po.qty} (${po.cost}) <strong>[${po.status}]</strong></div><div>${po.status === "DRAFT" ? `<button class="small-btn green" onclick="receivePO('${po.id}')">Receive</button> <button class="small-btn" onclick="deleteDraftPO('${po.id}')">Del</button>` : ""}</div></div>`).join("");

  const incSum = db.ledger.filter(x => x.type === "INCOME").reduce((s, x) => s + x.amount, 0);
  const expSum = db.ledger.filter(x => x.type !== "INCOME").reduce((s, x) => s + x.amount, 0);
  document.getElementById("ledger-totals").innerHTML = `Other Income: <strong>${incSum.toLocaleString()}</strong> | Expenses (incl. PO): <strong>${expSum.toLocaleString()}</strong> | Net Ledger: <strong>${(incSum - expSum).toLocaleString()}</strong>`;
  document.getElementById("ledger-list").innerHTML = db.ledger.slice().reverse().map(x => `<div class="card list-row"><div><span class="tag ${x.type === "INCOME" ? "income" : "expense"}">${x.type}</span> <strong>[${escapeHtml(x.category)}]</strong> ${escapeHtml(x.title)} <small>(${new Date(x.date).toLocaleDateString()})</small></div><div><strong>${Number(x.amount).toLocaleString()}</strong> <button class="small-btn" onclick="deleteLedgerEntry('${x.id}')">Del</button></div></div>`).join("");

  document.getElementById("customer-list").innerHTML = db.customers.map(c => `<div class="list-row"><div><strong>${escapeHtml(c.name)}</strong> — ${escapeHtml(c.phone || "-")} | Limit: ${Number(c.creditLimit || 0).toLocaleString()}</div><button class="small-btn sky" onclick="editCustomer('${c.id}')">Edit</button></div>`).join("") || "<p>No customers yet</p>";
  document.getElementById("vendor-list").innerHTML = db.vendors.map(v => `<div class="list-row"><div><strong>${escapeHtml(v.name)}</strong> — ${escapeHtml(v.phone || "-")} | ${escapeHtml(v.note || "")}</div><button class="small-btn sky" onclick="editVendor('${v.id}')">Edit</button></div>`).join("") || "<p>No vendors yet</p>";

  document.getElementById("session-history").innerHTML = db.sessions.slice().reverse().map(x => `<div class="list-row"><small><strong>${x.id}</strong> Cash ${Number(x.cashSales || 0).toLocaleString()} | Pay ${Number(x.paySales || 0).toLocaleString()} | Card ${Number(x.cardSales || 0).toLocaleString()} | Diff <strong>${Number(x.diff || 0).toLocaleString()}</strong></small><button class="small-btn sky" data-sid="${x.id}">Print</button></div>`).join("") || "<p>No closed sessions yet</p>";
  document.getElementById("audit-list").innerHTML = db.audit.slice(0, 35).map(a => `<div class="list-row"><small>${new Date(a.at).toLocaleString()} — ${escapeHtml(a.msg)}</small></div>`).join("");

  renderCart(); renderFinance(); renderAccount();
}

document.getElementById("search-item").oninput = renderProductsGrid;
document.getElementById("filter-cat").onchange = renderProductsGrid;
renderAll();
