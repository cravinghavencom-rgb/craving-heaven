import { firebaseAuth as auth, firebaseFunctions as functions, firebaseAuthPersistenceReady as authPersistence, ensureFirebaseAppCheck, FirebaseAuthAPI, FirebaseFunctionsAPI } from "./firebase-client.js?v=20261123-persistent-auth-v1";
const { signInWithEmailAndPassword, sendPasswordResetEmail, verifyBeforeUpdateEmail, onAuthStateChanged, signOut } = FirebaseAuthAPI;
const { httpsCallable } = FirebaseFunctionsAPI;

const $ = id => document.getElementById(id);
const gameTestDialog = $("adminGameTestDialog");
$("closeAdminGameTest").addEventListener("click", () => {
  gameTestDialog.close();
  $("adminGameTestFrame").src = "about:blank";
  sessionStorage.removeItem("cravingDashAdminTest");
});
window.addEventListener("message", event => {
  if (event.origin !== location.origin || event.source !== $("adminGameTestFrame").contentWindow || event.data?.type !== "craving-dash-admin-test-close") return;
  $("closeAdminGameTest").click();
});
const call = async (name, data = {}) => {
  await authPersistence;
  const user = auth.currentUser;
  if (!user) {
    const error = new Error("Your Admin sign-in has expired. Sign in again, then retry.");
    error.code = "functions/unauthenticated";
    throw error;
  }
  await user.getIdToken();
  if (["adminSaveCravingDashConfig", "adminStartCravingDashTest", "adminSetCravingDashLive", "adminSendOfferNotification"].includes(name)) await ensureFirebaseAppCheck();
  const result = await httpsCallable(functions, name)(data);
  return result.data;
};
const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const money = value => `₹${Number(value || 0).toLocaleString("en-IN")}`;
const dateText = value => value ? new Date(value).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—";
const mobileDigits = value => String(value ?? "").replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");
let currentUser = null, menu = {}, combos = [], rewards = [], homeMarketingCards = [], gameConfig = { enabled: false, campaignId: "campaign-v1", stages: [] }, gameIsLive = false, gameHasUnpublishedChanges = false, customers = [], analyticsRange = "today", orderingStatus = null;

function message(el, text, state = "") { el.textContent = text; el.className = `message ${state}`.trim(); }
function resetRecaptcha() { if (verifier) verifier.clear(); verifier = null; $("adminRecaptcha").replaceChildren(); }
function requireSignedInAdmin(user) {
  currentUser = user;
  if (!user) { $("adminApp").hidden = true; $("adminLogin").hidden = false; $("adminLogout").hidden = true; return; }
  user.getIdTokenResult(true).then(token => {
    const emailTeamSignInReady = Boolean(user.email && user.emailVerified && user.providerData?.some(provider => provider.providerId === "password") && !user.phoneNumber);
    if (token.claims.admin !== true || !emailTeamSignInReady) {
      message($("adminAuthMessage"), token.claims.admin === true ? "Complete Team Email Setup first. Admin access requires a verified email and password; phone OTP accounts belong to customers." : "This account does not have administrator access. Ask an admin to grant it.", "error");
      return signOut(auth);
    }
    $("adminLogin").hidden = true; $("adminApp").hidden = false; $("adminLogout").hidden = false;
    $("adminSignedInAs").textContent = user.email || user.displayName || "Administrator";
    loadInitial();
  }).catch(error => message($("adminAuthMessage"), friendlyError(error), "error"));
}
function friendlyError(error) {
  const code = error?.code || "";
  if (code.includes("permission-denied")) return "Administrator access is required. Sign in with the authorized admin email.";
  if (code.includes("not-found")) return "No matching email account was found.";
  if (code.includes("failed-precondition")) return error.message || "This action cannot be completed yet.";
  if (code.includes("auth/requires-recent-login")) return "For security, sign out and sign in again before changing the administrator email.";
  if (code.includes("unauthenticated")) return "Your Admin sign-in expired. Sign out and sign in again, then retry.";
  if (code.includes("app-check")) return "Firebase could not verify this secure request. Refresh the Admin page and try again. If it continues, check the website domain and App Check setup in Firebase.";
  if (code.includes("internal") && /(unauthenticated|authorization header|401)/i.test(error?.message || "")) return "Your Admin sign-in could not be attached to this request. Sign out and sign in again, then retry.";
  if (code.includes("internal")) return "Firebase could not complete this request. Refresh the Admin page and retry. If it repeats, check the Firebase App Check and Functions logs.";
  return error?.message?.replace(/^FirebaseError:\s*/i, "") || "Something went wrong. Please try again.";
}

$("adminEmailForm").addEventListener("submit", async event => {
  event.preventDefault(); await authPersistence;
  const button = $("adminEmailSignIn"); button.disabled = true; message($("adminAuthMessage"), "Checking Admin access…");
  try { await signInWithEmailAndPassword(auth, $("adminEmail").value.trim().toLowerCase(), $("adminPassword").value); }
  catch (error) { message($("adminAuthMessage"), error.code === "auth/invalid-credential" ? "Email or password is incorrect, or this email is not registered." : friendlyError(error), "error"); }
  finally { button.disabled = false; }
});
$("adminForgotPassword").addEventListener("click", async () => {
  const email = $("adminEmail").value.trim().toLowerCase();
  if (!email) return message($("adminAuthMessage"), "Enter your admin email first.", "error");
  try { await sendPasswordResetEmail(auth, email); message($("adminAuthMessage"), "If the email is registered, Firebase has sent password reset instructions.", "success"); }
  catch (error) { message($("adminAuthMessage"), friendlyError(error), "error"); }
});
$("adminLogout").addEventListener("click", () => signOut(auth));
onAuthStateChanged(auth, requireSignedInAdmin);

async function loadInitial() {
  await Promise.allSettled([loadAnalytics(), loadCustomers(), loadAccess(), loadBusinessConfig(), loadOrdering(), loadOrderTestMode()]);
}

$("pushCampaignForm").addEventListener("submit", async event => {
  event.preventDefault();
  const button = $("sendPushCampaign");
  const title = $("pushCampaignTitle").value.trim();
  const body = $("pushCampaignBody").value.trim();
  const path = $("pushCampaignPath").value;
  if (!window.confirm(`Send this notification to every customer who enabled browser notifications?\n\n${title}\n${body}\n\nThis sends now and cannot be recalled.`)) return;
  button.disabled = true;
  message($("pushCampaignMessage"), "Sending notification…");
  try {
    const result = await call("adminSendOfferNotification", { title, body, path });
    message($("pushCampaignMessage"), `Sent to ${result.sent} of ${result.eligible} subscribed browsers.${result.failed ? ` ${result.failed} could not be reached.` : ""}${result.removed ? ` Removed ${result.removed} expired subscriptions.` : ""}`, "success");
  } catch (error) {
    message($("pushCampaignMessage"), friendlyError(error), "error");
  } finally {
    button.disabled = false;
  }
});
async function loadAnalytics() {
  message($("analyticsMessage"), "Loading sales…");
  try {
    const data = await call("adminGetSalesAnalytics", { range: analyticsRange });
    $("metricSales").textContent = money(data.summary.total.sales); $("metricOrders").textContent = `${data.summary.total.orders} orders`;
    $("metricOnlineSales").textContent = money(data.summary.online.sales); $("metricOnlineOrders").textContent = `${data.summary.online.orders} orders`;
    $("metricWalkinSales").textContent = money(data.summary.walkIn.sales); $("metricWalkinOrders").textContent = `${data.summary.walkIn.orders} orders`;
    const rows = data.items.slice(0, 50);
    $("itemSalesRows").innerHTML = rows.length ? rows.map(row => `<tr><td>${escapeHtml(row.name)}</td><td>${Number(row.quantity)}</td><td>${money(row.listedValue)}</td></tr>`).join("") : '<tr><td colspan="3" class="empty-cell">No sales for this period yet.</td></tr>';
    const locations = data.locations || [];
    $("locationSalesRows").innerHTML = locations.length ? locations.map(row => `<tr><td>${escapeHtml(row.location)}</td><td>${Number(row.orders)}</td><td>${money(row.sales)}</td></tr>`).join("") : '<tr><td colspan="3" class="empty-cell">No sales for this period yet.</td></tr>';
    const weekdays = data.weekdays || [], max = Math.max(1, ...weekdays.map(row => Number(row.sales)));
    $("weekdayChart").innerHTML = weekdays.map(row => `<div class="weekday-row"><span>${escapeHtml(row.day)}</span><div class="weekday-track"><div class="weekday-fill" style="width:${Math.max(0, Math.min(100, Number(row.sales) / max * 100))}%"></div></div><strong>${money(row.sales)}</strong></div>`).join("");
    message($("analyticsMessage"), `${data.range === "today" ? "Today" : data.range === "week" ? "This week" : "This month"} · ${data.startDate} to ${data.endDate}${data.truncated ? " · Showing the most recent 20,000 orders" : ""}`, "success");
    renderGoogleAdsAnalytics(data.googleAds, data);
  } catch (error) { message($("analyticsMessage"), friendlyError(error), "error"); message($("googleAdsAnalyticsMessage"), friendlyError(error), "error"); }
}
function renderGoogleAdsAnalytics(ads, report) {
  if (!ads) {
    message($("googleAdsAnalyticsMessage"), "Google Ads attribution data is not available from this report.", "error");
    return;
  }
  $("adsAttributedConversions").textContent = Number(ads.attributedConversions || 0).toLocaleString("en-IN");
  $("adsClicks").textContent = Number(ads.adClicks || 0).toLocaleString("en-IN");
  $("adsAttributedValue").textContent = money(ads.attributedOrderValue);
  $("adsWebsiteOrders").textContent = Number(ads.websiteOrders || 0).toLocaleString("en-IN");
  $("adsWebsiteValue").textContent = `${money(ads.websiteOrderValue)} total website order value`;
  $("adsVisits").textContent = ads.visits == null ? "Not connected" : Number(ads.visits).toLocaleString("en-IN");
  const daily = ads.daily || [];
  $("googleAdsDailyRows").innerHTML = daily.length ? daily.map(row => `<tr><td>${escapeHtml(row.date)}</td><td>${Number(row.adClicks || 0).toLocaleString("en-IN")}</td><td>${Number(row.websiteOrders || 0)}</td><td>${Number(row.attributedConversions || 0)}</td><td>${money(row.attributedOrderValue)}</td></tr>`).join("") : '<tr><td colspan="5" class="empty-cell">No ad clicks or orders for this period yet.</td></tr>';
  const orders = ads.orders || [];
  $("googleAdsOrderRows").innerHTML = orders.length ? orders.map(row => `<tr><td>${escapeHtml(dateText(row.createdAt))}</td><td>${escapeHtml(row.mobile || "—")}</td><td>${escapeHtml(row.orderNumber || "—")}</td><td>${money(row.value)}</td><td class="google-click-id"><span>${escapeHtml(`${String(row.clickIdType || "").toUpperCase()}: ${row.clickId || ""}`)}</span></td></tr>`).join("") : '<tr><td colspan="5" class="empty-cell">No attributed orders for this period yet.</td></tr>';
  const period = report.range === "today" ? "Today" : report.range === "week" ? "This week" : "This month";
  message($("googleAdsAnalyticsMessage"), `${period} · ${report.startDate} to ${report.endDate} · refreshed ${new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}${ads.truncatedAdClicks ? " · Showing the first 20,000 ad clicks" : ""}${ads.truncatedOrders ? " · Showing the latest 500 attributed orders" : ""}`, "success");
}
document.querySelectorAll("[data-range]").forEach(button => button.addEventListener("click", () => {
  analyticsRange = button.dataset.range; document.querySelectorAll("[data-range]").forEach(item => item.classList.toggle("selected", item.dataset.range === analyticsRange)); loadAnalytics();
}));

