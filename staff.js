import { firebaseAuth as auth, firebaseFunctions as functions, firebaseAuthPersistenceReady as authPersistence, FirebaseAuthAPI, FirebaseFunctionsAPI } from "./firebase-client.js?v=20261123-persistent-auth-v1";
const { signInWithEmailAndPassword, sendPasswordResetEmail, onAuthStateChanged, signOut } = FirebaseAuthAPI;
const { httpsCallable } = FirebaseFunctionsAPI;
const $ = id => document.getElementById(id);
const loginPanel = $("loginPanel");
const deskPanel = $("deskPanel");
const authMessage = $("authMessage");
const orderSoundButton = $("orderSoundButton");
const newOrderAlert = $("newOrderAlert");
const emailForm = $("emailForm");
const logoutButton = $("logoutButton");
const ordersPanel = $("ordersPanel");
const newOrderPanel = $("newOrderPanel");
const salesPanel = $("salesPanel");
const historyPanel = $("historyPanel");
const availabilityPanel = $("availabilityPanel");
const ordersList = $("ordersList");
const orderMessage = $("orderMessage");
let orders = [];
let historyOrders = [];
let knownOnlineOrderIds = null;
let ordersLoading = false;
const ORDER_SOUND_PREFERENCE_KEY = "chStaffOrderSoundEnabled";
let orderSoundEnabled = readOrderSoundPreference();
let orderAudioContext = null;
let orderChimeNodes = [];
let orderAlertTimeout = null;
let activeTab = "online";
let activeStatusFilter = "all";
let cart = [];
let pendingWalkinRequestId = null;
let editingWalkinOrderId = null;
let activeStaffUid = "";
let restoringWalkinDraft = false;
let walkinDraftTimer = null;
let restoredBenefitSelection = null;
let walkinPointRates = { regular: 10, combo: 20 };

const money = value => `₹${Number(value || 0).toLocaleString("en-IN")}`;
const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const readableOrderNumber = order => {
  if (order.orderNumber) return order.orderNumber;
  const prefix = order.source === "walk-in" ? "WK" : order.orderType === "pickup" ? "PK" : "DL";
  return `${prefix}-${String(order.id || "").slice(-4).toUpperCase()}`;
};
const orderDate = value => value ? new Date(value).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "Time unavailable";

emailForm.addEventListener("submit", async event => {
  event.preventDefault();
  authMessage.textContent = "";
  const button = $("emailSignInButton");
  button.disabled = true;
  button.textContent = "Signing in…";
  try {
    await authPersistence;
    await signInWithEmailAndPassword(auth, $("emailInput").value.trim().toLowerCase(), $("passwordInput").value);
  } catch (error) {
    authMessage.textContent = error.code === "auth/invalid-credential" ? "Email or password is incorrect, or this email has not been given Staff access." : (error.message || "Could not sign in. Please try again.");
  } finally {
    button.disabled = false;
    button.textContent = "Sign in to Staff Desk";
  }
});

$("forgotPasswordButton").addEventListener("click", async () => {
  const email = $("emailInput").value.trim().toLowerCase();
  if (!email) { authMessage.textContent = "Enter your staff email first."; return; }
  try { await sendPasswordResetEmail(auth, email); authMessage.textContent = "If this email is registered, password reset instructions have been sent."; }
  catch (error) { authMessage.textContent = error.message || "Could not send reset instructions."; }
});
logoutButton.addEventListener("click", () => signOut(auth));

async function showDesk(user) {
  if (!user) {
    loginPanel.hidden = false;
    deskPanel.hidden = true;
    logoutButton.hidden = true;
    return;
  }
  try {
    await authPersistence;
    let token = await user.getIdTokenResult();
    if (token.claims.staff !== true && token.claims.admin !== true) token = await user.getIdTokenResult(true);
    const emailTeamSignInReady = Boolean(user.email && user.emailVerified && user.providerData?.some(provider => provider.providerId === "password") && !user.phoneNumber);
    if (token.claims.staff !== true || !emailTeamSignInReady) {
      await signOut(auth);
      loginPanel.hidden = false;
      deskPanel.hidden = true;
      authMessage.textContent = token.claims.staff === true ? "Complete Team Email Setup first. Staff access requires a verified email and password; phone OTP accounts belong to customers." : "This account does not have staff access. Ask the administrator to enable it.";
      return;
    }
    loginPanel.hidden = true;
    deskPanel.hidden = false;
    logoutButton.hidden = false;
    activeStaffUid = user.uid;
    $("staffPhone").textContent = user.email || "Staff account";
    restoreWalkinDraft();
    await Promise.all([loadOrders(), loadOrderingStatus()]);
  } catch (error) {
    loginPanel.hidden = false;
    deskPanel.hidden = true;
    authMessage.textContent = "Could not verify staff access. Please refresh and sign in again.";
  }
}
onAuthStateChanged(auth, showDesk);

