const publicExperience = require("../../utils/public-experience");
const publicApi = require("../../utils/public-api");

const LUCKY_DRAW_STYLE_COUNT = 5;
const LUCKY_DRAW_HISTORY_LIMIT = 12;
const LUCKY_DRAW_HISTORY_MAX = 200;
const LUCKY_SESSION_ID_STORAGE_KEY = "petpaint.lucky.session-id";
const LUCKY_TORN_IDS_STORAGE_KEY = "petpaint.lucky.torn-ids";
const PACK_SKINS = [
  { name: "Azure", color: "#1a6bff" },
  { name: "Cinder", color: "#e03d2f" },
  { name: "Violet", color: "#6b2ef0" },
  { name: "Moss", color: "#1a9a5c" },
  { name: "Ink", color: "#1c1f2e" },
  { name: "Punch", color: "#e83d7a" }
];

function buildDeckCardStyles(position, count, expanded) {
  const styles = [];
  const total = Math.max(0, Number(count || 0));
  const center = Number(position || 0);
  for (let index = 0; index < total; index += 1) {
    const offset = index - center;
    const abs = Math.min(Math.abs(offset), 4);
    const x = offset * 112;
    const lift = expanded ? Math.max(0, 1 - Math.abs(offset)) * 12 : 0;
    const y = Math.min(abs, 2) * 16 - lift;
    const rotateY = -offset * 19;
    const rotateZ = offset * 2.2;
    const baseScale = 1 - Math.min(abs, 3) * 0.15;
    const boost = expanded ? Math.max(0, 1 - Math.abs(offset)) * 0.13 : 0;
    const scale = Math.max(0.5, baseScale * (1 + boost));
    const translateZ = -Math.min(abs, 2) * 40;
    const opacity = abs > 2 ? Math.max(0.35, 1 - (abs - 2) * 0.3) : 1;
    const zIndex = Math.round(100 - abs * 10);
    styles.push(
      "transform: translate3d(" + x.toFixed(2) + "rpx, " + y.toFixed(2) + "rpx, " + translateZ + "rpx) " +
      "rotateY(" + rotateY.toFixed(2) + "deg) rotateZ(" + rotateZ.toFixed(2) + "deg) scale(" + scale.toFixed(3) + "); " +
      "z-index: " + zIndex + "; opacity: " + opacity.toFixed(2) + ";"
    );
  }
  return styles;
}

function readStorage(key, fallback) {
  try {
    const value = wx.getStorageSync(key);
    return value === "" || value === undefined || value === null ? fallback : value;
  } catch (error) {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    wx.setStorageSync(key, value);
  } catch (error) {}
}

function getPackSkin(seed) {
  const text = String(seed || "lucky-draw");
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return PACK_SKINS[(hash >>> 0) % PACK_SKINS.length];
}

function readTornIds() {
  const stored = readStorage(LUCKY_TORN_IDS_STORAGE_KEY, []);
  return Array.isArray(stored) ? stored.map(String) : [];
}

function saveTornIds(ids) {
  writeStorage(LUCKY_TORN_IDS_STORAGE_KEY, Array.isArray(ids) ? ids : []);
}

function readLatestSessionId() {
  return String(readStorage(LUCKY_SESSION_ID_STORAGE_KEY, "") || "");
}

function saveLatestSessionId(id) {
  writeStorage(LUCKY_SESSION_ID_STORAGE_KEY, String(id || ""));
}

function classifySessionPayload(payload) {
  const items = Array.isArray(payload && payload.items) ? payload.items : [];
  const expectedCount = Math.min(
    LUCKY_DRAW_STYLE_COUNT,
    Math.max(1, Number(payload && payload.requestedDrawCount) || LUCKY_DRAW_STYLE_COUNT)
  );
  const succeededItems = items.filter(function (item) {
    const result = item && item.result;
    return item && item.status === "succeeded" && result && (result.cardPreviewUrl || result.previewUrl || result.imageUrl || result.thumbnailUrl);
  });
  if (items.length >= expectedCount && succeededItems.length >= expectedCount) {
    const cards = succeededItems
      .slice()
      .sort(function (left, right) {
        return Number(left.order || 0) - Number(right.order || 0);
      })
      .slice(0, expectedCount)
      .map(function (item, index) {
        const result = item.result || {};
        return {
          name: item.styleName || ("风格 " + (index + 1)),
          jobId: String(item.jobId || ""),
          styleId: String(item.styleId || ""),
          imageUrl: result.cardPreviewUrl || result.previewUrl || result.imageUrl || result.thumbnailUrl || ""
        };
      });
    return {
      status: "ready",
      payload: payload,
      cards: cards,
      torn: Boolean(payload && (payload.torn || payload.tornAt))
    };
  }
  const status = String(payload && payload.status || "");
  const hasPending = items.some(function (item) {
    return ["queued", "running"].indexOf(String(item && item.status || "")) !== -1;
  });
  if (!hasPending && ["failed", "partial"].indexOf(status) !== -1) {
    return { status: "failed", payload: payload, cards: [] };
  }
  return { status: "pending", payload: payload, cards: [] };
}

function statusLabelFor(pack) {
  if (pack.status === "ready") return pack.torn ? "已撕开" : "待撕开";
  if (pack.status === "failed") return "生成失败";
  if (pack.torn) return "已撕开";
  if (pack.status === "idle") return "历史记录";
  if (pack.status === "loading") return "加载中…";
  return "生成中";
}