const salesExportRange = $("salesExportRange");
salesExportRange.addEventListener("change", () => { $("salesCustomDates").hidden = salesExportRange.value !== "custom"; });
const csvCell = value => { const text = String(value ?? ""); const safe = /^[\s]*[=+@-]/.test(text) ? `'${text}` : text; return `"${safe.replace(/"/g, '""')}"`; };
function downloadBlob(content, type, filename) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a"); link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function salesExportPayload() {
  const data = { range: salesExportRange.value };
  if (data.range === "custom") { data.startDate = $("salesExportStart").value; data.endDate = $("salesExportEnd").value; }
  return data;
}
async function fetchSalesExport(button) {
  const messageEl = $("salesExportMessage");
  button.disabled = true; $("downloadSalesExcel").disabled = true; $("downloadSalesPdf").disabled = true;
  message(messageEl, "Preparing sales report…");
  try {
    const data = await call("adminExportSales", salesExportPayload());
    if (data.truncated) message(messageEl, "The report reached the 20,000 order export limit. Narrow the date range to download all matching rows.", "error");
    else message(messageEl, `${data.orders.length} orders · ${money(data.summary.sales)} · ${data.startDate} to ${data.endDate}`, "success");
    return data;
  } catch (error) { message(messageEl, friendlyError(error), "error"); return null; }
  finally { button.disabled = false; $("downloadSalesExcel").disabled = false; $("downloadSalesPdf").disabled = false; }
}
$("downloadSalesExcel").addEventListener("click", async event => {
  const data = await fetchSalesExport(event.currentTarget); if (!data) return;
  const headers = ["Order number", "Date/time (UTC)", "Order type", "Status", "Items", "Item total (INR)", "Delivery (INR)", "Discount (INR)", "Total (INR)", "Payment method", "Payment status"];
  const rows = data.orders.map(order => [order.orderNumber, order.createdAt, order.channel, order.status, order.items, order.itemTotal, order.delivery, order.discount, order.total, order.paymentMethod, order.paymentStatus]);
  const csv = [headers, ...rows].map(row => row.map(csvCell).join(",")).join("\r\n");
  downloadBlob(`\ufeff${csv}`, "text/csv;charset=utf-8", `craving-heaven-sales-${data.startDate}-to-${data.endDate}.csv`);
});
const pdfAscii = value => String(value ?? "").normalize("NFKD").replace(/[^\x20-\x7E]/g, "").replace(/([\\()])/g, "\\$1");
function createSalesPdf(data) {
  const lines = ["CRAVING HEAVEN - SALES REPORT", `Period: ${data.startDate} to ${data.endDate} (Mumbai time)`, `Orders: ${data.summary.orders}    Total sales: INR ${Number(data.summary.sales).toFixed(2)}`, "", "ORDER DETAILS", ...data.orders.flatMap(order => [
    `${order.orderNumber} | ${order.createdAt ? new Date(order.createdAt).toLocaleString("en-GB", { timeZone: "Asia/Kolkata" }) : ""} | ${order.channel} | ${order.status}`,
    `Items: ${order.items || "-"}`,
    `Item total: INR ${order.itemTotal.toFixed(2)} | Delivery: INR ${order.delivery.toFixed(2)} | Discount: INR ${order.discount.toFixed(2)} | Total: INR ${order.total.toFixed(2)}`,
    `Payment: ${order.paymentMethod} (${order.paymentStatus})`, ""
  ])];
  const pages = [];
  for (let i = 0; i < lines.length; i += 48) pages.push(lines.slice(i, i + 48));
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const pageRefs = [];
  pages.forEach((pageLines, index) => {
    const pageId = objects.length + 1, contentId = pageId + 1; pageRefs.push(`${pageId} 0 R`);
    const content = `BT /F1 9 Tf 42 800 Td 12 TL ${pageLines.map(line => `(${pdfAscii(line).slice(0, 180)}) Tj T*`).join(" ")} ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
    objects.push(`<< /Length ${new TextEncoder().encode(content).length} >>\nstream\n${content}\nendstream`);
  });
  objects[1] = `<< /Type /Pages /Kids [${pageRefs.join(" ")}] /Count ${pageRefs.length} >>`;
  let pdf = "%PDF-1.4\n", offsets = [0];
  objects.forEach((object, index) => { offsets.push(new TextEncoder().encode(pdf).length); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = new TextEncoder().encode(pdf).length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return pdf;
}
$("downloadSalesPdf").addEventListener("click", async event => {
  const data = await fetchSalesExport(event.currentTarget); if (!data) return;
  downloadBlob(createSalesPdf(data), "application/pdf", `craving-heaven-sales-${data.startDate}-to-${data.endDate}.pdf`);
});

async function loadCustomers() {
  try { const result = await call("adminListCustomers"); customers = result.customers || []; renderCustomers(); renderRecipients(); }
  catch (error) { $("customerRows").innerHTML = `<p class="message error">${escapeHtml(friendlyError(error))}</p>`; }
}
function filteredCustomers() {
  const term = $("customerSearch").value.trim().toLowerCase();
  return customers.filter(customer => !term || `${customer.name} ${customer.mobile}`.toLowerCase().includes(term));
}
function renderCustomers() {
  const rows = filteredCustomers();
  $("customerRows").innerHTML = rows.length ? rows.map(customer => `<button class="customer-row" type="button" data-customer-uid="${escapeHtml(customer.uid)}" data-customer-mobile="${escapeHtml(customer.mobile)}"><strong>${escapeHtml(customer.name)}</strong><span>${escapeHtml(customer.mobile)} · ${customer.orders} orders · ${money(customer.spend)}</span></button>`).join("") : '<p class="empty-cell">No customers found in recent orders.</p>';
  $("customerRows").querySelectorAll("[data-customer-mobile]").forEach(button => button.addEventListener("click", () => loadCustomerDetails(button.dataset.customerUid, mobileDigits(button.dataset.customerMobile))));
}
$("customerSearch").addEventListener("input", renderCustomers);
$("refreshCustomers").addEventListener("click", loadCustomers);
$("customerLookupForm").addEventListener("submit", event => { event.preventDefault(); loadCustomerDetails("", $("customerLookupMobile").value); });
async function loadCustomerDetails(uid, mobile) {
  const panel = $("customerDetails"); panel.innerHTML = '<p class="empty-cell">Loading customer account…</p>';
  try {
    const detail = await call("adminGetCustomerDetails", { uid, mobile });
    const addressCard = (address, fallbackLabel) => {
      if (typeof address === "string") return `<article class="customer-address"><strong>${escapeHtml(fallbackLabel)}</strong><p>${escapeHtml(address)}</p></article>`;
      const label = address.label || fallbackLabel;
      const contact = address.name ? `<br>${escapeHtml(address.name)}` : "";
      const addressText = [address.address, address.landmark ? `Near ${address.landmark}` : "", address.area].filter(Boolean).map(escapeHtml).join("<br>");
      const orderRef = address.orderId ? `<small>From order ${escapeHtml(address.orderNumber || String(address.orderId).slice(-4).toUpperCase())}${address.createdAt ? ` · ${dateText(address.createdAt)}` : ""}</small>` : "";
      return `<article class="customer-address"><strong>${escapeHtml(label)}</strong>${orderRef}<p>${contact}${addressText ? `<br>${addressText}` : ""}</p></article>`;
    };
    const savedAddressCards = (detail.addresses || []).filter(Boolean).map((address, index) => addressCard(address, `Saved address ${index + 1}`)).join("");
    const pastAddressCards = (detail.orderAddresses || []).map((address, index) => addressCard(address, `Delivery destination ${index + 1}`)).join("");
    const completedRewardCards = (detail.completedRewardHistory || []).slice(0, 30).map(reward => `<article class="history-order"><strong>${escapeHtml(reward.title)}</strong><p>${escapeHtml(reward.type)} · order ${escapeHtml(reward.orderNumber)} · ${dateText(reward.createdAt)}</p></article>`).join("");
    const availableRewardCards = (detail.availableRewards || []).map(reward => `<article class="history-order"><strong>${escapeHtml(reward.title || reward.definition?.title || "Reward")}</strong><p>Ready to use${reward.expiresAt ? ` · expires ${dateText(reward.expiresAt)}` : ""}${reward.detail ? `<br>${escapeHtml(reward.detail)}` : ""}</p></article>`).join("");
    const upcomingRewardCards = (detail.upcomingRewards || []).map(reward => `<article class="history-order"><strong>Order ${Number(reward.order)} · ${escapeHtml(reward.title)}</strong><p>${escapeHtml(reward.detail || "Complete orders to unlock this reward.")} · ${Number(reward.ordersAway)} ${Number(reward.ordersAway) === 1 ? "order" : "orders"} to go</p></article>`).join("");
    const firstOrderGiftStatus = detail.welcomeCompleted ? "Already used" : detail.firstOrderGiftEligible ? "Available · burger is added to a qualifying first order" : detail.uid ? "Not available · first online order already placed or reserved" : "No verified customer account";
    panel.innerHTML = `<div class="detail-top"><div><span class="eyebrow">CUSTOMER ACCOUNT</span><h3>${escapeHtml(detail.name)}</h3><p>${escapeHtml(detail.mobile || mobile)}</p></div><a class="button button-quiet" target="_blank" rel="noopener" href="https://wa.me/91${escapeHtml(mobileDigits(detail.mobile || mobile))}">Open WhatsApp</a></div>
      <div class="detail-stats"><span class="detail-chip">✦ ${Number(detail.points || 0)} Craving Points</span><span class="detail-chip">${Number(detail.completedOrders || 0)} completed orders</span><span class="detail-chip">${detail.orders.length} total orders</span><span class="detail-chip">${(detail.availableRewards || []).length} ready rewards</span><span class="detail-chip">${money(detail.orders.filter(order => !["cancelled", "canceled"].includes(String(order.status || "").toLowerCase())).reduce((sum, order) => sum + Number(order.total || 0), 0))} order value</span></div>
      <section class="customer-reward-overview"><h3>First-order burger offer</h3><p>${escapeHtml(firstOrderGiftStatus)}</p><h3>Ready-to-use rewards</h3><div class="order-history">${availableRewardCards || '<p class="muted">No rewards are currently ready to use.</p>'}</div><h3>Rewards earned and used</h3><div class="order-history">${completedRewardCards || '<p class="muted">No completed reward activity found yet.</p>'}</div><h3>Next rewards</h3><div class="order-history">${upcomingRewardCards || '<p class="muted">No upcoming rewards are configured.</p>'}</div></section>
      ${detail.uid ? `<section class="customer-access-control"><div><strong>${detail.customerDataDeleted ? "Customer data deleted" : `Account access · ${detail.customerBlocked ? "Blocked" : "Active"}`}</strong><small>${detail.customerDataDeleted ? (detail.isTeamAccount ? "Customer ordering was removed while staff/admin access stayed active. You can restore ordering as a fresh customer profile." : "Customer account data and customer access were removed.") : detail.customerBlocked ? "This customer cannot read account data or place online orders." : "Block sign-in and online ordering for this customer. You can restore access here."}</small></div><div class="customer-access-actions">${detail.customerDataDeleted ? `<span class="role-pill">Customer data deleted</span>${detail.isTeamAccount ? `<button id="customerRestoreButton" class="button button-primary" type="button">Restore customer ordering</button>` : ""}` : `${detail.customerBlockManaged ? `<button id="customerBlockButton" class="button button-quiet" type="button">Restore customer access</button>` : detail.accountDisabled ? `<span class="role-pill">Already disabled</span>` : `<button id="customerBlockButton" class="button button-danger" type="button">Block customer</button>`}<button id="customerDeleteButton" class="button button-danger" type="button">${detail.isTeamAccount ? "Delete customer data" : "Delete customer account"}</button>`}</div><small class="customer-delete-note">${detail.isTeamAccount ? "Deleting customer data removes addresses, Craving Points, rewards, and personal order details. Staff/admin login and permissions are retained." : "Permanently removes login, saved addresses, points, and rewards. Past orders stay for reporting with personal contact details removed."}</small><p id="customerAccessMessage" class="message" role="status"></p></section>` : ""}
      <h3>Saved addresses</h3><div class="customer-address-list">${savedAddressCards || '<p class="muted">No saved addresses yet.</p>'}</div>
      ${pastAddressCards ? `<h3>Other delivery destinations from orders</h3><div class="customer-address-list">${pastAddressCards}</div>` : ""}
      <h3>Order history ${detail.historyLimited ? "(recent 1,000)" : ""}</h3><div class="order-history">${detail.orders.length ? detail.orders.map(order => { const prefix = order.source === "walk-in" ? "WK" : order.orderType === "pickup" ? "PK" : "DL"; const orderNumber = order.orderNumber || `${prefix}-${String(order.id).slice(-4).toUpperCase()}`; return `<article class="history-order"><strong>Order ${escapeHtml(orderNumber)} · ${escapeHtml(order.status || "new")} · ${money(order.total)}</strong><p>${dateText(order.createdAt)} · ${escapeHtml(order.source === "walk-in" ? "Walk-in" : (order.orderType || "delivery"))}<br>${escapeHtml((order.items || []).map(item => `${item.name} × ${item.qty}${item.isWelcomeReward ? " · FREE FIRST-ORDER GIFT" : item.isFreeOffer || item.isLoyaltyReward ? " · FREE REWARD" : ""}`).join(" · "))}</p></article>`; }).join("") : "<p class='empty-cell'>No order history found.</p>"}</div>`;
    const blockButton = $("customerBlockButton");
    if (blockButton) blockButton.addEventListener("click", async () => {
      const nextBlocked = !detail.customerBlockManaged;
      const verb = nextBlocked ? "block" : "restore access for";
      if (!window.confirm(`Are you sure you want to ${verb} ${detail.name || detail.mobile}? ${nextBlocked ? "They will be signed out and cannot place online orders." : "They will be able to sign in and order again."}`)) return;
      blockButton.disabled = true;
      try {
        await call("adminSetCustomerBlocked", { mobile: detail.mobile || mobile, blocked: nextBlocked });
        await Promise.all([loadCustomerDetails(detail.uid, detail.mobile || mobile), loadCustomers()]);
      } catch (error) {
        const status = $("customerAccessMessage");
        if (status) message(status, friendlyError(error), "error");
        blockButton.disabled = false;
      }
    });
    const restoreButton = $("customerRestoreButton");
    if (restoreButton) restoreButton.addEventListener("click", async () => {
      const accepted = window.confirm(`Restore customer ordering for ${detail.name || detail.mobile}? This creates a fresh customer profile. Previously deleted addresses, Craving Points, rewards, and personal order history cannot be recovered. Staff/admin access will remain unchanged.`);
      if (!accepted) return;
      restoreButton.disabled = true;
      try {
        const result = await call("adminRestoreTeamCustomerAccess", { mobile: detail.mobile || mobile });
        await Promise.all([loadCustomerDetails(detail.uid, detail.mobile || mobile), loadCustomers()]);
        const status = $("customerAccessMessage");
        if (status) message(status, `${result.message} Sign out of the customer session and sign in again to refresh access.`, "success");
      } catch (error) {
        const status = $("customerAccessMessage");
        if (status) message(status, friendlyError(error), "error");
        restoreButton.disabled = false;
      }
    });
    const deleteButton = $("customerDeleteButton");
    if (deleteButton) deleteButton.addEventListener("click", async () => {
      const confirmationMessage = detail.isTeamAccount
        ? `This deletes ${detail.name || detail.mobile}'s customer profile, saved addresses, Craving Points, rewards, customer ordering access, and personal details from order history. Staff/admin login and permissions will stay active. Type DELETE to continue.`
        : `This permanently deletes ${detail.name || detail.mobile}'s login, saved addresses, Craving Points, and rewards. Past orders will remain with personal contact details removed. Type DELETE to continue.`;
      const typedConfirmation = window.prompt(confirmationMessage);
      if (typedConfirmation !== "DELETE") return;
      deleteButton.disabled = true;
      try {
        const result = await call("adminDeleteCustomerAccount", { mobile: detail.mobile || mobile });
        panel.innerHTML = `<p class="message success">${escapeHtml(result.message)}</p><p class="muted">The customer account has been removed. Historical order totals and items remain available for reporting.</p>`;
        await loadCustomers();
      } catch (error) {
        const status = $("customerAccessMessage");
        if (status) message(status, friendlyError(error), "error");
        deleteButton.disabled = false;
      }
    });
  } catch (error) { panel.innerHTML = `<p class="message error">${escapeHtml(friendlyError(error))}</p><form id="customerLookupForm" class="lookup-form"><input id="customerLookupMobile" inputmode="tel" placeholder="10-digit mobile number"><button class="button button-primary" type="submit">Look up</button></form>`; $("customerLookupForm").addEventListener("submit", event => { event.preventDefault(); loadCustomerDetails("", $("customerLookupMobile").value); }); }
}

