const { initializeApp } = require("firebase-admin/app");
const { createHash } = require("node:crypto");
const { getFirestore, FieldValue, Timestamp, FieldPath } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const { getMessaging } = require("firebase-admin/messaging");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { setGlobalOptions } = require("firebase-functions/v2");
const { MENU_DATA, COMBO_MENU_DATA } = require("./menu-catalog");
const REWARDS = require("./rewards-config");

initializeApp();
const activeProjectId = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "";
if (activeProjectId === "demo-craving-heaven-local" && !process.env.FIREBASE_AUTH_EMULATOR_HOST) {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9400";
}
const db = getFirestore();
const REGION = "asia-south1";
// Keep the regional CPU footprint bounded without relying on a quota increase.
// At the default 256 MiB memory size, gcf_gen1 uses 1/6 vCPU per instance.
// This small-shop workload can queue brief bursts rather than scaling every
// callable to a large number of full-CPU instances.
setGlobalOptions({ region: REGION, cpu: "gcf_gen1", maxInstances: 2 });
const ENFORCE_APP_CHECK = process.env.FUNCTIONS_EMULATOR !== "true";
const DELIVERY_CHARGE = 30;
const FREE_DELIVERY_THRESHOLD = 300;
const DEFAULT_STORE_OPEN_TIME = "16:30";
const DEFAULT_STORE_CLOSE_TIME = "23:45";
const DELIVERY_AREAS = new Set([
  "Pathanwadi", "Kurar Village", "Koknipada", "Triveni Nagar", "Sanjay Nagar",
  "MHB Colony", "Dindoshi", "Laxman Nagar", "Rani Sati Marg", "Gokuldham", "Tapovan"
]);
const ORDERING_STATUS_REF = () => db.collection("restaurantSettings").doc("onlineOrdering");

// Local-only customer fixtures. This callable is not exported in deployed
// Functions; the emulator check prevents OTP-free sign-in on production.
if (process.env.FUNCTIONS_EMULATOR === "true" && activeProjectId === "demo-craving-heaven-local") {
  exports.localDemoCustomerSession = onCall({ region: REGION }, async request => {
    const customerNumber = Number(request.data?.customerNumber);
    if (!Number.isInteger(customerNumber) || customerNumber < 1 || customerNumber > 5) {
      throw new HttpsError("invalid-argument", "Choose one of the five local demo accounts.");
    }

    const nationalNumber = `900000000${customerNumber}`;
    const phoneNumber = `+91${nationalNumber}`;
    const uid = `local-demo-customer-${customerNumber}`;
    const auth = getAuth();
    let user;
    try {
      user = await auth.getUser(uid);
      if (user.phoneNumber !== phoneNumber) {
        user = await auth.updateUser(uid, { phoneNumber, displayName: `Demo Customer ${customerNumber}` });
      }
    } catch (error) {
      if (error.code !== "auth/user-not-found") throw error;
      user = await auth.createUser({ uid, phoneNumber, displayName: `Demo Customer ${customerNumber}` });
    }

    const settingsRef = ORDERING_STATUS_REF();
    const snapshot = await settingsRef.get();
    const existingPhones = Array.isArray(snapshot.data()?.testPhones) ? snapshot.data().testPhones : [];
    await settingsRef.set({
      testModeEnabled: true,
      testPhones: [...new Set([...existingPhones, ...Array.from({ length: 5 }, (_, index) => `+91900000000${index + 1}`)])]
    }, { merge: true });

    return { customToken: await auth.createCustomToken(user.uid), displayName: user.displayName };
  });
}

function mumbaiDateKey(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function orderNumberPrefix(source, orderType) {
  if (source === "test") return "TS";
  if (source === "walk-in") return "WK";
  return orderType === "pickup" ? "PK" : "DL";
}

function orderNumberDate(now = new Date()) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "2-digit"
  }).format(now).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

async function reserveOrderNumber(transaction, source, orderType) {
  const prefix = orderNumberPrefix(source, orderType);
  const now = new Date();
  const date = orderNumberDate(now);
  const counterRef = db.collection("orderCounters").doc(`${prefix}_${mumbaiDateKey(now)}`);
  const snapshot = await transaction.get(counterRef);
  const sequence = Math.max(0, Number(snapshot.data()?.sequence || 0)) + 1;
  transaction.set(counterRef, { sequence, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return `${prefix}-${date}-${String(sequence).padStart(3, "0")}`;
}

function getStoreHours(settings = {}) {
  const openingTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(settings.openingTime || "")
    ? settings.openingTime : DEFAULT_STORE_OPEN_TIME;
  const closingTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(settings.closingTime || "")
    ? settings.closingTime : DEFAULT_STORE_CLOSE_TIME;
  return { openingTime, closingTime };
}

function timeToMinutes(value) {
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

function isStoreOpenNow(now = new Date(), settings = {}) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(now);
  const hour = Number(parts.find(part => part.type === "hour")?.value || 0);
  const minute = Number(parts.find(part => part.type === "minute")?.value || 0);
  const currentMinutes = hour * 60 + minute;
  const { openingTime, closingTime } = getStoreHours(settings);
  const openingMinutes = timeToMinutes(openingTime);
  const closingMinutes = timeToMinutes(closingTime);
  if (openingMinutes === closingMinutes) return false;
  return openingMinutes < closingMinutes
    ? currentMinutes >= openingMinutes && currentMinutes < closingMinutes
    : currentMinutes >= openingMinutes || currentMinutes < closingMinutes;
}

function isStaffSessionEnabled(settings = {}, now = new Date()) {
  if (settings.enabled !== true) return false;
  const today = mumbaiDateKey(now);
  if (settings.enabledForDate === today) return true;
  const { openingTime, closingTime } = getStoreHours(settings);
  if (timeToMinutes(openingTime) < timeToMinutes(closingTime)) return false;
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", hourCycle: "h23" }).format(now));
  const minute = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", minute: "2-digit" }).format(now));
  return hour * 60 + minute < timeToMinutes(closingTime)
    && settings.enabledForDate === mumbaiDateKey(new Date(now.getTime() - 24 * 60 * 60 * 1000));
}

function normalizeIndianPhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  const national = digits.length === 12 && digits.startsWith("91") ? digits.slice(2) : digits;
  return /^[6-9]\d{9}$/.test(national) ? `+91${national}` : "";
}

function buildOrderingStatus(settings = {}, now = new Date(), callerPhone = "") {
  const today = mumbaiDateKey(now);
  const adminMode = settings.adminModeForDate === today ? settings.adminMode : "";
  const paused = settings.paused === true;
  const staffEnabled = isStaffSessionEnabled(settings, now);
  const isOpen = isStoreOpenNow(now, settings);
  const manualOnline = adminMode === "online";
  const manualClosed = adminMode === "closed";
  const manualPaused = adminMode === "paused";
  const testModeEnabled = settings.testModeEnabled === true;
  const normalizedCallerPhone = normalizeIndianPhone(callerPhone);
  const testAllowed = testModeEnabled && normalizedCallerPhone && Array.isArray(settings.testPhones)
    && settings.testPhones.includes(normalizedCallerPhone);
  const acceptingOnlineOrders = testModeEnabled
    ? Boolean(testAllowed)
    : manualOnline || (!manualClosed && !manualPaused && isOpen && staffEnabled && !paused);
  const hours = getStoreHours(settings);
  return {
    isOpen,
    paused: manualPaused || (!manualClosed && paused),
    staffEnabled,
    acceptingOnlineOrders,
    testModeEnabled,
    isTestCustomer: Boolean(testAllowed),
    adminMode,
    hours,
    message: testModeEnabled
      ? testAllowed
        ? "Test ordering is enabled for this phone. Orders are kept out of the live staff queue and sales reports."
        : "Online ordering is temporarily unavailable. Please check back soon."
      : manualOnline
      ? "Online ordering is open."
      : manualPaused || paused
        ? "High order volume: we’re temporarily not taking online orders. Please try again shortly."
        : manualClosed
          ? "We’re closed for now, but we’ll be back soon with your favourites. Please check back a little later."
          : !staffEnabled
      ? "Online ordering is off until staff starts taking orders. Please check back soon."
      : !isOpen
        ? "Online ordering is closed right now. Please check back later."
        : "Online ordering is open."
  };
}

async function readOrderingStatus(callerPhone = "") {
  const snapshot = await ORDERING_STATUS_REF().get();
  return buildOrderingStatus(snapshot.exists ? snapshot.data() : {}, new Date(), callerPhone);
}

exports.getOrderingStatus = onCall({ region: REGION }, async request => {
  let callerPhone = request.auth?.token?.phone_number || "";
  if (!callerPhone && request.auth?.uid) {
    try { callerPhone = (await getAuth().getUser(request.auth.uid)).phoneNumber || ""; }
    catch { /* A missing user phone keeps test ordering unavailable. */ }
  }
  return readOrderingStatus(callerPhone);
});

exports.adminGetOrderTestMode = onCall({ region: REGION }, async request => {
  await requireAdmin(request);
  const snapshot = await ORDERING_STATUS_REF().get();
  const data = snapshot.exists ? snapshot.data() : {};
  return { enabled: data.testModeEnabled === true, phones: Array.isArray(data.testPhones) ? data.testPhones : [] };
});

exports.adminUpdateOrderTestMode = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const enabled = request.data?.enabled === true;
  const rawPhones = request.data?.phones;
  if (!Array.isArray(rawPhones) || rawPhones.length > 10) {
    throw new HttpsError("invalid-argument", "Add up to 10 approved Indian mobile numbers.");
  }
  const phones = [...new Set(rawPhones.map(normalizeIndianPhone))];
  if (phones.some(phone => !phone)) {
    throw new HttpsError("invalid-argument", "Enter valid 10-digit Indian mobile numbers.");
  }
  if (enabled && phones.length === 0) {
    throw new HttpsError("failed-precondition", "Add at least one test phone number before enabling test mode.");
  }
  await ORDERING_STATUS_REF().set({
    testModeEnabled: enabled,
    testPhones: enabled ? phones : [],
    testModeUpdatedBy: adminUid,
    testModeUpdatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  return { enabled, phones };
});

exports.staffSetOnlineOrderingEnabled = onCall({ region: REGION }, async request => {
  const staffUid = await requireStaff(request);
  if (typeof request.data?.enabled !== "boolean") {
    throw new HttpsError("invalid-argument", "Choose whether online ordering should be on or off.");
  }
  await ORDERING_STATUS_REF().set({
    enabled: request.data.enabled,
    enabledForDate: request.data.enabled ? mumbaiDateKey() : null,
    paused: false,
    adminMode: null,
    adminModeForDate: null,
    updatedBy: staffUid,
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  return readOrderingStatus();
});

exports.staffSetOnlineOrderingPaused = onCall({ region: REGION }, async request => {
  const staffUid = await requireStaff(request);
  if (typeof request.data?.paused !== "boolean") {
    throw new HttpsError("invalid-argument", "Choose whether online orders should be paused.");
  }
  await ORDERING_STATUS_REF().set({
    paused: request.data.paused,
    adminMode: null,
    adminModeForDate: null,
    updatedBy: staffUid,
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  return readOrderingStatus();
});

async function requireStaff(request) {
  if (!request.auth?.uid || request.auth.token.staff !== true) {
    throw new HttpsError("permission-denied", "Staff access is required.");
  }
  // Check the current Auth record as well as the ID token. This makes staff
  // removal effective immediately instead of waiting for the token to expire.
  let currentUser;
  try {
    currentUser = await getAuth().getUser(request.auth.uid);
  } catch (error) {
    console.error("Could not verify current staff access", error);
    throw new HttpsError("permission-denied", "Staff access could not be verified.");
  }
  const emailTeamSignInReady = Boolean(currentUser.email && currentUser.emailVerified && currentUser.providerData?.some(provider => provider.providerId === "password") && !currentUser.phoneNumber);
  if (currentUser.disabled || !emailTeamSignInReady || currentUser.customClaims?.staff !== true) {
    throw new HttpsError("permission-denied", "Staff access is required.");
  }
  return request.auth.uid;
}

async function requireAdmin(request) {
  if (!request.auth?.uid || request.auth.token.admin !== true) {
    throw new HttpsError("permission-denied", "Administrator access is required.");
  }
  try {
    const currentUser = await getAuth().getUser(request.auth.uid);
    const emailTeamSignInReady = Boolean(currentUser.email && currentUser.emailVerified && currentUser.providerData?.some(provider => provider.providerId === "password") && !currentUser.phoneNumber);
    if (currentUser.disabled || !emailTeamSignInReady || currentUser.customClaims?.admin !== true) {
      throw new HttpsError("permission-denied", "Administrator access is required.");
    }
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    console.error("Could not verify current administrator access", error);
    throw new HttpsError("permission-denied", "Administrator access could not be verified.");
  }
  return request.auth.uid;
}

async function requireActiveCustomer(request) {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in with your mobile number to continue.");
  let user;
  try {
    user = await getAuth().getUser(uid);
  } catch (error) {
    console.error("Could not verify current customer account", error);
    throw new HttpsError("permission-denied", "Customer account could not be verified.");
  }
  const block = await db.collection("customerBlocks").doc(uid).get();
  if (user.disabled || user.customClaims?.customerDataDeleted === true || block.exists) {
    throw new HttpsError("permission-denied", "This customer account is blocked. Please contact CRAVING HEAVEN.");
  }
  if (user.customClaims?.admin === true || user.customClaims?.staff === true) {
    throw new HttpsError("permission-denied", "Team accounts sign in through the Staff or Admin Desk and cannot use customer ordering.");
  }
  if (!request.auth.token.phone_number && !user.phoneNumber) {
    throw new HttpsError("unauthenticated", "Sign in with your mobile number to continue.");
  }
  return uid;
}

exports.getCustomerAccount = onCall({ region: REGION }, async request => {
  const uid = await requireActiveCustomer(request);
  const [profileSnapshot, loyaltySnapshot, orderSnapshot, testOrderSnapshot] = await Promise.all([
    db.collection("customerProfiles").doc(uid).get(),
    db.collection("loyaltyAccounts").doc(uid).get(),
    db.collection("orders").where("uid", "==", uid).limit(500).get(),
    db.collection("testOrders").where("uid", "==", uid).where("isTestOrder", "==", true).limit(200).get()
  ]);
  const orders = [...orderSnapshot.docs, ...testOrderSnapshot.docs]
    .map(document => ({ id: document.id, ...safeFirestoreData(document.data()), ...(testOrderSnapshot.docs.some(test => test.id === document.id) ? { isTestOrder: true } : {}) }))
    .sort((left, right) => timestampMillis(right.createdAt) - timestampMillis(left.createdAt));
  const profile = profileSnapshot.exists ? profileSnapshot.data() : { name: "", addresses: [] };
  const loyalty = loyaltySnapshot.exists ? loyaltySnapshot.data() : { points: 0, completedOrders: 0, availableRewards: [] };
  return {
    profile: safeFirestoreData({ ...profile, addresses: Array.isArray(profile.addresses) ? profile.addresses : [] }),
    loyalty: safeFirestoreData({ ...loyalty, points: availableCravingPoints(loyalty), availableRewards: Array.isArray(loyalty.availableRewards) ? loyalty.availableRewards : [] }),
    orders
  };
});

exports.saveCustomerProfile = onCall({ region: REGION }, async request => {
  const uid = await requireActiveCustomer(request);
  const data = request.data || {};
  const name = typeof data.name === "string" ? data.name.trim() : "";
  const addresses = data.addresses;
  if (name.length < 2 || name.length > 80 || !Array.isArray(addresses) || addresses.length > 10) {
    throw new HttpsError("invalid-argument", "Enter a name and save no more than 10 addresses.");
  }
  const ids = new Set();
  const cleanAddresses = addresses.map(address => {
    if (!address || typeof address !== "object" || Array.isArray(address)) throw new HttpsError("invalid-argument", "One of the saved addresses is invalid.");
    const id = String(address.id || "").trim();
    const label = String(address.label || "Address").trim();
    const contactName = String(address.name || "").trim();
    const line = String(address.address || "").trim();
    const landmark = String(address.landmark || "").trim();
    const area = String(address.area || "").trim();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id) || ids.has(id) || label.length > 30 || contactName.length < 2 || contactName.length > 80 || line.length < 8 || line.length > 300 || landmark.length > 100 || !DELIVERY_AREAS.has(area)) {
      throw new HttpsError("invalid-argument", "Check each address label, contact name, address, and delivery area.");
    }
    ids.add(id);
    const clean = { id, label, name: contactName, address: line, landmark, area, isDefault: address.isDefault === true };
    const location = address.location;
    if (location && typeof location === "object" && Number.isFinite(Number(location.latitude)) && Number.isFinite(Number(location.longitude)) && Math.abs(Number(location.latitude)) <= 90 && Math.abs(Number(location.longitude)) <= 180) {
      clean.location = { latitude: Number(location.latitude), longitude: Number(location.longitude) };
    }
    return clean;
  });
  if (cleanAddresses.length && !cleanAddresses.some(address => address.isDefault)) cleanAddresses[0].isDefault = true;
  if (cleanAddresses.filter(address => address.isDefault).length > 1) throw new HttpsError("invalid-argument", "Choose only one default address.");
  await db.collection("customerProfiles").doc(uid).set({ name, addresses: cleanAddresses, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return { name, addresses: cleanAddresses };
});

exports.adminUpdateRestaurantSettings = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const data = request.data || {};
  const patch = {};
  const allowedActions = new Set(["online", "pause", "closed"]);

  if (data.action !== undefined) {
    if (!allowedActions.has(data.action)) {
      throw new HttpsError("invalid-argument", "Choose online, pause, or closed.");
    }
    const today = mumbaiDateKey();
    patch.adminMode = data.action;
    patch.adminModeForDate = today;
    if (data.action === "online") {
      patch.enabled = true;
      patch.enabledForDate = today;
      patch.paused = false;
    } else if (data.action === "pause") {
      patch.enabled = true;
      patch.enabledForDate = today;
      patch.paused = true;
    } else {
      patch.enabled = false;
      patch.enabledForDate = null;
      patch.paused = false;
    }
  }

  const hasHours = data.openingTime !== undefined || data.closingTime !== undefined;
  if (hasHours) {
    const snapshot = await ORDERING_STATUS_REF().get();
    const current = snapshot.exists ? snapshot.data() : {};
    const openingTime = data.openingTime ?? getStoreHours(current).openingTime;
    const closingTime = data.closingTime ?? getStoreHours(current).closingTime;
    const validTime = value => typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
    if (!validTime(openingTime) || !validTime(closingTime) || openingTime === closingTime) {
      throw new HttpsError("invalid-argument", "Enter valid store hours. Opening and closing times must be different.");
    }
    patch.openingTime = openingTime;
    patch.closingTime = closingTime;
  }

  if (!Object.keys(patch).length) {
    throw new HttpsError("invalid-argument", "Choose a store status or update the store hours.");
  }
  patch.updatedBy = adminUid;
  patch.updatedAt = FieldValue.serverTimestamp();
  await ORDERING_STATUS_REF().set(patch, { merge: true });
  return readOrderingStatus();
});

const MENU_CONFIG_REF = () => db.collection("restaurantSettings").doc("menuCatalog");
const REWARDS_CONFIG_REF = () => db.collection("restaurantSettings").doc("rewardsConfig");
const CRAVING_DASH_CONFIG_REF = () => db.collection("restaurantSettings").doc("cravingDash");
const HOME_MARKETING_CARDS_REF = () => db.collection("restaurantSettings").doc("homeMarketingCards");
const DEFAULT_HOME_MARKETING_CARDS = [
  { id: "most-loved", title: "Most Loved", backgroundColor: "#fff0df", backgroundImage: "", items: [{ type: "menu", name: "Classic Crunchy Burger" }] },
  { id: "trending", title: "Trending", backgroundColor: "#fce8dd", backgroundImage: "", items: [{ type: "menu", name: "Hot Korean Crunchy Burger" }] },
  { id: "must-try", title: "You Must Try", backgroundColor: "#f5ecdc", backgroundImage: "", items: [{ type: "menu", name: "Cheesy Chicken Bowl" }] },
  { id: "quick-combo", title: "Quick Combo", backgroundColor: "#f7e8e8", backgroundImage: "", items: [{ type: "combo", name: "Burger Box" }, { type: "combo", name: "Duo Combo" }] }
];

function removeDiscontinuedMenuItems(menu) {
  const clean = {};
  for (const [id, section] of Object.entries(menu || {})) {
    clean[id] = {
      ...section,
      items: (Array.isArray(section?.items) ? section.items : []).filter(item => {
        if (String(item?.name || "").trim().toLowerCase() === "cheese slice") return false;
        return !Array.isArray(item?.options) || item.options.every(option => String(option?.name || "").trim().toLowerCase() !== "cheese slice");
      }).map(item => Array.isArray(item.options)
        ? { ...item, options: item.options.filter(option => String(option?.name || "").trim().toLowerCase() !== "cheese slice") }
        : item)
    };
  }
  return clean;
}

async function readBusinessConfig() {
  const [menuSnapshot, rewardsSnapshot, gameSnapshot, marketingSnapshot] = await Promise.all([MENU_CONFIG_REF().get(), REWARDS_CONFIG_REF().get(), CRAVING_DASH_CONFIG_REF().get(), HOME_MARKETING_CARDS_REF().get()]);
  const menu = menuSnapshot.exists && menuSnapshot.data()?.menu && typeof menuSnapshot.data().menu === "object"
    ? menuSnapshot.data().menu : MENU_DATA;
  const combos = menuSnapshot.exists && Array.isArray(menuSnapshot.data()?.combos)
    ? menuSnapshot.data().combos : COMBO_MENU_DATA;
  const fallbackComboImages = new Map(COMBO_MENU_DATA.filter(combo => combo.image).map(combo => [combo.name, combo.image]));
  const combosWithImages = combos.map(combo => {
    const fallbackImage = fallbackComboImages.get(combo.name) || "";
    const savedImage = typeof combo.image === "string" ? combo.image.trim() : "";
    const previousPngPath = fallbackImage.replace(/\.webp$/i, ".png");
    return {
      ...combo,
      image: !savedImage || savedImage === previousPngPath ? (fallbackImage || savedImage) : savedImage
    };
  });
  const savedRewards = rewardsSnapshot.exists && Array.isArray(rewardsSnapshot.data()?.journey)
    ? rewardsSnapshot.data().journey : REWARDS.journey;
  const rewards = { ...REWARDS, journey: savedRewards };
  rewards.rewardById = Object.fromEntries(savedRewards.filter(item => item?.id).map(item => [item.id, item]));
  const savedCravingDash = gameSnapshot.exists && gameSnapshot.data()?.cravingDash && typeof gameSnapshot.data().cravingDash === "object"
    ? gameSnapshot.data().cravingDash : { enabled: false, published: false, campaignId: "", checkpoints: [], defaultReward: null };
  const cravingDash = { ...savedCravingDash, enabled: savedCravingDash.published === true && savedCravingDash.enabled === true };
  const cravingDashDraft = gameSnapshot.exists && gameSnapshot.data()?.cravingDashDraft && typeof gameSnapshot.data().cravingDashDraft === "object"
    ? gameSnapshot.data().cravingDashDraft : { ...cravingDash, enabled: false };
  const marketingCards = marketingSnapshot.exists && Array.isArray(marketingSnapshot.data()?.cards)
    ? marketingSnapshot.data().cards : DEFAULT_HOME_MARKETING_CARDS;
  return { menu: removeDiscontinuedMenuItems(menu), combos: combosWithImages, rewards, cravingDash, cravingDashDraft, cravingDashHasUnpublishedChanges: gameSnapshot.data()?.cravingDashHasUnpublishedChanges === true, marketingCards };
}

function buildPriceByName(menuData, combos) {
  const prices = new Map();
  for (const section of Object.values(menuData || {})) {
    for (const item of Array.isArray(section?.items) ? section.items : []) {
      if (Array.isArray(item.options)) {
        for (const option of item.options) prices.set(option.name, Number(option.price));
      } else prices.set(item.name, Number(item.price));
    }
  }
  for (const combo of Array.isArray(combos) ? combos : []) prices.set(combo.name, Number(combo.price));
  return prices;
}

function publicBusinessConfig(config) {
  const { rewardById, ...rewards } = config.rewards;
  const publicReward = reward => !reward ? null : reward.kind === "points"
    ? { kind: "points", points: Number(reward.points), expiryHours: 48 }
    : reward.kind === "percent-discount"
      ? { kind: "percent-discount", percent: Number(reward.percent), minimum: Number(reward.minimum || 0), maxDiscount: Number(reward.maxDiscount || 0), expiryHours: 48 }
      : { kind: "free-item", item: String(reward.item || ""), minimum: Number(reward.minimum || 0), expiryHours: 48 };
  const cravingDash = {
    enabled: config.cravingDash?.enabled === true,
    campaignId: String(config.cravingDash?.campaignId || ""),
    roundTargetScore: Number(config.cravingDash?.roundTargetScore || 50),
    defaultReward: publicReward(config.cravingDash?.defaultReward),
    checkpoints: (Array.isArray(config.cravingDash?.checkpoints) ? config.cravingDash.checkpoints : []).filter(item => item.enabled !== false).map(item => ({
      id: String(item.id), title: String(item.title), level: Number(item.level), everyLevels: Number(item.everyLevels || 0), minScore: Number(item.minScore || 0), reward: publicReward(item.reward)
    }))
  };
  return { menu: config.menu, combos: config.combos, rewards, cravingDash, marketingCards: config.marketingCards };
}

function validateHomeMarketingCards(cards, menu, combos) {
  if (!Array.isArray(cards) || cards.length !== DEFAULT_HOME_MARKETING_CARDS.length) {
    throw new HttpsError("invalid-argument", "Configure all four home marketing cards.");
  }
  const validMenuNames = new Set([...buildPriceByName(menu, []).keys()].map(name => name.toLowerCase()));
  const validComboNames = new Set(combos.map(combo => combo.name.toLowerCase()));
  return cards.map((card, index) => {
    const expected = DEFAULT_HOME_MARKETING_CARDS[index];
    const id = String(card?.id || "");
    const title = String(card?.title || "").trim();
    const backgroundColor = String(card?.backgroundColor || "").trim();
    const backgroundImage = String(card?.backgroundImage || "").trim();
    const items = Array.isArray(card?.items) ? card.items : [];
    if (id !== expected.id || title.length < 2 || title.length > 50 || !/^#[0-9a-f]{6}$/i.test(backgroundColor)) {
      throw new HttpsError("invalid-argument", `Enter a title and valid background color for the ${expected.title} card.`);
    }
    if (backgroundImage && (!backgroundImage.startsWith("images/") || backgroundImage.includes("..") || !/^images\/[\w./-]+\.(png|jpe?g|webp)$/i.test(backgroundImage))) {
      throw new HttpsError("invalid-argument", `Use a website image path under images/ for the ${title} card, or leave it blank.`);
    }
    if (items.length > 30) throw new HttpsError("invalid-argument", `${title} can contain up to 30 products.`);
    const seen = new Set();
    const cleanItems = items.map(item => {
      const type = String(item?.type || "");
      const name = String(item?.name || "").trim();
      const exists = type === "menu" ? validMenuNames.has(name.toLowerCase()) : type === "combo" ? validComboNames.has(name.toLowerCase()) : false;
      if (!exists || seen.has(`${type}:${name.toLowerCase()}`)) throw new HttpsError("invalid-argument", `Choose valid, non-duplicate menu items for the ${title} card.`);
      seen.add(`${type}:${name.toLowerCase()}`);
      return { type, name };
    });
    return { id, title, backgroundColor, backgroundImage, items: cleanItems };
  });
}

function safeFirestoreData(value) {
  if (value instanceof Date) return value.toISOString();
  if (value?.toDate) return value.toDate().toISOString();
  if (Array.isArray(value)) return value.map(safeFirestoreData);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, safeFirestoreData(child)]));
  return value;
}

