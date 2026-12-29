const publicApi = require("./public-api");

const STORAGE_KEYS = {
  "draw-card": "petpaint.draw.session-id",
  "fridge-magnet": "petpaint.fridge.session-id",
  latestManualOrder: "petpaint.fridge.latest-order"
};
const ORDER_CACHE_KEY_PREFIX = "petpaint.orders.cache.";

function getSessionStorageKey(experienceType) {
  return STORAGE_KEYS[experienceType] || STORAGE_KEYS["draw-card"];
}

function saveSessionId(experienceType, sessionId) {
  try {
    wx.setStorageSync(getSessionStorageKey(experienceType), String(sessionId || ""));
  } catch (error) {}
}

function readSessionId(experienceType) {
  try {
    return wx.getStorageSync(getSessionStorageKey(experienceType)) || "";
  } catch (error) {
    return "";
  }
}

function clearSessionId(experienceType) {
  try {
    wx.removeStorageSync(getSessionStorageKey(experienceType));
  } catch (error) {}
}

function apiBaseForExperience(experienceType) {
  return experienceType === "fridge-magnet" ? "/api/fridge-magnet" : "/api/draw-card";
}

function fetchVisitorState() {
  return publicApi.request({ path: "/api/visitor-state" });
}

function ensureMiniProgramLogin(inviteToken) {
  return publicApi.ensureMiniProgramLogin(inviteToken);
}

function createReferralLink() {
  return publicApi.createReferralLink("draw-card");
}

function fetchDrawCardStyles() {
  return publicApi.request({ path: "/api/public/draw-card-styles" }).then(function (payload) {
    return (payload.styles || []).map(normalizeStyle);
  });
}

const STYLE_PUBLICATION_TAGS = ["推荐", "儿童", "宠物", "旅行", "日常", "幽默"];

function normalizeStylePublication(item) {
  var width = Number(item && item.effectGridWidth || 0);
  var height = Number(item && item.effectGridHeight || 0);
  return {
    publicationId: String(item && (item.publicationId || item.id) || ""),
    styleId: String(item && item.styleId || ""),
    styleName: String(item && (item.styleName || item.name) || "未命名风格"),
    tags: Array.isArray(item && item.tags) ? item.tags.map(String) : [],
    effectImageUrl: publicApi.toAbsoluteUrl(item && (item.effectImageUrl || item.effectGridImageUrl) || ""),
    effectGridImageUrl: publicApi.toAbsoluteUrl(item && (item.effectGridImageUrl || item.effectImageUrl) || ""),
    effectGridWidth: width > 0 ? width : 0,
    effectGridHeight: height > 0 ? height : 0,
    aspectRatio: width > 0 && height > 0 ? width + " / " + height : "427 / 640",
    referenceImageUrl: publicApi.toAbsoluteUrl(item && (item.referenceThumbnailUrl || item.referenceImageUrl) || ""),
    updatedAt: String(item && item.updatedAt || "")
  };
}

function fetchStylePublications(tag) {
  var selectedTag = String(tag || "").trim();
  var query = selectedTag ? "?tag=" + encodeURIComponent(selectedTag) : "";
  return publicApi.request({ path: "/api/style-publications" + query }).then(function (payload) {
    var tags = payload && Array.isArray(payload.tags) && payload.tags.length
      ? payload.tags.map(String)
      : STYLE_PUBLICATION_TAGS.slice();
    var items = payload && Array.isArray(payload.items) ? payload.items : [];
    return {
      tags: tags,
      items: items.map(normalizeStylePublication).filter(function (item) {
        return Boolean(item.effectImageUrl);
      })
    };
  });
}