function buildPackViews(packs, activeKey, tornIds) {
  const ordered = packs.map(function (pack, index) {
    const torn = Boolean(pack.torn || (pack.id && tornIds.indexOf(pack.id) !== -1));
    const skin = getPackSkin(pack.id || pack.key);
    const view = Object.assign({}, pack, {
      index: index + 1,
      active: pack.key === activeKey,
      torn: torn,
      statusLabel: statusLabelFor(Object.assign({}, pack, { torn: torn })),
      skinColor: skin.color,
      skinName: skin.name,
      thumbUrl: torn ? ((pack.cards && pack.cards.length && pack.cards[0].imageUrl) || pack.coverUrl || "") : ""
    });
    return view;
  });
  const packList = ordered.slice().reverse();
  const activePack = ordered.filter(function (pack) { return pack.active; })[0] || null;
  return { packList: packList, activePack: activePack };
}

function requestMiniProgramPayment(payment) {
  if (!payment || payment.status === "already_paid") return Promise.resolve();
  if (payment.channel === "manual_collection") {
    return Promise.reject(new Error("当前订单需等待人工确认收款。"));
  }
  const jsapi = payment.jsapi || {};
  if (payment.channel !== "wechat_jsapi" || !jsapi.timeStamp || !jsapi.nonceStr || !jsapi.package || !jsapi.paySign) {
    return Promise.reject(new Error("微信支付参数准备失败，请稍后重试。"));
  }
  return new Promise(function (resolve, reject) {
    wx.requestPayment({
      timeStamp: String(jsapi.timeStamp),
      nonceStr: String(jsapi.nonceStr),
      package: String(jsapi.package),
      signType: String(jsapi.signType || "RSA"),
      paySign: String(jsapi.paySign),
      success: resolve,
      fail: function (error) {
        if (String(error && error.errMsg || "").indexOf("cancel") !== -1) {
          reject(new Error("已取消支付。"));
          return;
        }
        reject(new Error("微信支付未完成，请稍后再试。"));
      }
    });
  });
}

function saveImageToAlbum(filePath) {
  if (!filePath || !wx.saveImageToPhotosAlbum) {
    return Promise.reject(new Error("当前微信版本不支持保存到相册。"));
  }
  return new Promise(function (resolve, reject) {
    wx.saveImageToPhotosAlbum({
      filePath: filePath,
      success: resolve,
      fail: function (error) {
        const message = String(error && error.errMsg || "");
        if (message.indexOf("auth deny") !== -1 || message.indexOf("authorize no response") !== -1 || message.indexOf("fail auth") !== -1) {
          reject(new Error("请在微信设置里允许保存到相册后重试。"));
          return;
        }
        reject(new Error(message || "保存原图失败，请稍后再试。"));
      }
    });
  });
}