async function loadAccess() {
  try {
    const result = await call("adminListAccessUsers");
    $("accessRows").innerHTML = result.users.length ? result.users.map(user => `<tr><td>${escapeHtml(user.name || "—")}</td><td>${escapeHtml(user.email || "—")}</td><td>${escapeHtml(user.mobile || "—")}</td><td><span class="role-pill">${user.role === "admin" ? "Admin" : "Staff"}</span></td><td>${dateText(user.lastSignIn)}</td><td>${user.disabled ? "Disabled" : "Active"}</td></tr>`).join("") : '<tr><td colspan="6" class="empty-cell">No staff or admin accounts found.</td></tr>';
  } catch (error) { $("accessRows").innerHTML = `<tr><td colspan="6" class="message error">${escapeHtml(friendlyError(error))}</td></tr>`; }
}
$("refreshAccess").addEventListener("click", loadAccess);
$("accessForm").addEventListener("submit", async event => {
  event.preventDefault(); const button = event.submitter; button.disabled = true;
  try { const result = await call("adminSetUserRole", { email: $("accessEmail").value.trim().toLowerCase(), role: $("accessRole").value }); message($("accessMessage"), result.message, "success"); event.target.reset(); await loadAccess(); }
  catch (error) { message($("accessMessage"), friendlyError(error), "error"); }
  finally { button.disabled = false; }
});