function createSession(experienceType, options) {
  var nextOptions = options || {};
  var formData = {
    clientPlatform: "miniprogram"
  };
  var uploadMetrics = nextOptions.uploadMetrics || {};

  if (experienceType === "draw-card") {
    if (nextOptions.blindBox) {
      formData.blindBox = "1";
      formData.drawCount = String(nextOptions.drawCount || 5);
      var blindBoxPreference = String(nextOptions.blindBoxPreference || "").trim().slice(0, 60);
      if (blindBoxPreference) formData.blindBoxPreference = blindBoxPreference;
    } else if (nextOptions.selectedStyleIds && nextOptions.selectedStyleIds.length) {
      formData.selectedStyleIds = JSON.stringify(nextOptions.selectedStyleIds);
    } else {
      formData.drawCount = String(nextOptions.drawCount || 2);
      formData.subjectType = String(nextOptions.subjectType || "");
    }
  }

  if (uploadMetrics.originalBytes) formData.clientOriginalFileBytes = String(uploadMetrics.originalBytes);
  if (uploadMetrics.uploadedBytes) formData.clientUploadedFileBytes = String(uploadMetrics.uploadedBytes);
  if (uploadMetrics.originalWidth) formData.clientOriginalWidth = String(uploadMetrics.originalWidth);
  if (uploadMetrics.originalHeight) formData.clientOriginalHeight = String(uploadMetrics.originalHeight);
  if (uploadMetrics.uploadedWidth) formData.clientUploadedWidth = String(uploadMetrics.uploadedWidth);
  if (uploadMetrics.uploadedHeight) formData.clientUploadedHeight = String(uploadMetrics.uploadedHeight);
  if (uploadMetrics.wasCompressed !== undefined) formData.clientWasCompressed = uploadMetrics.wasCompressed ? "1" : "0";

  return publicApi.uploadFile({
    path: apiBaseForExperience(experienceType) + "/sessions",
    filePath: nextOptions.filePath,
    name: "image",
    header: {
      "x-draw-trace-id": publicApi.createTraceId(experienceType),
      "x-client-platform": "miniprogram"
    },
    formData: formData
  }).then(function (session) {
    if (session && session.sessionId) {
      saveSessionId(experienceType, session.sessionId);
    }
    return normalizeSession(session);
  });
}

function fetchSession(experienceType, sessionId) {
  return publicApi.request({
    path: apiBaseForExperience(experienceType) + "/sessions/" + encodeURIComponent(sessionId)
  }).then(normalizeSession);
}

function fetchLatestSession(experienceType) {
  return publicApi.request({
    path: apiBaseForExperience(experienceType) + "/sessions/latest"
  }).then(function (session) {
    if (session && session.sessionId) {
      saveSessionId(experienceType, session.sessionId);
    }
    return normalizeSession(session);
  });
}

function fetchClipItems(experienceType) {
  return publicApi.request({
    path: "/api/public/clip-items?experience=" + encodeURIComponent(experienceType)
  }).then(function (payload) {
    return (payload.items || []).map(normalizeClipItem);
  });
}

function fetchRecentTasks(experienceType) {
  return publicApi.request({
    path: apiBaseForExperience(experienceType) + "/sessions/recent"
  }).then(function (payload) {
    return (payload && Array.isArray(payload.tasks) ? payload.tasks : []).map(normalizeRecentTask);
  });
}

function downloadClipOriginal(jobId) {
  return publicApi.downloadFile("/api/public/clip-items/" + encodeURIComponent(jobId) + "/download-original");
}

function likeJob(jobId) {
  return publicApi.request({
    path: "/api/image-jobs/" + encodeURIComponent(jobId) + "/like",
    method: "POST"
  });
}

function unlikeJob(jobId) {
  return publicApi.request({
    path: "/api/image-jobs/" + encodeURIComponent(jobId) + "/unlike",
    method: "POST"
  });
}

function redeemInviteCode(code) {
  return publicApi.request({
    path: "/api/redemption-codes/redeem",
    method: "POST",
    header: {
      "Content-Type": "application/json"
    },
    data: {
      code: String(code || "").trim()
    }
  });
}

function fetchOrderConfig() {
  return publicApi.request({ path: "/api/orders/config" });
}

function createOrder(payload) {
  return publicApi.request({
    path: "/api/orders",
    method: "POST",
    header: {
      "Content-Type": "application/json"
    },
    data: payload
  }).then(function (created) {
    if (created && created.order) saveLatestManualOrder(created.order);
    return created;
  });
}

function payOrder(orderId) {
  return publicApi.request({
    path: "/api/orders/" + encodeURIComponent(orderId) + "/pay",
    method: "POST",
    header: {
      "Content-Type": "application/json"
    },
    data: {}
  });
}

function createCoinPurchase(coinCount) {
  return publicApi.request({
    path: "/api/coin-purchases",
    method: "POST",
    header: {
      "Content-Type": "application/json"
    },
    data: { coinCount: Number(coinCount || 0) }
  });
}