function validateMenuCatalog(menu) {
  if (!menu || typeof menu !== "object" || Array.isArray(menu)) throw new HttpsError("invalid-argument", "Provide menu categories and items.");
  const entries = Object.entries(menu);
  if (!entries.length || entries.length > 30) throw new HttpsError("invalid-argument", "Menu needs between 1 and 30 categories.");
  const clean = {};
  const names = new Set();
  for (const [id, section] of entries) {
    if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(id) || !section || typeof section.title !== "string" || !Array.isArray(section.items) || section.items.length > 100) {
      throw new HttpsError("invalid-argument", "A menu category or its item list is invalid.");
    }
    clean[id] = {
      title: section.title.trim().slice(0, 60),
      subtitle: String(section.subtitle || "").trim().slice(0, 120),
      hidden: section.hidden === true,
      items: section.items.map(item => {
        const name = String(item?.name || "").trim();
        if (name.length < 2 || name.length > 100) throw new HttpsError("invalid-argument", "Menu item names must be between 2 and 100 characters.");
        const options = Array.isArray(item.options) ? item.options : null;
        const rows = options ? options.map(option => ({ name: String(option.name || "").trim(), label: String(option.label || "").trim().slice(0, 40), price: Number(option.price) })) : [{ name, price: Number(item.price) }];
        if (!rows.length || rows.length > 10) throw new HttpsError("invalid-argument", `Add valid sizes for ${name}.`);
        for (const row of rows) {
          if (row.name.length < 2 || !Number.isSafeInteger(row.price) || row.price < 1 || row.price > 20000 || names.has(row.name.toLowerCase())) {
            throw new HttpsError("invalid-argument", `The name or price for ${row.name || name} is invalid or duplicated.`);
          }
          names.add(row.name.toLowerCase());
        }
        const image = String(item.image || "").trim();
        if (image && (!image.startsWith("images/") || image.includes("..") || !/^images\/[\w./-]+\.(png|jpe?g|webp)$/i.test(image))) {
          throw new HttpsError("invalid-argument", `Use a website image path under images/ for ${name}, or leave it blank.`);
        }
        const output = { name, image, hidden: item.hidden === true, description: String(item.description || `${name}.`).trim().slice(0, 180) };
        if (options) output.options = rows.map((row, index) => ({ name: row.name, label: options[index].label || row.name, price: row.price }));
        else output.price = rows[0].price;
        return output;
      })
    };
  }
  return clean;
}

function validateComboCatalog(combos, menu) {
  if (!Array.isArray(combos) || combos.length > 100) {
    throw new HttpsError("invalid-argument", "Provide a valid combo list with no more than 100 combos.");
  }
  const names = new Set([...buildPriceByName(menu, []).keys()].map(name => name.toLowerCase()));
  return combos.map(combo => {
    const name = String(combo?.name || "").trim();
    const price = Number(combo?.price);
    const value = Number(combo?.value || 0);
    const items = Array.isArray(combo?.items) ? combo.items.map(item => String(item || "").trim()).filter(Boolean) : [];
    const image = String(combo?.image || "").trim();
    if (name.length < 2 || name.length > 100 || names.has(name.toLowerCase())) {
      throw new HttpsError("invalid-argument", `The combo name “${name || "(blank)"}” is invalid or duplicated.`);
    }
    names.add(name.toLowerCase());
    if (!Number.isSafeInteger(price) || price < 1 || price > 20000 || !Number.isSafeInteger(value) || value < 0 || value > 50000) {
      throw new HttpsError("invalid-argument", `Enter valid offered and menu values for ${name}.`);
    }
    if (!items.length || items.length > 20 || items.some(item => item.length > 180)) {
      throw new HttpsError("invalid-argument", `Add between 1 and 20 included items for ${name}.`);
    }
    if (image && (!image.startsWith("images/") || image.includes("..") || !/^images\/[\w./-]+\.(png|jpe?g|webp)$/i.test(image))) {
      throw new HttpsError("invalid-argument", `Use a website image path under images/ for ${name}, or leave it blank.`);
    }
    return { name, price, value, image, items, hidden: combo.hidden === true };
  });
}

function validateRewardJourney(journey, menu, combos = COMBO_MENU_DATA) {
  if (!Array.isArray(journey) || journey.length < 1 || journey.length > 30) throw new HttpsError("invalid-argument", "Reward journey must contain 1 to 30 order milestones.");
  const prices = buildPriceByName(menu, combos);
  const ids = new Set();
  const orders = new Set();
  const validKinds = new Set(["welcome", "progress", "free-delivery", "free-item", "buy-get", "discount", "percent-discount", "bonus-points", "double-points"]);
  return journey.map(entry => {
    const order = Number(entry?.order);
    const kind = String(entry?.kind || "");
    const id = entry?.id ? String(entry.id).trim() : "";
    const title = String(entry?.title || "").trim();
    const detail = String(entry?.detail || "").trim();
    const requiresId = !["progress", "welcome"].includes(kind);
    if (!Number.isSafeInteger(order) || order < 1 || order > 30) throw new HttpsError("invalid-argument", `Reward order number ${entry?.order ?? ""} must be from 1 to 30.`);
    const orderLabel = `${order}${order === 1 ? "st" : order === 2 ? "nd" : order === 3 ? "rd" : "th"}`;
    if (orders.has(order)) throw new HttpsError("invalid-argument", `The ${orderLabel} order appears more than once. Choose a different order number for each reward.`);
    if (!validKinds.has(kind)) throw new HttpsError("invalid-argument", `Choose a valid reward type for the ${orderLabel} order.`);
    if (title.length < 2 || title.length > 100) throw new HttpsError("invalid-argument", `Enter a reward name between 2 and 100 characters for the ${orderLabel} order.`);
    if (detail.length > 180) throw new HttpsError("invalid-argument", `The customer message for the ${orderLabel} order must be 180 characters or less.`);
    if (requiresId && !id) throw new HttpsError("invalid-argument", `Add a reward ID for the ${orderLabel} order.`);
    if (id && !/^[a-zA-Z0-9_-]{2,64}$/.test(id)) throw new HttpsError("invalid-argument", `The reward ID for the ${orderLabel} order must use 2–64 letters, numbers, underscores, or hyphens.`);
    if (id && ids.has(id)) throw new HttpsError("invalid-argument", `Reward ID “${id}” is used more than once. Give each reward a unique ID.`);
    orders.add(order);
    if (id) ids.add(id);
    const reward = { order, kind, title, detail };
    if (id) reward.id = id;
    reward.includeCombosInMinimum = typeof entry.includeCombosInMinimum === "boolean" ? entry.includeCombosInMinimum : kind === "free-delivery";
    if (["free-delivery", "free-item", "discount", "percent-discount", "bonus-points"].includes(kind)) {
      reward.minimum = Number(entry.minimum || 0);
      if (!Number.isSafeInteger(reward.minimum) || reward.minimum < 0 || reward.minimum > 10000) throw new HttpsError("invalid-argument", `The minimum spend for ${title} is invalid.`);
    }
    if (kind === "free-item") {
      reward.item = String(entry.item || "").trim();
      reward.itemPrice = prices.get(reward.item);
      if (!reward.item || !Number.isSafeInteger(reward.itemPrice) || (menu.extras?.items || []).some(item => item.name === reward.item) || COMBO_MENU_DATA.some(combo => combo.name === reward.item)) throw new HttpsError("invalid-argument", `Choose a regular menu item for ${title}.`);
    }
    if (kind === "buy-get") {
      reward.buyItem = String(entry.buyItem || "").trim();
      reward.getItem = String(entry.getItem || "").trim();
      reward.buyQuantity = Number(entry.buyQuantity);
      reward.getQuantity = Number(entry.getQuantity);
      if (!prices.has(reward.buyItem) || !prices.has(reward.getItem)
        || !Number.isSafeInteger(reward.buyQuantity) || reward.buyQuantity < 1 || reward.buyQuantity > 50
        || !Number.isSafeInteger(reward.getQuantity) || reward.getQuantity < 1 || reward.getQuantity > 50) {
        throw new HttpsError("invalid-argument", `Choose valid menu items and quantities from 1 to 50 for ${title}.`);
      }
    }
    if (kind === "discount") {
      reward.amount = Number(entry.amount || 0);
      if (!Number.isSafeInteger(reward.amount) || reward.amount < 1 || reward.amount > 1000) throw new HttpsError("invalid-argument", `The discount for ${title} is invalid.`);
    }
    if (kind === "percent-discount") {
      reward.percent = Number(entry.percent || 0);
      reward.maxDiscount = Number(entry.maxDiscount || 0);
      if (!Number.isSafeInteger(reward.percent) || reward.percent < 1 || reward.percent > 100 || !Number.isSafeInteger(reward.maxDiscount) || reward.maxDiscount < 1 || reward.maxDiscount > 10000) throw new HttpsError("invalid-argument", `Set a 1–100% discount and a maximum discount of ₹1–₹10,000 for ${title}.`);
    }
    if (kind === "bonus-points") {
      reward.points = Number(entry.points || 0);
      if (!Number.isSafeInteger(reward.points) || reward.points < 1 || reward.points > 10000) throw new HttpsError("invalid-argument", `The point reward for ${title} is invalid.`);
    }
    if (kind === "double-points") {
      reward.maxBonusPoints = Number(entry.maxBonusPoints || 0);
      if (!Number.isSafeInteger(reward.maxBonusPoints) || reward.maxBonusPoints < 1 || reward.maxBonusPoints > 10000) throw new HttpsError("invalid-argument", `The point bonus limit for ${title} is invalid.`);
    }
    return reward;
  }).sort((left, right) => left.order - right.order);
}

function normalizeIndianMobile(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (/^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (/^91[6-9]\d{9}$/.test(digits)) return `+${digits}`;
  return "";
}

const FREE_OFFERS = Object.freeze({});

function mumbaiWeekday() {
  return new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", weekday: "long" }).format(new Date());
}

function timestampMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

function rewardSpendSubtotal(reward, regularSubtotal, comboSubtotal) {
  const includeCombos = reward?.includeCombosInMinimum === true
    || (reward?.includeCombosInMinimum === undefined && reward?.kind === "free-delivery");
  return Number(regularSubtotal || 0) + (includeCombos ? Number(comboSubtotal || 0) : 0);
}

function rewardCanBeUsedForOrder(ticket, context) {
  if (ticket?.expiresAt && timestampMillis(ticket.expiresAt) <= Date.now()) return false;
  const definition = ticket?.definition || context.rewardConfig.rewardById?.[ticket?.id] || ticket;
  const kind = ticket?.source && ["craving-dash", "craving-runner"].includes(ticket.source)
    ? ticket.kind
    : definition?.kind || ticket?.kind;
  const reward = { ...definition, kind };
  if (!kind || rewardSpendSubtotal(reward, context.eligibleSubtotal, context.comboPointSubtotal) < Number(reward.minimum || 0)) return false;
  if (kind === "free-delivery" && (context.orderType !== "delivery" || context.subtotal >= FREE_DELIVERY_THRESHOLD)) return false;
  if (kind === "buy-get") {
    const quantity = context.pricedItems
      .filter(item => !item.isFreeOffer && !item.isLoyaltyReward && item.name === reward.buyItem)
      .reduce((sum, item) => sum + Number(item.qty || 0), 0);
    if (quantity < Number(reward.buyQuantity || 0)) return false;
  }
  if (kind === "free-item" && !context.priceByName.has(reward.item)) return false;
  if (kind === "percent-discount" && Math.floor(context.eligibleSubtotal * Number(reward.percent || 0) / 100) <= 0) return false;
  return true;
}

function validateAndPriceItems(items, menuData = MENU_DATA, comboData = COMBO_MENU_DATA) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) {
    throw new HttpsError("invalid-argument", "Your cart is empty or has too many different items.");
  }
  let quantityTotal = 0;
  let subtotal = 0;
  let eligibleSubtotal = 0;
  let regularPointSubtotal = 0;
  let comboPointSubtotal = 0;
  let burgerCount = 0;
  let freeOffer = null;
  const pricedItems = [];
  const priceByName = buildPriceByName(menuData, comboData);
  const extraNames = new Set((menuData.extras?.items || []).map(item => item.name));
  const comboNames = new Set(comboData.map(combo => combo.name));
  const hiddenNames = new Set();
  for (const section of Object.values(menuData || {})) {
    for (const item of Array.isArray(section?.items) ? section.items : []) {
      if (!section.hidden && !item.hidden) continue;
      for (const option of Array.isArray(item.options) ? item.options : [item]) hiddenNames.add(option.name);
    }
  }
  for (const combo of comboData || []) if (combo.hidden) hiddenNames.add(combo.name);

  for (const line of items) {
    const name = typeof line?.name === "string" ? line.name.trim() : "";
    const qty = Number(line?.qty);
    if (!name || !Number.isSafeInteger(qty) || qty < 1 || qty > 50) {
      throw new HttpsError("invalid-argument", "One or more cart items are invalid.");
    }
    quantityTotal += qty;
    if (quantityTotal > 100) throw new HttpsError("invalid-argument", "Your order contains too many items.");

    if (line.isFreeOffer) {
      if (freeOffer || qty !== 1 || !FREE_OFFERS[line.freeOfferId]) {
        throw new HttpsError("failed-precondition", "Only one valid free offer may be used per order.");
      }
      freeOffer = { id: line.freeOfferId, ...FREE_OFFERS[line.freeOfferId] };
      if (name.toUpperCase() !== freeOffer.name) {
        throw new HttpsError("failed-precondition", "The selected free offer does not match the cart.");
      }
      pricedItems.push({ name: freeOffer.name, price: 0, qty: 1, isFreeOffer: true });
      continue;
    }

    const price = priceByName.get(name);
    if (hiddenNames.has(name)) throw new HttpsError("failed-precondition", `“${name}” is hidden from ordering and cannot be added to an order.`);
    if (!Number.isSafeInteger(price) || price <= 0) {
      throw new HttpsError("invalid-argument", `The menu item “${name}” is not available.`);
    }
    const isCombo = comboNames.has(name);
    const lineTotal = price * qty;
    subtotal += lineTotal;
    if (!isCombo && !extraNames.has(name)) eligibleSubtotal += lineTotal;
    if (isCombo) comboPointSubtotal += lineTotal;
    else if (!extraNames.has(name)) regularPointSubtotal += lineTotal;
    if (!isCombo && name.toLowerCase() === "classic crunchy burger") burgerCount += qty;
    const comboItems = isCombo ? (comboData.find(combo => combo.name === name)?.items || []).map(item => String(item)) : undefined;
    pricedItems.push({ name, price, qty, isCombo, ...(comboItems?.length ? { comboItems } : {}), isFreeOffer: false, lineTotal });
  }

  if (freeOffer) {
    const weekday = mumbaiWeekday();
    if (!freeOffer.days.includes(weekday)) throw new HttpsError("failed-precondition", "This free offer is not available today.");
    if (freeOffer.kind === "subtotal" && eligibleSubtotal < freeOffer.threshold) {
      throw new HttpsError("failed-precondition", "Add more regular menu items to qualify for this free offer. Combos do not count toward spend offers.");
    }
    if (freeOffer.kind === "burger-count" && burgerCount < freeOffer.requiredQty) {
      throw new HttpsError("failed-precondition", "Add 3 Classic Crunchy Burgers to qualify for this offer.");
    }
  }

  return { pricedItems, subtotal, eligibleSubtotal, regularPointSubtotal, comboPointSubtotal, freeOffer };
}