$("adminEmailChangeForm").addEventListener("submit", async event => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  message($("adminEmailChangeMessage"), "Sending verification link…");
  try {
    const email = $("newAdminEmail").value.trim().toLowerCase();
    await verifyBeforeUpdateEmail(auth.currentUser, email);
    message($("adminEmailChangeMessage"), `Verification link sent to ${email}. Confirm it before signing in with the new email.`, "success");
    event.target.reset();
  } catch (error) {
    message($("adminEmailChangeMessage"), friendlyError(error), "error");
  } finally { button.disabled = false; }
});

$("adminTransferForm").addEventListener("submit", async event => {
  event.preventDefault();
  const button = event.submitter;
  const email = $("successorAdminEmail").value.trim().toLowerCase();
  if (!confirm(`Transfer the sole Admin role to ${email}? Your current Admin session will be signed out.`)) return;
  button.disabled = true;
  message($("adminTransferMessage"), "Transferring Admin access…");
  try {
    const result = await call("adminTransferSoleAdmin", { email });
    message($("adminTransferMessage"), result.message, "success");
    setTimeout(() => signOut(auth), 1200);
  } catch (error) {
    message($("adminTransferMessage"), friendlyError(error), "error");
    button.disabled = false;
  }
});

async function loadBusinessConfig() {
  try {
    const config = await call("adminGetBusinessConfig"); menu = config.menu || {}; combos = config.combos || []; rewards = config.rewards?.journey || []; homeMarketingCards = config.marketingCards || [];
    gameConfig = config.cravingDashDraft || config.cravingDash || { enabled: false, campaignId: "campaign-v1", roundTargetScore: 50, defaultReward: null, checkpoints: [] };
    gameIsLive = config.cravingDashLive === true;
    gameHasUnpublishedChanges = config.cravingDashHasUnpublishedChanges === true;
    renderMenuEditor(); renderMarketingEditor(); renderRewardEditor(); renderBenefitRewardOptions(); renderGameEditor();
  } catch (error) { message($("menuMessage"), friendlyError(error), "error"); message($("rewardsMessage"), friendlyError(error), "error"); message($("gameConfigMessage"), friendlyError(error), "error"); }
}

function marketingChoices() {
  const menuItems = Object.entries(menu).flatMap(([categoryId, section]) => (section.items || []).flatMap(item => {
    const hidden = section.hidden === true || item.hidden === true;
    const options = item.options?.length ? item.options.map(option => ({ name: option.name, hidden, categoryId })) : [{ name: item.name, hidden, categoryId }];
    return options.map(choice => ({ ...choice, type: "menu" }));
  }));
  return [...menuItems, ...combos.map(combo => ({ name: combo.name, type: "combo", hidden: combo.hidden === true }))];
}
function renderMarketingEditor() {
  const editor = $("marketingEditor");
  if (!editor) return;
  const choices = marketingChoices();
  editor.innerHTML = homeMarketingCards.map(card => {
    const options = choices.map(choice => {
      const value = `${choice.type}::${choice.name}`;
      return `<option value="${escapeHtml(value)}">${choice.type === "combo" ? "COMBO" : "MENU"} · ${escapeHtml(choice.name)}${choice.hidden ? " · HIDDEN FROM CUSTOMERS" : ""}</option>`;
    }).join("");
    const items = (card.items || []).map((item, index) => `<li class="marketing-item-chip" data-marketing-item data-type="${escapeHtml(item.type)}" data-name="${escapeHtml(item.name)}"><span>${item.type === "combo" ? "COMBO" : "MENU"} · ${escapeHtml(item.name)}</span><button type="button" data-remove-marketing-item="${index}" aria-label="Remove ${escapeHtml(item.name)}">×</button></li>`).join("");
    return `<article class="card marketing-editor-card" data-marketing-card="${escapeHtml(card.id)}"><header><div><span class="eyebrow">HOME CARD</span><h3>${escapeHtml(card.title)}</h3></div><span class="role-pill">${(card.items || []).length} products</span></header><div class="marketing-card-fields"><label>Card title<input class="marketing-card-title" maxlength="50" value="${escapeHtml(card.title)}" required></label><label>Background color<input class="marketing-card-color" type="color" value="${escapeHtml(card.backgroundColor || "#fff0df")}"></label><label class="marketing-card-image-field">Background image path<input class="marketing-card-image" maxlength="180" value="${escapeHtml(card.backgroundImage || "")}" placeholder="Optional: images/banners/favourites.webp"></label></div><div class="marketing-products-editor"><label>Add a product<select class="marketing-card-choice"><option value="">Choose a menu item or combo</option>${options}</select></label><button class="button button-quiet" type="button" data-add-marketing-item>Add product</button></div><ul class="marketing-item-list">${items || '<li class="empty-cell">No products selected yet.</li>'}</ul><p class="footnote">Shows up to four visible products. The “See all” link appears only if more than four are configured.</p></article>`;
  }).join("");
  editor.querySelectorAll("[data-add-marketing-item]").forEach(button => button.addEventListener("click", () => {
    const row = button.closest("[data-marketing-card]"), select = row.querySelector(".marketing-card-choice"), [type, ...nameParts] = select.value.split("::"), name = nameParts.join("::");
    if (!type || !name) return message($("marketingMessage"), "Choose a menu item or combo first.", "error");
    const card = homeMarketingCards.find(item => item.id === row.dataset.marketingCard);
    if (card.items.some(item => item.type === type && item.name === name)) return message($("marketingMessage"), "That product is already on this card.", "error");
    card.items.push({ type, name }); renderMarketingEditor(); message($("marketingMessage"), `${name} added. Save the marketing cards to publish it.`, "success");
  }));
  editor.querySelectorAll("[data-remove-marketing-item]").forEach(button => button.addEventListener("click", () => {
    const row = button.closest("[data-marketing-card]"), card = homeMarketingCards.find(item => item.id === row.dataset.marketingCard);
    card.items.splice(Number(button.dataset.removeMarketingItem), 1); renderMarketingEditor(); message($("marketingMessage"), "Product removed locally. Save the marketing cards to publish the change.", "success");
  }));
}
$("saveMarketingCards").addEventListener("click", async event => {
  const button = event.currentTarget; button.disabled = true;
  try {
    const cards = [...$("marketingEditor").querySelectorAll("[data-marketing-card]")].map(row => ({
      ...homeMarketingCards.find(card => card.id === row.dataset.marketingCard),
      title: row.querySelector(".marketing-card-title").value.trim(),
      backgroundColor: row.querySelector(".marketing-card-color").value,
      backgroundImage: row.querySelector(".marketing-card-image").value.trim(),
      items: [...row.querySelectorAll("[data-marketing-item]")].map(item => ({ type: item.dataset.type, name: item.dataset.name }))
    }));
    const result = await call("adminSaveHomeMarketingCards", { cards }); homeMarketingCards = cards; renderMarketingEditor();
    message($("marketingMessage"), `Saved to Firebase · ${result.cards} cards, ${result.products} products.`, "success");
  } catch (error) { message($("marketingMessage"), friendlyError(error), "error"); }
  finally { button.disabled = false; }
});