function payCoinPurchase(purchaseId) {
  return publicApi.request({
    path: "/api/coin-purchases/" + encodeURIComponent(purchaseId) + "/pay",
    method: "POST",
    header: {
      "Content-Type": "application/json"
    },
    data: {}
  });
}

function deleteCoinPurchase(purchaseId) {
  return publicApi.request({
    path: "/api/coin-purchases/" + encodeURIComponent(purchaseId),
    method: "DELETE"
  });
}

function fetchMyOrders(scope) {
  var query = String(scope || "").trim();
  return publicApi.request({ path: "/api/my/orders" + (query ? "?scope=" + encodeURIComponent(query) : "") });
}

function fetchCoinPurchases() {
  return publicApi.request({ path: "/api/coin-purchases" });
}

function getOrdersCacheStorageKey() {
  var accountId = String(publicApi.getAccountCacheKey() || "").trim();
  return accountId ? ORDER_CACHE_KEY_PREFIX + accountId : "";
}

function readOrdersCache() {
  var cacheKey = getOrdersCacheStorageKey();
  if (!cacheKey) return null;
  try {
    var cached = wx.getStorageSync(cacheKey);
    if (!cached || !Array.isArray(cached.orders) || !Array.isArray(cached.purchases)) return null;
    return cached;
  } catch (error) {
    return null;
  }
}

function saveOrdersCache(cached) {
  var cacheKey = getOrdersCacheStorageKey();
  if (!cacheKey) return;
  try {
    wx.setStorageSync(cacheKey, cached);
  } catch (error) {}
}

function prefetchOrdersCache() {
  var cached = readOrdersCache() || {
    orders: [],
    purchases: [],
    orderConfig: null,
    cachedAt: 0
  };

  return Promise.all([
    fetchMyOrders("fridge").then(function (payload) {
      cached.orders = payload && payload.orders || [];
      cached.orderConfig = payload && payload.config || null;
      cached.cachedAt = Date.now();
      saveOrdersCache(cached);
      return payload;
    }).catch(function () { return null; }),
    fetchCoinPurchases().then(function (payload) {
      cached.purchases = payload && payload.purchases || [];
      cached.cachedAt = Date.now();
      saveOrdersCache(cached);
      return payload;
    }).catch(function () { return null; })
  ]);
}

function loginWithEmail(email, password) {
  return publicApi.loginWithEmail(email, password);
}

function registerWithEmail(payload) {
  return publicApi.registerWithEmail(payload);
}

function requestEmailCode(email, purpose) {
  return publicApi.requestEmailCode(email, purpose);
}

function resetPasswordWithEmail(payload) {
  return publicApi.resetPasswordWithEmail(payload);
}

function logout() {
  return publicApi.logout();
}

function initializeGuestAccount() {
  return publicApi.initializeGuestAccount();
}

function loginWithMiniProgram(inviteToken) {
  return publicApi.loginWithMiniProgram(inviteToken);
}

function updateMiniProgramProfile(nickname, avatarFilePath, avatarMode) {
  return publicApi.updateMiniProgramProfile(nickname, avatarFilePath, avatarMode);
}

function fetchOrder(orderId, token) {
  var query = token ? "?token=" + encodeURIComponent(token) : "";
  return publicApi.request({
    path: "/api/orders/" + encodeURIComponent(orderId) + query
  });
}

function deleteOrder(orderId, token) {
  var query = token ? "?token=" + encodeURIComponent(token) : "";
  return publicApi.request({
    path: "/api/orders/" + encodeURIComponent(orderId) + query,
    method: "DELETE"
  });
}

function saveLatestManualOrder(order) {
  if (!order || !order.id) return;
  try {
    wx.setStorageSync(STORAGE_KEYS.latestManualOrder, {
      orderId: order.id,
      publicToken: order.publicToken || "",
      orderNo: order.orderNo || "",
      expiresAt: order.expiresAt || "",
      orderStatus: order.orderStatus || ""
    });
  } catch (error) {}
}

function readLatestManualOrder() {
  try {
    return wx.getStorageSync(STORAGE_KEYS.latestManualOrder) || null;
  } catch (error) {
    return null;
  }
}