exports.getPublicBusinessConfig = onCall({ region: REGION }, async () => publicBusinessConfig(await readBusinessConfig()));

exports.adminGetBusinessConfig = onCall({ region: REGION }, async request => {
  await requireAdmin(request);
  const config = await readBusinessConfig();
  return { ...publicBusinessConfig(config), cravingDash: config.cravingDashDraft, cravingDashLive: config.cravingDash.enabled === true, cravingDashHasUnpublishedChanges: config.cravingDashHasUnpublishedChanges };
});

exports.adminSaveHomeMarketingCards = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const config = await readBusinessConfig();
  const cards = validateHomeMarketingCards(request.data?.cards, config.menu, config.combos);
  await HOME_MARKETING_CARDS_REF().set({ cards, updatedBy: adminUid, updatedAt: FieldValue.serverTimestamp() });
  return { saved: true, cards: cards.length, products: cards.reduce((sum, card) => sum + card.items.length, 0) };
});

exports.adminSaveMenuCatalog = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const menu = removeDiscontinuedMenuItems(validateMenuCatalog(request.data?.menu));
  const current = await readBusinessConfig();
  const combos = validateComboCatalog(request.data?.combos === undefined ? current.combos : request.data.combos, menu);
  await MENU_CONFIG_REF().set({ menu, combos, updatedBy: adminUid, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return { saved: true, categories: Object.keys(menu).length, items: Object.values(menu).reduce((sum, section) => sum + section.items.length, 0), combos: combos.length };
});

exports.adminSendOfferNotification = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async request => {
  const adminUid = await requireAdmin(request);
  const title = String(request.data?.title || "").trim();
  const body = String(request.data?.body || "").trim();
  const requestedPath = String(request.data?.path || "/").trim();
  if (!title || title.length > 80) throw new HttpsError("invalid-argument", "Title must be between 1 and 80 characters.");
  if (!body || body.length > 180) throw new HttpsError("invalid-argument", "Message must be between 1 and 180 characters.");
  if (!/^\/(?!\/)[A-Za-z0-9/_?=#&.%+-]*$/.test(requestedPath)) throw new HttpsError("invalid-argument", "Choose a valid page on this website.");
  const url = new URL(requestedPath, "https://cravingheaven.com/").toString();
  let cursor = null, eligible = 0, sent = 0, failed = 0, removed = 0;
  const collection = db.collection("notificationTokens");
  while (true) {
    let query = collection.orderBy(FieldPath.documentId()).limit(500);
    if (cursor) query = query.startAfter(cursor);
    const snapshot = await query.get();
    if (snapshot.empty) break;
    cursor = snapshot.docs[snapshot.docs.length - 1];
    const recipients = snapshot.docs.map(doc => ({ ref: doc.ref, token: String(doc.get("token") || doc.id) })).filter(row => row.token);
    eligible += recipients.length;
    if (!recipients.length) continue;
    const response = await getMessaging().sendEachForMulticast({
      tokens: recipients.map(row => row.token),
      notification: { title, body },
      data: { url }
    });
    sent += response.successCount;
    failed += response.failureCount;
    const stale = [];
    response.responses.forEach((result, index) => {
      const code = result.error?.code || "";
      if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") stale.push(recipients[index].ref.delete());
    });
    if (stale.length) {
      await Promise.all(stale);
      removed += stale.length;
    }
    if (snapshot.size < 500) break;
  }
  if (!eligible) throw new HttpsError("failed-precondition", "No customers have enabled browser notifications yet.");
  console.info("Offer notification sent by admin", { adminUid, eligible, sent, failed, removed });
  return { eligible, sent, failed, removed };
});

exports.adminSaveRewardsConfig = onCall({ region: REGION, invoker: "public" }, async request => {
  const adminUid = await requireAdmin(request);
  const businessConfig = await readBusinessConfig();
  const journey = validateRewardJourney(request.data?.journey, businessConfig.menu, businessConfig.combos);
  const oldById = businessConfig.rewards.rewardById;
  const accounts = await db.collection("loyaltyAccounts").get();
  const ticketUpdates = [];
  for (const accountDoc of accounts.docs) {
    let changed = false;
    const tickets = (accountDoc.data().availableRewards || []).map(ticket => {
      if (ticket.definition || !ticket.id || !oldById[ticket.id]) return ticket;
      changed = true;
      return { ...ticket, definition: oldById[ticket.id] };
    });
    if (changed) ticketUpdates.push({ ref: accountDoc.ref, tickets });
  }
  if (ticketUpdates.length) {
    const writer = db.bulkWriter();
    for (const update of ticketUpdates) writer.set(update.ref, { availableRewards: update.tickets, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    await writer.close();
  }
  await REWARDS_CONFIG_REF().set({ journey, updatedBy: adminUid, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return { saved: true, milestones: journey.length };
});

function gameRewardItemNames(menu, combos = []) {
  const names = [];
  for (const [key, section] of Object.entries(menu || {})) {
    if (/extra|dip/i.test(key) || /extra|dip/i.test(String(section?.title || ""))) continue;
    for (const item of section?.items || []) {
      if (item.options?.length) names.push(...item.options.map(option => String(option.name)));
      else if (item.name) names.push(String(item.name));
    }
  }
  for (const combo of combos || []) if (combo?.name) names.push(String(combo.name));
  return [...new Set(names)];
}

function validateCravingDashConfig(raw, menu, combos = []) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.checkpoints || raw.stages) || (raw.checkpoints || raw.stages).length > 50) {
    throw new HttpsError("invalid-argument", "Add up to 50 reward checkpoints.");
  }
  const rewardItems = gameRewardItemNames(menu, combos);
  const menuPrices = buildPriceByName(menu, combos);
  const cleanReward = (reward, label) => {
    if (reward?.kind === "points") {
      const points = Number(reward.points);
      if (!Number.isSafeInteger(points) || points < 1 || points > 10000) throw new HttpsError("invalid-argument", `${label} must award 1–10,000 Craving Points.`);
      return { kind: "points", points };
    }
    if (reward?.kind === "free-item") {
      const item = String(reward.item || "").trim(), minimum = Number(reward.minimum || 0);
      if (!rewardItems.includes(item) || menuPrices.get(item) <= 0 || !Number.isSafeInteger(minimum) || minimum < 0 || minimum > 5000) throw new HttpsError("invalid-argument", `${label} must select an available menu item or combo and a minimum from ₹0 to ₹5,000.`);
      return { kind: "free-item", item, minimum };
    }
    if (reward?.kind === "percent-discount") {
      const percent = Number(reward.percent), minimum = Number(reward.minimum || 0), maxDiscount = Number(reward.maxDiscount || 0);
      if (!Number.isSafeInteger(percent) || percent < 1 || percent > 100 || !Number.isSafeInteger(minimum) || minimum < 0 || minimum > 5000 || !Number.isSafeInteger(maxDiscount) || maxDiscount < 0 || maxDiscount > 10000) throw new HttpsError("invalid-argument", `${label} must have a 1–100% discount, a ₹0–₹5,000 minimum, and a ₹0–₹10,000 cap.`);
      return { kind: "percent-discount", percent, minimum, maxDiscount };
    }
    throw new HttpsError("invalid-argument", `Choose points, a free item, or a percentage discount for ${label}.`);
  };
  const ids = new Set();
  const checkpoints = (raw.checkpoints || raw.stages).map((checkpoint, index) => {
    const id = String(checkpoint?.id || "").trim(), title = String(checkpoint?.title || "").trim();
    const level = Number(checkpoint?.level ?? checkpoint?.order), everyLevels = Number(checkpoint?.everyLevels || 0), minScore = Number(checkpoint?.minScore || 0);
    if (!/^[a-z0-9][a-z0-9_-]{1,39}$/i.test(id) || ids.has(id) || title.length < 2 || title.length > 60 || !Number.isSafeInteger(level) || level < 1 || level > 1000000 || !Number.isSafeInteger(everyLevels) || everyLevels < 0 || everyLevels > 1000000 || !Number.isSafeInteger(minScore) || minScore < 0 || minScore > 240) {
      throw new HttpsError("invalid-argument", `Reward checkpoint ${index + 1} has invalid level, repeat interval, or score.`);
    }
    ids.add(id);
    return { id, title, level, everyLevels, minScore, enabled: checkpoint.enabled !== false, reward: cleanReward(checkpoint.reward, `checkpoint ${index + 1}`) };
  });
  const roundTargetScore = Number(raw.roundTargetScore || 50);
  if (!Number.isSafeInteger(roundTargetScore) || roundTargetScore < 10 || roundTargetScore > 240) throw new HttpsError("invalid-argument", "Set the round target between 10 and 240 points.");
  const defaultReward = raw.defaultReward ? cleanReward(raw.defaultReward, "every-level reward") : null;
  const hasPrize = Boolean(defaultReward || checkpoints.some(item => item.enabled));
  return {
    enabled: raw.enabled === true && hasPrize,
    campaignId: String(raw.campaignId || "").trim().slice(0, 60) || "campaign-v1",
    roundTargetScore,
    defaultReward,
    checkpoints
  };
}

exports.adminSaveCravingDashConfig = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async request => {
  const adminUid = await requireAdmin(request);
  const config = await readBusinessConfig();
  const cravingDash = { ...validateCravingDashConfig(request.data?.cravingDash, config.menu, config.combos), enabled: false };
  const ref = CRAVING_DASH_CONFIG_REF();
  const prior = await ref.get();
  const auditRef = db.collection("adminAuditLogs").doc();
  await db.runTransaction(async transaction => {
    transaction.set(ref, { cravingDashDraft: cravingDash, cravingDashHasUnpublishedChanges: true, draftUpdatedBy: adminUid, draftUpdatedAt: FieldValue.serverTimestamp() }, { merge: true });
    transaction.create(auditRef, {
      type: "craving-dash-draft", adminUid,
      before: { live: prior.data()?.cravingDash?.published === true && prior.data()?.cravingDash?.enabled === true, checkpoints: Array.isArray(prior.data()?.cravingDashDraft?.checkpoints) ? prior.data().cravingDashDraft.checkpoints.length : 0 },
      after: { live: prior.data()?.cravingDash?.published === true && prior.data()?.cravingDash?.enabled === true, checkpoints: cravingDash.checkpoints.length, campaignId: cravingDash.campaignId },
      createdAt: FieldValue.serverTimestamp()
    });
  });
  return { saved: true, enabled: prior.data()?.cravingDash?.published === true && prior.data()?.cravingDash?.enabled === true, checkpoints: cravingDash.checkpoints.length };
});

exports.adminSetCravingDashLive = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async request => {
  const adminUid = await requireAdmin(request);
  const shouldBeLive = request.data?.enabled === true;
  const config = await readBusinessConfig();
  const ref = CRAVING_DASH_CONFIG_REF();
  const prior = await ref.get();
  const auditRef = db.collection("adminAuditLogs").doc();
  let next;
  if (shouldBeLive) {
    const validated = validateCravingDashConfig(request.data?.cravingDash, config.menu, config.combos);
    if (!validated.defaultReward) throw new HttpsError("failed-precondition", "Set a reward for every cleared level before making Craving Run live. Level milestones can replace that reward on selected rounds.");
    next = { ...validated, enabled: true, published: true };
  } else {
    next = { ...config.cravingDash, enabled: false, published: false };
  }
  const draft = shouldBeLive ? { ...next, enabled: false } : config.cravingDashDraft;
  await db.runTransaction(async transaction => {
    transaction.set(ref, {
      cravingDash: next,
      ...(draft ? { cravingDashDraft: draft } : {}),
      cravingDashHasUnpublishedChanges: shouldBeLive ? false : prior.data()?.cravingDashHasUnpublishedChanges === true,
      updatedBy: adminUid,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.create(auditRef, {
      type: "craving-dash-publish", adminUid,
      before: { live: prior.data()?.cravingDash?.published === true && prior.data()?.cravingDash?.enabled === true },
      after: { live: shouldBeLive, campaignId: next.campaignId, checkpoints: next.checkpoints.length },
      createdAt: FieldValue.serverTimestamp()
    });
  });
  return { enabled: shouldBeLive, checkpoints: next.checkpoints.filter(item => item.enabled).length, campaignId: next.campaignId };
});

function gameStageFoods(menu) {
  const foods = [];
  for (const key of ["burgers", "french-fries", "wraps", "strips"]) for (const item of menu[key]?.items || []) {
    if (item.options?.length) foods.push(...item.options.map(option => String(option.name)));
    else foods.push(String(item.name));
  }
  return foods;
}
function publicGameReward(reward) {
  if (!reward) return null;
  return reward.kind === "points" ? { kind: "points", points: Number(reward.points), expiryHours: 48 }
    : reward.kind === "percent-discount" ? { kind: "percent-discount", percent: Number(reward.percent), minimum: Number(reward.minimum || 0), maxDiscount: Number(reward.maxDiscount || 0), expiryHours: 48 }
      : { kind: "free-item", item: String(reward.item || ""), minimum: Number(reward.minimum || 0), expiryHours: 48 };
}
function gameRewardForLevel(game, level) {
  const checkpoint = (Array.isArray(game.checkpoints) ? game.checkpoints : [])
    .filter(item => item.enabled !== false && Number(level) >= Number(item.level) && (Number(item.everyLevels || 0) ? (Number(level) - Number(item.level)) % Number(item.everyLevels) === 0 : Number(level) === Number(item.level)))
    .sort((a, b) => Number(b.level) - Number(a.level))[0];
  return checkpoint ? { reward: checkpoint.reward, title: checkpoint.title, minScore: Number(checkpoint.minScore || 0), checkpointId: checkpoint.id } :
    game.defaultReward ? { reward: game.defaultReward, title: "Level clear reward", minScore: 0, checkpointId: "default" } : null;
}
function activeGamePointLots(account, now = Date.now()) {
  return (Array.isArray(account?.gamePointLots) ? account.gamePointLots : []).filter(lot => Number(lot.points) > 0 && timestampMillis(lot.expiresAt) > now);
}
function availableCravingPoints(account, now = Date.now()) {
  return Math.max(0, Number(account?.points || 0)) + activeGamePointLots(account, now).reduce((sum, lot) => sum + Math.max(0, Number(lot.points || 0)), 0);
}
function consumeCravingPoints(account, amount, now = Date.now()) {
  let remaining = Number(amount || 0);
  const lots = activeGamePointLots(account, now).sort((a, b) => timestampMillis(a.expiresAt) - timestampMillis(b.expiresAt)).map(lot => ({ ...lot }));
  for (const lot of lots) {
    if (!remaining) break;
    const used = Math.min(remaining, Math.max(0, Number(lot.points || 0)));
    lot.points -= used;
    remaining -= used;
  }
  const gamePointLots = lots.filter(lot => Number(lot.points) > 0);
  const permanentPoints = Math.max(0, Number(account?.points || 0) - remaining);
  if (remaining > Number(account?.points || 0)) throw new HttpsError("failed-precondition", "Your Craving Points changed. Refresh the cart and try again.");
  return { points: permanentPoints, gamePointLots };
}
function runnerObjects(menu, level) {
  const foods = gameStageFoods(menu);
  if (foods.length < 2) throw new HttpsError("failed-precondition", "The game food list is not available yet.");
  const obstacleChance = Math.min(0.42, 0.25 + Math.max(0, Number(level) - 1) * 0.002);
  return Array.from({ length: 24 }, (_, index) => {
    const collectible = Math.random() >= obstacleChance;
    return { id: `run-${index}`, kind: collectible ? "food" : "obstacle", lane: Math.floor(Math.random() * 3), name: collectible ? foods[Math.floor(Math.random() * foods.length)] : ["Sauce spill", "Delivery crate", "Fry box"][Math.floor(Math.random() * 3)] };
  });
}

exports.getCravingDashState = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async request => {
  const config = await readBusinessConfig(), game = config.cravingDash || {};
  if (game.enabled !== true) return { enabled: false, campaignId: String(game.campaignId || ""), points: 0, level: 1, availableRewards: [] };
  const uid = await requireActiveCustomer(request), progressRef = db.collection("cravingDashAccounts").doc(uid);
  const [progressSnapshot, loyaltySnapshot] = await Promise.all([progressRef.get(), db.collection("loyaltyAccounts").doc(uid).get()]);
  const progress = progressSnapshot.exists ? progressSnapshot.data() : {}, loyalty = loyaltySnapshot.exists ? loyaltySnapshot.data() : {};
  const level = progress.campaignId === String(game.campaignId || "campaign-v1") ? Math.max(1, Number(progress.level || 0) + 1) : 1;
  const prize = gameRewardForLevel(game, level);
  const rewards = (Array.isArray(loyalty.availableRewards) ? loyalty.availableRewards : []).filter(item => ["craving-dash", "craving-runner"].includes(item.source) && timestampMillis(item.expiresAt) > Date.now())
    .map(item => ({ ticketId: String(item.ticketId), title: String(item.title), kind: String(item.kind), item: String(item.item || ""), percent: Number(item.percent || 0), maxDiscount: Number(item.maxDiscount || 0), minimum: Number(item.minimum || 0), expiresAt: new Date(timestampMillis(item.expiresAt)).toISOString() }));
  return { enabled: true, campaignId: String(game.campaignId || ""), level, roundTargetScore: Number(game.roundTargetScore || 50), points: availableCravingPoints(loyalty), gamePointLots: activeGamePointLots(loyalty).map(lot => ({ points: Number(lot.points), expiresAt: new Date(timestampMillis(lot.expiresAt)).toISOString() })), nextReward: prize ? { title: prize.title, kind: prize.reward?.kind, points: Number(prize.reward?.points || 0), item: String(prize.reward?.item || ""), percent: Number(prize.reward?.percent || 0), minimum: Number(prize.reward?.minimum || 0), maxDiscount: Number(prize.reward?.maxDiscount || 0), expiresInHours: 48, minScore: prize.minScore } : null, availableRewards: rewards };
});

async function createRunnerChallenge({ uid, game, menu, level, adminTest = false }) {
  const objects = runnerObjects(menu, level), prize = gameRewardForLevel(game, level), challengeId = db.collection("cravingDashChallenges").doc().id;
  const challengeRef = db.collection("cravingDashAccounts").doc(uid).collection("challenges").doc(challengeId), now = Date.now();
  const targetScore = Number(game.roundTargetScore || 50);
  await challengeRef.create({ uid, level, campaignId: String(game.campaignId || "campaign-v1"), targetScore, minRewardScore: Number(prize?.minScore || 0), reward: prize?.reward || null, rewardTitle: prize?.title || "", fallbackReward: prize?.checkpointId && prize.checkpointId !== "default" ? (game.defaultReward || null) : null, checkpointId: prize?.checkpointId || "", objects, nextActionIndex: 0, score: 0, lives: 3, lastActionAt: 0, startedAt: Timestamp.fromMillis(now), expiresAt: Timestamp.fromMillis(now + 90000), consumed: false, isAdminTest: adminTest });
  return { adminTest, challengeId, level, title: `Level ${level}`, targetScore, reward: publicGameReward(prize?.reward), rewardTitle: prize?.title || "No checkpoint reward at this level", minRewardScore: Number(prize?.minScore || 0), objects, durationSeconds: 50, stepMs: Math.max(650, 1250 - Math.min(level, 75) * 8) };
}

exports.startCravingDashStage = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async request => {
  const config = await readBusinessConfig(), game = config.cravingDash || {};
  if (game.enabled !== true) throw new HttpsError("failed-precondition", "Craving Run is paused right now. Please check again soon.");
  const uid = await requireActiveCustomer(request), progressSnapshot = await db.collection("cravingDashAccounts").doc(uid).get();
  const progress = progressSnapshot.data() || {}, level = progress.campaignId === String(game.campaignId || "campaign-v1") ? Math.max(1, Number(progress.level || 0) + 1) : 1;
  return createRunnerChallenge({ uid, game, menu: config.menu, level });
});