async function loadOrders() {
  if (ordersLoading) return;
  ordersLoading = true;
  try {
    const result = await httpsCallable(functions, "staffListOrders")({});
    const nextOrders = Array.isArray(result.data?.orders) ? result.data.orders : [];
    const incomingOnlineOrders = knownOnlineOrderIds === null
      ? []
      : nextOrders.filter(order => order.source !== "walk-in" && !knownOnlineOrderIds.has(order.id));
    if (knownOnlineOrderIds === null) knownOnlineOrderIds = new Set();
    nextOrders.filter(order => order.source !== "walk-in").forEach(order => knownOnlineOrderIds.add(order.id));
    while (knownOnlineOrderIds.size > 500) knownOnlineOrderIds.delete(knownOnlineOrderIds.values().next().value);
    orders = nextOrders;
    renderOrders();
    const onlineToday = nextOrders.filter(order => order.source !== "walk-in").length;
    const walkInToday = nextOrders.length - onlineToday;
    $("orderStatusMessage").textContent = `${onlineToday} online · ${walkInToday} walk-in · refreshed ${new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" }).format(new Date())}`;
    if (incomingOnlineOrders.length) {
      announceNewOnlineOrders(incomingOnlineOrders);
    }
  } catch (error) {
    console.error("Staff order inbox request failed:", error);
    orders = [];
    renderOrders();
    const failureCode = String(error.code || error.name || "unknown").replace(/^functions\//, "");
    $("orderStatusMessage").textContent = error.code === "functions/permission-denied"
      ? "Staff access is required to load today’s orders. Ask an administrator to check this account."
      : `Today’s orders could not load (${escapeHtml(failureCode)}). Check your connection, then use Refresh data to try again.`;
    ordersList.innerHTML = `<p class="message">${escapeHtml(error.code === "functions/permission-denied" ? "Staff access is required. Sign out and ask the administrator to check your account." : `Orders could not load (${failureCode}). Check your connection and try again.`)}</p>`;
  } finally {
    ordersLoading = false;
  }
}

function mumbaiDateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const part = type => parts.find(value => value.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}
function shiftDateKey(key, days) {
  const [year, month, day] = key.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}
function historyDateRange() {
  const mode = $("historyPeriod").value;
  const today = mumbaiDateKey();
  if (mode === "custom") return { startDate: $("historyStart").value, endDate: $("historyEnd").value };
  if (mode === "yesterday") return { startDate: shiftDateKey(today, -1), endDate: shiftDateKey(today, -1) };
  if (mode === "week") {
    const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
    const monday = shiftDateKey(today, -((weekday + 6) % 7));
    return { startDate: monday, endDate: today };
  }
  if (mode === "month") return { startDate: `${today.slice(0, 7)}-01`, endDate: today };
  return { startDate: today, endDate: today };
}
function updateHistoryDateControls() {
  const custom = $("historyPeriod").value === "custom";
  $("historyStartWrap").hidden = !custom;
  $("historyEndWrap").hidden = !custom;
}
async function loadOrderHistory() {
  const range = historyDateRange();
  if (!range.startDate || !range.endDate || range.startDate > range.endDate) {
    $("historyStatusMessage").textContent = "Choose a valid start and end date.";
    return;
  }
  $("historyApply").disabled = true;
  $("historyStatusMessage").textContent = "Loading order history…";
  try {
    const result = await httpsCallable(functions, "staffListOrders")(range);
    historyOrders = Array.isArray(result.data?.orders) ? result.data.orders : [];
    const areaSelect = $("historyArea");
    const selectedArea = areaSelect.value;
    const areas = [...new Set(historyOrders.map(order => String(order.area || (order.orderType === "pickup" ? "Store pickup" : "Walk-in counter") || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    areaSelect.innerHTML = '<option value="all">All areas</option>' + areas.map(area => `<option value="${escapeHtml(area)}">${escapeHtml(area)}</option>`).join("");
    if (areas.includes(selectedArea)) areaSelect.value = selectedArea;
    const itemSelect = $("historyItem");
    const selectedItem = itemSelect.value;
    const itemNames = [...new Set(historyOrders.flatMap(order => (order.items || []).map(item => String(item.name || "").trim())).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    itemSelect.innerHTML = '<option value="all">All items</option>' + itemNames.map(item => `<option value="${escapeHtml(item)}">${escapeHtml(item)}</option>`).join("");
    if (itemNames.includes(selectedItem)) itemSelect.value = selectedItem;
    const total = historyOrders.length;
    $("historyStatusMessage").textContent = `${total} order${total === 1 ? "" : "s"} · ${range.startDate} to ${range.endDate}${result.data?.truncated ? " · Showing up to 500; narrow the dates to see more." : ""}`;
    renderHistoryOrders();
  } catch (error) {
    $("historyStatusMessage").textContent = error.code === "functions/permission-denied" ? "Staff access is required to view order history." : "Order history could not load. Check the dates and connection, then retry.";
    $("historyOrdersList").innerHTML = '<p class="muted">Could not load these records.</p>';
  } finally {
    $("historyApply").disabled = false;
  }
}
function renderHistoryOrders() {
  const source = $("historySource").value;
  const status = $("historyStatus").value;
  const payment = $("historyPayment").value;
  const area = $("historyArea").value;
  const item = $("historyItem").value;
  const timeStart = $("historyTimeStart").value;
  const timeEnd = $("historyTimeEnd").value;
  const query = $("historySearch").value.trim().toLowerCase();
  const shown = historyOrders.filter(order => {
    if (source !== "all" && (source === "walk-in" ? order.source !== "walk-in" : order.source === "walk-in")) return false;
    if (status !== "all" && String(order.status || "new").toLowerCase() !== status) return false;
    if (payment !== "all" && String(order.paymentStatus || "pending").toLowerCase() !== payment) return false;
    const location = String(order.area || (order.orderType === "pickup" ? "Store pickup" : "Walk-in counter"));
    if (area !== "all" && location !== area) return false;
    if (item !== "all" && !(order.items || []).some(line => String(line.name || "") === item)) return false;
    if ((timeStart || timeEnd) && !order.createdAt) return false;
    if ((timeStart || timeEnd) && order.createdAt) {
      const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(order.createdAt));
      const time = `${parts.find(part => part.type === "hour")?.value || "00"}:${parts.find(part => part.type === "minute")?.value || "00"}`;
      if (timeStart && timeEnd && timeStart <= timeEnd && (time < timeStart || time > timeEnd)) return false;
      if (timeStart && timeEnd && timeStart > timeEnd && time < timeStart && time > timeEnd) return false;
      if (timeStart && !timeEnd && time < timeStart) return false;
      if (!timeStart && timeEnd && time > timeEnd) return false;
    }
    return !query || [order.id, readableOrderNumber(order), order.customerName, order.mobile, order.area, order.address, ...(order.items || []).map(item => item.name)].some(value => String(value || "").toLowerCase().includes(query));
  });
  if (!shown.length) {
    $("historyOrdersList").innerHTML = '<div class="cart-empty">No orders match these history filters.</div>';
    $("historyExport").disabled = true;
    return;
  }
  $("historyExport").disabled = false;
  $("historyOrdersList").innerHTML = shown.map(order => {
    const mode = order.source === "walk-in" ? "Walk-in" : order.orderType === "pickup" ? "Online pickup" : "Online delivery";
    const items = (order.items || []).map(item => `${escapeHtml(item.name)} × ${Number(item.qty) || 1}`).join(" · ");
    const address = order.orderType === "pickup" ? "Store pickup" : [order.addressLabel, order.address, order.landmark ? `Near ${order.landmark}` : "", order.area].filter(Boolean).join(", ");
    return `<article class="history-order-card"><div><strong>${escapeHtml(readableOrderNumber(order))}</strong><span class="status-badge">${escapeHtml(order.status || "new")}</span></div><p>${escapeHtml(orderDate(order.createdAt))} · ${escapeHtml(mode)} · ${escapeHtml(order.paymentStatus || "pending")} · ${escapeHtml(order.paymentMethod || "—")}</p><p><b>${escapeHtml(order.customerName || "Customer")}</b>${order.mobile ? ` · ${escapeHtml(order.mobile)}` : ""} <strong class="history-total">${money(order.total)}</strong></p><p>${items || "No item details"}</p>${address ? `<details><summary>View address / pickup details</summary><p>${escapeHtml(address)}</p></details>` : ""}</article>`;
  }).join("");
}
function excelXmlEscape(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function downloadHistoryExcel() {
  const source = $("historySource").value;
  const status = $("historyStatus").value;
  const payment = $("historyPayment").value;
  const area = $("historyArea").value;
  const item = $("historyItem").value;
  const query = $("historySearch").value.trim().toLowerCase();
  const timeStart = $("historyTimeStart").value;
  const timeEnd = $("historyTimeEnd").value;
  const shown = historyOrders.filter(order => {
    if (source !== "all" && (source === "walk-in" ? order.source !== "walk-in" : order.source === "walk-in")) return false;
    if (status !== "all" && String(order.status || "new").toLowerCase() !== status) return false;
    if (payment !== "all" && String(order.paymentStatus || "pending").toLowerCase() !== payment) return false;
    const location = String(order.area || (order.orderType === "pickup" ? "Store pickup" : "Walk-in counter"));
    if (area !== "all" && location !== area) return false;
    if (item !== "all" && !(order.items || []).some(line => String(line.name || "") === item)) return false;
    if ((timeStart || timeEnd) && !order.createdAt) return false;
    if ((timeStart || timeEnd) && order.createdAt) {
      const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(order.createdAt));
      const time = `${parts.find(part => part.type === "hour")?.value || "00"}:${parts.find(part => part.type === "minute")?.value || "00"}`;
      if (timeStart && timeEnd && timeStart <= timeEnd && (time < timeStart || time > timeEnd)) return false;
      if (timeStart && timeEnd && timeStart > timeEnd && time < timeStart && time > timeEnd) return false;
      if (timeStart && !timeEnd && time < timeStart) return false;
      if (!timeStart && timeEnd && time > timeEnd) return false;
    }
    return !query || [order.id, readableOrderNumber(order), order.customerName, order.mobile, location, order.address, ...(order.items || []).map(line => line.name)].some(value => String(value || "").toLowerCase().includes(query));
  });
  if (!shown.length) return;
  const headers = ["Date", "Time (IST)", "Order ID", "Type", "Status", "Customer", "Mobile", "Area / location", "Address", "Payment method", "Payment status", "Items", "Subtotal (₹)", "Discount (₹)", "Delivery (₹)", "Order total (₹)"];
  const textCell = value => `<Cell><Data ss:Type="String">${excelXmlEscape(value)}</Data></Cell>`;
  const numberCell = value => `<Cell><Data ss:Type="Number">${Number(value) || 0}</Data></Cell>`;
  const rows = [`<Row>${headers.map(textCell).join("")}</Row>`, ...shown.map(order => {
    const date = order.createdAt ? new Date(order.createdAt) : null;
    const dateText = date ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(date) : "";
    const timeText = date ? new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date) : "";
    const mode = order.source === "walk-in" ? "Walk-in" : order.orderType === "pickup" ? "Online pickup" : "Online delivery";
    const place = order.area || (order.orderType === "pickup" ? "Store pickup" : "Walk-in counter");
    const address = order.orderType === "pickup" ? "Store pickup" : [order.addressLabel, order.address, order.landmark, order.area].filter(Boolean).join(", ");
    const items = (order.items || []).map(line => `${line.name} × ${Number(line.qty) || 1}`).join(" | ");
    return `<Row>${[dateText, timeText, readableOrderNumber(order), mode, order.status || "new", order.customerName || "Customer", order.mobile || "", place, address, order.paymentMethod || "", order.paymentStatus || "pending", items].map(textCell).join("")}${[order.subtotal, order.discountAmount, order.deliveryCharge, order.total].map(numberCell).join("")}</Row>`;
  })];
  const xml = `<?xml version="1.0" encoding="UTF-8"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Orders"><Table>${rows.join("")}</Table></Worksheet></Workbook>`;
  const blob = new Blob(["\ufeff", xml], { type: "application/vnd.ms-excel;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `craving-heaven-orders-${mumbaiDateKey()}.xls`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
$("historyExport").addEventListener("click", downloadHistoryExcel);
$("historyPeriod").addEventListener("change", updateHistoryDateControls);
$("historyApply").addEventListener("click", loadOrderHistory);
["historySource", "historyStatus", "historyPayment", "historyArea", "historyItem", "historyTimeStart", "historyTimeEnd"].forEach(id => $(id).addEventListener("change", renderHistoryOrders));
$("historySearch").addEventListener("input", renderHistoryOrders);
updateHistoryDateControls();

function playOrderChime() {
  if (!orderSoundEnabled || !orderAudioContext || orderAudioContext.state !== "running") return;
  stopOrderChime();
  const notes = [
    { frequency: 784, offset: 0 },
    { frequency: 988, offset: 0.2 },
    { frequency: 1318, offset: 0.4 },
    { frequency: 988, offset: 0.92 },
    { frequency: 1318, offset: 1.12 },
    { frequency: 1568, offset: 1.32 }
  ];
  const start = orderAudioContext.currentTime + 0.04;
  for (let repeat = 0; repeat < 3; repeat += 1) {
    for (const note of notes) {
      const oscillator = orderAudioContext.createOscillator();
      const gain = orderAudioContext.createGain();
      const noteStart = start + repeat * 1.68 + note.offset;
      const noteEnd = noteStart + 0.3;
      oscillator.type = "triangle";
      oscillator.frequency.setValueAtTime(note.frequency, noteStart);
      gain.gain.setValueAtTime(0.0001, noteStart);
      gain.gain.exponentialRampToValueAtTime(0.84, noteStart + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, noteStart + 0.28);
      oscillator.connect(gain);
      gain.connect(orderAudioContext.destination);
      oscillator.start(noteStart);
      oscillator.stop(noteEnd);
      orderChimeNodes.push(oscillator);
    }
  }
}

function stopOrderChime() {
  if (!orderAudioContext || !orderChimeNodes.length) return;
  const stopAt = orderAudioContext.currentTime + 0.01;
  for (const oscillator of orderChimeNodes) {
    try { oscillator.stop(stopAt); } catch {}
  }
  orderChimeNodes = [];
}

function readOrderSoundPreference() {
  try {
    const savedPreference = localStorage.getItem(ORDER_SOUND_PREFERENCE_KEY);
    return savedPreference === null || savedPreference === "true";
  } catch {
    return true;
  }
}

function saveOrderSoundPreference(enabled) {
  try { localStorage.setItem(ORDER_SOUND_PREFERENCE_KEY, String(enabled)); } catch {}
}

function updateOrderSoundButton() {
  if (!orderSoundButton) return;
  orderSoundButton.setAttribute("aria-pressed", String(orderSoundEnabled));
  if (!orderSoundEnabled) {
    orderSoundButton.textContent = "🔕 Order sound off";
    orderSoundButton.title = "Turn on new online order sounds";
    return;
  }
  if (!(window.AudioContext || window.webkitAudioContext)) {
    orderSoundButton.textContent = "🔔 Sound unavailable";
    orderSoundButton.title = "This browser does not support order sounds";
    return;
  }
  const audioIsRunning = orderAudioContext?.state === "running";
  orderSoundButton.textContent = audioIsRunning ? "🔔 Order sound on · Test" : "🔔 Sound on · tap to activate";
  orderSoundButton.title = audioIsRunning
    ? "Tap to test the sound; tap again to turn it off"
    : "Sound is on; tap or press a key after refresh if your browser pauses audio";
}

async function activateOrderSoundFromGesture(event) {
  if (event?.target && orderSoundButton?.contains(event.target)) return;
  if (!orderSoundEnabled || orderAudioContext?.state === "running") return;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) {
    updateOrderSoundButton();
    return;
  }
  try {
    orderAudioContext ||= new AudioContextClass();
    await orderAudioContext.resume();
    if (!orderSoundEnabled) return;
    updateOrderSoundButton();
    if (orderAudioContext.state === "running" && newOrderAlert && !newOrderAlert.hidden) playOrderChime();
  } catch (error) {
    console.warn("Could not resume order sound:", error);
    updateOrderSoundButton();
  }
}

document.addEventListener("pointerdown", activateOrderSoundFromGesture, true);
document.addEventListener("keydown", activateOrderSoundFromGesture, true);
updateOrderSoundButton();

function announceNewOnlineOrders(newOrders) {
  const count = newOrders.length;
  const latestOrder = newOrders[0];
  const orderLabel = latestOrder ? ` ${readableOrderNumber(latestOrder)}` : "";
  newOrderAlert.textContent = count === 1
    ? `🔔 NEW ONLINE ORDER${orderLabel} — please check the order inbox.`
    : `🔔 ${count} NEW ONLINE ORDERS — please check the order inbox.`;
  newOrderAlert.hidden = false;
  clearTimeout(orderAlertTimeout);
  orderAlertTimeout = setTimeout(() => { newOrderAlert.hidden = true; }, 20000);
  playOrderChime();
}

orderSoundButton.addEventListener("click", async () => {
  if (orderSoundEnabled && orderAudioContext?.state === "running") {
    orderSoundEnabled = false;
    saveOrderSoundPreference(false);
    stopOrderChime();
    updateOrderSoundButton();
    return;
  }
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) {
    updateOrderSoundButton();
    return;
  }
  orderSoundEnabled = true;
  saveOrderSoundPreference(true);
  try {
    orderAudioContext ||= new AudioContextClass();
    await orderAudioContext.resume();
    updateOrderSoundButton();
    playOrderChime();
  } catch (error) {
    console.warn("Could not enable order sound:", error);
    updateOrderSoundButton();
  }
});
function renderTodaySales(data) {
  const date = data?.date ? new Date(`${data.date}T12:00:00+05:30`) : new Date();
  $("salesDate").textContent = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }).format(date);
  $("todayTotalSales").textContent = money(data?.total?.sales);
  $("todayTotalOrders").textContent = `${Number(data?.total?.orders || 0)} orders`;
  $("todayOnlineSales").textContent = money(data?.online?.sales);
  $("todayOnlineOrders").textContent = `${Number(data?.online?.orders || 0)} orders`;
  $("todayWalkInSales").textContent = money(data?.walkIn?.sales);
  $("todayWalkInOrders").textContent = `${Number(data?.walkIn?.orders || 0)} orders`;
  $("salesStatus").textContent = "Totals refreshed just now.";
}

async function loadTodaySales() {
  $("salesStatus").textContent = "Loading today’s orders…";
  try {
    const result = await httpsCallable(functions, "staffGetTodaySales")({});
    renderTodaySales(result.data || {});
  } catch (error) {
    $("salesStatus").textContent = error.code === "functions/permission-denied"
      ? "Staff access is required to view sales."
      : "Today’s sales could not load. Check the connection and try again.";
  }
}

$("refreshButton").addEventListener("click", () => {
  if (activeTab === "history") loadOrderHistory(); else loadOrders();
  loadTodaySales();
  loadOrderingStatus();
});

function renderOrderingStatus(data) {
  const status = data || {};
  const summary = $("staffAvailabilitySummary");
  const message = $("staffAvailabilityMessage");
  summary.textContent = status.adminMode === "closed"
    ? "ONLINE ORDERS CLOSED BY ADMIN"
    : status.paused && status.staffEnabled
    ? "ONLINE ORDERS PAUSED · HIGH ORDER VOLUME"
    : status.adminMode === "online"
      ? "ONLINE ORDERS OPEN · ADMIN CONTROL"
    : status.acceptingOnlineOrders
      ? "ONLINE ORDERS OPEN"
      : status.staffEnabled
        ? "STAFF STARTED · WAITING FOR STORE HOURS"
        : "ONLINE ORDERS OFF · STAFF START REQUIRED";
  summary.classList.toggle("is-paused", status.paused === true);
  summary.classList.toggle("is-open", status.acceptingOnlineOrders === true);
  summary.classList.toggle("is-closed", status.acceptingOnlineOrders !== true && status.paused !== true);
  message.textContent = status.adminMode === "closed"
    ? "Online orders are closed by an administrator. An administrator must reopen them; walk-in orders remain available."
    : status.adminMode === "online"
      ? "An administrator opened online ordering. You can stop or pause it here; it will not carry over to another day."
    : !status.staffEnabled
    ? "Online ordering stays off until a staff member starts it. A start lasts for today only, so it will never switch on automatically when store hours begin another day. Walk-in orders remain available."
    : status.paused
    ? "Customers cannot place website delivery or pickup orders while this rush pause is active. Walk-in orders remain available."
    : status.isOpen
      ? "Online orders are open. Stop them at any time; they will stay off until staff starts them again."
      : "Online ordering is started for today and will be available only during store hours. It will not carry over to another day.";
  $("startOnlineOrdersButton").hidden = status.staffEnabled === true;
  $("stopOnlineOrdersButton").hidden = status.staffEnabled !== true;
  $("pauseOnlineOrdersButton").hidden = status.staffEnabled !== true || status.paused === true;
  $("resumeOnlineOrdersButton").hidden = status.staffEnabled !== true || status.paused !== true;
}

async function loadOrderingStatus() {
  $("staffAvailabilitySummary").textContent = "Checking current status…";
  try {
    const result = await httpsCallable(functions, "getOrderingStatus")({});
    renderOrderingStatus(result.data || {});
    $("availabilityActionMessage").textContent = "";
  } catch (error) {
    $("staffAvailabilitySummary").textContent = "STATUS UNAVAILABLE";
    $("staffAvailabilityMessage").textContent = error.code === "functions/permission-denied"
      ? "Staff access is required to view order status."
      : "Could not load order status. Check the connection and retry.";
  }
}

async function setOnlineOrdersPaused(paused, button) {
  button.disabled = true;
  $("availabilityActionMessage").textContent = paused ? "Pausing online orders…" : "Resuming online orders…";
  try {
    const result = await httpsCallable(functions, "staffSetOnlineOrderingPaused")({ paused });
    renderOrderingStatus(result.data || {});
    $("availabilityActionMessage").textContent = paused
      ? "Online orders are paused for the rush."
      : "Online orders have resumed. Customers can order while the store is open.";
  } catch (error) {
    $("availabilityActionMessage").textContent = error.code === "functions/permission-denied"
      ? "Staff access is required to change online ordering."
      : error.message?.replace(/^FirebaseError:\s*/i, "") || "Could not update online order status. Please retry.";
  } finally {
    button.disabled = false;
  }
}

async function setOnlineOrdersEnabled(enabled, button) {
  button.disabled = true;
  $("availabilityActionMessage").textContent = enabled ? "Starting online ordering…" : "Stopping online ordering…";
  try {
    const result = await httpsCallable(functions, "staffSetOnlineOrderingEnabled")({ enabled });
    renderOrderingStatus(result.data || {});
    $("availabilityActionMessage").textContent = enabled
      ? "Online ordering is started for today. Customers can order only during store hours."
      : "Online ordering is off. It will stay off until staff starts it again.";
  } catch (error) {
    $("availabilityActionMessage").textContent = error.code === "functions/permission-denied"
      ? "Staff access is required to change online ordering."
      : error.message?.replace(/^FirebaseError:\s*/i, "") || "Could not update online order status. Please retry.";
  } finally {
    button.disabled = false;
  }
}

$("startOnlineOrdersButton").addEventListener("click", event => setOnlineOrdersEnabled(true, event.currentTarget));
$("stopOnlineOrdersButton").addEventListener("click", event => setOnlineOrdersEnabled(false, event.currentTarget));
$("pauseOnlineOrdersButton").addEventListener("click", event => setOnlineOrdersPaused(true, event.currentTarget));
$("resumeOnlineOrdersButton").addEventListener("click", event => setOnlineOrdersPaused(false, event.currentTarget));
$("refreshAvailabilityButton").addEventListener("click", loadOrderingStatus);
setInterval(() => {
  if (!deskPanel.hidden) {
    loadOrders();
    loadOrderingStatus();
  }
}, 15000);

function orderItemPriceDetails(item) {
  const quantity = Math.max(1, Number(item?.qty) || 1);
  const unitPrice = Math.max(0, Number(item?.price) || 0);
  const savedLineTotal = item?.lineTotal == null ? NaN : Number(item.lineTotal);
  const lineTotal = Number.isFinite(savedLineTotal) ? Math.max(0, savedLineTotal) : unitPrice * quantity;
  const isFree = item?.isWelcomeReward === true || item?.isFreeOffer === true || item?.isLoyaltyReward === true;
  const freeLabel = item?.isWelcomeReward ? "FIRST ORDER GIFT · FREE" : isFree ? "FREE" : "";
  return { quantity, unitPrice, lineTotal, isFree, freeLabel };
}

function orderComboContents(item) {
  if (item?.isCombo !== true) return [];
  if (Array.isArray(item.comboItems) && item.comboItems.length) return item.comboItems;
  return (window.COMBO_MENU_DATA || []).find(combo => combo.name === item.name)?.items || [];
}

function renderOrders() {
  const query = ($("orderSearch")?.value || "").trim().toLowerCase();
  const scopedOrders = orders.filter(order => activeTab === "walkin" ? order.source === "walk-in" : order.source !== "walk-in");
  const statusMatches = order => {
    const status = String(order.status || "new").toLowerCase();
    if (activeStatusFilter === "completed") return status === "completed" || status === "delivered" || status === "cancelled" || status === "canceled";
    return activeStatusFilter === "all" || status === activeStatusFilter;
  };
  const shown = scopedOrders.filter(statusMatches).filter(order => {
    if (!query) return true;
    return [order.id, readableOrderNumber(order), order.customerName, order.mobile, ...(order.items || []).map(item => item.name)].some(value => String(value || "").toLowerCase().includes(query));
  });
  $("onlineCount").textContent = orders.filter(order => order.source !== "walk-in").length;
  $("walkinCount").textContent = orders.filter(order => order.source === "walk-in").length;
  document.querySelectorAll("[data-status-filter]").forEach(button => {
    const filter = button.dataset.statusFilter;
    const count = scopedOrders.filter(order => {
      const status = String(order.status || "new").toLowerCase();
      return filter === "all" || (filter === "completed" ? status === "completed" || status === "delivered" || status === "cancelled" || status === "canceled" : status === filter);
    }).length;
    button.classList.toggle("active", filter === activeStatusFilter);
    button.setAttribute("aria-pressed", String(filter === activeStatusFilter));
    button.querySelector("span")?.remove();
    button.insertAdjacentHTML("beforeend", `<span>${count}</span>`);
  });
  if (!shown.length) {
    const kind = activeTab === "walkin" ? "walk-in" : "online";
    const filterLabel = activeStatusFilter === "all" ? "" : ` with status “${activeStatusFilter}”`;
    ordersList.innerHTML = `<div class="cart-empty">No ${kind} orders${filterLabel} have been placed today.</div>`;
    return;
  }
  ordersList.innerHTML = shown.map(order => {
    const customer = order.mobile ? `${order.customerName} · ${order.mobile}` : order.customerName;
    const fullAddress = [order.addressLabel, order.address, order.landmark ? `Near ${order.landmark}` : "", order.area].filter(Boolean).join(", ");
    const isWalkIn = order.source === "walk-in";
    const isPickup = order.orderType === "pickup";
    const loyaltyNote = order.loyaltyLinked ? `${Number(order.pointsAwarded ?? order.pointsToAward ?? 0)} Craving Points after ${isWalkIn || isPickup ? "completion" : "delivery"} · reward progress tracked` : "";
    const finishStatus = isWalkIn || isPickup ? "completed" : "delivered";
    const statusActions = { new: ["preparing", finishStatus, "cancelled"], preparing: ["ready", finishStatus, "cancelled"], ready: [finishStatus, "cancelled"] };
    const nextStatuses = statusActions[String(order.status || "new").toLowerCase()] || [];
    const statusControl = nextStatuses.length ? `<div class="order-status-control"><label><span class="sr-only">Update status for order ${escapeHtml(order.id)}</span><select data-status-select="${escapeHtml(order.id)}">${nextStatuses.map(status => `<option value="${status}">${status === "preparing" ? "Preparing" : status === "ready" ? "Ready for pickup" : status === "delivered" ? "Delivered" : status === "completed" ? "Completed" : "Cancelled"}</option>`).join("")}</select></label><button type="button" class="status-update-button" data-update-status="${escapeHtml(order.id)}">Update</button></div>` : "";
    const canMarkPaid = String(order.paymentStatus || "pending").toLowerCase() === "pending" && !["cancelled", "canceled"].includes(String(order.status || "").toLowerCase());
    const balanceDue = Math.max(0, Number(order.balanceDue ?? (canMarkPaid ? order.total : 0)));
    const paymentControl = canMarkPaid ? `<button class="payment-paid-button" type="button" data-mark-paid="${escapeHtml(order.id)}">Mark ₹${balanceDue.toLocaleString("en-IN")} paid</button>` : "";
    const canAddWalkinItems = isWalkIn && ["new", "preparing", "ready"].includes(String(order.status || "new").toLowerCase());
    const orderMode = isWalkIn ? "Walk-in" : isPickup ? "Online pickup" : "Online delivery";
    const itemRows = (order.items || []).map(item => {
      const pricing = orderItemPriceDetails(item);
      const includedItems = orderComboContents(item);
      const comboBreakdown = includedItems.length ? `<details class="order-combo-details"><summary>View ${includedItems.length} included items</summary><ul>${includedItems.map(comboItem => `<li>${escapeHtml(comboItem)}</li>`).join("")}</ul></details>` : "";
      return `<li class="order-price-line"><div><strong>${escapeHtml(item.name)}${pricing.freeLabel ? ` <em>${pricing.freeLabel}</em>` : ""}</strong>${comboBreakdown}<small>${money(pricing.unitPrice)} each × ${pricing.quantity}</small></div><strong class="order-line-total${pricing.isFree ? " free" : ""}">${pricing.isFree ? `FREE · ${money(pricing.lineTotal)}` : money(pricing.lineTotal)}</strong></li>`;
    }).join("");
    const addressBlock = !isPickup && fullAddress ? `<details class="order-address"><summary><span><b>${escapeHtml(order.addressLabel || "Delivery")}</b>${order.area ? ` · ${escapeHtml(order.area)}` : ""}</span><span class="address-toggle">View full address</span></summary><p>${escapeHtml(fullAddress)}</p></details>` : isPickup ? `<div class="order-pickup"><b>Store pickup</b><span>CRAVING HEAVEN · Pathanwadi</span></div>` : "";
    return `<article class="order-card"><div class="order-card-primary"><div class="order-card-title"><h3>Order <span class="order-number">${escapeHtml(readableOrderNumber(order))}</span></h3><span class="status-badge ${order.paymentStatus === "paid" ? "paid" : ""}">${escapeHtml(order.status)} · ${escapeHtml(order.paymentStatus || "pending")}</span></div><div class="order-meta"><span>${escapeHtml(orderDate(order.createdAt))}</span><span>${orderMode}</span><span>${escapeHtml(customer)}</span>${order.paymentMethod ? `<span>${escapeHtml(order.paymentMethod)}</span>` : ""}</div></div><div class="order-card-actions"><strong>${money(order.total)}</strong>${balanceDue ? `<small class="order-balance-due">Due ${money(balanceDue)}</small>` : ""}<div>${canAddWalkinItems ? `<button class="add-order-items-button" type="button" data-add-walkin-items="${escapeHtml(order.id)}">＋ Add items</button>` : ""}${paymentControl}<button class="print-button" type="button" data-print-order="${escapeHtml(order.id)}">Print invoice</button></div></div><div class="order-lines"><p class="order-items-heading">${(order.items || []).length} ${(order.items || []).length === 1 ? "item" : "items"} · unit price and line total</p><ul class="order-item-list">${itemRows || "<li>No item details recorded.</li>"}</ul>${addressBlock}${loyaltyNote ? `<p class="loyalty-order-note">✦ ${escapeHtml(loyaltyNote)}</p>` : ""}</div>${statusControl}</article>`;
  }).join("");
}
$("orderSearch").addEventListener("input", renderOrders);
document.querySelectorAll("[data-status-filter]").forEach(button => button.addEventListener("click", () => {
  activeStatusFilter = button.dataset.statusFilter;
  renderOrders();
}));

document.querySelectorAll("[data-tab]").forEach(button => button.addEventListener("click", () => {
  if (editingWalkinOrderId) cancelWalkinItemAddition(false);
  activeTab = button.dataset.tab;
  document.querySelectorAll("[data-tab]").forEach(tab => tab.classList.toggle("active", tab === button));
  ordersPanel.hidden = activeTab !== "online" && activeTab !== "walkin";
  historyPanel.hidden = activeTab !== "history";
  newOrderPanel.hidden = activeTab !== "new";
  salesPanel.hidden = activeTab !== "sales";
  availabilityPanel.hidden = activeTab !== "availability";
  if (activeTab === "sales") loadTodaySales();
  if (activeTab === "history") loadOrderHistory();
  if (activeTab === "availability") loadOrderingStatus();
  renderOrders();
}));

function printableInvoice(order) {
  const lines = (order.items || []).map(item => {
    const pricing = orderItemPriceDetails(item);
    const includedItems = orderComboContents(item);
    return `<tr class="invoice-item-row"><td><strong>${escapeHtml(item.name)}</strong>${pricing.freeLabel ? `<br><small>(${escapeHtml(pricing.freeLabel)})</small>` : ""}${includedItems.length ? `<ul class="invoice-combo-list">${includedItems.map(comboItem => `<li>${escapeHtml(comboItem)}</li>`).join("")}</ul>` : ""}<small>${money(pricing.unitPrice)} each × ${pricing.quantity}</small></td><td>${pricing.isFree ? `FREE · ${money(pricing.lineTotal)}` : money(pricing.lineTotal)}</td></tr>`;
  }).join("");
  const orderId = order.id || order.orderId;
  const orderNumber = readableOrderNumber(order);
  const customer = order.customerName || "Walk-in customer";
  const address = order.orderType === "pickup"
    ? "Pickup at CRAVING HEAVEN, Shop 10, Pearl Oasis Building, Pathanwadi, Malad East, Mumbai – 400097"
    : [order.addressLabel, order.address, order.landmark, order.area].filter(Boolean).join(", ");
  const orderMode = order.orderType === "walk-in" ? "Walk-in" : order.orderType === "pickup" ? "Online pickup" : "Online delivery";
  const completionLabel = order.orderType === "walk-in" || order.orderType === "pickup" ? "completion" : "delivery";
  const discount = Number(order.discountAmount || 0);
  $("invoice").innerHTML = `<div class="invoice-sheet"><h1>CRAVING HEAVEN</h1><p>Shop 10, Pearl Oasis Building, Pathanwadi, Malad East, Mumbai – 400097</p><p>7700929693</p><div class="invoice-rule"></div><div class="invoice-top"><span><b>Order</b><br>${escapeHtml(orderNumber)}</span><span><b>Date</b><br>${escapeHtml(orderDate(order.createdAt || new Date().toISOString()))}</span></div><p style="text-align:left"><b>${escapeHtml(orderMode)}</b><br>${escapeHtml(customer)}${order.mobile ? `<br>${escapeHtml(order.mobile)}` : ""}${address ? `<br>${escapeHtml(address)}` : ""}</p><table class="invoice-table"><thead><tr><th>Item</th><th>Amount</th></tr></thead><tbody>${lines}</tbody></table><div class="invoice-total"><span>Subtotal</span><span>${money(order.subtotal)}</span></div>${order.pointsRedeemed ? `<div class="invoice-total"><span>Craving Points redeemed (${Number(order.pointsRedeemed)})</span><span>−${money(order.pointsDiscount || 0)}</span></div>` : ""}${discount > Number(order.pointsDiscount || 0) ? `<div class="invoice-total"><span>Reward discount</span><span>−${money(discount - Number(order.pointsDiscount || 0))}</span></div>` : ""}${Number(order.deliveryCharge) ? `<div class="invoice-total"><span>Delivery</span><span>${money(order.deliveryCharge)}</span></div>` : ""}<div class="invoice-total grand"><span>Total</span><span>${money(order.total)}</span></div>${Number(order.balanceDue || 0) ? `<div class="invoice-total"><span>Balance due</span><span>${money(order.balanceDue)}</span></div>` : ""}<div class="invoice-rule"></div><div class="invoice-total"><span>Payment</span><span>${escapeHtml(order.paymentMethod || "—")} · ${escapeHtml(order.paymentStatus || "pending")}</span></div>${order.loyaltyLinked ? `<p style="text-align:left">Craving Points: ${Number(order.pointsAwarded ?? order.pointsToAward ?? 0)} after ${completionLabel}. Reward progress is tracked on completed orders.</p>` : ""}<p class="invoice-thanks">Thank you. Made with quality, served with love!</p></div>`;
  window.print();
}
ordersList.addEventListener("click", event => {
  const addItemsButton = event.target.closest("[data-add-walkin-items]");
  if (addItemsButton) {
    const order = orders.find(item => item.id === addItemsButton.dataset.addWalkinItems);
    if (order) beginWalkinItemAddition(order);
    return;
  }
  const paymentButton = event.target.closest("[data-mark-paid]");
  if (paymentButton) {
    const orderId = paymentButton.dataset.markPaid;
    const order = orders.find(item => item.id === orderId);
    if (!order) return;
    paymentButton.disabled = true;
    paymentButton.textContent = "Saving…";
    httpsCallable(functions, "staffMarkOrderPaid")({ orderId }).then(() => {
      order.paymentStatus = "paid";
      order.amountPaid = Number(order.total || 0);
      order.balanceDue = 0;
      renderOrders();
      $("orderStatusMessage").textContent = `Payment recorded for ${readableOrderNumber(order)}.`;
    }).catch(error => {
      paymentButton.disabled = false;
      paymentButton.textContent = "Mark paid";
      $("orderStatusMessage").textContent = error.code === "functions/failed-precondition"
        ? "Payment status changed or this order was cancelled. Refresh the order list."
        : "Could not record payment. Check the connection and retry.";
    });
    return;
  }
  const statusButton = event.target.closest("[data-update-status]");
  if (statusButton) {
    $("orderStatusMessage").textContent = "";
    const orderId = statusButton.dataset.updateStatus;
    const select = ordersList.querySelector(`[data-status-select="${CSS.escape(orderId)}"]`);
    const order = orders.find(item => item.id === orderId);
    if (!order || !select) return;
    statusButton.disabled = true;
    statusButton.textContent = "Saving…";
    httpsCallable(functions, "staffUpdateOrderStatus")({ orderId, status: select.value }).then(() => {
      order.status = select.value;
      renderOrders();
    }).catch(error => {
      statusButton.disabled = false;
      statusButton.textContent = "Update";
      $("orderStatusMessage").textContent = error.code === "functions/failed-precondition" ? "This order changed elsewhere. Refresh and try again." : "Could not update this order. Check the connection and retry.";
    });
    return;
  }
  const button = event.target.closest("[data-print-order]");
  if (!button) return;
  const order = orders.find(item => item.id === button.dataset.printOrder);
  if (order) printableInvoice(order);
});

function getCatalogItems() {
  const items = [];
  for (const section of Object.values(window.MENU_DATA || {})) {
    for (const item of section.items || []) {
      if (Array.isArray(item.options)) {
        for (const option of item.options) items.push({ name: option.name, price: Number(option.price), group: section.title, categoryLocked: section.hidden === true, locked: section.hidden === true || item.hidden === true, image: option.image || item.image || "" });
      } else items.push({ name: item.name, price: Number(item.price), group: section.title, categoryLocked: section.hidden === true, locked: section.hidden === true || item.hidden === true, image: item.image || "" });
    }
  }
  for (const combo of window.COMBO_MENU_DATA || []) items.push({ name: combo.name, price: Number(combo.price), group: "COMBOS", categoryLocked: false, locked: combo.hidden === true, image: combo.image || "" });
  return items;
}
let catalogItems = getCatalogItems();
const menuCategory = $("menuCategory");
function renderMenuCategories() {
  const categories = [...new Set(catalogItems.map(item => item.group))];
  const lockedCategory = category => catalogItems.filter(item => item.group === category).every(item => item.locked);
  menuCategory.innerHTML = `<option value="all">All categories</option>${categories.map(category => `<option value="${escapeHtml(category)}">${lockedCategory(category) ? "🔒 " : ""}${escapeHtml(category)}${lockedCategory(category) ? " · LOCKED" : ""}</option>`).join("")}`;
  $("menuCategoryChips").innerHTML = `<button class="menu-category-chip selected" type="button" data-category="all">All</button>${categories.map(category => `<button class="menu-category-chip ${lockedCategory(category) ? "is-locked" : ""}" type="button" data-category="${escapeHtml(category)}">${lockedCategory(category) ? "🔒 " : ""}${escapeHtml(category)}${lockedCategory(category) ? " · LOCKED" : ""}</button>`).join("")}`;
}
function applyPublicMenu(config) {
  if (!config?.menu || !Array.isArray(config.combos)) return false;
  for (const key of Object.keys(window.MENU_DATA || {})) delete window.MENU_DATA[key];
  Object.assign(window.MENU_DATA, config.menu);
  window.COMBO_MENU_DATA.splice(0, window.COMBO_MENU_DATA.length, ...config.combos);
  catalogItems = getCatalogItems();
  renderMenuCategories();
  return true;
}

function renderMenuResults() {
  const query = $("menuSearch").value.trim().toLowerCase();
  const category = menuCategory.value;
  const filtered = catalogItems.map((item, index) => ({ ...item, index })).filter(item => (category === "all" || item.group === category) && (!query || `${item.group} ${item.name}`.toLowerCase().includes(query)));
  const lockedCount = filtered.filter(item => item.locked).length;
  $("menuCount").textContent = `${filtered.length} items${lockedCount ? ` · ${lockedCount} locked` : ""}`;
  $("menuResults").innerHTML = filtered.length ? filtered.map(item => `<article class="menu-result ${item.locked ? "is-locked" : ""}" data-menu-card="${item.index}"><div class="menu-result-photo${item.image ? "" : " image-missing"}">${item.image ? `<img src="/${escapeHtml(item.image)}" alt="" loading="lazy" onerror="this.parentElement.classList.add('image-missing');this.remove()">` : '<span class="menu-image-placeholder" aria-hidden="true">🍔</span>'}${item.locked ? '<span class="menu-lock-badge">🔒 LOCKED</span>' : ""}<strong class="menu-result-price">${money(item.price)}</strong><span class="menu-quick-quantity" data-menu-quantity="${item.index}" aria-label="${escapeHtml(item.name)} quantity"></span></div><span class="menu-result-copy"><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(item.group)}${item.categoryLocked ? " · CATEGORY LOCKED" : item.locked ? " · ITEM LOCKED" : ""}</small></span></article>`).join("") : '<p class="cart-empty">No menu items match that search.</p>';
  syncMenuQuickQuantities();
  $("menuCategoryChips").querySelectorAll("[data-category]").forEach(button => button.classList.toggle("selected", button.dataset.category === category));
}
function syncMenuQuickQuantities() {
  $("menuResults").querySelectorAll("[data-menu-quantity]").forEach(container => {
    const index = Number(container.dataset.menuQuantity);
    const item = catalogItems[index];
    if (!item) return;
    if (item.locked) {
      container.innerHTML = '<button type="button" class="menu-locked-button" disabled aria-label="This item is locked">LOCKED</button>';
      return;
    }
    const qty = cart.find(line => line.name === item.name)?.qty || 0;
    container.innerHTML = `${qty ? `<button type="button" data-menu-qty="decrease" data-menu-index="${index}" aria-label="Remove one ${escapeHtml(item.name)}">−</button><output aria-live="polite">${qty}</output>` : ""}<button type="button" data-menu-qty="increase" data-menu-index="${index}" aria-label="Add one ${escapeHtml(item.name)}">＋</button>`;
  });
}
menuCategory.addEventListener("change", renderMenuResults);
$("menuCategoryChips").addEventListener("click", event => {
  const button = event.target.closest("[data-category]");
  if (!button) return;
  menuCategory.value = button.dataset.category;
  renderMenuResults();
});
$("menuSearch").addEventListener("input", renderMenuResults);
$("menuResults").addEventListener("click", event => {
  const button = event.target.closest("[data-menu-qty]");
  if (!button) return;
  const item = catalogItems[Number(button.dataset.menuIndex)];
  if (!item) return;
  if (button.dataset.menuQty === "increase") addCatalogItem(Number(button.dataset.menuIndex));
  else changeCatalogItemQuantity(item.name, -1);
});
renderMenuCategories();
renderMenuResults();
httpsCallable(functions, "getPublicBusinessConfig")({})
  .then(result => {
    if (Number(result.data?.rewards?.pointRateRegularRupees) > 0) walkinPointRates.regular = Number(result.data.rewards.pointRateRegularRupees);
    if (Number(result.data?.rewards?.pointRateComboRupees) > 0) walkinPointRates.combo = Number(result.data.rewards.pointRateComboRupees);
    if (applyPublicMenu(result.data)) {
      cart = cart.flatMap(line => {
        const current = catalogItems.find(item => item.name === line.name);
        return current ? [{ ...current, qty: line.qty }] : [];
      });
      renderMenuResults();
      renderWalkinCart();
      renderOrders();
    } else renderWalkinPointsEstimate();
  })
  .catch(error => console.warn("Could not load updated staff menu:", error));

let customerLookupTimer = null;
let customerLookupVersion = 0;
let lastLookedUpMobile = "";
let lastLookupResult = null;
let autoFilledCustomerName = "";
let priorCustomerMobile = "";
const mobileField = $("walkinMobile");
const loyaltyHint = $("walkinLoyaltyHint");

function normalizeStaffIndianMobile(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (/^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (/^91[6-9]\d{9}$/.test(digits)) return `+${digits}`;
  return "";
}

async function lookupWalkinCustomer() {
  const rawMobile = mobileField.value.trim();
  const digits = rawMobile.replace(/\D/g, "");
  const normalizedMobile = normalizeStaffIndianMobile(rawMobile);
  if (!normalizedMobile) {
    if (digits.length >= 10) loyaltyHint.textContent = "Enter a valid Indian mobile number to look up the customer.";
    return null;
  }
  if (normalizedMobile === lastLookedUpMobile) return lastLookupResult;
  const requestVersion = ++customerLookupVersion;
  loyaltyHint.textContent = "Looking up customer account…";
  try {
    const result = await httpsCallable(functions, "staffLookupCustomer")({ mobile: normalizedMobile });
    const currentMobile = normalizeStaffIndianMobile(mobileField.value);
    if (requestVersion !== customerLookupVersion || normalizedMobile !== currentMobile) return null;
    lastLookedUpMobile = normalizedMobile;
    lastLookupResult = result.data;
    if (result.data?.found) {
      if (result.data.name && (!$("walkinName").value.trim() || $("walkinName").value.trim() === "Walk-in customer" || $("walkinName").value.trim() === autoFilledCustomerName)) {
        $("walkinName").value = result.data.name;
        autoFilledCustomerName = result.data.name;
      }
      const rewards = Array.isArray(result.data.availableRewards) ? result.data.availableRewards : [];
      const upcoming = Array.isArray(result.data.upcomingRewards) ? result.data.upcomingRewards : [];
      const readyText = rewards.length ? rewards.map(reward => `${reward.title} — ${reward.detail}`).join("; ") : "None yet";
      const nextText = upcoming.length ? upcoming.map(reward => `Order ${reward.order}: ${reward.title} (${reward.detail})`).join("; ") : "Journey complete — next cycle starts on the next delivered order";
      const pointsBalance = Math.max(0, Number(result.data.points || 0));
      const pointRedemptionText = pointsBalance >= 100
        ? `${Math.floor(pointsBalance / 100) * 100} points currently redeemable in 100-point steps (100 points = ₹10)`
        : `${pointsBalance} points · ${money(pointsBalance / 10)} value · ${100 - pointsBalance} more needed to reach the 100-point redemption minimum`;
      loyaltyHint.classList.add("is-matched");
      loyaltyHint.classList.remove("is-missing");
      loyaltyHint.textContent = `Account found: ${result.data.name || "Customer"}\n${pointsBalance.toLocaleString("en-IN")} Craving Points · ${Number(result.data.completedOrders || 0)} completed orders\nPoint redemption: ${pointRedemptionText}\nMilestone rewards ready: ${readyText}\nComing up: ${nextText}\nPoints and reward progress update when this walk-in order is completed.`;
      renderWalkinBenefits();
      if (restoredBenefitSelection) {
        const selection = restoredBenefitSelection;
        restoredBenefitSelection = null;
        if ([...$("walkinRedeemPoints").options].some(option => option.value === selection.points)) $("walkinRedeemPoints").value = selection.points;
        if ([...$("walkinReward").options].some(option => option.value === selection.reward)) $("walkinReward").value = selection.reward;
        renderWalkinBenefits();
      }
    } else {
      if (autoFilledCustomerName && $("walkinName").value.trim() === autoFilledCustomerName) $("walkinName").value = "Walk-in customer";
      autoFilledCustomerName = "";
      loyaltyHint.classList.remove("is-matched");
      loyaltyHint.classList.add("is-missing");
      loyaltyHint.textContent = "No verified website account found for this number. The order can still be created, but loyalty won't be linked.";
      $("walkinBenefits").hidden = true;
      renderWalkinPointsEstimate();
    }
    return result.data;
  } catch (error) {
    if (requestVersion === customerLookupVersion) {
      loyaltyHint.classList.remove("is-matched");
      loyaltyHint.classList.add("is-missing");
      loyaltyHint.textContent = "Customer details could not be loaded. Check the number or connection and retry.";
      renderWalkinPointsEstimate();
    }
    return null;
  }
}

mobileField.addEventListener("input", () => {
  clearTimeout(customerLookupTimer);
  customerLookupVersion += 1;
  lastLookedUpMobile = "";
  lastLookupResult = null;
  loyaltyHint.classList.remove("is-matched", "is-missing");
  $("walkinRedeemPoints").value = "0";
  $("walkinReward").value = "";
  renderWalkinBenefits();
  const rawMobile = mobileField.value.trim();
  if (rawMobile !== priorCustomerMobile && autoFilledCustomerName && $("walkinName").value.trim() === autoFilledCustomerName) {
    $("walkinName").value = "Walk-in customer";
    autoFilledCustomerName = "";
  }
  priorCustomerMobile = rawMobile;
  const digits = rawMobile.replace(/\D/g, "");
  if (digits.length >= 10) {
    loyaltyHint.textContent = "Looking up customer account…";
    customerLookupTimer = setTimeout(() => lookupWalkinCustomer(), 450);
  } else {
    loyaltyHint.classList.remove("is-matched", "is-missing");
    loyaltyHint.textContent = "Enter a customer's registered mobile number to look up their profile and Craving Points.";
    $("walkinBenefits").hidden = true;
  }
});
mobileField.addEventListener("blur", () => {
  clearTimeout(customerLookupTimer);
  if (mobileField.value.trim()) lookupWalkinCustomer();
});

function getWalkinEligibleSubtotal() {
  return cart.reduce((sum, item) => sum + (item.group === "COMBOS" || item.group === "EXTRAS & DIPS" ? 0 : item.price * item.qty), 0);
}

function getWalkinItemQuantity(name) {
  return cart.reduce((sum, item) => !item.isFreeOffer && !item.isLoyaltyReward && item.name === name ? sum + Number(item.qty || 0) : sum, 0);
}

function getWalkinRewardSpend(reward) {
  const regularSpend = getWalkinEligibleSubtotal();
  const includeCombos = reward?.includeCombosInMinimum === true
    || (reward?.includeCombosInMinimum === undefined && reward?.kind === "free-delivery");
  return regularSpend + (includeCombos ? cart.reduce((sum, item) => item.group === "COMBOS" ? sum + Number(item.price || 0) * Number(item.qty || 0) : sum, 0) : 0);
}

function renderWalkinPointsEstimate() {
  const row = $("walkinPointsEstimateRow");
  if (editingWalkinOrderId) {
    row.hidden = true;
    return;
  }
  row.hidden = false;
  const regularSubtotal = cart.reduce((sum, item) => sum + (item.group !== "COMBOS" && item.group !== "EXTRAS & DIPS" && !item.isFreeOffer && !item.isLoyaltyReward ? Number(item.price || 0) * Number(item.qty || 0) : 0), 0);
  const comboSubtotal = cart.reduce((sum, item) => sum + (item.group === "COMBOS" ? Number(item.price || 0) * Number(item.qty || 0) : 0), 0);
  const redeemedPoints = Number($("walkinRedeemPoints").value || 0);
  const selectedRewardId = $("walkinReward").value;
  const rewards = lastLookupResult?.found && Array.isArray(lastLookupResult.availableRewards) ? lastLookupResult.availableRewards : [];
  const reward = rewards.find(item => item.ticketId === selectedRewardId);
  let foodDiscount = redeemedPoints ? redeemedPoints / 100 * 10 : 0;
  if (!redeemedPoints && reward?.kind === "discount") foodDiscount = Number(reward.amount || 0);
  if (!redeemedPoints && reward?.kind === "percent-discount") {
    const eligibleSubtotal = getWalkinEligibleSubtotal();
    const cap = Number(reward.maxDiscount || 0);
    foodDiscount = Math.min(Math.floor(eligibleSubtotal * Number(reward.percent || 0) / 100), cap > 0 ? cap : eligibleSubtotal);
  }
  const basePoints = Math.floor(Math.max(0, regularSubtotal - foodDiscount) / walkinPointRates.regular)
    + Math.floor(comboSubtotal / walkinPointRates.combo);
  let estimatedPoints = basePoints;
  if (reward?.kind === "bonus-points") estimatedPoints += Number(reward.points || 0);
  if (reward?.kind === "double-points") estimatedPoints += Math.min(basePoints, Number(reward.maxBonusPoints || 0));

  const mobile = $("walkinMobile").value.trim();
  $("walkinPointsEstimate").textContent = `${estimatedPoints.toLocaleString("en-IN")} ${estimatedPoints === 1 ? "point" : "points"}`;
  if (!cart.length) {
    $("walkinPointsEstimateHint").textContent = "Add items to see the points the customer could earn.";
  } else if (!mobile) {
    $("walkinPointsEstimateHint").textContent = estimatedPoints
      ? "No number entered — the customer would miss these points. Combos earn half-rate; extras do not earn points."
      : "No points on this order. Combos earn half-rate; extras do not earn points.";
  } else if (lastLookupResult?.found) {
    $("walkinPointsEstimateHint").textContent = "Estimated after order completion for this customer. Combos earn half-rate; extras do not earn points.";
  } else if (lastLookupResult && !lastLookupResult.found) {
    $("walkinPointsEstimateHint").textContent = "No customer account matched this number, so points cannot be credited.";
    $("walkinPointsEstimate").textContent = "0 points";
  } else if ($("walkinLoyaltyHint").classList.contains("is-missing")) {
    $("walkinPointsEstimateHint").textContent = "Could not confirm this customer account. Points are credited only to a matched account.";
  } else {
    $("walkinPointsEstimateHint").textContent = "Potential points if this number is linked to a customer account. Combos earn half-rate; extras do not earn points.";
  }
}

function renderWalkinBenefits() {
  const benefitsPanel = $("walkinBenefits");
  if (editingWalkinOrderId) {
    benefitsPanel.hidden = true;
    $("walkinDiscountRow").hidden = true;
    renderWalkinPointsEstimate();
    return;
  }
  const customer = lastLookupResult?.found ? lastLookupResult : null;
  if (!customer) {
    benefitsPanel.hidden = true;
    $("walkinDiscountRow").hidden = true;
    const subtotal = cart.reduce((sum, item) => sum + item.price * item.qty, 0);
    $("walkinTotal").textContent = money(subtotal);
    renderWalkinPointsEstimate();
    return;
  }
  benefitsPanel.hidden = false;
  const balance = Math.max(0, Number(customer.points || 0));
  const eligibleSubtotal = getWalkinEligibleSubtotal();
  const selectedPoints = Number($("walkinRedeemPoints").value || 0);
  const selectedRewardId = $("walkinReward").value;
  const pointsPlaceholder = balance < 100
      ? `${balance} points · need ${100 - balance} more to redeem`
      : eligibleSubtotal < 10
        ? "Add regular menu items to use points"
        : "Don't use points";
  const pointOptions = [`<option value="0">${escapeHtml(pointsPlaceholder)}</option>`];
  const redeemablePoints = Math.floor(Math.min(balance, 1000, eligibleSubtotal * 10) / 100) * 100;
  for (let points = 100; points <= redeemablePoints; points += 100) {
    pointOptions.push(`<option value="${points}">${points.toLocaleString("en-IN")} points · save ${money(points / 100 * 10)}</option>`);
  }
  $("walkinRedeemPoints").innerHTML = pointOptions.join("");
  $("walkinRedeemPoints").value = String(Math.min(selectedPoints, redeemablePoints));
  $("walkinRedeemPoints").disabled = !redeemablePoints;

  const rewards = Array.isArray(customer.availableRewards) ? customer.availableRewards : [];
  const oldestReward = rewards.find(reward => !reward.expiresAt || new Date(reward.expiresAt).getTime() > Date.now());
  const rewardOptions = ['<option value="">Don\'t use a reward</option>'];
  for (const reward of rewards) {
    const webOnly = reward.kind === "free-delivery";
    const mustUseOlder = oldestReward && reward.ticketId !== oldestReward.ticketId;
    const shortfall = Math.max(0, Number(reward.minimum || 0) - getWalkinRewardSpend(reward));
    const buyGetShortfall = reward.kind === "buy-get" ? Math.max(0, Number(reward.buyQuantity || 0) - getWalkinItemQuantity(reward.buyItem)) : 0;
    const percentValue = Math.min(Math.floor(eligibleSubtotal * Number(reward.percent || 0) / 100), Number(reward.maxDiscount) > 0 ? Number(reward.maxDiscount) : eligibleSubtotal);
    const noEligibleDiscount = reward.kind === "percent-discount" && percentValue <= 0;
    const note = mustUseOlder ? " · use the older reward first" : webOnly ? " · use for website delivery" : shortfall ? ` · add ${money(shortfall)} regular menu items` : buyGetShortfall ? ` · add ${buyGetShortfall} × ${reward.buyItem}` : noEligibleDiscount ? " · add regular menu items to use" : "";
    rewardOptions.push(`<option value="${escapeHtml(reward.ticketId)}" ${mustUseOlder || webOnly || shortfall || buyGetShortfall || noEligibleDiscount ? "disabled" : ""}>${escapeHtml(reward.title)}${note ? ` — ${escapeHtml(note.slice(3))}` : ""}</option>`);
  }
  $("walkinReward").innerHTML = rewardOptions.join("");
  if (selectedRewardId && rewards.some(reward => reward.ticketId === selectedRewardId && reward.ticketId === oldestReward?.ticketId && reward.kind !== "free-delivery" && Number(reward.minimum || 0) <= getWalkinRewardSpend(reward) && (reward.kind !== "buy-get" || getWalkinItemQuantity(reward.buyItem) >= Number(reward.buyQuantity || 0)) && (reward.kind !== "percent-discount" || Math.min(Math.floor(eligibleSubtotal * Number(reward.percent || 0) / 100), Number(reward.maxDiscount) > 0 ? Number(reward.maxDiscount) : eligibleSubtotal) > 0))) {
    $("walkinReward").value = selectedRewardId;
  } else $("walkinReward").value = "";
  $("walkinReward").disabled = !oldestReward || oldestReward.kind === "free-delivery" || Number(oldestReward.minimum || 0) > getWalkinRewardSpend(oldestReward) || (oldestReward.kind === "buy-get" && getWalkinItemQuantity(oldestReward.buyItem) < Number(oldestReward.buyQuantity || 0)) || (oldestReward.kind === "percent-discount" && Math.min(Math.floor(eligibleSubtotal * Number(oldestReward.percent || 0) / 100), Number(oldestReward.maxDiscount) > 0 ? Number(oldestReward.maxDiscount) : eligibleSubtotal) <= 0);

  const subtotal = cart.reduce((sum, item) => sum + item.price * item.qty, 0);
  let benefitDiscount = 0;
  let benefitLabel = "";
  let hint = "One benefit per order. Points reduce eligible regular menu items only; combos and extras stay full price. Rewards must be used in order; free-delivery rewards are for website delivery orders.";
  if (Number($("walkinRedeemPoints").value) > 0) {
    const points = Number($("walkinRedeemPoints").value);
    benefitDiscount = points / 100 * 10;
    benefitLabel = `Craving Points · ${points.toLocaleString("en-IN")} points`;
    hint = `Save ${money(benefitDiscount)} with Craving Points on this order.`;
  } else if ($("walkinReward").value) {
    const reward = rewards.find(item => item.ticketId === $("walkinReward").value);
    if (reward) {
      benefitLabel = reward.title;
      if (reward.kind === "discount") {
        benefitDiscount = Number(reward.amount || 0);
        hint = `${money(benefitDiscount)} off will be applied to this order.`;
      } else if (reward.kind === "percent-discount") {
        const cap = Number(reward.maxDiscount || 0);
        benefitDiscount = Math.min(Math.floor(getWalkinEligibleSubtotal() * Number(reward.percent || 0) / 100), cap > 0 ? cap : getWalkinEligibleSubtotal());
        hint = `${Number(reward.percent || 0)}% off eligible regular menu items · save ${money(benefitDiscount)}. Combos, extras and delivery are excluded.`;
      } else if (reward.kind === "free-item") {
        benefitDiscount = Number(reward.itemPrice || 0);
        hint = `${reward.item} will be added to the order for free.`;
      } else if (reward.kind === "buy-get") {
        hint = `${Number(reward.getQuantity || 0)} × ${reward.getItem} will be added free when the order includes ${Number(reward.buyQuantity || 0)} × ${reward.buyItem}.`;
      } else if (reward.kind === "bonus-points") hint = `${Number(reward.points || 0)} bonus Craving Points will be added after delivery.`;
      else if (reward.kind === "double-points") hint = "Double Craving Points will be calculated after delivery.";
    }
  }
  $("walkinDiscountRow").hidden = !benefitLabel;
  if (benefitLabel) {
    $("walkinDiscountLabel").textContent = benefitLabel;
    $("walkinDiscountAmount").textContent = benefitLabel.includes("points") ? `−${money(benefitDiscount)}` : (["free-item", "buy-get"].includes(rewards.find(item => item.ticketId === $("walkinReward").value)?.kind) ? "FREE" : `−${money(benefitDiscount)}`);
  }
  $("walkinBenefitHint").textContent = hint;
  $("walkinTotal").textContent = money(Math.max(0, subtotal - benefitDiscount));
  renderWalkinPointsEstimate();
}

$("walkinRedeemPoints").addEventListener("change", () => {
  if (Number($("walkinRedeemPoints").value) > 0) $("walkinReward").value = "";
  renderWalkinBenefits();
});
$("walkinReward").addEventListener("change", () => {
  if ($("walkinReward").value) $("walkinRedeemPoints").value = "0";
  renderWalkinBenefits();
});

function addCatalogItem(index) {
  const item = catalogItems[index];
  if (!item || item.locked) return;
  const existing = cart.find(line => line.name === item.name);
  if (existing) existing.qty += 1;
  else cart.push({ ...item, qty: 1 });
  renderWalkinCart();
}

function changeCatalogItemQuantity(name, delta) {
  const line = cart.find(item => item.name === name);
  if (!line || line.locked) return;
  line.qty = Math.max(0, Number(line.qty || 0) + delta);
  if (!line.qty) cart = cart.filter(item => item.name !== name);
  renderWalkinCart();
}

function walkinDraftStorageKey() {
  return activeStaffUid ? `cravingHeaven.staffWalkinDraft.${activeStaffUid}` : "";
}

function saveWalkinDraft() {
  if (restoringWalkinDraft || editingWalkinOrderId || !activeStaffUid) return;
  const key = walkinDraftStorageKey();
  if (!key) return;
  const draft = {
    items: cart.map(item => ({ name: item.name, qty: Number(item.qty) || 0 })),
    customerName: $("walkinName").value,
    mobile: $("walkinMobile").value,
    paymentMethod: $("paymentMethod").value,
    paymentStatus: $("paymentStatus").value,
    redeemPoints: $("walkinRedeemPoints").value,
    loyaltyRewardId: $("walkinReward").value,
    requestId: pendingWalkinRequestId,
    savedAt: Date.now()
  };
  try {
    if (!draft.items.length && !draft.mobile.trim() && (!draft.customerName.trim() || draft.customerName.trim() === "Walk-in customer")) {
      localStorage.removeItem(key);
      $("walkinDraftStatus").hidden = true;
      $("clearWalkinDraftButton").hidden = true;
      return;
    }
    localStorage.setItem(key, JSON.stringify(draft));
    $("walkinDraftStatus").textContent = "Draft saved on this device";
    $("walkinDraftStatus").hidden = false;
    $("clearWalkinDraftButton").hidden = false;
  } catch (error) {
    console.warn("Could not save the walk-in draft on this device:", error);
    $("walkinDraftStatus").textContent = "Device draft storage is unavailable";
    $("walkinDraftStatus").hidden = false;
  }
}

function scheduleWalkinDraftSave() {
  clearTimeout(walkinDraftTimer);
  walkinDraftTimer = setTimeout(saveWalkinDraft, 120);
}

function restoreWalkinDraft() {
  const key = walkinDraftStorageKey();
  if (!key) return;
  let draft;
  try { draft = JSON.parse(localStorage.getItem(key) || "null"); }
  catch { localStorage.removeItem(key); return; }
  if (!draft || typeof draft !== "object") return;
  restoringWalkinDraft = true;
  cart = (Array.isArray(draft.items) ? draft.items : []).flatMap(saved => {
    const item = catalogItems.find(entry => entry.name === saved.name);
    const qty = Math.max(0, Math.min(99, Number(saved.qty) || 0));
    return item && !item.locked && qty ? [{ ...item, qty }] : [];
  });
  $("walkinName").value = typeof draft.customerName === "string" ? draft.customerName : "Walk-in customer";
  $("walkinMobile").value = typeof draft.mobile === "string" ? draft.mobile : "";
  $("paymentMethod").value = ["Cash", "UPI"].includes(draft.paymentMethod) ? draft.paymentMethod : "Cash";
  $("paymentStatus").value = ["paid", "pending"].includes(draft.paymentStatus) ? draft.paymentStatus : "paid";
  restoredBenefitSelection = { points: String(draft.redeemPoints || "0"), reward: String(draft.loyaltyRewardId || "") };
  pendingWalkinRequestId = typeof draft.requestId === "string" && /^[a-zA-Z0-9_-]{16,80}$/.test(draft.requestId) ? draft.requestId : null;
  renderWalkinCart();
  $("walkinDraftStatus").textContent = "Unfinished order restored · draft saved on this device";
  $("walkinDraftStatus").hidden = false;
  $("clearWalkinDraftButton").hidden = false;
  restoringWalkinDraft = false;
  if (mobileField.value.trim()) lookupWalkinCustomer();
  if (cart.length || $("walkinMobile").value.trim()) {
    activeTab = "new";
    document.querySelectorAll("[data-tab]").forEach(tab => tab.classList.toggle("active", tab.dataset.tab === "new"));
    ordersPanel.hidden = true;
    newOrderPanel.hidden = false;
  }
}

$("walkinName").addEventListener("input", scheduleWalkinDraftSave);
$("walkinMobile").addEventListener("input", scheduleWalkinDraftSave);
$("paymentMethod").addEventListener("change", scheduleWalkinDraftSave);
$("paymentStatus").addEventListener("change", scheduleWalkinDraftSave);
$("walkinRedeemPoints").addEventListener("change", scheduleWalkinDraftSave);
$("walkinReward").addEventListener("change", scheduleWalkinDraftSave);
$("clearWalkinDraftButton").addEventListener("click", () => {
  cart = [];
  pendingWalkinRequestId = null;
  $("walkinName").value = "Walk-in customer";
  $("walkinMobile").value = "";
  $("paymentMethod").value = "Cash";
  $("paymentStatus").value = "paid";
  $("walkinRedeemPoints").value = "0";
  $("walkinReward").value = "";
  lastLookupResult = null;
  lastLookedUpMobile = "";
  renderWalkinCart();
  saveWalkinDraft();
  orderMessage.textContent = "Unfinished order cleared from this device.";
});

function renderWalkinCart() {
  const cartNode = $("walkinCart");
  if (!cart.length) cartNode.innerHTML = '<div class="cart-empty">Choose a dish to start this order.</div>';
  else cartNode.innerHTML = cart.map((item, index) => `<div class="walkin-line"><div class="walkin-line-main"><div class="walkin-item-copy"><strong>${escapeHtml(item.name)}</strong><small>${money(item.price)} each</small></div><div class="line-controls" aria-label="Quantity for ${escapeHtml(item.name)}"><button type="button" data-cart-action="decrease" data-index="${index}" aria-label="Decrease ${escapeHtml(item.name)} quantity">−</button><output aria-live="polite">${Number(item.qty) || 0}</output><button type="button" data-cart-action="increase" data-index="${index}" aria-label="Increase ${escapeHtml(item.name)} quantity">+</button></div></div><div class="walkin-line-footer"><strong class="line-total">${money(item.price * item.qty)}</strong><button type="button" class="remove-line" data-remove="${index}">Remove item</button></div></div>`).join("");
  const total = cart.reduce((sum, item) => sum + item.price * item.qty, 0);
  $("cartItemCount").textContent = `${cart.reduce((sum, item) => sum + item.qty, 0)} items`;
  $("walkinTotal").textContent = money(total);
  const dockTotal = $("walkinDockTotal");
  if (dockTotal) dockTotal.textContent = money(total);
  $("saveWalkinButton").disabled = !cart.length;
  $("saveHoldWalkinButton").disabled = !cart.length || Boolean(editingWalkinOrderId);
  syncMenuQuickQuantities();
  scheduleWalkinDraftSave();
  renderWalkinBenefits();
}

function setWalkinBillButtonLabel(label) {
  const button = $("saveWalkinButton");
  if (label !== "Save & Bill") {
    button.textContent = label;
    return;
  }
  const amount = document.createElement("span");
  amount.id = "walkinDockTotal";
  amount.textContent = money(cart.reduce((sum, item) => sum + Number(item.price || 0) * Number(item.qty || 0), 0));
  button.replaceChildren(document.createTextNode("Save & Bill "), amount);
}
$("walkinCart").addEventListener("click", event => {
  const target = event.target instanceof Element ? event.target : null;
  const quantityButton = target?.closest("[data-cart-action]");
  const removeButton = target?.closest("[data-remove]");
  if (quantityButton) {
    const index = Number(quantityButton.dataset.index);
    if (!Number.isInteger(index) || index < 0 || index >= cart.length) return;
    const change = quantityButton.dataset.cartAction === "increase" ? 1 : -1;
    cart[index].qty = Math.max(0, (Number(cart[index].qty) || 0) + change);
    if (cart[index].qty === 0) cart.splice(index, 1);
    renderWalkinCart();
  } else if (removeButton) {
    const index = Number(removeButton.dataset.remove);
    if (!Number.isInteger(index) || index < 0 || index >= cart.length) return;
    cart.splice(index, 1);
    renderWalkinCart();
  }
});

function beginWalkinItemAddition(order) {
  editingWalkinOrderId = order.id;
  pendingWalkinRequestId = crypto.randomUUID();
  cart = [];
  $("walkinEditorTitle").textContent = `Add items to ${readableOrderNumber(order)}`;
  $("walkinEditHint").hidden = false;
  $("cancelEditOrderButton").hidden = false;
  $("walkinCustomerFields").hidden = true;
  $("walkinPaymentFields").hidden = true;
  $("walkinStaffGuide").hidden = true;
  $("walkinBenefits").hidden = true;
  $("walkinTotalLabel").textContent = "Items to add";
  $("saveHoldWalkinButton").hidden = true;
  setWalkinBillButtonLabel("Add items to this order");
  $("orderMessage").textContent = "";
  document.querySelectorAll("[data-tab]").forEach(tab => tab.classList.toggle("active", tab.dataset.tab === "new"));
  activeTab = "new";
  ordersPanel.hidden = true;
  newOrderPanel.hidden = false;
  renderWalkinCart();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function cancelWalkinItemAddition(returnToOrders = true) {
  editingWalkinOrderId = null;
  pendingWalkinRequestId = null;
  cart = [];
  $("walkinEditorTitle").textContent = "New walk-in order";
  $("walkinEditHint").hidden = true;
  $("cancelEditOrderButton").hidden = true;
  $("walkinCustomerFields").hidden = false;
  $("walkinPaymentFields").hidden = false;
  $("walkinStaffGuide").hidden = false;
  $("walkinTotalLabel").textContent = "Order total";
  $("saveHoldWalkinButton").hidden = false;
  setWalkinBillButtonLabel("Save & Bill");
  $("orderMessage").textContent = "";
  $("walkinName").value = "Walk-in customer";
  mobileField.value = "";
  lastLookupResult = null;
  lastLookedUpMobile = "";
  autoFilledCustomerName = "";
  renderWalkinCart();
  if (returnToOrders) {
    activeTab = "walkin";
    document.querySelectorAll("[data-tab]").forEach(tab => tab.classList.toggle("active", tab.dataset.tab === "walkin"));
    ordersPanel.hidden = false;
    newOrderPanel.hidden = true;
  }
}

$("cancelEditOrderButton").addEventListener("click", () => cancelWalkinItemAddition());

$("saveHoldWalkinButton").addEventListener("click", () => {
  if (!cart.length || editingWalkinOrderId) return;
  clearTimeout(walkinDraftTimer);
  saveWalkinDraft();
  activeTab = "walkin";
  document.querySelectorAll("[data-tab]").forEach(tab => tab.classList.toggle("active", tab.dataset.tab === "walkin"));
  ordersPanel.hidden = false;
  historyPanel.hidden = true;
  newOrderPanel.hidden = true;
  salesPanel.hidden = true;
  availabilityPanel.hidden = true;
  $("orderStatusMessage").textContent = "Walk-in draft saved on this device. Choose New walk-in order to resume it.";
  renderOrders();
  window.scrollTo({ top: 0, behavior: "smooth" });
});

$("saveWalkinButton").addEventListener("click", async () => {
  const button = $("saveWalkinButton");
  orderMessage.textContent = "";
  button.disabled = true;
  const editOrderId = editingWalkinOrderId;
  button.textContent = editOrderId ? "Adding items…" : "Creating order…";
  pendingWalkinRequestId ||= crypto.randomUUID();
  try {
    if (editOrderId) {
      const targetOrder = orders.find(order => order.id === editOrderId);
      if (!targetOrder) throw new Error("This walk-in order is no longer in the recent list. Refresh and try again.");
      const result = await httpsCallable(functions, "staffAddItemsToWalkInOrder")({
        orderId: editOrderId,
        requestId: pendingWalkinRequestId,
        items: cart.map(item => ({ name: item.name, qty: item.qty }))
      });
      Object.assign(targetOrder, result.data);
      pendingWalkinRequestId = null;
      orderMessage.textContent = `${readableOrderNumber(targetOrder)} updated · new total ${money(targetOrder.total)}${targetOrder.balanceDue ? ` · due ${money(targetOrder.balanceDue)}` : ""}.`;
      $("orderStatusMessage").textContent = `${readableOrderNumber(targetOrder)} updated. The order total and points were recalculated; use Print invoice when needed.`;
      cancelWalkinItemAddition();
      renderOrders();
      return;
    }
    const needsLoyaltyLookup = Number($("walkinRedeemPoints").value || 0) > 0 || Boolean($("walkinReward").value);
    if (needsLoyaltyLookup) await lookupWalkinCustomer();
    const walkinOrder = {
      customerName: $("walkinName").value.trim() || "Walk-in customer",
      mobile: $("walkinMobile").value.replace(/[\s()-]/g, "").trim(),
      paymentMethod: $("paymentMethod").value,
      paymentStatus: $("paymentStatus").value,
      redeemPoints: Number($("walkinRedeemPoints").value || 0),
      loyaltyRewardId: $("walkinReward").value,
      requestId: pendingWalkinRequestId,
      items: cart.map(item => ({ name: item.name, qty: item.qty }))
    };
    saveWalkinDraft();
    const result = await httpsCallable(functions, "createWalkInOrder")(walkinOrder);
    const created = { id: result.data.orderId, orderNumber: result.data.orderNumber || "", ...walkinOrder, items: result.data.items || cart.map(item => ({ ...item, lineTotal: item.price * item.qty })), subtotal: Number(result.data.subtotal ?? result.data.total), discountAmount: Number(result.data.discountAmount || 0), pointsDiscount: Number(result.data.pointsDiscount || 0), pointsRedeemed: Number(result.data.pointsRedeemed || 0), deliveryCharge: 0, total: result.data.total, amountPaid: Number(result.data.amountPaid || 0), balanceDue: Number(result.data.balanceDue || 0), paymentStatus: result.data.paymentStatus || walkinOrder.paymentStatus, source: "walk-in", orderType: "walk-in", status: "new", loyaltyLinked: Boolean(result.data.loyaltyLinked), pointsToAward: Number(result.data.pointsToAward || 0), benefitTitle: result.data.benefitTitle || "", createdAt: new Date().toISOString() };
    orders.unshift(created);
    pendingWalkinRequestId = null;
    try { localStorage.removeItem(walkinDraftStorageKey()); } catch {}
    $("walkinDraftStatus").hidden = true;
    $("clearWalkinDraftButton").hidden = true;
    cart = [];
    renderWalkinCart();
    $("walkinName").value = "Walk-in customer";
    $("walkinMobile").value = "";
    autoFilledCustomerName = "";
    priorCustomerMobile = "";
    lastLookedUpMobile = "";
    lastLookupResult = null;
    renderWalkinBenefits();
    orderMessage.textContent = `${readableOrderNumber(created)} created.`;
    activeTab = "walkin";
    const orderNotice = created.loyaltyLinked
      ? `${created.benefitTitle ? `${created.benefitTitle} applied. ` : ""}Customer account matched. ${created.pointsToAward} Craving Points and reward progress will be credited when this walk-in order is completed.`
      : (created.mobile ? "Order created. No verified customer account matched this number, so points and rewards are not linked." : "Order created without a customer phone number; points and rewards are not linked.");
    $("orderStatusMessage").textContent = `${orderNotice} Use Print invoice on the order card when you need a paper bill.`;
    document.querySelectorAll("[data-tab]").forEach(tab => tab.classList.toggle("active", tab.dataset.tab === "walkin"));
    ordersPanel.hidden = false;
    newOrderPanel.hidden = true;
    renderOrders();
  } catch (error) {
    orderMessage.textContent = error.code === "functions/permission-denied" ? "Staff access is required. Refresh the page and sign in again." : error.message?.replace(/^FirebaseError:\s*/i, "") || "Could not create order. Please check the items and try again.";
    button.disabled = false;
  } finally {
    setWalkinBillButtonLabel(editingWalkinOrderId ? "Add items to this order" : "Save & Bill");
    button.disabled = !cart.length;
  }
});

window.addEventListener("afterprint", () => { $("invoice").replaceChildren(); });