Page({
  data: {
    isLoading: true,
    visitorState: null,
    showAuthModal: false,
    authBusy: false,
    authError: "",
    packs: [],
    packList: [],
    activeKey: "",
    activePack: null,
    tornIds: [],
    historyExpanded: false,
    historyLoading: false,
    historyError: "",
    composerOpen: false,
    referenceFilePath: "",
    referencePreviewUrl: "",
    preference: "",
    isSubmitting: false,
    error: "",
    selectedCardIndex: -1,
    selectedCard: null,
    deckCardStyles: [],
    isDeckDragging: false,
    packPulling: false,
    tearProgress: 0,
    tearDirection: 1,
    packTearing: false,
    packHint: "点击或横向滑动撕开",
    cardUnlock: null,
    cardActionNotice: null
  },

  onLoad: function () {
    this.packPollTimers = {};
    this.packPollInFlight = {};
    this.recoveryTimers = [];
    this.unlockPollTimer = null;
    this.unlockPollDeadline = 0;
    this.autoLoadedKeys = {};
    this.pendingAfterAuth = false;
    this.tornIds = readTornIds();
    const storedSessionId = readLatestSessionId();
    const initialPacks = storedSessionId
      ? [{ id: storedSessionId, key: storedSessionId, status: "idle", payload: null, cards: [], torn: this.tornIds.indexOf(storedSessionId) !== -1 }]
      : [];
    this.packs = initialPacks;
    this.activeKey = storedSessionId || "";
    this.setData(Object.assign({
      packs: initialPacks,
      activeKey: this.activeKey,
      tornIds: this.tornIds,
      composerOpen: initialPacks.length === 0
    }, buildPackViews(initialPacks, this.activeKey, this.tornIds)));
    this.initializePage();
  },

  onShow: function () {
    if (!this.data.isLoading) {
      this.refreshVisitorState();
    }
  },

  onUnload: function () {
    this.clearPackPollTimers();
    this.clearRecoveryTimers();
    this.clearUnlockPollTimer();
    this.clearTearTimer();
  },

  clearTearTimer: function () {
    if (this.tearTimer) {
      clearTimeout(this.tearTimer);
      this.tearTimer = null;
    }
  },

  initializePage: function () {
    const self = this;
    publicExperience.ensureMiniProgramLogin("").then(function () {
      return self.refreshVisitorState();
    }).then(function () {
      return self.syncRecentSessions({ activateLatest: true });
    }).then(function () {
      const activePack = self.findActivePack();
      if (activePack && activePack.status === "idle") {
        self.loadPack(self.activeKey);
      }
      if (!self.packs.length) self.setData({ composerOpen: true });
    }).catch(function () {
      // 未登录时保留本地历史展示。
    }).finally(function () {
      self.setData({ isLoading: false });
    });
  },

  refreshVisitorState: function () {
    const self = this;
    return publicExperience.fetchVisitorState().then(function (visitorState) {
      const authenticated = Boolean(visitorState && visitorState.authenticated);
      self.setData({
        visitorState: visitorState,
        showAuthModal: authenticated ? false : self.data.showAuthModal
      });
      return visitorState;
    }).catch(function () {
      return null;
    });
  },

  findActivePack: function () {
    const self = this;
    return (this.packs || []).filter(function (pack) {
      return pack.key === self.activeKey;
    })[0] || null;
  },

  applyPacks: function (packs, activeKey, extraPatch) {
    const prevKey = this.activeKey;
    const nextKey = activeKey === undefined ? this.activeKey : activeKey;
    this.packs = packs;
    this.activeKey = nextKey;
    const views = buildPackViews(packs, nextKey, this.tornIds);
    const patch = Object.assign({
      packs: packs,
      activeKey: nextKey,
      tornIds: this.tornIds
    }, views, extraPatch || {});
    if (nextKey !== prevKey) {
      this.packDrag = null;
      this.clearTearTimer();
      Object.assign(patch, {
        packPulling: false,
        tearProgress: 0,
        tearDirection: 1,
        packTearing: false,
        packHint: "点击或横向滑动撕开",
        selectedCardIndex: -1,
        selectedCard: null
      });
    } else if (views.activePack && Array.isArray(views.activePack.cards) && Number(this.data.selectedCardIndex) >= 0) {
      const selectedIndex = Number(this.data.selectedCardIndex);
      patch.selectedCard = views.activePack.cards[selectedIndex] || null;
      if (!patch.selectedCard) patch.selectedCardIndex = -1;
    }
    const activePackView = views.activePack;
    if (activePackView && activePackView.status === "ready" && activePackView.torn) {
      if (this.deckPackKey !== activePackView.key) {
        this.deckPackKey = activePackView.key;
        const cards = Array.isArray(activePackView.cards) ? activePackView.cards : [];
        this.deckPosition = Math.floor(cards.length / 2);
        this.deckExpanded = false;
        patch.selectedCardIndex = -1;
        patch.selectedCard = null;
        patch.isDeckDragging = false;
        patch.deckCardStyles = buildDeckCardStyles(this.deckPosition, cards.length, false);
      }
    } else if (this.deckPackKey) {
      this.deckPackKey = "";
    }
    this.setData(patch);
  },

  addTornId: function (packId) {
    const id = String(packId || "").trim();
    if (!id || this.tornIds.indexOf(id) !== -1) return;
    this.tornIds = this.tornIds.concat([id]);
    saveTornIds(this.tornIds);
  },

  syncRecentSessions: function (options) {
    const self = this;
    const nextOptions = options || {};
    const limit = nextOptions.limit || (this.data.historyExpanded ? LUCKY_DRAW_HISTORY_MAX : LUCKY_DRAW_HISTORY_LIMIT);
    return publicExperience.fetchRecentTasks("draw-card").then(function (tasks) {
      const byId = {};
      const nonBlindBoxIds = {};
      (tasks || []).forEach(function (task) {
        const id = String(task && task.sessionId || "").trim();
        if (!id) return;
        if (!task.blindBox) {
          nonBlindBoxIds[id] = true;
          return;
        }
        const createdAt = String(task && (task.createdAt || task.updatedAt) || "");
        const result = task && task.result ? task.result : null;
        const coverUrl = result ? String(result.thumbnailUrl || result.cardPreviewUrl || result.previewUrl || result.imageUrl || "") : "";
        const order = Number(task && task.order || 0);
        const torn = Boolean(task && task.torn);
        if (torn && self.tornIds.indexOf(id) === -1) self.addTornId(id);
        if (!byId[id]) {
          byId[id] = {
            id: id,
            createdAt: createdAt,
            torn: torn,
            coverUrl: coverUrl,
            coverOrder: coverUrl ? order : Infinity
          };
        } else {
          if (createdAt > byId[id].createdAt) byId[id].createdAt = createdAt;
          if (torn) byId[id].torn = true;
          if (coverUrl && order < byId[id].coverOrder) {
            byId[id].coverUrl = coverUrl;
            byId[id].coverOrder = order;
          }
        }
      });
      const remoteIds = Object.keys(byId)
        .map(function (id) { return byId[id]; })
        .sort(function (left, right) {
          return String(left.createdAt || "").localeCompare(String(right.createdAt || ""));
        })
        .slice(-Math.max(1, limit))
        .map(function (item) { return item.id; });
      const current = self.packs || [];
      const currentById = {};
      current.forEach(function (pack) {
        if (pack.id) currentById[pack.id] = pack;
      });
      const remoteSet = {};
      remoteIds.forEach(function (id) { remoteSet[id] = true; });
      const localOnly = current.filter(function (pack) {
        return pack.id && !remoteSet[pack.id] && !nonBlindBoxIds[pack.id];
      });
      const tempPacks = current.filter(function (pack) { return !pack.id; });
      const remotePacks = remoteIds.map(function (id) {
        const remote = byId[id] || {};
        if (currentById[id]) {
          const existing = currentById[id];
          const merged = {};
          if (remote.torn && !existing.torn) merged.torn = true;
          if (!existing.coverUrl && remote.coverUrl) merged.coverUrl = remote.coverUrl;
          return Object.keys(merged).length ? Object.assign({}, existing, merged) : existing;
        }
        return {
          id: id,
          key: id,
          status: "idle",
          payload: null,
          cards: [],
          torn: self.tornIds.indexOf(id) !== -1 || Boolean(remote.torn),
          coverUrl: remote.coverUrl || ""
        };
      });
      const nextPacks = localOnly.concat(remotePacks, tempPacks).slice(-limit);
      const existingKeys = {};
      nextPacks.forEach(function (pack) { existingKeys[pack.key] = true; });
      let activeKey = self.activeKey;
      const latestId = remoteIds[remoteIds.length - 1];
      if (nextOptions.activateLatest && latestId && latestId !== activeKey && !tempPacks.length && String(activeKey || "").indexOf("pending-") !== 0) {
        activeKey = latestId;
        saveLatestSessionId(latestId);
      }
      if (!existingKeys[activeKey]) {
        const fallbackPack = nextPacks[nextPacks.length - 1] || null;
        activeKey = fallbackPack ? fallbackPack.key : "";
        saveLatestSessionId(fallbackPack && fallbackPack.id || "");
      }
      if (!nextPacks.length) {
        self.applyPacks([], "", { composerOpen: true });
        return true;
      }
      self.applyPacks(nextPacks, activeKey, nextOptions.activateLatest ? { composerOpen: false } : null);
      return true;
    }).catch(function () {
      return false;
    });
  },

  loadFullHistory: function () {
    const self = this;
    if (this.data.historyLoading) return;
    this.setData({ historyLoading: true, historyError: "" });
    this.syncRecentSessions({ limit: LUCKY_DRAW_HISTORY_MAX }).then(function (synced) {
      if (!synced) {
        self.setData({ historyLoading: false, historyError: "暂时无法加载更多历史记录，请稍后再试。" });
        return;
      }
      self.setData({ historyLoading: false, historyExpanded: true });
    }).catch(function (error) {
      self.setData({ historyLoading: false, historyError: (error && error.message) || "暂时无法加载更多历史记录，请稍后再试。" });
    });
  },

  openPack: function (event) {
    const key = String(event.currentTarget.dataset.key || "");
    const pack = (this.packs || []).filter(function (item) { return item.key === key; })[0];
    if (!pack) return;
    this.setData({ composerOpen: false, error: "" });
    if (key === this.activeKey) return;
    saveLatestSessionId(pack.id || "");
    this.applyPacks(this.packs, key);
    if (pack.status === "idle") {
      this.loadPack(key);
    }
  },

  loadPack: function (key) {
    const self = this;
    const pack = (this.packs || []).filter(function (item) { return item.key === key; })[0];
    if (!pack || !pack.id || pack.status !== "idle") return;
    const loadingPacks = this.packs.map(function (item) {
      return item.key === key ? Object.assign({}, item, { status: "loading" }) : item;
    });
    this.applyPacks(loadingPacks, this.activeKey);
    publicExperience.fetchSession("draw-card", pack.id).then(function (payload) {
      const classified = classifySessionPayload(payload);
      const resolvedPacks = self.packs.map(function (item) {
        return item.id === pack.id ? Object.assign({}, item, classified) : item;
      });
      if (classified.status === "ready") {
        if (classified.torn) {
          self.addTornId(pack.id);
        } else if (self.tornIds.indexOf(pack.id) !== -1) {
          classified.torn = true;
          const markedPacks = resolvedPacks.map(function (item) {
            return item.id === pack.id ? Object.assign({}, item, { torn: true }) : item;
          });
          self.applyPacks(markedPacks, self.activeKey);
          publicExperience.markSessionTorn(pack.id).catch(function () {});
          self.ensurePendingPolling();
          return;
        }
      }
      self.applyPacks(resolvedPacks, self.activeKey);
      if (classified.status === "pending") {
        self.schedulePackPoll(pack.id, pack.id === self.findActivePackId() ? 2200 : 5000);
      }
    }).catch(function (error) {
      if (error && (error.status === 403 || error.status === 404)) {
        self.removePack(pack.id);
        return;
      }
      const reverted = self.packs.map(function (item) {
        return item.id === pack.id ? Object.assign({}, item, { status: "idle" }) : item;
      });
      self.applyPacks(reverted, self.activeKey);
      self.showCardActionNotice((error && error.message) || "读取历史抽卡失败，请稍后再试。");
    });
  },

  removePack: function (id) {
    const remaining = (this.packs || []).filter(function (pack) { return pack.id !== id; });
    let activeKey = this.activeKey;
    if (this.findActivePackId() === id) {
      const latest = remaining[remaining.length - 1] || null;
      activeKey = latest ? latest.key : "";
      saveLatestSessionId(latest && latest.id || "");
      if (!latest) this.setData({ composerOpen: true, error: "抽卡记录已失效，请重新抽卡。" });
    }
    this.applyPacks(remaining, activeKey);
  },

  findActivePackId: function () {
    const pack = this.findActivePack();
    return pack && pack.id || "";
  },

  schedulePackPoll: function (id, delay) {
    const self = this;
    if (!id) return;
    if (this.packPollTimers[id]) clearTimeout(this.packPollTimers[id]);
    this.packPollTimers[id] = setTimeout(function () {
      delete self.packPollTimers[id];
      if (self.packPollInFlight[id]) return;
      self.packPollInFlight[id] = true;
      self.pollPack(id).finally(function () {
        delete self.packPollInFlight[id];
      });
    }, delay);
  },

  clearPackPollTimers: function () {
    const timers = this.packPollTimers || {};
    Object.keys(timers).forEach(function (id) {
      clearTimeout(timers[id]);
    });
    this.packPollTimers = {};
    this.packPollInFlight = {};
  },

  ensurePendingPolling: function () {
    const self = this;
    const pendingIds = {};
    (this.packs || []).forEach(function (pack) {
      if (pack.status === "pending" && pack.id) pendingIds[pack.id] = true;
    });
    Object.keys(this.packPollTimers || {}).forEach(function (id) {
      if (!pendingIds[id]) {
        clearTimeout(self.packPollTimers[id]);
        delete self.packPollTimers[id];
      }
    });
    Object.keys(pendingIds).forEach(function (id) {
      if (!self.packPollTimers[id] && !self.packPollInFlight[id]) {
        self.schedulePackPoll(id, 0);
      }
    });
  },

  pollPack: function (id) {
    const self = this;
    const pack = (this.packs || []).filter(function (item) { return item.id === id; })[0];
    if (!pack || pack.status !== "pending") return Promise.resolve();
    return publicExperience.fetchSession("draw-card", id).then(function (payload) {
      const latestPack = (self.packs || []).filter(function (item) { return item.id === id; })[0];
      if (!latestPack || latestPack.status !== "pending") return;
      const classified = classifySessionPayload(payload);
      const resolvedPacks = self.packs.map(function (item) {
        return item.id === id ? Object.assign({}, item, classified) : item;
      });
      if (classified.status === "ready") {
        if (classified.torn) self.addTornId(id);
        else if (self.tornIds.indexOf(id) !== -1) {
          classified.torn = true;
          const markedPacks = resolvedPacks.map(function (item) {
            return item.id === id ? Object.assign({}, item, { torn: true }) : item;
          });
          self.applyPacks(markedPacks, self.activeKey);
          publicExperience.markSessionTorn(id).catch(function () {});
          self.ensurePendingPolling();
          return;
        }
      }
      self.applyPacks(resolvedPacks, self.activeKey);
      if (classified.status === "pending") {
        self.schedulePackPoll(id, id === self.findActivePackId() ? 2200 : 5000);
      } else {
        self.ensurePendingPolling();
      }
    }).catch(function (error) {
      const latestPack = (self.packs || []).filter(function (item) { return item.id === id; })[0];
      if (!latestPack || latestPack.status !== "pending") return;
      if (error && (error.status === 403 || error.status === 404)) {
        self.removePack(id);
        return;
      }
      self.schedulePackPoll(id, 3200);
    });
  },

  tearActivePack: function () {
    this.autoTearPack();
  },

  onPackTouchStart: function (event) {
    if (this.data.packTearing) return;
    const touch = event.touches && event.touches[0];
    if (!touch) return;
    const systemInfo = wx.getSystemInfoSync ? wx.getSystemInfoSync() : { windowWidth: 375 };
    const packWidthPx = Math.max(120, (440 / 750) * Number(systemInfo.windowWidth || 375));
    this.packDrag = {
      startX: Number(touch.clientX || touch.pageX || 0),
      startY: Number(touch.clientY || touch.pageY || 0),
      startProgress: Number(this.data.tearProgress || 0),
      direction: Number(this.data.tearDirection || 1),
      moved: false,
      packWidthPx: packWidthPx
    };
  },

  onPackTouchMove: function (event) {
    const drag = this.packDrag;
    const touch = event.touches && event.touches[0];
    if (!drag || !touch || this.data.packTearing) return;
    const x = Number(touch.clientX || touch.pageX || 0);
    const y = Number(touch.clientY || touch.pageY || 0);
    const dx = x - drag.startX;
    const dy = y - drag.startY;
    if (!drag.moved) {
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
      if (Math.abs(dy) > Math.abs(dx) * 1.6) return;
      drag.moved = true;
      if (!this.data.tearProgress) {
        drag.startX = x;
        drag.startProgress = 0;
        drag.direction = dx < 0 ? -1 : 1;
      }
      if (wx.vibrateShort) wx.vibrateShort({ type: "light" });
    }
    const delta = drag.direction > 0 ? dx : -dx;
    const progress = Math.max(0, Math.min(1, drag.startProgress + delta / (drag.packWidthPx * 0.85)));
    const nextProgress = Math.max(Number(this.data.tearProgress || 0), progress);
    if (Math.abs(nextProgress - Number(this.data.tearProgress || 0)) < 0.002) return;
    let hint = "点击或横向滑动撕开";
    if (nextProgress > 0) hint = nextProgress >= 0.45 ? "松手撕开" : "继续滑动撕开";
    this.setData({
      tearProgress: nextProgress,
      tearDirection: drag.direction,
      packPulling: nextProgress > 0 && nextProgress < 1,
      packHint: hint
    });
  },

  onPackTouchEnd: function () {
    const drag = this.packDrag;
    this.packDrag = null;
    if (!drag || this.data.packTearing) return;
    const progress = Number(this.data.tearProgress || 0);
    if (!drag.moved || progress >= 0.45) {
      this.autoTearPack();
      return;
    }
    this.setData({ tearProgress: 0, packPulling: false, packHint: "点击或横向滑动撕开" });
  },

  onPackTouchCancel: function () {
    const drag = this.packDrag;
    this.packDrag = null;
    if (!drag || this.data.packTearing) return;
    this.setData({ tearProgress: 0, packPulling: false, packHint: "点击或横向滑动撕开" });
  },

  autoTearPack: function () {
    const self = this;
    const pack = this.findActivePack();
    if (!pack || pack.status !== "ready" || pack.torn || this.data.packTearing) return;
    this.packDrag = null;
    if (wx.vibrateShort) wx.vibrateShort({ type: "medium" });
    this.setData({
      packTearing: true,
      packPulling: false,
      tearProgress: 1,
      packHint: ""
    });
    this.clearTearTimer();
    this.tearTimer = setTimeout(function () {
      self.tearTimer = null;
      const id = String(pack.id || "");
      self.addTornId(id);
      const nextPacks = self.packs.map(function (item) {
        return item.key === pack.key ? Object.assign({}, item, { torn: true }) : item;
      });
      self.applyPacks(nextPacks, self.activeKey, {
        packTearing: false,
        tearProgress: 0,
        packHint: "点击或横向滑动撕开"
      });
      if (id) publicExperience.markSessionTorn(id).catch(function () {});
    }, 560);
  },

  selectLuckyCard: function (event) {
    if (this.suppressCardTapUntil && Date.now() < this.suppressCardTapUntil) return;
    const index = Number(event.currentTarget.dataset.index);
    const activePack = this.data.activePack;
    const cards = activePack && Array.isArray(activePack.cards) ? activePack.cards : [];
    const card = cards[index];
    if (!card) return;
    if (wx.vibrateShort) wx.vibrateShort({ type: "light" });
    if (Number(this.data.selectedCardIndex) === index) {
      this.deckExpanded = false;
      this.deckPosition = index;
      this.setData({
        selectedCardIndex: -1,
        selectedCard: null,
        isDeckDragging: false,
        deckCardStyles: buildDeckCardStyles(index, cards.length, false)
      });
      return;
    }
    this.deckExpanded = true;
    this.deckPosition = index;
    this.setData({
      selectedCardIndex: index,
      selectedCard: card,
      isDeckDragging: false,
      deckCardStyles: buildDeckCardStyles(index, cards.length, true)
    });
  },

  onDeckTouchStart: function (event) {
    const touch = event.touches && event.touches[0];
    if (!touch) return;
    const systemInfo = wx.getSystemInfoSync ? wx.getSystemInfoSync() : { windowWidth: 375 };
    this.deckDrag = {
      startX: Number(touch.clientX || touch.pageX || 0),
      startY: Number(touch.clientY || touch.pageY || 0),
      startPosition: Number(this.deckPosition || 0),
      windowWidth: Number(systemInfo.windowWidth || 375),
      moved: false,
      vertical: false
    };
  },

  onDeckTouchMove: function (event) {
    const drag = this.deckDrag;
    const touch = event.touches && event.touches[0];
    if (!drag || !touch) return;
    const x = Number(touch.clientX || touch.pageX || 0);
    const y = Number(touch.clientY || touch.pageY || 0);
    const dx = x - drag.startX;
    const dy = y - drag.startY;
    if (!drag.moved) {
      if (Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
      if (Math.abs(dy) > Math.abs(dx) * 1.2) {
        drag.vertical = true;
        return;
      }
      drag.moved = true;
      drag.startX = x;
      drag.startPosition = Number(this.deckPosition || 0);
      if (!this.data.isDeckDragging) this.setData({ isDeckDragging: true });
    }
    if (drag.vertical || !drag.moved) return;
    const activePack = this.data.activePack;
    const cards = activePack && Array.isArray(activePack.cards) ? activePack.cards : [];
    if (!cards.length) return;
    const dxRpx = (x - drag.startX) * (750 / drag.windowWidth);
    const maxPosition = cards.length - 1;
    let nextPosition = drag.startPosition - dxRpx / 112;
    if (nextPosition < 0) nextPosition *= 0.3;
    if (nextPosition > maxPosition) nextPosition = maxPosition + (nextPosition - maxPosition) * 0.3;
    if (Math.abs(nextPosition - Number(this.deckPosition || 0)) < 0.004) return;
    this.deckPosition = nextPosition;
    this.setData({
      deckCardStyles: buildDeckCardStyles(nextPosition, cards.length, Boolean(this.deckExpanded))
    });
  },

  snapDeckToNearest: function () {
    const activePack = this.data.activePack;
    const cards = activePack && Array.isArray(activePack.cards) ? activePack.cards : [];
    if (!cards.length) return;
    const maxPosition = cards.length - 1;
    const raw = Math.max(0, Math.min(maxPosition, Number(this.deckPosition || 0)));
    const index = Math.round(raw);
    this.deckPosition = index;
    this.deckExpanded = true;
    this.suppressCardTapUntil = Date.now() + 380;
    if (wx.vibrateShort) wx.vibrateShort({ type: "light" });
    this.setData({
      selectedCardIndex: index,
      selectedCard: cards[index],
      isDeckDragging: false,
      deckCardStyles: buildDeckCardStyles(index, cards.length, true)
    });
  },

  onDeckTouchEnd: function () {
    const drag = this.deckDrag;
    this.deckDrag = null;
    if (!drag) return;
    if (!drag.moved || drag.vertical) {
      if (this.data.isDeckDragging) this.setData({ isDeckDragging: false });
      return;
    }
    this.snapDeckToNearest();
  },

  onDeckTouchCancel: function () {
    const drag = this.deckDrag;
    this.deckDrag = null;
    if (drag && drag.moved) {
      this.snapDeckToNearest();
    } else if (this.data.isDeckDragging) {
      this.setData({ isDeckDragging: false });
    }
  },

  openComposer: function () {
    this.setData({ composerOpen: true, error: "" });
  },

  closeComposer: function () {
    if (this.data.isSubmitting) return;
    this.setData({ composerOpen: false, error: "" });
  },

  stopTap: function () {},

  chooseReference: function () {
    const self = this;
    if (this.data.isSubmitting) return;
    wx.chooseImage({
      count: 1,
      sizeType: ["compressed"],
      sourceType: ["album", "camera"],
      success: function (result) {
        const path = result.tempFilePaths && result.tempFilePaths[0] || "";
        if (!path) return;
        self.setData({
          referenceFilePath: path,
          referencePreviewUrl: path,
          error: ""
        });
      }
    });
  },

  resetReference: function () {
    if (this.data.isSubmitting) return;
    this.setData({ referenceFilePath: "", referencePreviewUrl: "", error: "" });
  },

  onPreferenceInput: function (event) {
    this.setData({ preference: String(event.detail.value || "").slice(0, 60) });
  },

  submitLuckyDraw: function () {
    const self = this;
    if (this.data.isSubmitting) return;
    if (!this.data.referenceFilePath) {
      this.setData({ error: "请先上传 1 张照片。" });
      return;
    }
    this.setData({ isSubmitting: true, error: "" });
    const ensureVisitor = this.data.visitorState
      ? Promise.resolve(this.data.visitorState)
      : publicExperience.fetchVisitorState();

    ensureVisitor.then(function (visitorState) {
      if (visitorState) self.setData({ visitorState: visitorState });
      if (!visitorState || !visitorState.authenticated) {
        self.pendingAfterAuth = true;
        self.setData({ showAuthModal: true, isSubmitting: false });
        return null;
      }
      if (!visitorState.account || !visitorState.account.isRegistered) {
        self.pendingAfterAuth = true;
        self.setData({ showAuthModal: true, isSubmitting: false });
        return null;
      }
      if (!visitorState.canGenerate) {
        self.setData({
          isSubmitting: false,
          error: visitorState.contactMessage || "当前暂时无法生成，请联系客服。"
        });
        return null;
      }
      if (Number(visitorState.quotaRemaining || 0) < LUCKY_DRAW_STYLE_COUNT) {
        self.setData({
          isSubmitting: false,
          error: "本次抽卡需要 " + LUCKY_DRAW_STYLE_COUNT + " 币，当前剩余 " + Number(visitorState.account.coinBalance || 0) + " 币。"
        });
        return null;
      }

      const tempKey = "pending-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
      saveLatestSessionId("");
      const nextPacks = (self.packs || []).concat([{
        id: "",
        key: tempKey,
        status: "pending",
        payload: null,
        cards: [],
        torn: false
      }]);
      self.applyPacks(nextPacks, tempKey, { composerOpen: false, isSubmitting: true, error: "" });

      return publicExperience.createSession("draw-card", {
        filePath: self.data.referenceFilePath,
        blindBox: true,
        drawCount: LUCKY_DRAW_STYLE_COUNT,
        blindBoxPreference: self.data.preference
      }).then(function (session) {
        const nextSessionId = String(session && session.sessionId || "");
        if (!nextSessionId) throw new Error("创建抽卡任务失败，请稍后再试。");
        const classified = classifySessionPayload(session);
        const resolvedPacks = self.packs.map(function (pack) {
          if (pack.key !== tempKey) return pack;
          return Object.assign({}, pack, classified, { id: nextSessionId, key: nextSessionId });
        });
        saveLatestSessionId(nextSessionId);
        self.applyPacks(resolvedPacks, nextSessionId);
        self.refreshVisitorState();
        if (classified.status === "pending") {
          self.schedulePackPoll(nextSessionId, 0);
        }
      }).catch(function (error) {
        const stillActive = self.activeKey === tempKey;
        const failureStatus = Number(error && error.status || 0);
        const likelyServerCreated = failureStatus === 0 || failureStatus === 502 || failureStatus === 504;
        const remaining = (self.packs || []).filter(function (pack) { return pack.key !== tempKey; });
        let nextKey = self.activeKey;
        if (stillActive) {
          const latest = remaining[remaining.length - 1] || null;
          nextKey = latest ? latest.key : "";
          saveLatestSessionId(latest && latest.id || "");
        }
        self.applyPacks(remaining, nextKey, stillActive ? {
          composerOpen: true,
          error: likelyServerCreated
            ? "服务端处理时间较长，结果可能仍在生成，页面会自动同步最新抽卡。"
            : (error && error.message) || "创建抽卡任务失败，请稍后再试。"
        } : null);
        if (likelyServerCreated) self.scheduleRecentRecovery([8000, 20000, 35000, 55000, 80000]);
        self.refreshVisitorState();
      });
    }).catch(function (error) {
      self.setData({ error: (error && error.message) || "创建抽卡任务失败，请稍后再试。" });
    }).finally(function () {
      self.setData({ isSubmitting: false });
    });
  },

  scheduleRecentRecovery: function (delays) {
    const self = this;
    (delays || []).forEach(function (delay) {
      const timer = setTimeout(function () {
        self.syncRecentSessions({ activateLatest: true });
      }, delay);
      self.recoveryTimers.push(timer);
    });
  },

  clearRecoveryTimers: function () {
    (this.recoveryTimers || []).forEach(function (timer) { clearTimeout(timer); });
    this.recoveryTimers = [];
  },

  showCardActionNotice: function (message) {
    this.setData({ cardActionNotice: { busy: false, message: String(message || "请稍后再试。") } });
  },

  closeCardActionNotice: function () {
    this.setData({ cardActionNotice: null });
  },

  remakeStyle: function (event) {
    const styleId = String(event.currentTarget.dataset.styleid || "").trim();
    if (!styleId) {
      this.showCardActionNotice("该卡片缺少风格信息，无法做同款。");
      return;
    }
    wx.reLaunch({ url: "/pages/draw/draw?sameStyleId=" + encodeURIComponent(styleId) });
  },

  previewLuckyCard: function (event) {
    const url = String(event.currentTarget.dataset.url || "");
    if (!url) return;
    if (wx.previewImage) wx.previewImage({ current: url, urls: [url] });
  },

  beginUnlockOriginal: function (jobId, styleName) {
    const self = this;
    const activePack = this.findActivePack();
    if (!jobId || !activePack || !activePack.id) return;
    this.clearUnlockPollTimer();
    this.setData({
      cardActionNotice: null,
      cardUnlock: {
        phase: "loading",
        jobId: jobId,
        styleName: styleName || "",
        error: "",
        priceText: "1"
      }
    });
    publicExperience.unlockDrawOriginal(activePack.id, jobId).then(function (result) {
      if (result && result.unlocked) {
        return self.completeUnlockedOriginal(jobId, styleName);
      }
      const priceText = ((Number(result && result.amountCents || 100)) / 100).toFixed(0);
      return requestMiniProgramPayment(result && result.payment).then(function () {
        self.setData({
          cardUnlock: {
            phase: "pay",
            jobId: jobId,
            styleName: styleName || "",
            intentId: result.intentId,
            expiresAt: result.expiresAt || "",
            priceText: priceText,
            statusText: "正在确认支付结果…",
            error: ""
          }
        });
        self.pollUnlockStatus(result.intentId, result.expiresAt, jobId, styleName);
      });
    }).catch(function (error) {
      self.setData({
        cardUnlock: {
          phase: "error",
          jobId: jobId,
          styleName: styleName || "",
          error: (error && error.message) || "发起支付失败，请稍后再试。"
        }
      });
    });
  },

  unlockOriginal: function (event) {
    const jobId = String(event.currentTarget.dataset.jobid || "");
    const styleName = String(event.currentTarget.dataset.name || "");
    this.beginUnlockOriginal(jobId, styleName);
  },

  retryUnlockPayment: function () {
    const cardUnlock = this.data.cardUnlock;
    if (!cardUnlock) return;
    this.beginUnlockOriginal(cardUnlock.jobId, cardUnlock.styleName);
  },

  pollUnlockStatus: function (intentId, expiresAt, jobId, styleName) {
    const self = this;
    if (!intentId) {
      this.setData({
        cardUnlock: { phase: "error", jobId: jobId, styleName: styleName || "", error: "支付订单不存在，请重新点击解锁。" }
      });
      return;
    }
    const deadline = expiresAt ? Date.parse(expiresAt) : Date.now() + 15 * 60 * 1000;
    this.unlockPollDeadline = deadline;
    const poll = function () {
      const current = self.data.cardUnlock;
      if (!current || current.jobId !== jobId) return;
      if (deadline && deadline <= Date.now()) {
        self.setData({
          cardUnlock: { phase: "error", jobId: jobId, styleName: styleName || "", error: "支付订单已过期，请重新点击解锁。" }
        });
        return;
      }
      publicExperience.fetchDrawOriginalUnlockStatus(intentId).then(function (result) {
        const latest = self.data.cardUnlock;
        if (!latest || latest.jobId !== jobId) return;
        if (result && (result.paid || result.unlocked)) {
          self.completeUnlockedOriginal(jobId, styleName);
          return;
        }
        if (result && ["cancelled", "expired"].indexOf(String(result.status || "")) !== -1) {
          self.setData({
            cardUnlock: { phase: "error", jobId: jobId, styleName: styleName || "", error: "支付订单已失效，请重新点击解锁。" }
          });
          return;
        }
        self.unlockPollTimer = setTimeout(poll, 1800);
      }).catch(function () {
        self.unlockPollTimer = setTimeout(poll, 2200);
      });
    };
    this.unlockPollTimer = setTimeout(poll, 1600);
  },

  completeUnlockedOriginal: function (jobId, styleName) {
    const self = this;
    this.clearUnlockPollTimer();
    this.setData({
      cardUnlock: {
        phase: "loading",
        jobId: jobId,
        styleName: styleName || "",
        error: ""
      }
    });
    return publicExperience.downloadDrawOriginalImage(jobId).then(function (tempPath) {
      self.setData({
        cardUnlock: {
          phase: "success",
          jobId: jobId,
          styleName: styleName || "",
          originalPreviewUrl: tempPath,
          saving: false,
          error: ""
        }
      });
    }).catch(function (error) {
      self.setData({
        cardUnlock: {
          phase: "error",
          jobId: jobId,
          styleName: styleName || "",
          error: (error && error.message) || "加载原图失败，请稍后再试。"
        }
      });
    });
  },

  saveUnlockedOriginal: function () {
    const self = this;
    const cardUnlock = this.data.cardUnlock;
    if (!cardUnlock || !cardUnlock.originalPreviewUrl || cardUnlock.saving) return;
    this.setData({
      cardUnlock: Object.assign({}, cardUnlock, { saving: true })
    });
    saveImageToAlbum(cardUnlock.originalPreviewUrl).then(function () {
      wx.showToast({ title: "原图已保存到相册", icon: "success" });
    }).catch(function (error) {
      wx.showToast({ title: (error && error.message) || "保存失败，请稍后再试。", icon: "none" });
    }).finally(function () {
      const latest = self.data.cardUnlock;
      if (latest) self.setData({ cardUnlock: Object.assign({}, latest, { saving: false }) });
    });
  },

  closeCardUnlock: function () {
    this.clearUnlockPollTimer();
    this.setData({ cardUnlock: null });
  },

  clearUnlockPollTimer: function () {
    if (this.unlockPollTimer) {
      clearTimeout(this.unlockPollTimer);
      this.unlockPollTimer = null;
    }
  },

  goStyleGallery: function () {
    wx.reLaunch({ url: "/pages/draw/draw" });
  },

  goTasks: function () {
    wx.reLaunch({ url: "/pages/draw/draw?view=tasks" });
  },

  loginWithWechat: function () {
    const self = this;
    if (this.data.authBusy) return;
    this.setData({ authBusy: true, authError: "" });
    publicExperience.loginWithMiniProgram().then(function () {
      return self.refreshVisitorState();
    }).then(function (visitorState) {
      self.setData({ showAuthModal: false });
      wx.showToast({ title: "微信登录成功", icon: "success" });
      if (self.pendingAfterAuth && visitorState && visitorState.account && visitorState.account.isRegistered) {
        self.pendingAfterAuth = false;
        self.submitLuckyDraw();
      }
    }).catch(function (error) {
      self.setData({ authError: (error && error.message) || "微信登录失败，请稍后重试。" });
    }).finally(function () {
      self.setData({ authBusy: false });
    });
  },

  onShareAppMessage: function () {
    return {
      title: "抽卡工坊 · AI小画家",
      path: "/pages/lucky-draw/lucky-draw",
      imageUrl: "/images/share-home.png"
    };
  }
});