function normalizeStyle(style) {
  return {
    id: String(style && style.id || ""),
    title: String(style && (style.title || style.name) || "未命名风格"),
    name: String(style && (style.name || style.title) || "未命名风格"),
    tags: Array.isArray(style && style.tags) ? style.tags : [],
    subjectType: String(style && style.subjectType || "both"),
    image: publicApi.toAbsoluteUrl(style && (style.galleryImage || style.image) || "")
  };
}

function normalizeSession(session) {
  var items = Array.isArray(session && session.items) ? session.items : [];
  var results = Array.isArray(session && session.results) ? session.results : [];

  return {
    sessionId: String(session && session.sessionId || ""),
    experienceType: String(session && session.experienceType || ""),
    status: String(session && session.status || ""),
    message: String(session && session.message || ""),
    failedReason: String(session && session.failedReason || ""),
    charged: Boolean(session && session.charged),
    requestedDrawCount: Number(session && session.requestedDrawCount || 0),
    requestedSubjectType: String(session && session.requestedSubjectType || ""),
    torn: Boolean(session && (session.torn || session.tornAt)),
    tornAt: session && session.tornAt || null,
    blindBox: Boolean(session && session.blindBox),
    blindBoxPreference: String(session && session.blindBoxPreference || ""),
    createdAt: session && session.createdAt || null,
    updatedAt: session && session.updatedAt || null,
    completedAt: session && session.completedAt || null,
    summary: session && session.summary || {},
    items: items.map(normalizeSessionItem),
    results: results.map(normalizeResult)
  };
}

function normalizeSessionItem(item) {
  var result = item && item.result ? normalizeResult(Object.assign({}, item.result, {
    jobId: item.jobId,
    styleId: item.styleId,
    styleName: item.styleName,
    order: item.order
  })) : null;

  return {
    order: Number(item && item.order || 0),
    jobId: String(item && item.jobId || ""),
    styleId: String(item && item.styleId || ""),
    styleName: String(item && item.styleName || ""),
    status: String(item && item.status || "queued"),
    errorMessage: String(item && item.errorMessage || ""),
    result: result
  };
}

function normalizeResult(result) {
  return {
    order: Number(result && result.order || 0),
    jobId: String(result && result.jobId || ""),
    styleId: String(result && result.styleId || ""),
    styleName: String(result && result.styleName || ""),
    imageUrl: publicApi.toAbsoluteUrl(result && (result.imageUrl || result.previewUrl || result.thumbnailUrl) || ""),
    thumbnailUrl: publicApi.toAbsoluteUrl(result && (result.thumbnailUrl || result.previewUrl || result.imageUrl) || ""),
    originalImageUrl: publicApi.toAbsoluteUrl(result && result.originalImageUrl || ""),
    previewUrl: publicApi.toAbsoluteUrl(result && (result.previewUrl || result.imageUrl || result.thumbnailUrl) || ""),
    cardPreviewUrl: publicApi.toAbsoluteUrl(result && result.cardPreviewUrl || ""),
    isLiked: Boolean(result && result.isLiked),
    likedAt: result && result.likedAt || null
  };
}

function normalizeClipItem(item) {
  return {
    jobId: String(item && item.jobId || ""),
    experienceType: String(item && item.experienceType || ""),
    styleId: String(item && item.styleId || ""),
    styleName: String(item && item.styleName || ""),
    imageUrl: publicApi.toAbsoluteUrl(item && (item.imageUrl || item.thumbnailUrl) || ""),
    thumbnailUrl: publicApi.toAbsoluteUrl(item && (item.thumbnailUrl || item.imageUrl) || ""),
    isLiked: Boolean(item && item.isLiked),
    originalRedeemed: Boolean(item && item.originalRedeemed),
    likedAt: item && item.likedAt || null
  };
}

function normalizeRecentTask(task) {
  var result = task && task.result ? normalizeResult(Object.assign({}, task.result, {
    jobId: task.jobId,
    styleId: task.styleId,
    styleName: task.styleName,
    order: task.order
  })) : null;

  return {
    sessionId: String(task && task.sessionId || ""),
    blindBox: Boolean(task && task.blindBox),
    torn: Boolean(task && task.torn),
    order: Number(task && task.order || 0),
    jobId: String(task && task.jobId || ""),
    styleId: String(task && task.styleId || ""),
    styleName: String(task && task.styleName || ""),
    status: String(task && task.status || "queued"),
    errorMessage: String(task && task.errorMessage || ""),
    result: result,
    createdAt: String(task && task.createdAt || ""),
    updatedAt: String(task && task.updatedAt || "")
  };
}