exports.adminStartCravingDashTest = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async request => {
  const adminUid = await requireAdmin(request), config = await readBusinessConfig(), game = config.cravingDashDraft || config.cravingDash || {};
  const level = Number(request.data?.level);
  if (!Number.isSafeInteger(level) || level < 1 || level > 1000000) throw new HttpsError("invalid-argument", "Choose a test level from 1 to 1,000,000.");
  return createRunnerChallenge({ uid: adminUid, game, menu: config.menu, level, adminTest: true });
});

exports.recordCravingDashAction = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async request => {
  const adminTest = request.data?.adminTest === true, uid = adminTest ? await requireAdmin(request) : await requireActiveCustomer(request);
  const challengeId = String(request.data?.challengeId || ""), actionIndex = Number(request.data?.actionIndex), lane = Number(request.data?.lane), jumped = request.data?.jumped === true, actionRequestId = String(request.data?.actionRequestId || "");
  if (!/^[A-Za-z0-9_-]{18,40}$/.test(challengeId) || !Number.isSafeInteger(actionIndex) || actionIndex < 0 || actionIndex > 23 || !Number.isSafeInteger(lane) || lane < 0 || lane > 2 || !/^[A-Za-z0-9_-]{16,80}$/.test(actionRequestId)) throw new HttpsError("invalid-argument", "This runner action is invalid. Start a new round.");
  const challengeRef = db.collection("cravingDashAccounts").doc(uid).collection("challenges").doc(challengeId);
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(challengeRef);
    if (!snapshot.exists) throw new HttpsError("not-found", "This runner round has expired. Start again.");
    const challenge = snapshot.data();
    if (challenge.lastActionRequestId === actionRequestId) return challenge.lastActionResult;
    const now = Date.now();
    if (challenge.uid !== uid || Boolean(challenge.isAdminTest) !== adminTest || challenge.consumed || now > timestampMillis(challenge.expiresAt)) throw new HttpsError("failed-precondition", "This game round is no longer active.");
    if (actionIndex !== Number(challenge.nextActionIndex || 0)) throw new HttpsError("failed-precondition", "Runner action was out of order. Please restart the round.");
    if (now - Number(challenge.lastActionAt || 0) < 500) throw new HttpsError("resource-exhausted", "Wait a moment before the next runner move.");
    const object = challenge.objects?.[actionIndex];
    if (!object || object.id !== `run-${actionIndex}`) throw new HttpsError("invalid-argument", "This runner object is invalid.");
    let score = Math.max(0, Number(challenge.score || 0)), lives = Number(challenge.lives || 0), eventResult = "missed";
    if (object.kind === "food" && lane === object.lane) { score += 10; eventResult = "collected"; }
    else if (object.kind === "obstacle" && lane === object.lane && !jumped) { lives = Math.max(0, lives - 1); score = Math.max(0, score - 5); eventResult = "hit"; }
    else if (object.kind === "obstacle" && (lane !== object.lane || jumped)) eventResult = "dodged";
    const result = { nextActionIndex: actionIndex + 1, score, lives, eventResult };
    transaction.update(challengeRef, { nextActionIndex: actionIndex + 1, score, lives, lastActionAt: now, lastActionRequestId: actionRequestId, lastActionResult: result });
    return result;
  });
});

exports.submitCravingDashStage = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async request => {
  const adminTest = request.data?.adminTest === true, uid = adminTest ? await requireAdmin(request) : await requireActiveCustomer(request);
  const challengeId = String(request.data?.challengeId || "");
  if (!/^[A-Za-z0-9_-]{18,40}$/.test(challengeId)) throw new HttpsError("invalid-argument", "This runner round is invalid. Start a new round.");
  const config = await readBusinessConfig(), game = adminTest ? (config.cravingDashDraft || config.cravingDash || {}) : (config.cravingDash || {});
  const accountRef = db.collection("loyaltyAccounts").doc(uid), progressRef = db.collection("cravingDashAccounts").doc(uid), challengeRef = progressRef.collection("challenges").doc(challengeId), auditRef = db.collection("gameRewardAudits").doc(challengeId);
  return db.runTransaction(async transaction => {
    const [challengeSnapshot, progressSnapshot, accountSnapshot] = await Promise.all([transaction.get(challengeRef), transaction.get(progressRef), transaction.get(accountRef)]);
    if (!challengeSnapshot.exists) throw new HttpsError("not-found", "This runner round has expired. Start again.");
    const challenge = challengeSnapshot.data();
    if (challenge.consumed) return challenge.result || { success: false, duplicate: true };
    const now = Date.now();
    if (challenge.uid !== uid || Boolean(challenge.isAdminTest) !== adminTest || now > timestampMillis(challenge.expiresAt) || (Number(challenge.nextActionIndex || 0) !== 24 && Number(challenge.lives || 0) > 0)) throw new HttpsError("failed-precondition", "Finish the runner round before checking the result.");
    const score = Math.max(0, Number(challenge.score || 0)), targetScore = Number(challenge.targetScore), lives = Number(challenge.lives || 0);
    const won = lives > 0 && score >= targetScore, metRewardScore = score >= Number(challenge.minRewardScore || 0), prize = metRewardScore ? challenge.reward : challenge.fallbackReward;
    if (adminTest) {
      const result = { adminTest: true, success: won, score, targetScore, level: Number(challenge.level), pointsAwarded: 0, rewardPreview: won ? publicGameReward(prize) : null, rewardTitle: metRewardScore ? challenge.rewardTitle || "" : "Level clear reward" };
      transaction.update(challengeRef, { consumed: true, result, completedAt: FieldValue.serverTimestamp() });
      return result;
    }
    if (challenge.isAdminTest === true || game.enabled !== true || challenge.campaignId !== String(game.campaignId || "campaign-v1")) throw new HttpsError("failed-precondition", "This game campaign is no longer active.");
    const progress = progressSnapshot.data() || {}, expectedLevel = progress.campaignId === String(game.campaignId || "campaign-v1") ? Number(progress.level || 0) + 1 : 1;
    if (Number(challenge.level) !== expectedLevel) throw new HttpsError("failed-precondition", "Your next runner level changed. Refresh the game and try again.");
    const loyalty = accountSnapshot.exists ? accountSnapshot.data() : {};
    let rewardTicket = null, pointsAwarded = 0;
    if (won) {
      const nextProgress = { campaignId: String(game.campaignId || "campaign-v1"), level: Number(challenge.level), updatedAt: FieldValue.serverTimestamp(), lastScore: score };
      if (prize?.kind === "points") {
        pointsAwarded = Number(prize.points);
        const expiresAt = Timestamp.fromMillis(now + 48 * 60 * 60 * 1000), gamePointLots = [...activeGamePointLots(loyalty, now), { id: `run-${challengeId}`, points: pointsAwarded, source: "craving-runner", level: Number(challenge.level), issuedAt: Timestamp.fromMillis(now), expiresAt }];
        transaction.set(accountRef, { gamePointLots, totalEarned: Math.max(0, Number(loyalty.totalEarned || 0)) + pointsAwarded, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        transaction.create(accountRef.collection("entries").doc(`game-${challengeId}`), { points: pointsAwarded, type: "craving-runner", reason: `Craving Run · Level ${challenge.level}`, level: Number(challenge.level), expiresAt, createdAt: FieldValue.serverTimestamp() });
      } else if (prize?.kind === "free-item" || prize?.kind === "percent-discount") {
        const expiresAt = Timestamp.fromMillis(now + 48 * 60 * 60 * 1000), rewardTitle = metRewardScore ? challenge.rewardTitle : "Level clear reward", title = `${rewardTitle || `Level ${challenge.level}`} reward`;
        rewardTicket = prize.kind === "free-item"
          ? { ticketId: `run-${challengeId}`, id: `run-level-${challenge.level}`, source: "craving-runner", kind: "free-item", title, detail: `${prize.item} free · valid for 48 hours`, item: prize.item, minimum: Number(prize.minimum || 0), issuedAt: Timestamp.fromMillis(now), expiresAt, gameLevel: Number(challenge.level) }
          : { ticketId: `run-${challengeId}`, id: `run-level-${challenge.level}`, source: "craving-runner", kind: "percent-discount", title, detail: `${Number(prize.percent)}% off eligible regular menu items · valid for 48 hours`, percent: Number(prize.percent), maxDiscount: Number(prize.maxDiscount || 0), minimum: Number(prize.minimum || 0), issuedAt: Timestamp.fromMillis(now), expiresAt, gameLevel: Number(challenge.level) };
        transaction.set(accountRef, { availableRewards: [...(Array.isArray(loyalty.availableRewards) ? loyalty.availableRewards : []), rewardTicket], updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      }
      transaction.set(progressRef, nextProgress, { merge: true });
      transaction.create(auditRef, { uid, level: Number(challenge.level), score, rewardKind: prize?.kind || "none", pointsAwarded, freeItem: rewardTicket?.item || null, createdAt: FieldValue.serverTimestamp() });
    }
    const result = { success: won, score, targetScore, lives, level: Number(challenge.level), pointsAwarded, reward: rewardTicket ? { title: rewardTicket.title, kind: rewardTicket.kind, item: rewardTicket.item || "", percent: Number(rewardTicket.percent || 0), maxDiscount: Number(rewardTicket.maxDiscount || 0), minimum: rewardTicket.minimum, expiresAt: new Date(now + 48 * 60 * 60 * 1000).toISOString() } : prize?.kind === "points" && won ? { kind: "points", points: pointsAwarded, expiresAt: new Date(now + 48 * 60 * 60 * 1000).toISOString() } : null };
    transaction.update(challengeRef, { consumed: true, result, completedAt: FieldValue.serverTimestamp() });
    return result;
  });
});

exports.adminListAccessUsers = onCall({ region: REGION }, async request => {
  await requireAdmin(request);
  const users = [];
  let pageToken;
  do {
    const page = await getAuth().listUsers(1000, pageToken);
    users.push(...page.users.filter(user => user.customClaims?.staff === true || user.customClaims?.admin === true).map(user => ({
      uid: user.uid,
      email: user.email || "",
      mobile: user.phoneNumber || "",
      name: user.displayName || "",
      role: user.customClaims?.admin === true ? "admin" : "staff",
      lastSignIn: user.metadata?.lastSignInTime || null,
      disabled: user.disabled === true
    })));
    pageToken = page.pageToken;
  } while (pageToken);
  return { users: users.sort((a, b) => a.role.localeCompare(b.role) || a.mobile.localeCompare(b.mobile)) };
});

exports.adminSetUserRole = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const email = String(request.data?.email || "").trim().toLowerCase();
  const role = String(request.data?.role || "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !["staff", "customer"].includes(role)) throw new HttpsError("invalid-argument", "Enter a valid email and choose Staff or remove team access.");
  let user;
  try {
    user = await getAuth().getUserByEmail(email);
  } catch (error) {
    if (error.code === "auth/user-not-found") throw new HttpsError("not-found", "This person must create an email sign-in account before access can be assigned.");
    throw new HttpsError("unavailable", "Could not look up this email account. Please retry.");
  }
  if (user.disabled || !user.emailVerified || !user.providerData.some(provider => provider.providerId === "password")) throw new HttpsError("failed-precondition", "The email-and-password account must be active and verified before team access can be assigned.");
  const claims = { ...(user.customClaims || {}) };
  if (role === "staff") { delete claims.admin; claims.staff = true; }
  else { delete claims.admin; delete claims.staff; }
  if (user.customClaims?.admin === true) {
    let adminCount = 0;
    let pageToken;
    do {
      const page = await getAuth().listUsers(1000, pageToken);
      adminCount += page.users.filter(candidate => !candidate.disabled && candidate.customClaims?.admin === true).length;
      pageToken = page.pageToken;
    } while (pageToken && adminCount < 2);
    if (adminCount <= 1) throw new HttpsError("failed-precondition", "Keep at least one active administrator account.");
  }
  await getAuth().setCustomUserClaims(user.uid, claims);
  await getAuth().revokeRefreshTokens(user.uid);
  await db.collection("adminAccessChanges").add({ changedBy: adminUid, targetUid: user.uid, email, role, createdAt: FieldValue.serverTimestamp() });
  return { email, role, changedBy: adminUid, message: "The account must sign in again for the new access to take effect." };
});

exports.adminTransferSoleAdmin = onCall({ region: REGION }, async request => {
  const currentAdminUid = await requireAdmin(request);
  const email = String(request.data?.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpsError("invalid-argument", "Enter the verified email account that should become the administrator.");
  let successor;
  try { successor = await getAuth().getUserByEmail(email); }
  catch (error) { if (error.code === "auth/user-not-found") throw new HttpsError("not-found", "That person must create an email account before becoming the administrator."); throw new HttpsError("unavailable", "Could not look up that email account."); }
  if (successor.disabled || !successor.emailVerified || !successor.providerData.some(provider => provider.providerId === "password")) {
    throw new HttpsError("failed-precondition", "The new administrator must use an active, verified email-and-password account.");
  }
  if (successor.customClaims?.staff === true && successor.uid !== currentAdminUid) {
    throw new HttpsError("failed-precondition", "Keep Admin and Staff sign-ins separate. Grant Staff access to a different verified email before transferring Admin access.");
  }
  const auth = getAuth();
  const nextClaims = { ...(successor.customClaims || {}), admin: true };
  delete nextClaims.staff;
  await auth.setCustomUserClaims(successor.uid, nextClaims);
  let pageToken;
  do {
    const page = await auth.listUsers(1000, pageToken);
    for (const user of page.users) {
      if (user.uid === successor.uid || user.customClaims?.admin !== true) continue;
      const claims = { ...(user.customClaims || {}) };
      delete claims.admin;
      // A former Admin does not inherit Staff implicitly during a transfer.
      // Staff access must be granted explicitly from the team access screen.
      delete claims.staff;
      await auth.setCustomUserClaims(user.uid, claims);
      await auth.revokeRefreshTokens(user.uid);
    }
    pageToken = page.pageToken;
  } while (pageToken);
  await auth.revokeRefreshTokens(successor.uid);
  await db.collection("adminAccessChanges").add({ changedBy: currentAdminUid, targetUid: successor.uid, email, role: "admin-transfer", createdAt: FieldValue.serverTimestamp() });
  return { email, message: "Administrator access transferred. Sign in again using the new admin email." };
});

exports.finishTeamEmailSetup = onCall({ region: REGION }, async request => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in to finish team email setup.");
  const user = await getAuth().getUser(uid);
  if (user.disabled || (user.customClaims?.admin !== true && user.customClaims?.staff !== true)) throw new HttpsError("permission-denied", "Only an authorized staff or admin account can finish this setup.");
  if (!user.email || !user.emailVerified || !user.providerData.some(provider => provider.providerId === "password")) throw new HttpsError("failed-precondition", "Create and verify the email-and-password sign-in first.");
  if (user.phoneNumber) await getAuth().updateUser(uid, { phoneNumber: null });
  await getAuth().revokeRefreshTokens(uid);
  await db.collection("adminAccessChanges").add({ changedBy: uid, targetUid: uid, email: user.email, role: "team-email-setup", createdAt: FieldValue.serverTimestamp() });
  return { email: user.email, message: "Team email sign-in is ready. This phone number can now be used for a customer account." };
});

exports.adminListCustomers = onCall({ region: REGION }, async request => {
  await requireAdmin(request);
  const snapshot = await db.collection("orders").orderBy("createdAt", "desc").limit(1000).get();
  const customers = new Map();
  for (const document of snapshot.docs) {
    const order = document.data();
    const mobile = normalizeIndianMobile(order.mobile);
    if (!mobile) continue;
    const key = order.uid || mobile;
    const row = customers.get(key) || { uid: order.uid || "", mobile, name: String(order.customerName || "Customer"), orders: 0, spend: 0, lastOrderAt: null };
    row.orders += 1;
    if (!["cancelled", "canceled"].includes(String(order.status || "").toLowerCase())) row.spend += Math.max(0, Number(order.total || 0));
    row.lastOrderAt ||= order.createdAt?.toDate?.().toISOString?.() || null;
    if (row.name === "Customer" && order.customerName) row.name = String(order.customerName);
    customers.set(key, row);
  }
  return { customers: [...customers.values()].sort((a, b) => String(b.lastOrderAt || "").localeCompare(String(a.lastOrderAt || ""))).slice(0, 500) };
});

exports.adminGetCustomerDetails = onCall({ region: REGION }, async request => {
  await requireAdmin(request);
  const mobile = normalizeIndianMobile(request.data?.mobile);
  if (!mobile) throw new HttpsError("invalid-argument", "Enter a valid Indian mobile number.");
  let user = null;
  try { user = await getAuth().getUserByPhoneNumber(mobile); }
  catch (error) { if (error.code !== "auth/user-not-found") throw new HttpsError("unavailable", "Could not look up this customer account."); }
  const queries = [db.collection("orders").where("mobile", "==", mobile).orderBy("createdAt", "desc").limit(1000)];
  if (user) queries.unshift(db.collection("orders").where("uid", "==", user.uid).orderBy("createdAt", "desc").limit(1000));
  const [profileSnapshot, loyaltySnapshot, blockSnapshot, businessConfig, ...orderSnapshots] = await Promise.all([
    user ? db.collection("customerProfiles").doc(user.uid).get() : Promise.resolve(null),
    user ? db.collection("loyaltyAccounts").doc(user.uid).get() : Promise.resolve(null),
    user ? db.collection("customerBlocks").doc(user.uid).get() : Promise.resolve(null),
    readBusinessConfig(),
    ...queries.map(query => query.get())
  ]);
  const orderMap = new Map();
  for (const result of orderSnapshots) for (const document of result.docs) orderMap.set(document.id, { id: document.id, ...safeFirestoreData(document.data()) });
  const orders = [...orderMap.values()].sort((a, b) => timestampMillis(b.createdAt) - timestampMillis(a.createdAt));
  const profile = profileSnapshot?.exists ? profileSnapshot.data() : {};
  const loyalty = loyaltySnapshot?.exists ? loyaltySnapshot.data() : {};
  const welcomeCompleted = loyalty.welcomeCompleted === true || orders.some(order => order.welcomeUsed === true);
  const completedOrders = Math.max(0, Number(loyalty.completedOrders || 0));
  const welcomeItem = String(businessConfig.rewards?.welcomeItem || "Classic Crunchy Burger");
  const completedRewardHistory = orders.flatMap(order => {
    const history = [];
    const orderNumber = String(order.orderNumber || order.id);
    const status = String(order.status || "new").toLowerCase();
    if (["cancelled", "canceled"].includes(status)) return history;
    if (order.welcomeUsed === true) history.push({ orderNumber, orderId: order.id, createdAt: order.createdAt, title: `${welcomeItem} · first-order gift`, type: "Used on order", status });
    if (order.claimedReward?.title) history.push({ orderNumber, orderId: order.id, createdAt: order.createdAt, title: String(order.claimedReward.title), type: "Redeemed", status });
    if (order.milestoneReward?.title) history.push({ orderNumber, orderId: order.id, createdAt: order.createdAt, title: String(order.milestoneReward.title), type: "Unlocked", status });
    if (Number(order.pointsRedeemed || 0) > 0) history.push({ orderNumber, orderId: order.id, createdAt: order.createdAt, title: `${Number(order.pointsRedeemed)} Craving Points`, type: "Redeemed", status });
    if (Number(order.pointsAwarded || 0) > 0) history.push({ orderNumber, orderId: order.id, createdAt: order.createdAt, title: `${Number(order.pointsAwarded)} Craving Points`, type: "Earned", status });
    return history;
  }).sort((a, b) => timestampMillis(b.createdAt) - timestampMillis(a.createdAt));
  const journey = Array.isArray(businessConfig.rewards?.journey) ? businessConfig.rewards.journey : [];
  const cycleStart = Math.floor(completedOrders / 30) * 30;
  const upcomingRewards = [];
  for (let cycle = 0; cycle < 4 && upcomingRewards.length < 5; cycle += 1) {
    for (const reward of journey.slice().sort((a, b) => Number(a.order) - Number(b.order))) {
      const rewardOrder = Number(reward.order);
      if (!reward.id || reward.kind === "progress" || (reward.id === "order-1-burger" && reward.item === welcomeItem)) continue;
      const absoluteOrder = cycleStart + cycle * 30 + rewardOrder;
      if (absoluteOrder <= completedOrders) continue;
      upcomingRewards.push({ order: rewardOrder, title: String(reward.title || "Reward"), detail: String(reward.detail || ""), ordersAway: absoluteOrder - completedOrders });
      if (upcomingRewards.length >= 5) break;
    }
  }
  const savedAddresses = Array.isArray(profile.addresses) ? profile.addresses : [];
  const savedAddressKeys = new Set(savedAddresses.map(address => [address.address, address.landmark, address.area].map(value => String(value || "").trim().toLowerCase()).join("|")));
  const orderAddresses = orders.filter(order => order.orderType !== "pickup" && String(order.address || "").trim()).map(order => ({
    orderId: order.id,
    orderNumber: String(order.orderNumber || ""),
    createdAt: order.createdAt,
    label: String(order.addressLabel || "").slice(0, 30),
    address: String(order.address || "").slice(0, 300),
    landmark: String(order.landmark || "").slice(0, 100),
    area: String(order.area || "").slice(0, 80)
  })).filter(address => !savedAddressKeys.has([address.address, address.landmark, address.area].map(value => String(value || "").trim().toLowerCase()).join("|")));
  return {
    found: Boolean(user || orders.length), mobile,
    uid: user?.uid || "",
    accountDisabled: user?.disabled === true,
    isTeamAccount: Boolean(user?.customClaims?.admin === true || user?.customClaims?.staff === true),
    customerDataDeleted: Boolean(user?.customClaims?.customerDataDeleted === true),
    customerBlocked: Boolean(user && !user.customClaims?.customerDataDeleted && (user.disabled || blockSnapshot?.exists)),
    customerBlockManaged: Boolean(blockSnapshot?.data()?.blocked === true && !blockSnapshot?.data()?.deleted),
    name: String(profile.name || user?.displayName || orders.find(order => order.customerName)?.customerName || "Customer").slice(0, 80),
    addresses: safeFirestoreData(savedAddresses),
    orderAddresses: safeFirestoreData(orderAddresses),
    points: availableCravingPoints(loyalty),
    completedOrders,
    availableRewards: safeFirestoreData(loyalty.availableRewards || []),
    completedRewardHistory: safeFirestoreData(completedRewardHistory),
    upcomingRewards: safeFirestoreData(upcomingRewards),
    welcomeCompleted,
    firstOrderGiftEligible: Boolean(user && !user.disabled && user.customClaims?.admin !== true && user.customClaims?.staff !== true && !user.customClaims?.customerDataDeleted && !welcomeCompleted && !loyalty.welcomeReservationId && !orders.some(order => order.source === "website" && !["cancelled", "canceled"].includes(String(order.status || "").toLowerCase()))),
    orders,
    historyLimited: orders.length >= 1000
  };
});

exports.adminSetCustomerBlocked = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const mobile = normalizeIndianMobile(request.data?.mobile);
  const blocked = request.data?.blocked;
  if (!mobile || typeof blocked !== "boolean") {
    throw new HttpsError("invalid-argument", "Choose a valid customer number and block status.");
  }
  let user;
  try {
    user = await getAuth().getUserByPhoneNumber(mobile);
  } catch (error) {
    if (error.code === "auth/user-not-found") throw new HttpsError("not-found", "No signed-in customer account exists for this number.");
    console.error("Could not find customer to update block status", error);
    throw new HttpsError("unavailable", "Customer account could not be loaded.");
  }
  if (user.customClaims?.admin === true || user.customClaims?.staff === true) {
    throw new HttpsError("failed-precondition", "Team accounts cannot be blocked from the customer controls. Change team access in the Access tab.");
  }
  if (user.customClaims?.customerDataDeleted === true) {
    throw new HttpsError("failed-precondition", "Customer data was deleted for this team account; staff and admin access remain separate.");
  }

  const blockRef = db.collection("customerBlocks").doc(user.uid);
  const prior = await blockRef.get();
  if (blocked) {
    if (!prior.exists || prior.data()?.blocked !== true) {
      await blockRef.set({
        uid: user.uid,
        mobile,
        blocked: true,
        previousDisabled: user.disabled === true,
        blockedBy: adminUid,
        blockedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }
    if (!user.disabled) await getAuth().updateUser(user.uid, { disabled: true });
    await getAuth().revokeRefreshTokens(user.uid);
  } else {
    if (!prior.exists || prior.data()?.blocked !== true) {
      throw new HttpsError("failed-precondition", "This account has no customer block to reverse.");
    }
    const restoreDisabled = prior.data()?.previousDisabled === true;
    await getAuth().updateUser(user.uid, { disabled: restoreDisabled });
    await blockRef.delete();
  }
  await db.collection("adminCustomerBlockChanges").add({
    adminUid,
    customerUid: user.uid,
    mobile,
    action: blocked ? "blocked" : "unblocked",
    createdAt: FieldValue.serverTimestamp()
  });
  return { uid: user.uid, mobile, blocked, message: blocked ? "Customer access blocked." : "Customer access restored." };
});

// Restore customer ordering for a staff/admin identity whose customer data was
// previously deleted. This starts a fresh customer profile; it never restores
// deleted addresses, loyalty points, rewards, or identifying order history.
exports.adminRestoreTeamCustomerAccess = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const mobile = normalizeIndianMobile(request.data?.mobile);
  if (!mobile) throw new HttpsError("invalid-argument", "Enter a valid Indian mobile number.");

  let user;
  try {
    user = await getAuth().getUserByPhoneNumber(mobile);
  } catch (error) {
    if (error.code === "auth/user-not-found") throw new HttpsError("not-found", "No signed-in account exists for this number.");
    console.error("Could not load team account for customer access restoration", error);
    throw new HttpsError("unavailable", "The account could not be loaded.");
  }
  if (user.customClaims?.admin !== true && user.customClaims?.staff !== true) {
    throw new HttpsError("failed-precondition", "This recovery action is only for an existing staff/admin account.");
  }
  if (user.disabled) {
    throw new HttpsError("failed-precondition", "This account is disabled. Restore its team sign-in through Access first.");
  }
  if (user.customClaims?.customerDataDeleted !== true) {
    throw new HttpsError("failed-precondition", "This account does not have a deleted customer profile to restore.");
  }

  const claims = { ...(user.customClaims || {}) };
  delete claims.customerDataDeleted;
  await getAuth().setCustomUserClaims(user.uid, claims);
  await db.collection("customerBlocks").doc(user.uid).delete();
  await db.collection("adminCustomerAccessRestorations").add({
    adminUid,
    customerUid: user.uid,
    mobile,
    restorationType: "fresh-customer-profile",
    createdAt: FieldValue.serverTimestamp()
  });
  return {
    uid: user.uid,
    mobile,
    restored: true,
    message: "Customer ordering is restored with a fresh profile. Previously deleted addresses, points, rewards, and personal order history cannot be recovered."
  };
});