function gameFoodOptions(selected) {
 const names=[...new Set(Object.entries(menu).flatMap(([k,s])=>/extra|dip/i.test(k+s.title)?[]:(s.items||[]).flatMap(i=>i.options?.length?i.options.map(o=>o.name):[i.name])).concat((combos||[]).map(c=>c.name)))];
 return '<option value="">Select menu item</option>'+names.map(n=>'<option '+(n===selected?'selected':'')+'>'+escapeHtml(n)+'</option>').join('');
}
function rewardFoodOptions(selected) {
 const names=[...new Set(Object.entries(menu).flatMap(([k,s])=>/extra|dip/i.test(k+s.title)?[]:(s.items||[]).flatMap(i=>i.options?.length?i.options.map(o=>o.name):[i.name])))];
 return '<option value="">Select regular menu item</option>'+names.map(n=>'<option value="'+escapeHtml(n)+'" '+(n===selected?'selected':'')+'>'+escapeHtml(n)+'</option>').join('');
}
function rewardBuyGetOptions(selected) {
 const names=[...new Set(Object.values(menu).flatMap(section=>(section.items||[]).flatMap(item=>item.options?.length?item.options.map(option=>option.name):[item.name])).concat((combos||[]).map(combo=>combo.name)).filter(Boolean))];
 return '<option value="">Select menu item or combo</option>'+names.map(name=>'<option value="'+escapeHtml(name)+'" '+(name===selected?'selected':'')+'>'+escapeHtml(name)+'</option>').join('');
}
function gameRewardDescription(r={}) { return r?.kind==='points'?Number(r.points||0)+' Craving Points · expires in 48 hours':r?.kind==='free-item'?'Free '+(r.item||'menu item')+' · 48-hour voucher':r?.kind==='percent-discount'?Number(r.percent||0)+'% discount · 48-hour voucher':'No reward configured'; }
function rewardFields(p,r={}) { const k=r.kind||'points';return '<div class="game-reward-fields"><label>Reward<select class="'+p+'-kind"><option value="points" '+(k==='points'?'selected':'')+'>Craving Points · 48-hour expiry</option><option value="free-item" '+(k==='free-item'?'selected':'')+'>Free menu item/combo · 48-hour expiry</option><option value="percent-discount" '+(k==='percent-discount'?'selected':'')+'>Discount percent · 48-hour expiry</option></select></label><label class="'+p+'-points-field">Points<input class="'+p+'-points" type="number" min="1" max="10000" step="1" value="'+(r.points||100)+'"></label><label class="'+p+'-item-field">Free item/combo<select class="'+p+'-item">'+gameFoodOptions(r.item)+'</select></label><label class="'+p+'-percent-field">Discount %<input class="'+p+'-percent" type="number" min="1" max="100" value="'+(r.percent||10)+'"></label><label class="'+p+'-minimum-field">Min food spend ₹<input class="'+p+'-minimum" type="number" min="0" max="5000" value="'+(r.minimum||0)+'"></label><label class="'+p+'-cap-field">Discount cap ₹<input class="'+p+'-cap" type="number" min="0" max="10000" value="'+(r.maxDiscount||0)+'"></label></div>'; }
function readGameReward(el,p){const k=el.querySelector('.'+p+'-kind').value;if(k==='points')return{kind:k,points:Number(el.querySelector('.'+p+'-points').value)};if(k==='free-item')return{kind:k,item:el.querySelector('.'+p+'-item').value,minimum:Number(el.querySelector('.'+p+'-minimum').value)};return{kind:k,percent:Number(el.querySelector('.'+p+'-percent').value),minimum:Number(el.querySelector('.'+p+'-minimum').value),maxDiscount:Number(el.querySelector('.'+p+'-cap').value)};}
function bindGameReward(el,p){const toggle=()=>{const k=el.querySelector('.'+p+'-kind').value;for(const[f,v]of[['points-field',k==='points'],['item-field',k==='free-item'],['percent-field',k==='percent-discount'],['minimum-field',k!=='points'],['cap-field',k==='percent-discount']])el.querySelector('.'+p+'-'+f).hidden=!v;};el.querySelector('.'+p+'-kind').onchange=()=>{toggle();gameHasUnpublishedChanges=true;renderGamePreview();updateGamePublishButton();};toggle();el.querySelectorAll('input,select').forEach(x=>x.oninput=()=>{gameHasUnpublishedChanges=true;renderGamePreview();updateGamePublishButton();});}
function readGameEditor(){const d=$('gameDefaultRewardEditor');return{enabled:true,campaignId:$('gameCampaignId').value.trim(),roundTargetScore:Number($('gameRoundTarget').value),defaultReward:d.querySelector('.game-default-kind')?readGameReward(d,'game-default'):null,checkpoints:[...$('gameStageEditor').querySelectorAll('.game-stage-row')].map((r,i)=>({id:r.dataset.id||'milestone-'+(i+1),title:r.querySelector('.game-stage-title').value.trim(),level:Number(r.querySelector('.game-stage-level').value),everyLevels:Number(r.querySelector('.game-stage-repeat').value),minScore:Number(r.querySelector('.game-stage-score').value),enabled:r.querySelector('.game-stage-enabled').checked,reward:readGameReward(r,'checkpoint')}))};}
function renderGameEditor(){if(!$('gameStageEditor'))return;$('gameCampaignId').value=gameConfig.campaignId||'campaign-v1';$('gameRoundTarget').value=Number(gameConfig.roundTargetScore||50);$('gameLiveStatus').textContent=gameIsLive?(gameHasUnpublishedChanges?'LIVE · UNSAVED DRAFT':'LIVE · CUSTOMERS CAN PLAY'):'COMING SOON · CUSTOMER PLAY IS OFF';$('gameLiveStatus').classList.toggle('is-live',gameIsLive);updateGamePublishButton();const d=$('gameDefaultRewardEditor');d.innerHTML=gameConfig.defaultReward?rewardFields('game-default',gameConfig.defaultReward)+'<button id="removeDefaultGameReward" type="button" class="text-button">Remove</button>':'<p class="muted">Required before the game can go live: a reward for every cleared level.</p><button id="addDefaultGameReward" type="button" class="button button-quiet">＋ Set reward for every level</button>';if(gameConfig.defaultReward){bindGameReward(d,'game-default');$('removeDefaultGameReward').onclick=()=>{gameConfig=readGameEditor();gameConfig.defaultReward=null;gameHasUnpublishedChanges=true;renderGameEditor();};}else $('addDefaultGameReward').onclick=()=>{gameConfig=readGameEditor();gameConfig.defaultReward={kind:'points',points:100};gameHasUnpublishedChanges=true;renderGameEditor();};const cs=Array.isArray(gameConfig.checkpoints)?gameConfig.checkpoints:[];$('gameStageEditor').innerHTML=cs.length?cs.map((c,i)=>'<article class="card game-stage-row" data-game-stage-index="'+i+'" data-id="'+escapeHtml(c.id||'')+'"><header><b>MILESTONE '+(i+1)+'</b><label><input class="game-stage-enabled" type="checkbox" '+(c.enabled===false?'':'checked')+'> Active</label><button type="button" class="remove-button" data-game-remove>Remove</button></header><div class="game-checkpoint-fields"><label>Name<input class="game-stage-title" maxlength="60" value="'+escapeHtml(c.title||'')+'"></label><label>Level<input class="game-stage-level" type="number" min="1" value="'+Number(c.level||1)+'"></label><label>Repeat every N levels<input class="game-stage-repeat" type="number" min="0" value="'+Number(c.everyLevels||0)+'"><small>0 means once only.</small></label><label>Minimum score<input class="game-stage-score" type="number" min="0" max="240" value="'+Number(c.minScore||0)+'"></label></div>'+rewardFields('checkpoint',c.reward||{})+'<small>All game rewards expire after 48 hours.</small></article>').join(''):'<div class="card empty-cell">No special milestones. The every-level reward can continue indefinitely.</div>';$('gameStageEditor').querySelectorAll('.game-stage-row').forEach(r=>{bindGameReward(r,'checkpoint');r.querySelectorAll('input').forEach(x=>x.oninput=()=>{gameHasUnpublishedChanges=true;renderGamePreview();updateGamePublishButton();});r.querySelector('[data-game-remove]').onclick=()=>{gameConfig=readGameEditor();gameConfig.checkpoints.splice(Number(r.dataset.gameStageIndex),1);gameHasUnpublishedChanges=true;renderGameEditor();};});$('toggleGameLiveButton').disabled=!gameIsLive&&!gameConfig.defaultReward;for(const id of['gameCampaignId','gameRoundTarget','gameTestLevel'])$(id).oninput=()=>{gameHasUnpublishedChanges=true;renderGamePreview();updateGamePublishButton();};renderGamePreview();}
function updateGamePublishButton(){$('toggleGameLiveButton').textContent=gameIsLive?(gameHasUnpublishedChanges?'Publish live updates':'Take game offline'):'Make game live';}
function renderGamePreview(){const d=readGameEditor(),c=d.checkpoints[0],r=c?.reward||d.defaultReward;$('gamePreviewTitle').textContent='Craving Run · Endless levels';$('gamePreviewText').textContent='Rounds continue with no final level. Target score '+d.roundTargetScore+'. '+(c?'Milestone: '+c.title+' at level '+c.level+(c.everyLevels?' and every '+c.everyLevels+' levels':''):'Add special level milestones as needed.');$('gamePreviewReward').textContent=gameRewardDescription(r);}
$('addGameStage').onclick=()=>{gameConfig=readGameEditor();gameConfig.checkpoints.push({id:'milestone-'+crypto.randomUUID().slice(0,8),title:'Bonus level',level:gameConfig.checkpoints.length+1,everyLevels:0,minScore:0,enabled:true,reward:{kind:'points',points:100}});gameHasUnpublishedChanges=true;renderGameEditor();};
$('saveGameDraftButton').onclick=async e=>{const b=e.currentTarget;b.disabled=true;try{const d=readGameEditor(),r=await call('adminSaveCravingDashConfig',{cravingDash:d});gameConfig={...d,enabled:false};gameHasUnpublishedChanges=true;renderGameEditor();message($('gameConfigMessage'),'Private draft saved · '+r.checkpoints+' milestones. Customer play stays off.','success');}catch(x){message($('gameConfigMessage'),friendlyError(x),'error');}finally{b.disabled=false;}};
$('startGameTestButton').onclick=async e=>{const b=e.currentTarget;b.disabled=true;try{const level=Number($('gameTestLevel').value);if(!Number.isSafeInteger(level)||level<1||level>1000000)throw Error('Choose a level from 1 to 1,000,000.');const d=readGameEditor();await call('adminSaveCravingDashConfig',{cravingDash:d});const payload=await call('adminStartCravingDashTest',{level});gameConfig={...d,enabled:false};gameHasUnpublishedChanges=true;renderGameEditor();const f=$('adminGameTestFrame');f.onload=()=>f.contentWindow?.postMessage({type:'craving-dash-admin-test-session',payload},location.origin);f.src='/?gameTest=1&v='+Date.now();gameTestDialog.showModal();message($('gameConfigMessage'),'Admin test does not award points, issue rewards, or change customer progress.','success');}catch(x){message($('gameConfigMessage'),friendlyError(x),'error');}finally{b.disabled=false;}};
$('toggleGameLiveButton').onclick=async e=>{const b=e.currentTarget;b.disabled=true;const publish=!gameIsLive||gameHasUnpublishedChanges;try{const d=readGameEditor(),r=await call('adminSetCravingDashLive',{enabled:publish,...(publish?{cravingDash:d}:{})});gameIsLive=r.enabled===true;gameHasUnpublishedChanges=publish?false:gameHasUnpublishedChanges;gameConfig={...d,enabled:false};renderGameEditor();message($('gameConfigMessage'),gameIsLive?'Craving Run is live · '+r.checkpoints+' active milestones.':'Craving Run is offline. Customers see Coming soon.','success');}catch(x){message($('gameConfigMessage'),friendlyError(x),'error');}finally{b.disabled=false;}};