function markSessionTorn(sessionId) {
  return publicApi.request({
    path: "/api/draw-card/sessions/" + encodeURIComponent(sessionId) + "/torn",
    method: "POST",
    header: { "Content-Type": "application/json" },
    data: {}
  });
}

function createDrawImageShare(jobId) {
  return publicApi.request({
    path: "/api/public/clip-items/" + encodeURIComponent(jobId) + "/share",
    method: "POST",
    header: { "Content-Type": "application/json" },
    data: {}
  });
}

function deleteDrawImageShare(jobId) {
  return publicApi.request({
    path: "/api/public/clip-items/" + encodeURIComponent(jobId) + "/share",
    method: "DELETE"
  });
}

function fetchStyleQr(styleId) {
  return publicApi.request({
    path: "/api/public/style-qr?styleId=" + encodeURIComponent(String(styleId || "").trim())
  });
}

function unlockDrawOriginal(sessionId, jobId) {
  return publicApi.request({
    path: "/api/draw-originals/unlock",
    method: "POST",
    header: {
      "Content-Type": "application/json",
      "x-client-platform": "miniprogram"
    },
    data: {
      sessionId: String(sessionId || ""),
      jobId: String(jobId || "")
    }
  });
}

function fetchDrawOriginalUnlockStatus(intentId) {
  return publicApi.request({
    path: "/api/draw-originals/unlock/" + encodeURIComponent(intentId)
  });
}

function downloadDrawOriginalImage(jobId) {
  return publicApi.downloadFile("/api/draw-originals/" + encodeURIComponent(jobId) + "/image?t=" + Date.now());
}

function isTerminalStatus(status) {
  return ["succeeded", "partial", "failed", "cancelled"].indexOf(String(status || "")) !== -1;
}

module.exports = {
  clearSessionId: clearSessionId,
  createCoinPurchase: createCoinPurchase,
  createDrawImageShare: createDrawImageShare,
  createOrder: createOrder,
  createReferralLink: createReferralLink,
  createSession: createSession,
  deleteCoinPurchase: deleteCoinPurchase,
  deleteDrawImageShare: deleteDrawImageShare,
  deleteOrder: deleteOrder,
  downloadClipOriginal: downloadClipOriginal,
  downloadDrawOriginalImage: downloadDrawOriginalImage,
  ensureMiniProgramLogin: ensureMiniProgramLogin,
  fetchClipItems: fetchClipItems,
  fetchDrawOriginalUnlockStatus: fetchDrawOriginalUnlockStatus,
  fetchStyleQr: fetchStyleQr,
  markSessionTorn: markSessionTorn,
  unlockDrawOriginal: unlockDrawOriginal,
  fetchCoinPurchases: fetchCoinPurchases,
  fetchDrawCardStyles: fetchDrawCardStyles,
  fetchLatestSession: fetchLatestSession,
  fetchMyOrders: fetchMyOrders,
  fetchOrder: fetchOrder,
  fetchOrderConfig: fetchOrderConfig,
  fetchRecentTasks: fetchRecentTasks,
  fetchSession: fetchSession,
  fetchStylePublications: fetchStylePublications,
  fetchVisitorState: fetchVisitorState,
  isTerminalStatus: isTerminalStatus,
  initializeGuestAccount: initializeGuestAccount,
  likeJob: likeJob,
  loginWithEmail: loginWithEmail,
  loginWithMiniProgram: loginWithMiniProgram,
  logout: logout,
  payCoinPurchase: payCoinPurchase,
  payOrder: payOrder,
  prefetchOrdersCache: prefetchOrdersCache,
  readOrdersCache: readOrdersCache,
  readLatestManualOrder: readLatestManualOrder,
  readSessionId: readSessionId,
  redeemInviteCode: redeemInviteCode,
  registerWithEmail: registerWithEmail,
  requestEmailCode: requestEmailCode,
  resetPasswordWithEmail: resetPasswordWithEmail,
  saveSessionId: saveSessionId,
  saveOrdersCache: saveOrdersCache,
  updateMiniProgramProfile: updateMiniProgramProfile,
  unlikeJob: unlikeJob
};