exports.adminDeleteCustomerAccount = onCall({ region: REGION, timeoutSeconds: 540 }, async request => {
  const adminUid = await requireAdmin(request);
  const mobile = normalizeIndianMobile(request.data?.mobile);
  if (!mobile) throw new HttpsError("invalid-argument", "Enter a valid Indian mobile number.");

  let user = null;
  try {
    user = await getAuth().getUserByPhoneNumber(mobile);
  } catch (error) {
    if (error.code !== "auth/user-not-found") {
      console.error("Could not load customer for account deletion", error);
      throw new HttpsError("unavailable", "Customer account could not be loaded.");
    }
  }
  const isTeamAccount = Boolean(user?.customClaims?.admin === true || user?.customClaims?.staff === true);

  const uid = user?.uid || "";
  if (uid) {
    // Keep a tombstone so previously issued ID tokens cannot recreate or read customer data.
    await db.collection("customerBlocks").doc(uid).set({
      blocked: true,
      deleted: true,
      deletedBy: adminUid,
      deletedAt: FieldValue.serverTimestamp()
    });
    if (!isTeamAccount) {
      if (!user.disabled) await getAuth().updateUser(uid, { disabled: true });
      await getAuth().revokeRefreshTokens(uid);
    }
  }

  const matchingOrderRefs = new Map();
  const findOrderRefs = async (field, value) => {
    if (!value) return;
    let cursor = null;
    while (true) {
      let query = db.collection("orders").where(field, "==", value).orderBy(FieldPath.documentId()).limit(400);
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      if (page.empty) break;
      page.docs.forEach(document => matchingOrderRefs.set(document.id, document.ref));
      cursor = page.docs[page.docs.length - 1];
      if (page.size < 400) break;
    }
  };
  await Promise.all([findOrderRefs("mobile", mobile), findOrderRefs("uid", uid)]);

  const personalOrderFields = ["uid", "mobile", "customerName", "address", "addressLabel", "landmark"];
  let anonymizedOrders = 0;
  const orderRefs = [...matchingOrderRefs.values()];
  for (let start = 0; start < orderRefs.length; start += 400) {
    const batch = db.batch();
    orderRefs.slice(start, start + 400).forEach(ref => {
      batch.update(ref, Object.fromEntries(personalOrderFields.map(field => [field, FieldValue.delete()])));
    });
    await batch.commit();
    anonymizedOrders += Math.min(400, orderRefs.length - start);
  }

  if (uid) {
    const auditCollections = [
      { name: "adminCustomerBlockChanges", field: "customerUid", update: { customerUid: FieldValue.delete(), mobile: FieldValue.delete() } },
      { name: "adminAdjustments", field: "customerUid", update: { customerUid: FieldValue.delete(), mobile: FieldValue.delete(), response: FieldValue.delete(), reason: "Customer account deleted; identifying details removed." } }
    ];
    if (!isTeamAccount) auditCollections.push({ name: "adminAccessChanges", field: "targetUid", update: { targetUid: FieldValue.delete(), mobile: FieldValue.delete() } });
    for (const audit of auditCollections) {
      const auditSnapshot = await db.collection(audit.name).where(audit.field, "==", uid).get();
      for (let start = 0; start < auditSnapshot.docs.length; start += 400) {
        const batch = db.batch();
        auditSnapshot.docs.slice(start, start + 400).forEach(document => batch.update(document.ref, audit.update));
        await batch.commit();
      }
    }

    const gameAuditSnapshot = await db.collection("gameRewardAudits").where("uid", "==", uid).get();
    for (let start = 0; start < gameAuditSnapshot.docs.length; start += 400) {
      const batch = db.batch();
      gameAuditSnapshot.docs.slice(start, start + 400).forEach(document => batch.update(document.ref, { uid: FieldValue.delete() }));
      await batch.commit();
    }
  }

  if (uid) {
    const loyaltyRef = db.collection("loyaltyAccounts").doc(uid);
    let cursor = null;
    while (true) {
      let query = loyaltyRef.collection("entries").orderBy(FieldPath.documentId()).limit(400);
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      if (page.empty) break;
      const batch = db.batch();
      page.docs.forEach(document => batch.delete(document.ref));
      await batch.commit();
      cursor = page.docs[page.docs.length - 1];
      if (page.size < 400) break;
    }
    const requestSnapshot = await db.collection("orderRequests").where("uid", "==", uid).get();
    for (let start = 0; start < requestSnapshot.docs.length; start += 400) {
      const batch = db.batch();
      requestSnapshot.docs.slice(start, start + 400).forEach(document => batch.delete(document.ref));
      await batch.commit();
    }
    const gameRef = db.collection("cravingDashAccounts").doc(uid);
    const challengeSnapshot = await gameRef.collection("challenges").get();
    for (let start = 0; start < challengeSnapshot.docs.length; start += 400) {
      const batch = db.batch();
      challengeSnapshot.docs.slice(start, start + 400).forEach(document => batch.delete(document.ref));
      await batch.commit();
    }
    await Promise.all([
      db.collection("customerProfiles").doc(uid).delete(),
      loyaltyRef.delete(),
      gameRef.delete()
    ]);
    if (isTeamAccount) {
      // Preserve the shared Auth identity and every existing staff/admin claim.
      await getAuth().setCustomUserClaims(uid, { ...(user.customClaims || {}), customerDataDeleted: true });
    } else {
      try {
        await getAuth().deleteUser(uid);
      } catch (error) {
        console.error("Customer data was removed but Auth account deletion failed", error);
        throw new HttpsError("internal", "Customer data was removed, but login cleanup did not finish. Retry account deletion or contact support.");
      }
    }
  }

  await db.collection("adminCustomerDeletionAudits").add({
    adminUid,
    accountDeleted: Boolean(uid),
    anonymizedOrders,
    deletedAt: FieldValue.serverTimestamp()
  });
  return {
    deleted: true,
    accountDeleted: Boolean(uid && !isTeamAccount),
    customerDataDeleted: Boolean(uid),
    anonymizedOrders,
    teamAccessPreserved: isTeamAccount,
    message: isTeamAccount
      ? `Customer profile, addresses, points, rewards, and customer ordering access were deleted. Staff/admin login and access remain active. ${anonymizedOrders} historical order${anonymizedOrders === 1 ? " was" : "s were"} retained without customer contact details.`
      : `Customer account data and rewards were deleted. ${anonymizedOrders} historical order${anonymizedOrders === 1 ? " was" : "s were"} retained without customer contact details.`
  };
});

function mumbaiMidnight(dateKey) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day) - 330 * 60 * 1000);
}

function mumbaiRange(range, now = new Date()) {
  const todayKey = mumbaiDateKey(now);
  const [year, month] = todayKey.split("-").map(Number);
  let startKey = todayKey;
  if (range === "week") {
    const weekday = new Date(`${todayKey}T00:00:00Z`).getUTCDay();
    const monday = new Date(Date.UTC(year, month - 1, Number(todayKey.slice(-2)) - ((weekday + 6) % 7)));
    startKey = `${monday.getUTCFullYear()}-${String(monday.getUTCMonth() + 1).padStart(2, "0")}-${String(monday.getUTCDate()).padStart(2, "0")}`;
  } else if (range === "month") startKey = `${year}-${String(month).padStart(2, "0")}-01`;
  else if (range !== "today") throw new HttpsError("invalid-argument", "Choose today, week, or month.");
  return { start: mumbaiMidnight(startKey), end: now, startKey, todayKey };
}