function renderMenuEditor() {
  const categories = Object.entries(menu);
  $("newItemCategory").innerHTML = categories.map(([id, section]) => `<option value="${escapeHtml(id)}">${escapeHtml(section.title)}</option>`).join("");
  $("menuEditor").innerHTML = categories.map(([id, section]) => `<details class="card editor-category" data-category-id="${escapeHtml(id)}" open><summary>${escapeHtml(section.title)} · ${section.items.length} items</summary><label class="catalog-visibility-toggle"><input class="category-hidden" type="checkbox" ${section.hidden ? "checked" : ""}><span>Hide this entire category from customers</span></label><div class="editor-items">${section.items.map((item, index) => `<article class="editor-item ${item.options ? "has-options" : ""} ${item.hidden ? "is-hidden-from-customer-menu" : ""}" data-category="${escapeHtml(id)}" data-item-index="${index}"><label>Item<input class="item-name" aria-label="Item name" value="${escapeHtml(item.name)}"></label>${item.options ? `<div class="variant-editor" aria-label="${escapeHtml(item.name)} sizes">${item.options.map((option, optionIndex) => `<label>${escapeHtml(option.label)} price (₹)<input class="variant-price" data-option-index="${optionIndex}" aria-label="${escapeHtml(option.label)} price" type="number" min="1" max="20000" step="1" value="${Number(option.price)}"></label>`).join("")}</div>` : `<label>Price (₹)<input class="item-price" aria-label="Item price in rupees" type="number" min="1" max="20000" step="1" value="${Number(item.price || 0)}"></label>`}<label class="item-description-label">Description<input class="item-description" aria-label="Description" value="${escapeHtml(item.description || "")}"></label><label class="catalog-visibility-toggle"><input class="item-hidden" type="checkbox" ${item.hidden ? "checked" : ""}><span>Hide this item from customers</span></label><button type="button" class="remove-button" data-remove-category="${escapeHtml(id)}" data-remove-index="${index}">Remove item</button></article>`).join("")}</div></details>`).join("");
  $("menuEditor").querySelectorAll(".item-hidden").forEach(input => input.addEventListener("change", () => input.closest(".editor-item").classList.toggle("is-hidden-from-customer-menu", input.checked)));
  $("menuEditor").querySelectorAll("[data-remove-index]").forEach(button => button.addEventListener("click", () => {
    const category = button.dataset.removeCategory, index = Number(button.dataset.removeIndex);
    if (!confirm(`Remove ${menu[category].items[index].name} from the live menu?`)) return;
    menu[category].items.splice(index, 1); renderMenuEditor();
  }));
  $("comboEditor").innerHTML = combos.length ? combos.map((combo, index) => `<article class="card combo-editor-row ${combo.hidden ? "is-hidden-from-customer-menu" : ""}" data-combo-index="${index}"><div class="combo-editor-heading"><strong>Combo ${index + 1}</strong><button type="button" class="remove-button" data-remove-combo="${index}">Remove combo</button></div><label class="catalog-visibility-toggle"><input class="combo-hidden" type="checkbox" ${combo.hidden ? "checked" : ""}><span>Hide this combo from customers</span></label><div class="combo-editor-fields"><label>Combo name<input class="combo-name" maxlength="100" value="${escapeHtml(combo.name)}"></label><label>Offer price (₹)<input class="combo-price" type="number" min="1" max="20000" step="1" value="${Number(combo.price)}"></label><label>Menu value (₹)<input class="combo-value" type="number" min="0" max="50000" step="1" value="${Number(combo.value || 0)}"></label><label class="combo-image-field">Image path<input class="combo-image" value="${escapeHtml(combo.image || "")}" placeholder="images/combos/your-combo.png"></label><label class="combo-items-field">Included items<textarea class="combo-items" rows="4" maxlength="4000">${escapeHtml((combo.items || []).join("\n"))}</textarea><small>One included item per line. These are shown to customers and on order details.</small></label></div></article>`).join("") : '<div class="card empty-cell">No combos configured.</div>';
  $("comboEditor").querySelectorAll(".combo-hidden").forEach(input => input.addEventListener("change", () => input.closest(".combo-editor-row").classList.toggle("is-hidden-from-customer-menu", input.checked)));
  $("comboEditor").querySelectorAll("[data-remove-combo]").forEach(button => button.addEventListener("click", () => {
    const combo = combos[Number(button.dataset.removeCombo)];
    if (!confirm(`Remove ${combo.name} from the customer menu?`)) return;
    combos.splice(Number(button.dataset.removeCombo), 1); renderMenuEditor();
  }));
}
$("categoryForm").addEventListener("submit", event => {
  event.preventDefault(); const title = $("newCategoryName").value.trim(), id = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (!id || menu[id]) return message($("menuMessage"), "That category already exists or its name is invalid.", "error");
  menu[id] = { title: title.toUpperCase(), subtitle: $("newCategorySubtitle").value.trim(), hidden: false, items: [] }; event.target.reset(); renderMenuEditor();
  message($("menuMessage"), "Category added locally. Save menu changes to publish it.", "success");
});
$("itemForm").addEventListener("submit", event => {
  event.preventDefault(); const category = $("newItemCategory").value, name = $("newItemName").value.trim(), price = Number($("newItemPrice").value);
  const all = Object.values(menu).flatMap(section => section.items || []);
  if (all.some(item => item.name.toLowerCase() === name.toLowerCase() || item.options?.some(option => option.name.toLowerCase() === name.toLowerCase()))) return message($("menuMessage"), "An item with that name already exists.", "error");
  menu[category].items.push({ name, price, image: "", hidden: false, description: $("newItemDescription").value.trim() || `${name}.` }); event.target.reset(); renderMenuEditor(); message($("menuMessage"), "Menu item added locally. Save menu changes to publish it.", "success");
});
$("comboForm").addEventListener("submit", event => {
  event.preventDefault();
  const name = $("newComboName").value.trim(), price = Number($("newComboPrice").value), value = Number($("newComboValue").value);
  const items = $("newComboItems").value.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
  if (combos.some(combo => combo.name.toLowerCase() === name.toLowerCase())) return message($("menuMessage"), "A combo with that name already exists.", "error");
  combos.push({ name, price, value, image: $("newComboImage").value.trim(), items, hidden: false });
  event.target.reset(); renderMenuEditor(); message($("menuMessage"), "Combo added locally. Save menu changes to publish it.", "success");
});
$("saveMenu").addEventListener("click", async event => {
  const button = event.currentTarget; button.disabled = true;
  try {
    const changed = {};
    for (const [id, section] of Object.entries(menu)) changed[id] = { ...section, hidden: $("menuEditor").querySelector(`[data-category-id="${CSS.escape(id)}"]`)?.querySelector(".category-hidden")?.checked === true, items: section.items.map(item => {
      const row = [...$("menuEditor").querySelectorAll(`[data-category="${CSS.escape(id)}"]`)].find(element => Number(element.dataset.itemIndex) === section.items.indexOf(item));
      if (!row) return item;
      const name = row.querySelector(".item-name").value.trim();
      const updated = { ...item, name, hidden: row.querySelector(".item-hidden").checked, description: row.querySelector(".item-description").value.trim() };
      if (item.options) updated.options = item.options.map((option, optionIndex) => ({ ...option, name: `${name} (${option.label})`, price: Number(row.querySelector(`[data-option-index="${optionIndex}"]`).value) }));
      else updated.price = Number(row.querySelector(".item-price").value);
      return updated;
    }) };
    const updatedCombos = [...$("comboEditor").querySelectorAll(".combo-editor-row")].map(row => {
      const old = combos[Number(row.dataset.comboIndex)];
      return { ...old, name: row.querySelector(".combo-name").value.trim(), hidden: row.querySelector(".combo-hidden").checked, price: Number(row.querySelector(".combo-price").value), value: Number(row.querySelector(".combo-value").value), image: row.querySelector(".combo-image").value.trim(), items: row.querySelector(".combo-items").value.split(/\r?\n/).map(item => item.trim()).filter(Boolean) };
    });
    const result = await call("adminSaveMenuCatalog", { menu: changed, combos: updatedCombos }); menu = changed; combos = updatedCombos; renderMenuEditor(); message($("menuMessage"), `Saved to Firebase · ${result.categories} categories, ${result.items} items, ${result.combos} combos.`, "success");
  } catch (error) { message($("menuMessage"), friendlyError(error), "error"); }
  finally { button.disabled = false; }
});