function salesExportRange(data = {}, now = new Date()) {
  const range = String(data.range || "today");
  const todayKey = mumbaiDateKey(now);
  const previousDate = key => {
    const date = new Date(`${key}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() - 1);
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
  };
  let startKey, endKey;
  if (range === "today") startKey = endKey = todayKey;
  else if (range === "yesterday") startKey = endKey = previousDate(todayKey);
  else if (range === "week" || range === "month") {
    const base = mumbaiRange(range, now);
    startKey = base.startKey;
    endKey = todayKey;
  } else if (range === "custom") {
    startKey = String(data.startDate || "");
    endKey = String(data.endDate || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startKey) || !/^\d{4}-\d{2}-\d{2}$/.test(endKey)) {
      throw new HttpsError("invalid-argument", "Choose a valid start and end date.");
    }
    const startDate = new Date(`${startKey}T00:00:00Z`);
    const endDate = new Date(`${endKey}T00:00:00Z`);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || startDate.toISOString().slice(0, 10) !== startKey || endDate.toISOString().slice(0, 10) !== endKey || startKey > endKey) {
      throw new HttpsError("invalid-argument", "The date range is invalid. Start date must be on or before end date.");
    }
  } else throw new HttpsError("invalid-argument", "Choose today, yesterday, this week, this month, or a custom date range.");
  if (endKey > todayKey) throw new HttpsError("invalid-argument", "Sales reports are available through today only.");
  const endExclusive = new Date(`${endKey}T00:00:00Z`);
  endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);
  const endExclusiveKeyActual = `${endExclusive.getUTCFullYear()}-${String(endExclusive.getUTCMonth() + 1).padStart(2, "0")}-${String(endExclusive.getUTCDate()).padStart(2, "0")}`;
  return { range, startKey, endKey, start: mumbaiMidnight(startKey), end: mumbaiMidnight(endExclusiveKeyActual) };
}

exports.adminExportSales = onCall({ region: REGION }, async request => {
  await requireAdmin(request);
  const { range, startKey, endKey, start, end } = salesExportRange(request.data || {});
  const result = await db.collection("orders")
    .where("createdAt", ">=", Timestamp.fromDate(start))
    .where("createdAt", "<", Timestamp.fromDate(end))
    .orderBy("createdAt", "desc")
    .limit(20000)
    .get();
  const rows = [];
  let sales = 0;
  for (const doc of result.docs) {
    const order = doc.data();
    if (order.isTestOrder === true || order.source === "test" || ["cancelled", "canceled"].includes(String(order.status || "").toLowerCase())) continue;
    const createdAt = order.createdAt?.toDate?.();
    const items = (Array.isArray(order.items) ? order.items : []).map(item => {
      const qty = Math.max(0, Number(item.qty || 0));
      return `${String(item.name || "Item")} × ${qty}${Number(item.price || 0) === 0 ? " (FREE)" : ""}`;
    }).join("; ");
    const total = Math.max(0, Number(order.total || 0));
    sales += total;
    rows.push({
      orderNumber: String(order.orderNumber || doc.id),
      createdAt: createdAt ? createdAt.toISOString() : "",
      channel: order.source === "walk-in" ? "Walk-in" : order.orderType === "pickup" ? "Online pickup" : "Online delivery",
      status: String(order.status || "—"), items,
      itemTotal: Math.max(0, Number(order.itemTotal ?? order.subtotal ?? total)),
      delivery: Math.max(0, Number(order.deliveryFee || 0)),
      discount: Math.max(0, Number(order.discount || 0)), total,
      paymentMethod: String(order.paymentMethod || "—"),
      paymentStatus: String(order.paymentStatus || "—")
    });
  }
  return { range, startDate: startKey, endDate: endKey, orders: rows, summary: { orders: rows.length, sales }, truncated: result.size >= 20000 };
});

function summarizeSales(orders) {
  const summary = { total: { sales: 0, orders: 0 }, online: { sales: 0, orders: 0 }, walkIn: { sales: 0, orders: 0 } };
  const items = new Map();
  const locations = new Map();
  const weekdays = new Map(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"].map(day => [day, { sales: 0, orders: 0 }]));
  for (const order of orders) {
    if (["cancelled", "canceled"].includes(String(order.status || "").toLowerCase())) continue;
    const amount = Math.max(0, Number(order.total || 0));
    const channel = order.source === "walk-in" ? summary.walkIn : summary.online;
    summary.total.sales += amount; summary.total.orders += 1; channel.sales += amount; channel.orders += 1;
    const location = order.source === "walk-in" ? "Walk-in / Counter" : order.orderType === "pickup" ? "Store pickup" : String(order.area || "").trim() || "Area not recorded";
    const locationRow = locations.get(location) || { location, sales: 0, orders: 0 };
    locationRow.sales += amount; locationRow.orders += 1; locations.set(location, locationRow);
    const weekday = order.createdAt?.toDate ? new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", weekday: "long" }).format(order.createdAt.toDate()) : "";
    if (weekdays.has(weekday)) { weekdays.get(weekday).sales += amount; weekdays.get(weekday).orders += 1; }
    for (const line of Array.isArray(order.items) ? order.items : []) {
      const name = String(line.name || "Unknown item");
      const row = items.get(name) || { name, quantity: 0, listedValue: 0 };
      const qty = Math.max(0, Number(line.qty || 0));
      row.quantity += qty;
      row.listedValue += Math.max(0, Number(line.price || 0)) * qty;
      items.set(name, row);
    }
  }
  return { summary, items: [...items.values()].sort((a, b) => b.quantity - a.quantity), locations: [...locations.values()].sort((a, b) => b.sales - a.sales), weekdays: [...weekdays.entries()].map(([day, values]) => ({ day, ...values })) };
}

exports.recordGoogleAdsClick = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async request => {
  const clickIdType = String(request.data?.clickIdType || "").toLowerCase();
  const clickId = String(request.data?.clickId || "");
  if (!["gclid", "gbraid", "wbraid"].includes(clickIdType) || !/^[A-Za-z0-9._~-]{8,500}$/.test(clickId)) {
    throw new HttpsError("invalid-argument", "A valid Google Ads click ID is required.");
  }
  const clickKey = createHash("sha256").update(`${clickIdType}:${clickId}`).digest("hex");
  const clickRef = db.collection("googleAdsClicks").doc(clickKey);
  return db.runTransaction(async transaction => {
    const existing = await transaction.get(clickRef);
    if (existing.exists) return { recorded: false };
    transaction.create(clickRef, { clickIdType, createdAt: FieldValue.serverTimestamp() });
    return { recorded: true };
  });
});

exports.adminGetSalesAnalytics = onCall({ region: REGION }, async request => {
  await requireAdmin(request);
  const range = String(request.data?.range || "today");
  const { start, end, startKey } = mumbaiRange(range);
  const endTimestamp = Timestamp.fromDate(new Date(end.getTime() + 1));
  const result = await db.collection("orders").where("createdAt", ">=", Timestamp.fromDate(start)).where("createdAt", "<", endTimestamp).orderBy("createdAt", "desc").limit(20000).get();
  const orders = result.docs.map(document => document.data());
  const report = summarizeSales(orders);
  const [monthYear, monthNumber] = mumbaiDateKey().split("-").map(Number);
  const monthStart = mumbaiMidnight(`${monthYear}-${String(monthNumber).padStart(2, "0")}-01`);
  const weekdaySnapshot = range === "month" ? null : await db.collection("orders").where("createdAt", ">=", Timestamp.fromDate(monthStart)).where("createdAt", "<", endTimestamp).limit(20000).get();
  const weekdayReport = weekdaySnapshot ? summarizeSales(weekdaySnapshot.docs.map(document => document.data())).weekdays : report.weekdays;
  const eligibleOnlineOrders = result.docs.map(document => ({ id: document.id, ...document.data() }))
    .filter(order => order.source === "website" && order.isTestOrder !== true && !["cancelled", "canceled"].includes(String(order.status || "").toLowerCase()));
  const clickIdFor = order => {
    const ids = order.googleAdsClickIds && typeof order.googleAdsClickIds === "object" ? order.googleAdsClickIds : {};
    return ["gclid", "gbraid", "wbraid"].map(key => ids[key] ? { type: key, value: String(ids[key]) } : null).find(Boolean) || null;
  };
  const attributedOrders = eligibleOnlineOrders.filter(order => clickIdFor(order));
  const adClickSnapshot = await db.collection("googleAdsClicks")
    .where("createdAt", ">=", Timestamp.fromDate(start))
    .where("createdAt", "<", endTimestamp)
    .orderBy("createdAt", "asc")
    .limit(20000)
    .get();
  const dailyAdsMap = new Map();
  for (const order of eligibleOnlineOrders) {
    const created = order.createdAt?.toDate?.();
    if (!created) continue;
    const date = mumbaiDateKey(created);
    const row = dailyAdsMap.get(date) || { date, websiteOrders: 0, websiteOrderValue: 0, attributedConversions: 0, attributedOrderValue: 0 };
    const amount = Math.max(0, Number(order.total || 0));
    row.websiteOrders += 1;
    row.websiteOrderValue += amount;
    if (clickIdFor(order)) { row.attributedConversions += 1; row.attributedOrderValue += amount; }
    dailyAdsMap.set(date, row);
  }
  for (const document of adClickSnapshot.docs) {
    const created = document.data().createdAt?.toDate?.();
    if (!created) continue;
    const date = mumbaiDateKey(created);
    const row = dailyAdsMap.get(date) || { date, websiteOrders: 0, websiteOrderValue: 0, adClicks: 0, attributedConversions: 0, attributedOrderValue: 0 };
    row.adClicks = (row.adClicks || 0) + 1;
    dailyAdsMap.set(date, row);
  }
  return {
    range, startDate: startKey, endDate: mumbaiDateKey(), timezone: "Asia/Kolkata", ...report,
    weekdays: weekdayReport, truncated: result.size === 20000,
    googleAds: {
      websiteOrders: eligibleOnlineOrders.length,
      websiteOrderValue: eligibleOnlineOrders.reduce((sum, order) => sum + Math.max(0, Number(order.total || 0)), 0),
      adClicks: adClickSnapshot.size,
      truncatedAdClicks: adClickSnapshot.size === 20000,
      attributedConversions: attributedOrders.length,
      attributedOrderValue: attributedOrders.reduce((sum, order) => sum + Math.max(0, Number(order.total || 0)), 0),
      visits: null,
      daily: [...dailyAdsMap.values()].sort((a, b) => b.date.localeCompare(a.date)),
      orders: attributedOrders.slice(0, 500).map(order => {
        const click = clickIdFor(order);
        return {
          orderNumber: String(order.orderNumber || order.id),
          mobile: String(order.mobile || ""),
          clickIdType: click?.type || "",
          clickId: click?.value || "",
          value: Math.max(0, Number(order.total || 0)),
          createdAt: order.createdAt?.toDate?.().toISOString?.() || null
        };
      }),
      truncatedOrders: attributedOrders.length > 500
    }
  };
});

exports.adminAdjustCustomerBenefits = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const mobile = normalizeIndianMobile(request.data?.mobile);
  const pointsDelta = Number(request.data?.pointsDelta || 0);
  const rewardId = String(request.data?.rewardId || "").trim();
  const reason = String(request.data?.reason || "").trim();
  const requestId = String(request.data?.requestId || "");
  if (!mobile || !Number.isSafeInteger(pointsDelta) || Math.abs(pointsDelta) > 10000 || (!pointsDelta && !rewardId) || reason.length < 5 || reason.length > 250 || !/^[A-Za-z0-9_-]{16,80}$/.test(requestId)) {
    throw new HttpsError("invalid-argument", "Enter a customer, a points change or reward, and a reason (5–250 characters).");
  }
  let user;
  try { user = await getAuth().getUserByPhoneNumber(mobile); }
  catch (error) { if (error.code === "auth/user-not-found") throw new HttpsError("not-found", "This customer must sign in with OTP on the website before receiving points or rewards."); throw error; }
  const rewardConfig = (await readBusinessConfig()).rewards;
  const reward = rewardId ? rewardConfig.rewardById[rewardId] : null;
  if (rewardId && (!reward || ["welcome", "progress"].includes(reward.kind))) throw new HttpsError("not-found", "That reward is not available to grant from the current lineup.");
  const accountRef = db.collection("loyaltyAccounts").doc(user.uid);
  const adjustmentRef = db.collection("adminAdjustments").doc(`${adminUid}_${requestId}`);
  return db.runTransaction(async transaction => {
    const [adjustmentSnapshot, accountSnapshot] = await Promise.all([transaction.get(adjustmentRef), transaction.get(accountRef)]);
    if (adjustmentSnapshot.exists) return adjustmentSnapshot.data().response;
    const account = accountSnapshot.exists ? accountSnapshot.data() : {};
    const currentPoints = availableCravingPoints(account);
    if (currentPoints + pointsDelta < 0) throw new HttpsError("failed-precondition", "The customer does not have enough points for that deduction.");
    const availableRewards = Array.isArray(account.availableRewards) ? [...account.availableRewards] : [];
    let issuedReward = null;
    if (reward) {
      issuedReward = {
        ticketId: `admin-${requestId}`, id: reward.id, order: reward.order,
        title: reward.title, detail: reward.detail, kind: reward.kind, definition: reward,
        expiresAt: ["free-item", "buy-get"].includes(reward.kind) ? new Date(Date.now() + rewardConfig.freeItemExpiryDays * 86400000) : null,
        issuedAt: new Date()
      };
      availableRewards.push(issuedReward);
    }
    const pointUpdate = pointsDelta < 0 ? consumeCravingPoints(account, -pointsDelta) : { points: Math.max(0, Number(account.points || 0)) + pointsDelta, gamePointLots: activeGamePointLots(account) };
    const response = { mobile, points: currentPoints + pointsDelta, reward: issuedReward ? { id: issuedReward.id, title: issuedReward.title } : null };
    transaction.set(accountRef, {
      uid: user.uid, ...pointUpdate,
      totalEarned: Math.max(0, Number(account.totalEarned || 0)) + Math.max(0, pointsDelta),
      totalRedeemed: Math.max(0, Number(account.totalRedeemed || 0)) + Math.max(0, -pointsDelta),
      availableRewards, updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.create(accountRef.collection("entries").doc(`admin-${requestId}`), { points: pointsDelta, reason, adminUid, type: "admin-adjustment", createdAt: FieldValue.serverTimestamp(), rewardId: rewardId || null });
    transaction.create(adjustmentRef, { adminUid, customerUid: user.uid, mobile, pointsDelta, rewardId: rewardId || null, reason, response, createdAt: FieldValue.serverTimestamp() });
    return response;
  });
});

exports.createOrder = onCall({ region: REGION }, async request => {
  const activeCustomerUid = await requireActiveCustomer(request);
  // Phone Auth emulator tokens can omit phone_number even when the verified
  // Firebase user record has it. Use the trusted Auth record as the fallback.
  const authenticatedCustomer = await getAuth().getUser(activeCustomerUid);
  const customerMobile = request.auth.token.phone_number || authenticatedCustomer.phoneNumber || "";
  const data = request.data || {};
  const googleAdsClickIds = {};
  const suppliedClickIds = data.googleAdsClickIds && typeof data.googleAdsClickIds === "object" && !Array.isArray(data.googleAdsClickIds) ? data.googleAdsClickIds : {};
  for (const key of ["gclid", "gbraid", "wbraid"]) {
    const value = typeof suppliedClickIds[key] === "string" ? suppliedClickIds[key] : "";
    if (/^[A-Za-z0-9._~-]{8,500}$/.test(value)) googleAdsClickIds[key] = value;
  }
  const orderType = data.orderType === undefined ? "delivery" : data.orderType;
  if (!["delivery", "pickup"].includes(orderType)) {
    throw new HttpsError("invalid-argument", "Choose delivery or store pickup.");
  }
  const customerName = typeof data.customerName === "string" ? data.customerName.trim() : "";
  const address = orderType === "delivery" && typeof data.address === "string" ? data.address.trim() : "";
  const addressLabel = orderType === "delivery" && typeof data.addressLabel === "string" ? data.addressLabel.trim() : "";
  const addressId = orderType === "delivery" && typeof data.addressId === "string" ? data.addressId.trim() : "";
  const landmark = orderType === "delivery" && typeof data.landmark === "string" ? data.landmark.trim() : "";
  const area = orderType === "delivery" && typeof data.area === "string" ? data.area.trim() : "";
  const requestId = typeof data.requestId === "string" ? data.requestId : "";
  if (customerName.length < 2 || customerName.length > 80 || (orderType === "delivery" && (address.length < 8 || address.length > 300 || addressLabel.length < 1 || addressLabel.length > 30 || /[\u0000-\u001f\u007f]/.test(addressLabel) || !/^[A-Za-z0-9_-]{1,80}$/.test(addressId) || landmark.length > 100 || !DELIVERY_AREAS.has(area)))) {
    throw new HttpsError("invalid-argument", "Enter your full address, choose a Home, Work, or Other label, and select a supported delivery area.");
  }
  if (!/^[a-zA-Z0-9_-]{16,80}$/.test(requestId)) {
    throw new HttpsError("invalid-argument", "Order reference is missing. Please retry checkout.");
  }
  const paymentMethod = orderType === "pickup" ? "Pay on Pickup" : "Pay on Delivery";
  if (data.paymentMethod && data.paymentMethod !== paymentMethod) {
    throw new HttpsError("invalid-argument", "Choose the payment method for your delivery or pickup order.");
  }

  const businessConfig = await readBusinessConfig();
  const rewardConfig = businessConfig.rewards;
  const priceByName = buildPriceByName(businessConfig.menu, businessConfig.combos);
  const { pricedItems, subtotal, eligibleSubtotal, regularPointSubtotal, comboPointSubtotal, freeOffer } = validateAndPriceItems(data.items, businessConfig.menu, businessConfig.combos);
  const uid = activeCustomerUid;
  const accountRef = db.collection("loyaltyAccounts").doc(uid);
  const profileRef = db.collection("customerProfiles").doc(uid);
  const requestRef = db.collection("orderRequests").doc(`${uid}_${requestId}`);
  const testRequestRef = db.collection("testOrderRequests").doc(`${uid}_${requestId}`);
  const orderingStatusRef = ORDERING_STATUS_REF();

  const result = await db.runTransaction(async transaction => {
    const [existingRequest, existingTestRequest, orderingStatusSnapshot] = await Promise.all([
      transaction.get(requestRef),
      transaction.get(testRequestRef),
      transaction.get(orderingStatusRef)
    ]);
    if (existingRequest.exists) return existingRequest.data().response;
    if (existingTestRequest.exists) return existingTestRequest.data().response;
    const orderingSettings = orderingStatusSnapshot.exists ? orderingStatusSnapshot.data() : {};
    const testModeEnabled = orderingSettings.testModeEnabled === true;
    const normalizedCustomerPhone = normalizeIndianPhone(customerMobile);
    if (testModeEnabled && (!normalizedCustomerPhone || !Array.isArray(orderingSettings.testPhones) || !orderingSettings.testPhones.includes(normalizedCustomerPhone))) {
      throw new HttpsError("failed-precondition", "Online ordering is temporarily unavailable. Please check back soon.");
    }
    const orderingDecision = buildOrderingStatus(orderingSettings, new Date(), customerMobile);
    if (!orderingDecision.acceptingOnlineOrders) {
      throw new HttpsError("failed-precondition", orderingDecision.message);
    }
    if (testModeEnabled && (Number(data.redeemPoints || 0) > 0 || data.loyaltyRewardId || data.applyFirstOrderReward === true || freeOffer)) {
      throw new HttpsError("failed-precondition", "Craving Points and rewards are disabled for test orders.");
    }
    const activeRequestRef = testModeEnabled ? testRequestRef : requestRef;
    const orderRef = db.collection(testModeEnabled ? "testOrders" : "orders").doc();

    const [accountSnapshot, profileSnapshot] = testModeEnabled ? [null, null] : await Promise.all([
      transaction.get(accountRef),
      orderType === "delivery" ? transaction.get(profileRef) : Promise.resolve(null)
    ]);
    const account = accountSnapshot?.exists ? accountSnapshot.data() : {};
    const profile = profileSnapshot?.exists ? profileSnapshot.data() : {};
    const balance = availableCravingPoints(account);
    const availableRewards = Array.isArray(account.availableRewards) ? account.availableRewards : [];
    const loyaltyRewardTicketId = typeof data.loyaltyRewardId === "string" ? data.loyaltyRewardId : "";
    const requestedPoints = Number(data.redeemPoints || 0);
    const applyFirstOrderReward = data.applyFirstOrderReward === true;
    const hasOtherBenefit = Boolean(freeOffer || loyaltyRewardTicketId || requestedPoints > 0);
    let welcomeUsed = false;
    let pointsDiscount = 0;
    let discountAmount = 0;
    let deliveryReward = false;
    let pointsBonus = 0;
    let pointsMultiplier = 1;
    let claimedReward = null;
    let loyaltyReward = null;

    if (!Number.isSafeInteger(requestedPoints) || requestedPoints < 0 || requestedPoints > rewardConfig.maxRedeemPointsPerOrder || requestedPoints % 100 !== 0) {
      throw new HttpsError("invalid-argument", "Redeem Craving Points in 100-point steps, up to 1,000 per order.");
    }
    if (requestedPoints && (requestedPoints > balance || freeOffer || loyaltyRewardTicketId || applyFirstOrderReward)) {
      throw new HttpsError("failed-precondition", "Craving Points cannot be combined with another offer or reward, or your balance is too low.");
    }
    if (loyaltyRewardTicketId) {
      claimedReward = availableRewards.find(reward => reward.ticketId === loyaltyRewardTicketId || (!reward.ticketId && reward.id === loyaltyRewardTicketId));
      const isGameVoucher = ["craving-dash", "craving-runner"].includes(claimedReward?.source) && ["free-item", "percent-discount"].includes(claimedReward.kind);
      const isConfiguredPercentReward = claimedReward?.kind === "percent-discount" && (claimedReward.definition?.kind || rewardConfig.rewardById[claimedReward.id]?.kind) === "percent-discount";
      loyaltyReward = isGameVoucher
        ? { kind: claimedReward.kind, title: claimedReward.title, detail: claimedReward.detail, item: claimedReward.item, percent: Number(claimedReward.percent || 0), maxDiscount: Number(claimedReward.maxDiscount || 0), minimum: Number(claimedReward.minimum || 0) }
        : claimedReward ? (claimedReward.definition || rewardConfig.rewardById[claimedReward.id]) : null;
      if (!loyaltyReward || freeOffer || requestedPoints) {
        throw new HttpsError("failed-precondition", "This reward is no longer available or cannot be combined with another offer.");
      }
      const orderContext = { rewardConfig, orderType, subtotal, eligibleSubtotal, comboPointSubtotal, pricedItems, priceByName };
      const oldestReward = availableRewards.filter(reward => rewardCanBeUsedForOrder(reward, orderContext)).sort((a, b) => timestampMillis(a.issuedAt) - timestampMillis(b.issuedAt))[0];
      if (!oldestReward || (oldestReward.ticketId || oldestReward.id) !== loyaltyRewardTicketId) {
        throw new HttpsError("failed-precondition", "Use your oldest available Royal Rewards benefit first.");
      }
      if (claimedReward.expiresAt && timestampMillis(claimedReward.expiresAt) <= Date.now()) {
        throw new HttpsError("failed-precondition", "This reward has expired. Choose another available reward.");
      }
      const rewardSpend = rewardSpendSubtotal(loyaltyReward, eligibleSubtotal, comboPointSubtotal);
      if (rewardSpend < Number(loyaltyReward.minimum || 0)) {
        const remaining = Math.max(0, Number(loyaltyReward.minimum) - rewardSpend);
        throw new HttpsError("failed-precondition", `Add ₹${remaining} more to your eligible food subtotal to use this reward${loyaltyReward.includeCombosInMinimum ? ". Combos count." : ". Combos do not count."}`);
      }
      if (loyaltyReward.kind === "free-delivery" && orderType === "pickup") {
        throw new HttpsError("failed-precondition", "Free-delivery rewards can only be used on delivery orders.");
      }
      if (loyaltyReward.kind === "free-delivery") deliveryReward = true;
      if (loyaltyReward.kind === "free-delivery" && subtotal >= FREE_DELIVERY_THRESHOLD) {
        throw new HttpsError("failed-precondition", "Your order already qualifies for free delivery. Save this reward for a future order.");
      }
      if (loyaltyReward.kind === "discount") discountAmount = loyaltyReward.amount;
      if (loyaltyReward.kind === "percent-discount") {
        const percent = Number(loyaltyReward.percent), cap = Number(loyaltyReward.maxDiscount || 0);
        if (!(isGameVoucher || isConfiguredPercentReward) || !Number.isSafeInteger(percent) || percent < 1 || percent > 100 || !Number.isSafeInteger(cap) || cap < (isConfiguredPercentReward ? 1 : 0) || cap > 10000) throw new HttpsError("failed-precondition", "This percentage reward is not valid.");
        discountAmount = Math.min(Math.floor(eligibleSubtotal * percent / 100), cap > 0 ? cap : eligibleSubtotal);
        if (discountAmount <= 0) throw new HttpsError("failed-precondition", "Add eligible regular menu items before using this percentage reward.");
      }
      if (loyaltyReward.kind === "bonus-points") pointsBonus = loyaltyReward.points;
      if (loyaltyReward.kind === "double-points") pointsMultiplier = 2;
      if (loyaltyReward.kind === "free-item") {
        const itemPrice = priceByName.get(loyaltyReward.item);
        if (!Number.isSafeInteger(itemPrice) || itemPrice <= 0) throw new HttpsError("failed-precondition", "This reward item is unavailable.");
        if (isGameVoucher && !gameRewardItemNames(businessConfig.menu, businessConfig.combos).includes(loyaltyReward.item)) throw new HttpsError("failed-precondition", "This game reward item is no longer eligible in the menu.");
        const isComboReward = (businessConfig.combos || []).some(combo => combo.name === loyaltyReward.item);
        pricedItems.push({ name: loyaltyReward.item, price: 0, qty: 1, isCombo: isComboReward, isFreeOffer: false, isLoyaltyReward: true, loyaltyRewardId: loyaltyRewardTicketId, lineTotal: 0 });
      }
      if (loyaltyReward.kind === "buy-get") {
        const boughtQuantity = pricedItems.filter(item => !item.isFreeOffer && !item.isLoyaltyReward && item.name === loyaltyReward.buyItem).reduce((sum, item) => sum + Number(item.qty || 0), 0);
        if (boughtQuantity < Number(loyaltyReward.buyQuantity)) throw new HttpsError("failed-precondition", `Add ${Number(loyaltyReward.buyQuantity) - boughtQuantity} more ${loyaltyReward.buyItem} to use this Buy & Get reward.`);
        const freeItemPrice = priceByName.get(loyaltyReward.getItem);
        if (!Number.isSafeInteger(freeItemPrice) || freeItemPrice <= 0) throw new HttpsError("failed-precondition", "The free reward item is no longer available in the menu.");
        const isComboReward = (businessConfig.combos || []).some(combo => combo.name === loyaltyReward.getItem);
        pricedItems.push({ name: loyaltyReward.getItem, price: 0, qty: Number(loyaltyReward.getQuantity), isCombo: isComboReward, isFreeOffer: false, isLoyaltyReward: true, loyaltyRewardId: loyaltyRewardTicketId, lineTotal: 0 });
      }
    }
    if (applyFirstOrderReward) {
      let activeWelcomeReservationId = account.welcomeReservationId || "";
      if (activeWelcomeReservationId) {
        const reservedOrderSnapshot = await transaction.get(db.collection("orders").doc(String(activeWelcomeReservationId)));
        const reservedStatus = String(reservedOrderSnapshot.data()?.status || "").toLowerCase();
        if (!reservedOrderSnapshot.exists || ["cancelled", "canceled"].includes(reservedStatus)) activeWelcomeReservationId = "";
      }
      const firstOrderRewardEligibleSubtotal = eligibleSubtotal + comboPointSubtotal;
      if (hasOtherBenefit || account.welcomeCompleted || activeWelcomeReservationId || firstOrderRewardEligibleSubtotal <= 0) {
        throw new HttpsError("failed-precondition", "Your first-order burger reward needs a paid menu item or combo and cannot be combined with another offer or reward.");
      }
      const priorOnlineOrders = await transaction.get(db.collection("orders").where("uid", "==", uid).where("source", "==", "website"));
      const hasPriorNonCancelledOnlineOrder = priorOnlineOrders.docs.some(snapshot => !["cancelled", "canceled"].includes(String(snapshot.data()?.status || "").toLowerCase()));
      if (hasPriorNonCancelledOnlineOrder) throw new HttpsError("failed-precondition", "The free burger reward is only for your first active online order.");
      welcomeUsed = true;
      const welcomeItemPrice = priceByName.get(rewardConfig.welcomeItem);
      if (!Number.isSafeInteger(welcomeItemPrice) || welcomeItemPrice <= 0) throw new HttpsError("failed-precondition", "The first-order reward item is unavailable.");
      pricedItems.push({ name: rewardConfig.welcomeItem, price: 0, qty: 1, isCombo: false, isFreeOffer: false, isLoyaltyReward: true, isWelcomeReward: true, lineTotal: 0 });
    }

    pointsDiscount = requestedPoints / rewardConfig.pointsPerRedemptionRupees * 10;
    if (pointsDiscount > eligibleSubtotal) throw new HttpsError("failed-precondition", "Your food subtotal is too low for that points redemption.");
    const deliveryCharge = orderType === "pickup" || deliveryReward || subtotal >= FREE_DELIVERY_THRESHOLD ? 0 : DELIVERY_CHARGE;
    const totalDiscount = discountAmount + pointsDiscount;
    const total = Math.max(0, subtotal - totalDiscount + deliveryCharge);
    const regularSpentForPoints = Math.max(0, regularPointSubtotal - discountAmount - pointsDiscount);
    const basePoints = Math.floor(regularSpentForPoints / rewardConfig.pointRateRegularRupees) + Math.floor(comboPointSubtotal / rewardConfig.pointRateComboRupees);
    const pointsToAward = testModeEnabled ? 0 : (pointsMultiplier === 2 ? basePoints + Math.min(basePoints, Number(loyaltyReward.maxBonusPoints || 0)) : basePoints) + pointsBonus;
    const remainingRewards = loyaltyRewardTicketId ? availableRewards.filter(reward => reward.ticketId !== loyaltyRewardTicketId && !( !reward.ticketId && reward.id === loyaltyRewardTicketId)) : availableRewards;

    const orderNumber = await reserveOrderNumber(transaction, testModeEnabled ? "test" : "website", orderType);
    let addressSaved = false;
    if (orderType === "delivery" && !testModeEnabled) {
      const addresses = Array.isArray(profile.addresses) ? [...profile.addresses] : [];
      const addressKey = [address, landmark, area].map(value => String(value || "").trim().toLowerCase()).join("|");
      let addressIndex = addresses.findIndex(item => item?.id === addressId);
      if (addressIndex < 0) addressIndex = addresses.findIndex(item => [item?.address, item?.landmark, item?.area].map(value => String(value || "").trim().toLowerCase()).join("|") === addressKey);
      const canSaveAddress = addressIndex >= 0 || addresses.length < 10;
      const nextAddress = {
        id: addressIndex >= 0 ? String(addresses[addressIndex].id || addressId) : addressId,
        label: addressLabel,
        name: customerName,
        address,
        landmark,
        area,
        isDefault: addressIndex >= 0 ? addresses[addressIndex].isDefault === true : addresses.length === 0
      };
      if (addressIndex >= 0) addresses[addressIndex] = nextAddress;
      else if (canSaveAddress) addresses.push(nextAddress);
      if (canSaveAddress) {
        if (nextAddress.isDefault) addresses.forEach((item, index) => { item.isDefault = index === (addressIndex >= 0 ? addressIndex : addresses.length - 1); });
        transaction.set(profileRef, { name: customerName, addresses, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        addressSaved = true;
      }
    }

    transaction.create(orderRef, {
      orderNumber,
      uid,
      customerName,
      mobile: customerMobile,
      address,
      addressLabel,
      landmark,
      area,
      paymentMethod,
      items: pricedItems,
      subtotal,
      eligibleSubtotal,
      comboPointSubtotal,
      discountAmount: totalDiscount,
      discountType: welcomeUsed ? "welcome-gift" : loyaltyReward?.kind || (freeOffer ? "daily-offer" : requestedPoints ? "points" : "none"),
      deliveryReward,
      pointsRedeemed: requestedPoints,
      pointsDiscount,
      pointsToAward,
      claimedRewardId: loyaltyRewardTicketId || null,
      claimedReward: loyaltyRewardTicketId ? { ticketId: loyaltyRewardTicketId, id: claimedReward.id, kind: loyaltyReward.kind, title: loyaltyReward.title, definition: loyaltyReward, expiresAt: claimedReward.expiresAt || null } : null,
      welcomeUsed,
      isTestOrder: testModeEnabled,
      deliveryCharge,
      total,
      status: "new",
      orderType,
      source: "website",
      googleAdsClickIds: testModeEnabled || !Object.keys(googleAdsClickIds).length ? null : googleAdsClickIds,
      pointsStatus: testModeEnabled ? "test-order" : orderType === "pickup" ? "pending-completion" : "pending-delivery",
      createdAt: FieldValue.serverTimestamp()
    });
    if (!testModeEnabled && (requestedPoints || loyaltyRewardTicketId || welcomeUsed)) {
      transaction.set(accountRef, {
        uid,
        ...(requestedPoints ? consumeCravingPoints(account, requestedPoints) : {}),
        availableRewards: remainingRewards,
        ...(welcomeUsed ? { welcomeReservationId: orderRef.id } : {}),
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }
    const response = { orderId: orderRef.id, orderNumber, subtotal, discountAmount: totalDiscount, deliveryCharge, total, pointsRedeemed: requestedPoints, pointsToAward, welcomeUsed, addressSaved, items: pricedItems, isTestOrder: testModeEnabled };
    transaction.create(activeRequestRef, { uid, orderId: orderRef.id, response, createdAt: FieldValue.serverTimestamp() });
    return response;
  });
  return result;
});

exports.staffListOrders = onCall({ region: REGION }, async request => {
  await requireStaff(request);
  const dateKey = value => /^\d{4}-\d{2}-\d{2}$/.test(String(value || "")) ? String(value) : "";
  const mumbaiToday = mumbaiDateKey();
  const startKey = dateKey(request.data?.startDate) || mumbaiToday;
  const endKey = dateKey(request.data?.endDate) || startKey;
  const [sy, sm, sd] = startKey.split("-").map(Number);
  const [ey, em, ed] = endKey.split("-").map(Number);
  const startDate = new Date(Date.UTC(sy, sm - 1, sd));
  const start = new Date(startDate.getTime() - 330 * 60 * 1000);
  const end = new Date(Date.UTC(ey, em - 1, ed + 1) - 330 * 60 * 1000);
  const startValid = [startDate.getUTCFullYear(), String(startDate.getUTCMonth() + 1).padStart(2, "0"), String(startDate.getUTCDate()).padStart(2, "0")].join("-") === startKey;
  const endDate = new Date(Date.UTC(ey, em - 1, ed));
  const endValid = [endDate.getUTCFullYear(), String(endDate.getUTCMonth() + 1).padStart(2, "0"), String(endDate.getUTCDate()).padStart(2, "0")].join("-") === endKey;
  const requestedDays = (end.getTime() - start.getTime()) / 86400000;
  if (!startValid || !endValid || !Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || startKey > endKey || requestedDays > 366) {
    throw new HttpsError("invalid-argument", "Choose a valid date range of 366 days or less.");
  }
  const snapshot = await db.collection("orders")
    .where("createdAt", ">=", start)
    .where("createdAt", "<", end)
    .orderBy("createdAt", "desc")
    .limit(500)
    .get();
  return {
    startDate: startKey,
    endDate: endKey,
    truncated: snapshot.size === 500,
    orders: snapshot.docs.map(document => {
      const order = document.data();
      return {
        id: document.id,
        orderNumber: String(order.orderNumber || ""),
        customerName: String(order.customerName || "Customer"),
        mobile: String(order.mobile || ""),
        address: String(order.address || ""),
        addressLabel: String(order.addressLabel || ""),
        landmark: String(order.landmark || ""),
        area: String(order.area || ""),
        items: Array.isArray(order.items) ? order.items : [],
        subtotal: Number(order.subtotal || 0),
        discountAmount: Number(order.discountAmount || 0),
        deliveryCharge: Number(order.deliveryCharge || 0),
        total: Number(order.total || 0),
        paymentMethod: String(order.paymentMethod || ""),
        paymentStatus: String(order.paymentStatus || "pending"),
        amountPaid: Number(order.amountPaid || (String(order.paymentStatus || "").toLowerCase() === "paid" ? order.total || 0 : 0)),
        balanceDue: Number(order.balanceDue ?? (String(order.paymentStatus || "pending").toLowerCase() === "paid" ? 0 : order.total || 0)),
        status: String(order.status || "new"),
        pointsToAward: Number(order.pointsToAward || 0),
        loyaltyLinked: Boolean(order.uid),
        source: String(order.source || "website"),
        orderType: String(order.orderType || "delivery"),
        createdAt: order.createdAt?.toDate?.().toISOString?.() || null
      };
    })
  };
});

exports.staffGetTodaySales = onCall({ region: REGION }, async request => {
  await requireStaff(request);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const part = type => parts.find(value => value.type === type)?.value;
  const dayKey = `${part("year")}-${part("month")}-${part("day")}`;
  const [year, month, day] = dayKey.split("-").map(Number);
  const start = new Date(Date.UTC(year, month - 1, day) - 330 * 60 * 1000);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  const snapshot = await db.collection("orders")
    .where("createdAt", ">=", start)
    .where("createdAt", "<", end)
    .get();
  const totals = {
    date: dayKey,
    timezone: "Asia/Kolkata",
    total: { sales: 0, orders: 0 },
    online: { sales: 0, orders: 0 },
    walkIn: { sales: 0, orders: 0 }
  };
  for (const document of snapshot.docs) {
    const order = document.data();
    if (["cancelled", "canceled"].includes(String(order.status || "").toLowerCase())) continue;
    const channel = order.source === "walk-in" ? totals.walkIn : totals.online;
    const amount = Math.max(0, Number(order.total || 0));
    totals.total.sales += amount;
    totals.total.orders += 1;
    channel.sales += amount;
    channel.orders += 1;
  }
  return totals;
});

exports.staffLookupCustomer = onCall({ region: REGION }, async request => {
  await requireStaff(request);
  const mobile = normalizeIndianMobile(request.data?.mobile);
  if (!mobile) throw new HttpsError("invalid-argument", "Enter a valid Indian mobile number.");
  let user;
  try {
    user = await getAuth().getUserByPhoneNumber(mobile);
  } catch (error) {
    if (error.code === "auth/user-not-found") return { found: false };
    console.error("Could not look up customer account by phone", error);
    throw new HttpsError("unavailable", "Customer lookup is temporarily unavailable.");
  }
  const [profileSnapshot, loyaltySnapshot, orderSnapshot] = await Promise.all([
    db.collection("customerProfiles").doc(user.uid).get(),
    db.collection("loyaltyAccounts").doc(user.uid).get(),
    db.collection("orders").where("uid", "==", user.uid).limit(20).get()
  ]);
  const profile = profileSnapshot.exists ? profileSnapshot.data() : {};
  const loyalty = loyaltySnapshot.exists ? loyaltySnapshot.data() : {};
  const availableRewards = Array.isArray(loyalty.availableRewards) ? loyalty.availableRewards : [];
  const activeRewards = availableRewards
    .filter(reward => !reward.expiresAt || timestampMillis(reward.expiresAt) > Date.now())
    .sort((left, right) => timestampMillis(left.issuedAt) - timestampMillis(right.issuedAt));
  const completedOrders = Math.max(0, Number(loyalty.completedOrders || 0));
  const cycleOrder = completedOrders === 0 ? 0 : ((completedOrders - 1) % 30) + 1;
  const previewOrder = cycleOrder === 30 ? 0 : cycleOrder;
  const activeRewardIds = new Set(activeRewards.map(reward => reward.id));
  const rewardConfig = (await readBusinessConfig()).rewards;
  const upcomingRewards = rewardConfig.journey.filter(reward => reward.id && reward.order > previewOrder && !activeRewardIds.has(reward.id)).slice(0, 2);
  const recentOrderName = [...orderSnapshot.docs]
    .sort((left, right) => timestampMillis(right.data().createdAt) - timestampMillis(left.data().createdAt))
    .map(document => String(document.data().customerName || "").trim())
    .find(name => name.length >= 2);
  return {
    found: true,
    name: String(profile.name || user.displayName || recentOrderName || "").slice(0, 80),
    points: availableCravingPoints(loyalty),
    completedOrders,
    availableRewards: activeRewards.map(reward => {
      const definition = reward.definition || rewardConfig.rewardById[reward.id] || reward;
      const expiry = reward.expiresAt ? timestampMillis(reward.expiresAt) : 0;
      return {
        ticketId: String(reward.ticketId || reward.id || ""),
        id: String(reward.id || ""),
        kind: String(definition.kind || reward.kind || ""),
        title: String(definition.title || reward.title || "Reward"),
        detail: String(definition.detail || reward.detail || "Ready to use"),
        expiresAt: expiry ? new Date(expiry).toISOString() : null,
        minimum: Number(definition.minimum || 0),
        amount: Number(definition.amount || 0),
        item: String(definition.item || ""),
        percent: Number(definition.percent || 0),
        maxDiscount: Number(definition.maxDiscount || 0),
        itemPrice: Number(definition.itemPrice || 0),
        points: Number(definition.points || 0),
        maxBonusPoints: Number(definition.maxBonusPoints || 0),
        buyItem: String(definition.buyItem || ""),
        buyQuantity: Number(definition.buyQuantity || 0),
        getItem: String(definition.getItem || ""),
        getQuantity: Number(definition.getQuantity || 0),
        includeCombosInMinimum: definition.includeCombosInMinimum === true || (definition.includeCombosInMinimum === undefined && definition.kind === "free-delivery"),
        issuedAt: timestampMillis(reward.issuedAt)
      };
    }),
    upcomingRewards: upcomingRewards.map(reward => ({ order: reward.order, title: reward.title, detail: reward.detail }))
  };
});

exports.staffUpdateOrderStatus = onCall({ region: REGION, cpu: "gcf_gen1", maxInstances: 2 }, async request => {
  await requireStaff(request);
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId.trim() : "";
  const nextStatus = typeof request.data?.status === "string" ? request.data.status : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(orderId)) {
    throw new HttpsError("invalid-argument", "Choose a valid order.");
  }
  const orderRef = db.collection("orders").doc(orderId);
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) throw new HttpsError("not-found", "Order not found.");
    const order = snapshot.data();
    const currentStatus = String(order.status || "new").toLowerCase();
    const finishStatus = order.source === "walk-in" || order.orderType === "pickup" ? "completed" : "delivered";
    const allowedNext = {
      new: ["preparing", finishStatus, "cancelled"],
      preparing: ["ready", finishStatus, "cancelled"],
      ready: [finishStatus, "cancelled"]
    };
    if (!allowedNext[currentStatus]?.includes(nextStatus)) {
      throw new HttpsError("failed-precondition", "That status change is no longer available. Refresh the order list.");
    }
    transaction.update(orderRef, { status: nextStatus, updatedAt: FieldValue.serverTimestamp() });
    return { orderId, status: nextStatus };
  });
});

exports.staffMarkOrderPaid = onCall({ region: REGION }, async request => {
  const staffUid = await requireStaff(request);
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(orderId)) {
    throw new HttpsError("invalid-argument", "Choose a valid order.");
  }
  const orderRef = db.collection("orders").doc(orderId);
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) throw new HttpsError("not-found", "Order not found.");
    const order = snapshot.data();
    if (["cancelled", "canceled"].includes(String(order.status || "").toLowerCase())) {
      throw new HttpsError("failed-precondition", "Cancelled orders cannot be marked as paid.");
    }
    if (String(order.paymentStatus || "pending").toLowerCase() !== "pending") {
      throw new HttpsError("failed-precondition", "This order is already marked as paid.");
    }
    transaction.update(orderRef, {
      paymentStatus: "paid",
      amountPaid: Number(order.total || 0),
      balanceDue: 0,
      paymentReceivedAt: FieldValue.serverTimestamp(),
      paymentRecordedBy: staffUid,
      updatedAt: FieldValue.serverTimestamp()
    });
    return { orderId, paymentStatus: "paid" };
  });
});

exports.staffAddItemsToWalkInOrder = onCall({ region: REGION }, async request => {
  const staffUid = await requireStaff(request);
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId.trim() : "";
  const requestId = typeof request.data?.requestId === "string" ? request.data.requestId : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(orderId) || !/^[a-zA-Z0-9_-]{16,80}$/.test(requestId)) {
    throw new HttpsError("invalid-argument", "Choose a valid walk-in order and retry the item update.");
  }
  const config = await readBusinessConfig();
  const additions = validateAndPriceItems(
    Array.isArray(request.data?.items) ? request.data.items.map(item => ({ name: item?.name, qty: item?.qty })) : [],
    config.menu,
    config.combos
  );
  const orderRef = db.collection("orders").doc(orderId);
  const requestRef = db.collection("orderRequests").doc(`staff_add_${staffUid}_${requestId}`);
  return db.runTransaction(async transaction => {
    const [requestSnapshot, orderSnapshot] = await Promise.all([transaction.get(requestRef), transaction.get(orderRef)]);
    if (requestSnapshot.exists) return requestSnapshot.data().response;
    if (!orderSnapshot.exists) throw new HttpsError("not-found", "Walk-in order not found.");
    const order = orderSnapshot.data();
    if (order.source !== "walk-in" || !["new", "preparing", "ready"].includes(String(order.status || "new").toLowerCase())) {
      throw new HttpsError("failed-precondition", "Items can only be added while the walk-in order is still active.");
    }
    const oldItems = Array.isArray(order.items) ? order.items : [];
    if (oldItems.length + additions.pricedItems.length > 50) throw new HttpsError("failed-precondition", "This order has reached its item limit.");
    const items = [...oldItems, ...additions.pricedItems];
    if (items.reduce((sum, item) => sum + Math.max(0, Number(item.qty || 0)), 0) > 100) {
      throw new HttpsError("failed-precondition", "This order has reached its quantity limit.");
    }
    const subtotal = Number(order.subtotal || 0) + additions.subtotal;
    const eligibleSubtotal = Number(order.eligibleSubtotal || 0) + additions.eligibleSubtotal;
    const total = Number(order.total || 0) + additions.subtotal;
    const oldTotal = Number(order.total || 0);
    const previouslyPaid = Math.max(0, Number(order.amountPaid ?? (String(order.paymentStatus || "").toLowerCase() === "paid" ? oldTotal : 0)));
    const amountPaid = Math.min(total, previouslyPaid);
    const balanceDue = Math.max(0, total - amountPaid);
    const extras = new Set((config.menu.extras?.items || []).map(item => item.name));
    let regularPointSubtotal = 0;
    let comboPointSubtotal = 0;
    for (const item of items) {
      const lineTotal = Math.max(0, Number(item.price || 0)) * Math.max(0, Number(item.qty || 0));
      if (item.isCombo) comboPointSubtotal += lineTotal;
      else if (!extras.has(item.name) && !item.isFreeOffer && !item.isLoyaltyReward) regularPointSubtotal += lineTotal;
    }
    const pointsConfig = config.rewards;
    const basePoints = order.uid
      ? Math.floor(Math.max(0, regularPointSubtotal - Number(order.discountAmount || 0)) / pointsConfig.pointRateRegularRupees)
        + Math.floor(comboPointSubtotal / pointsConfig.pointRateComboRupees)
      : 0;
    const reward = order.claimedReward?.id ? (order.claimedReward.definition || pointsConfig.rewardById[order.claimedReward.id]) : null;
    const pointsToAward = (reward?.kind === "double-points"
      ? basePoints + Math.min(basePoints, Number(reward.maxBonusPoints || 0))
      : basePoints) + (reward?.kind === "bonus-points" ? Number(reward.points || 0) : 0);
    const update = {
      items, subtotal, eligibleSubtotal, total, amountPaid, balanceDue,
      paymentStatus: balanceDue === 0 ? "paid" : "pending",
      pointsToAward,
      updatedAt: FieldValue.serverTimestamp(),
      lastItemAdditionAt: FieldValue.serverTimestamp(),
      lastItemAdditionBy: staffUid
    };
    transaction.update(orderRef, update);
    const response = { orderId, orderNumber: String(order.orderNumber || ""), items, subtotal, eligibleSubtotal, total, amountPaid, balanceDue, paymentStatus: update.paymentStatus, pointsToAward };
    transaction.create(requestRef, { staffUid, orderId, addedItems: additions.pricedItems, addedSubtotal: additions.subtotal, previousTotal: oldTotal, newTotal: total, response, createdAt: FieldValue.serverTimestamp() });
    return response;
  });
});

exports.createWalkInOrder = onCall({ region: REGION }, async request => {
  const staffUid = await requireStaff(request);
  const data = request.data || {};
  const customerName = typeof data.customerName === "string" ? data.customerName.trim() : "Walk-in customer";
  const rawMobile = typeof data.mobile === "string" ? data.mobile.trim() : "";
  const mobile = rawMobile ? normalizeIndianMobile(rawMobile) : "";
  const paymentMethod = typeof data.paymentMethod === "string" ? data.paymentMethod : "";
  const paymentStatus = typeof data.paymentStatus === "string" ? data.paymentStatus : "";
  const requestId = typeof data.requestId === "string" ? data.requestId : "";
  if (customerName.length < 2 || customerName.length > 80) {
    throw new HttpsError("invalid-argument", "Enter a customer name (2 to 80 characters).");
  }
  if (rawMobile && !mobile) {
    throw new HttpsError("invalid-argument", "Enter a valid mobile number or leave it blank.");
  }
  if (!["Cash", "UPI"].includes(paymentMethod) || !["paid", "pending"].includes(paymentStatus)) {
    throw new HttpsError("invalid-argument", "Choose a valid payment method and payment status.");
  }
  if (!/^[a-zA-Z0-9_-]{16,80}$/.test(requestId)) {
    throw new HttpsError("invalid-argument", "Order reference is missing. Please retry.");
  }
  const businessConfig = await readBusinessConfig();
  const rewardConfig = businessConfig.rewards;
  const priceByName = buildPriceByName(businessConfig.menu, businessConfig.combos);
  const { pricedItems, subtotal, eligibleSubtotal, regularPointSubtotal, comboPointSubtotal } = validateAndPriceItems(data.items, businessConfig.menu, businessConfig.combos);
  let customerUid = null;
  if (mobile) {
    try {
      customerUid = (await getAuth().getUserByPhoneNumber(mobile)).uid;
    } catch (error) {
      if (error.code !== "auth/user-not-found") {
        console.error("Could not match walk-in phone to a customer account", error);
        throw new HttpsError("unavailable", "Could not verify the customer account. Please retry the order.");
      }
    }
  }
  const orderRef = db.collection("orders").doc();
  const requestRef = db.collection("orderRequests").doc(`staff_${staffUid}_${requestId}`);
  return db.runTransaction(async transaction => {
    const existing = await transaction.get(requestRef);
    if (existing.exists) return existing.data().response;
    const accountRef = customerUid ? db.collection("loyaltyAccounts").doc(customerUid) : null;
    const accountSnapshot = accountRef ? await transaction.get(accountRef) : null;
    const account = accountSnapshot?.exists ? accountSnapshot.data() : {};
    const balance = availableCravingPoints(account);
    const availableRewards = Array.isArray(account.availableRewards) ? account.availableRewards : [];
    const requestedPoints = Number(data.redeemPoints || 0);
    const loyaltyRewardTicketId = typeof data.loyaltyRewardId === "string" ? data.loyaltyRewardId : "";
    if (!Number.isSafeInteger(requestedPoints) || requestedPoints < 0 || requestedPoints > rewardConfig.maxRedeemPointsPerOrder || requestedPoints % 100 !== 0) {
      throw new HttpsError("invalid-argument", "Redeem Craving Points in 100-point steps, up to 1,000 per order.");
    }
    if ((requestedPoints || loyaltyRewardTicketId) && !customerUid) {
      throw new HttpsError("failed-precondition", "Enter the mobile number linked to the customer's website account to use loyalty benefits.");
    }
    if (requestedPoints && (requestedPoints > balance || loyaltyRewardTicketId)) {
      throw new HttpsError("failed-precondition", "Use Craving Points alone, and check the customer's balance.");
    }

    let claimedReward = null;
    let loyaltyReward = null;
    let discountAmount = 0;
    let deliveryReward = false;
    let pointsBonus = 0;
    let pointsMultiplier = 1;
    if (loyaltyRewardTicketId) {
      claimedReward = availableRewards.find(reward => reward.ticketId === loyaltyRewardTicketId || (!reward.ticketId && reward.id === loyaltyRewardTicketId));
      const isGameVoucher = ["craving-dash", "craving-runner"].includes(claimedReward?.source) && ["free-item", "percent-discount"].includes(claimedReward.kind);
      const isConfiguredPercentReward = claimedReward?.kind === "percent-discount" && (claimedReward.definition?.kind || rewardConfig.rewardById[claimedReward.id]?.kind) === "percent-discount";
      loyaltyReward = isGameVoucher
        ? { kind: claimedReward.kind, title: claimedReward.title, detail: claimedReward.detail, item: claimedReward.item, percent: Number(claimedReward.percent || 0), maxDiscount: Number(claimedReward.maxDiscount || 0), minimum: Number(claimedReward.minimum || 0) }
        : claimedReward ? (claimedReward.definition || rewardConfig.rewardById[claimedReward.id]) : null;
      if (!loyaltyReward || requestedPoints) throw new HttpsError("failed-precondition", "This reward is no longer available or cannot be combined with points.");
      const activeRewards = availableRewards.filter(reward => !reward.expiresAt || timestampMillis(reward.expiresAt) > Date.now());
      const orderContext = { rewardConfig, orderType: "counter", subtotal, eligibleSubtotal, comboPointSubtotal, pricedItems, priceByName };
      const oldestReward = activeRewards.filter(reward => rewardCanBeUsedForOrder(reward, orderContext)).sort((a, b) => timestampMillis(a.issuedAt) - timestampMillis(b.issuedAt))[0];
      if (!oldestReward || (oldestReward.ticketId || oldestReward.id) !== loyaltyRewardTicketId) {
        throw new HttpsError("failed-precondition", "Use the oldest available Royal Rewards benefit first.");
      }
      if (claimedReward.expiresAt && timestampMillis(claimedReward.expiresAt) <= Date.now()) {
        throw new HttpsError("failed-precondition", "This reward has expired. Choose another available reward.");
      }
      if (loyaltyReward.kind === "free-delivery") {
        throw new HttpsError("failed-precondition", "Free delivery rewards can be used on website delivery orders, not counter orders.");
      }
      const rewardSpend = rewardSpendSubtotal(loyaltyReward, eligibleSubtotal, comboPointSubtotal);
      if (rewardSpend < Number(loyaltyReward.minimum || 0)) {
        throw new HttpsError("failed-precondition", `Add ${Math.max(0, Number(loyaltyReward.minimum) - rewardSpend)} more to your eligible food subtotal to use this reward${loyaltyReward.includeCombosInMinimum ? ". Combos count." : ". Combos do not count."}`);
      }
      if (loyaltyReward.kind === "discount") discountAmount = Number(loyaltyReward.amount || 0);
      if (loyaltyReward.kind === "percent-discount") {
        const percent = Number(loyaltyReward.percent), cap = Number(loyaltyReward.maxDiscount || 0);
        if (!(isGameVoucher || isConfiguredPercentReward) || !Number.isSafeInteger(percent) || percent < 1 || percent > 100 || !Number.isSafeInteger(cap) || cap < (isConfiguredPercentReward ? 1 : 0) || cap > 10000) throw new HttpsError("failed-precondition", "This percentage reward is not valid.");
        discountAmount = Math.min(Math.floor(eligibleSubtotal * percent / 100), cap > 0 ? cap : eligibleSubtotal);
        if (discountAmount <= 0) throw new HttpsError("failed-precondition", "Add eligible regular menu items before using this percentage reward.");
      }
      if (loyaltyReward.kind === "bonus-points") pointsBonus = Number(loyaltyReward.points || 0);
      if (loyaltyReward.kind === "double-points") pointsMultiplier = 2;
      if (loyaltyReward.kind === "free-item") {
        const itemPrice = priceByName.get(loyaltyReward.item);
        if (!Number.isSafeInteger(itemPrice) || itemPrice <= 0) throw new HttpsError("failed-precondition", "This reward item is unavailable.");
        if (isGameVoucher && !gameRewardItemNames(businessConfig.menu, businessConfig.combos).includes(loyaltyReward.item)) throw new HttpsError("failed-precondition", "This game reward item is no longer eligible in the menu.");
        const isComboReward = (businessConfig.combos || []).some(combo => combo.name === loyaltyReward.item);
        pricedItems.push({ name: loyaltyReward.item, price: 0, qty: 1, isCombo: isComboReward, isFreeOffer: false, isLoyaltyReward: true, loyaltyRewardId: loyaltyRewardTicketId, lineTotal: 0 });
      }
      if (loyaltyReward.kind === "buy-get") {
        const boughtQuantity = pricedItems.filter(item => !item.isFreeOffer && !item.isLoyaltyReward && item.name === loyaltyReward.buyItem).reduce((sum, item) => sum + Number(item.qty || 0), 0);
        if (boughtQuantity < Number(loyaltyReward.buyQuantity)) throw new HttpsError("failed-precondition", `Add ${Number(loyaltyReward.buyQuantity) - boughtQuantity} more ${loyaltyReward.buyItem} to use this Buy & Get reward.`);
        const freeItemPrice = priceByName.get(loyaltyReward.getItem);
        if (!Number.isSafeInteger(freeItemPrice) || freeItemPrice <= 0) throw new HttpsError("failed-precondition", "The free reward item is no longer available in the menu.");
        const isComboReward = (businessConfig.combos || []).some(combo => combo.name === loyaltyReward.getItem);
        pricedItems.push({ name: loyaltyReward.getItem, price: 0, qty: Number(loyaltyReward.getQuantity), isCombo: isComboReward, isFreeOffer: false, isLoyaltyReward: true, loyaltyRewardId: loyaltyRewardTicketId, lineTotal: 0 });
      }
    }
    const pointsDiscount = requestedPoints / rewardConfig.pointsPerRedemptionRupees * 10;
    if (pointsDiscount > eligibleSubtotal) throw new HttpsError("failed-precondition", "Craving Points cannot reduce the eligible food subtotal below zero.");
    const totalDiscount = discountAmount + pointsDiscount;
    const total = Math.max(0, subtotal - totalDiscount);
    const regularSpentForPoints = Math.max(0, regularPointSubtotal - discountAmount - pointsDiscount);
    const basePoints = customerUid
      ? Math.floor(regularSpentForPoints / rewardConfig.pointRateRegularRupees) + Math.floor(comboPointSubtotal / rewardConfig.pointRateComboRupees)
      : 0;
    const pointsToAward = (pointsMultiplier === 2 ? basePoints + Math.min(basePoints, Number(loyaltyReward?.maxBonusPoints || 0)) : basePoints) + pointsBonus;
    const remainingRewards = loyaltyRewardTicketId
      ? availableRewards.filter(reward => reward.ticketId !== loyaltyRewardTicketId && !(!reward.ticketId && reward.id === loyaltyRewardTicketId))
      : availableRewards;

    const orderNumber = await reserveOrderNumber(transaction, "walk-in", "walk-in");
    const order = {
      orderNumber,
      uid: customerUid,
      customerName,
      mobile,
      address: "",
      landmark: "",
      area: "",
      paymentMethod,
      paymentStatus,
      amountPaid: paymentStatus === "paid" ? total : 0,
      balanceDue: paymentStatus === "paid" ? 0 : total,
      items: pricedItems,
      subtotal,
      eligibleSubtotal,
      comboPointSubtotal,
      discountAmount: totalDiscount,
      discountType: loyaltyReward?.kind || (requestedPoints ? "points" : "none"),
      deliveryCharge: 0,
      total,
      status: "new",
      source: "walk-in",
      orderType: "walk-in",
      createdBy: staffUid,
      pointsToAward,
      pointsRedeemed: requestedPoints,
      pointsDiscount,
      claimedRewardId: loyaltyRewardTicketId || null,
      claimedReward: loyaltyRewardTicketId ? { ticketId: loyaltyRewardTicketId, id: claimedReward.id, kind: loyaltyReward.kind, title: loyaltyReward.title, definition: loyaltyReward, expiresAt: claimedReward.expiresAt || null } : null,
      pointsStatus: customerUid ? "pending-delivery" : "not-applicable",
      createdAt: FieldValue.serverTimestamp()
    };
    transaction.create(orderRef, order);
    if (requestedPoints || loyaltyRewardTicketId) {
      transaction.set(accountRef, {
        uid: customerUid,
        ...(requestedPoints ? consumeCravingPoints(account, requestedPoints) : {}),
        availableRewards: remainingRewards,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }
    const amountPaid = paymentStatus === "paid" ? total : 0;
    const response = { orderId: orderRef.id, orderNumber, subtotal, discountAmount: totalDiscount, pointsDiscount, total, amountPaid, balanceDue: total - amountPaid, paymentStatus, pointsRedeemed: requestedPoints, loyaltyLinked: Boolean(customerUid), pointsToAward, benefitTitle: loyaltyReward?.title || (requestedPoints ? `${requestedPoints} Craving Points` : ""), items: pricedItems };
    transaction.create(requestRef, { orderId: orderRef.id, response, createdAt: FieldValue.serverTimestamp() });
    return response;
  });
});

// Keep the deployed trigger's stable name so a deploy updates the existing
// production trigger instead of creating a second points-awarding trigger.
exports.onOrderStatusChanged = onDocumentUpdated({ document: "orders/{orderId}", region: REGION }, async event => {
  const before = event.data?.before.data();
  const after = event.data?.after.data();
  if (!before || !after || !["website", "walk-in"].includes(after.source) || !after.uid) return;

  const accountRef = db.collection("loyaltyAccounts").doc(after.uid);
  const entryRef = accountRef.collection("entries").doc(event.params.orderId);
  const isLoyaltyComplete = order => order.source === "walk-in" || order.orderType === "pickup"
    ? ["completed", "delivered"].includes(String(order.status || "").toLowerCase())
    : String(order.status || "").toLowerCase() === "delivered";
  const becameDelivered = !isLoyaltyComplete(before) && isLoyaltyComplete(after);
  const becameCancelled = !["cancelled", "canceled"].includes(String(before.status || "").toLowerCase()) && ["cancelled", "canceled"].includes(String(after.status || "").toLowerCase());
  if (!becameDelivered && !becameCancelled) return;
  const rewardConfig = (await readBusinessConfig()).rewards;
  await db.runTransaction(async transaction => {
    const [orderSnapshot, entrySnapshot, accountSnapshot] = await Promise.all([
      transaction.get(event.data.after.ref), transaction.get(entryRef), transaction.get(accountRef)
    ]);
    if (!orderSnapshot.exists) return;
    const order = orderSnapshot.data();
    const account = accountSnapshot.exists ? accountSnapshot.data() : {};
    const points = Math.max(0, Number(order.pointsToAward || 0));
    if (becameDelivered) {
      if (entrySnapshot.exists) return;
      const completedOrders = Math.max(0, Number(account.completedOrders || 0)) + 1;
      // A milestone is earned only after its order completes; vouchers are then usable on a later order.
      const step = ((completedOrders - 1) % 30) + 1;
      const candidateMilestone = rewardConfig.journey.find(item => item.order === step && item.id);
      // The welcome burger is the first-order/order-1 burger benefit. Do not issue the
      // same free item again as a second ticket when that welcome order is completed.
      const sameAsWelcomeGift = order.welcomeUsed === true
        && candidateMilestone?.kind === "free-item"
        && candidateMilestone.item === rewardConfig.welcomeItem;
      const milestone = sameAsWelcomeGift
        ? null
        : candidateMilestone?.kind === "bonus-points" && rewardSpendSubtotal(candidateMilestone, order.eligibleSubtotal, order.comboPointSubtotal) < Number(candidateMilestone.minimum || 0) ? null : candidateMilestone;
      const availableRewards = Array.isArray(account.availableRewards) ? [...account.availableRewards] : [];
      const milestonePoints = milestone?.kind === "bonus-points" ? Number(milestone.points || 0) : 0;
      if (milestone && milestone.kind !== "bonus-points") {
        availableRewards.push({
          ticketId: `${event.params.orderId}-${milestone.id}`,
          id: milestone.id,
          order: milestone.order,
          title: milestone.title,
          detail: milestone.detail,
          definition: milestone,
          expiresAt: ["free-item", "buy-get"].includes(milestone.kind) ? new Date(Date.now() + rewardConfig.freeItemExpiryDays * 86400000) : null,
          issuedAt: new Date()
        });
      }
      const currentPoints = Math.max(0, Number(account.points || 0));
      const pointsAwarded = points + milestonePoints;
      transaction.set(entryRef, { orderId: event.params.orderId, points: pointsAwarded, orderPoints: points, milestonePoints, milestoneId: milestone?.id || null, amount: Number(order.subtotal || 0), reason: "delivered-order", createdAt: FieldValue.serverTimestamp() });
      transaction.set(accountRef, {
        uid: order.uid,
        points: currentPoints + pointsAwarded,
        totalEarned: Math.max(0, Number(account.totalEarned || 0)) + pointsAwarded,
        totalRedeemed: Math.max(0, Number(account.totalRedeemed || 0)) + Number(order.pointsRedeemed || 0),
        completedOrders,
        availableRewards,
        ...(order.welcomeUsed ? { welcomeCompleted: true, welcomeReservationId: FieldValue.delete() } : {}),
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      transaction.update(event.data.after.ref, { pointsStatus: "awarded", pointsAwarded, milestoneReward: milestone ? { id: milestone.id || null, title: milestone.title, kind: milestone.kind } : null, rewardsJourneyOrder: completedOrders });
      return;
    }
    if (order.loyaltyReversed) return;
    const availableRewards = Array.isArray(account.availableRewards) ? [...account.availableRewards] : [];
    if (order.claimedRewardId && order.claimedReward && !availableRewards.some(item => item.ticketId === order.claimedRewardId)) {
      const definition = order.claimedReward.definition || rewardConfig.rewardById[order.claimedReward.id];
      const expired = order.claimedReward.expiresAt && timestampMillis(order.claimedReward.expiresAt) <= Date.now();
      if (definition && !expired) availableRewards.push({ ...order.claimedReward, order: definition.order, detail: definition.detail, expiresAt: order.claimedReward.expiresAt || null });
    }
    transaction.set(accountRef, {
      uid: order.uid,
      points: Math.max(0, Number(account.points || 0)) + Number(order.pointsRedeemed || 0),
      availableRewards,
      ...(order.welcomeUsed ? { welcomeReservationId: FieldValue.delete() } : {}),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.update(event.data.after.ref, { loyaltyReversed: true });
  });
});