function renderRewardEditor() {
  const choices = rewards.length ? [...rewards].map(r=>r.kind==="welcome"&&Number(r.order)===1?{...r,kind:"free-item",id:"order-1-burger",title:"Free Classic Crunchy Burger",detail:"Unlocked after completing order 1 · use on a later order",minimum:0,item:"Classic Crunchy Burger"}:r.kind==="welcome"?{...r,kind:"progress",id:"",title:"Order milestone",detail:"Keep ordering to unlock your next reward."}:r).sort((a,b)=>Number(a.order)-Number(b.order)) : [{order:1,kind:"free-item",id:"order-1-burger",title:"Free Classic Crunchy Burger",detail:"Unlocked after completing order 1 · use on a later order",minimum:0,item:"Classic Crunchy Burger"}];
  $("rewardEditor").innerHTML = choices.map((reward, index) => {
    const legacy = ["discount","double-points","welcome"].includes(reward.kind);
    const kind = reward.kind === "welcome" ? "progress" : reward.kind;
    const options = [["progress","No reward · progress only"],["free-item","Free regular menu item"],["buy-get","Buy & Get offer"],["percent-discount","Percentage discount"],["bonus-points","Craving Points"],["free-delivery","Free delivery"]];
    if (legacy) options.push([reward.kind, reward.kind === "discount" ? "Existing fixed discount · legacy" : reward.kind === "double-points" ? "Existing double points · legacy" : "Existing welcome · legacy"]);
    const optHtml = options.map(([v,label])=>`<option value="${v}" ${kind===v?"selected":""}>${label}</option>`).join("");
    const combosCountByDefault = reward.includeCombosInMinimum === true || (!Object.prototype.hasOwnProperty.call(reward, "includeCombosInMinimum") && kind === "free-delivery");
    const minimumLabel = kind === "free-delivery" ? "Minimum food subtotal (₹)" : combosCountByDefault ? "Minimum eligible food spend (₹)" : "Minimum regular-food spend (₹)";
    return `<article class="reward-row" data-reward-index="${index}"><header class="reward-row-heading"><strong>Reward earned after order</strong><select class="reward-order" aria-label="Completed order number">${Array.from({length:30},(_,i)=>`<option value="${i+1}" ${Number(reward.order)===i+1?"selected":""}>${i+1}${i===0?"st":i===1?"nd":i===2?"rd":"th"} order</option>`).join("")}</select></header><div class="reward-fields"><label>What does the customer get?<select class="reward-kind">${optHtml}</select></label><label class="reward-title-field">Reward name<input class="reward-title" maxlength="100" value="${escapeHtml(reward.title||"")}" placeholder="e.g. Buy 2 Get 1"></label><label class="reward-minimum-field" ${["free-item","percent-discount","bonus-points","free-delivery","discount"].includes(kind)?"":"hidden"}><span class="reward-minimum-label">${minimumLabel}</span><input class="reward-minimum" type="number" min="0" max="10000" step="1" value="${Number(reward.minimum||0)}"><small class="reward-minimum-help">${kind==="free-delivery"?"Food items only; delivery is excluded.":"This spend threshold is checked when the customer uses the reward."}</small></label><label class="reward-combos-toggle"><input class="reward-count-combos" type="checkbox" ${combosCountByDefault?"checked":""}><span>Count combo value toward this reward’s minimum spend</span><small>Applies when this reward has a minimum spend; Buy &amp; Get also checks the required item quantities.</small></label><label class="reward-item-field" ${kind!=="free-item"?"hidden":""}>Free item<select class="reward-item">${rewardFoodOptions(reward.item||"")}</select></label><div class="reward-buy-get-fields" ${kind!=="buy-get"?"hidden":""}><label>Customer buys<select class="reward-buy-item">${rewardBuyGetOptions(reward.buyItem||"")}</select></label><label>Buy quantity<input class="reward-buy-quantity" type="number" min="1" max="50" step="1" value="${Number(reward.buyQuantity||1)}"></label><label>Customer gets<select class="reward-get-item">${rewardBuyGetOptions(reward.getItem||"")}</select></label><label>Free quantity<input class="reward-get-quantity" type="number" min="1" max="50" step="1" value="${Number(reward.getQuantity||1)}"></label><small class="reward-buy-get-help">Includes regular menu items and combos. The customer must buy the selected quantity on the order where they use this reward.</small></div><label class="reward-percent-field" ${kind!=="percent-discount"?"hidden":""}>Discount (%)<input class="reward-percent" type="number" min="1" max="100" step="1" value="${Number(reward.percent||10)}"></label><label class="reward-cap-field" ${kind!=="percent-discount"?"hidden":""}>Maximum discount (₹)<input class="reward-cap" type="number" min="1" max="10000" step="1" value="${Number(reward.maxDiscount||100)}"></label><label class="reward-points-field" ${kind!=="bonus-points"?"hidden":""}>Craving Points<input class="reward-points" type="number" min="1" max="10000" step="1" value="${Number(reward.points||100)}"><small>Credited when this milestone is completed.</small></label><label class="reward-amount-field" ${kind!=="discount"?"hidden":""}>Discount amount (₹)<input class="reward-amount" type="number" min="1" max="1000" value="${Number(reward.amount||0)}"></label><label class="reward-double-field" ${kind!=="double-points"?"hidden":""}>Bonus point limit<input class="reward-double" type="number" min="1" max="10000" value="${Number(reward.maxBonusPoints||0)}"></label><label class="reward-id-field" ${kind==="progress"?"hidden":""}>Reward ID<input class="reward-id" value="${escapeHtml(reward.id||`order-${reward.order}-${crypto.randomUUID().slice(0,8)}`)}" placeholder="stable ID" aria-label="Stable reward ID"></label><label class="reward-detail-field">Customer message<input class="reward-detail" maxlength="180" value="${escapeHtml(reward.detail||"")}" placeholder="Shown in Rewards"></label></div></article>`;
  }).join("");
  $("rewardEditor").querySelectorAll(".reward-row").forEach(row=>{
    const updateMinimumLabel=()=>{const k=row.querySelector(".reward-kind").value;const label=row.querySelector(".reward-minimum-label");if(label)label.textContent=k==="free-delivery"?"Minimum food subtotal (₹)":row.querySelector(".reward-count-combos").checked?"Minimum eligible food spend (₹)":"Minimum regular-food spend (₹)";};
    const toggle=()=>{const k=row.querySelector(".reward-kind").value;for(const [cls,show] of [["reward-minimum-field",["free-item","percent-discount","bonus-points","free-delivery","discount"].includes(k)],["reward-item-field",k==="free-item"],["reward-buy-get-fields",k==="buy-get"],["reward-percent-field",k==="percent-discount"],["reward-cap-field",k==="percent-discount"],["reward-points-field",k==="bonus-points"],["reward-amount-field",k==="discount"],["reward-double-field",k==="double-points"],["reward-id-field",k!=="progress"]])row.querySelectorAll("."+cls).forEach(el=>el.hidden=!show);const help=row.querySelector(".reward-minimum-help");if(help)help.textContent=k==="free-delivery"?"Food items only; delivery is excluded.":"This spend threshold is checked when the customer uses the reward.";updateMinimumLabel();};
    row.querySelector(".reward-kind").addEventListener("change",toggle);row.querySelector(".reward-count-combos").addEventListener("change",updateMinimumLabel);toggle();
  });
  renderBenefitRewardOptions();
}
function readRewardEditor() {
  return [...$("rewardEditor").querySelectorAll(".reward-row")].map((row, index) => {
    const kind = row.querySelector(".reward-kind").value, title = row.querySelector(".reward-title").value.trim(), id = row.querySelector(".reward-id").value.trim(), detail = row.querySelector(".reward-detail").value.trim();
    const data = { order: Number(row.querySelector(".reward-order").value), kind, title, detail };
    data.includeCombosInMinimum = row.querySelector(".reward-count-combos").checked;
    if (id && kind !== "progress") data.id = id;
    if (["free-delivery", "free-item", "discount", "percent-discount", "bonus-points"].includes(kind)) data.minimum = Number(row.querySelector(".reward-minimum").value);
    if (kind === "free-item") data.item = row.querySelector(".reward-item").value.trim();
    if (kind === "buy-get") {
      data.buyItem=row.querySelector(".reward-buy-item").value.trim(); data.buyQuantity=Number(row.querySelector(".reward-buy-quantity").value); data.getItem=row.querySelector(".reward-get-item").value.trim(); data.getQuantity=Number(row.querySelector(".reward-get-quantity").value);
      if (!data.title && data.buyItem && data.getItem) data.title=`Buy ${data.buyQuantity} · Get ${data.getQuantity}`;
      if (!data.detail && data.buyItem && data.getItem) data.detail=`Buy ${data.buyQuantity} × ${data.buyItem} and get ${data.getQuantity} × ${data.getItem} free on one order.`;
    }
    if (kind === "discount") data.amount = Number(row.querySelector(".reward-amount").value);
    if (kind === "double-points") data.maxBonusPoints = Number(row.querySelector(".reward-double").value);
    if (kind === "percent-discount") { data.percent=Number(row.querySelector(".reward-percent").value); data.maxDiscount=Number(row.querySelector(".reward-cap").value); }
    if (kind === "bonus-points") data.points=Number(row.querySelector(".reward-points").value);
    return data;
  });
}
function renderBenefitRewardOptions() {
  if (!$ ("benefitReward")) return;
  const selected = $("benefitReward").value;
  $("benefitReward").innerHTML = '<option value="">No extra reward</option>' + rewards.filter(item => item.id && item.kind !== "progress" && item.kind !== "welcome").map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.title)}</option>`).join("");
  $("benefitReward").value = selected;
}
$("saveRewards").addEventListener("click", async event => {
  const button = event.currentTarget; button.disabled = true;
  try { const journey=readRewardEditor(); if(new Set(journey.map(item=>item.order)).size!==journey.length) throw new Error("Each completed-order number can appear only once. Check the order selectors."); for(const reward of journey){const label=`${reward.order}${reward.order===1?"st":reward.order===2?"nd":reward.order===3?"rd":"th"}`;if(!reward.title||reward.title.trim().length<2)throw new Error(`Enter a name for the ${label} order reward.`);if(reward.kind!=="progress"&&(!reward.id||!/^[a-zA-Z0-9_-]{2,64}$/.test(reward.id)))throw new Error(`The ${label} order reward needs an ID using 2–64 letters, numbers, underscores, or hyphens.`);}const ids=journey.filter(item=>item.id&&item.kind!=="progress").map(item=>item.id);if(new Set(ids).size!==ids.length)throw new Error("Each reward needs a unique Reward ID. One ID is used by more than one order."); for(const reward of journey.filter(item=>item.kind==="buy-get")){if(!reward.buyItem||!reward.getItem||!Number.isSafeInteger(reward.buyQuantity)||reward.buyQuantity<1||reward.buyQuantity>50||!Number.isSafeInteger(reward.getQuantity)||reward.getQuantity<1||reward.getQuantity>50)throw new Error(`Choose buy/get items and quantities from 1 to 50 for the ${reward.order}${reward.order===1?"st":reward.order===2?"nd":reward.order===3?"rd":"th"} order reward.`);} const result = await call("adminSaveRewardsConfig", { journey }); rewards = journey; renderRewardEditor(); message($("rewardsMessage"), `Saved ${result.milestones} reward milestones to Firebase.`, "success"); }
  catch (error) { message($("rewardsMessage"), friendlyError(error), "error"); }
  finally { button.disabled = false; }
});
$("benefitForm").addEventListener("submit", async event => {
  event.preventDefault(); const button = event.submitter; button.disabled = true;
  try {
    const pointsDelta = Number($("benefitPoints").value), rewardId = $("benefitReward").value;
    const result = await call("adminAdjustCustomerBenefits", { mobile: $("benefitMobile").value, pointsDelta, rewardId, reason: $("benefitReason").value.trim(), requestId: crypto.randomUUID().replace(/-/g, "") });
    message($("benefitMessage"), `Updated ${result.mobile}: ${result.points} Craving Points${result.reward ? ` · granted ${result.reward.title}` : ""}.`, "success"); event.target.reset(); $("benefitPoints").value = "0";
  } catch (error) { message($("benefitMessage"), friendlyError(error), "error"); }
  finally { button.disabled = false; }
});

document.querySelectorAll("[data-admin-tab]").forEach(tab => tab.addEventListener("click", () => {
  document.querySelectorAll("[data-admin-tab]").forEach(button => button.classList.toggle("active", button === tab));
  document.querySelectorAll("[data-admin-section]").forEach(section => { section.hidden = section.dataset.adminSection !== tab.dataset.adminTab; });
  if (tab.dataset.adminTab === "google-ads") loadAnalytics();
}));
$("refreshGoogleAds").addEventListener("click", () => loadAnalytics());

async function loadOrdering() {
  try { orderingStatus = await call("getOrderingStatus"); renderOrdering(); }
  catch (error) { $("orderingTitle").textContent = "Ordering status unavailable"; $("orderingMessage").textContent = friendlyError(error); }
}

async function loadOrderTestMode() {
  try {
    const settings = await call("adminGetOrderTestMode", {});
    $("orderTestModeEnabled").checked = settings.enabled === true;
    $("orderTestPhones").value = (settings.phones || []).map(phone => String(phone).replace(/^\+91/, "")).join("\n");
    $("orderTestModeStatus").textContent = settings.enabled ? "TEST MODE ON" : "OFF";
    $("orderTestModeStatus").classList.toggle("is-test-mode", settings.enabled === true);
  } catch (error) {
    $("orderTestModeStatus").textContent = "Unavailable";
    message($("orderTestModeMessage"), friendlyError(error), "error");
  }
}

$("orderTestModeForm").addEventListener("submit", async event => {
  event.preventDefault();
  const button = $("saveOrderTestMode");
  const enabled = $("orderTestModeEnabled").checked;
  const phones = $("orderTestPhones").value.split(/[\s,;]+/).map(value => value.trim()).filter(Boolean);
  if (enabled && phones.length === 0) {
    message($("orderTestModeMessage"), "Add at least one approved number before enabling test mode.", "error");
    return;
  }
  button.disabled = true;
  message($("orderTestModeMessage"), "Saving test access…");
  try {
    const result = await call("adminUpdateOrderTestMode", { enabled, phones });
    $("orderTestModeEnabled").checked = result.enabled;
    $("orderTestPhones").value = (result.phones || []).map(phone => String(phone).replace(/^\+91/, "")).join("\n");
    $("orderTestModeStatus").textContent = result.enabled ? "TEST MODE ON" : "OFF";
    $("orderTestModeStatus").classList.toggle("is-test-mode", result.enabled === true);
    message($("orderTestModeMessage"), result.enabled
      ? "Test mode is on. Only the approved numbers can order; test orders are isolated from staff and sales."
      : "Test mode is off. Normal online-order rules apply.", "success");
  } catch (error) {
    message($("orderTestModeMessage"), friendlyError(error), "error");
  } finally {
    button.disabled = false;
  }
});
function renderOrdering() {
  const active = orderingStatus?.acceptingOnlineOrders === true;
  const mode = orderingStatus?.adminMode || "";
  $("orderingTitle").textContent = mode === "online"
    ? "Online ordering is open"
    : mode === "paused" || orderingStatus?.paused
      ? "Online orders are paused"
      : mode === "closed"
        ? "Online ordering is closed by admin"
        : active
          ? "Online orders are open"
          : "Online orders are stopped";
  $("orderingMessage").textContent = orderingStatus?.message || "Online orders remain off until staff or admin starts them.";
  $("adminGoOnline").disabled = mode === "online";
  $("adminPauseOnline").disabled = orderingStatus?.paused === true;
  $("adminPauseOnline").textContent = orderingStatus?.paused ? "Orders paused" : "Pause orders";
  $("adminGoOffline").disabled = mode === "closed";
  if (orderingStatus?.hours) {
    $("storeOpeningTime").value = orderingStatus.hours.openingTime;
    $("storeClosingTime").value = orderingStatus.hours.closingTime;
  }
}
async function setOrdering(action) {
  const button = action === "online" ? $("adminGoOnline") : action === "pause" ? $("adminPauseOnline") : $("adminGoOffline"); button.disabled = true;
  try { orderingStatus = await call("adminUpdateRestaurantSettings", { action }); renderOrdering(); }
  catch (error) { $("orderingMessage").textContent = friendlyError(error); }
  finally { renderOrdering(); }
}
$("adminGoOnline").addEventListener("click", () => setOrdering("online"));
$("adminPauseOnline").addEventListener("click", () => setOrdering("pause"));
$("adminGoOffline").addEventListener("click", () => setOrdering("closed"));
$("storeHoursForm").addEventListener("submit", async event => {
  event.preventDefault();
  const button = $("saveStoreHours"); button.disabled = true;
  message($("storeHoursMessage"), "Saving store hours…");
  try {
    orderingStatus = await call("adminUpdateRestaurantSettings", {
      openingTime: $("storeOpeningTime").value,
      closingTime: $("storeClosingTime").value
    });
    renderOrdering();
    message($("storeHoursMessage"), "Store hours saved. Customers will only see whether ordering is open or closed.", "success");
  } catch (error) { message($("storeHoursMessage"), friendlyError(error), "error"); }
  finally { button.disabled = false; }
});

function renderRecipients() {
  $("messageRecipients").innerHTML = customers.length ? customers.slice(0, 200).map((customer, index) => `<label class="recipient-option"><input type="checkbox" value="${index}"><span><strong>${escapeHtml(customer.name)}</strong><small>${escapeHtml(customer.mobile)} · ${customer.orders} orders</small></span></label>`).join("") : '<p class="empty-cell">No recent customers available.</p>';
}
$("selectAllCustomers").addEventListener("click", () => $("messageRecipients").querySelectorAll("input[type=checkbox]").forEach(input => { input.checked = true; }));
$("startCampaign").addEventListener("click", () => {
  const template = $("campaignMessage").value.trim(); if (!template) return alert("Write a message first.");
  const selected = [...$("messageRecipients").querySelectorAll("input:checked")].map(input => customers[Number(input.value)]).filter(Boolean);
  if (!selected.length) return alert("Select at least one customer.");
  $("campaignQueue").innerHTML = selected.map((customer, index) => {
    const text = template.replaceAll("{name}", customer.name || "there");
    const href = `https://wa.me/91${mobileDigits(customer.mobile)}?text=${encodeURIComponent(text)}`;
    return `<a class="campaign-link" target="_blank" rel="noopener" href="${href}"><span>${index + 1}. ${escapeHtml(customer.name)} · ${escapeHtml(customer.mobile)}</span><strong>Open chat ↗</strong></a>`;
  }).join("");
});
