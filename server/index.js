import express from "express";
import multer from "multer";
import path from "node:path";
import { createReadStream, existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash, createHmac, createPrivateKey, createPublicKey, createSign, createVerify, randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { access, appendFile, copyFile, mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import { createOrderStore } from "./order-store.js";
import { createMerchantStore } from "./merchant-store.js";
import { createCommerceStore } from "./commerce-store.js";
import { createPrintStore } from "./print-store.js";
import {
  DEFAULT_PRINT_CONFIG,
  applyMerchantPrintSize,
  applyPresetConfig,
  normalizeMerchantPrintSize,
  normalizePresetConfig,
  normalizePrintConfig,
  normalizePrintColor,
  validateMerchantPrintSize
} from "./print-config.js";
import { applyPrintColor, isNeutralPrintColor } from "./print-color.js";
import { createAgentUpdateService } from "./agent-update.js";
import { createVideoWorkshop } from "./video-workshop.js";
import { createCustomPrintService } from "./custom-print.js";
import { createPrintSheetService } from "./print-sheet.js";
import { CUSTOM_LAYOUT_MODE } from "../shared/custom-print-geometry.js";
import { SERVER_SHEET_MODE, layoutCapacity } from "../shared/print-2up-layout.js";
import { PUBLIC_PREVIEW_WATERMARK_LABEL } from "./watermark-label.js";
import { buildPublicPreviewQrUrl, renderPublicPreviewQr, renderQrPngDataUrl, renderQrSvgMarkup } from "./watermark-qr.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const localEnvPath = path.join(rootDir, ".env");

// Load .env before reading any environment-backed configuration constants below.
loadLocalEnv();

// 设备可能只保存了部分字段，读取时与默认值合并，避免排版拿到 undefined 尺寸。
function resolveDevicePrintConfig(device) {
  const stored = device?.printConfig;
  if (!stored) return DEFAULT_PRINT_CONFIG;
  return {
    ...DEFAULT_PRINT_CONFIG,
    ...stored,
    profile: { ...DEFAULT_PRINT_CONFIG.profile, ...(stored.profile || {}) }
  };
}

// 商户默认打印尺寸只描述最终裁切框，实际成品按任务图片比例覆盖该框，并自动加内缩裁切线。
async function readMerchantPrintSize(device) {
  const ownerId = String(device?.storeOwnerAccountId || "");
  if (!ownerId) return null;
  const settingsMap = await readMerchantSettingsMap();
  return normalizeMerchantPrintSize(settingsMap[ownerId]?.printSize);
}

// 商户选择的打印预设：只覆盖纸张、可打印区、介质与色彩，成品尺寸仍由商户设置或设备默认值决定。
async function readMerchantPrintPreset(device) {
  const ownerId = String(device?.storeOwnerAccountId || "");
  if (!ownerId) return null;
  const settingsMap = await readMerchantSettingsMap();
  const presetId = String(settingsMap[ownerId]?.printPresetId || "");
  return presetId ? printStore.readPrintPreset(presetId) : null;
}

async function resolveMerchantDevicePrintConfig(device) {
  const config = resolveDevicePrintConfig(device);
  const preset = await readMerchantPrintPreset(device);
  return preset ? applyPresetConfig(config, preset.config) : config;
}

// printSizeProblem 非空表示按图片真实比例也放不下，不能用来排版。
async function resolveJobPrintConfig(device, job) {
  const config = await resolveMerchantDevicePrintConfig(device);
  if (!job || job.layoutMode !== "2up") return { config, printSizeProblem: "" };
  const printSize = await readMerchantPrintSize(device);
  if (!printSize) return { config, printSizeProblem: "" };
  const ratio = await printSheetService.jobSourceRatio(job);
  const printSizeProblem = validateMerchantPrintSize(printSize, config.profile, ratio);
  if (printSizeProblem) return { config, printSizeProblem };
  return { config: applyMerchantPrintSize(config, printSize, ratio), printSizeProblem: "" };
}

// 创建任务前按真实图片比例校验，避免把放不下的任务排进队列后才发现。
async function merchantPrintSizeProblem(device, imageUrls) {
  const printSize = await readMerchantPrintSize(device);
  if (!printSize) return "";
  const config = await resolveMerchantDevicePrintConfig(device);
  const ratio = await printSheetService.sourceRatioForUrls(imageUrls);
  return validateMerchantPrintSize(printSize, config.profile, ratio);
}

// 微信支付回调的 success_time 形如 2026-11-12T18:47:30+08:00，统一转成 UTC ISO，
// 避免与其它链路写入的 Z 格式混存后按字符串比较日期出错。
function toUtcIsoString(value) {
  const date = value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

const authDebugLogPath = path.join(rootDir, "data", "auth-debug.log");
const dataPath = path.join(rootDir, "data", "styles.json");
const styleGroupsPath = path.join(rootDir, "data", "style-groups.json");
const imageJobRoot = path.join(rootDir, "data", "image-jobs");
const drawCardSessionRoot = path.join(rootDir, "data", "draw-card-sessions");
const bodyBookSessionRoot = path.join(rootDir, "data", "body-book-sessions");
const bodyBookShowcaseRoot = path.join(rootDir, "data", "body-book-showcases");
const visitSessionRoot = path.join(rootDir, "data", "visit-sessions");
const tempReferenceRoot = path.join(rootDir, "data", "temp-image-references");
const visitorStateRoot = path.join(rootDir, "data", "visitor-states");
const inviteCodePath = path.join(rootDir, "data", "invite-codes.json");
const merchantDataPath = path.join(rootDir, "data", "merchants.json");
const adminSessionRoot = path.join(rootDir, "data", "admin-sessions");
const appSettingsPath = path.join(rootDir, "data", "app-settings.json");
const apiProviderDataPath = path.join(rootDir, "data", "api-providers.json");
const orderDbPath = path.join(rootDir, "data", "orders.sqlite");
const customPrintRoot = path.join(rootDir, "data", "custom-prints");
const storageBackupRoot = path.join(rootDir, "data", "storage-backups");
const storageExportTempRoot = path.join(rootDir, "data", "storage-export-temp");
const orderAssetPublicRoot = path.join(rootDir, "public", "order-assets");
const accountAvatarPublicRoot = path.join(rootDir, "public", "account-avatars");
const merchantLogoPublicRoot = path.join(rootDir, "public", "merchant-logos");
const orderOriginalArchiveRoot = path.join(rootDir, "data", "order-original-downloads");
const bodyBookPrintBackCoverPath = path.join(rootDir, "public", "body-book-color-pages", "print-back-cover.jpg");
const bodyBookPresetPageRoot = path.join(rootDir, "public", "body-book-preset-pages");
const previewRoot = path.join(rootDir, "public", "style-previews");
const generatedImageRoot = path.join(rootDir, "data", "private-generated-images");
const generatedPreviewRoot = path.join(rootDir, "public", "generated-previews");
const generatedSharePreviewRoot = path.join(rootDir, "public", "generated-share-previews");
const generatedThumbnailRoot = path.join(rootDir, "public", "generated-thumbnails");
const legacyGeneratedImageRoot = path.join(rootDir, "public", "generated-images");
const jobReferenceRoot = path.join(rootDir, "data", "private-job-references");
const jobReferenceThumbnailRoot = path.join(rootDir, "public", "job-reference-thumbnails");
const stylePublicationRoot = path.join(rootDir, "public", "style-publications");
const stylePublicationDataPath = path.join(rootDir, "data", "style-publications.json");
const styleAlbumStatePath = path.join(rootDir, "data", "style-album.json");
const styleAlbumImageRoot = path.join(rootDir, "data", "style-album-images");
const miniDataPath = path.join(rootDir, "wechat-miniprogram", "miniprogram", "data", "styles.js");
const miniImageRoot = path.join(rootDir, "wechat-miniprogram", "miniprogram", "images-small");
const execFileAsync = promisify(execFile);
const RESULT_THUMBNAIL_MAX_EDGE = 384;
const PUBLIC_PREVIEW_MAX_EDGE = 1536;
const STYLE_GRID_PREVIEW_MAX_EDGE = 640;
const REFERENCE_THUMBNAIL_MAX_EDGE = 240;
const STYLE_IMAGE_PACKAGE_MAX_JOBS = 500;
const DRAW_CARD_GROUP_NAME = "抽卡";
const BODY_BOOK_MAX_REFERENCE_COUNT = 3;
const FRIDGE_MAGNET_GROUP_NAME = "冰箱贴";
const DRAW_CARD_DEFAULT_SIZE = "1024x1536";
const STYLE_GROUP_SIZE_OPTIONS = new Set(["1024x1536", "1536x1024", "1024x1024", "1024x1365", "1365x1024"]);
const DRAW_CARD_WAITING_MESSAGE = "总计需要约 5 分钟。无需保持当前页面开启，可切到后台，稍后回来查看结果。";
const DRAW_CARD_SUCCESS_MESSAGE = "结果已准备好。";
const DRAW_CARD_FAILURE_MESSAGE = "这一轮未能顺利完成，请重新开始。";
const DRAW_CARD_PARTIAL_MESSAGE = "部分结果已准备好，仅扣除成功生成的币。";
const PUBLIC_PREVIEW_WATERMARK_OUTLINE_FONT_SIZE = 100;
const PUBLIC_PREVIEW_WATERMARK_OUTLINE_ADVANCE = 404.3;
const PUBLIC_PREVIEW_WATERMARK_OUTLINE_BASELINE = 96.48;
const PUBLIC_PREVIEW_WATERMARK_OUTLINE_PATH = "M64.7 83.98L55.32 83.98L49.85 63.28L32.67 63.28L27.2 83.98L17.82 83.98L37.35 16.41L45.17 16.41ZM47.9 55.86L41.65 32.03L40.87 32.03L34.62 55.86ZM97.07 83.98L88.09 83.98L88.09 17.19L97.07 17.19ZM174.37 5.47C174.1 9.11 173.97 14.06 173.97 20.31L173.97 83.2C173.97 88.15 172.67 91.28 170.07 92.58C167.46 93.88 163.04 94.79 156.79 95.31C156.27 92.19 155.09 89.19 153.27 86.33C159 86.33 162.58 86.2 164.01 85.94C165.45 85.68 166.16 84.11 166.16 81.25L166.16 20.31C166.16 15.63 166.03 10.68 165.77 5.47ZM152.1 32.81C149.76 39.32 147.02 46.81 143.9 55.27C140.77 63.74 138.04 70.05 135.69 74.22C133.09 72.14 130.35 70.83 127.49 70.31C131.92 62.5 135.43 54.75 138.04 47.07C140.64 39.39 142.33 33.72 143.12 30.08C146.24 31.64 149.24 32.55 152.1 32.81ZM192.72 29.69C203.14 48.44 209.39 61.2 211.47 67.97C208.87 68.49 206.27 69.66 203.66 71.48C199.76 60.29 193.77 47.79 185.69 33.98C187.78 32.94 190.12 31.51 192.72 29.69ZM295.7 26.56C295.44 30.47 295.31 35.16 295.31 40.63L295.31 57.03C295.31 60.68 295.44 66.15 295.7 73.44L250 73.44C250.26 69.27 250.39 64.97 250.39 60.55L250.39 41.41C250.39 35.68 250.26 30.73 250 26.56ZM239.06 82.81L306.25 82.81L306.25 43.36C306.25 41.02 306.12 37.89 305.86 33.98L314.45 33.98C314.19 37.63 314.06 40.76 314.06 43.36L314.06 83.98C314.06 86.59 314.19 90.36 314.45 95.31L306.25 95.31L306.25 88.67L231.25 88.67C231.51 85.81 231.64 82.29 231.64 78.13L231.64 44.14C231.64 40.76 231.51 37.5 231.25 34.38L239.06 34.38ZM297.27 10.55C302.99 10.55 308.59 10.42 314.06 10.16L314.06 17.19C308.59 16.93 302.99 16.8 297.27 16.8L251.56 16.8C245.05 16.8 238.67 16.93 232.42 17.19L232.42 10.16C238.67 10.42 245.05 10.55 251.56 10.55ZM269.53 67.19L269.53 52.73L257.42 52.73L257.42 67.19ZM269.53 46.48L269.53 32.42L257.42 32.42L257.42 46.48ZM288.28 67.19L288.28 52.73L276.56 52.73L276.56 67.19ZM288.28 46.48L288.28 32.42L276.56 32.42L276.56 46.48ZM379.15 68.36C370.56 75.13 362.61 80.47 355.32 84.38C348.03 88.28 341.78 91.54 336.57 94.14C334.49 91.54 332.54 89.19 330.71 87.11C343.47 82.94 353.56 78.52 360.99 73.83C368.41 69.14 373.68 65.1 376.81 61.72C375.77 59.9 374.72 58.33 373.68 57.03C365.61 62.76 358.45 67.32 352.2 70.7C345.95 74.09 341 76.43 337.35 77.73C335.53 75.13 333.58 72.92 331.49 71.09C341.91 67.97 350.18 64.58 356.3 60.94C362.42 57.29 366.78 54.3 369.38 51.95C368.34 50.65 367.17 49.22 365.87 47.66C361.7 50 357.21 52.28 352.39 54.49C347.57 56.71 342.43 58.98 336.96 61.33C335.4 58.72 333.58 56.12 331.49 53.52C342.17 50.91 350.37 48.18 356.1 45.31C361.83 42.45 366 39.58 368.6 36.72L363.13 36.72C359.49 36.72 355.19 36.85 350.24 37.11L350.24 30.08C355.19 30.34 359.49 30.47 363.13 30.47L389.7 30.47C393.08 30.47 397.25 30.34 402.2 30.08L402.2 37.11C397.25 36.85 393.08 36.72 389.7 36.72L379.15 36.72C376.81 38.8 374.2 41.15 371.34 43.75C373.42 45.57 375.37 47.46 377.2 49.41C379.02 51.37 380.97 54.04 383.06 57.42C386.18 55.86 389.7 53.71 393.6 50.98C397.51 48.24 401.03 44.79 404.15 40.63C408.06 44.27 410.66 46.74 411.96 48.05C408.84 49.35 406.1 50.65 403.76 51.95C401.42 53.26 399.46 54.69 397.9 56.25C400.24 64.06 403.24 69.66 406.88 73.05C410.53 76.43 415.61 79.69 422.12 82.81C419.52 84.64 417.17 87.11 415.09 90.23C407.8 85.55 402.46 80.66 399.07 75.59C395.69 70.51 393.34 65.23 392.04 59.77C389.96 61.07 387.87 62.24 385.79 63.28C387.09 70.31 387.68 76.17 387.55 80.86C387.42 85.55 385.47 89.13 381.69 91.6C377.91 94.08 373.42 95.7 368.21 96.48C367.17 93.1 366 90.1 364.7 87.5C369.12 87.5 372.64 87.11 375.24 86.33C377.85 85.55 379.35 83.59 379.74 80.47C380.13 77.34 379.93 73.31 379.15 68.36ZM377.98 3.52C378.5 6.12 379.67 10.03 381.49 15.23L417.43 15.23C417.17 19.4 417.04 22.79 417.04 25.39C417.04 27.73 417.17 30.73 417.43 34.38L409.23 34.38L409.23 21.48L341.26 21.48L341.26 36.33L333.06 36.33C333.32 32.16 333.45 28.52 333.45 25.39C333.45 22.01 333.32 18.62 333.06 15.23L372.12 15.23C371.08 11.85 369.91 8.85 368.6 6.25C371.99 5.47 375.11 4.56 377.98 3.52Z";
const VISITOR_COOKIE_NAME = "pg_visitor";
const WEB_ACCOUNT_COOKIE_NAME = "pg_web_account";
const WEB_DEVICE_COOKIE_NAME = "pg_device";
const USER_SESSION_COOKIE_NAME = "pg_user_session";
const WEB_WECHAT_OAUTH_STATE_COOKIE_NAME = "pg_wechat_oauth_state";
const ADMIN_COOKIE_NAME = "pg_admin";
const VISITOR_INVITE_BONUS = 5;
const VISITOR_RUNNING_JOB_LIMIT = 1;
// 小画（draw-card）允许用户多任务并行；冰箱贴等其它经验仍保持单个。
const VISITOR_RUNNING_DRAW_CARD_JOB_LIMIT = 12;
const VISITOR_RATE_WINDOW_MS = 10 * 60 * 1000;
const VISITOR_RATE_LIMIT = 6;
const IP_RATE_WINDOW_MS = 10 * 60 * 1000;
const IP_RATE_LIMIT = 8;
const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const USER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
const INVITE_DEFAULT_MAX_REDEMPTIONS = 1;
const DEFAULT_CONTACT_MESSAGE = "如需更多生图机会，请联系客服领取兑换码。";
const DEFAULT_VISITOR_ANONYMOUS_LIMIT = 5;
const DEFAULT_STORAGE_CLEANUP_DAYS = 30;
const MAX_STORAGE_CLEANUP_DAYS = 3650;
const DEFAULT_FRIDGE_ORDERING_ENABLED = false;
const DEFAULT_FRIDGE_MAGNET_UNIT_PRICE_CENTS = 2000;
const DEFAULT_ONSITE_UNIT_PRICE_CENTS = 1500;
const DEFAULT_SINGLE_ITEM_SHIPPING_FEE_CENTS = 800;
const DEFAULT_BODY_BOOK_ORDERING_ENABLED = false;
const DEFAULT_BODY_BOOK_PRICE_CENTS = 0;
const DEFAULT_BODY_BOOK_SHIPPING_FEE_CENTS = 0;
const DEFAULT_COIN_PURCHASE_UNIT_PRICE_CENTS = 100;
const DEFAULT_MERCHANT_COIN_PURCHASE_UNIT_PRICE_CENTS = 30;
const DEFAULT_BEAN_PURCHASE_UNIT_PRICE_CENTS = 100;
const DEFAULT_REFERRAL_STANDARD_RATE_BPS = 2000;
const DEFAULT_REFERRAL_INFLUENCER_RATE_BPS = 2000;
const DEFAULT_FREE_SHIPPING_ITEM_COUNT = 2;
const DEFAULT_ORDER_PAYMENT_MODE = "manual";
const DEFAULT_ONSITE_PAYMENT_MODE = "offline";
const ONSITE_PAYMENT_MODE_VALUES = new Set(["wechat", "offline"]);
const DEFAULT_MANUAL_PAYMENT_EXPIRE_DAYS = 7;
const DEFAULT_CONTACT_WECHAT_ID = "PetPaint";
const WEB_SIGNUP_CREDITS = 5;
const WEB_SIGNUP_BEANS = 10;
const MERCHANT_SOURCE_LOCK_MS = 30 * 24 * 60 * 60 * 1000;
const MERCHANT_SIGNATURE_BYTES = 8;
const MERCHANT_STATUS_VALUES = new Set(["active", "inactive"]);
const ORDER_PAYMENT_EXPIRE_MS = 30 * 60 * 1000;
const ORDER_SEARCH_LIMIT = 100;
const MERCHANT_SEARCH_LIMIT = 500;
const ORDER_PAYMENT_STATUS_VALUES = new Set(["unpaid", "paid", "failed", "expired", "refunded"]);
const ORDER_FULFILLMENT_STATUS_VALUES = new Set(["new", "in_production", "shipped", "completed", "cancelled", "refunded"]);
const ORDER_PAYMENT_MODE_VALUES = new Set(["manual", "wechat"]);
const ORDER_STATUS_VALUES = new Set(["pending_payment", "pending_shipment", "shipped", "completed", "cancelled", "expired", "refunded"]);
const SHIPPING_CARRIER_OPTIONS = [
  { code: "shunfeng", name: "顺丰速运", aliases: ["顺丰", "顺丰快递"] },
  { code: "zhongtong", name: "中通快递", aliases: ["中通"] },
  { code: "yuantong", name: "圆通速递", aliases: ["圆通", "圆通快递"] },
  { code: "shentong", name: "申通快递", aliases: ["申通"] },
  { code: "yunda", name: "韵达快递", aliases: ["韵达"] },
  { code: "jtexpress", name: "极兔速递", aliases: ["极兔", "极兔快递"] },
  { code: "jingdong", name: "京东快递", aliases: ["京东", "京东物流"] },
  { code: "debangwuliu", name: "德邦快递", aliases: ["德邦", "德邦物流"] },
  { code: "baishiwuliu", name: "百世快递", aliases: ["百世", "百世物流"] },
  { code: "ems", name: "EMS", aliases: ["邮政ems"] },
  { code: "youzhengguonei", name: "中国邮政速递物流", aliases: ["中国邮政", "邮政", "邮政快递"] },
  { code: "zhaijisong", name: "宅急送", aliases: [] },
  { code: "dhl", name: "DHL", aliases: [] },
  { code: "fedex", name: "FedEx", aliases: [] },
  { code: "ups", name: "UPS", aliases: [] },
  { code: "tnt", name: "TNT", aliases: [] }
];
const BACKUP_KIND_CONFIG = "config-snapshot";
const BACKUP_KIND_IMAGE_RANGE = "image-range-zip";
const ADMIN_DRAW_CARD_SESSION_LIMIT = 3;
const IMAGE_JOB_QUERY_STATUS_VALUES = new Set(["all", "queued", "running", "partial", "succeeded", "failed", "cancelled"]);
const DEFAULT_IMAGE_JOB_PAGE = 1;
const DEFAULT_IMAGE_JOB_LIMIT = 20;
const MAX_IMAGE_JOB_LIMIT = 100;
const STYLE_PUBLICATION_TAGS = ["推荐", "儿童", "宠物", "旅行", "日常", "幽默"];
const DEFAULT_PUBLIC_EXPERIENCE_TYPE = "draw-card";
const DEFAULT_SUBJECT_CLASSIFIER_MODEL = "gpt-5.6-luna";
const DEFAULT_SUBJECT_CLASSIFIER_BASE_URL = "https://api.openai.com/v1";
const SUBJECT_CLASSIFIER_TIMEOUT_MS = 30000;
const SUBJECT_CLASSIFIER_IMAGE_MAX_DIMENSION = 768;
const SUBJECT_CLASSIFIER_IMAGE_JPEG_QUALITY = 72;
const SUBJECT_CLASSIFIER_CONFIDENCE_THRESHOLD = 0.55;
const BLIND_BOX_STYLE_SELECTION_TIMEOUT_MS = Math.min(120000, Math.max(5000, Number(process.env.BLIND_BOX_STYLE_SELECTION_TIMEOUT_MS) || 25000));
const BLIND_BOX_STYLE_PROMPT_SUMMARY_CHARS = 60;
const LUCKY_DRAW_STYLE_COUNT = 5;
const BLIND_BOX_TOP_STYLE_LIMIT = LUCKY_DRAW_STYLE_COUNT;
const BLIND_BOX_RANKED_STYLE_LIMIT = LUCKY_DRAW_STYLE_COUNT * 2 + 2;
const BLIND_BOX_PREFERENCE_MAX_LENGTH = 60;
const DRAW_CARD_MIN_STYLE_COUNT = 1;
const DRAW_CARD_MAX_STYLE_COUNT = 6;
const DRAW_CARD_DEFAULT_STYLE_COUNT = 2;
const BODY_BOOK_SIZE = "1024x1024";
const BODY_BOOK_GENERATION_MODE = String(process.env.BODY_BOOK_GENERATION_MODE || "mock").trim().toLowerCase();
const BODY_BOOK_MOCK_MODE = BODY_BOOK_GENERATION_MODE !== "live";
const BODY_BOOK_BILLING_ENABLED = !["0", "false", "no", "off"].includes(String(process.env.BODY_BOOK_BILLING_ENABLED || "true").trim().toLowerCase());
const BODY_BOOK_MOCK_PROVIDER = { id: "body-book-mock", name: "开发模拟", model: "mock" };
const BODY_BOOK_PARTS = [
  { key: "head", chinese: "头", english: "Head", copy: "This is my head. 这是我的头。" },
  { key: "eyes", chinese: "眼睛", english: "Eyes", copy: "I see with my eyes. 我用眼睛看世界。" },
  { key: "ears", chinese: "耳朵", english: "Ears", copy: "I hear with my ears. 我用耳朵听声音。" },
  { key: "nose", chinese: "鼻子", english: "Nose", copy: "I smell with my nose. 我用鼻子闻一闻。" },
  { key: "mouth", chinese: "嘴巴", english: "Mouth", copy: "I smile with my mouth. 我用嘴巴笑一笑。" },
  { key: "cheeks", chinese: "脸颊", english: "Cheeks", copy: "These are my cheeks. 这是我的脸颊。" },
  { key: "chin", chinese: "下巴", english: "Chin", copy: "This is my chin. 这是我的下巴。" },
  { key: "hair", chinese: "头发", english: "Hair", copy: "This is my hair. 这是我的头发。" },
  { key: "teeth", chinese: "牙齿", english: "Teeth", copy: "I brush my teeth. 我会刷牙。" },
  { key: "arms", chinese: "手臂", english: "Arms", copy: "These are my arms. 这是我的手臂。" },
  { key: "hands", chinese: "手", english: "Hands", copy: "My hands can touch. 我的小手会触摸。" },
  { key: "fingers", chinese: "手指", english: "Fingers", copy: "These are my fingers. 这是我的手指。" },
  { key: "legs", chinese: "腿", english: "Legs", copy: "These are my legs. 这是我的腿。" },
  { key: "feet", chinese: "脚", english: "Feet", copy: "My feet help me walk. 我用小脚走路。" },
  { key: "toes", chinese: "脚趾", english: "Toes", copy: "These are my toes. 这是我的脚趾。" },
  { key: "tummy", chinese: "肚子", english: "Tummy", copy: "This is my tummy. 这是我的小肚子。" },
  { key: "knees", chinese: "膝盖", english: "Knees", copy: "My knees can bend. 我的小膝盖会弯曲。" }
];
const PAIRED_PRESET_LAYOUT_VERSION = "paired-preset-v2";
const LEGACY_BODY_BOOK_LAYOUT_VERSION = "legacy-v1";
const PAIRED_PRESET_BOOK_PARTS = {
  body: [
    ["head", "头部", "Head", "This is my head. 这是我的头部。"],
    ["eyes", "眼睛", "Eyes", "These are my eyes. 这是我的眼睛。"],
    ["ears", "耳朵", "Ears", "These are my ears. 这是我的耳朵。"],
    ["nose", "鼻子", "Nose", "This is my nose. 这是我的鼻子。"],
    ["mouth", "嘴巴", "Mouth", "This is my mouth. 这是我的嘴巴。"],
    ["hands", "手", "Hands", "These are my hands. 这是我的手。"],
    ["feet", "脚", "Feet", "These are my feet. 这是我的脚。"],
    ["tummy", "肚子", "Tummy", "This is my tummy. 这是我的小肚子。"]
  ],
  transport: [
    ["car", "汽车", "Car"], ["bus", "公交车", "Bus"], ["train", "火车", "Train"], ["airplane", "飞机", "Airplane"],
    ["boat", "小船", "Boat"], ["bicycle", "自行车", "Bicycle"], ["truck", "卡车", "Truck"], ["ambulance", "救护车", "Ambulance"],
    ["excavator", "挖掘机", "Excavator", "This is an excavator. 这是一辆挖掘机。"],
    ["police-car", "警车", "Police Car", "This is a police car. 这是一辆警车。"],
    ["fire-truck", "消防车", "Fire Truck", "This is a fire truck. 这是一辆消防车。"],
    ["metro", "地铁", "Metro", "This is a metro. 这是一辆地铁。"],
    ["motorcycle", "摩托车", "Motorcycle", "This is a motorcycle. 这是一辆摩托车。"]
  ].map(([key, chinese, english, copy]) => [key, chinese, english, copy ?? `This is a ${english}. 这是一辆${chinese}。`]),
  animal: [
    ["cat", "小猫", "Cat"], ["dog", "小狗", "Dog"], ["rabbit", "兔子", "Rabbit"], ["horse", "马", "Horse"],
    ["cow", "奶牛", "Cow"], ["duck", "小鸭", "Duck"], ["elephant", "大象", "Elephant"], ["lion", "狮子", "Lion"]
  ].map(([key, chinese, english]) => [key, chinese, english, `Hello, ${english}! 你好，${chinese}！`])
};
const PAIRED_PRESET_BOOK_THEME_IDS = new Set(Object.keys(PAIRED_PRESET_BOOK_PARTS));
const BASE_BOOK_THEME_DEFINITIONS = [
  { id: "body", name: "身体认知书", englishName: "My First Body Book", title: "我的第一本身体认知书", parts: BODY_BOOK_PARTS },
  { id: "career", name: "职业认知书", englishName: "My First Jobs", title: "我的第一本职业认知书", parts: [
    ["doctor", "医生", "Doctor"], ["teacher", "老师", "Teacher"], ["firefighter", "消防员", "Firefighter"], ["chef", "厨师", "Chef"], ["police", "警察", "Police Officer"], ["engineer", "工程师", "Engineer"], ["scientist", "科学家", "Scientist"], ["artist", "艺术家", "Artist"], ["dentist", "牙医", "Dentist"], ["gardener", "园丁", "Gardener"], ["writer", "作家", "Writer"], ["singer", "歌手", "Singer"],
    ["astronaut", "宇航员", "Astronaut"], ["pilot", "飞行员", "Pilot"], ["carpenter", "木匠", "Carpenter"], ["fisherman", "渔夫", "Fisherman"], ["athlete", "运动员", "Athlete"], ["soldier", "军人", "Soldier"], ["magician", "魔术师", "Magician"],
    ["veterinarian", "兽医", "Veterinarian"], ["baker", "面包师", "Baker"], ["nurse", "护士", "Nurse"], ["dancer", "舞蹈家", "Dancer"], ["hairdresser", "理发师", "Hairdresser"], ["farmer", "农夫", "Farmer"], ["bus-driver", "公交车司机", "Bus Driver"], ["courier", "快递员", "Courier"]
  ].map(([key, chinese, english]) => ({ key, chinese, english, copy: `I can be a ${english}. 我可以成为${chinese}。` })) },
  { id: "color", name: "颜色认知书", englishName: "My First Colors", title: "我的第一本颜色认知书", parts: [
    ["red", "红色", "Red"], ["orange", "橙色", "Orange"], ["yellow", "黄色", "Yellow"], ["green", "绿色", "Green"], ["blue", "蓝色", "Blue"], ["purple", "紫色", "Purple"], ["pink", "粉色", "Pink"], ["black", "黑色", "Black"], ["white", "白色", "White"], ["brown", "棕色", "Brown"], ["gray", "灰色", "Gray"]
  ].map(([key, chinese, english]) => ({ key, chinese, english, copy: `This is ${english}. 这是${chinese}。` })) },
  { id: "emotion", name: "情绪认知书", englishName: "My First Feelings", title: "我的第一本情绪认知书", parts: [
    ["happy", "开心", "Happy"], ["sad", "难过", "Sad"], ["angry", "生气", "Angry"], ["surprised", "惊讶", "Surprised"], ["scared", "害怕", "Scared"], ["shy", "害羞", "Shy"], ["excited", "兴奋", "Excited"], ["calm", "平静", "Calm"], ["proud", "自豪", "Proud"], ["sleepy", "困倦", "Sleepy"], ["curious", "好奇", "Curious"], ["upset", "委屈", "Upset"], ["expectant", "期待", "Expectant"], ["bored", "无聊", "Bored"], ["confused", "困惑", "Confused"], ["loving", "友爱", "Loving"]
  ].map(([key, chinese, english]) => ({ key, chinese, english, copy: `I feel ${english}. 我感到${chinese}。` })) },
  { id: "transport", name: "交通工具认知书", englishName: "My First Vehicles", title: "我的第一本交通工具认知书", parts: [
    ["car", "汽车", "Car"], ["bus", "公交车", "Bus"], ["train", "火车", "Train"], ["airplane", "飞机", "Airplane"], ["boat", "小船", "Boat"], ["bicycle", "自行车", "Bicycle"], ["truck", "卡车", "Truck"], ["taxi", "出租车", "Taxi"], ["ambulance", "救护车", "Ambulance"], ["metro", "地铁", "Metro"], ["ship", "轮船", "Ship"], ["helicopter", "直升机", "Helicopter"], ["fire-truck", "消防车", "Fire Truck"], ["school-bus", "校车", "School Bus"], ["tractor", "拖拉机", "Tractor"], ["cable-car", "缆车", "Cable Car"]
  ].map(([key, chinese, english]) => ({ key, chinese, english, copy: `This is a ${english}. 这是一辆${chinese}。` })) },
  { id: "animal", name: "动物认知书", englishName: "My First Animals", title: "我的第一本动物认知书", parts: [
    ["cat", "小猫", "Cat"], ["dog", "小狗", "Dog"], ["rabbit", "兔子", "Rabbit"], ["horse", "马", "Horse"], ["cow", "奶牛", "Cow"], ["duck", "小鸭", "Duck"], ["goldfish", "金鱼", "Goldfish"], ["turtle", "乌龟", "Turtle"], ["monkey", "猴子", "Monkey"], ["bear", "小熊", "Bear"], ["lion", "狮子", "Lion"], ["elephant", "大象", "Elephant"], ["giraffe", "长颈鹿", "Giraffe"], ["penguin", "企鹅", "Penguin"], ["butterfly", "蝴蝶", "Butterfly"], ["sheep", "小羊", "Sheep"]
  ].map(([key, chinese, english]) => ({ key, chinese, english, copy: `Hello, ${english}! 你好，${chinese}！` })) },
  { id: "daily", name: "日常行为认知书", englishName: "My First Daily Routines", title: "我的第一本日常行为认知书", parts: [
    { key: "wake-up", chinese: "起床", english: "Wake Up", copy: "I can wake up. 我会起床。" },
    { key: "wash-face", chinese: "洗脸", english: "Wash Face", copy: "I can wash my face. 我会洗脸。" },
    { key: "brush-teeth", chinese: "刷牙", english: "Brush Teeth", copy: "I can brush my teeth. 我会刷牙。" },
    { key: "get-dressed", chinese: "穿衣", english: "Get Dressed", copy: "I can get dressed. 我会穿衣。" },
    { key: "put-on-shoes", chinese: "穿鞋", english: "Put On Shoes", copy: "I can put on my shoes. 我会穿鞋。" },
    { key: "eat", chinese: "吃饭", english: "Eat", copy: "I can eat. 我会吃饭。" },
    { key: "drink-water", chinese: "喝水", english: "Drink Water", copy: "I can drink water. 我会喝水。" },
    { key: "wash-hands", chinese: "洗手", english: "Wash Hands", copy: "I can wash my hands. 我会洗手。" },
    { key: "play", chinese: "玩耍", english: "Play", copy: "I can play. 我会玩耍。" },
    { key: "read", chinese: "阅读", english: "Read", copy: "I can read. 我会阅读。" },
    { key: "tidy-up", chinese: "收拾玩具", english: "Tidy Up", copy: "I can tidy up. 我会收拾玩具。" },
    { key: "say-hello", chinese: "打招呼", english: "Say Hello", copy: "I can say hello. 我会打招呼。" },
    { key: "bath", chinese: "洗澡", english: "Bath Time", copy: "I can take a bath. 我会洗澡。" },
    { key: "sleep", chinese: "睡觉", english: "Sleep", copy: "I can sleep. 我会睡觉。" },
    { key: "comb-hair", chinese: "梳头", english: "Comb Hair", copy: "I can comb my hair. 我会梳头。" },
    { key: "go-for-a-walk", chinese: "散步", english: "Go for a Walk", copy: "I can go for a walk. 我会散步。" }
  ] },
  { id: "kindergarten", name: "入园适应绘本", englishName: "My First Day at Kindergarten", title: "我的入园第一天", parts: [
    ["first-day", "今天，我要去幼儿园啦", "My First Day", "今天，我要去幼儿园啦！", "Today is my first day at kindergarten."],
    ["wake-up", "起床啦", "Wake Up", "早晨到了，我精神满满地起床啦。", "Good morning, I wake up feeling ready."],
    ["wash-and-dress", "洗漱穿衣", "Get Ready", "洗洗脸，穿好衣服，我准备好了。", "I wash up and get dressed."],
    ["backpack", "背上小书包", "My Backpack", "背上小书包，出发去幼儿园。", "My little backpack is ready to go."],
    ["arrive", "到了幼儿园", "Here We Are", "到了幼儿园，我好奇地看一看。", "Here we are at kindergarten."],
    ["goodbye", "和家人说再见", "See You Later", "我和家人抱一抱，说一声待会儿见。", "A hug, then see you later."],
    ["teacher", "老师欢迎我", "Hello, Teacher", "老师笑着欢迎我，我觉得很安心。", "My teacher welcomes me."],
    ["cubby", "找到我的小柜子", "My Little Cubby", "这是我的小柜子，我会把东西放好。", "This little cubby is mine."],
    ["friends", "认识新朋友", "New Friends", "我认识了新朋友，我们一起打招呼。", "Hello, new friends!"],
    ["play", "一起玩游戏", "Play Together", "我们一起搭积木，玩得真开心。", "We play together."],
    ["snack", "点心时间", "Snack Time", "点心时间到了，我慢慢品尝。", "It is snack time."],
    ["lunch", "洗手吃午餐", "Lunch Time", "小手洗干净，午餐香喷喷。", "Clean hands, then lunch."],
    ["outdoor", "户外活动", "Outdoor Play", "到户外跑一跑、跳一跳。", "Time to play outside."],
    ["nap", "午睡时间", "Nap Time", "午睡时，我抱着小被子安静休息。", "I rest quietly at nap time."],
    ["miss-home", "想家时，我可以找老师", "I Can Ask for Help", "想家时，我可以找老师抱一抱、说一说。", "When I miss home, my teacher can help."],
    ["pickup", "家人来接我，明天见", "See You Tomorrow", "家人来接我啦。今天真棒，明天见！", "My family is here. See you tomorrow!" ]
  ].map(([key, chinese, english, copy, englishCopy]) => ({ key, chinese, english, copy, englishCopy, story: copy })) }
].map((theme) => ({
  ...theme,
  themeCategory: theme.id === "kindergarten" ? "picturebook" : "realistic"
}));
const CARTOON_THEME_SUFFIX = "-cartoon";
const CARTOON_BOOK_THEME_DEFINITIONS = BASE_BOOK_THEME_DEFINITIONS
  .filter((theme) => theme.id !== "kindergarten")
  .map((theme) => ({
    ...theme,
    id: `${theme.id}${CARTOON_THEME_SUFFIX}`,
    baseThemeId: theme.id,
    visualVariant: "animated-3d-cartoon",
    themeCategory: "cartoon",
    name: `${theme.name}（动画卡通版）`,
    englishName: `${theme.englishName} · Cartoon Edition`,
    title: `${theme.title}（动画卡通版）`
  }));
const BOOK_THEME_DEFINITIONS = [...BASE_BOOK_THEME_DEFINITIONS, ...CARTOON_BOOK_THEME_DEFINITIONS];
const BODY_BOOK_PROMPT_PROFILES = {
  body: {
    coverScene: "the baby naturally pointing to or touching several body-part cues, with a few restrained arrows and tiny learning markers",
    cardScene: "a close, natural baby pose in which the requested body part is unmistakably visible; use one restrained dotted arrow to that body part",
    accents: "warm cream, sage green, and soft apricot",
    icons: "simple body-part learning symbols"
  },
  career: {
    coverScene: "the baby in one charming, soft-fabric career outfit, with a small matching prop and a few floating career symbols",
    cardScene: "the baby in a child-safe, soft-fabric version of the requested profession's outfit, doing one natural action with one simple matching prop",
    accents: "soft sky blue, coral, sunny yellow, and warm cream",
    icons: "small career tools and symbols"
  },
  color: {
    coverScene: "the baby in a playful but refined rainbow color-block outfit, surrounded by six clearly separated, friendly everyday objects in different natural rainbow colors; each object is a crisp white-outline cutout on a pure white page",
    cardScene: "the baby wearing the requested color as the clear outfit color and naturally interacting with several matching-color learning objects; the requested color must be unmistakable",
    accents: "the requested color only, plus restrained warm-cream paper texture; keep the page background pure white",
    icons: "matching-color everyday objects, fruits, animals, plants, toys, and simple color swatches"
  },
  emotion: {
    coverScene: "a warm, expressive baby portrait with a small, calm ring of simple emotion symbols around the baby",
    cardScene: "a close baby portrait showing the requested emotion clearly and gently through facial expression, clothing, and an active natural pose; no exaggerated or distressing expression",
    accents: "soft peach, butter yellow, pale blue, and warm cream",
    icons: "small, friendly emotion symbols such as stars, clouds, hearts, or smile marks"
  },
  transport: {
    coverScene: "the baby with six clearly separated photographs of real, full-size vehicles floating as clean cutouts on a white page; never use toy, miniature, ride-on, cartoon, illustrated, or CGI vehicles; no road scene or cluttered environment",
    cardScene: "the baby safely playing with one clearly recognizable child-safe toy version of the requested vehicle; never show the baby inside, riding, sitting in, or near any real full-size vehicle",
    accents: "soft primary colors and pale blue; keep the page background pure solid white with generous white space, never cream, beige, or ivory",
    icons: "small transport symbols and movement marks"
  },
  animal: {
    coverScene: "the baby surrounded by six friendly, clearly separated photographs of real living animals with natural fur, feathers, or skin texture, presented as clean cutouts with generous white space; never use plush, toy, cartoon, illustrated, or CGI animals",
    cardScene: "the baby wearing a soft, child-safe costume inspired by the requested animal and making one gentle animal-like action beside a large, clearly recognizable real living animal photograph; never use a plush, toy, cartoon, illustrated, or CGI animal",
    accents: "leaf green, sunshine yellow, pale blue, and warm cream",
    icons: "small animal footprints, leaves, and matching nature symbols"
  },
  daily: {
    coverScene: "the baby in a cheerful everyday moment, surrounded by six clearly separated daily-routine objects floating on a white page",
    cardScene: "the baby doing the requested daily routine in its own specific, safe, natural action and suitable clothing; show only a few clearly separated matching objects and no realistic room scene",
    accents: "soft pastel blue, peach, butter yellow, and warm cream",
    icons: "small daily-routine objects and gentle action marks"
  },
  kindergarten: {
    coverScene: "a warm, original handmade picture-book cover: the child proudly holding a small backpack beside a friendly kindergarten gate, with hand-painted paper textures, washi tape, crayon stars, and a simple sun",
    cardScene: "one continuous moment from the child's first day at kindergarten, with the child as the clear hero and only simple, friendly hand-drawn teacher or classmate supporting characters when needed",
    accents: "warm cream paper, coral red, butter yellow, sky blue, leafy green, and hand-torn pastel paper accents",
    icons: "small hand-drawn stickers, crayon stars, hearts, suns, dots, and washi-tape details"
  }
};
const BODY_BOOK_PRESET_PAGE_ART_DIRECTIONS = {
  head: "a hand-drawn crop showing only hair, hairline, forehead, and at most a small sliver of eyebrows; do not show a complete face, eyes, nose, mouth, cheeks, ears, neck, clothes, or any body",
  eyes: "a hand-drawn close-up of only a child's pair of eyes and the smallest surrounding skin area; do not show a full face or head",
  ears: "a hand-drawn close-up of one child's ear only, with just a small neutral area of surrounding skin; do not show a head, face, hair, hand, or whole child",
  nose: "a hand-drawn close-up of only a child's nose and the smallest surrounding skin area; do not show a full face or head",
  mouth: "a hand-drawn close-up of only a child's mouth and the smallest surrounding skin area; do not show a full face or head",
  hands: "a hand-drawn close-up of two small child hands only, without arms, face, head, or body",
  feet: "a hand-drawn close-up of two small child feet only, without legs, face, head, or body",
  tummy: "a hand-drawn close-up of only a child's round tummy, cropped tightly so that no face, head, limbs, or whole child appears",
  "transport:car": "a clean studio photo cutout of one red family sedan car, shown complete in three-quarter side view on a pure white background",
  "transport:bus": "a clean studio photo cutout of one yellow city bus, shown complete in side view on a pure white background",
  "transport:train": "a clean studio photo cutout of one blue passenger train locomotive, shown complete in side view on a pure white background",
  "transport:airplane": "a clean studio photo cutout of one white passenger airplane, shown complete in side view on a pure white background",
  "transport:boat": "a clean studio photo cutout of one small sailboat, shown complete in side view on a pure white background",
  "transport:bicycle": "a clean studio photo cutout of one children's bicycle, shown complete in side view on a pure white background",
  "transport:truck": "a clean studio photo cutout of one orange dump truck, shown complete in side view on a pure white background",
  "transport:ambulance": "a clean studio photo cutout of one white ambulance with red markings, shown complete in side view on a pure white background",
  "transport:excavator": "a clean studio photo cutout of one yellow hydraulic excavator with caterpillar tracks, a long digging arm, and a bucket, shown complete in side view on a pure white background",
  "transport:police-car": "a clean studio photo cutout of one black-and-white police car with a red-and-blue light bar on the roof, shown complete in three-quarter side view on a pure white background",
  "transport:fire-truck": "a clean studio photo cutout of one red fire truck with a ladder on the roof and fire-service equipment, shown complete in side view on a pure white background",
  "transport:metro": "a clean studio photo cutout of one silver metro train with a blue stripe, shown complete in three-quarter side view on a pure white background",
  "transport:motorcycle": "a clean studio photo cutout of one red motorcycle with two wheels and a headlight, shown complete in side view on a pure white background"
};
const DEFAULT_DRAW_CARD_WEIGHT = 100;
const SUBJECT_PERSON = "person";
const SUBJECT_PET = "pet";
const SUBJECT_MIXED = "mixed";
const SUBJECT_OTHER = "other";
const SUBJECT_UNKNOWN = "unknown";
const SUBJECT_BOTH = "both";
const VISIT_SESSION_TIMEOUT_MS = 90 * 1000;
const ADMIN_VISIT_RECORD_LIMIT = 50;
const PUBLIC_EXPERIENCE_CONFIGS = {
  "draw-card": {
    experienceType: "draw-card",
    label: "抽卡",
    styleGroupName: DRAW_CARD_GROUP_NAME,
    waitingMessage: DRAW_CARD_WAITING_MESSAGE,
    successMessage: DRAW_CARD_SUCCESS_MESSAGE,
    failureMessage: DRAW_CARD_FAILURE_MESSAGE,
    partialMessage: DRAW_CARD_PARTIAL_MESSAGE,
    unavailableMessage: "抽卡暂时不可用，请稍后再试。",
    missingSessionMessage: "本次抽卡记录不存在或已失效。",
    latestMissingMessage: "当前没有可恢复的抽卡进度。",
    readFailureMessage: "读取抽卡状态失败，请稍后再试。",
    restoreFailureMessage: "恢复抽卡进度失败，请稍后再试。",
    runningLimitMessage: "当前已有进行中的抽卡，请等待这一轮完成。",
    promptSuffix: ""
  },
  "fridge-magnet": {
    experienceType: "fridge-magnet",
    label: "冰箱贴",
    styleGroupName: FRIDGE_MAGNET_GROUP_NAME,
    waitingMessage: "美图正在制作，无需保持当前页面开启，可切到后台，稍后回来查看结果。",
    successMessage: "冰箱贴结果已准备好。",
    failureMessage: "这一轮冰箱贴未能顺利完成，请重新开始。",
    partialMessage: "部分冰箱贴已准备好，本轮未扣次数。",
    unavailableMessage: "冰箱贴暂时不可用，请稍后再试。",
    missingSessionMessage: "本次冰箱贴记录不存在或已失效。",
    latestMissingMessage: "当前没有可恢复的冰箱贴进度。",
    readFailureMessage: "读取冰箱贴状态失败，请稍后再试。",
    restoreFailureMessage: "恢复冰箱贴进度失败，请稍后再试。",
    runningLimitMessage: "当前已有进行中的冰箱贴，请等待这一轮完成。",
    promptSuffix: ""
  },
  "body-book": {
    experienceType: "body-book",
    label: "宝宝身体认知书",
    styleGroupName: "",
    waitingMessage: "正在制作宝宝身体认知书。",
    successMessage: "宝宝身体认知书已准备好。",
    failureMessage: "认知书图片生成失败，请重试。",
    partialMessage: "部分认知卡已准备好。",
    unavailableMessage: "宝宝身体认知书暂时不可用，请稍后再试。",
    missingSessionMessage: "这本认知书记录不存在或已失效。",
    latestMissingMessage: "当前没有可恢复的认知书进度。",
    readFailureMessage: "读取认知书状态失败，请稍后再试。",
    restoreFailureMessage: "恢复认知书进度失败，请稍后再试。",
    runningLimitMessage: "当前已有一本正在制作的认知书，请等待完成。",
    promptSuffix: ""
  }
};
const UPLOAD_FILE_LIMIT_BYTES = 40 * 1024 * 1024;

let sharpModulePromise;
const visitorRequestLog = new Map();
const ipRequestLog = new Map();
const orderStore = createOrderStore({ dbPath: orderDbPath });
const commerceStore = createCommerceStore({ dbPath: orderDbPath });
const printStore = createPrintStore({ dbPath: orderDbPath });
const agentUpdates = createAgentUpdateService({
  rootDir,
  dataRoot: path.join(rootDir, "data"),
  printStore
});
// 优先显式配置，其次使用随 npm 安装的 ffmpeg-static，最后回退系统 PATH。
async function resolveVideoFfmpegPath() {
  const configured = String(process.env.FFMPEG_PATH || "").trim();
  if (configured) return configured;
  try {
    const ffmpegStatic = await import("ffmpeg-static");
    const binary = ffmpegStatic?.default || ffmpegStatic;
    if (typeof binary === "string" && binary) return binary;
  } catch {
    // 未安装 ffmpeg-static，继续使用系统 ffmpeg。
  }
  return "ffmpeg";
}

// 视频工坊结尾页封面：用模板图（图一）+ 第 6 个任务转绘结果（图二）生成冰箱贴成品图。
const VIDEO_COVER_PROMPT = "把图一中亚克力冰箱贴内的图片，替换成图二，比例2:3";
const VIDEO_COVER_SIZE = "1024x1536";
const VIDEO_COVER_WAIT_LIMIT_MS = 8 * 60 * 1000;
const VIDEO_COVER_POLL_INTERVAL_MS = 1500;

async function createVideoCoverJob({ templatePath, templateName, templateMime, resultPath }) {
  const providers = getImageProviders();
  const settings = await readAppSettings();
  const provider = resolveImageProvider("", providers, settings);
  if (!provider) throw createHttpError(503, "暂无可用的生图服务，请稍后再试。");
  const providerChain = getProviderFallbackChain("", providers, settings);

  const [templateBuffer, resultBuffer] = await Promise.all([
    readFile(templatePath),
    readFile(resultPath)
  ]);
  const resultMime = mimeForExtension(path.extname(String(resultPath || "")).toLowerCase()) || "image/png";
  const coverJobId = randomUUID();
  const files = [
    {
      fieldname: "image",
      originalname: String(templateName || path.basename(templatePath)),
      mimetype: String(templateMime || "image/png"),
      size: templateBuffer.length,
      buffer: templateBuffer
    },
    {
      fieldname: "image",
      originalname: path.basename(String(resultPath || "result.png")),
      mimetype: resultMime,
      size: resultBuffer.length,
      buffer: resultBuffer
    }
  ];

  const originalReferences = await persistImageJobReferences(coverJobId, files);
  const now = new Date().toISOString();
  const telemetry = {
    styleId: "video-workshop-cover",
    styleName: "视频工坊·结尾页封面",
    requestedProviderIdRaw: provider.id,
    requestedProvider: toTelemetryProvider(provider),
    providerChain: toTelemetryProviderList(providerChain)
  };
  await saveImageJob({
    jobId: coverJobId,
    experienceType: "video-workshop",
    status: "queued",
    message: "视频工坊结尾页封面已提交。",
    result: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    prompt: VIDEO_COVER_PROMPT,
    size: VIDEO_COVER_SIZE,
    referenceCount: files.length,
    originalReferences,
    styleId: "video-workshop-cover",
    styleName: "视频工坊·结尾页封面",
    styleGroupId: "video-workshop",
    styleGroupName: "视频工坊",
    provider: { id: provider.id, name: provider.name, model: provider.model },
    mode: "edit",
    ownerAdmin: true,
    visibility: "admin",
    telemetry
  });
  runImageJob({
    jobId: coverJobId,
    body: {
      size: VIDEO_COVER_SIZE,
      quality: "medium",
      output_format: "png",
      background: "opaque",
      moderation: "auto"
    },
    files,
    outputFormat: "png",
    prompt: VIDEO_COVER_PROMPT,
    provider,
    providers: providerChain,
    telemetry
  }).catch((error) => console.error("Video workshop cover generation failed.", error));
  return coverJobId;
}

async function waitForVideoCover(coverJobId, { onProgress } = {}) {
  const deadline = Date.now() + VIDEO_COVER_WAIT_LIMIT_MS;
  while (Date.now() < deadline) {
    const job = await readImageJob(coverJobId);
    if (!job) throw new Error("结尾页封面任务不存在。");
    if (job.status === "succeeded") {
      const file = await resolveJobImageFile(job);
      if (!file) throw new Error("结尾页封面结果图缺失。");
      return file;
    }
    if (job.status === "failed" || job.status === "cancelled") {
      throw new Error(String(job.error || job.message || "结尾页封面生成失败。"));
    }
    if (typeof onProgress === "function") {
      await onProgress(Number(job.progress || 0), String(job.message || ""));
    }
    await new Promise((resolve) => setTimeout(resolve, VIDEO_COVER_POLL_INTERVAL_MS));
  }
  throw new Error("结尾页封面生成超时。");
}

const videoWorkshop = createVideoWorkshop({
  rootDir,
  dataRoot: path.join(rootDir, "data", "private-video-workshop"),
  ffmpegPath: await resolveVideoFfmpegPath(),
  createCoverJob: createVideoCoverJob,
  waitForCover: waitForVideoCover
});
await videoWorkshop.init();
setInterval(() => {
  try {
    printStore.requeueStaleJobs();
    printStore.expireStaleCustomJobs();
  } catch (error) {
    console.error("[print] 重置超时打印任务失败", error);
  }
}, 60 * 1000).unref?.();
commerceStore.releaseCompletedReferralPayments();
try {
  commerceStore.settleExpiredMerchantSignupGrants();
} catch (error) {
  console.error("[commerce] 结算商户代付新客奖励失败", error);
}
setInterval(() => {
  try {
    commerceStore.settleExpiredMerchantSignupGrants();
  } catch (error) {
    console.error("[commerce] 结算商户代付新客奖励失败", error);
  }
}, 5 * 60 * 1000).unref?.();
const merchantStore = createMerchantStore({ filePath: merchantDataPath });

const app = express();
const port = Number(process.env.PORT || 3000);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: UPLOAD_FILE_LIMIT_BYTES },
  fileFilter: (_req, file, cb) => {
    const allowed = new Set(["image/jpeg", "image/png", "image/webp", "image/svg+xml"]);
    const ok = allowed.has(file.mimetype);
    cb(ok ? null : new Error("UNSUPPORTED_IMAGE_TYPE"), ok);
  }
});
const scanUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = new Set(["image/jpeg", "image/png", "image/webp"]);
    const ok = allowed.has(file.mimetype);
    cb(ok ? null : new Error("UNSUPPORTED_IMAGE_TYPE"), ok);
  }
});
const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    cb(null, true);
  }
});
const activeImageJobs = new Map();
const queuedImageJobRuns = new Map();
const queuedImageJobIds = new Set();
let imageQueuePumpScheduled = false;
let imageQueuePumpRunning = false;
// 同时运行的生图任务数上限，默认 6，可通过环境变量调整。
const IMAGE_JOB_CONCURRENCY = (() => {
  const parsed = Number.parseInt(String(process.env.IMAGE_JOB_CONCURRENCY || ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 6;
})();
let activeImageJobRunCount = 0;
const IMAGE_JOB_TIMEOUT_MS = 3 * 60 * 1000;
const imageJobWatchdogTimers = new Map();
const imageJobDurationSamples = new Map();
// 供应商临时降级机制：当某供应商在 1 小时内因自身原因报错达到阈值次数后，
// 该供应商的优先级会被临时下调到最低（仍保留为最后兜底），窗口过后自动恢复。
const IMAGE_PROVIDER_DEMOTION_THRESHOLD = 2;
const IMAGE_PROVIDER_DEMOTION_WINDOW_MS = 60 * 60 * 1000;
// 进程内健康状态（不落盘，重启即重置）：
// providerId -> { failures: Array<{ at: number }> }，仅记录“供应商自身原因”的失败。
const providerHealthState = new Map();
const BODY_BOOK_SHOWCASE_REFERENCE_FILENAME = "reference";
const drawCardSessionSyncLocks = new Map();
const bodyBookSessionSyncLocks = new Map();
const orderOriginalBundleBuilds = new Map();
const ORDER_ORIGINAL_BUNDLE_VERSION = "zip-v5-back-cover";
const COLOR_BOOK_PRINT_BLEED_RATIO = 0.035;
const COLOR_BOOK_PRINT_BUNDLE_VERSION = "color-bleed-v1";

function nowMs() {
  return Date.now();
}

function elapsedMs(startMs) {
  return Math.max(0, Math.round(nowMs() - Number(startMs || 0)));
}

// 性能诊断开关：PERF_LOG=1 时打印每次任务列表请求的分段耗时，
// 其它接口仅在超过 PERF_SLOW_MS（默认 800ms）时打印一行慢请求日志。
const PERF_LOG_ENABLED = String(process.env.PERF_LOG || "") === "1";
const PERF_SLOW_MS = Math.max(100, Number(process.env.PERF_SLOW_MS || 800));

async function measurePerf(timings, label, task) {
  const startedAt = process.hrtime.bigint();
  try {
    return await task();
  } finally {
    timings[label] = Number(process.hrtime.bigint() - startedAt) / 1e6;
  }
}

function normalizeTelemetryNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeTelemetryText(value, maxLength = 240) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > maxLength ? `${text.slice(0, Math.max(0, maxLength - 1))}…` : text;
}

function toTelemetryProvider(provider) {
  if (!provider || typeof provider !== "object") return null;
  const id = String(provider.id || "").trim();
  const name = String(provider.name || "").trim();
  const model = String(provider.model || "").trim();
  if (!id && !name && !model) return null;
  return { id, name, model };
}

function toTelemetryProviderList(providers) {
  return Array.isArray(providers) ? providers.map((provider) => toTelemetryProvider(provider)).filter(Boolean) : [];
}

function toTelemetryProviderAttempts(attempts) {
  return Array.isArray(attempts)
    ? attempts
        .map((attempt) => {
          const provider = toTelemetryProvider(attempt?.provider || attempt);
          const status = String(attempt?.status || "").trim().toLowerCase();
          if (!provider && !status) return null;
          return {
            provider,
            endpoint: String(attempt?.endpoint || "").trim(),
            status: status || "failed",
            durationMs: normalizeTelemetryNumber(attempt?.durationMs),
            statusCode: normalizeTelemetryNumber(attempt?.statusCode),
            message: normalizeTelemetryText(attempt?.message, 180)
          };
        })
        .filter(Boolean)
    : [];
}

function summarizeDrawCardJobStatuses(items) {
  const summary = {
    total: Array.isArray(items) ? items.length : 0,
    queued: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0
  };
  (items || []).forEach((item) => {
    const status = String(item?.status || "queued");
    if (Object.prototype.hasOwnProperty.call(summary, status)) {
      summary[status] += 1;
    }
  });
  return summary;
}

function logDrawCardTelemetry(event, fields = {}) {
  const payload = {
    type: "draw_card_telemetry",
    event: String(event || ""),
    at: new Date().toISOString()
  };

  Object.entries(fields).forEach(([key, value]) => {
    if (value === undefined) return;
    payload[key] = value;
  });

  console.log(JSON.stringify(payload));
}

function beginDrawCardRequestTelemetry(req, _res, next) {
  req.drawCardRequestStartedAtMs = nowMs();
  req.drawCardTraceId = String(req.get("x-draw-trace-id") || "").trim() || randomUUID();
  logDrawCardTelemetry("request_arrived", {
    traceId: req.drawCardTraceId,
    method: req.method,
    path: req.originalUrl || req.url,
    ip: req.ip || ""
  });
  next();
}

function parseDrawCardClientMetrics(body) {
  const safeBody = body && typeof body === "object" ? body : {};
  const wasCompressedRaw = String(safeBody.clientWasCompressed || "").trim().toLowerCase();
  return {
    prepareReferenceMs: normalizeTelemetryNumber(safeBody.clientPrepareReferenceMs),
    originalBytes: normalizeTelemetryNumber(safeBody.clientOriginalFileBytes),
    uploadedBytes: normalizeTelemetryNumber(safeBody.clientUploadedFileBytes),
    originalWidth: normalizeTelemetryNumber(safeBody.clientOriginalWidth),
    originalHeight: normalizeTelemetryNumber(safeBody.clientOriginalHeight),
    uploadedWidth: normalizeTelemetryNumber(safeBody.clientUploadedWidth),
    uploadedHeight: normalizeTelemetryNumber(safeBody.clientUploadedHeight),
    wasCompressed: ["1", "true", "yes"].includes(wasCompressedRaw)
  };
}

function parseSelectedStyleIds(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => String(item || "").trim())
      .filter(Boolean)
      .filter((item, index, list) => list.indexOf(item) === index);
  }

  const raw = String(value || "").trim();
  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parseSelectedStyleIds(parsed);
    }
  } catch {}

  return raw
    .split(",")
    .map((item) => String(item || "").trim())
    .filter(Boolean)
    .filter((item, index, list) => list.indexOf(item) === index);
}

function normalizeDrawCardCount(value, fallback = DRAW_CARD_DEFAULT_STYLE_COUNT) {
  const next = Math.round(Number(value));
  const safeFallback = Math.min(Math.max(Math.round(Number(fallback) || DRAW_CARD_DEFAULT_STYLE_COUNT), DRAW_CARD_MIN_STYLE_COUNT), DRAW_CARD_MAX_STYLE_COUNT);
  if (!Number.isFinite(next)) return safeFallback;
  return Math.min(Math.max(next, DRAW_CARD_MIN_STYLE_COUNT), DRAW_CARD_MAX_STYLE_COUNT);
}

function normalizeUserSelectedSubject(value) {
  const raw = String(value || "").trim().toLowerCase();
  const personValues = new Set(["person", "people", "human", "portrait", "人物", "人像", "仅人物"]);
  const petValues = new Set(["pet", "animal", "cat", "dog", "宠物", "动物", "猫", "狗", "仅宠物"]);
  const mixedValues = new Set(["mixed", "both", "person_and_pet", "pet_and_person", "person-pet", "人+宠", "人物宠物", "人和宠物"]);
  const otherValues = new Set(["other", "unknown", "unclear", "scene", "object", "其他", "其它", "不确定"]);

  if (personValues.has(raw)) return SUBJECT_PERSON;
  if (petValues.has(raw)) return SUBJECT_PET;
  if (mixedValues.has(raw)) return SUBJECT_MIXED;
  if (otherValues.has(raw)) return SUBJECT_OTHER;
  return "";
}

function normalizeBlindBoxPreference(value) {
  return String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, BLIND_BOX_PREFERENCE_MAX_LENGTH);
}

function normalizePublicExperienceType(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return PUBLIC_EXPERIENCE_CONFIGS[normalized] ? normalized : DEFAULT_PUBLIC_EXPERIENCE_TYPE;
}

function getPublicExperienceConfig(value) {
  return PUBLIC_EXPERIENCE_CONFIGS[normalizePublicExperienceType(value)];
}

function buildPublicExperiencePrompt(prompt, config) {
  const basePrompt = String(prompt || "").trim();
  const suffix = String(config?.promptSuffix || "").trim();
  if (!suffix) return basePrompt;
  if (!basePrompt) return suffix;
  return `${basePrompt}\n\n${suffix}`;
}

function clampConfidence(value) {
  const confidence = Number(value);
  if (!Number.isFinite(confidence)) return null;
  return Math.min(Math.max(confidence, 0), 1);
}

function normalizeDrawCardWeight(value) {
  const weight = Math.round(Number(value));
  if (!Number.isFinite(weight)) return DEFAULT_DRAW_CARD_WEIGHT;
  return Math.min(Math.max(weight, 0), 999999);
}

function normalizeDrawCardEnabled(value, fallback = true) {
  if (value === undefined || value === null || value === "") return Boolean(fallback);
  if (typeof value === "boolean") return value;
  const raw = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return Boolean(fallback);
}

function readConfiguredVisionProvider(id) {
  const key = providerEnvKey(id);
  const apiKey = process.env[`VISION_API_${key}_KEY`];
  const baseUrl = normalizeApiProviderBaseUrl(process.env[`VISION_API_${key}_BASE_URL`]);
  if (!isUsableApiKey(apiKey) || !baseUrl) return null;

  return {
    id,
    name: process.env[`VISION_API_${key}_NAME`] || id,
    apiKey,
    baseUrl,
    model: String(process.env[`VISION_API_${key}_MODEL`] || "").trim() || DEFAULT_SUBJECT_CLASSIFIER_MODEL
  };
}

function getConfiguredSubjectClassifierIds() {
  const imageIds = getImageProviders()
    .map((provider) => provider.id)
    .filter((id, index, list) => list.indexOf(id) === index);
  const configuredVisionIds = String(process.env.VISION_API_PROVIDERS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (!configuredVisionIds.length) return imageIds;

  const validIds = Array.from(new Set(configuredVisionIds)).filter(
    (id) => imageIds.includes(id) || Boolean(readConfiguredVisionProvider(id))
  );
  return validIds.length ? validIds : imageIds;
}

function readConfiguredSubjectClassifier(id) {
  const provider = getImageProviders().find((item) => item.id === id);
  const visionProvider = readConfiguredVisionProvider(id);
  if (!provider && !visionProvider) return null;

  return {
    id,
    name: provider?.name || visionProvider?.name || id,
    apiKey: visionProvider?.apiKey || provider.apiKey,
    baseUrl: visionProvider?.baseUrl || provider.baseUrl,
    model: visionProvider?.model || provider.visionModel || DEFAULT_SUBJECT_CLASSIFIER_MODEL
  };
}

function readFallbackOpenAiSubjectClassifier() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!isUsableApiKey(apiKey)) return null;

  return {
    id: "openai",
    name: "OpenAI",
    apiKey,
    baseUrl: String(process.env.OPENAI_RESPONSES_BASE_URL || process.env.OPENAI_BASE_URL || DEFAULT_SUBJECT_CLASSIFIER_BASE_URL).trim(),
    model: String(process.env.OPENAI_VISION_MODEL || DEFAULT_SUBJECT_CLASSIFIER_MODEL).trim() || DEFAULT_SUBJECT_CLASSIFIER_MODEL
  };
}

function getSubjectClassifierConfigs() {
  const classifiers = getConfiguredSubjectClassifierIds().map(readConfiguredSubjectClassifier).filter(Boolean);
  const openAiFallback = readFallbackOpenAiSubjectClassifier();
  if (openAiFallback && !classifiers.some((item) => item.id === openAiFallback.id)) {
    classifiers.push(openAiFallback);
  }
  return classifiers;
}

function getDefaultSubjectClassifierId(classifiers) {
  const configured = String(process.env.VISION_API_PROVIDER || process.env.IMAGE_API_PROVIDER || "").trim();
  if (configured && classifiers.some((classifier) => classifier.id === configured)) return configured;
  return classifiers[0]?.id || "";
}

function getSubjectClassifierSiteKey(classifier) {
  const raw = String(classifier?.baseUrl || "").trim();
  if (!raw) return `id:${String(classifier?.id || "")}`;
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return raw.replace(/\/+$/, "").toLowerCase();
  }
}

function getSubjectClassifierChain(requestedId = "") {
  const classifiers = getSubjectClassifierConfigs();
  if (!classifiers.length) return [];

  const selectedId = String(requestedId || getDefaultSubjectClassifierId(classifiers)).trim();
  const selected = classifiers.find((classifier) => classifier.id === selectedId) || classifiers[0];
  const ordered = [selected].concat(classifiers.filter((classifier) => classifier.id !== selected.id));
  const seenIds = new Set();
  const seenSites = new Set();
  return ordered.filter((classifier) => {
    if (!classifier) return false;
    const id = String(classifier.id || "");
    if (seenIds.has(id)) return false;
    const siteKey = getSubjectClassifierSiteKey(classifier);
    if (siteKey && seenSites.has(siteKey)) return false;
    seenIds.add(id);
    if (siteKey) seenSites.add(siteKey);
    return true;
  });
}

function normalizeDetectedSubject(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return SUBJECT_UNKNOWN;

  const personValues = new Set(["person", "people", "human", "portrait", "人物", "人像"]);
  const petValues = new Set(["pet", "animal", "cat", "dog", "宠物", "动物", "猫", "狗"]);
  const mixedValues = new Set(["mixed", "both", "person_and_pet", "pet_and_person", "组合", "混合"]);
  const otherValues = new Set(["other", "其他", "其它"]);
  const unknownValues = new Set(["unknown", "unclear", "不确定", "未知"]);

  if (personValues.has(raw)) return SUBJECT_PERSON;
  if (petValues.has(raw)) return SUBJECT_PET;
  if (mixedValues.has(raw)) return SUBJECT_MIXED;
  if (otherValues.has(raw)) return SUBJECT_OTHER;
  if (unknownValues.has(raw)) return SUBJECT_UNKNOWN;
  return SUBJECT_UNKNOWN;
}

function normalizeStyleSubjectType(value, fallbackStyle = null) {
  const raw = String(value || "").trim().toLowerCase();
  const personValues = new Set([SUBJECT_PERSON, "human", "人物", "人像"]);
  const petValues = new Set([SUBJECT_PET, "animal", "宠物", "动物"]);
  const bothValues = new Set([SUBJECT_BOTH, SUBJECT_MIXED, "all", "通用", "全部"]);

  if (personValues.has(raw)) return SUBJECT_PERSON;
  if (petValues.has(raw)) return SUBJECT_PET;
  if (bothValues.has(raw)) return SUBJECT_BOTH;
  if (fallbackStyle) return inferLegacyStyleSubjectType(fallbackStyle);
  return SUBJECT_BOTH;
}

function extractResponseText(payload) {
  if (typeof payload?.output_text === "string" && payload.output_text.trim()) {
    return payload.output_text.trim();
  }

  const parts = [];
  for (const item of Array.isArray(payload?.output) ? payload.output : []) {
    for (const content of Array.isArray(item?.content) ? item.content : []) {
      if (typeof content?.text === "string" && content.text.trim()) {
        parts.push(content.text.trim());
        continue;
      }
      if (typeof content?.output_text === "string" && content.output_text.trim()) {
        parts.push(content.output_text.trim());
        continue;
      }
      if (typeof content?.value === "string" && content.value.trim()) {
        parts.push(content.value.trim());
        continue;
      }
      if (typeof content?.text?.value === "string" && content.text.value.trim()) {
        parts.push(content.text.value.trim());
      }
    }
  }

  return parts.join("\n").trim();
}

async function buildSubjectClassifierImagePayload(file) {
  const fallback = {
    mimeType: file.mimetype || "image/jpeg",
    base64: Buffer.from(file.buffer).toString("base64")
  };
  try {
    const sharp = await loadSharpModule();
    if (!sharp) return fallback;
    const resized = await sharp(file.buffer)
      .rotate()
      .resize({
        width: SUBJECT_CLASSIFIER_IMAGE_MAX_DIMENSION,
        height: SUBJECT_CLASSIFIER_IMAGE_MAX_DIMENSION,
        fit: "inside",
        withoutEnlargement: true
      })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: SUBJECT_CLASSIFIER_IMAGE_JPEG_QUALITY, mozjpeg: true })
      .toBuffer();
    return {
      mimeType: "image/jpeg",
      base64: resized.toString("base64")
    };
  } catch (error) {
    console.warn("Subject classifier image resize failed, using original image.", error?.message || error);
    return fallback;
  }
}

function parseSubjectClassificationResult(text) {
  const rawText = String(text || "").trim();
  if (!rawText) {
    return { subject: SUBJECT_UNKNOWN, confidence: null, raw: "" };
  }

  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  const candidate = jsonMatch ? jsonMatch[0] : rawText;

  try {
    const parsed = JSON.parse(candidate);
    const confidence = clampConfidence(parsed?.confidence);
    const subject = normalizeDetectedSubject(parsed?.subject);
    if (confidence !== null && confidence < SUBJECT_CLASSIFIER_CONFIDENCE_THRESHOLD) {
      return { subject: SUBJECT_UNKNOWN, confidence, raw: rawText };
    }
    return { subject, confidence, raw: rawText };
  } catch {
    return { subject: SUBJECT_UNKNOWN, confidence: null, raw: rawText };
  }
}

async function classifyUploadedSubject(file, options = {}) {
  const classifiers = getSubjectClassifierChain(options?.providerId);
  if (!classifiers.length || !file?.buffer?.length) {
    return {
      enabled: false,
      subject: SUBJECT_UNKNOWN,
      confidence: null,
      providerId: "",
      provider: "",
      model: "",
      reason: classifiers.length ? "missing_file" : "missing_config"
    };
  }

  const traceId = String(options?.traceId || "").trim();
  const classifierImage = await buildSubjectClassifierImagePayload(file);

  for (const classifier of classifiers) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), SUBJECT_CLASSIFIER_TIMEOUT_MS);
    const startedAtMs = nowMs();

    try {
      const response = await fetch(`${classifier.baseUrl.replace(/\/+$/, "")}/responses`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${classifier.apiKey}`
        },
        body: JSON.stringify({
          model: classifier.model,
          input: [
            {
              role: "user",
              content: [
                {
                  type: "input_text",
                  text: [
                    "判断这张上传图片的主体类别，只返回 JSON。",
                    '可选值: "person", "pet", "mixed", "unknown"。',
                    '返回格式: {"subject":"pet","confidence":0.98}。',
                    "规则：",
                    "1. 主体是人物时返回 person。",
                    "2. 主体是猫狗等宠物时返回 pet。",
                    "3. 人和宠物都明显时返回 mixed。",
                    "4. 无法可靠判断时返回 unknown。",
                    "5. confidence 取 0 到 1 之间的小数。"
                  ].join("\n")
                },
                {
                  type: "input_image",
                  image_url: `data:${classifierImage.mimeType};base64,${classifierImage.base64}`
                }
              ]
            }
          ]
        }),
        signal: controller.signal
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message =
          String(payload?.error?.message || payload?.message || "").trim() || `HTTP ${response.status}`;
        throw new Error(message);
      }

      const parsed = parseSubjectClassificationResult(extractResponseText(payload));
      const result = {
        enabled: true,
        subject: parsed.subject,
        confidence: parsed.confidence,
        providerId: classifier.id,
        provider: classifier.name,
        model: classifier.model,
        durationMs: elapsedMs(startedAtMs),
        reason: "classified"
      };

      logDrawCardTelemetry("subject_classification_succeeded", {
        traceId,
        providerId: result.providerId,
        subject: result.subject,
        confidence: result.confidence,
        provider: result.provider,
        model: result.model,
        classificationMs: result.durationMs
      });

      return result;
    } catch (error) {
      logDrawCardTelemetry("subject_classification_failed", {
        traceId,
        providerId: classifier.id,
        provider: classifier.name,
        model: classifier.model,
        classificationMs: elapsedMs(startedAtMs),
        message: error?.name === "AbortError" ? "timeout" : String(error?.message || "unknown_error")
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    enabled: true,
    subject: SUBJECT_UNKNOWN,
    confidence: null,
    providerId: classifiers[0]?.id || "",
    provider: classifiers[0]?.name || "",
    model: classifiers[0]?.model || "",
    reason: "all_failed"
  };
}

function buildBlindBoxStyleCatalog(styles) {
  return (Array.isArray(styles) ? styles : [])
    .map((style) => {
      const weight = normalizeDrawCardWeight(style?.drawCardWeight);
      const item = {
        id: String(style?.id || ""),
        title: String(style?.title || "").trim(),
        tags: normalizeTags(style?.tags).slice(0, 6),
        subjectType: normalizeStyleSubjectType(style?.subjectType, style),
        promptSummary: String(style?.prompt || "").replace(/\s+/g, " ").trim().slice(0, BLIND_BOX_STYLE_PROMPT_SUMMARY_CHARS)
      };
      // 只给非默认权重的风格标注 weight，避免默认权重平白增加提示词长度。
      if (weight !== DEFAULT_DRAW_CARD_WEIGHT) item.weight = weight;
      return item;
    })
    .filter((item) => item.id);
}

function buildBlindBoxSelectionPrompt(catalog, preference = "", recentStyleTitles = []) {
  const recentTitles = (Array.isArray(recentStyleTitles) ? recentStyleTitles : []).filter(Boolean);
  const lines = [
    "你是 AI 小画的风格匹配助手。",
    "请先分析这张照片：主体类型（person/pet/mixed/other）、人数、年龄段、场景、氛围、主色调和可用的识别特征。",
    "然后阅读下方候选风格列表，结合每个风格的标题、标签、适用主体和提示词摘要，判断哪些风格最适合这张照片。",
    "只返回 JSON，不要输出其他内容：",
    `{"subject":"pet","confidence":0.9,"rankedStyleIds":["风格id1","风格id2","风格id3","风格id4","风格id5"],"reason":"一句话理由"}`,
    "规则：",
    "1. 只能从候选列表中选择 id，禁止编造。",
    `2. rankedStyleIds 按匹配度从高到低排列，最多 ${BLIND_BOX_RANKED_STYLE_LIMIT} 个，且每个 id 不能重复；可以多给几个备选，方便后续从中挑出差异明显的 ${BLIND_BOX_TOP_STYLE_LIMIT} 个。`,
    `3. 优先选择 subjectType 与照片主体兼容的风格：人物照片避开只适用于宠物的风格，宠物照片避开只适用于人物的风格，通用风格可自由选择。`,
    `4. 候选之间要尽量拉开差异：最终从候选中挑出的 ${BLIND_BOX_TOP_STYLE_LIMIT} 种风格，在画种/媒介、视觉语言、色调氛围、构图形式或主题场景上应尽量不同；避免同时推荐同一画种或同一系列（例如不要同时选两种油画、两种水彩、两种蜡笔、两种像素/胶片/卡通/漫画风格）。`,
    "5. 同时考虑场景、氛围、色调和人物/宠物特征与风格提示词的契合度。",
    "6. 如果照片主体是人物或宠物，禁止选择以美食、餐桌、菜品、食物、饮品等为唯一或主要内容对象的风格（例如美食摄影、美食日志），这类风格只适合食物照片。",
    `7. 如果照片主体无法判断，返回 unknown，但仍需从候选中给出最多 ${BLIND_BOX_RANKED_STYLE_LIMIT} 个不同风格。`,
    `8. 候选中带 weight 字段的风格表示人工调整过抽卡权重（未标注的默认为 ${DEFAULT_DRAW_CARD_WEIGHT}）：weight 越高越应优先推荐并排在前面，weight 较低的风格除非非常契合否则不要排在前面。`
  ];
  if (recentTitles.length) {
    lines.push(
      `9. 最近几次抽卡已经出现过这些风格：${recentTitles.join("、")}。它们通常适配面很广，请优先选择其他同样合适、但最近没有出现过的风格，避免连续重复同一批通用风格。`
    );
  }
  if (preference) {
    const offset = recentTitles.length ? 10 : 9;
    lines.push(
      `${offset}. 用户偏好关键词：${preference}。`,
      `${offset + 1}. 在保证照片主体适配的前提下，优先满足用户偏好关键词；如果偏好与照片内容明显冲突，以照片内容为准，并在 reason 中简短说明。`
    );
  }
  lines.push("", "候选风格列表：", JSON.stringify(catalog));
  return lines.join("\n");
}

function parseBlindBoxSelectionResult(text, allowedStyleIds) {
  const rawText = String(text || "").trim();
  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  const candidate = jsonMatch ? jsonMatch[0] : rawText;

  try {
    const parsed = JSON.parse(candidate);
    const rawIds = Array.isArray(parsed?.rankedStyleIds)
      ? parsed.rankedStyleIds
      : Array.isArray(parsed?.styleIds)
        ? parsed.styleIds
        : [];
    const rankedStyleIds = rawIds
      .map((value) => String(value || "").trim())
      .filter((id, index, list) => id && allowedStyleIds.has(id) && list.indexOf(id) === index)
      .slice(0, BLIND_BOX_RANKED_STYLE_LIMIT);

    return {
      subject: normalizeDetectedSubject(parsed?.subject),
      confidence: clampConfidence(parsed?.confidence),
      rankedStyleIds,
      reason: String(parsed?.reason || "").trim().slice(0, 300)
    };
  } catch {
    return { subject: SUBJECT_UNKNOWN, confidence: null, rankedStyleIds: [], reason: "" };
  }
}

const FOOD_ONLY_STYLE_TITLE_PATTERN = /(美食|餐桌|菜品|菜谱|食谱|料理|甜品|烘焙|饮品|咖啡|便当|小吃|火锅|烧烤)/;
const FOOD_ONLY_STYLE_PROMPT_PATTERN = /(日常餐桌照片|餐桌随手拍|餐桌照片|餐厅美食|菜品随拍|菜品拍照|食谱|菜谱|菜单摄影|食品静物|食物静物)/;

// 以美食/餐桌为唯一内容的风格不适合人物或宠物照片，抽卡候选和 AI 排名都要过滤掉。
function isFoodOnlyStyle(style) {
  const title = String(style?.title || "").trim();
  const tags = normalizeTags(style?.tags).join(" ");
  const labelText = `${title} ${tags}`;
  if (FOOD_ONLY_STYLE_TITLE_PATTERN.test(labelText) && !/(人物|人像|肖像|自拍|写真|亲子|母子|父女|情侣|宠物)/.test(labelText)) return true;
  const promptHead = String(style?.prompt || "").replace(/\s+/g, " ").trim().slice(0, 160);
  return FOOD_ONLY_STYLE_PROMPT_PATTERN.test(promptHead) && !/(人物|人像|肖像|自拍|写真|亲子|母子|父女|情侣|宠物)/.test(promptHead);
}

function isStyleCompatibleForBlindBox(style, subject) {
  if (!supportsDetectedSubject(style, subject)) return false;
  if (subject === SUBJECT_PERSON || subject === SUBJECT_PET || subject === SUBJECT_MIXED) {
    return !isFoodOnlyStyle(style);
  }
  return true;
}

const STYLE_DIVERSITY_MEDIUM_PATTERN = /油画|水彩|水粉|丙烯|蜡笔|炭笔|素描|线稿|水墨|版画|木刻|丝网|剪纸|折纸|纸雕|拼贴|粘土|黏土|毛毡|刺绣|像素|胶片|拍立得|宝丽来|波普|涂鸦|漫画|卡通|动画|表情包|写实|厚涂|低多边形|3D|马克笔|圆珠笔|钢笔|简笔|橡皮章|图章|积木|乐高|皮影/g;

function collectStyleMediumTokens(style) {
  const text = `${String(style?.title || "")} ${normalizeTags(style?.tags).join(" ")}`;
  return new Set(text.match(STYLE_DIVERSITY_MEDIUM_PATTERN) || []);
}

function collectTextBigrams(text) {
  const normalized = String(text || "").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
  const bigrams = new Set();
  for (let index = 0; index < normalized.length - 1; index += 1) {
    bigrams.add(normalized.slice(index, index + 2));
  }
  return bigrams;
}

function calculateSetJaccard(left, right) {
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const value of left) {
    if (right.has(value)) intersection += 1;
  }
  return intersection / (left.size + right.size - intersection);
}

function areStylesTooSimilar(left, right) {
  if (!left || !right) return false;
  if (String(left.id || "") === String(right.id || "")) return true;
  const leftMediums = collectStyleMediumTokens(left);
  const rightMediums = collectStyleMediumTokens(right);
  for (const medium of leftMediums) {
    if (rightMediums.has(medium)) return true;
  }
  if (calculateSetJaccard(collectTextBigrams(left.title), collectTextBigrams(right.title)) >= 0.33) return true;
  return calculateSetJaccard(
    collectTextBigrams(String(left.prompt || "").slice(0, 260)),
    collectTextBigrams(String(right.prompt || "").slice(0, 260))
  ) >= 0.6;
}

function pickBlindBoxStyles(candidates, initialStyles, subject, recentStyleIds = new Set()) {
  const recentIds = recentStyleIds instanceof Set
    ? recentStyleIds
    : new Set((Array.isArray(recentStyleIds) ? recentStyleIds : []).map((id) => String(id || "")).filter(Boolean));
  const selected = [];
  const selectedIds = new Set();
  const skippedSimilarIds = new Set();
  const isSimilarToSelected = (style) => selected.some((picked) => areStylesTooSimilar(style, picked));
  const addSelected = (style) => {
    const id = String(style?.id || "");
    if (!id || selectedIds.has(id)) return false;
    selectedIds.add(id);
    selected.push(style);
    return true;
  };
  const takeWeightedDiverse = (pool) => {
    const available = pool.filter((style) => {
      const id = String(style?.id || "");
      return id && !selectedIds.has(id) && !skippedSimilarIds.has(id);
    });
    while (available.length && selected.length < LUCKY_DRAW_STYLE_COUNT) {
      const [picked] = sampleWeightedStyles(available, 1);
      if (!picked) break;
      const pickedId = String(picked?.id || "");
      const index = available.findIndex((style) => String(style?.id || "") === pickedId);
      if (index >= 0) available.splice(index, 1);
      if (!pickedId || selectedIds.has(pickedId) || skippedSimilarIds.has(pickedId)) continue;
      if (isSimilarToSelected(picked)) {
        skippedSimilarIds.add(pickedId);
        continue;
      }
      addSelected(picked);
    }
  };

  const compatibleInitial = (Array.isArray(initialStyles) ? initialStyles : []).filter((style) => {
    const id = String(style?.id || "");
    return id && isStyleCompatibleForBlindBox(style, subject);
  });
  // 在保持 AI 排名顺序的前提下，按抽卡权重偏向：权重越高，等效名次越靠前；权重相同则完全保留 AI 顺序。
  const orderByRankWithWeight = (styleList) =>
    styleList
      .map((style, index) => ({
        style,
        index,
        score: (index + 1) / Math.max(1, normalizeDrawCardWeight(style?.drawCardWeight))
      }))
      .sort((left, right) => left.score - right.score || left.index - right.index)
      .map((entry) => entry.style);
  const orderedInitial = [
    ...orderByRankWithWeight(compatibleInitial.filter((style) => !recentIds.has(String(style.id)))),
    ...orderByRankWithWeight(compatibleInitial.filter((style) => recentIds.has(String(style.id))))
  ];
  for (const style of orderedInitial) {
    if (selected.length >= LUCKY_DRAW_STYLE_COUNT) break;
    if (selectedIds.has(String(style.id))) continue;
    if (isSimilarToSelected(style)) continue;
    addSelected(style);
  }
  if (selected.length >= LUCKY_DRAW_STYLE_COUNT) return selected.slice(0, LUCKY_DRAW_STYLE_COUNT);

  const remaining = candidates.filter((style) => !selectedIds.has(String(style?.id || "")));
  const compatible = remaining.filter((style) => isStyleCompatibleForBlindBox(style, subject));
  // 优先补足最近没出现过的兼容风格，并尽量与已选风格拉开差异；不足时才逐步放宽限制。
  const freshCompatible = compatible.filter((style) => !recentIds.has(String(style.id)));
  const recentCompatible = compatible.filter((style) => recentIds.has(String(style.id)));
  takeWeightedDiverse(freshCompatible);
  takeWeightedDiverse(recentCompatible);
  if (selected.length < LUCKY_DRAW_STYLE_COUNT) {
    const deferredFresh = freshCompatible.filter((style) => !selectedIds.has(String(style.id)));
    for (const style of sampleWeightedStyles(deferredFresh, LUCKY_DRAW_STYLE_COUNT - selected.length)) {
      addSelected(style);
    }
  }
  if (selected.length < LUCKY_DRAW_STYLE_COUNT) {
    const deferredRecent = recentCompatible.filter((style) => !selectedIds.has(String(style.id)));
    for (const style of sampleWeightedStyles(deferredRecent, LUCKY_DRAW_STYLE_COUNT - selected.length)) {
      addSelected(style);
    }
  }
  if (selected.length < LUCKY_DRAW_STYLE_COUNT) {
    const rest = candidates.filter((style) => !selectedIds.has(String(style?.id || "")));
    for (const style of sampleWeightedStyles(rest, LUCKY_DRAW_STYLE_COUNT - selected.length)) {
      addSelected(style);
    }
  }
  return selected.slice(0, LUCKY_DRAW_STYLE_COUNT);
}

async function selectBlindBoxStyle(file, styles, options = {}) {
  const candidates = (Array.isArray(styles) ? styles : []).filter((style) => style?.id);
  const allowedStyleIds = new Set(candidates.map((style) => String(style.id)));
  const recentStyleIds = new Set(
    (Array.isArray(options?.recentStyleIds) ? options.recentStyleIds : [])
      .map((id) => String(id || "").trim())
      .filter((id) => id && allowedStyleIds.has(id))
  );
  const fallbackStyles = pickBlindBoxStyles(candidates, [], SUBJECT_UNKNOWN, recentStyleIds);
  const fallbackResult = {
    style: fallbackStyles[0] || null,
    styles: fallbackStyles,
    subject: SUBJECT_UNKNOWN,
    confidence: null,
    providerId: "",
    provider: "",
    model: "",
    durationMs: null,
    rankedStyleIds: [],
    reason: "",
    fallbackUsed: true
  };
  const classifiers = getSubjectClassifierChain(options?.providerId);
  if (!classifiers.length || !file?.buffer?.length || !candidates.length) {
    return {
      ...fallbackResult,
      reason: candidates.length ? (classifiers.length ? "missing_file" : "missing_config") : "missing_styles"
    };
  }

  const traceId = String(options?.traceId || "").trim();
  const preference = normalizeBlindBoxPreference(options?.preference);
  const recentStyleTitles = candidates
    .filter((style) => recentStyleIds.has(String(style.id)))
    .map((style) => String(style.title || "").trim())
    .filter(Boolean);
  const prompt = buildBlindBoxSelectionPrompt(buildBlindBoxStyleCatalog(candidates), preference, recentStyleTitles);
  const classifierImage = await buildSubjectClassifierImagePayload(file);
  const styleMap = new Map(candidates.map((style) => [String(style.id), style]));
  const controllers = classifiers.map(() => new AbortController());

  const attemptSelection = async (classifier, index) => {
    const startedAtMs = nowMs();
    try {
      const response = await fetch(`${classifier.baseUrl.replace(/\/+$/, "")}/responses`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${classifier.apiKey}`
        },
        body: JSON.stringify({
          model: classifier.model,
          input: [
            {
              role: "user",
              content: [
                { type: "input_text", text: prompt },
                {
                  type: "input_image",
                  image_url: `data:${classifierImage.mimeType};base64,${classifierImage.base64}`
                }
              ]
            }
          ]
        }),
        signal: controllers[index].signal
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message =
          String(payload?.error?.message || payload?.message || "").trim() || `HTTP ${response.status}`;
        throw new Error(message);
      }

      const parsed = parseBlindBoxSelectionResult(extractResponseText(payload), allowedStyleIds);
      if (!parsed.rankedStyleIds.length) throw new Error("empty_style_selection");

      const rankedStyles = parsed.rankedStyleIds.map((styleId) => styleMap.get(styleId)).filter(Boolean);
      const chosenStyles = pickBlindBoxStyles(candidates, rankedStyles, parsed.subject, recentStyleIds);
      return {
        ok: true,
        classifier,
        result: {
          style: chosenStyles[0] || fallbackStyles[0] || null,
          styles: chosenStyles,
          subject: parsed.subject,
          confidence: parsed.confidence,
          providerId: classifier.id,
          provider: classifier.name,
          model: classifier.model,
          durationMs: elapsedMs(startedAtMs),
          rankedStyleIds: parsed.rankedStyleIds,
          reason: parsed.reason || "matched",
          fallbackUsed: false
        }
      };
    } catch (error) {
      return { ok: false, classifier, error, durationMs: elapsedMs(startedAtMs) };
    }
  };

  const winner = await new Promise((resolve) => {
    let pending = classifiers.length;
    let settled = false;
    classifiers.forEach((classifier, index) => {
      const timeout = setTimeout(() => controllers[index].abort(), BLIND_BOX_STYLE_SELECTION_TIMEOUT_MS);
      attemptSelection(classifier, index).then((outcome) => {
        clearTimeout(timeout);
        if (settled) return;
        if (outcome.ok) {
          settled = true;
          controllers.forEach((controller, otherIndex) => {
            if (otherIndex !== index) controller.abort();
          });
          resolve(outcome.result);
          return;
        }
        logDrawCardTelemetry("blind_box_selection_failed", {
          traceId,
          providerId: classifier.id,
          provider: classifier.name,
          model: classifier.model,
          candidateCount: candidates.length,
          selectionMs: outcome.durationMs,
          message: outcome.error?.name === "AbortError" ? "timeout" : String(outcome.error?.message || "unknown_error")
        });
        pending -= 1;
        if (pending === 0) {
          settled = true;
          resolve(null);
        }
      });
    });
  });

  if (!winner) {
    return { ...fallbackResult, reason: "all_failed" };
  }

  logDrawCardTelemetry("blind_box_selection_succeeded", {
    traceId,
    providerId: winner.providerId,
    provider: winner.provider,
    model: winner.model,
    subject: winner.subject,
    confidence: winner.confidence,
    candidateCount: candidates.length,
    rankedStyleIds: winner.rankedStyleIds,
    chosenStyleIds: winner.styles.map((style) => String(style.id)),
    recentStyleIds: Array.from(recentStyleIds),
    reason: winner.reason,
    preference,
    selectionMs: winner.durationMs
  });

  return winner;
}

function inferLegacyStyleSubjectType(style) {
  const text = `${normalizeTags(style?.tags).join(" ")} ${String(style?.prompt || "")}`.toLowerCase();
  const personKeywords = ["人物", "人像", "真人", "五官", "穿搭", "person", "human", "people"];
  const petKeywords = ["宠物", "猫", "狗", "毛发", "pet", "animal", "cat", "dog"];
  const hasPerson = personKeywords.some((keyword) => text.includes(keyword));
  const hasPet = petKeywords.some((keyword) => text.includes(keyword));

  if (hasPerson && hasPet) return SUBJECT_BOTH;
  if (hasPerson) return SUBJECT_PERSON;
  if (hasPet) return SUBJECT_PET;
  return SUBJECT_BOTH;
}

function supportsDetectedSubject(style, subject) {
  const styleSubject = normalizeStyleSubjectType(style?.subjectType, style);
  if (subject === SUBJECT_PERSON) return styleSubject === SUBJECT_PERSON || styleSubject === SUBJECT_BOTH;
  if (subject === SUBJECT_PET) return styleSubject === SUBJECT_PET || styleSubject === SUBJECT_BOTH;
  if (subject === SUBJECT_MIXED) return styleSubject === SUBJECT_BOTH;
  if (subject === SUBJECT_OTHER) return styleSubject === SUBJECT_BOTH;
  return true;
}

function selectStylesForDetectedSubject(styles, subject) {
  if (!Array.isArray(styles) || !styles.length || !subject || subject === SUBJECT_UNKNOWN) {
    return Array.isArray(styles) ? styles.slice() : [];
  }

  const matched = styles.filter((style) => supportsDetectedSubject(style, subject));
  return matched.length ? matched : styles.slice();
}

function selectStylesForUserSubject(styles, subject) {
  if (!Array.isArray(styles) || !styles.length) return [];
  const safeSubject = normalizeUserSelectedSubject(subject);
  if (!safeSubject) return [];
  return styles.filter((style) => supportsDetectedSubject(style, safeSubject));
}

function filterDrawCardEligibleStyles(styles) {
  return Array.isArray(styles)
    ? styles.filter((style) => normalizeDrawCardEnabled(style?.drawCardEnabled, true))
    : [];
}

// 抽卡权重为 0 的风格直接不进入盲盒候选池（也不发给模型）。
function filterBlindBoxCandidateStyles(styles) {
  return Array.isArray(styles)
    ? styles.filter((style) => style?.id && normalizeDrawCardWeight(style?.drawCardWeight) > 0)
    : [];
}

function sampleWeightedStyles(styles, count) {
  const limit = Math.max(0, Number(count || 0));
  if (!limit) return [];
  if (!Array.isArray(styles) || styles.length <= limit) return Array.isArray(styles) ? styles.slice() : [];

  const remaining = styles.slice();
  const selected = [];

  while (remaining.length && selected.length < limit) {
    const totalWeight = remaining.reduce((sum, style) => sum + Math.max(0, normalizeDrawCardWeight(style?.drawCardWeight)), 0);
    let chosenIndex = 0;

    if (totalWeight <= 0) {
      chosenIndex = Math.floor(Math.random() * remaining.length);
    } else {
      let threshold = Math.random() * totalWeight;
      chosenIndex = remaining.findIndex((style) => {
        threshold -= Math.max(0, normalizeDrawCardWeight(style?.drawCardWeight));
        return threshold < 0;
      });
      if (chosenIndex < 0) chosenIndex = remaining.length - 1;
    }

    selected.push(remaining[chosenIndex]);
    remaining.splice(chosenIndex, 1);
  }

  return selected;
}

// 图册换图是单张图片的 base64，单独放宽体积上限，不影响其它接口的 1MB 限制。
app.use("/api/style-album/images", express.json({ limit: "8mb" }));
const jsonBodyParser = express.json({ limit: "1mb" });
app.use((req, res, next) => {
  if (req.path === "/api/payments/wechat/notify") return next();
  if (req.path === "/api/admin/video-workshop/jobs" && req.method === "POST") return next();
  return jsonBodyParser(req, res, next);
});
app.use(visitorSessionMiddleware);
app.use(webAccountSessionMiddleware);
app.use(userSessionMiddleware);
app.use(adminSessionMiddleware);

app.use((req, res, next) => {
  const startedAt = process.hrtime.bigint();
  res.on("finish", () => {
    // /api/image-jobs 的分段明细由 queryImageJobs 统一输出，避免重复。
    if (req.path === "/api/image-jobs") return;
    const costMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    if (costMs >= PERF_SLOW_MS) {
      console.warn(`[perf] ${req.method} ${req.originalUrl} ${res.statusCode} ${costMs.toFixed(0)}ms`);
    }
  });
  next();
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, app: "prompt-gallery" });
});

app.get("/api/account", (req, res) => {
  res.json({
    authenticated: Boolean(req.userSession),
    account: toPublicCommerceAccount(req.webAccount)
  });
});

app.get("/api/public/account-avatars/:accountId", async (req, res, next) => {
  try {
    const account = commerceStore.readAccount(String(req.params.accountId || "").trim());
    const avatarUrl = String(account?.wechatAvatarUrl || "").trim();
    if (!account || !isTrustedWechatAvatarUrl(avatarUrl)) {
      throw createHttpError(404, "微信头像不存在。");
    }

    const avatar = await fetchTrustedWechatAvatar(avatarUrl);
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type(avatar.contentType).send(avatar.bytes);
  } catch (error) {
    next(error);
  }
});

app.get("/api/auth/me", (req, res) => {
  // 只读接口，不触发懒创建。
  res.json({ authenticated: Boolean(req.userSession), account: toPublicCommerceAccount(req.webAccount) });
});

// 商户确认收款并打印时按图片张数扣币；后台按商户维护，未配置按 5 币/张处理。
const DEFAULT_MERCHANT_CONFIRM_PRINT_COIN_COST = 5;

function resolveMerchantConfirmPrintCoinCost(settings) {
  const raw = settings?.confirmPrintCoinCostPerImage;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_MERCHANT_CONFIRM_PRINT_COIN_COST;
  const value = Math.trunc(Number(raw));
  if (!Number.isFinite(value)) return DEFAULT_MERCHANT_CONFIRM_PRINT_COIN_COST;
  return Math.min(Math.max(value, 0), 1000);
}

// 商户是否提供打印服务：后台信息维护可关闭，关闭后工作台只确认收款并加载原图，不产生打印任务。
function resolveMerchantPrintServiceEnabled(settings) {
  return settings?.printServiceEnabled !== false;
}

// 自定义打印尺寸预设：商户可在裁切界面自行增删，未配置时给一组常用默认值。
const DEFAULT_CUSTOM_PRINT_PRESETS = [
  { widthMm: 50, heightMm: 74 },
  { widthMm: 74, heightMm: 50 },
  { widthMm: 50, heightMm: 50 },
  { widthMm: 100, heightMm: 148 },
  { widthMm: 55, heightMm: 86 },
  { widthMm: 50, heightMm: 60 },
  { widthMm: 86, heightMm: 55 },
  { widthMm: 133, heightMm: 100 }
];
const MAX_CUSTOM_PRINT_PRESETS = 20;

function normalizeCustomPrintPreset(entry) {
  const widthMm = Math.round(Number(entry?.widthMm ?? entry?.[0]) * 10) / 10;
  const heightMm = Math.round(Number(entry?.heightMm ?? entry?.[1]) * 10) / 10;
  if (!Number.isFinite(widthMm) || !Number.isFinite(heightMm)) return null;
  if (widthMm < 0.1 || heightMm < 0.1 || widthMm > 300 || heightMm > 300) return null;
  return { widthMm, heightMm };
}

function resolveMerchantCustomPrintPresets(settings) {
  const raw = settings?.customPrintPresets;
  if (!Array.isArray(raw)) return DEFAULT_CUSTOM_PRINT_PRESETS;
  const presets = [];
  const seen = new Set();
  for (const entry of raw) {
    const preset = normalizeCustomPrintPreset(entry);
    if (!preset) continue;
    const key = `${preset.widthMm}x${preset.heightMm}`;
    if (seen.has(key)) continue;
    seen.add(key);
    presets.push(preset);
    if (presets.length >= MAX_CUSTOM_PRINT_PRESETS) break;
  }
  return presets;
}

const MERCHANT_SETTINGS_PATH = path.join(rootDir, "data", "merchant-settings.json");

async function readMerchantSettingsMap() {
  try {
    const payload = JSON.parse(await readFile(MERCHANT_SETTINGS_PATH, "utf-8"));
    return payload && typeof payload === "object" ? payload : {};
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

async function writeMerchantSettingsMap(next) {
  await mkdir(path.dirname(MERCHANT_SETTINGS_PATH), { recursive: true });
  await writeFile(MERCHANT_SETTINGS_PATH, `${JSON.stringify(next, null, 2)}\n`, "utf-8");
}

// 商户归属关系：访客在店家风格码落地时写入 storeOwnerAccountId，
// 这里按访客档案反查该店家名下的访客，再据此聚合订单与任务。
const storeOwnerVisitorIdsCache = new Map();
const STORE_OWNER_VISITOR_CACHE_TTL_MS = 60 * 1000;

async function listStoreOwnerVisitorIds(storeOwnerAccountId) {
  const accountId = String(storeOwnerAccountId || "");
  if (!accountId) return [];
  const cached = storeOwnerVisitorIdsCache.get(accountId);
  if (cached && Date.now() - cached.cachedAt < STORE_OWNER_VISITOR_CACHE_TTL_MS) return cached.visitorIds;

  await mkdir(visitorStateRoot, { recursive: true });
  const entries = await readdir(visitorStateRoot, { withFileTypes: true });
  const fileNames = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json")).map((entry) => entry.name);
  const pattern = new RegExp(`"storeOwnerAccountId"\\s*:\\s*"${accountId.replace(/[^a-zA-Z0-9_-]/g, "")}"`);
  const visitorIds = [];
  for (let index = 0; index < fileNames.length; index += 200) {
    const batch = fileNames.slice(index, index + 200);
    const texts = await Promise.all(batch.map((name) => readFile(path.join(visitorStateRoot, name), "utf-8")));
    texts.forEach((text, offset) => {
      if (pattern.test(text)) visitorIds.push(batch[offset].replace(/\.json$/, ""));
    });
  }
  storeOwnerVisitorIdsCache.set(accountId, { visitorIds, cachedAt: Date.now() });
  return visitorIds;
}

// 商户身份 = 小画店家（store_owner）本人，或绑定到该店的店员账号（store_parent_account_id 指向店主）。
// 返回 { merchantAccount: 店主账号（任务/钱包/设置都挂在店主名下）, role: 'owner'|'staff' }。
async function resolveMerchantAccess(req) {
  if (!req.userSession || !req.webAccount) {
    throw createHttpError(401, "请先用微信登录商户账号。", "请先在微信中登录商户账号。");
  }
  const account = req.webAccount;
  if (account.accountStatus === "disabled") {
    throw createHttpError(403, "当前账号没有商户权限。", "当前账号还不是商户，请联系客服开通。");
  }
  if (account.isStoreOwner) return { merchantAccount: account, role: "owner" };
  const parentId = String(account.storeParentAccountId || "");
  if (parentId) {
    const parent = commerceStore.readAccount(parentId);
    if (parent?.isStoreOwner && parent.accountStatus !== "disabled") {
      return { merchantAccount: parent, role: "staff" };
    }
  }
  throw createHttpError(403, "当前账号没有商户权限。", "当前账号还不是商户，请联系客服开通。");
}

async function requireMerchantAccount(req) {
  return (await resolveMerchantAccess(req)).merchantAccount;
}

function getShanghaiDayStartIso() {
  const now = new Date();
  const shanghaiNow = new Date(now.getTime() + 8 * 3600 * 1000);
  const dayStartUtc = Date.UTC(
    shanghaiNow.getUTCFullYear(),
    shanghaiNow.getUTCMonth(),
    shanghaiNow.getUTCDate()
  ) - 8 * 3600 * 1000;
  return new Date(dayStartUtc).toISOString();
}

function merchantTaskStatus(status) {
  if (status === "completed") return { label: "已完成", tone: "is-online" };
  if (status === "shipped") return { label: "打印成功", tone: "is-online" };
  if (status === "in_production") return { label: "打印中", tone: "is-processing" };
  if (status === "cancelled" || status === "refunded" || status === "failed") return { label: "打印失败", tone: "is-offline" };
  return { label: "待打印", tone: "is-pending" };
}

// 有打印任务时以任务真实状态为准，方便店家直接看到失败并重试。
function merchantPrintTaskStatus(printJob) {
  if (!printJob) return null;
  if (printJob.status === "printed") return { label: "打印成功", tone: "is-online" };
  if (printJob.status === "claimed") return { label: "打印中", tone: "is-processing" };
  if (printJob.status === "failed") return { label: "打印失败", tone: "is-offline" };
  return { label: "排队中", tone: "is-pending" };
}

// 不提供打印服务的店家：任务状态只反映收款与履约，不出现“打印”字样。
function merchantNoPrintTaskStatus(order, paymentStatus, fulfillmentMode) {
  const status = String(order?.fulfillmentStatus || "");
  if (status === "completed") return { label: "已完成", tone: "is-online" };
  if (status === "shipped") return { label: "已发货", tone: "is-online" };
  if (status === "in_production") return { label: "处理中", tone: "is-processing" };
  if (status === "cancelled" || status === "refunded") return { label: "已取消", tone: "is-offline" };
  if (paymentStatus === "paid") return { label: fulfillmentMode === "onsite" ? "已收款" : "已付款", tone: "is-online" };
  return { label: "待付款", tone: "is-pending" };
}

// 商户口径：平台收到已支付订单后派发一个打印任务，多张图仍算一个任务。
function toMerchantTask(order, confirmPrintCoinCostPerImage = 0, printServiceEnabled = true) {
  const printJob = order?.printJob || null;
  const paymentStatus = String(order?.paymentStatus || "");
  const lastPaymentChannel = String(order?.lastPaymentChannel || "");
  const fulfillmentMode = normalizeOrderFulfillmentMode(order?.fulfillmentMode);
  const status = printServiceEnabled
    ? merchantPrintTaskStatus(printJob) || merchantTaskStatus(order?.fulfillmentStatus)
    : merchantNoPrintTaskStatus(order, paymentStatus, fulfillmentMode);
  const taskNo = String(order?.orderNo || "");
  const originalUnlocked = paymentStatus === "paid" || Boolean(printJob);
  const imageCount = Number(order?.itemCount || (Array.isArray(order?.items) ? order.items.length : 0));
  const images = (Array.isArray(order?.items) ? order.items : []).map((item) => ({
    jobId: String(item?.jobId || ""),
    styleName: String(item?.styleName || ""),
    thumbnailUrl: String(item?.thumbnailUrl || ""),
    quantity: Number(item?.quantity || 1),
    originalUrl: originalUnlocked && item?.jobId ? `/api/merchant/jobs/${encodeURIComponent(item.jobId)}/original` : ""
  }));
  const cancelled = String(order?.fulfillmentStatus || "") === "cancelled";
  const isOfflinePending = paymentStatus !== "paid" && lastPaymentChannel === "offline_merchant" && fulfillmentMode === "onsite";
  return {
    taskNo,
    experienceType: normalizePublicExperienceType(order?.experienceType),
    buyerName: String(order?.buyerName || "访客"),
    imageCount,
    status: String(order?.fulfillmentStatus || "new"),
    statusLabel: isOfflinePending ? "待店家收款" : status.label,
    statusTone: isOfflinePending ? "is-pending" : status.tone,
    paymentStatus,
    lastPaymentChannel,
    fulfillmentMode,
    isOfflinePending,
    originalLocked: !originalUnlocked,
    printCoinCost: originalUnlocked ? 0 : imageCount * Number(confirmPrintCoinCostPerImage || 0),
    canConfirm: !cancelled && fulfillmentMode === "onsite" && isOfflinePending,
    canPrint: printServiceEnabled && !cancelled && !printJob && String(order?.fulfillmentStatus || "") !== "completed" && fulfillmentMode === "onsite" && paymentStatus === "paid",
    canDelete: !cancelled && !printJob && fulfillmentMode === "onsite",
    printJobId: printJob ? Number(printJob.id) : null,
    canRetry: printJob?.status === "failed",
    printError: String(printJob?.errorMessage || ""),
    createdAt: order?.createdAt || null,
    paidAt: order?.paidAt || null,
    images
  };
}

// 店主本人，或绑定到有效店家的店员，都视为商户。
function resolveMerchantIdentity(account) {
  if (!account || account.accountStatus === "disabled") return { merchantAccount: null, role: "" };
  if (account.isStoreOwner) return { merchantAccount: account, role: "owner" };
  if (account.storeParentAccountId) {
    const parent = commerceStore.readAccount(account.storeParentAccountId);
    if (parent?.isStoreOwner && parent.accountStatus !== "disabled") return { merchantAccount: parent, role: "staff" };
  }
  return { merchantAccount: null, role: "" };
}

app.get("/api/merchant/me", async (req, res, next) => {
  // 商户工作台入口：只读接口，未登录时不触发建号。
  // 商户身份复用“小画店家”（commerce_accounts.store_role = 'store_owner'），无需新的账号体系。
  try {
    const account = req.userSession ? req.webAccount : null;
    if (!account) {
      res.json({ authenticated: false, isMerchant: false, role: "", merchant: null, settings: null });
      return;
    }
    const { merchantAccount, role } = resolveMerchantIdentity(account);
    const isMerchant = Boolean(merchantAccount);
    const settingsMap = isMerchant ? await readMerchantSettingsMap() : {};
    const merchantCoinPurchaseUnitPriceCents = isMerchant
      ? getOrderPricingSnapshot(await readAppSettings()).merchantCoinPurchaseUnitPriceCents
      : 0;
    res.json({
      authenticated: true,
      isMerchant,
      role,
      merchant: isMerchant
        ? {
            accountId: merchantAccount.id,
            name: merchantAccount.username || merchantAccount.wechatNickname || merchantAccount.email || `商户 ${merchantAccount.id.slice(-6)}`,
            wechatId: merchantAccount.storeWechatId || "",
            avatarUrl: account.wechatAvatarUrl ? `/api/public/account-avatars/${account.id}` : ""
          }
        : null,
      settings: isMerchant
        ? {
            phone: String(settingsMap[merchantAccount.id]?.phone || ""),
            coinPurchaseUnitPriceCents: merchantCoinPurchaseUnitPriceCents,
            wechatAlertEnabled: settingsMap[merchantAccount.id]?.wechatAlertEnabled !== false,
            printServiceEnabled: resolveMerchantPrintServiceEnabled(settingsMap[merchantAccount.id]),
            printSize: normalizeMerchantPrintSize(settingsMap[merchantAccount.id]?.printSize),
            printPresetId: String(settingsMap[merchantAccount.id]?.printPresetId || ""),
            customPrintPresets: resolveMerchantCustomPrintPresets(settingsMap[merchantAccount.id])
          }
        : null
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/merchant/overview", async (req, res, next) => {
  try {
    const account = await requireMerchantAccount(req);
    const visitorIds = await listStoreOwnerVisitorIds(account.id);
    const todayStart = getShanghaiDayStartIso();
    const stats = orderStore.summarizeTasksForVisitors({ visitorIds, todayStart });
    const settingsMap = await readMerchantSettingsMap();
    const printServiceEnabled = resolveMerchantPrintServiceEnabled(settingsMap[account.id]);
    const device = printServiceEnabled ? printStore.findPrintDeviceByStoreOwner(account.id) : null;
    const deviceHealth = resolveDeviceHealth(device);
    const deviceReasons = Array.isArray(device?.reasons) ? device.reasons : [];
    const reasonText = deviceReasons.map((reason) => PRINT_DEVICE_REASON_TEXT[reason]).filter(Boolean).join("、");
    const jobCounts = device ? printStore.countActiveJobs(device.deviceId) : { printing: 0, queued: 0 };
    const wechatFollow = await readWechatFollowState(account.openId);
    // 自定义打印的画布纸张跟随商户当前预设，切换预设后工作台自动适配。
    const effectivePrintConfig = device ? await resolveMerchantDevicePrintConfig(device) : DEFAULT_PRINT_CONFIG;
    res.json({
      printServiceEnabled,
      customPrintPresets: resolveMerchantCustomPrintPresets(settingsMap[account.id]),
      merchant: {
        accountId: account.id,
        name: account.username || account.wechatNickname || account.email || `商户 ${account.id.slice(-6)}`,
        wechatId: account.storeWechatId || ""
      },
      stats,
      // 商户币账户：1 币 = 生成 1 张图，商户购币走普通用户购币通道。
      coins: {
        balance: Number(account.creditBalance || 0),
        totalPurchaseCents: commerceStore.getPaidCoinPurchaseCents(account.id)
      },
      // 未关注服务号时前端展示关注二维码，否则收不到打印异常微信提醒。
      wechatFollow: {
        followed: wechatFollow.followed,
        qrUrl: "/merchant-follow-qr.jpg"
      },
      // 打印机状态取该店家绑定的设备；未绑定设备时 connected 为 false。
      printer: {
        customPrintSupported: Boolean(device?.supportedLayoutModes.includes(CUSTOM_LAYOUT_MODE)),
        customPrintPaper: {
          widthMm: Number(effectivePrintConfig.profile?.sheet_width_mm) || 100,
          heightMm: Number(effectivePrintConfig.profile?.sheet_height_mm) || 148,
          dpi: Number(effectivePrintConfig.dpi) === 600 ? 600 : 300
        },
        connected: Boolean(device),
        online: deviceHealth.healthy,
        offline: deviceHealth.code === "offline",
        fault: Boolean(device) && !deviceHealth.healthy,
        faultReason: !device
          ? ""
          : deviceHealth.code === "offline"
            ? "设备离线，请检查树莓派电源与网络"
            : reasonText
              ? `打印机报错：${reasonText}`
              : deviceHealth.healthy
                ? ""
                : "打印机状态异常",
        paperOut: deviceReasons.includes("media-empty-error") || deviceReasons.includes("media-empty-warning"),
        ribbonOut: false,
        printingCount: jobCounts.printing > 0
          ? jobCounts.printing
          : String(device?.printerState || "") === "processing" ? 1 : 0,
        queuedCount: device ? jobCounts.queued : Number(stats?.pendingTasks || 0)
      }
    });
  } catch (error) {
    next(error);
  }
});

// 商户币流水：购币到账、新客奖励代付、兑换码预扣/退回。
app.get("/api/merchant/coin-ledger", async (req, res, next) => {
  try {
    const account = await requireMerchantAccount(req);
    const limit = Math.min(Math.max(Number(req.query?.limit || 20), 1), 100);
    const reasonLabels = {
      coin_purchase: "购买币到账",
      signup_bonus: "新客奖励",
      merchant_signup_bonus: "代付新客奖励",
      merchant_signup_bonus_refund: "新客奖励退回",
      merchant_confirm_print_charge: "确认收款扣币",
      merchant_confirm_print_charge_refund: "确认失败退回",
      merchant_redemption_escrow: "兑换码预扣",
      merchant_redemption_refund: "兑换码退回",
      coin_purchase_refund: "购币退款回收",
      admin_adjust: "管理员调整",
      admin_adjustment: "管理员调整",
      admin_grant: "管理员补币"
    };
    const entries = commerceStore.listCreditLedger(account.id, limit).map((entry) => ({
      id: entry.id,
      delta: entry.delta,
      balanceAfter: entry.balanceAfter,
      reason: entry.reason,
      label: reasonLabels[entry.reason] || entry.note || entry.reason,
      note: entry.note,
      createdAt: entry.createdAt
    }));
    res.json({
      balance: Number(account.creditBalance || 0),
      totalPurchaseCents: commerceStore.getPaidCoinPurchaseCents(account.id),
      entries
    });
  } catch (error) {
    next(error);
  }
});

// 商户工作台兑换码：只返回后台创建时绑定到当前店家的兑换码。
// 已兑换的兑换码仍保留在列表中，前端置灰并禁用复制。
app.get("/api/merchant/redemption-codes", async (req, res, next) => {
  try {
    const account = await requireMerchantAccount(req);
    const inviteCodes = (await readInviteCodes())
      .filter((invite) => invite.enabled !== false && invite.storeOwnerAccountId === account.id)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    const items = inviteCodes.map((invite) => ({
      id: invite.id,
      code: invite.code,
      coinBonus: invite.coinBonus,
      beanBonus: invite.beanBonus,
      redeemed: invite.redeemedCount >= invite.maxRedemptions,
      redeemedCount: invite.redeemedCount,
      remainingRedemptions: Math.max(0, invite.maxRedemptions - invite.redeemedCount),
      funderAccountId: invite.funderAccountId,
      funderName: invite.funderName,
      // 只有商户自己出资且未兑换的码可以作废退币。
      canManage: invite.funderAccountId === account.id && invite.redeemedCount === 0,
      createdAt: invite.createdAt
    }));
    res.json({
      totalCount: items.length,
      remainingCount: items.filter((item) => item.remainingRedemptions > 0).length,
      redeemedCount: items.filter((item) => item.redeemed).length,
      merchantCoinBalance: Number(account.creditBalance || 0),
      items
    });
  } catch (error) {
    next(error);
  }
});

// 商户生成币兑换码：创建时从商户币池预扣，用户兑换后直接得币。
app.post("/api/merchant/redemption-codes", async (req, res, next) => {
  try {
    const account = await requireMerchantAccount(req);
    const count = Math.min(Math.max(Math.trunc(Number(req.body?.count || 1)), 1), 20);
    const coinBonus = Math.min(Math.max(Math.trunc(Number(req.body?.coinBonus || 0)), 1), 50);
    const prefix = String(req.body?.prefix || "").trim().toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 8);
    const totalCoins = count * coinBonus;
    if (Number(account.creditBalance || 0) < totalCoins) {
      throw createHttpError(400, "商户币不足，请先向平台购买。");
    }
    const batchId = randomUUID();
    const funderName = String(account.storeName || "").trim() || getAccountDisplayName(account);
    const charged = commerceStore.chargeCreditsFromAccount({
      accountId: account.id,
      amount: totalCoins,
      reason: "merchant_redemption_escrow",
      referenceType: "redemption_escrow",
      referenceId: batchId,
      note: `生成 ${count} 个兑换码，每个 ${coinBonus} 币`
    });
    if (!charged.ok) throw createHttpError(400, "商户币不足，请先向平台购买。");
    try {
      const created = await createInviteCodes(count, prefix, coinBonus, 0, 0, 0, 0, 0, account.id, funderName, account.id, funderName, batchId);
      const latest = commerceStore.readAccount(account.id);
      res.status(201).json({
        inviteCodes: created.map(toPublicInviteCode),
        merchantCoinBalance: Number(latest?.creditBalance || 0)
      });
    } catch (error) {
      commerceStore.refundCreditsFromAccount({
        accountId: account.id,
        amount: totalCoins,
        reason: "merchant_redemption_refund",
        referenceType: "redemption_escrow_reversal",
        referenceId: batchId,
        note: "兑换码创建失败，退回预扣币"
      });
      throw error;
    }
  } catch (error) {
    next(error);
  }
});

app.delete("/api/merchant/redemption-codes/:id", async (req, res, next) => {
  try {
    const account = await requireMerchantAccount(req);
    const inviteCodes = await readInviteCodes();
    const invite = inviteCodes.find((item) => item.id === req.params.id);
    if (!invite) throw createHttpError(404, "兑换码不存在。");
    if (invite.funderAccountId !== account.id) throw createHttpError(403, "该兑换码不是你的店铺生成的。");
    if (invite.redeemedCount >= invite.maxRedemptions) {
      throw createHttpError(409, "兑换码已被使用，不能作废。");
    }
    await updateInviteCode(invite.id, { enabled: false });
    commerceStore.refundCreditsFromAccount({
      accountId: account.id,
      amount: invite.coinBonus,
      reason: "merchant_redemption_refund",
      referenceType: "redemption_refund",
      referenceId: invite.id,
      note: `作废兑换码 ${invite.code}，退回 ${invite.coinBonus} 币`
    });
    const latest = commerceStore.readAccount(account.id);
    res.json({ success: true, merchantCoinBalance: Number(latest?.creditBalance || 0) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/merchant/tasks", async (req, res, next) => {
  try {
    const account = await requireMerchantAccount(req);
    const visitorIds = await listStoreOwnerVisitorIds(account.id);
    const limit = Math.min(Math.max(Number(req.query?.limit || 20), 1), 100);
    const todayOnly = String(req.query?.today || "") === "1";
    const settingsMap = await readMerchantSettingsMap();
    const printServiceEnabled = resolveMerchantPrintServiceEnabled(settingsMap[account.id]);
    // 认知书有独立商户页，当前工作台只展示小画任务。
    const result = printStore.listMerchantTaskReferences({
      ownerId: account.id,
      visitorIds,
      paidFrom: todayOnly ? getShanghaiDayStartIso() : "",
      page: req.query?.page,
      limit,
      includePending: true,
      // 不提供打印服务的店家不再展示自定义打印任务。
      includeCustom: printServiceEnabled
    });
    const confirmPrintCoinCostPerImage = resolveMerchantConfirmPrintCoinCost(settingsMap[account.id]);
    res.json({
      total: result.total,
      page: result.page,
      limit: result.limit,
      confirmPrintCoinCostPerImage,
      items: result.items.map((reference) => {
        if (reference.kind === "custom") return customPrintService.toTask(printStore.readPrintJob(reference.id));
        const order = orderStore.readOrderWithRelations(reference.id);
        const buyer = order.accountId ? commerceStore.readAccount(order.accountId) : null;
        return toMerchantTask(
          {
            ...order,
            buyerName: buyer ? getAccountDisplayName(buyer) : "访客",
            printJob: printStore.findPrintJobByOrder(order.id)
          },
          confirmPrintCoinCostPerImage,
          printServiceEnabled
        );
      })
    });
  } catch (error) {
    next(error);
  }
});

// 店家自己重试失败的打印任务，避免重复出纸由店家确认。
app.post("/api/merchant/print-jobs/:jobId/retry", async (req, res, next) => {
  try {
    const account = await requireMerchantAccount(req);
    const job = printStore.readPrintJob(req.params.jobId);
    if (!job) throw createHttpError(404, "打印任务不存在。");
    if (job.layoutMode === CUSTOM_LAYOUT_MODE) {
      if (job.storeOwnerAccountId !== account.id) throw createHttpError(403, "该任务不属于你的店铺。");
      if (job.status !== "failed") throw createHttpError(400, "只有失败的打印任务可以重试。");
      const completed = req.body?.completedCopies;
      if (!Number.isInteger(completed) || completed < 0 || completed > job.copies) throw createHttpError(400, "请核对已出纸份数。");
      if (completed === job.copies) return res.json({ job: printStore.retryPrintJob(job.id, { completedCopies: completed }) });
      const device = customPrintService.requireDevice(account.id);
      return res.json({ job: printStore.retryPrintJob(job.id, { deviceId: device.deviceId, completedCopies: completed }) });
    }
    const order = orderStore.readOrder(job.orderId);
    if (!order || String(order.storeOwnerAccountId || "") !== account.id) {
      throw createHttpError(403, "该任务不属于你的店铺。");
    }
    if (job.status !== "failed") throw createHttpError(400, "只有失败的打印任务可以重试。");
    const device = printStore.findPrintDeviceByStoreOwner(account.id);
    if (!String(job.deviceId || "").trim() && !device) {
      throw createHttpError(409, "当前店铺还没有绑定打印设备，请先绑定后再重试。");
    }
    res.json({ job: printStore.retryPrintJob(job.id, { deviceId: device?.deviceId || "" }) });
  } catch (error) {
    next(error);
  }
});

// 店家补打：按任务内选中的图片与份数重新生成一个打印任务，不计费、沿用自动排版。
app.post("/api/merchant/tasks/:taskNo/reprint", async (req, res, next) => {
  try {
    const account = await requireMerchantAccount(req);
    const order = orderStore.readOrderByNo(String(req.params.taskNo || "").trim());
    if (!order) throw createHttpError(404, "任务不存在。");
    const visitorIds = await listStoreOwnerVisitorIds(account.id);
    const owned = visitorIds.includes(String(order.visitorId || "")) ||
      String(order.storeOwnerAccountId || "") === account.id;
    if (!owned) throw createHttpError(403, "该任务不属于你的店铺。");
    const device = printStore.findPrintDeviceByStoreOwner(account.id);
    if (!device) throw createHttpError(409, "当前店铺还没有绑定打印设备，请先绑定后再补打。");
    const selections = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!selections.length) throw createHttpError(400, "请至少选择一张图片。");
    const items = orderStore.readOrderItems(order.id);
    const archiveDir = path.join(orderOriginalArchiveRoot, order.id);
    const archiveFiles = existsSync(archiveDir) ? readdirSync(archiveDir) : [];
    const imageUrls = [];
    for (const selection of selections) {
      const jobId = String(selection?.jobId || "");
      const copies = Math.min(Math.max(Math.trunc(Number(selection?.copies) || 1), 1), 20);
      const item = items.find((entry) => String(entry.jobId || "") === jobId);
      if (!item) continue;
      const sortOrder = Number(item.sortOrder || 0);
      const archiveName = `original-${String(sortOrder + 1).padStart(2, "0")}`;
      const archivedFile = archiveFiles.find((name) => path.parse(name).name === archiveName);
      const assetUrl = archivedFile
        ? `/order-original-downloads/${order.id}/${archivedFile}`
        : String(item.imageUrl || "");
      if (!assetUrl) continue;
      for (let copy = 0; copy < copies; copy += 1) imageUrls.push(assetUrl);
    }
    if (!imageUrls.length) throw createHttpError(400, "选中的图片没有可打印的原图。");
    const printSizeProblem = await merchantPrintSizeProblem(device, imageUrls);
    if (printSizeProblem) throw createHttpError(400, printSizeProblem, printSizeProblem);
    // print_jobs.order_id 有唯一索引，补打任务用独立单号，避免与原任务冲突。
    const job = printStore.createPrintJob({
      orderId: `reprint-${order.orderNo || order.id}-${Date.now()}`,
      deviceId: device.deviceId,
      imageUrls,
      layoutMode: "2up"
    });
    res.json({ job, imageCount: imageUrls.length });
  } catch (error) {
    next(error);
  }
});

// 店家确认线下收款：扣币并解锁原图，不创建打印任务，打印由单独按钮触发。
app.post("/api/merchant/tasks/:taskNo/confirm", async (req, res, next) => {
  try {
    const account = await requireMerchantAccount(req);
    const order = orderStore.readOrderByNo(String(req.params.taskNo || "").trim());
    if (!order) throw createHttpError(404, "任务不存在。");
    const visitorIds = await listStoreOwnerVisitorIds(account.id);
    const owned = visitorIds.includes(String(order.visitorId || "")) ||
      String(order.storeOwnerAccountId || "") === account.id;
    if (!owned) throw createHttpError(403, "该任务不属于你的店铺。");
    if (normalizeOrderFulfillmentMode(order.fulfillmentMode) !== "onsite") {
      throw createHttpError(400, "只有到店订单可以确认收款。");
    }
    if (String(order.fulfillmentStatus || "") === "cancelled") throw createHttpError(409, "订单已取消，不能确认收款。");
    if (order.paymentStatus === "paid") {
      return res.json({ order: toPublicOrder(orderStore.readOrderWithRelations(order.id)) });
    }

    const settingsMap = await readMerchantSettingsMap();
    const costPerImage = resolveMerchantConfirmPrintCoinCost(settingsMap[account.id]);
    const imageCount = orderStore.readOrderItems(order.id).length || Number(order.itemCount || 0);
    const totalCost = costPerImage * imageCount;
    let chargedAmount = 0;
    let chargedCreated = false;
    if (totalCost > 0) {
      const charge = commerceStore.chargeCreditsFromAccount({
        accountId: account.id,
        amount: totalCost,
        reason: "merchant_confirm_print_charge",
        referenceType: "merchant_confirm_print_charge",
        referenceId: order.id,
        note: `确认收款：${imageCount} 张 × ${costPerImage} 币`
      });
      if (!charge.ok) throw createHttpError(409, "币余额不足，请先购买币后再确认收款。");
      chargedAmount = totalCost;
      chargedCreated = charge.created === true;
    }

    try {
      const paidAt = new Date().toISOString();
      const paidOrder = orderStore.updateOrderAndAppendEvent(order.id, {
        paymentStatus: "paid",
        fulfillmentStatus: "new",
        lastPaymentChannel: "offline_merchant",
        lastPaymentError: "",
        paidAt
      }, {
        eventType: "merchant_offline_collection",
        eventId: `${order.id}:merchant_offline_collection`,
        success: true,
        payload: { mode: "offline", confirmedBy: "merchant", storeOwnerAccountId: account.id }
      });
      queueOrderOriginalImageBundle(paidOrder);
      res.json({ order: toPublicOrder(orderStore.readOrderWithRelations(order.id)) });
    } catch (error) {
      if (chargedAmount > 0 && chargedCreated) {
        try {
          commerceStore.refundCreditsFromAccount({
            accountId: account.id,
            amount: chargedAmount,
            reason: "merchant_confirm_print_charge_refund",
            referenceType: "merchant_confirm_print_charge_refund",
            referenceId: order.id,
            note: "确认收款失败，退回扣币"
          });
        } catch (refundError) {
          console.error("[merchant] 确认收款失败退回扣币失败", refundError);
        }
      }
      throw error;
    }
  } catch (error) {
    next(error);
  }
});

// 店家点击打印：必须已确认收款，只创建打印任务，不再扣币。
app.post("/api/merchant/tasks/:taskNo/print", async (req, res, next) => {
  try {
    const account = await requireMerchantAccount(req);
    const order = orderStore.readOrderByNo(String(req.params.taskNo || "").trim());
    if (!order) throw createHttpError(404, "任务不存在。");
    const visitorIds = await listStoreOwnerVisitorIds(account.id);
    const owned = visitorIds.includes(String(order.visitorId || "")) ||
      String(order.storeOwnerAccountId || "") === account.id;
    if (!owned) throw createHttpError(403, "该任务不属于你的店铺。");
    if (normalizeOrderFulfillmentMode(order.fulfillmentMode) !== "onsite") {
      throw createHttpError(400, "只有到店订单可以打印。");
    }
    if (String(order.fulfillmentStatus || "") === "cancelled") throw createHttpError(409, "订单已取消，不能打印。");
    const settingsMap = await readMerchantSettingsMap();
    const printServiceEnabled = resolveMerchantPrintServiceEnabled(settingsMap[account.id]);
    if (!printServiceEnabled) throw createHttpError(400, "未开通打印服务。");
    if (order.paymentStatus !== "paid") throw createHttpError(409, "请先确认收款，再开始打印。");
    const existingJob = printStore.findPrintJobByOrder(order.id);
    if (existingJob) return res.json({ job: existingJob, order: toPublicOrder(orderStore.readOrderWithRelations(order.id)) });

    const device = printStore.findPrintDeviceByStoreOwner(account.id);
    if (!device) throw createHttpError(409, "请先绑定打印设备。");
    const originals = collectOrderOriginalImages(order);
    const imageUrls = originals.length ? originals : collectOrderGeneratedImages(order);
    if (!imageUrls.length) throw createHttpError(409, "订单没有可打印的图片。");
    const printSizeProblem = await merchantPrintSizeProblem(device, imageUrls);
    if (printSizeProblem) throw createHttpError(400, printSizeProblem, printSizeProblem);

    const job = printStore.createPrintJob({ orderId: order.id, deviceId: device.deviceId, imageUrls });
    res.json({ job, order: toPublicOrder(orderStore.readOrderWithRelations(order.id)) });
  } catch (error) {
    next(error);
  }
});

// 店家确认收款后自行下载原图、用自定义打印出片：允许手动把到店任务置为已完成。
app.post("/api/merchant/tasks/:taskNo/complete", async (req, res, next) => {
  try {
    const account = await requireMerchantAccount(req);
    const order = orderStore.readOrderByNo(String(req.params.taskNo || "").trim());
    if (!order) throw createHttpError(404, "任务不存在。");
    const visitorIds = await listStoreOwnerVisitorIds(account.id);
    const owned = visitorIds.includes(String(order.visitorId || "")) ||
      String(order.storeOwnerAccountId || "") === account.id;
    if (!owned) throw createHttpError(403, "该任务不属于你的店铺。");
    if (normalizeOrderFulfillmentMode(order.fulfillmentMode) !== "onsite") {
      throw createHttpError(400, "只有到店订单可以标记已打印。");
    }
    if (String(order.fulfillmentStatus || "") === "cancelled") {
      throw createHttpError(409, "订单已取消，不能标记已打印。");
    }
    if (order.paymentStatus !== "paid") throw createHttpError(409, "请先确认收款，再标记已打印。");
    if (printStore.findPrintJobByOrder(order.id)) {
      throw createHttpError(409, "已提交打印任务，不能手动标记已打印。");
    }
    if (String(order.fulfillmentStatus || "") === "completed") {
      return res.json({ order: toPublicOrder(orderStore.readOrderWithRelations(order.id)) });
    }
    orderStore.updateOrderAndAppendEvent(order.id, {
      fulfillmentStatus: "completed",
      completedAt: new Date().toISOString()
    }, {
      eventType: "merchant_order_completed",
      eventId: `${order.id}:merchant_order_completed`,
      success: true,
      payload: { completedBy: "merchant", storeOwnerAccountId: account.id }
    });
    res.json({ order: toPublicOrder(orderStore.readOrderWithRelations(order.id)) });
  } catch (error) {
    next(error);
  }
});

// 店家删除尚未打印的到店订单；已提交打印的任务不能删除。
app.post("/api/merchant/tasks/:taskNo/delete", async (req, res, next) => {
  try {
    const account = await requireMerchantAccount(req);
    const order = orderStore.readOrderByNo(String(req.params.taskNo || "").trim());
    if (!order) throw createHttpError(404, "任务不存在。");
    const visitorIds = await listStoreOwnerVisitorIds(account.id);
    const owned = visitorIds.includes(String(order.visitorId || "")) ||
      String(order.storeOwnerAccountId || "") === account.id;
    if (!owned) throw createHttpError(403, "该任务不属于你的店铺。");
    if (normalizeOrderFulfillmentMode(order.fulfillmentMode) !== "onsite") {
      throw createHttpError(400, "只有到店订单可以在工作台删除。");
    }
    if (String(order.fulfillmentStatus || "") === "cancelled") {
      return res.json({ order: toPublicOrder(orderStore.readOrderWithRelations(order.id)) });
    }
    if (printStore.findPrintJobByOrder(order.id)) {
      throw createHttpError(409, "已提交打印，不能删除。");
    }
    const cancelledAt = new Date().toISOString();
    const cancelled = orderStore.updateOrderAndAppendEvent(order.id, {
      fulfillmentStatus: "cancelled",
      paymentStatus: order.paymentStatus === "unpaid" ? "expired" : order.paymentStatus,
      cancelledAt
    }, {
      eventType: "merchant_order_cancelled",
      eventId: `${order.id}:merchant_order_cancelled`,
      success: true,
      payload: { cancelledBy: "merchant", storeOwnerAccountId: account.id }
    });
    res.json({ order: toPublicOrder(cancelled) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/merchant/jobs/:jobId/original", async (req, res, next) => {
  try {
    // 客户已支付的订单，商家同样可以下载原图；未支付则拒绝。
    const account = await requireMerchantAccount(req);
    const job = await readImageJob(req.params.jobId);
    if (!job) throw createHttpError(404, "任务不存在。");
    const visitorIds = await listStoreOwnerVisitorIds(account.id);
    const owned =
      visitorIds.includes(String(job.ownerVisitorId || "")) ||
      (job.storeOwnerAccountId && String(job.storeOwnerAccountId) === account.id);
    if (!owned) throw createHttpError(403, "该任务不属于你的店铺。", "该任务不属于你的店铺。");
    const paidJobIds = new Set(orderStore.listPaidJobIdsForVisitors({ visitorIds }));
    if (!paidJobIds.has(String(job.jobId || ""))) {
      throw createHttpError(403, "请确认收款后再查看原图。", "请确认收款后再查看原图。");
    }
    const file = await resolveJobImageFile(job);
    if (!file) throw createHttpError(404, "原图不存在。");
    await sendPublicClipOriginalImage(res, job, file);
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "下载原图失败，请稍后再试。" });
  }
});

const customPrintService = createCustomPrintService({
  root: customPrintRoot,
  printStore,
  resolveMerchantAccess,
  resolveDeviceHealth,
  // 自定义打印的画布纸张与调色跟随商户当前预设，切换预设后自动适配。
  resolveOwnerPrintConfig: async (ownerId) => {
    const device = printStore.findPrintDeviceByStoreOwner(ownerId);
    return device ? await resolveMerchantDevicePrintConfig(device) : DEFAULT_PRINT_CONFIG;
  }
});
customPrintService.register(app, upload);

// 服务端整页排版：开关默认 legacy，保持旧链路；设为 server 且盒子支持 server-sheet-v1 时启用。
const printSheetRoot = path.join(rootDir, "data", "print-sheets");
const printSheetService = createPrintSheetService({
  cacheRoot: printSheetRoot,
  resolveAssetFilePath: (assetUrl) => resolvePublicAssetFilePath(assetUrl)
});
function isServerSheetEnabled() {
  return String(process.env.PRINT_SHEET_MODE || "legacy").trim().toLowerCase() === "server";
}

app.get("/api/merchant/settings", async (req, res, next) => {
  try {
    const account = await requireMerchantAccount(req);
    const settingsMap = await readMerchantSettingsMap();
    res.json({
      phone: String(settingsMap[account.id]?.phone || ""),
      wechatAlertEnabled: settingsMap[account.id]?.wechatAlertEnabled !== false,
      printServiceEnabled: resolveMerchantPrintServiceEnabled(settingsMap[account.id]),
      printSize: normalizeMerchantPrintSize(settingsMap[account.id]?.printSize),
      printPresetId: String(settingsMap[account.id]?.printPresetId || ""),
      customPrintPresets: resolveMerchantCustomPrintPresets(settingsMap[account.id])
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/merchant/settings", async (req, res, next) => {
  try {
    const account = await requireMerchantAccount(req);
    const settingsMap = await readMerchantSettingsMap();
    // 支持只改其中一项，未提交的字段保持原值。
    const nextSettings = { ...(settingsMap[account.id] || {}) };
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, "phone")) {
      const phone = String(req.body.phone || "").trim();
      if (phone && !/^1[3-9]\d{9}$/.test(phone)) {
        throw createHttpError(400, "请填写正确的 11 位手机号。", "请填写正确的 11 位手机号。");
      }
      nextSettings.phone = phone;
    }
    if (typeof req.body?.wechatAlertEnabled === "boolean") {
      nextSettings.wechatAlertEnabled = req.body.wechatAlertEnabled;
    }
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, "printPresetId")) {
      const presetId = String(req.body.printPresetId || "").trim();
      if (!presetId) {
        delete nextSettings.printPresetId;
      } else {
        const preset = printStore.readPrintPreset(presetId);
        if (!preset) throw createHttpError(400, "打印预设不存在，请刷新后重试。");
        nextSettings.printPresetId = preset.id;
      }
    }
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, "printSize")) {
      if (req.body.printSize === null) {
        delete nextSettings.printSize;
      } else {
        nextSettings.printSize = normalizeMerchantPrintSize(req.body.printSize);
        if (!nextSettings.printSize) {
          throw createHttpError(400, "目标尺寸需在 10 到 200 毫米之间。");
        }
      }
    }
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, "customPrintPresets")) {
      if (req.body.customPrintPresets === null) {
        delete nextSettings.customPrintPresets;
      } else if (!Array.isArray(req.body.customPrintPresets)) {
        throw createHttpError(400, "尺寸预设格式不正确。");
      } else if (req.body.customPrintPresets.length > MAX_CUSTOM_PRINT_PRESETS) {
        throw createHttpError(400, `最多保存 ${MAX_CUSTOM_PRINT_PRESETS} 个尺寸预设。`);
      } else {
        const presets = [];
        const seen = new Set();
        for (const entry of req.body.customPrintPresets) {
          const preset = normalizeCustomPrintPreset(entry);
          if (!preset) throw createHttpError(400, "尺寸预设需在 0.1 到 300 毫米之间。");
          const key = `${preset.widthMm}x${preset.heightMm}`;
          if (seen.has(key)) continue;
          seen.add(key);
          presets.push(preset);
        }
        nextSettings.customPrintPresets = presets;
      }
    }
    // 尺寸和预设一起校验：预设决定纸张与可打印区，尺寸必须放得下。
    const device = printStore.findPrintDeviceByStoreOwner(account.id);
    if (device && nextSettings.printSize) {
      const preset = nextSettings.printPresetId ? printStore.readPrintPreset(nextSettings.printPresetId) : null;
      const baseConfig = resolveDevicePrintConfig(device);
      const config = preset ? applyPresetConfig(baseConfig, preset.config) : baseConfig;
      const problem = validateMerchantPrintSize(nextSettings.printSize, config.profile);
      if (problem) throw createHttpError(400, problem, problem);
    }
    nextSettings.updatedAt = new Date().toISOString();
    settingsMap[account.id] = nextSettings;
    await writeMerchantSettingsMap(settingsMap);
    res.json({
      phone: String(nextSettings.phone || ""),
      wechatAlertEnabled: nextSettings.wechatAlertEnabled !== false,
      printSize: normalizeMerchantPrintSize(nextSettings.printSize),
      printPresetId: String(nextSettings.printPresetId || ""),
      customPrintPresets: resolveMerchantCustomPrintPresets(nextSettings)
    });
  } catch (error) {
    next(error);
  }
});

// 商户可选打印预设：只返回纸张、可打印区等排版参数，不含设备连接信息。
app.get("/api/merchant/print-presets", async (req, res, next) => {
  try {
    await requireMerchantAccount(req);
    res.json({
      presets: printStore.listPrintPresets().map((preset) => ({
        id: preset.id,
        name: preset.name,
        config: preset.config,
        updatedAt: preset.updatedAt
      }))
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/auth/wechat/authorize", (req, res, next) => {
  try {
    if (!isWechatBrowser(req)) throw createHttpError(400, "请在微信内置浏览器中使用微信登录。", "请在微信内打开后再使用微信登录。");
    const authorizationUrl = createWebWechatAuthorizationUrl(req, req.query?.returnTo);
    if (!authorizationUrl) {
      throw createHttpError(503, "微信网页登录未完成配置。", "微信登录暂未配置完成，请使用邮箱登录。");
    }
    const state = new URL(authorizationUrl).searchParams.get("state") || "";
    setWechatOAuthStateCookie(req, res, state);
    res.redirect(302, authorizationUrl);
  } catch (error) {
    next(error);
  }
});

app.get("/api/auth/wechat/callback", async (req, res, next) => {
  try {
    const receivedState = String(req.query?.state || "");
    const expectedState = String(parseCookies(req)[WEB_WECHAT_OAUTH_STATE_COOKIE_NAME] || "");
    clearWechatOAuthStateCookie(req, res);
    if (!expectedState || !safeCompareString(expectedState, receivedState)) {
      throw createHttpError(400, "微信授权状态无效，请重新发起登录。", "微信登录已失效，请重新发起。");
    }
    const state = verifyWebWechatOAuthState(receivedState);
    const code = String(req.query?.code || "").trim();
    if (!code) throw createHttpError(400, "微信授权未返回 code。", "微信登录未完成，请重试。");
    const profile = await fetchWechatWebUserProfile(code);
    const guestAccountId = req.webAccount && !req.webAccount.isRegistered ? req.webAccount.id : "";
    const signupStoreOwner = getActiveVisitorStoreOwner(await getVisitorState(req));
    const account = commerceStore.createOrGetWebAccount({
      openId: profile.openId,
      visitorId: req.visitorId,
      guestAccountId,
      nickname: profile.nickname,
      avatarUrl: profile.avatarUrl,
      signupCredits: WEB_SIGNUP_CREDITS,
      signupBeans: WEB_SIGNUP_BEANS,
      clientIp: req.webClientIp || getClientIp(req),
      deviceId: req.webDeviceId || "",
      signupFunderAccountId: signupStoreOwner?.storeOwnerAccountId || ""
    });
    if (account.accountStatus === "disabled") throw createHttpError(403, "该账户已被禁用，请联系管理员。");
    commerceStore.markReferralRegistered(account.id);
    const session = commerceStore.createUserSession(account.id, { ttlMs: USER_SESSION_TTL_MS });
    clearWebAccountCookie(req, res);
    setUserSessionCookie(req, res, session.id);
    res.redirect(302, state.returnTo);
  } catch (error) {
    next(error);
  }
});

// 微信外浏览器扫码登录：手机微信打开确认页并确认后，桌面端轮询换取登录态。
const WECHAT_QR_LOGIN_TTL_MS = 5 * 60 * 1000;
const WECHAT_QR_LOGIN_RATE_LIMIT = 30;
const WECHAT_QR_LOGIN_RATE_WINDOW_MS = 10 * 60 * 1000;
const wechatQrLoginSessions = new Map();
const wechatQrLoginCreateLog = new Map();

function normalizeWechatQrLoginToken(value) {
  const token = String(value || "").trim();
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) return "";
  return token;
}

function pruneWechatQrLoginSessions(now = Date.now()) {
  for (const [scanToken, session] of wechatQrLoginSessions) {
    if (session.expiresAt <= now) wechatQrLoginSessions.delete(scanToken);
  }
}

function readWechatQrLoginSession(scanToken, now = Date.now()) {
  const token = normalizeWechatQrLoginToken(scanToken);
  if (!token) return null;
  const session = wechatQrLoginSessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= now) {
    wechatQrLoginSessions.delete(token);
    return null;
  }
  return session;
}

function findWechatQrLoginSessionByPollToken(pollToken, now = Date.now()) {
  const token = normalizeWechatQrLoginToken(pollToken);
  if (!token) return null;
  for (const session of wechatQrLoginSessions.values()) {
    if (session.pollToken === token) {
      if (session.expiresAt <= now) {
        wechatQrLoginSessions.delete(session.scanToken);
        return null;
      }
      return session;
    }
  }
  return null;
}

app.post("/api/auth/qr-login/create", (req, res, next) => {
  try {
    const now = Date.now();
    pruneWechatQrLoginSessions(now);
    const rateKey = getClientIp(req) || String(req.visitorId || "unknown");
    const recent = pruneTimestamps(wechatQrLoginCreateLog, rateKey, WECHAT_QR_LOGIN_RATE_WINDOW_MS, now);
    if (recent.length >= WECHAT_QR_LOGIN_RATE_LIMIT) {
      throw createHttpError(429, "登录二维码生成过于频繁，请稍后再试。");
    }
    recent.push(now);
    wechatQrLoginCreateLog.set(rateKey, recent);
    const scanToken = randomBytes(24).toString("base64url");
    const pollToken = randomBytes(24).toString("base64url");
    const expiresAt = now + WECHAT_QR_LOGIN_TTL_MS;
    wechatQrLoginSessions.set(scanToken, {
      scanToken,
      pollToken,
      status: "pending",
      createdAt: now,
      scannedAt: 0,
      confirmedAt: 0,
      expiresAt,
      accountId: "",
      visitorId: String(req.visitorId || ""),
      guestAccountId: req.webAccount && !req.webAccount.isRegistered ? req.webAccount.id : ""
    });
    const qrUrl = `${getRequestOrigin(req)}/qr-login?token=${encodeURIComponent(scanToken)}`;
    res.status(201).json({
      pollToken,
      qrUrl,
      expiresAt: new Date(expiresAt).toISOString(),
      expiresInSeconds: Math.round(WECHAT_QR_LOGIN_TTL_MS / 1000)
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/qr-login/scan", (req, res, next) => {
  try {
    if (!isWechatBrowser(req)) throw createHttpError(400, "请在微信中打开登录确认页。");
    const now = Date.now();
    pruneWechatQrLoginSessions(now);
    const session = readWechatQrLoginSession(req.body?.token, now);
    if (!session) throw createHttpError(410, "二维码已失效，请在电脑上刷新二维码后重试。");
    if (session.status === "pending") {
      session.status = "scanned";
      session.scannedAt = now;
    }
    res.json({ status: session.status, expiresAt: new Date(session.expiresAt).toISOString() });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/qr-login/confirm", (req, res, next) => {
  try {
    if (!isWechatBrowser(req)) throw createHttpError(400, "请在微信中打开登录确认页。");
    if (!req.userSession || !req.webAccount?.isRegistered) throw createHttpError(401, "请先完成微信登录后再确认。");
    if (req.webAccount.accountStatus === "disabled") throw createHttpError(403, "该账户已被禁用，请联系管理员。");
    const now = Date.now();
    pruneWechatQrLoginSessions(now);
    const session = readWechatQrLoginSession(req.body?.token, now);
    if (!session) throw createHttpError(410, "二维码已失效，请在电脑上刷新二维码后重试。");
    if (session.status === "confirmed") throw createHttpError(409, "该二维码已确认使用，请在电脑上刷新二维码后重试。");
    session.status = "confirmed";
    session.confirmedAt = now;
    session.accountId = req.webAccount.id;
    res.json({ status: "confirmed" });
  } catch (error) {
    next(error);
  }
});

app.get("/api/auth/qr-login/status", async (req, res, next) => {
  try {
    const now = Date.now();
    pruneWechatQrLoginSessions(now);
    const session = findWechatQrLoginSessionByPollToken(req.query?.pollToken, now);
    if (!session) {
      res.json({ status: "expired" });
      return;
    }
    if (session.status !== "confirmed" || !session.accountId) {
      res.json({
        status: session.status === "scanned" ? "scanned" : "pending",
        expiresAt: new Date(session.expiresAt).toISOString()
      });
      return;
    }
    const account = commerceStore.readAccount(session.accountId);
    if (!account?.isRegistered) {
      wechatQrLoginSessions.delete(session.scanToken);
      throw createHttpError(410, "登录账户不存在，请在电脑上刷新二维码后重试。");
    }
    if (account.accountStatus === "disabled") {
      wechatQrLoginSessions.delete(session.scanToken);
      throw createHttpError(403, "该账户已被禁用，请联系管理员。");
    }
    const guestAccount = req.webAccount && !req.webAccount.isRegistered && req.webAccount.id === session.guestAccountId ? req.webAccount : null;
    const linkedVisitorId = String(session.visitorId || req.visitorId || "");
    if (linkedVisitorId) commerceStore.linkVisitor(account.id, linkedVisitorId);
    const loggedInAccount = commerceStore.recordAccountLogin(account.id);
    if (linkedVisitorId) {
      await mergeGuestAssetsIntoAccount({
        account: loggedInAccount,
        visitorId: linkedVisitorId,
        mergeClip: false,
        mergeBodyBooks: true
      });
    }
    const mergeableAssets = await getMergeableGuestAssets({ guestAccount, visitorId: linkedVisitorId });
    const sessionRecord = commerceStore.createUserSession(account.id, { ttlMs: USER_SESSION_TTL_MS });
    req.webAccount = loggedInAccount;
    req.userSession = { ...sessionRecord, account: loggedInAccount };
    clearWebAccountCookie(req, res);
    setUserSessionCookie(req, res, sessionRecord.id);
    wechatQrLoginSessions.delete(session.scanToken);
    res.json({
      status: "confirmed",
      authenticated: true,
      account: toPublicCommerceAccount(loggedInAccount),
      mergeableAssets
    });
  } catch (error) {
    next(error);
  }
});

// 小画首页「扫码做同款」：返回公众号 JS-SDK 的 config 签名参数。
// 只允许为本站页面地址签名，避免被外部站点当作通用签名服务。
const WECHAT_JS_CONFIG_RATE_LIMIT = 20;
const WECHAT_JS_CONFIG_RATE_WINDOW_MS = 60 * 1000;
const wechatJsConfigRequestLog = new Map();

app.get("/api/wechat/js-config", async (req, res, next) => {
  try {
    const now = Date.now();
    const visitorKey = String(req.visitorId || "");
    if (visitorKey) {
      const recent = pruneTimestamps(wechatJsConfigRequestLog, visitorKey, WECHAT_JS_CONFIG_RATE_WINDOW_MS, now);
      if (recent.length >= WECHAT_JS_CONFIG_RATE_LIMIT) {
        throw createHttpError(429, "扫码请求过于频繁，请稍后再试。");
      }
      recent.push(now);
      wechatJsConfigRequestLog.set(visitorKey, recent);
    }

    const { appId, appSecret } = getWechatAlertConfig();
    if (!appId || !appSecret) throw createHttpError(503, "扫码功能暂未配置完成。");

    const rawUrl = String(req.query?.url || "").trim();
    let target;
    try {
      target = new URL(rawUrl);
    } catch {
      throw createHttpError(400, "页面地址不合法。");
    }
    if (!["http:", "https:"].includes(target.protocol)) throw createHttpError(400, "页面地址不合法。");

    const allowedHosts = new Set(["www.petpaint.top", "petpaint.top"]);
    try {
      const requestHost = new URL(getRequestOrigin(req)).host;
      if (requestHost) allowedHosts.add(requestHost);
    } catch {}
    if (!allowedHosts.has(target.host)) throw createHttpError(400, "页面地址不合法。");

    const signatureUrl = `${target.origin}${target.pathname}${target.search}`;
    const ticket = await getWechatJsapiTicket();
    const nonceStr = randomUUID().replace(/-/g, "");
    const timestamp = Math.floor(now / 1000);
    const signature = buildWechatJsapiSignature({ ticket, nonceStr, timestamp, url: signatureUrl });
    res.json({ appId, timestamp, nonceStr, signature });
  } catch (error) {
    next(error);
  }
});

app.post("/api/referrals/link", requireWebAccount, async (req, res, next) => {
  try {
    assertRegisteredAccount(req);
    const referral = commerceStore.getOrCreateReferralLink(req.webAccount.id);
    const styleId = String(req.body?.styleId || "").trim();
    const isDrawTarget = Boolean(styleId) || req.body?.target === "draw-card";
    const inviteUrl = new URL(isDrawTarget ? "/" : "/book", getRequestOrigin(req));
    inviteUrl.searchParams.set("invite", referral.token);
    if (styleId) {
      const styles = await readStyles();
      const style = styles.find((item) => String(item.id || "") === styleId);
      if (!style || !normalizeDrawCardEnabled(style.drawCardEnabled, true)) {
        throw createHttpError(400, "该风格暂不支持抽卡，无法生成风格码。");
      }
      inviteUrl.searchParams.set("sameStyleId", style.id);
    }
    res.json({ inviteUrl: inviteUrl.toString() });
  } catch (error) {
    next(error);
  }
});

app.get("/api/public/style-qr", requireWebAccount, async (req, res, next) => {
  try {
    assertRegisteredAccount(req);
    const styleId = String(req.query?.styleId || "").trim();
    const styles = await readStyles();
    const style = styles.find((item) => String(item.id || "") === styleId);
    if (!style || !normalizeDrawCardEnabled(style.drawCardEnabled, true)) {
      throw createHttpError(400, "该风格暂不支持抽卡，无法生成风格码。");
    }
    const referral = commerceStore.getOrCreateReferralLink(req.webAccount.id);
    const inviteUrl = buildPublicPreviewQrUrl({ styleId: style.id, referralCode: referral.token });
    res.json({
      styleId: style.id,
      styleName: String(style.name || style.title || ""),
      inviteUrl,
      dataUrl: await renderQrPngDataUrl(inviteUrl)
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/referrals/me", requireWebAccount, (req, res, next) => {
  try {
    assertRegisteredAccount(req);
    const referral = commerceStore.getOrCreateReferralLink(req.webAccount.id);
    const inviteUrl = new URL("/book", getRequestOrigin(req));
    inviteUrl.searchParams.set("invite", referral.token);
    res.json({
      inviteUrl: inviteUrl.toString(),
      ...commerceStore.getReferralSummary(req.webAccount.id)
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/referrals/capture", requireWebAccount, (req, res, next) => {
  try {
    const result = commerceStore.captureReferral({
      token: String(req.body?.token || ""),
      inviteeAccountId: req.webAccount.id
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

app.post("/api/referrals/visit", requireWebAccount, (req, res, next) => {
  try {
    res.json(commerceStore.recordReferralVisit({
      token: String(req.body?.token || ""),
      visitorId: req.visitorId,
      accountId: req.webAccount?.id || ""
    }));
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/email-code", async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const purpose = String(req.body?.purpose || "register").trim();
    if (!email) throw createHttpError(400, "请输入正确的邮箱地址。");
    if (!new Set(["register", "reset_password"]).has(purpose)) throw createHttpError(400, "验证码用途无效。");
    const existing = commerceStore.readAccountByEmail(email);
    if (purpose === "register" && existing?.isRegistered) throw createHttpError(409, "该邮箱已注册，请直接登录。");
    if (purpose === "reset_password" && !existing?.isRegistered) throw createHttpError(404, "该邮箱尚未注册。");
    const code = String(randomInt(100000, 1000000));
    const expiresAt = new Date(Date.now() + EMAIL_CODE_TTL_MS).toISOString();
    commerceStore.createEmailVerification({
      email,
      purpose,
      codeHash: hashEmailVerificationCode({ email, purpose, code }),
      expiresAt
    });
    await sendEmailVerificationCode({ email, code, purpose });
    res.status(201).json({ ok: true, expiresAt, resendAfterSeconds: 60, ...(isEmailCodeLogOnly() ? { developmentCode: code } : {}) });
  } catch (error) {
    next(await toLoggedAuthHttpError("email-code", error));
  }
});

app.post("/api/auth/register", requireWebAccount, async (req, res, next) => {
  try {
    if (req.webAccount.isRegistered) throw createHttpError(409, "当前账户已完成注册。");
    const email = normalizeEmail(req.body?.email);
    const username = normalizeUsername(req.body?.username);
    const password = String(req.body?.password || "");
    const code = String(req.body?.code || "").trim();
    if (!email || !username || !isValidPassword(password) || !/^\d{6}$/.test(code)) throw createHttpError(400, "请填写完整且有效的注册信息。");
    commerceStore.consumeEmailVerification({
      email,
      purpose: "register",
      matchesCodeHash: (stored) => safeCompareString(stored, hashEmailVerificationCode({ email, purpose: "register", code }))
    });
    const account = commerceStore.upgradeGuestAccount({ accountId: req.webAccount.id, email, username, passwordHash: hashPassword(password) });
    commerceStore.markReferralRegistered(account.id);
    await migrateGuestAssetsToRegisteredAccount({ accountId: account.id, visitorId: req.visitorId });
    const session = commerceStore.createUserSession(account.id, { ttlMs: USER_SESSION_TTL_MS });
    req.webAccount = account;
    req.userSession = { ...session, account };
    clearWebAccountCookie(req, res);
    setUserSessionCookie(req, res, session.id);
    res.status(201).json({ authenticated: true, account: toPublicCommerceAccount(account) });
  } catch (error) {
    next(await toLoggedAuthHttpError("register", error));
  }
});

app.post("/api/auth/login", async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || "");
    const guestAccount = req.webAccount?.isRegistered ? null : req.webAccount;
    const account = commerceStore.readAccountByEmail(email);
    if (!account?.isRegistered || !verifyPassword(password, account.passwordHash)) throw createHttpError(401, "邮箱或密码不正确。");
    if (account.accountStatus === "disabled") throw createHttpError(403, "该账户已被禁用，请联系管理员。");
    commerceStore.linkVisitor(account.id, req.visitorId);
    const loggedInAccount = commerceStore.recordAccountLogin(account.id);
    // A body-book project is the user's ongoing work, not optional clip content.
    // Keep it with the account whenever this browser guest logs into an existing user.
    const linkedVisitorIds = [...new Set([req.visitorId, ...commerceStore.listVisitorIds(loggedInAccount.id)])];
    for (const visitorId of linkedVisitorIds) {
      await mergeGuestAssetsIntoAccount({
        account: loggedInAccount,
        visitorId,
        mergeClip: false,
        mergeBodyBooks: true
      });
    }
    const session = commerceStore.createUserSession(account.id, { ttlMs: USER_SESSION_TTL_MS });
    req.webAccount = loggedInAccount;
    req.userSession = { ...session, account: loggedInAccount };
    clearWebAccountCookie(req, res);
    setUserSessionCookie(req, res, session.id);
    const mergeableAssets = await getMergeableGuestAssets({ guestAccount, visitorId: req.visitorId });
    res.json({ authenticated: true, account: toPublicCommerceAccount(loggedInAccount), mergeableAssets });
  } catch (error) {
    next(await toLoggedAuthHttpError("login", error));
  }
});

app.post("/api/auth/miniprogram/login", async (req, res, next) => {
  try {
    const code = String(req.body?.code || "").trim();
    if (!code) throw createHttpError(400, "缺少小程序登录凭证，请重试。");
    const identity = await fetchWechatMiniProgramIdentity(code);
    const nickname = String(req.body?.nickname || "").trim();
    const requestedAvatarUrl = String(req.body?.avatarUrl || "").trim();
    const avatarUrl = isTrustedWechatAvatarUrl(requestedAvatarUrl) ? requestedAvatarUrl : "";
    const existingAccount = commerceStore.readAccountByOpenId(identity.openId);
    const signupStoreOwner = getActiveVisitorStoreOwner(await getVisitorState(req));
    const account = commerceStore.createOrGetWebAccount({
      openId: identity.openId,
      visitorId: req.visitorId,
      guestAccountId: "",
      nickname,
      avatarUrl,
      signupCredits: WEB_SIGNUP_CREDITS,
      signupBeans: WEB_SIGNUP_BEANS,
      clientIp: req.webClientIp || getClientIp(req),
      deviceId: req.webDeviceId || "",
      signupFunderAccountId: signupStoreOwner?.storeOwnerAccountId || ""
    });
    if (account.accountStatus === "disabled") throw createHttpError(403, "该账户已被禁用，请联系管理员。");
    const inviteToken = String(req.body?.invite || "").trim();
    if (!existingAccount && inviteToken) {
      commerceStore.captureReferral({
        token: inviteToken,
        inviteeAccountId: account.id,
        allowRegistered: true
      });
    }
    commerceStore.markReferralRegistered(account.id);
    const session = commerceStore.createUserSession(account.id, { ttlMs: USER_SESSION_TTL_MS });
    req.webAccount = account;
    req.userSession = { ...session, account };
    clearWebAccountCookie(req, res);
    setUserSessionCookie(req, res, session.id);
    res.json({ authenticated: true, account: toPublicCommerceAccount(account) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/miniprogram/profile", requireWebAccount, upload.single("avatar"), async (req, res, next) => {
  try {
    assertRegisteredAccount(req);
    const nickname = String(req.body?.nickname || "").trim();
    const avatar = req.file;
    const allowedAvatarTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
    if (!nickname) throw createHttpError(400, "请填写昵称。");
    const useDefaultAvatar = String(req.body?.useDefaultAvatar || "").toLowerCase() === "true";
    const keepExistingAvatar = String(req.body?.keepExistingAvatar || "").toLowerCase() === "true";
    if (!avatar && !useDefaultAvatar && !keepExistingAvatar) {
      throw createHttpError(400, "请选择头像或使用默认头像。");
    }
    if (avatar && !allowedAvatarTypes.has(String(avatar.mimetype || ""))) {
      throw createHttpError(400, "请选择 JPG、PNG 或 WebP 格式的头像。");
    }
    if (avatar && avatar.size > 3 * 1024 * 1024) throw createHttpError(400, "头像请控制在 3MB 以内。");

    let avatarUrl = keepExistingAvatar ? String(req.webAccount.wechatAvatarUrl || "") : "/account-avatars/default-avatar.svg";
    if (!avatarUrl) avatarUrl = "/account-avatars/default-avatar.svg";
    if (avatar) {
      const filename = `${randomUUID()}.${extensionForMime(avatar.mimetype)}`;
      await mkdir(accountAvatarPublicRoot, { recursive: true });
      await writeFile(path.join(accountAvatarPublicRoot, filename), avatar.buffer);
      avatarUrl = `/account-avatars/${filename}`;
    }
    const account = commerceStore.updateWechatProfile(req.webAccount.id, {
      nickname,
      avatarUrl
    });
    req.webAccount = account;
    res.json({ account: toPublicCommerceAccount(account) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/guest-assets/merge", requireWebAccount, async (req, res, next) => {
  try {
    if (!req.userSession || !req.webAccount?.isRegistered) throw createHttpError(401, "请先登录注册账户。", "请先登录后再合并访客资产。");
    const result = await mergeGuestAssetsIntoAccount({
      account: req.webAccount,
      visitorId: req.visitorId,
      mergeClip: req.body?.mergeClip === true,
      mergeBodyBooks: req.body?.mergeBodyBooks === true
    });
    res.json({ ok: true, ...result, account: toPublicCommerceAccount(req.webAccount) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/logout", (req, res) => {
  const sessionId = parseCookies(req)[USER_SESSION_COOKIE_NAME];
  if (sessionId) commerceStore.deleteUserSession(sessionId);
  clearUserSessionCookie(req, res);
  clearWebAccountCookie(req, res);
  res.status(204).end();
});

app.post("/api/auth/password-reset", async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || "");
    const code = String(req.body?.code || "").trim();
    if (!email || !isValidPassword(password) || !/^\d{6}$/.test(code)) throw createHttpError(400, "请填写完整且有效的信息。");
    const account = commerceStore.readAccountByEmail(email);
    if (!account?.isRegistered) throw createHttpError(404, "该邮箱尚未注册。");
    commerceStore.consumeEmailVerification({
      email,
      purpose: "reset_password",
      matchesCodeHash: (stored) => safeCompareString(stored, hashEmailVerificationCode({ email, purpose: "reset_password", code }))
    });
    commerceStore.updateAccountPassword(account.id, hashPassword(password));
    res.json({ ok: true });
  } catch (error) {
    next(await toLoggedAuthHttpError("password-reset", error));
  }
});

app.get("/api/payments/wechat/oauth-callback", async (req, res, next) => {
  try {
    const state = verifyOrderPaymentOAuthState(req.query?.state);
    const code = String(req.query?.code || "").trim();
    if (!code) throw createHttpError(400, "微信授权未返回 code。", "微信授权未完成，请返回后重试。");
    if (state.intentId) {
      const intent = commerceStore.readPaymentIntent(state.intentId);
      if (!intent || !["bean_purchase", "coin_purchase"].includes(intent.kind) || intent.accountId !== state.accountId) {
        throw createHttpError(404, "购买单不存在或已失效。", "购买单已失效，请返回后重试。");
      }
      const returnPath = intent.kind === "coin_purchase"
        ? `/?coinPurchaseId=${encodeURIComponent(intent.id)}&coinPayCode=${encodeURIComponent(code)}`
        : `/book?beanPurchaseId=${encodeURIComponent(intent.id)}&beanPayCode=${encodeURIComponent(code)}`;
      res.redirect(302, returnPath);
      return;
    }
    const order = orderStore.readOrder(state.orderId);
    if (!order || order.accountId !== state.accountId) throw createHttpError(404, "订单不存在或已失效。", "订单已失效，请返回订单页重试。");
    const prefix = order.experienceType === "body-book" ? "/book/orders" : "/fridge/orders";
    const returnPath = `${prefix}/${encodeURIComponent(order.id)}`;
    res.redirect(302, `${returnPath}?payCode=${encodeURIComponent(code)}`);
  } catch (error) {
    next(error);
  }
});

app.get("/api/visitor-state", async (req, res) => {
  try {
    res.json(await toPublicWebAccountState(req, req.webAccount));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取访客状态失败，请稍后再试。" });
  }
});

app.get("/api/public/draw-card-styles", async (_req, res) => {
  try {
    const styles = filterDrawCardEligibleStyles(await readStyles());
    res.json({
      styles: styles.map(toPublicDrawCardStyle)
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取抽卡风格失败，请稍后再试。" });
  }
});

// 扫码上传：电脑端生成一次性短效二维码，手机端扫码上传照片后由电脑端取走，
// 全程不要求手机端注册登录；照片仅保存在内存中，过期或取走后立即释放。
const SCAN_UPLOAD_SESSION_TTL_MS = 10 * 60 * 1000;
const SCAN_UPLOAD_MAX_SESSIONS = 200;
const SCAN_UPLOAD_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const scanUploadSessions = new Map();

function pruneScanUploadSessions() {
  const now = Date.now();
  for (const [token, session] of scanUploadSessions) {
    if (!session || session.expiresAt <= now) scanUploadSessions.delete(token);
  }
}

function normalizeScanUploadToken(value) {
  const token = String(value || "").trim();
  return /^[A-Za-z0-9_-]{16,64}$/.test(token) ? token : "";
}

function getScanUploadSession(value) {
  pruneScanUploadSessions();
  const token = normalizeScanUploadToken(value);
  if (!token) return null;
  return scanUploadSessions.get(token) || null;
}

function toScanUploadSessionPayload(session) {
  if (!session) return null;
  const now = Date.now();
  if (session.expiresAt <= now) {
    return { token: session.token, status: "expired", expiresAt: new Date(session.expiresAt).toISOString() };
  }
  if (session.buffer) {
    return {
      token: session.token,
      status: "uploaded",
      expiresAt: new Date(session.expiresAt).toISOString(),
      file: {
        name: session.fileName,
        size: session.size,
        mimeType: session.mimeType
      }
    };
  }
  return { token: session.token, status: "pending", expiresAt: new Date(session.expiresAt).toISOString() };
}

app.post("/api/scan-upload/sessions", (_req, res) => {
  pruneScanUploadSessions();
  while (scanUploadSessions.size >= SCAN_UPLOAD_MAX_SESSIONS) {
    const oldestToken = scanUploadSessions.keys().next().value;
    if (!oldestToken) break;
    scanUploadSessions.delete(oldestToken);
  }
  const now = Date.now();
  const token = randomBytes(18).toString("base64url");
  const session = {
    token,
    createdAt: now,
    expiresAt: now + SCAN_UPLOAD_SESSION_TTL_MS,
    buffer: null,
    fileName: "",
    mimeType: "",
    size: 0,
    uploadedAt: 0
  };
  scanUploadSessions.set(token, session);
  res.status(201).json({ token, expiresAt: new Date(session.expiresAt).toISOString() });
});

app.get("/api/scan-upload/sessions/:token", (req, res) => {
  const session = getScanUploadSession(req.params.token);
  if (!session) {
    return res.status(404).json({ message: "上传二维码已失效，请在电脑端重新生成。" });
  }
  res.setHeader("Cache-Control", "no-store");
  res.json(toScanUploadSessionPayload(session));
});

function pruneUploadedScanSessionsToFit(nextBytes) {
  let total = 0;
  const uploaded = [];
  for (const [token, session] of scanUploadSessions) {
    if (session?.buffer) {
      total += session.buffer.length;
      uploaded.push([token, session]);
    }
  }
  while (uploaded.length && total + nextBytes > SCAN_UPLOAD_MAX_TOTAL_BYTES) {
    const [token, session] = uploaded.shift();
    total -= session.buffer.length;
    scanUploadSessions.delete(token);
  }
}

app.post(
  "/api/scan-upload/sessions/:token/file",
  (req, res, next) => {
    scanUpload.single("image")(req, res, (error) => {
      if (!error) return next();
      if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({ message: "图片太大，请上传不超过 12MB 的照片。" });
      }
      if (error.message === "UNSUPPORTED_IMAGE_TYPE") {
        return res.status(400).json({ message: "仅支持 JPG、PNG、WebP 照片。" });
      }
      return next(error);
    });
  },
  (req, res) => {
    const session = getScanUploadSession(req.params.token);
    if (!session) {
      return res.status(404).json({ message: "上传二维码已失效，请在电脑端重新生成。" });
    }
    if (session.expiresAt <= Date.now()) {
      return res.status(410).json({ message: "上传二维码已过期，请在电脑端重新生成。" });
    }
    if (session.buffer) {
      return res.status(409).json({ message: "这张照片已经上传过了，请回到电脑端查看。" });
    }
    if (!req.file) {
      return res.status(400).json({ message: "请选择一张照片。" });
    }
    if (!/^image\/(?:jpeg|png|webp)$/i.test(String(req.file.mimetype || ""))) {
      return res.status(400).json({ message: "仅支持 JPG、PNG、WebP 照片。" });
    }
    pruneUploadedScanSessionsToFit(req.file.buffer.length);
    session.buffer = req.file.buffer;
    session.fileName = String(req.file.originalname || "phone-photo.jpg").slice(0, 160);
    session.mimeType = req.file.mimetype;
    session.size = req.file.size;
    session.uploadedAt = Date.now();
    res.json({ ok: true, file: { name: session.fileName, size: session.size, mimeType: session.mimeType } });
  }
);

app.get("/api/scan-upload/sessions/:token/file", (req, res) => {
  const session = getScanUploadSession(req.params.token);
  if (!session || !session.buffer) {
    return res.status(404).json({ message: "照片不存在或二维码已失效。" });
  }
  if (session.expiresAt <= Date.now()) {
    return res.status(410).json({ message: "上传二维码已过期，请在电脑端重新生成。" });
  }
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.type(session.mimeType);
  res.setHeader("Content-Disposition", 'inline; filename="phone-photo"');
  res.send(session.buffer);
});

app.delete("/api/scan-upload/sessions/:token", (req, res) => {
  const token = normalizeScanUploadToken(req.params.token);
  if (token) scanUploadSessions.delete(token);
  res.json({ ok: true });
});

app.post("/api/public/merchant-source/claim", async (req, res) => {
  try {
    const result = await claimMerchantSourceForVisitor(req, req.body?.mid || req.body?.merchantId, req.body?.sig || req.body?.signature);
    const activeSource = getActiveVisitorMerchantSource(result.visitor);
    res.json({
      sourceMerchantId: activeSource?.sourceMerchantId || "",
      sourceMerchantName: activeSource?.sourceMerchantName || "",
      claimedNow: result.claimedNow === true,
      expiresAt: activeSource?.sourceExpiresAt || null,
      locked: result.locked === true
    });
  } catch (error) {
    console.error(error);
    res.status(error.status || 400).json({ message: error.publicMessage || "锁定商户来源失败。" });
  }
});

app.post("/api/public/store-owner/claim", async (req, res) => {
  try {
    const result = await claimStoreOwnerForVisitor(req, req.body?.invite || req.body?.token);
    const activeContext = getActiveVisitorStoreOwner(result.visitor);
    res.json({
      storeOwnerAccountId: activeContext?.storeOwnerAccountId || "",
      storeOwnerName: activeContext?.storeOwnerName || "",
      storeOwnerWechatId: activeContext?.storeOwnerWechatId || "",
      claimedNow: result.claimedNow === true,
      expiresAt: activeContext?.storeOwnerExpiresAt || null,
      locked: result.locked === true
    });
  } catch (error) {
    console.error(error);
    res.status(error.status || 400).json({ message: error.publicMessage || "锁定店家来源失败。" });
  }
});

app.post("/api/visit-sessions/report", async (req, res) => {
  try {
    const eventType = String(req.body?.eventType || "").trim().toLowerCase();
    if (!["enter", "heartbeat", "leave"].includes(eventType)) {
      return res.status(400).json({ message: "访问事件类型无效。" });
    }

    if (eventType === "enter") {
      await closeTimedOutVisitSessions();
      const visitor = await getVisitorState(req);
      const now = new Date().toISOString();
      const previousSessionId = visitor.activeVisitSessionId;
      if (previousSessionId && isSafeVisitSessionId(previousSessionId)) {
        const previousSession = await readVisitSession(previousSessionId);
        if (previousSession && previousSession.status === "active" && previousSession.visitorId === visitor.visitorId) {
          await finalizeVisitSession(previousSession, {
            status: "timed_out",
            endedAt: previousSession.lastHeartbeatAt || previousSession.startedAt || now,
            updatedAt: now
          });
        }
      }

      const activeSource = getActiveVisitorMerchantSource(visitor);
      const visitSource = await resolveVisitSessionSource(req.body?.visitSource, req.webAccount);
      const session = await saveVisitSession({
        sessionId: randomUUID(),
        visitorId: visitor.visitorId,
        accountId: req.webAccount?.isRegistered ? req.webAccount.id : "",
        sourceType: visitSource.type,
        sourceAccountId: visitSource.accountId,
        experienceType: req.body?.experienceType,
        route: req.body?.route,
        browser: describeRequestBrowser(req),
        sourceMerchantId: activeSource?.sourceMerchantId || "",
        sourceMerchantName: activeSource?.sourceMerchantName || "",
        startedAt: now,
        lastHeartbeatAt: now,
        endedAt: null,
        durationSeconds: null,
        status: "active",
        createdAt: now,
        updatedAt: now
      });

      await saveVisitorState({
        ...visitor,
        lastActiveAt: now,
        activeVisitSessionId: session.sessionId,
        updatedAt: now
      });

      return res.json({ session: toPublicVisitSession(session) });
    }

    const currentSessionId = String(req.body?.currentSessionId || "").trim();
    if (!isSafeVisitSessionId(currentSessionId)) {
      return res.status(400).json({ message: "访问会话不存在。" });
    }

    const visitor = await getVisitorState(req);
    const currentSession = await readVisitSession(currentSessionId);
    if (!currentSession || currentSession.visitorId !== visitor.visitorId) {
      if (eventType === "leave") return res.json({ session: null });
      return res.status(404).json({ message: "访问会话不存在。" });
    }

    if (eventType === "heartbeat") {
      if (currentSession.status !== "active") {
        return res.json({ session: toPublicVisitSession(currentSession) });
      }
      const now = new Date().toISOString();
      const nextSession = await saveVisitSession({
        ...currentSession,
        lastHeartbeatAt: now,
        updatedAt: now
      });
      await saveVisitorState({
        ...visitor,
        lastActiveAt: now,
        activeVisitSessionId: nextSession.sessionId,
        updatedAt: now
      });
      return res.json({ session: toPublicVisitSession(nextSession) });
    }

    if (currentSession.status !== "active") {
      return res.json({ session: toPublicVisitSession(currentSession) });
    }

    const now = new Date().toISOString();
    const endedSession = await finalizeVisitSession(currentSession, {
      status: "ended",
      endedAt: now,
      updatedAt: now
    });
    return res.json({ session: toPublicVisitSession(endedSession) });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "记录访问状态失败，请稍后再试。" });
  }
});

app.get("/q/:merchantId/:signature", async (req, res) => {
  const merchantId = normalizeMerchantId(req.params.merchantId);
  const signature = String(req.params.signature || "").trim();
  if (!merchantId || !signature) {
    return res.redirect(302, "/fridge");
  }
  const target = new URL("/fridge", "http://localhost");
  target.searchParams.set("mid", merchantId);
  target.searchParams.set("sig", signature);
  return res.redirect(302, `${target.pathname}${target.search}`);
});

app.get("/api/orders/config", async (_req, res) => {
  try {
    const settings = await readAppSettings();
    res.json(getOrderPricingSnapshot(settings));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取下单配置失败。" });
  }
});

async function redeemCodeHandler(req, res) {
  try {
    const code = String(req.body?.code || "").trim();
    if (!code) {
      return res.status(400).json({ message: "请输入兑换码。" });
    }

    const result = await redeemInviteCode(req, code);
    const coinResult = commerceStore.grantCredits({
      accountId: req.webAccount.id,
      amount: result.coinBonus,
      referenceType: "redemption_code",
      referenceId: code.toUpperCase(),
      reason: "redemption_bonus"
    });
    const beanResult = commerceStore.grantBeans({
      accountId: req.webAccount.id,
      amount: result.beanBonus,
      referenceType: "redemption_code",
      referenceId: code.toUpperCase(),
      reason: "redemption_bonus"
    });
    const entitlements = commerceStore.grantRedemptionEntitlements({
      accountId: req.webAccount.id,
      codeId: result.id,
      fridgeMagnetItemCount: result.fridgeMagnetItemCount,
      bodyBookPrintCount: result.bodyBookPrintCount
    });
    if (result.bodyBookCouponCents > 0) {
      commerceStore.adjustBodyBookCoupon({ accountId: req.webAccount.id, deltaCents: result.bodyBookCouponCents, note: `兑换码 ${result.id} 发放实体优惠券` });
    }
    if (result.originalDownloadAllowanceCount > 0) {
      commerceStore.adjustOriginalDownloadAllowance({
        accountId: req.webAccount.id,
        delta: result.originalDownloadAllowanceCount,
        note: `兑换码 ${result.id} 发放免分享原图下载次数`
      });
    }
    res.json({
      ...(await toPublicWebAccountState(req, beanResult.account || coinResult.account)),
      redemptionCoins: result.coinBonus,
      redemptionBeans: result.beanBonus,
      redemptionOriginalDownloadAllowanceCount: result.originalDownloadAllowanceCount,
      redemptionEntitlements: entitlements
    });
  } catch (error) {
    console.error(error);
    res.status(error.status || 400).json({ message: error.publicMessage || "兑换码兑换失败，请稍后再试。" });
  }
}

app.post("/api/redemption-codes/redeem", requireWebAccount, redeemCodeHandler);
// Kept temporarily for clients that have not yet updated to the renamed API.
app.post("/api/invite-codes/redeem", requireWebAccount, redeemCodeHandler);

app.post("/api/orders", requireWebAccount, async (req, res, next) => {
  try {
    assertRegisteredAccount(req);
    enforcePublicRateLimits(req);
    orderStore.expireUnpaidOrders();

    const settings = await readAppSettings();
    const pricing = getOrderPricingSnapshot(settings);
    const fulfillmentMode = normalizeOrderFulfillmentMode(req.body?.fulfillmentMode);
    const isOnsite = fulfillmentMode === "onsite";
    let onsiteStoreOwner = null;
    let onsiteStoreName = "";
    let onsiteMerchantSettings = null;

    const requestedExperienceType = String(req.body?.experienceType || "fridge-magnet").trim().toLowerCase();
    if (requestedExperienceType === "body-book") {
      const created = await createBodyBookPhysicalOrder({ req, pricing });
      return res.status(201).json(created);
    }

    if (!isOnsite && !pricing.enabled) throw createHttpError(403, "冰箱贴下单暂未开放。");

    const experienceType = normalizePublicExperienceType(requestedExperienceType);
    if (!new Set(["draw-card", "fridge-magnet"]).has(experienceType)) {
      throw createHttpError(400, "当前仅支持卡夹图片定制。");
    }

    if (isOnsite) {
      if (!pricing.onsite?.enabled) throw createHttpError(403, "现场制作暂未开放。");
      const visitor = await getVisitorState(req);
      onsiteStoreOwner = getActiveVisitorStoreOwner(visitor);
      if (!onsiteStoreOwner?.storeOwnerAccountId) {
        throw createHttpError(400, "请通过店家提供的专属链接进入。");
      }
      onsiteStoreName = String(onsiteStoreOwner.storeOwnerName || "").trim();
      if (!onsiteStoreName) throw createHttpError(409, "该店家尚未设置店名，请联系店家。");
      onsiteMerchantSettings = (await readMerchantSettingsMap())[onsiteStoreOwner.storeOwnerAccountId] || {};
      // 设备在线状态只用于展示和打印队列兜底，不再阻塞下单。
    }

    // 到店自取收款方式按店家配置：线下收款不创建微信支付单，订单进入店家待收款/待打印。
    const onsitePaymentMode = isOnsite
      ? resolveStoreOnsitePaymentMode(onsiteMerchantSettings, pricing.onsite?.paymentMode)
      : "";
    const offlineOnsite = isOnsite && onsitePaymentMode === "offline";

    const requestedItems = normalizeRequestedOrderItems(req.body || {});
    const jobIds = requestedItems.map((item) => item.jobId);
    if (!jobIds.length) throw createHttpError(400, "请先选择要定制的卡夹图片。");

    const address = isOnsite
      ? { remark: "", receiverName: "", receiverPhone: "", province: "", city: "", district: "", addressDetail: "" }
      : normalizeOrderAddress(req.body || {});
    if (!isOnsite) assertValidOrderAddress(address);

    const jobs = await Promise.all(jobIds.map((jobId) => readImageJob(jobId)));
    // 卡夹图片，以及 24 小时内最近任务的已成功图片，都可以直接下单。
    const recentCutoffAt = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const orderableJobs = jobs.filter(Boolean).filter((job) =>
      job.visibility === "public" &&
      accountOwnsPublicRecord(req.webAccount, job) &&
      (job.isLiked || (
        job.status === "succeeded" &&
        String(job.createdAt || "") >= recentCutoffAt
      )) &&
      normalizePublicExperienceType(job.experienceType) === experienceType
    );
    if (orderableJobs.length !== jobIds.length) throw createHttpError(403, "只能下单卡夹中或 24 小时内最近任务中的图片。");

    const orderableJobById = new Map(orderableJobs.map((job) => [String(job.jobId || ""), job]));
    const totalRequestedItemCount = requestedItems.reduce((sum, item) => sum + item.quantity, 0);
    // 现场制作的冰箱贴单价和收款方式支持按店家单独配置，未配置时回落到全局值。
    const onsitePricing = isOnsite
      ? {
          ...pricing.onsite,
          unitPriceCents: resolveStoreOnsiteUnitPriceCents(onsiteMerchantSettings, pricing.onsite?.unitPriceCents)
        }
      : pricing.onsite;
    const amount = isOnsite
      ? calculateOnsiteOrderAmounts(onsitePricing, totalRequestedItemCount)
      : calculateOrderAmounts(totalRequestedItemCount, pricing);
    const redemptionEntitlements = commerceStore.getRedemptionEntitlementSummary(req.webAccount.id);
    const usesFridgeRedemption = !isOnsite && redemptionEntitlements.fridgeMagnetItemCount >= amount.itemCount;
    // Partner commission attribution has been retired. New collaborators use
    // the normal account referral link, while old order snapshots stay intact.
    const merchantSource = { sourceMerchantId: "", sourceMerchantName: "", commissionRateBps: 0, sourceClaimedAt: null };
    const now = new Date();
    const createdAt = now.toISOString();
    // 到店自取订单按店家配置的收款方式计价与发起支付，其余订单沿用全局配置。
    const paymentPricing = isOnsite
      ? { ...pricing, paymentMode: onsitePaymentMode === "wechat" ? "wechat" : "manual" }
      : pricing;
    const paymentMode = normalizeOrderPaymentMode(paymentPricing.paymentMode);
    // 线下收款的到店订单不自动过期，由店家删除或顾客自行取消。
    const expiresAt = offlineOnsite ? null : new Date(now.getTime() + getOrderExpireMs(paymentPricing)).toISOString();
    const orderId = randomUUID();
    const storedOrderItems = await buildStoredOrderItems({
      orderId,
      requestedItems,
      likedJobById: orderableJobById
    });
    const coinDiscountCents = 0;
    const payableCents = usesFridgeRedemption ? 0 : amount.totalCents;
    if (usesFridgeRedemption) {
      try {
        commerceStore.consumeRedemptionEntitlement({
          accountId: req.webAccount.id,
          entitlementType: "fridge_magnet_item",
          quantity: amount.itemCount,
          referenceId: orderId
        });
      } catch (error) {
        throw createHttpError(409, error.message || "实体冰箱贴兑换权益不足。", "实体冰箱贴兑换权益不足，请先兑换或联系客服。");
      }
    }
    let created;
    try {
      created = orderStore.createOrder({
      order: {
        id: orderId,
        orderNo: generateOrderNo(),
        visitorId: req.visitorId,
        accountId: req.webAccount.id,
        publicToken: randomUUID(),
        experienceType,
        paymentStatus: usesFridgeRedemption ? "paid" : "unpaid",
        fulfillmentStatus: "new",
        fulfillmentMode,
        storeOwnerAccountId: isOnsite ? onsiteStoreOwner.storeOwnerAccountId : null,
        storeName: isOnsite ? onsiteStoreName : "",
        itemCount: amount.itemCount,
        unitPriceCents: amount.unitPriceCents,
        shippingFeeCents: amount.shippingFeeCents,
        subtotalCents: amount.subtotalCents,
        totalCents: amount.totalCents,
        coinDiscountCents,
        payableCents,
        remark: address.remark,
        receiverName: address.receiverName,
        receiverPhone: address.receiverPhone,
        province: address.province,
        city: address.city,
        district: address.district,
        addressDetail: address.addressDetail,
        sourceMerchantId: merchantSource.sourceMerchantId,
        sourceMerchantName: merchantSource.sourceMerchantName,
        commissionRateBps: merchantSource.commissionRateBps,
        sourceClaimedAt: merchantSource.sourceClaimedAt,
        wechatOpenId: "",
        wechatTransactionId: usesFridgeRedemption ? `REDEMPTION-${orderId}` : "",
        outTradeNo: generateWechatOutTradeNo("FM"),
        lastPaymentChannel: usesFridgeRedemption ? "redemption_code" : (offlineOnsite ? "offline_merchant" : (paymentMode === "manual" ? "manual_collection" : "")),
        lastPaymentError: "",
        expiresAt,
        paidAt: usesFridgeRedemption ? createdAt : null,
        createdAt,
        updatedAt: createdAt
      },
      items: storedOrderItems,
      initialPaymentEvent: {
        eventType: "order_created",
        eventId: `${orderId}:order_created`,
        success: true,
        payload: {
          itemCount: amount.itemCount,
          totalCents: amount.totalCents,
          coinDiscountCents,
          payableCents,
          paymentMode,
          sourceMerchantId: merchantSource.sourceMerchantId,
          commissionRateBps: merchantSource.commissionRateBps,
          usesFridgeRedemption
        }
      }
    });
    } catch (error) {
      if (usesFridgeRedemption) commerceStore.restoreRedemptionEntitlement({ accountId: req.webAccount.id, entitlementType: "fridge_magnet_item", referenceId: orderId });
      throw error;
    }

    // 下单成功即视为定制：最近任务里未加入卡夹的图片自动加入卡夹。
    await Promise.all(orderableJobs.filter((job) => !job.isLiked).map(async (job) => {
      try {
        const nowIso = new Date().toISOString();
        await saveImageJob({ ...job, isLiked: true, likedAt: job.likedAt || nowIso, updatedAt: nowIso });
      } catch (error) {
        console.error(error);
      }
    }));

    if (usesFridgeRedemption) {
      const paidOrder = orderStore.updateOrderAndAppendEvent(created.id, {}, {
        eventType: "redemption_entitlement_consumed",
        eventId: `redemption:${created.id}`,
        success: true,
        payload: { entitlementType: "fridge_magnet_item", quantity: amount.itemCount }
      });
      queueOrderOriginalImageBundle(paidOrder);
      return res.status(201).json({
        order: toPublicOrder(paidOrder, { includeToken: true }),
        payment: { status: "already_paid", mode: "redemption_code", expiresAt: created.expiresAt }
      });
    }

    if (offlineOnsite) {
      return res.status(201).json({
        order: toPublicOrder(created, { includeToken: true }),
        payment: { status: "offline_pending", mode: "offline", expiresAt: null }
      });
    }

    const paymentIntent = commerceStore.createPaymentIntent({
      accountId: req.webAccount.id,
      outTradeNo: created.outTradeNo,
      kind: "physical_order",
      amountCents: created.payableCents,
      targetOrderId: created.id,
      expiresAt: created.expiresAt,
      metadata: { orderNo: created.orderNo, itemCount: created.itemCount, coinDiscountCents, payableCents }
    });
    res.status(201).json({
      order: toPublicOrder(created, { includeToken: true }),
      payment: prepareInitialOrderPayment(created, paymentPricing, paymentIntent)
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/orders/:orderId/pay", requireWebAccount, async (req, res, next) => {
  try {
    assertRegisteredAccount(req);
    orderStore.expireUnpaidOrders();
    const order = orderStore.readOrderWithRelations(req.params.orderId);
    assertWebAccountOwnsOrder(req, order);
    if (order.paymentStatus === "paid") {
      return res.json({ order: toPublicOrder(order), payment: { status: "already_paid", returnUrl: buildOrderReturnUrl(req, order) } });
    }
    if (order.paymentStatus === "expired") throw createHttpError(409, "订单已过期，请重新下单。");
    if (order.paymentStatus !== "unpaid") throw createHttpError(409, "当前订单无法继续支付。");
    if (String(order.lastPaymentChannel || "") === "offline_merchant") {
      throw createHttpError(409, "到店订单由店家线下收款，无法在线支付。");
    }
    const settings = await readAppSettings();
    const pricing = getOrderPricingSnapshot(settings);
    // 到店自取订单按店家配置的收款方式发起支付，避免沿用全局的人工收款模式。
    const paymentPricing = normalizeOrderFulfillmentMode(order.fulfillmentMode) === "onsite"
      ? { ...pricing, paymentMode: (await resolveOrderOnsitePaymentMode(order, pricing)) === "wechat" ? "wechat" : "manual" }
      : pricing;
    const intent = commerceStore.readPaymentIntentByOutTradeNo(order.outTradeNo);
    if (!intent || intent.accountId !== order.accountId || intent.amountCents !== getOrderPayableCents(order)) {
      throw createHttpError(409, "订单支付单不存在或金额不匹配，请重新下单。");
    }
    const payment = await prepareOrderPayment({
      req,
      order,
      intent,
      pricing: paymentPricing,
      oauthCode: String(req.body?.code || "").trim()
    });
    const updatedOrder = orderStore.readOrderWithRelations(order.id) || order;
    res.json({ order: toPublicOrder(updatedOrder), payment });
  } catch (error) {
    next(error);
  }
});

app.get("/api/orders/:orderId", requireWebAccount, async (req, res, next) => {
  try {
    orderStore.expireUnpaidOrders();
    const order = orderStore.readOrderWithRelations(req.params.orderId);
    assertWebAccountOwnsOrder(req, order);
    res.json({
      order: toPublicOrder(order),
      config: await buildOrderPricingConfig(order)
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/my/orders", requireWebAccount, async (req, res, next) => {
  try {
    orderStore.expireUnpaidOrders();
    const settings = await readAppSettings();
    const requestedScope = String(req.query?.scope || "").trim().toLowerCase();
    const experienceScope = new Set(["body-book", "fridge"]).has(requestedScope) ? requestedScope : "";
    const payload = orderStore.listOrders({
      accountId: req.webAccount.id,
      experienceScope,
      excludeUserDeleted: true,
      limit: 50
    });
    res.json({
      orders: (await Promise.all(payload.items.map(enrichBodyBookOrderThemeName))).map((order) => toPublicOrder(order)),
      config: getOrderPricingSnapshot(settings)
    });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/orders/:orderId", requireWebAccount, async (req, res, next) => {
  try {
    orderStore.expireUnpaidOrders();
    const order = orderStore.readOrderWithRelations(req.params.orderId);
    assertWebAccountOwnsOrder(req, order);
    if (order.paymentStatus === "paid") throw createHttpError(409, "已付款订单不支持取消。");
    const isUnpaidOrder = order.paymentStatus === "unpaid" || order.paymentStatus === "expired" || order.fulfillmentStatus === "cancelled";
    if (!isUnpaidOrder) throw createHttpError(409, "当前订单已进入处理流程，暂不支持删除。");

    if (order.paymentStatus === "unpaid") commerceStore.cancelPaymentIntentByOutTradeNo(order.outTradeNo);
    const deleted = orderStore.updateOrder(order.id, {
      paymentStatus: order.paymentStatus === "unpaid" ? "expired" : order.paymentStatus,
      fulfillmentStatus: order.fulfillmentStatus === "new" ? "cancelled" : order.fulfillmentStatus,
      cancelledAt: order.cancelledAt || new Date().toISOString(),
      lastPaymentError: order.lastPaymentError || "订单已删除",
      userDeletedAt: order.userDeletedAt || new Date().toISOString()
    });
    res.json({ order: toPublicOrder(deleted, { includeToken: true }) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/bean-purchases", requireWebAccount, async (req, res, next) => {
  try {
    assertRegisteredAccount(req);
    enforcePublicRateLimits(req);
    const beanCount = normalizeBeanPurchaseCount(req.body?.beanCount);
    const settings = await readAppSettings();
    const pricing = getOrderPricingSnapshot(settings);
    const unitPriceCents = pricing.beanPurchaseUnitPriceCents;
    const now = new Date();
    const intent = commerceStore.createPaymentIntent({
      accountId: req.webAccount.id,
      outTradeNo: generateWechatOutTradeNo("BP"),
      kind: "bean_purchase",
      amountCents: beanCount * unitPriceCents,
      creditAmount: beanCount,
      expiresAt: new Date(now.getTime() + getOrderExpireMs(pricing)).toISOString(),
      metadata: {
        purchaseNo: generateOrderNo(),
        beanCount,
        unitPriceCents
      }
    });
    res.status(201).json({
      purchase: toPublicBeanPurchase(intent),
      payment: prepareInitialBeanPurchasePayment(intent, pricing)
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/bean-purchases", requireWebAccount, (req, res, next) => {
  try {
    const purchases = commerceStore.listPaymentIntents(req.webAccount.id, 100)
      .filter((intent) => intent.kind === "bean_purchase")
      .map(toPublicBeanPurchase);
    res.json({ purchases });
  } catch (error) {
    next(error);
  }
});

app.get("/api/bean-purchases/:purchaseId", requireWebAccount, (req, res, next) => {
  try {
    const intent = commerceStore.readPaymentIntent(req.params.purchaseId);
    if (!intent || intent.kind !== "bean_purchase" || intent.accountId !== req.webAccount.id) {
      throw createHttpError(404, "豆豆购买单不存在。");
    }
    res.json({ purchase: toPublicBeanPurchase(intent) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/bean-purchases/:purchaseId/pay", requireWebAccount, async (req, res, next) => {
  try {
    assertRegisteredAccount(req);
    const intent = commerceStore.readPaymentIntent(req.params.purchaseId);
    if (!intent || intent.kind !== "bean_purchase" || intent.accountId !== req.webAccount.id) {
      throw createHttpError(404, "豆豆购买单不存在。");
    }
    if (intent.status === "paid") {
      return res.json({ purchase: toPublicBeanPurchase(intent), payment: { status: "already_paid", mode: "completed" } });
    }
    if (intent.status === "cancelled") throw createHttpError(409, "该购买单已取消，请重新购买。");
    if (intent.expiresAt && Date.parse(intent.expiresAt) <= Date.now()) {
      commerceStore.cancelPaymentIntentByOutTradeNo(intent.outTradeNo);
      throw createHttpError(409, "该购买单已过期，请重新购买。");
    }
    const settings = await readAppSettings();
    const pricing = getOrderPricingSnapshot(settings);
    const payment = await prepareBeanPurchasePayment({
      req,
      intent,
      pricing,
      oauthCode: String(req.body?.code || "").trim()
    });
    const latest = commerceStore.readPaymentIntent(intent.id) || intent;
    res.json({ purchase: toPublicBeanPurchase(latest), payment });
  } catch (error) {
    next(error);
  }
});

app.post("/api/coin-purchases", requireWebAccount, async (req, res, next) => {
  try {
    assertRegisteredAccount(req);
    enforcePublicRateLimits(req);
    const coinCount = normalizeCoinPurchaseCount(req.body?.coinCount);
    const settings = await readAppSettings();
    const pricing = getOrderPricingSnapshot(settings);
    const unitPriceCents = await resolveCoinPurchaseUnitPriceCents(req, pricing, coinCount);
    const now = new Date();
    const intent = commerceStore.createPaymentIntent({
      accountId: req.webAccount.id,
      outTradeNo: generateWechatOutTradeNo("CP"),
      kind: "coin_purchase",
      amountCents: coinCount * unitPriceCents,
      creditAmount: coinCount,
      expiresAt: new Date(now.getTime() + getOrderExpireMs(pricing)).toISOString(),
      metadata: { purchaseNo: generateOrderNo(), coinCount, unitPriceCents }
    });
    res.status(201).json({
      purchase: toPublicCoinPurchase(intent),
      payment: prepareInitialCoinPurchasePayment(intent, pricing)
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/coin-purchases", requireWebAccount, (req, res, next) => {
  try {
    const purchases = commerceStore.listPaymentIntents(req.webAccount.id, 100, { excludeUserDeleted: true })
      .filter((intent) => intent.kind === "coin_purchase")
      .map(toPublicCoinPurchase);
    res.json({ purchases });
  } catch (error) {
    next(error);
  }
});

app.get("/api/coin-purchases/:purchaseId", requireWebAccount, (req, res, next) => {
  try {
    const intent = commerceStore.readPaymentIntent(req.params.purchaseId);
    if (!intent || intent.userDeletedAt || intent.kind !== "coin_purchase" || intent.accountId !== req.webAccount.id) {
      throw createHttpError(404, "币购买单不存在。");
    }
    res.json({ purchase: toPublicCoinPurchase(intent) });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/coin-purchases/:purchaseId", requireWebAccount, (req, res, next) => {
  try {
    const intent = commerceStore.readPaymentIntent(req.params.purchaseId);
    if (!intent || intent.userDeletedAt || intent.kind !== "coin_purchase" || intent.accountId !== req.webAccount.id) {
      throw createHttpError(404, "币购买单不存在。");
    }
    if (intent.status === "paid") throw createHttpError(409, "已支付的购买币记录不支持删除。");
    commerceStore.cancelPaymentIntentByOutTradeNo(intent.outTradeNo);
    const deleted = commerceStore.hidePaymentIntentForUser(intent.id);
    res.json({ purchase: toPublicCoinPurchase(deleted) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/coin-purchases/:purchaseId/pay", requireWebAccount, async (req, res, next) => {
  try {
    assertRegisteredAccount(req);
    const intent = commerceStore.readPaymentIntent(req.params.purchaseId);
    if (!intent || intent.userDeletedAt || intent.kind !== "coin_purchase" || intent.accountId !== req.webAccount.id) {
      throw createHttpError(404, "币购买单不存在。");
    }
    if (intent.status === "paid") {
      return res.json({ purchase: toPublicCoinPurchase(intent), payment: { status: "already_paid", mode: "completed" } });
    }
    if (intent.status === "cancelled") throw createHttpError(409, "该购买单已取消，请重新购买。");
    if (intent.expiresAt && Date.parse(intent.expiresAt) <= Date.now()) {
      commerceStore.cancelPaymentIntentByOutTradeNo(intent.outTradeNo);
      throw createHttpError(409, "该购买单已过期，请重新购买。");
    }
    const settings = await readAppSettings();
    const pricing = getOrderPricingSnapshot(settings);
    const payment = await prepareCoinPurchasePayment({
      req,
      intent,
      pricing,
      oauthCode: String(req.body?.code || "").trim()
    });
    const latest = commerceStore.readPaymentIntent(intent.id) || intent;
    res.json({ purchase: toPublicCoinPurchase(latest), payment });
  } catch (error) {
    next(error);
  }
});

app.post("/api/payments/wechat/notify", express.text({ type: "*/*" }), async (req, res) => {
  try {
    const bodyText = String(req.body || "");
    verifyWechatNotifySignature(req, bodyText);
    const config = assertWechatPaymentConfigured();
    const payload = bodyText ? JSON.parse(bodyText) : {};
    const resource = payload.resource || {};
    const associatedData = String(resource.associated_data || "");
    const nonce = String(resource.nonce || "");
    const ciphertext = String(resource.ciphertext || "");
    if (!ciphertext || !nonce) throw createHttpError(400, "微信支付回调缺少加密数据。");

    const { createDecipheriv } = await import("node:crypto");
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(config.apiV3Key, "utf-8"), Buffer.from(nonce, "utf-8"));
    decipher.setAAD(Buffer.from(associatedData, "utf-8"));
    const encryptedBuffer = Buffer.from(ciphertext, "base64");
    const authTag = encryptedBuffer.subarray(encryptedBuffer.length - 16);
    const encrypted = encryptedBuffer.subarray(0, encryptedBuffer.length - 16);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf-8");
    const notifyData = JSON.parse(decrypted);

    if (String(notifyData.trade_state || "") !== "SUCCESS") {
      throw createHttpError(400, "微信支付通知交易状态不是成功。");
    }
    const acceptedAppIds = new Set([config.appId, getWechatMiniProgramPaymentConfig().appId].filter(Boolean));
    if (String(notifyData.mchid || "") !== config.mchId || !acceptedAppIds.has(String(notifyData.appid || ""))) {
      throw createHttpError(400, "微信支付通知商户信息不匹配。");
    }
    const outTradeNo = String(notifyData.out_trade_no || "");
    const intent = commerceStore.readPaymentIntentByOutTradeNo(outTradeNo);
    if (!intent) return res.status(404).json({ code: "ORDER_NOT_FOUND", message: "支付单不存在" });
    if (intent.status === "cancelled") {
      throw createHttpError(409, "支付单已取消，需要人工核对退款。");
    }
    if (Number(notifyData.amount?.total || -1) !== intent.amountCents || String(notifyData.amount?.currency || "CNY") !== "CNY") {
      throw createHttpError(400, "微信支付通知金额不匹配。");
    }
    const transactionId = String(notifyData.transaction_id || "");
    if (!transactionId) throw createHttpError(400, "微信支付通知缺少交易单号。");
    if (intent.status === "paid" && intent.transactionId && intent.transactionId !== transactionId) {
      throw createHttpError(409, "支付单已由其他微信交易完成。");
    }
    const headers = {
      serial: String(req.get("Wechatpay-Serial") || ""),
      nonce: String(req.get("Wechatpay-Nonce") || ""),
      signature: String(req.get("Wechatpay-Signature") || ""),
      timestamp: String(req.get("Wechatpay-Timestamp") || "")
    };
    if (["physical_order", "body_book_order"].includes(intent.kind)) {
      const order = orderStore.readOrderWithRelations(intent.targetOrderId);
      if (!order || order.accountId !== intent.accountId || getOrderPayableCents(order) !== intent.amountCents) {
        throw createHttpError(400, "实物订单与支付单不匹配。");
      }
      if (order.paymentStatus === "expired" || order.fulfillmentStatus === "cancelled") {
        throw createHttpError(409, "订单已失效，无法确认支付。");
      }
    }
    commerceStore.settlePayment({
      outTradeNo,
      transactionId,
      paidAt: toUtcIsoString(notifyData.success_time),
      payload: notifyData,
      headers
    });
    if (["physical_order", "body_book_order"].includes(intent.kind)) {
      const order = orderStore.readOrderWithRelations(intent.targetOrderId);
      if (!order || order.accountId !== intent.accountId || getOrderPayableCents(order) !== intent.amountCents) {
        throw createHttpError(400, "实物订单与支付单不匹配。");
      }
      let paidOrder = order;
      if (order.paymentStatus !== "paid") {
        paidOrder = orderStore.updateOrderAndAppendEvent(order.id, {
          paymentStatus: "paid",
          lastPaymentError: "",
          wechatTransactionId: transactionId,
          paidAt: toUtcIsoString(notifyData.success_time)
        }, {
          eventType: "payment_notify",
          eventId: String(payload.id || transactionId),
          success: true,
          payload: notifyData,
          headers
        });
      }
      queueOrderOriginalImageBundle(paidOrder);
      await enqueueOnsitePrintJob(paidOrder);
    }

    res.json({ code: "SUCCESS", message: "成功" });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ code: "FAIL", message: error.publicMessage || "回调处理失败" });
  }
});

app.post("/api/admin/login", async (req, res) => {
  try {
    const username = String(req.body?.username || "").trim();
    const password = String(req.body?.password || "");
    await verifyAdminCredentials(username, password);
    const session = await createAdminSession();
    setAdminCookie(req, res, session.sessionId);
    res.json({ ok: true, session: toPublicAdminSession(session) });
  } catch (error) {
    res.status(error.status || 401).json({ message: error.publicMessage || "登录失败。" });
  }
});

app.post("/api/admin/logout", async (req, res) => {
  try {
    if (req.adminSession?.sessionId) {
      await deleteAdminSession(req.adminSession.sessionId);
    }
    clearAdminCookie(req, res);
    res.json({ ok: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "退出登录失败。" });
  }
});

app.get("/api/admin/session", requireAdmin, async (req, res) => {
  res.json({ ok: true, session: toPublicAdminSession(req.adminSession) });
});

app.get("/api/admin/commerce/payments", requireAdmin, (req, res) => {
  const limit = Math.min(Math.max(Number(req.query?.limit || 200), 1), 500);
  res.json({ payments: commerceStore.listAllPaymentIntents(limit).map(toPublicAdminPaymentIntent) });
});

app.get("/api/admin/commerce/credits", requireAdmin, (req, res) => {
  const limit = Math.min(Math.max(Number(req.query?.limit || 200), 1), 500);
  res.json({ ledger: commerceStore.listAllCreditLedger(limit) });
});

app.get("/api/admin/commerce/beans", requireAdmin, (req, res) => {
  const limit = Math.min(Math.max(Number(req.query?.limit || 200), 1), 500);
  res.json({ ledger: commerceStore.listAllBeanLedger(limit) });
});

app.get("/api/styles", requireAdmin, async (_req, res) => {
  res.json(await readStyles());
});

// 风格图册编辑器一次性取回全部二维码 SVG，避免 177 张卡片逐个请求。
app.get("/api/style-album/qr-svgs", requireAdmin, async (req, res, next) => {
  try {
    const invite = String(req.query?.invite || "").trim();
    if (invite && !/^[A-Za-z0-9_-]{4,64}$/.test(invite)) {
      return res.status(400).json({ message: "邀请码格式不正确。" });
    }
    const styles = (await readStyles()).filter((style) => style?.drawCardEnabled);
    const entries = await Promise.all(
      styles.map(async (style) => {
        const url = buildPublicPreviewQrUrl({ styleId: style.id, referralCode: invite });
        return [style.id, await renderQrSvgMarkup(url)];
      })
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({ invite, qrs: Object.fromEntries(entries) });
  } catch (error) {
    next(error);
  }
});

// ---------- 风格图册：服务端保存排序、邀请码与换图 ----------
const STYLE_ALBUM_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const STYLE_ALBUM_IMAGE_FILE_RE = /^[A-Za-z0-9_-]{1,120}\.(jpg|png|webp)$/;
const STYLE_ALBUM_STYLE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function normalizeStyleAlbumState(raw) {
  const invite = typeof raw?.invite === "string" ? raw.invite.trim() : "";
  const order = Array.isArray(raw?.order) ? raw.order.filter((id) => typeof id === "string") : [];
  const overrides = {};
  const source = raw?.overrides && typeof raw.overrides === "object" ? raw.overrides : {};
  for (const [styleId, value] of Object.entries(source)) {
    if (!STYLE_ALBUM_STYLE_ID_RE.test(styleId)) continue;
    const file = typeof value === "string" ? value : value?.file;
    if (typeof file !== "string" || !STYLE_ALBUM_IMAGE_FILE_RE.test(file)) continue;
    overrides[styleId] = { file };
  }
  return {
    version: 1,
    invite,
    order,
    overrides,
    updatedAt: typeof raw?.updatedAt === "string" ? raw.updatedAt : ""
  };
}

async function readStyleAlbumStateFile() {
  try {
    return normalizeStyleAlbumState(JSON.parse(await readFile(styleAlbumStatePath, "utf8")));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    // JSON 损坏时直接报错，避免用默认值静默覆盖服务器上的配置。
    throw error;
  }
}

async function writeStyleAlbumState(nextState) {
  const payload = { ...nextState, version: 1, updatedAt: new Date().toISOString() };
  await mkdir(path.dirname(styleAlbumStatePath), { recursive: true });
  const tempPath = `${styleAlbumStatePath}.tmp`;
  await writeFile(tempPath, JSON.stringify(payload, null, 2), "utf8");
  await rename(tempPath, styleAlbumStatePath);
  return payload;
}

function publicStyleAlbumState(state) {
  return {
    version: state.version,
    invite: state.invite,
    order: state.order,
    overrides: Object.fromEntries(
      Object.entries(state.overrides).map(([styleId, value]) => [styleId, `/api/style-album/images/${value.file}`])
    ),
    updatedAt: state.updatedAt
  };
}

app.get("/api/style-album/state", requireAdmin, async (_req, res, next) => {
  try {
    const state = await readStyleAlbumStateFile();
    res.setHeader("Cache-Control", "no-store");
    res.json({ state: state ? publicStyleAlbumState(state) : null });
  } catch (error) {
    next(error);
  }
});

app.put("/api/style-album/state", requireAdmin, async (req, res, next) => {
  try {
    const invite = typeof req.body?.invite === "string" ? req.body.invite.trim() : "";
    if (invite && !/^[A-Za-z0-9_-]{4,64}$/.test(invite)) {
      return res.status(400).json({ message: "邀请码格式不正确。" });
    }
    if (!Array.isArray(req.body?.order)) {
      return res.status(400).json({ message: "排序数据格式不正确。" });
    }
    const styles = await readStyles();
    const valid = new Set(styles.filter((style) => style?.drawCardEnabled).map((style) => style.id));
    const seen = new Set();
    const order = req.body.order
      .filter((id) => typeof id === "string" && valid.has(id) && !seen.has(id) && seen.add(id))
      .slice(0, 1000);
    const current = (await readStyleAlbumStateFile()) || normalizeStyleAlbumState({});
    const saved = await writeStyleAlbumState({ ...current, invite, order });
    res.json({ ok: true, updatedAt: saved.updatedAt });
  } catch (error) {
    next(error);
  }
});

app.post("/api/style-album/images", requireAdmin, async (req, res, next) => {
  try {
    const styleId = String(req.body?.styleId || "");
    const dataUrl = String(req.body?.dataUrl || "");
    if (!STYLE_ALBUM_STYLE_ID_RE.test(styleId)) {
      return res.status(400).json({ message: "风格 ID 不合法。" });
    }
    const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
    if (!match) {
      return res.status(400).json({ message: "图片格式不正确。" });
    }
    const buffer = Buffer.from(match[2], "base64");
    if (!buffer.length || buffer.length > STYLE_ALBUM_MAX_IMAGE_BYTES) {
      return res.status(400).json({ message: "图片体积超出限制。" });
    }
    const ext = match[1] === "jpeg" ? "jpg" : match[1];
    const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
    const isWebp = buffer.subarray(0, 4).toString("ascii") === "RIFF"
      && buffer.subarray(8, 12).toString("ascii") === "WEBP";
    if ((ext === "jpg" && !isJpeg) || (ext === "png" && !isPng) || (ext === "webp" && !isWebp)) {
      return res.status(400).json({ message: "图片内容与格式不匹配。" });
    }
    const styles = await readStyles();
    if (!styles.some((style) => style.id === styleId && style.drawCardEnabled)) {
      return res.status(404).json({ message: "风格不存在或未开放。" });
    }
    const current = (await readStyleAlbumStateFile()) || normalizeStyleAlbumState({});
    await mkdir(styleAlbumImageRoot, { recursive: true });
    const file = `${styleId}-${Date.now()}.${ext}`;
    await writeFile(path.join(styleAlbumImageRoot, file), buffer);
    const previous = current.overrides[styleId]?.file;
    current.overrides[styleId] = { file };
    await writeStyleAlbumState(current);
    if (previous && previous !== file) {
      await rm(path.join(styleAlbumImageRoot, previous), { force: true });
    }
    res.json({ ok: true, url: `/api/style-album/images/${file}` });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/style-album/images/:styleId", requireAdmin, async (req, res, next) => {
  try {
    const styleId = String(req.params.styleId || "");
    if (!STYLE_ALBUM_STYLE_ID_RE.test(styleId)) {
      return res.status(400).json({ message: "风格 ID 不合法。" });
    }
    const current = await readStyleAlbumStateFile();
    if (!current || !current.overrides[styleId]) {
      return res.json({ ok: true });
    }
    const { file } = current.overrides[styleId];
    delete current.overrides[styleId];
    await writeStyleAlbumState(current);
    await rm(path.join(styleAlbumImageRoot, file), { force: true });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.get("/api/style-album/images/:file", requireAdmin, (req, res, next) => {
  const file = String(req.params.file || "");
  if (!STYLE_ALBUM_IMAGE_FILE_RE.test(file)) {
    return res.status(400).end();
  }
  const filePath = path.join(styleAlbumImageRoot, file);
  if (!existsSync(filePath)) {
    return res.status(404).end();
  }
  // 文件名带时间戳，换图后会生成新地址，可以长期缓存。
  res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
  res.sendFile(filePath, (error) => {
    if (error) next(error);
  });
});

app.get("/api/style-groups", requireAdmin, async (_req, res) => {
  res.json(await readStyleGroups());
});

app.get("/api/image-providers", requireAdmin, async (_req, res) => {
  try {
    const providers = getImageProviders();
    const settings = await readAppSettings();
    res.json({
      defaultProvider: getDefaultProviderId(providers, settings),
      providers: providers.map((provider) => ({
        id: provider.id,
        name: provider.name,
        model: provider.model
      }))
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取图片供应商失败。" });
  }
});

app.get("/api/admin/api-providers", requireAdmin, async (_req, res) => {
  try {
    res.json(await buildAdminApiProviderResponse());
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取 API 供应商配置失败。" });
  }
});

app.patch("/api/admin/api-providers/settings", requireAdmin, async (req, res) => {
  try {
    res.json(await saveAdminApiProviderSettings(req.body || {}));
  } catch (error) {
    console.error(error);
    res.status(error.status || 400).json({ message: error.publicMessage || "保存 API 全局配置失败。" });
  }
});

app.post("/api/admin/api-providers/test/connection", requireAdmin, async (req, res) => {
  try {
    const provider = normalizeAdminApiProviderPayload(req.body?.provider || {});
    await callImageProviderApi(provider, "/models", { method: "GET" });
    res.json({ endpoint: "/models", message: "网络、鉴权与 /models 响应均正常。" });
  } catch (error) {
    console.error(error);
    res.status(error.status || 400).json({ message: error.publicMessage || error.message || "供应商连通性测试失败。" });
  }
});

app.post("/api/admin/api-providers/test/generation", requireAdmin, upload.single("reference"), async (req, res) => {
  try {
    const rawProvider = typeof req.body?.provider === "string" ? JSON.parse(req.body.provider) : req.body?.provider;
    const provider = normalizeAdminApiProviderPayload(rawProvider || {});
    const prompt = String(req.body?.prompt || "").trim().slice(0, 2000);
    if (!prompt) throw createPublicError("请输入生图测试提示词。", 400);

    const body = {
      size: normalizeSize(req.body?.size || "1024x1024"),
      quality: "low",
      background: "auto",
      moderation: "auto"
    };
    const jobId = randomUUID();
    const files = req.file ? [req.file] : [];
    const originalReferences = await persistImageJobReferences(jobId, files);
    const now = new Date().toISOString();
    await saveImageJob({
      jobId,
      experienceType: "admin-provider-test",
      status: "queued",
      message: "API 供应商生图测试已提交。",
      result: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      prompt,
      size: body.size,
      referenceCount: files.length,
      originalReferences,
      styleId: "api-provider-test",
      styleName: "API 供应商测试",
      styleGroupId: "admin",
      styleGroupName: "后台管理",
      provider: { id: provider.id, name: provider.name, model: provider.model },
      mode: files.length ? "edit" : "generation",
      ownerAdmin: true,
      visibility: "admin",
      telemetry: {
        styleId: "api-provider-test",
        styleName: "API 供应商测试",
        requestedProviderIdRaw: provider.id,
        requestedProvider: toTelemetryProvider(provider),
        providerChain: toTelemetryProviderList([provider])
      }
    });
    runImageJob({
      jobId,
      body,
      files,
      outputFormat: "png",
      prompt,
      provider,
      providers: [provider],
      telemetry: {
        styleId: "api-provider-test",
        styleName: "API 供应商测试",
        requestedProviderIdRaw: provider.id
      }
    }).catch((error) => console.error("API provider test job failed.", error));
    res.status(202).json({
      jobId,
      endpoint: resolveImageProviderEndpoint(provider, Boolean(req.file)),
      message: "生图测试已加入任务记录。"
    });
  } catch (error) {
    console.error(error);
    res.status(error.status || 400).json({ message: error.publicMessage || error.message || "供应商生图测试失败。" });
  }
});

app.post("/api/admin/api-providers", requireAdmin, async (req, res) => {
  try {
    const provider = normalizeAdminApiProviderPayload(req.body);
    const existing = getAdminApiProviderConfigs().find((item) => item.id === provider.id) || null;
    const payload = await saveAdminApiProviderToEnv(provider, { appendToPriority: !existing });
    res.status(existing ? 200 : 201).json(payload);
  } catch (error) {
    console.error(error);
    res.status(error.status || 400).json({ message: error.publicMessage || "保存 API 供应商失败。" });
  }
});

app.put("/api/admin/api-providers/:providerId", requireAdmin, async (req, res) => {
  try {
    const providerId = normalizeApiProviderId(req.params.providerId);
    if (!providerId) {
      return res.status(400).json({ message: "供应商 ID 不能为空。" });
    }

    const provider = normalizeAdminApiProviderPayload(req.body, { providerId });
    res.json(await saveAdminApiProviderToEnv(provider, { appendToPriority: false }));
  } catch (error) {
    console.error(error);
    res.status(error.status || 400).json({ message: error.publicMessage || "更新 API 供应商失败。" });
  }
});

app.delete("/api/admin/api-providers/:providerId", requireAdmin, async (req, res) => {
  try {
    const providerId = normalizeApiProviderId(req.params.providerId);
    if (!providerId) {
      return res.status(400).json({ message: "供应商 ID 不能为空。" });
    }

    const storedProviders = await readStoredApiProviders();
    const storedIndex = storedProviders.findIndex((item) => item.id === providerId);
    const envProvider = getAdminApiProviderConfigs().find((item) => item.id === providerId) || null;

    if (!envProvider && storedIndex === -1) {
      return res.status(404).json({ message: "供应商不存在。" });
    }

    res.json(await deleteAdminApiProviderFromEnv(providerId));
  } catch (error) {
    console.error(error);
    res.status(error.status || 400).json({ message: error.publicMessage || "删除 API 供应商失败。" });
  }
});

app.post("/api/draw-card/sessions", requireWebAccount, beginDrawCardRequestTelemetry, upload.single("image"), async (req, res) => {
  return handleCreatePublicExperienceSession(req, res, "draw-card");
});

app.get("/api/draw-card/sessions/latest", requireWebAccount, async (req, res) => {
  return handleGetLatestPublicExperienceSession(req, res, "draw-card");
});

app.get("/api/draw-card/sessions/recent", requireWebAccount, async (req, res) => {
  try {
    const tasks = await listRecentDrawCardTasks(req.webAccount);
    res.json({ tasks });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取最近任务失败，请稍后再试。" });
  }
});

app.get("/api/draw-card/sessions/:sessionId/reference", requireWebAccount, async (req, res) => {
  return handleGetPublicExperienceSessionReference(req, res, "draw-card");
});

app.get("/api/draw-card/sessions/:sessionId", requireWebAccount, async (req, res) => {
  return handleGetPublicExperienceSession(req, res, "draw-card");
});

app.post("/api/draw-card/sessions/:sessionId/torn", requireWebAccount, async (req, res) => {
  const config = getPublicExperienceConfig("draw-card");
  try {
    const updated = await withDrawCardSessionSyncLock(req.params.sessionId, async () => {
      const session = await readDrawCardSession(req.params.sessionId);
      if (!session || normalizePublicExperienceType(session.experienceType) !== config.experienceType) {
        throw createHttpError(404, config.missingSessionMessage);
      }
      assertVisitorOwnsSession(req, session, config);
      if (session.tornAt) return session;
      return saveDrawCardSession({ ...session, tornAt: new Date().toISOString() });
    });
    res.json({ sessionId: updated.sessionId, torn: Boolean(updated.tornAt), tornAt: updated.tornAt || null });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "同步撕开状态失败，请稍后再试。" });
  }
});

const DRAW_ORIGINAL_UNLOCK_PRICE_CENTS = 100;
const DRAW_ORIGINAL_DOWNLOAD_TTL_MS = 30 * 60 * 1000;
const drawOriginalDownloadSessions = new Map();

function pruneDrawOriginalDownloadSessions(now = Date.now()) {
  for (const [token, entry] of drawOriginalDownloadSessions) {
    if (!entry || entry.expiresAtMs <= now) drawOriginalDownloadSessions.delete(token);
  }
}

async function resolveDrawCardOriginalJob(jobId) {
  const safeJobId = String(jobId || "").trim();
  if (!safeJobId) throw createHttpError(404, "原图不存在。");
  const job = await readImageJob(safeJobId);
  if (!job || normalizePublicExperienceType(job.experienceType) !== "draw-card" || String(job.status) !== "succeeded") {
    throw createHttpError(404, "原图不存在或尚未生成完成。");
  }
  const file = await resolveJobImageFile(job);
  if (!file) throw createHttpError(404, "原图文件不存在。");
  return { job, file };
}

async function sendDrawOriginalFile(res, file, cacheControl = "private, max-age=300") {
  const extension = path.extname(file).toLowerCase();
  res.setHeader("Content-Disposition", `inline; filename="${path.basename(file)}"`);
  res.setHeader("Cache-Control", cacheControl);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.type(mimeForExtension(extension) || "application/octet-stream");
  await new Promise((resolve, reject) => {
    res.sendFile(file, (error) => (error ? reject(error) : resolve()));
  });
}

app.post("/api/draw-originals/unlock", requireWebAccount, async (req, res) => {
  const config = getPublicExperienceConfig("draw-card");
  try {
    const sessionId = String(req.body?.sessionId || "").trim();
    const jobId = String(req.body?.jobId || "").trim();
    const session = await readDrawCardSession(sessionId);
    if (!session || normalizePublicExperienceType(session.experienceType) !== config.experienceType) {
      throw createHttpError(404, config.missingSessionMessage);
    }
    assertVisitorOwnsSession(req, session, config);
    const item = (Array.isArray(session.items) ? session.items : []).find((entry) => String(entry?.jobId || "") === jobId);
    if (!item) throw createHttpError(404, "未找到对应的抽卡卡片。");
    await resolveDrawCardOriginalJob(jobId);

    const accountId = req.webAccount.id;
    if (commerceStore.hasPurchasedDrawOriginal(accountId, jobId)) {
      return res.json({ unlocked: true, jobId, amountCents: DRAW_ORIGINAL_UNLOCK_PRICE_CENTS });
    }

    const intent = commerceStore.createPaymentIntent({
      accountId,
      outTradeNo: generateWechatOutTradeNo("DO"),
      kind: "draw_original_unlock",
      amountCents: DRAW_ORIGINAL_UNLOCK_PRICE_CENTS,
      expiresAt: new Date(Date.now() + ORDER_PAYMENT_EXPIRE_MS).toISOString(),
      metadata: {
        jobId,
        sessionId,
        styleId: String(item.styleId || ""),
        styleName: String(item.styleName || "")
      }
    });
    const payment = isMiniProgramRequest(req)
      ? {
          ...(await createWechatJsapiPayment({
            intent,
            openId: getMiniProgramPaymentOpenId(req),
            description: "抽卡原图解锁",
            config: assertWechatMiniProgramPaymentConfigured()
          })),
          mode: "wechat"
        }
      : await createWechatNativePayment({ intent, description: "抽卡原图解锁" });
    res.status(201).json({
      unlocked: false,
      jobId,
      amountCents: DRAW_ORIGINAL_UNLOCK_PRICE_CENTS,
      intentId: intent.id,
      expiresAt: intent.expiresAt,
      payment
    });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || error.message || "创建支付订单失败，请稍后再试。" });
  }
});

app.get("/api/draw-originals/unlock/:intentId", requireWebAccount, async (req, res) => {
  try {
    const intent = commerceStore.readPaymentIntent(String(req.params.intentId || ""));
    if (!intent || intent.kind !== "draw_original_unlock" || String(intent.accountId) !== String(req.webAccount.id)) {
      throw createHttpError(404, "支付订单不存在。");
    }
    const jobId = String(intent.metadata?.jobId || "");
    const unlocked = Boolean(jobId) && commerceStore.hasPurchasedDrawOriginal(req.webAccount.id, jobId);
    res.json({
      intentId: intent.id,
      jobId,
      status: intent.status,
      paid: intent.status === "paid" || unlocked,
      unlocked,
      paidAt: intent.paidAt || null,
      expiresAt: intent.expiresAt || null
    });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || error.message || "查询支付状态失败，请稍后再试。" });
  }
});

app.post("/api/draw-originals/:jobId/download-sessions", requireWebAccount, async (req, res) => {
  try {
    const jobId = String(req.params.jobId || "").trim();
    if (!commerceStore.hasPurchasedDrawOriginal(req.webAccount.id, jobId)) {
      throw createHttpError(403, "请先支付 1 元解锁原图。");
    }
    await resolveDrawCardOriginalJob(jobId);
    const now = Date.now();
    pruneDrawOriginalDownloadSessions(now);
    const token = randomBytes(18).toString("base64url");
    const expiresAtMs = now + DRAW_ORIGINAL_DOWNLOAD_TTL_MS;
    drawOriginalDownloadSessions.set(token, { jobId, expiresAtMs });
    res.status(201).json({ token, expiresAt: new Date(expiresAtMs).toISOString() });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || error.message || "生成下载二维码失败，请稍后再试。" });
  }
});

app.get("/api/draw-originals/download/:token", async (req, res) => {
  try {
    pruneDrawOriginalDownloadSessions();
    const token = String(req.params.token || "").trim();
    const entry = token ? drawOriginalDownloadSessions.get(token) : null;
    if (!entry) throw createHttpError(404, "下载二维码已过期，请在电脑上重新生成。");
    const { file } = await resolveDrawCardOriginalJob(entry.jobId);
    await sendDrawOriginalFile(res, file, "private, no-store");
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || error.message || "加载原图失败，请稍后再试。" });
  }
});

app.get("/api/draw-originals/:jobId/image", requireWebAccount, async (req, res) => {
  try {
    const jobId = String(req.params.jobId || "").trim();
    if (!commerceStore.hasPurchasedDrawOriginal(req.webAccount.id, jobId)) {
      throw createHttpError(403, "请先支付 1 元解锁原图。");
    }
    const { file } = await resolveDrawCardOriginalJob(jobId);
    await sendDrawOriginalFile(res, file);
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || error.message || "加载原图失败，请稍后再试。" });
  }
});

app.post("/api/fridge-magnet/sessions", requireWebAccount, beginDrawCardRequestTelemetry, upload.single("image"), async (req, res) => {
  return handleCreatePublicExperienceSession(req, res, "fridge-magnet");
});

app.get("/api/fridge-magnet/sessions/latest", requireWebAccount, async (req, res) => {
  return handleGetLatestPublicExperienceSession(req, res, "fridge-magnet");
});

app.get("/api/fridge-magnet/sessions/:sessionId", requireWebAccount, async (req, res) => {
  return handleGetPublicExperienceSession(req, res, "fridge-magnet");
});

app.get("/api/body-book/themes", requireWebAccount, (_req, res) => {
  // Do not pass the formatter directly to Array.map: its index argument would
  // otherwise be treated as a persisted layout version and expose legacy pages.
  res.json({ themes: BOOK_THEME_DEFINITIONS.map((theme) => toPublicBookTheme(theme)), billingEnabled: BODY_BOOK_BILLING_ENABLED });
});

app.get("/api/body-book/showcases", requireWebAccount, async (_req, res) => {
  try {
    res.json(await getBodyBookShowcasePayload());
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取成书效果样书失败，请稍后重试。" });
  }
});

app.post("/api/admin/body-book-showcases", requireAdmin, upload.single("reference"), async (req, res) => {
  try {
    if (!req.file) throw createHttpError(400, "请上传样书参考图。");
    if (!/^image\/(?:jpeg|png|webp)$/i.test(String(req.file.mimetype || ""))) throw createHttpError(400, "样书参考图仅支持 JPG、PNG 或 WebP。" );
    const payload = await createBodyBookShowcaseBatch(req.file, { childName: "乐乐" });
    res.status(202).json(payload);
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "创建成书效果样书任务失败。" });
  }
});

app.get("/api/body-book/shares/:token", async (req, res) => {
  try {
    const session = await findSharedBodyBookSession(req.params.token);
    const current = await synchronizeBodyBookSession(session);
    res.setHeader("Cache-Control", "no-store");
    res.json(toPublicSharedBodyBook(current));
  } catch (error) {
    res.status(error.status || 500).json({ message: error.publicMessage || "分享内容暂时不可访问。" });
  }
});

app.get("/api/draw/shares/:token", async (req, res, next) => {
  try {
    const job = await findSharedDrawImage(req.params.token);
    res.setHeader("Cache-Control", "no-store");
    res.json(toPublicSharedDrawImage(job));
  } catch (error) {
    next(error);
  }
});

app.get("/api/draw/shares/:token/image", async (req, res, next) => {
  try {
    const job = await findSharedDrawImage(req.params.token);
    const file = await resolveJobImageFile(job);
    if (!file) throw createHttpError(404, "原图不存在。");
    await sendPublicClipOriginalImage(res, job, file);
  } catch (error) {
    next(error);
  }
});

app.get("/api/draw/shares/:token/preview", async (req, res, next) => {
  try {
    const job = await findSharedDrawImage(req.params.token);
    const file = await resolveSharedDrawPreviewFile(job);
    if (!file) throw createHttpError(404, "预览图不存在。");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type("image/webp");
    res.sendFile(file);
  } catch (error) {
    next(error);
  }
});

app.get("/api/draw/shares/:token/references/:index", async (req, res, next) => {
  try {
    const job = await findSharedDrawImage(req.params.token);
    const references = getSharedDrawUserReferences(job);
    const index = Number(req.params.index);
    const reference = Number.isInteger(index) && index >= 0 ? references[index] : null;
    if (!reference) throw createHttpError(404, "参考图不存在。");
    const file = getJobReferenceFilePath(job.jobId, reference.url);
    if (!(await fileExists(file))) throw createHttpError(404, "参考图不存在。");
    res.setHeader("Content-Disposition", `inline; filename=\"${path.basename(file)}\"`);
    res.setHeader("Cache-Control", "private, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type(reference.mimeType || mimeForExtension(path.extname(file).toLowerCase()) || "application/octet-stream");
    res.sendFile(file);
  } catch (error) {
    next(error);
  }
});

app.get("/api/draw/shares/:token/references/:index/preview", async (req, res, next) => {
  try {
    const job = await findSharedDrawImage(req.params.token);
    const index = Number(req.params.index);
    const file = await resolveSharedDrawPreviewFile(job, Number.isInteger(index) && index >= 0 ? index : -1);
    if (!file) throw createHttpError(404, "参考图预览不存在。");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type("image/webp");
    res.sendFile(file);
  } catch (error) {
    next(error);
  }
});

app.post("/api/draw/shares/:token/visit", requireWebAccount, async (req, res, next) => {
  try {
    const job = await findSharedDrawImage(req.params.token);
    const share = normalizeDrawShare(job.share);
    res.json(commerceStore.recordContentShareVisit({
      shareType: "draw",
      shareToken: share.token,
      visitorId: req.visitorId,
      ownerAccountId: job.ownerAccountId,
      resourceId: job.jobId,
      viewerAccountId: req.webAccount?.id || ""
    }));
  } catch (error) {
    next(error);
  }
});

app.post("/api/body-book/shares/:token/visit", requireWebAccount, async (req, res, next) => {
  try {
    const session = await findSharedBodyBookSession(req.params.token);
    const current = await synchronizeBodyBookSession(session);
    const share = normalizeBodyBookShare(current.share);
    res.json(commerceStore.recordContentShareVisit({
      shareType: "book",
      shareToken: share.token,
      visitorId: req.visitorId,
      ownerAccountId: current.ownerAccountId,
      resourceId: current.sessionId,
      viewerAccountId: req.webAccount?.id || ""
    }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/body-book/shares/:token/pages/:pageKey/download", async (_req, _res, next) => {
  try {
    throw createHttpError(404, "公开分享页仅支持查看压缩预览图。");
  } catch (error) {
    next(error);
  }
});

app.get("/api/body-book/projects", requireWebAccount, async (req, res) => {
  try {
    const themeId = String(req.query?.themeId || "").trim().toLowerCase();
    const ownedSessions = (await listBodyBookSessions()).filter((session) => session.ownerAccountId === req.webAccount.id);
    const projects = (await Promise.all(ownedSessions.map(synchronizeBodyBookSession)))
      .filter((session) => session.savedAt && (!themeId || session.themeId === themeId))
      .sort((left, right) => String(getBodyBookContentUpdatedAt(right)).localeCompare(String(getBodyBookContentUpdatedAt(left))));
    res.json({ projects: projects.map(toPublicBodyBookLibraryItem) });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "读取我的认知书失败，请稍后再试。" });
  }
});

app.post("/api/body-book/projects", requireWebAccount, upload.any(), async (req, res) => {
  try {
    const files = Array.isArray(req.files) ? req.files : [];
    const theme = getBookTheme(req.body?.themeId);
    if (!theme) throw createHttpError(400, "请选择认知书主题。");
    const referenceLimit = getBodyBookReferenceLimit(theme);
    const uploadedReferenceFiles = files.filter((file) => file.fieldname === "images" || file.fieldname === "image");
    if (!uploadedReferenceFiles.length) throw createHttpError(400, "请先上传全局参考图。");
    if (uploadedReferenceFiles.length > referenceLimit) throw createHttpError(400, `该主题最多上传 ${referenceLimit} 张宝宝照片。`);
    const referenceFiles = uploadedReferenceFiles.slice(0, referenceLimit);
    if (files.some((file) => file.mimetype === "image/svg+xml")) throw createHttpError(400, "请上传 JPG、PNG 或 WebP 图片。");
    const personalization = normalizeBodyBookPersonalization(req.body, theme, true);
    const layoutVersion = getNewBodyBookLayoutVersion(theme);
    const contentKeys = parseBodyBookPageKeys(req.body?.contentKeys, theme, layoutVersion);
    const generationKeys = parseBodyBookPageKeys(req.body?.generationKeys, theme, layoutVersion).filter((key) => contentKeys.includes(key));
    const pagePrompts = parseBodyBookPagePrompts(req.body?.pagePrompts, theme, layoutVersion);
    if (!contentKeys.length) throw createHttpError(400, "请至少选择一个认知书内容。");
    if (!generationKeys.length) throw createHttpError(400, "请选择至少一页进行生成。");
    const generatedPageCount = generationKeys.filter((key) => !getBodyBookPageDefinition(theme, key, layoutVersion)?.isBuiltIn).length;
    const currentAccount = commerceStore.readAccount(req.webAccount.id) || req.webAccount;
    if (BODY_BOOK_BILLING_ENABLED && Number(currentAccount.beanBalance || 0) < generatedPageCount) {
      throw createHttpError(409, `生成 ${generatedPageCount} 张图片需要 ${generatedPageCount} 个豆豆，当前豆豆不足。`);
    }
    const visitor = await getVisitorState(req);
    enforcePublicRateLimits(req);
    const pageReferenceFiles = new Map();
    for (const file of files.filter((item) => item.fieldname.startsWith("pageReference-"))) {
      const key = file.fieldname.slice("pageReference-".length).toLowerCase();
      const current = pageReferenceFiles.get(key) || [];
      if (current.length >= referenceLimit) throw createHttpError(400, `每页最多上传 ${referenceLimit} 张宝宝照片。`);
      current.push(file);
      pageReferenceFiles.set(key, current);
    }
    const project = await createBodyBookProject({ files: referenceFiles, pageReferenceFiles, pagePrompts, visitor, accountId: req.webAccount.id, theme, layoutVersion, contentKeys, generationKeys, personalization });
    res.status(202).json(toPublicBodyBookSession(project, req.webAccount.id));
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "创建认知书工程失败，请稍后再试。" });
  }
});

app.get("/api/body-book/projects/:sessionId", requireWebAccount, async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    res.json(toPublicBodyBookSession(await synchronizeBodyBookSession(session), req.webAccount.id));
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "读取认知书工程失败，请稍后再试。" });
  }
});

app.post("/api/body-book/projects/:sessionId/share", requireWebAccount, async (req, res) => {
  try {
    assertRegisteredAccount(req);
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    const current = await synchronizeBodyBookSession(session);
    if (!current.pages.some((page) => page.status === "succeeded" && page.result?.imageUrl)) {
      throw createHttpError(409, "请至少完成一张图片后再分享。");
    }
    const referral = commerceStore.getOrCreateReferralLink(req.webAccount.id);
    const now = new Date().toISOString();
    // Synchronization also writes the project. Re-read and save the share while
    // holding its lock so a queued sync cannot overwrite the newly issued token
    // with an older in-memory project snapshot.
    const next = await withBodyBookSessionSyncLock(session.sessionId, async () => {
      const latest = normalizeBodyBookSession((await readBodyBookSession(session.sessionId)) || current);
      if (!latest.pages.some((page) => page.status === "succeeded" && page.result?.imageUrl)) {
        throw createHttpError(409, "请至少完成一张图片后再分享。");
      }
      const existingShare = normalizeBodyBookShare(latest.share);
      return saveBodyBookSession({
        ...latest,
        share: {
          token: existingShare.enabled ? existingShare.token : createBodyBookShareToken(),
          enabled: true,
          createdAt: existingShare.enabled ? existingShare.createdAt || now : now,
          referralToken: existingShare.referralToken || String(referral.token || "")
        },
        updatedAt: now
      });
    });
    const shareUrl = new URL(`/book/share/${encodeURIComponent(next.share.token)}`, getRequestOrigin(req)).toString();
    res.json({ shareUrl, share: toPublicBodyBookShare(next.share) });
  } catch (error) {
    res.status(error.status || 500).json({ message: error.publicMessage || "创建分享链接失败，请稍后重试。" });
  }
});

app.delete("/api/body-book/projects/:sessionId/share", requireWebAccount, async (req, res) => {
  try {
    assertRegisteredAccount(req);
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    const next = await withBodyBookSessionSyncLock(session.sessionId, async () => {
      const current = await readBodyBookSession(session.sessionId);
      if (!current) throw createHttpError(404, "这本认知书工程不存在或已删除。");
      assertWebAccountOwnsBodyBookSession(req, current);
      return saveBodyBookSession({
        ...current,
        share: { token: "", enabled: false, createdAt: null, referralToken: "" },
        updatedAt: new Date().toISOString()
      });
    });
    res.json({ share: toPublicBodyBookShare(next.share) });
  } catch (error) {
    res.status(error.status || 500).json({ message: error.publicMessage || "关闭分享失败，请稍后重试。" });
  }
});

app.get("/api/body-book/projects/:sessionId/pages/:pageKey/download-original", requireWebAccount, async (req, res, next) => {
  try {
    if (!req.userSession || !req.webAccount?.isRegistered) {
      throw createHttpError(401, "请先注册并登录后再下载认知书原图。", "请先注册并登录后再下载认知书原图。");
    }
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    const page = session.pages.find((item) => item.key === String(req.params.pageKey || "").toLowerCase());
    if (!page || page.status !== "succeeded" || !page.result?.imageUrl) {
      throw createHttpError(404, "该认知书原图不存在。");
    }
    const file = await resolveBodyBookPageImageFile(page);
    if (!file) throw createHttpError(404, "该认知书原图不存在。");
    const authorization = commerceStore.authorizeBookOriginalDownload(req.webAccount.id, session.sessionId, page.key);
    if (!authorization.allowed) {
      throw createHttpError(403, "提交定制后获得原图下载权限。", "提交定制后获得原图下载权限。");
    }
    await sendBodyBookOriginalImage(res, page, file, { inline: String(req.query?.inline || "") === "1" });
  } catch (error) {
    next(error);
  }
});

app.put("/api/body-book/projects/:sessionId/pages", requireWebAccount, async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    const current = await synchronizeBodyBookSession(session);
    const next = await updateBodyBookProjectPages(current, parseBodyBookPageKeys(req.body?.contentKeys, getBookTheme(current.themeId), current.layoutVersion));
    res.json(toPublicBodyBookSession(next, req.webAccount.id));
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "更新认知书内容失败，请稍后再试。" });
  }
});

app.post("/api/body-book/projects/:sessionId/reference", requireWebAccount, upload.single("image"), async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    if (!req.file || req.file.mimetype === "image/svg+xml") throw createHttpError(400, "请上传 JPG、PNG 或 WebP 图片。");
    const next = await replaceBodyBookProjectReference(session, req.file, req.body?.referenceIndex);
    res.json(toPublicBodyBookSession(next, req.webAccount.id));
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "替换参考图失败，请稍后再试。" });
  }
});

app.delete("/api/body-book/projects/:sessionId/reference/:referenceIndex", requireWebAccount, async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    const next = await deleteBodyBookProjectReference(session, req.params.referenceIndex);
    res.json(toPublicBodyBookSession(next, req.webAccount.id));
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "删除参考图失败，请稍后再试。" });
  }
});

app.post("/api/body-book/projects/:sessionId/pages/:pageKey/reference", requireWebAccount, upload.single("image"), async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    if (!req.file || req.file.mimetype === "image/svg+xml") throw createHttpError(400, "请上传 JPG、PNG 或 WebP 图片。");
    const next = await replaceBodyBookPageReference(session, req.params.pageKey, req.file, req.body?.referenceIndex);
    res.json(toPublicBodyBookSession(next, req.webAccount.id));
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "替换页面参考图失败，请稍后再试。" });
  }
});

app.delete("/api/body-book/projects/:sessionId/pages/:pageKey/reference/:referenceIndex", requireWebAccount, async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    const next = await deleteBodyBookPageReference(session, req.params.pageKey, req.params.referenceIndex);
    res.json(toPublicBodyBookSession(next, req.webAccount.id));
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "删除页面参考图失败，请稍后再试。" });
  }
});

app.put("/api/body-book/projects/:sessionId/pages/:pageKey/prompt", requireWebAccount, async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    const next = await updateBodyBookPagePrompt(session, req.params.pageKey, req.body?.promptOverride);
    res.json(toPublicBodyBookSession(next, req.webAccount.id));
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "保存页面提示词失败，请稍后再试。" });
  }
});

app.post("/api/body-book/projects/:sessionId/generate", requireWebAccount, async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    const current = await synchronizeBodyBookSession(session);
    const requestedKeys = parseBodyBookPageKeys(req.body?.pageKeys, getBookTheme(current.themeId), current.layoutVersion);
    const eligiblePages = current.pages
      .filter((page) => requestedKeys.includes(page.key) && !page.isBuiltIn && !["queued", "running"].includes(page.status));
    const eligibleKeys = eligiblePages.map((page) => page.key);
    if (!eligibleKeys.length) throw createHttpError(409, "所选页面正在生成，暂时不能重复提交。");
    const projectGlobalReferences = normalizeBodyBookReferences(current.references, current.reference, getBodyBookReferenceLimit(current));
    if (eligiblePages.some((page) => !getBodyBookPageGenerationReferences(page, projectGlobalReferences, getBodyBookReferenceLimit(current)).length)) {
      throw createHttpError(409, "存在尚未上传参考图的任务");
    }
    const currentAccount = commerceStore.readAccount(req.webAccount.id) || req.webAccount;
    if (BODY_BOOK_BILLING_ENABLED && Number(currentAccount.beanBalance || 0) < eligibleKeys.length) {
      throw createHttpError(409, `生成 ${eligibleKeys.length} 张图片需要 ${eligibleKeys.length} 个豆豆，当前豆豆不足。`);
    }
    const next = await generateBodyBookPages(current, eligibleKeys, parseBodyBookPagePrompts(req.body?.pagePrompts, getBookTheme(current.themeId), current.layoutVersion));
    res.status(202).json(toPublicBodyBookSession(next, req.webAccount.id));
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "提交图片生成失败，请稍后再试。" });
  }
});

app.get("/api/body-book/projects/:sessionId/reference", requireWebAccount, async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    const reference = await readBodyBookReference(session);
    res.type(reference.mimetype).send(reference.buffer);
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "读取参考图失败，请稍后再试。" });
  }
});

app.get("/api/body-book/projects/:sessionId/reference/:referenceIndex/thumbnail", requireWebAccount, async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    const references = normalizeBodyBookReferences(session.references, session.reference);
    const reference = references[Number(req.params.referenceIndex)];
    if (!reference) throw createHttpError(404, "找不到该参考图。");
    await sendBodyBookReferenceThumbnail(res, await readBodyBookReference(session, reference));
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "读取参考图缩略图失败，请稍后再试。" });
  }
});

app.get("/api/body-book/projects/:sessionId/reference/:referenceIndex", requireWebAccount, async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    const references = normalizeBodyBookReferences(session.references, session.reference);
    const reference = references[Number(req.params.referenceIndex)];
    if (!reference) throw createHttpError(404, "找不到该参考图。");
    const file = await readBodyBookReference(session, reference);
    res.type(file.mimetype).send(file.buffer);
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "读取参考图失败，请稍后再试。" });
  }
});

app.get("/api/body-book/projects/:sessionId/pages/:pageKey/reference", requireWebAccount, async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    const page = session.pages.find((item) => item.key === String(req.params.pageKey || "").toLowerCase());
    if (!page) throw createHttpError(404, "找不到该认知书页面。");
    const reference = await readBodyBookReference(session, page.reference || session.reference);
    res.type(reference.mimetype).send(reference.buffer);
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "读取参考图失败，请稍后再试。" });
  }
});

app.get("/api/body-book/projects/:sessionId/pages/:pageKey/reference/:referenceIndex/thumbnail", requireWebAccount, async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    const page = session.pages.find((item) => item.key === String(req.params.pageKey || "").toLowerCase());
    if (!page) throw createHttpError(404, "找不到该认知书页面。");
    const references = normalizeBodyBookReferences(page.references, page.reference);
    const reference = references[Number(req.params.referenceIndex)];
    if (!reference) throw createHttpError(404, "找不到该参考图。");
    await sendBodyBookReferenceThumbnail(res, await readBodyBookReference(session, reference));
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "读取页面参考图缩略图失败，请稍后再试。" });
  }
});

app.get("/api/body-book/projects/:sessionId/pages/:pageKey/reference/:referenceIndex", requireWebAccount, async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    const page = session.pages.find((item) => item.key === String(req.params.pageKey || "").toLowerCase());
    if (!page) throw createHttpError(404, "找不到该认知书页面。");
    const references = normalizeBodyBookReferences(page.references, page.reference);
    const reference = references[Number(req.params.referenceIndex)];
    if (!reference) throw createHttpError(404, "找不到该参考图。");
    const file = await readBodyBookReference(session, reference);
    res.type(file.mimetype).send(file.buffer);
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "读取页面参考图失败，请稍后再试。" });
  }
});

app.delete("/api/body-book/projects/:sessionId", requireWebAccount, async (req, res) => {
  try {
    const session = await readBodyBookSession(req.params.sessionId);
    if (!session || !session.savedAt) throw createHttpError(404, "这本认知书工程不存在或已删除。");
    assertWebAccountOwnsBodyBookSession(req, session);
    await deleteBodyBookSession(session);
    res.status(204).end();
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "删除认知书工程失败，请稍后再试。" });
  }
});

async function handleCreatePublicExperienceSession(req, res, experienceType) {
  const config = getPublicExperienceConfig(experienceType);
  try {
    const visitor = await getVisitorState(req);
    if (!req.file) {
      return res.status(400).json({ message: "请先上传一张图片。" });
    }
    if (req.file.mimetype === "image/svg+xml") {
      return res.status(400).json({ message: "请上传 JPG、PNG 或 WebP 图片。" });
    }
    // 生图改为必须登录：未注册的访客直接返回 401，由前端弹出微信登录/注册引导。
    if (!req.webAccount?.isRegistered) {
      return res.status(401).json({ message: "请先登录后再开始制作。" });
    }

    const clientMetrics = parseDrawCardClientMetrics(req.body);
    const selectedStyleIds = config.experienceType === "draw-card" ? parseSelectedStyleIds(req.body?.selectedStyleIds) : [];
    const blindBox = config.experienceType === "draw-card" && selectedStyleIds.length === 0 && normalizeDrawCardEnabled(req.body?.blindBox, false);
    const requestedDrawCount = config.experienceType === "draw-card" ? normalizeDrawCardCount(blindBox ? LUCKY_DRAW_STYLE_COUNT : req.body?.drawCount) : 1;
    const requestedSubjectType = config.experienceType === "draw-card" ? normalizeUserSelectedSubject(req.body?.subjectType) : "";
    const blindBoxPreference = blindBox ? normalizeBlindBoxPreference(req.body?.blindBoxPreference) : "";
    if (config.experienceType === "draw-card" && !blindBox && selectedStyleIds.length === 0 && !requestedSubjectType) {
      return res.status(400).json({ message: "请选择照片主体类型。" });
    }
    logDrawCardTelemetry("request_parsed", {
      traceId: req.drawCardTraceId,
      visitorId: visitor.visitorId,
      uploadParseMs: elapsedMs(req.drawCardRequestStartedAtMs),
      uploadedMimeType: req.file.mimetype,
      uploadedBytes: Number(req.file.size || req.file.buffer?.length || 0),
      clientPrepareReferenceMs: clientMetrics.prepareReferenceMs,
      clientOriginalFileBytes: clientMetrics.originalBytes,
      clientUploadedFileBytes: clientMetrics.uploadedBytes,
      clientOriginalWidth: clientMetrics.originalWidth,
      clientOriginalHeight: clientMetrics.originalHeight,
      clientUploadedWidth: clientMetrics.uploadedWidth,
      clientUploadedHeight: clientMetrics.uploadedHeight,
      clientWasCompressed: clientMetrics.wasCompressed,
      requestedStyleCount: selectedStyleIds.length,
      requestedDrawCount,
      requestedSubjectType,
      blindBox,
      blindBoxPreference
    });

    const estimatedCost = await estimateDrawCardQuotaCost({
      experienceType: config.experienceType,
      selectedStyleIds,
      requestedDrawCount,
      blindBox
    });
    enforcePublicRateLimits(req);
    if (Number(req.webAccount.creditBalance || 0) < estimatedCost) {
      throw createHttpError(409, `本次最多需要 ${estimatedCost} 枚币，当前剩余 ${Number(req.webAccount.coinBalance || req.webAccount.creditBalance || 0)} 枚币。`, "币不足，可定制冰箱贴获得更多币。");
    }
    await enforceVisitorRunningJobLimit(visitor.visitorId, config);

    const recentBlindBoxStyleIds = blindBox ? await collectRecentDrawCardStyleIds(req.webAccount) : [];
    const clientPlatform = resolveRequestClientPlatform(req);
    const session = await createDrawCardSession(req.file, visitor, {
      experienceType: config.experienceType,
      clientPlatform,
      traceId: req.drawCardTraceId,
      requestStartedAtMs: req.drawCardRequestStartedAtMs,
      clientMetrics,
      selectedStyleIds,
      requestedDrawCount,
      requestedSubjectType,
      blindBox,
      blindBoxPreference,
      accountId: req.webAccount.id,
      recentBlindBoxStyleIds
    });
    res.status(202).json(toPublicDrawCardSession(session));
  } catch (error) {
    if (error.message === "UNSUPPORTED_IMAGE_TYPE") {
      return res.status(400).json({ message: "请上传 JPG、PNG 或 WebP 图片。" });
    }
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || config.unavailableMessage });
  }
}

async function handleGetPublicExperienceSession(req, res, experienceType) {
  const config = getPublicExperienceConfig(experienceType);
  try {
    const session = await readDrawCardSession(req.params.sessionId);
    if (!session || normalizePublicExperienceType(session.experienceType) !== config.experienceType) {
      return res.status(404).json({ message: config.missingSessionMessage });
    }
    assertVisitorOwnsSession(req, session, config);

    const syncedSession = await synchronizeDrawCardSession(session);
    res.json(toPublicDrawCardSession(syncedSession));
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || config.readFailureMessage });
  }
}

async function handleGetLatestPublicExperienceSession(req, res, experienceType) {
  const config = getPublicExperienceConfig(experienceType);
  try {
    const session = await readLatestAccountDrawCardSession(req.webAccount, req.visitorId, config.experienceType);
    if (!session) {
      return res.json({});
    }

    const syncedSession = await synchronizeDrawCardSession(session);
    res.json(toPublicDrawCardSession(syncedSession));
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || config.restoreFailureMessage });
  }
}

app.post("/api/sync-miniprogram", requireAdmin, async (_req, res) => {
  const styles = await readStyles();
  await syncMiniProgram(styles);
  res.json({ ok: true, count: styles.length });
});

app.post("/api/generate-image", requireAdmin, upload.array("reference", 10), async (req, res) => {
  try {
    const body = req.body || {};
    const prompt = String(body.prompt || "").trim();
    if (!prompt) return res.status(400).json({ message: "请先填写提示词。" });

    const providers = getImageProviders();
    const settings = await readAppSettings();
    const provider = resolveImageProvider(body.provider, providers, settings);
    const providerChain = getProviderFallbackChain(body.provider, providers, settings);
    if (!provider) {
      return res.status(400).json({ message: "请先在 .env 中配置至少一个可用的图片接口供应商。" });
    }

    const referenceIds = parseReferenceIds(body.referenceIds);
    const referenceFiles = await collectReferenceFiles(req.files || [], referenceIds);
    if (referenceFiles.length > 10) {
      return res.status(400).json({ message: "At most 10 reference images are allowed." });
    }
    if (referenceFiles.some((file) => file.mimetype === "image/svg+xml")) {
      return res.status(400).json({ message: "参考图仅支持 JPG、PNG 或 WebP 图片。" });
    }

    const outputFormat = normalizeOption(body.output_format, ["png", "jpeg", "webp"], "png");
    const execution = await executeImageJobWithFailover({
      body,
      files: referenceFiles,
      outputFormat,
      prompt,
      provider,
      providers: providerChain
    });

    res.json({
      ...execution.result,
      provider: execution.provider
    });
  } catch (error) {
    if (error.message === "UNSUPPORTED_IMAGE_TYPE") {
      return res.status(400).json({ message: "参考图仅支持 JPG、PNG 或 WebP 图片。" });
    }
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "生图失败，请稍后再试。" });
  }
});

app.post("/api/image-references", requireAdmin, upload.single("reference"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: "Please choose a reference image." });
    if (req.file.mimetype === "image/svg+xml") {
      return res.status(400).json({ message: "Reference images only support JPG, PNG, or WebP." });
    }

    const reference = await createTemporaryReference(req.file);
    res.status(201).json({ reference });
  } catch (error) {
    if (error.message === "UNSUPPORTED_IMAGE_TYPE") {
      return res.status(400).json({ message: "Reference images only support JPG, PNG, or WebP." });
    }
    console.error(error);
    res.status(500).json({ message: "Failed to upload reference image." });
  }
});

app.post("/api/image-jobs", requireAdmin, upload.array("reference", 10), async (req, res) => {
  try {
    const body = req.body || {};
    const prompt = String(body.prompt || "").trim();
    if (!prompt) return res.status(400).json({ message: "请先填写提示词。" });

    const providers = getImageProviders();
    const settings = await readAppSettings();
    const provider = resolveImageProvider(body.provider, providers, settings);
    const providerChain = getProviderFallbackChain(body.provider, providers, settings);
    if (!provider) {
      return res.status(400).json({ message: "请先在 .env 中配置至少一个可用的图片接口供应商。" });
    }

    const referenceIds = parseReferenceIds(body.referenceIds);
    const referenceFiles = await collectReferenceFiles(req.files || [], referenceIds);
    if (referenceFiles.some((file) => file.mimetype === "image/svg+xml")) {
      return res.status(400).json({ message: "参考图仅支持 JPG、PNG 或 WebP 图片。" });
    }

    if (referenceFiles.length > 10) {
      return res.status(400).json({ message: "At most 10 reference images are allowed." });
    }

    const jobId = randomUUID();
    const originalReferences = await persistImageJobReferences(jobId, referenceFiles);
    await deleteTemporaryReferences(referenceIds);
    const now = new Date().toISOString();
    const job = {
      jobId,
      status: "queued",
      message: "任务已提交，等待生成。",
      result: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      prompt,
      size: normalizeSize(body.size),
      referenceCount: referenceFiles.length,
      originalReferences,
      styleId: String(body.styleId || ""),
      styleName: String(body.styleName || ""),
      styleGroupId: String(body.styleGroupId || ""),
      styleGroupName: String(body.styleGroupName || ""),
      provider: {
        id: provider.id,
        name: provider.name,
        model: provider.model
      },
      mode: referenceFiles.length ? "edit" : "generation",
      ownerVisitorId: "",
      visibility: "admin",
      telemetry: {
        requestedProviderIdRaw: String(body.provider || "").trim(),
        requestedProvider: toTelemetryProvider(provider),
        providerChain: toTelemetryProviderList(providerChain),
        attempts: [],
        finalProvider: null,
        finalError: ""
      }
    };

    await saveImageJob(job);
    res.status(202).json(toPublicImageJob(job));

    runImageJob({
      jobId: job.jobId,
      body: { ...body },
      files: referenceFiles.map((file) => ({ ...file, buffer: Buffer.from(file.buffer) })),
      outputFormat: normalizeOption(body.output_format, ["png", "jpeg", "webp"], "png"),
      prompt,
      provider,
      providers: providerChain,
      telemetry: {
        requestedProviderIdRaw: String(body.provider || "").trim()
      }
    }).catch((error) => {
      console.error("Image job failed.", error);
    });
  } catch (error) {
    if (error.message === "UNSUPPORTED_IMAGE_TYPE") {
      return res.status(400).json({ message: "参考图仅支持 JPG、PNG 或 WebP 图片。" });
    }
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "生图任务提交失败，请稍后再试。" });
  }
});

const BATCH_MAX_PHOTOS = 20;
const BATCH_MAX_JOBS = 200;
const BATCH_MAX_REFERENCES_PER_JOB = 10;
// 风格自带参考图上限，需为用户自己上传的参考图至少留 1 张。
const STYLE_REFERENCE_IMAGES_MAX = 9;
const BATCH_COMPARISON_SIZE_VERTICAL = "1024x1365";
const BATCH_COMPARISON_SIZE_HORIZONTAL = "1365x1024";
const BATCH_QR_TEXT = "扫码做同款";
// 与用户指定的对比图前缀逐字一致，末尾直接拼接风格提示词。
const BATCH_COMPARISON_PROMPT_PREFIX_VERTICAL =
  "请把我上传的每一张照片分别制作成一张独立的高级设计海报，每张图片单独成稿，不进行多图拼接。整体采用 3:4 竖版构图，画面上下严格等分为两个区域，各占 50%。\n上半区域：保留原始照片，主体身份、结构、动作姿态、真实质感、自然光影以及原本的色彩氛围均需维持不变，只做轻度高级调色，让整体更接近艺术杂志与展览视觉。为了适配画幅，可以自然补充和延展环境背景，但禁止拉伸、变形或改动主体本身。\n下半区域：";
const BATCH_COMPARISON_PROMPT_PREFIX_HORIZONTAL =
  "请把我上传的每一张照片分别制作成一张独立的高级设计海报，每张图片单独成稿，不进行多图拼接。整体采用 4:3 横版构图，画面左右严格等分为两个区域，各占 50%。\n左半区域：保留原始照片，主体身份、结构、动作姿态、真实质感、自然光影以及原本的色彩氛围均需维持不变，只做轻度高级调色，让整体更接近艺术杂志与展览视觉。为了适配画幅，可以自然补充和延展环境背景，但禁止拉伸、变形或改动主体本身。\n右半区域：";

function getBatchComparisonConfig(layout) {
  return String(layout) === "horizontal"
    ? { size: BATCH_COMPARISON_SIZE_HORIZONTAL, prefix: BATCH_COMPARISON_PROMPT_PREFIX_HORIZONTAL }
    : { size: BATCH_COMPARISON_SIZE_VERTICAL, prefix: BATCH_COMPARISON_PROMPT_PREFIX_VERTICAL };
}


function parseBatchBoolean(value) {
  const text = String(value ?? "").trim().toLowerCase();
  return ["1", "true", "on", "yes"].includes(text);
}

function buildBatchQrUrl(siteUrl, styleId, inviteCode) {
  let base = String(siteUrl || "").trim() || "https://www.petpaint.top";
  if (!/^https?:\/\//i.test(base)) base = `https://${base}`;
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    return base;
  }
  const safeStyleId = String(styleId || "").trim();
  const safeInviteCode = String(inviteCode || "").trim();
  if (safeStyleId) parsed.searchParams.append("sameStyleId", safeStyleId);
  if (safeInviteCode) parsed.searchParams.append("invite", safeInviteCode);
  return parsed.toString();
}

// referenceIdGroups 允许二维数组或 JSON 字符串；扁平数组按“一组参考图”处理。
function parseReferenceIdGroups(value) {
  let raw = value;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return [[]];
    if (text.startsWith("[")) {
      try {
        raw = JSON.parse(text);
      } catch {
        raw = [[text]];
      }
    } else {
      raw = [[text]];
    }
  }
  if (!Array.isArray(raw)) return [[]];

  const candidates = raw.some(Array.isArray) ? raw : [raw];
  const normalized = [];
  for (const group of candidates) {
    const items = Array.isArray(group) ? group : [group];
    const ids = [];
    for (const item of items) {
      const id = String(item || "").trim();
      if (id && !ids.includes(id)) ids.push(id);
    }
    if (ids.length) normalized.push(ids.slice(0, BATCH_MAX_REFERENCES_PER_JOB));
  }
  return normalized.length ? normalized : [[]];
}

app.post("/api/image-jobs/batch", requireAdmin, async (req, res) => {
  const body = req.body || {};
  const photoGroups = body.referenceIdGroups !== undefined
    ? parseReferenceIdGroups(body.referenceIdGroups)
    : [parseReferenceIds(body.referenceIds)];
  const allReferenceIds = photoGroups.flat();
  let preparedJobs = [];

  try {
    const styleGroupId = String(body.styleGroupId || "").trim();
    const promptOverride = String(body.promptOverride || "").trim();
    const comparison = parseBatchBoolean(body.comparison);
    const comparisonLayout = normalizeOption(body.comparisonLayout, ["vertical", "horizontal"], "vertical");
    const comparisonConfig = getBatchComparisonConfig(comparisonLayout);
    const qrEnabled = parseBatchBoolean(body.qrEnabled);
    const providers = getImageProviders();
    const settings = await readAppSettings();
    const provider = resolveImageProvider(body.provider, providers, settings);
    const providerChain = getProviderFallbackChain(body.provider, providers, settings);
    let groups = [];
    let styles = [];
    let group = null;
    let styleMap = null;
    let groupStyles = [];

    if (!styleGroupId) {
      return res.status(400).json({ message: "Please choose a style group first." });
    }

    if (!provider) {
      return res.status(400).json({ message: "Please choose a valid provider first." });
    }

    if (photoGroups.length > BATCH_MAX_PHOTOS) {
      return res.status(400).json({ message: `单次最多上传 ${BATCH_MAX_PHOTOS} 张原图。` });
    }

    [groups, styles] = await Promise.all([readStyleGroups(), readStyles()]);
    group = groups.find((item) => item.id === styleGroupId) || null;
    if (!group) {
      return res.status(404).json({ message: "Style group not found." });
    }

    styleMap = new Map(styles.map((style) => [style.id, style]));
    groupStyles = (group.styleIds || []).map((styleId) => styleMap.get(styleId)).filter(Boolean);
    if (!groupStyles.length) {
      return res.status(400).json({ message: "The selected style group has no valid styles." });
    }

    if (groupStyles.length * photoGroups.length > BATCH_MAX_JOBS) {
      return res.status(400).json({
        message: `单次最多提交 ${BATCH_MAX_JOBS} 个任务（照片数 × 风格数），请减少照片或风格。`
      });
    }

    const photoFileGroups = await Promise.all(
      photoGroups.map((ids) => collectReferenceFiles([], ids))
    );
    if (photoFileGroups.some((files) => files.some((file) => file.mimetype === "image/svg+xml"))) {
      return res.status(400).json({ message: "Reference images only support JPG, PNG, or WebP." });
    }

    for (const style of groupStyles) {
      for (const photoFiles of photoFileGroups) {
        const stylePrompt = String(style.prompt || "").trim();
        const basePrompt = promptOverride
          ? [stylePrompt, promptOverride].filter(Boolean).join("\n")
          : stylePrompt;
        const prompt = comparison ? `${comparisonConfig.prefix}${basePrompt}` : basePrompt;
        const referenceFiles = await buildBatchReferenceFiles(style, photoFiles);
        const now = new Date().toISOString();
        const jobId = randomUUID();
        const styleName = formatStyleName(style);
        const originalReferences = await persistImageJobReferences(jobId, referenceFiles);
        const job = {
          jobId,
          status: "queued",
          message: "Batch job submitted. Waiting to run.",
          result: null,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
          prompt,
          size: comparison ? comparisonConfig.size : normalizeSize(body.size),
          referenceCount: referenceFiles.length,
          originalReferences,
          styleId: String(style.id || ""),
          styleName,
          styleGroupId: group.id,
          styleGroupName: group.name,
          batchOptions: {
            comparison,
            comparisonLayout: comparison ? comparisonLayout : "",
            qrEnabled,
            qrUrl: qrEnabled ? buildBatchQrUrl(body.qrSiteUrl, style.id, body.qrInviteCode) : "",
            qrText: qrEnabled ? BATCH_QR_TEXT : ""
          },
          provider: {
            id: provider.id,
            name: provider.name,
            model: provider.model
          },
          mode: referenceFiles.length ? "edit" : "generation",
          telemetry: {
            requestedProviderIdRaw: String(body.provider || "").trim(),
            requestedProvider: toTelemetryProvider(provider),
            providerChain: toTelemetryProviderList(providerChain),
            attempts: [],
            finalProvider: null,
            finalError: ""
          }
        };

        preparedJobs.push({
          job: job,
          runArgs: {
            jobId: jobId,
            body: {
              ...body,
              styleId: style.id,
              styleName: styleName,
              styleGroupId: group.id,
              styleGroupName: group.name,
              size: comparison ? comparisonConfig.size : normalizeSize(body.size)
            },
            files: referenceFiles.map(cloneReferenceFile),
            outputFormat: normalizeOption(body.output_format, ["png", "jpeg", "webp"], "png"),
            prompt: prompt,
            provider: provider,
            providers: providerChain,
            telemetry: {
              requestedProviderIdRaw: String(body.provider || "").trim()
            }
          }
        });
      }
    }

    await Promise.all(preparedJobs.map((item) => saveImageJob(item.job)));

    res.status(202).json({
      group: group,
      photoCount: photoFileGroups.length,
      styleCount: groupStyles.length,
      submittedCount: preparedJobs.length,
      jobs: preparedJobs.map((item) => toPublicImageJob(item.job))
    });

    preparedJobs.forEach((item) => {
      runImageJob(item.runArgs).catch((error) => {
        console.error("Batch image job failed.", error);
      });
    });
  } catch (error) {
    if (error.message === "UNSUPPORTED_IMAGE_TYPE") {
      return res.status(400).json({ message: "Reference images only support JPG, PNG, or WebP." });
    }
    await Promise.all(preparedJobs.map(async (item) => {
      await deleteJobReferences(item.job);
      await rm(getImageJobPath(item.job.jobId), { force: true });
    }));
    invalidateImageJobsCache();
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "Failed to submit batch jobs." });
  } finally {
    if (allReferenceIds.length) {
      await deleteTemporaryReferences(allReferenceIds);
    }
  }
});

app.get("/api/public/clip-items", requireWebAccount, async (req, res) => {
  try {
    const experienceType = String(req.query.experience || "").trim();
    // 选图定制页需要同时展示卡夹图片和 24 小时内最近任务的成功图片。
    const includeRecent = ["1", "true"].includes(String(req.query.recent || "").toLowerCase());
    const recentCutoffAt = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const jobs = await listImageJobs();
    const items = jobs
      .filter(
        (job) =>
          job.visibility === "public" &&
          accountOwnsPublicRecord(req.webAccount, job) &&
          (job.isLiked || (
            includeRecent &&
            job.status === "succeeded" &&
            String(job.createdAt || "") >= recentCutoffAt
          )) &&
          (!experienceType || normalizePublicExperienceType(job.experienceType) === normalizePublicExperienceType(experienceType))
      )
      .sort((a, b) => String(b.likedAt || b.updatedAt || b.createdAt || "").localeCompare(String(a.likedAt || a.updatedAt || a.createdAt || "")))
       .map((job) => ({
        ...toPublicClipItem(job),
        originalRedeemed: commerceStore.isOriginalImageRedeemed(req.webAccount.id, job.jobId),
        originalDownloadAccess: commerceStore.canDownloadDrawOriginal(req.webAccount.id, job.jobId),
        originalDownloadAvailable: commerceStore.canDownloadDrawOriginal(req.webAccount.id, job.jobId)
       }));
    res.json({ items });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取卡夹失败，请稍后再试。" });
  }
});

app.post("/api/public/clip-items/:jobId/share", requireWebAccount, async (req, res, next) => {
  try {
    assertRegisteredAccount(req);
    const job = await readImageJob(req.params.jobId);
    assertCanDownloadClipOriginal(req, job);
    const referral = commerceStore.getOrCreateReferralLink(req.webAccount.id);
    const now = new Date().toISOString();
    const existingShare = normalizeDrawShare(job.share);
    const nextJob = await saveImageJob({
      ...job,
      share: {
        token: existingShare.enabled ? existingShare.token : createDrawShareToken(),
        enabled: true,
        createdAt: existingShare.enabled ? existingShare.createdAt || now : now,
        referralToken: existingShare.referralToken || String(referral.token || "")
      },
      updatedAt: now
    });
    const shareUrl = new URL(`/draw/share/${encodeURIComponent(nextJob.share.token)}`, getRequestOrigin(req)).toString();
    res.json({
      shareUrl,
      url: shareUrl,
      shareToken: nextJob.share.token,
      share: toPublicDrawShare(nextJob.share)
    });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/public/clip-items/:jobId/share", requireWebAccount, async (req, res, next) => {
  try {
    assertRegisteredAccount(req);
    const job = await readImageJob(req.params.jobId);
    assertCanDownloadClipOriginal(req, job);
    const nextJob = await saveImageJob({
      ...job,
      share: { token: "", enabled: false, createdAt: null, referralToken: "" },
      updatedAt: new Date().toISOString()
    });
    res.json({ share: toPublicDrawShare(nextJob.share) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/public/clip-items/:jobId/download-original", requireWebAccount, async (req, res) => {
  try {
    const job = await readImageJob(req.params.jobId);
    assertCanDownloadClipOriginal(req, job);
    assertRegisteredAccount(req);
    const file = await resolveJobImageFile(job);
    if (!file) throw createHttpError(404, "原图不存在。");
    const authorization = commerceStore.authorizeDrawOriginalDownload(req.webAccount.id, job.jobId, {
      recordUse: String(req.query?.preview || "") !== "1"
    });
    if (!authorization.allowed) {
      // 已提交定制但商家尚未确认收款时，明确提示等待商家确认。
      if (commerceStore.hasSubmittedDrawOrder(req.webAccount.id, job.jobId)) {
        throw createHttpError(403, "商家确认后可下载原图。", "商家确认后可下载原图。");
      }
      throw createHttpError(403, "提交定制后获得原图下载权限。", "提交定制后获得原图下载权限。");
    }
    // preview=1 仅用于长按保存的原图预览展示：只做权限校验，不记录下载流水。
    if (String(req.query?.preview || "") !== "1") {
      commerceStore.redeemOriginalImage({ accountId: req.webAccount.id, jobId: job.jobId });
    }
    await sendPublicClipOriginalImage(res, job, file);
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "下载原图失败，请稍后再试。" });
  }
});

async function listPublicStylePublicationsHandler(req, res) {
  try {
    const tag = String(req.query?.tag || "").trim();
    const publications = normalizeStylePublicationSortOrders(await listStylePublications());
    const items = publications
      .filter((item) => !tag || item.tags.includes(tag))
      .sort((left, right) => {
        const leftRank = getStylePublicationSort(left, tag) ?? Number.MAX_SAFE_INTEGER;
        const rightRank = getStylePublicationSort(right, tag) ?? Number.MAX_SAFE_INTEGER;
        if (leftRank !== rightRank) return leftRank - rightRank;
        return String(right.updatedAt || right.createdAt || "").localeCompare(String(left.updatedAt || left.createdAt || ""));
      })
      .map(toPublicStylePublication);
    res.json({ tags: STYLE_PUBLICATION_TAGS, items });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取风格发布失败。" });
  }
}

app.get("/api/style-publications", listPublicStylePublicationsHandler);

app.get("/api/admin/style-publications", requireAdmin, async (_req, res) => {
  try {
    const publications = await listStylePublications();
    res.json({ tags: STYLE_PUBLICATION_TAGS, items: publications.map(toAdminStylePublication) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取风格发布失败。" });
  }
});

app.patch("/api/admin/style-publications/:publicationId", requireAdmin, async (req, res) => {
  try {
    const publications = await listStylePublications();
    const index = publications.findIndex((item) => item.publicationId === req.params.publicationId);
    if (index === -1) return res.status(404).json({ message: "风格发布不存在。" });
    if (req.body?.sort !== undefined) {
      const { tag, position } = req.body.sort || {};
      const next = setStylePublicationSort(publications, req.params.publicationId, String(tag || ""), position);
      await saveStylePublications(next);
      return res.json({ publication: toAdminStylePublication(next[index]) });
    }
    publications[index] = { ...publications[index], tags: normalizeStylePublicationTags(req.body?.tags ?? req.body?.tag), updatedAt: new Date().toISOString() };
    const next = normalizeStylePublicationSortOrders(publications);
    await saveStylePublications(next);
    res.json({ publication: toAdminStylePublication(next[index]) });
  } catch (error) {
    console.error(error);
    res.status(400).json({ message: error.publicMessage || "更新风格发布失败。" });
  }
});

app.delete("/api/admin/style-publications/:publicationId", requireAdmin, async (req, res) => {
  try {
    if (!/^[a-f0-9]{32}$/i.test(String(req.params.publicationId || ""))) {
      return res.status(400).json({ message: "风格发布 ID 不合法。" });
    }
    const publications = await listStylePublications();
    const next = publications.filter((item) => item.publicationId !== req.params.publicationId);
    if (next.length === publications.length) return res.status(404).json({ message: "风格发布不存在。" });
    await saveStylePublications(normalizeStylePublicationSortOrders(next));
    await rm(path.join(stylePublicationRoot, req.params.publicationId), { recursive: true, force: true });
    res.status(204).end();
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "删除风格发布失败。" });
  }
});

app.get("/api/image-jobs", requireAdmin, async (req, res) => {
  try {
    const payload = await queryImageJobs(req.query || {});
    res.json(payload);
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "读取生图任务列表失败。" });
  }
});

app.get("/api/admin/draw-card-sessions", requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit || ADMIN_DRAW_CARD_SESSION_LIMIT), 1), ADMIN_DRAW_CARD_SESSION_LIMIT);
    const sessions = await listDrawCardSessions();
    const selectedSessions = sessions
      .sort((a, b) =>
        String(b.updatedAt || b.completedAt || b.createdAt || "").localeCompare(
          String(a.updatedAt || a.completedAt || a.createdAt || "")
        )
      )
      .slice(0, limit);

    const synchronizedSessions = await Promise.all(
      selectedSessions.map(async (session) => {
        if (["queued", "running"].includes(String(session.status || ""))) {
          return synchronizeDrawCardSession(session);
        }
        return normalizeDrawCardSession(session);
      })
    );

    const payload = await Promise.all(
      synchronizedSessions.map(async (session) => {
        const jobs = await Promise.all(session.items.map((item) => readImageJob(item.jobId)));
        const publicJobs = jobs.filter(Boolean).map(toPublicImageJob);
        return toPublicAdminDrawCardSession(session, publicJobs);
      })
    );

    res.json({ sessions: payload });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取公开玩法观测失败。" });
  }
});

app.post("/api/image-jobs/:jobId/cancel", requireAdmin, async (req, res) => {
  try {
    const job = await readImageJob(req.params.jobId);
    if (!job) return res.status(404).json({ message: "生图任务不存在。" });
    if (!["queued", "running"].includes(job.status)) {
      return res.status(409).json({ message: "只有排队中或生成中的任务可以停止。" });
    }

    queuedImageJobIds.delete(job.jobId);
    queuedImageJobRuns.delete(job.jobId);
    activeImageJobs.get(job.jobId)?.abortController?.abort();
    const now = new Date().toISOString();
    const nextJob = await saveImageJob({
      ...job,
      status: "cancelled",
      message: "任务已停止。",
      updatedAt: now,
      completedAt: now
    });
    res.json(toPublicImageJob(nextJob));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "停止生图任务失败。" });
  }
});

app.post("/api/image-jobs/:jobId/like", requireWebAccount, async (req, res) => {
  try {
    const job = await readImageJob(req.params.jobId);
    if (!job) return res.status(404).json({ message: "生图任务不存在。" });
    assertCanToggleLike(req, job);

    const now = new Date().toISOString();
    const nextJob = await saveImageJob({
      ...job,
      isLiked: true,
      likedAt: job.likedAt || now,
      updatedAt: now
    });
    res.json(toPublicImageJob(nextJob));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "标记喜欢失败，请稍后再试。" });
  }
});

app.post("/api/image-jobs/:jobId/unlike", requireWebAccount, async (req, res) => {
  try {
    const job = await readImageJob(req.params.jobId);
    if (!job) return res.status(404).json({ message: "生图任务不存在。" });
    assertCanToggleLike(req, job);

    const nextJob = await saveImageJob({
      ...job,
      isLiked: false,
      likedAt: null,
      updatedAt: new Date().toISOString()
    });
    res.json(toPublicImageJob(nextJob));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "移出卡夹失败，请稍后再试。" });
  }
});

app.get("/api/image-jobs/:jobId", requireAdmin, async (req, res) => {
  try {
    const job = await readImageJob(req.params.jobId);
    if (!job) return res.status(404).json({ message: "生图任务不存在。" });
    res.json(toPublicImageJob(job));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取生图任务失败。" });
  }
});

app.post("/api/image-jobs/:jobId/style-preview", requireAdmin, async (req, res) => {
  try {
    const [job, styles] = await Promise.all([readImageJob(req.params.jobId), readStyles()]);
    if (!job) return res.status(404).json({ message: "生图任务不存在。" });
    if (String(job.status || "") !== "succeeded" || !job.result?.imageUrl) {
      return res.status(409).json({ message: "只有已完成且有生成结果的任务可以替换效果图。" });
    }

    const matchedStyles = findStylesMatchingJobPrompt(styles, job.prompt);
    if (matchedStyles.length !== 1) {
      return res.status(409).json({ message: matchedStyles.length ? "匹配到多个同提示词风格，无法确定替换目标。" : "当前任务的提示词未匹配到图库风格。" });
    }

    const sourceFile = await resolveJobImageFile(job);
    if (!sourceFile) return res.status(404).json({ message: "任务原图不存在，无法替换效果图。" });

    const mimeType = mimeForExtension(path.extname(sourceFile).toLowerCase());
    if (!mimeType) return res.status(400).json({ message: "任务图片格式不受支持。" });

    const style = matchedStyles[0];
    await saveStyleExampleImage(style, await readFile(sourceFile), mimeType);
    await saveStyles(styles);

    const galleryImage = await getWebGalleryImage(style);
    res.json({
      style: {
        id: style.id,
        title: formatStyleName(style),
        subjectType: style.subjectType,
        galleryImage
      }
    });
  } catch (error) {
    if (error.message === "UNSUPPORTED_IMAGE_TYPE") {
      return res.status(400).json({ message: "任务图片格式不受支持。" });
    }
    console.error(error);
    return res.status(error.status || 500).json({ message: error.publicMessage || "替换风格效果图失败。" });
  }
});

app.post("/api/image-jobs/:jobId/style-publication", requireAdmin, async (req, res) => {
  try {
    const job = await readImageJob(req.params.jobId);
    if (!job) return res.status(404).json({ message: "生图任务不存在。" });
    if (String(job.status || "") !== "succeeded" || !job.result?.imageUrl) {
      return res.status(409).json({ message: "只有已完成且有生成结果的任务可以发布。" });
    }
    const styles = await readStyles();
    const matchedStyles = findStylesMatchingJobPrompt(styles, job.prompt);
    if (matchedStyles.length !== 1) {
      return res.status(409).json({ message: matchedStyles.length ? "匹配到多个同提示词风格，无法确定发布风格。" : "当前任务的提示词未匹配到图库风格。" });
    }
    const publication = await createStylePublicationFromJob(job, req.body?.tags, matchedStyles[0]);
    res.status(201).json({ publication: toAdminStylePublication(publication) });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "发布风格失败。" });
  }
});

app.post("/api/image-jobs/:jobId/style", requireAdmin, async (req, res) => {
  try {
    const job = await readImageJob(req.params.jobId);
    if (!job) return res.status(404).json({ message: "生图任务不存在。" });
    if (String(job.status || "") !== "succeeded" || !job.result?.imageUrl) {
      return res.status(409).json({ message: "只有已完成且有生成结果的任务可以创建新风格。" });
    }

    const sourceFile = await resolveJobImageFile(job);
    if (!sourceFile) return res.status(404).json({ message: "任务原图不存在，无法创建新风格。" });

    const mimeType = mimeForExtension(path.extname(sourceFile).toLowerCase());
    if (!mimeType) return res.status(400).json({ message: "任务图片格式不受支持。" });

    const title = normalizeStyleTitle(req.body?.title, "新风格");
    const styles = await readStyles();
    const now = new Date().toISOString();
    const styleId = `style_${Date.now()}`;
    const dir = path.join(previewRoot, styleId);
    await mkdir(dir, { recursive: true });

    const sourceBytes = await readFile(sourceFile);
    const imageUrl = await writeStyleCoverImage(styleId, dir, sourceBytes, mimeType);

    const style = {
      id: styleId,
      title,
      tags: ["新风格"],
      subjectType: "both",
      drawCardEnabled: true,
      drawCardWeight: DEFAULT_DRAW_CARD_WEIGHT,
      image: imageUrl,
      imageUpdatedAt: now,
      prompt: String(job.prompt || ""),
      useStyleImageAsReference: false
    };
    styles.unshift(style);
    await saveStyles(styles);
    res.status(201).json(style);
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "创建新风格失败。" });
  }
});

app.delete("/api/image-jobs/:jobId", requireAdmin, async (req, res) => {
  try {
    const job = await readImageJob(req.params.jobId);
    if (!job) return res.status(404).json({ message: "生图任务不存在。" });

    queuedImageJobIds.delete(job.jobId);
    queuedImageJobRuns.delete(job.jobId);
    activeImageJobs.get(job.jobId)?.abortController?.abort();
    await deleteImageJob(job);
    res.status(204).end();
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "删除生图任务失败。" });
  }
});

async function listRedemptionCodesHandler(_req, res) {
  try {
    const inviteCodes = await readInviteCodes();
    res.json({
      inviteCodes: inviteCodes
        .filter((invite) => invite.enabled !== false)
        .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
        .map(toPublicInviteCode)
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取兑换码失败。" });
  }
}

app.get("/api/admin/redemption-codes", requireAdmin, listRedemptionCodesHandler);
app.get("/api/admin/invite-codes", requireAdmin, listRedemptionCodesHandler);

async function createRedemptionCodesHandler(req, res) {
  try {
    const count = Math.min(Math.max(Number(req.body?.count || 1), 1), 20);
    const coinBonus = normalizeInviteBonus(req.body?.coinBonus, 5);
    const beanBonus = normalizeInviteBonus(req.body?.beanBonus, 10);
    const fridgeMagnetItemCount = normalizeRedemptionEntitlementCount(req.body?.fridgeMagnetItemCount);
    const bodyBookPrintCount = normalizeRedemptionEntitlementCount(req.body?.bodyBookPrintCount);
    const bodyBookCouponCents = Math.min(Math.max(Math.round(Number(req.body?.bodyBookCouponYuan || 0) * 100), 0), 99900);
    const originalDownloadAllowanceCount = normalizeRedemptionEntitlementCount(req.body?.originalDownloadAllowanceCount);
    const prefix = String(req.body?.prefix || "").trim().toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 8);
    // 兑换码可归属到某个商户，商户工作台按 storeOwnerAccountId 查询自己的兑换码。
    const storeOwnerAccountId = String(req.body?.storeOwnerAccountId || "").trim();
    let storeOwnerName = "";
    if (storeOwnerAccountId) {
      const owner = commerceStore.readAccount(storeOwnerAccountId);
      if (!owner?.isStoreOwner) throw createHttpError(400, "请选择有效的商户。");
      storeOwnerName = String(owner.storeName || "").trim() || getAccountDisplayName(owner);
    }
    const created = await createInviteCodes(count, prefix, coinBonus, beanBonus, fridgeMagnetItemCount, bodyBookPrintCount, originalDownloadAllowanceCount, bodyBookCouponCents, storeOwnerAccountId, storeOwnerName);
    res.status(201).json({ inviteCodes: created.map(toPublicInviteCode) });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || error.message || "创建兑换码失败。" });
  }
}

app.post("/api/admin/redemption-codes", requireAdmin, createRedemptionCodesHandler);
app.post("/api/admin/invite-codes", requireAdmin, createRedemptionCodesHandler);

async function updateRedemptionCodeHandler(req, res) {
  try {
    const updated = await updateInviteCode(req.params.id, {
      enabled: req.body?.enabled
    });
    if (!updated) return res.status(404).json({ message: "兑换码不存在。" });
    res.json({ inviteCode: toPublicInviteCode(updated) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "更新兑换码失败。" });
  }
}

app.patch("/api/admin/redemption-codes/:id", requireAdmin, updateRedemptionCodeHandler);
app.patch("/api/admin/invite-codes/:id", requireAdmin, updateRedemptionCodeHandler);

app.get("/api/admin/visitors", requireAdmin, async (_req, res) => {
  try {
    const visitors = await listVisitorStates();
    res.json({
      visitors: visitors
        .sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")))
        .map(toPublicAdminVisitor)
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取访客额度失败。" });
  }
});

app.get("/api/admin/visitor-records", requireAdmin, async (_req, res) => {
  try {
    const payload = await listAdminVisitRecords({
      ..._req.query
    });
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.json(payload);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取访问记录失败。" });
  }
});

app.get("/api/admin/merchants", requireAdmin, async (req, res) => {
  try {
    const page = Math.max(Number(req.query.page || 1), 1);
    const limit = Math.min(Math.max(Number(req.query.limit || 20), 1), MERCHANT_SEARCH_LIMIT);
    const search = String(req.query.search || "").trim().toLowerCase();
    const merchants = await merchantStore.listMerchants();
    const filteredMerchants = search
      ? merchants.filter((merchant) =>
          `${merchant.id} ${merchant.name} ${merchant.note}`.toLowerCase().includes(search)
        )
      : merchants;
    const total = filteredMerchants.length;
    const totalPages = total > 0 ? Math.ceil(total / limit) : 1;
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * limit;
    res.json({
      total,
      page: safePage,
      limit,
      merchants: filteredMerchants.slice(offset, offset + limit).map((merchant) => toPublicMerchant(req, merchant))
    });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || error.message || "读取商户列表失败。" });
  }
});

app.post("/api/admin/merchants", requireAdmin, async (req, res) => {
  try {
    const created = await merchantStore.createMerchant({
      id: req.body?.id,
      name: req.body?.name,
      status: MERCHANT_STATUS_VALUES.has(String(req.body?.status || "").trim()) ? req.body.status : "active",
      commissionRateBps: req.body?.commissionRateBps,
      note: req.body?.note
    });
    res.status(201).json({ merchant: toPublicMerchant(req, created) });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || error.message || "创建商户失败。" });
  }
});

app.patch("/api/admin/merchants/:merchantId", requireAdmin, async (req, res) => {
  try {
    const updated = await merchantStore.updateMerchant(req.params.merchantId, {
      name: req.body?.name,
      status: MERCHANT_STATUS_VALUES.has(String(req.body?.status || "").trim()) ? req.body.status : undefined,
      commissionRateBps: req.body?.commissionRateBps,
      note: req.body?.note
    });
    if (!updated) return res.status(404).json({ message: "商户不存在。" });
    res.json({ merchant: toPublicMerchant(req, updated) });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || error.message || "更新商户失败。" });
  }
});

app.delete("/api/admin/merchants/:merchantId", requireAdmin, async (req, res) => {
  try {
    const deleted = await merchantStore.deleteMerchant(req.params.merchantId);
    if (!deleted) return res.status(404).json({ message: "商户不存在。" });
    res.status(204).end();
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || error.message || "删除商户失败。" });
  }
});

app.get("/api/admin/merchant-commissions", requireAdmin, async (req, res) => {
  try {
    const merchantId = normalizeMerchantId(String(req.query.merchantId || ""));
    const startDate = String(req.query.startDate || "").trim();
    const endDate = String(req.query.endDate || "").trim();
    const merchants = await merchantStore.listMerchants();
    const merchantById = new Map(merchants.map((merchant) => [merchant.id, merchant]));
    const fallbackCommissionRateByMerchantId = Object.fromEntries(
      merchants.map((merchant) => [merchant.id, merchant.commissionRateBps])
    );
    const summary = orderStore.listMerchantCommissionSummary({
      merchantId,
      startDate,
      endDate,
      fallbackCommissionRateByMerchantId
    }).map((item) => {
      const merchant = merchantById.get(item.merchantId);
      return {
        merchantId: item.merchantId,
        merchantName: merchant?.name || item.merchantName || item.merchantId,
        merchantStatus: merchant?.status || "active",
        commissionRateBps: merchant?.commissionRateBps ?? 0,
        paidOrderCount: item.paidOrderCount,
        paidTotalCents: item.paidTotalCents,
        commissionAmountCents: item.commissionAmountCents,
        latestPaidAt: item.latestPaidAt,
        latestCreatedAt: item.latestCreatedAt
      };
    });
    res.json({ summary });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || error.message || "读取商户佣金汇总失败。" });
  }
});

async function deleteRedemptionCodeHandler(req, res) {
  try {
    const deleted = await disableInviteCode(req.params.id);
    if (!deleted) return res.status(404).json({ message: "兑换码不存在。" });
    res.status(204).end();
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "删除兑换码失败。" });
  }
}

app.delete("/api/admin/redemption-codes/:id", requireAdmin, deleteRedemptionCodeHandler);
app.delete("/api/admin/invite-codes/:id", requireAdmin, deleteRedemptionCodeHandler);

app.get("/api/admin/users", requireAdmin, async (req, res, next) => {
  try {
    const payload = await listAdminUserRecords({
      page: req.query?.page,
      limit: req.query?.limit,
      search: req.query?.search,
      status: req.query?.status,
      type: req.query?.type,
      lastLoginStart: req.query?.lastLoginStart,
      lastLoginEnd: req.query?.lastLoginEnd,
      registeredStart: req.query?.registeredStart,
      registeredEnd: req.query?.registeredEnd
    });
    res.json({ ...payload, users: payload.items.map(toPublicAdminUser) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/visitor-records/export", requireAdmin, async (req, res) => {
  try {
    const payload = await listAdminVisitRecords({ ...req.query, exportAll: true });
    const header = ["用户", "邮箱", "用户类型", "访问时间", "访问时长（秒）", "访问页面", "浏览器类型", "访问来源", "邀请用户", "邀请用户邮箱", "生成次数", "订单金额（元）"];
    const rows = payload.records.map((record) => [
      record.userName,
      record.userEmail,
      record.userType === "registered" ? "注册" : "访客",
      record.visitedAt,
      record.durationSeconds,
      record.page,
      record.browserType,
      record.sourceType === "share" ? "分享链接" : record.sourceType === "invite" ? "邀请链接" : "主动",
      record.sourceUserName,
      record.sourceUserEmail,
      record.generationCount,
      (Number(record.orderTotalCents || 0) / 100).toFixed(2)
    ]);
    const toCsvCell = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;
    const csv = `\uFEFF${[header, ...rows].map((row) => row.map(toCsvCell).join(",")).join("\r\n")}\r\n`;
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="visit-records-${getChinaVisitDateKey(new Date())}.csv"`);
    res.send(csv);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "导出访问记录失败。" });
  }
});

app.get("/api/admin/users/:id", requireAdmin, (req, res, next) => {
  try {
    const detail = commerceStore.readRegisteredUserDetail(req.params.id);
    if (!detail) throw createHttpError(404, "用户不存在。");
    res.json({
      user: toPublicAdminUser({ ...detail.account, visitorCount: detail.visitorCount, orderCount: detail.orderCount, paidTotalCents: detail.paidTotalCents }),
      ledger: detail.ledger.map(toPublicCreditLedger),
      beanLedger: detail.beanLedger.map(toPublicCreditLedger),
      downloadAllowanceAdjustments: commerceStore.listOriginalDownloadAllowanceAdjustments(detail.account.id, 100),
      orders: detail.orders
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/users/:id/export-details", requireAdmin, async (req, res, next) => {
  try {
    const detail = commerceStore.readRegisteredUserDetail(req.params.id);
    if (!detail) throw createHttpError(404, "用户不存在。");
    const accountId = detail.account.id;
    const rechargeOrders = commerceStore.listPaymentIntents(accountId, 500)
      .filter((intent) => ["coin_purchase", "bean_purchase"].includes(intent.kind))
      .map((intent) => {
        const quantity = intent.kind === "coin_purchase"
          ? Number(intent.metadata?.coinCount || intent.creditAmount || 0)
          : Number(intent.metadata?.beanCount || intent.creditAmount || 0);
        return [
          intent.kind === "coin_purchase" ? "购买币" : "购买豆豆",
          intent.createdAt, String(intent.metadata?.purchaseNo || intent.outTradeNo || intent.id), intent.status,
          quantity, Number(intent.amountCents || 0) / 100, intent.transactionId || ""
        ];
      });
    const workbookPath = await createXlsxWorkbookFile([
      { name: "币流水", rows: [["时间", "变动", "余额", "原因", "关联编号", "备注"], ...commerceStore.listCreditLedger(accountId, 500).map((entry) => [entry.createdAt, entry.delta, entry.balanceAfter, entry.reason, entry.referenceId, entry.note])] },
      { name: "豆豆流水", rows: [["时间", "变动", "余额", "原因", "关联编号", "备注"], ...commerceStore.listBeanLedger(accountId, 500).map((entry) => [entry.createdAt, entry.delta, entry.balanceAfter, entry.reason, entry.referenceId, entry.note])] },
      { name: "实体订单", rows: [["创建时间", "订单号", "类型", "支付状态", "履约状态", "数量", "订单金额（元）", "支付时间"], ...detail.orders.map((order) => [order.createdAt, order.orderNo, getExportPhysicalOrderTypeLabel(order), getExportPaymentStatusLabel(order.paymentStatus), getExportFulfillmentStatusLabel(order.fulfillmentStatus), order.itemCount, Number(order.totalCents || 0) / 100, order.paidAt || ""]) ] },
      { name: "充值订单", rows: [["类型", "创建时间", "充值单号", "状态", "数量", "金额（元）", "支付流水号"], ...rechargeOrders] },
      { name: "下载额度变化", rows: [["时间", "变动次数", "备注"], ...commerceStore.listOriginalDownloadAllowanceAdjustments(accountId, 500).map((entry) => [entry.createdAt, entry.delta, entry.note])] }
    ]);
    const filename = `user-details-${formatFilenameDate(new Date())}.xlsx`;
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    const cleanup = () => { void rm(workbookPath, { force: true }); };
    const stream = createReadStream(workbookPath);
    stream.on("error", (error) => {
      cleanup();
      if (!res.headersSent) next(error);
      else res.end();
    });
    res.on("close", cleanup);
    stream.pipe(res);
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/users/:id/clip-items", requireAdmin, async (req, res, next) => {
  try {
    const account = commerceStore.readAccount(req.params.id);
    if (account?.isRegistered) {
      const assets = await listAdminUserImageAssets({ accountId: account.id });
      return res.json({ user: toPublicAdminUser(account), ...assets });
    }
    const visitorId = String(req.params.id || "");
    const visitor = (await listVisitorStates()).map(normalizeVisitorState).find((item) => item.visitorId === visitorId);
    if (!visitor) throw createHttpError(404, "用户或访客不存在。");
    const assets = await listAdminUserImageAssets({ visitorId });
    res.json({
      user: { id: visitorId, recordType: "visitor", visitorId, username: `访客 ${visitorId.slice(0, 8)}`, email: "" },
      ...assets
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/users/:id/clip-items/:jobId/download-original", requireAdmin, async (req, res, next) => {
  try {
    const account = commerceStore.readAccount(req.params.id);
    const visitorId = String(req.params.id || "");
    const assets = account?.isRegistered
      ? await listAdminUserImageAssets({ accountId: account.id })
      : await listAdminUserImageAssets({ visitorId });
    const jobId = String(req.params.jobId || "");
    const asset = [...assets.clipItems, ...assets.bodyBookItems, ...assets.historyItems].find((item) => item.jobId === jobId);
    if (!asset) throw createHttpError(404, "图片资产不存在。");
    const job = await readImageJob(jobId);
    if (!job) throw createHttpError(404, "图片原图不存在。");
    await sendAdminJobImage(res, job, { asDownload: true });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/admin/users/:id", requireAdmin, async (req, res, next) => {
  try {
    const account = commerceStore.readAccount(req.params.id);
    if (!account?.isRegistered) throw createHttpError(404, "用户不存在。");
    const result = await permanentlyDeleteAdminUser(account);
    res.json({ deleted: true, ...result });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/admin/users/:id/status", requireAdmin, (req, res, next) => {
  try {
    const current = commerceStore.readAccount(req.params.id);
    if (!current?.isRegistered) throw createHttpError(404, "用户不存在。");
    const status = String(req.body?.status || "").trim();
    if (!new Set(["active", "disabled"]).has(status)) throw createHttpError(400, "用户状态无效。");
    const account = commerceStore.setAccountStatus(current.id, status);
    res.json({ user: toPublicAdminUser(account) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/users/:id/wallet", requireAdmin, (req, res, next) => {
  try {
    const account = commerceStore.readAccount(req.params.id);
    if (!account?.isRegistered) throw createHttpError(404, "用户不存在。");
    const delta = Math.trunc(Number(req.body?.delta || 0));
    const currency = String(req.body?.currency || "coin");
    const remark = String(req.body?.remark || "").trim().slice(0, 300);
    const isRechargeRefund = Boolean(req.body?.isRechargeRefund);
    if (!delta || !remark || !["coin", "bean", "download", "body_book_coupon"].includes(currency)) throw createHttpError(400, "请填写非零权益调整、权益类型和备注。");
    if (isRechargeRefund && (delta >= 0 || !["coin", "bean"].includes(currency))) throw createHttpError(400, "充值退款只能用于扣减币或豆豆。");
    const updatedAccount = isRechargeRefund
      ? commerceStore.refundRechargeBalance({
        accountId: account.id,
        currency,
        amount: Math.abs(delta),
        note: remark,
        referenceId: randomUUID()
      }).account
      : currency === "download"
        ? commerceStore.adjustOriginalDownloadAllowance({ accountId: account.id, delta, note: remark }).account
        : currency === "body_book_coupon"
          ? commerceStore.adjustBodyBookCoupon({ accountId: account.id, deltaCents: delta * 100, note: remark }).account
          : (currency === "bean" ? commerceStore.adjustBeans : commerceStore.adjustCredits)({
        accountId: account.id,
        delta,
        reason: "admin_adjustment",
        note: remark,
        referenceId: randomUUID()
      }).account;
    res.status(201).json({ user: toPublicAdminUser(updatedAccount), ledger: commerceStore.listCreditLedger(account.id, 100).map(toPublicCreditLedger), beanLedger: commerceStore.listBeanLedger(account.id, 100).map(toPublicCreditLedger) });
  } catch (error) {
    if (["INSUFFICIENT_CREDITS", "INSUFFICIENT_BEANS", "INSUFFICIENT_REDEMPTION_ENTITLEMENT", "INSUFFICIENT_BODY_BOOK_COUPON"].includes(error?.code)) return next(createHttpError(400, "扣减后的权益不能小于零。"));
    next(error);
  }
});

app.post("/api/admin/users/:id/download-allowance", requireAdmin, (req, res, next) => {
  try {
    const account = commerceStore.readAccount(req.params.id);
    if (!account?.isRegistered) throw createHttpError(404, "用户不存在。");
    const delta = Math.trunc(Number(req.body?.delta || 0));
    const remark = String(req.body?.remark || "").trim().slice(0, 300);
    if (!delta || !remark) throw createHttpError(400, "请填写非零下载额度调整和备注。");
    const result = commerceStore.adjustOriginalDownloadAllowance({ accountId: account.id, delta, note: remark });
    res.status(201).json({
      user: toPublicAdminUser(result.account),
      downloadAllowance: result.allowance,
      downloadAllowanceAdjustments: commerceStore.listOriginalDownloadAllowanceAdjustments(account.id, 100)
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/referrals/ledger", requireAdmin, (req, res, next) => {
  try {
    res.json(commerceStore.listAdminReferralLedger({
      page: req.query?.page,
      limit: req.query?.limit,
      search: req.query?.search,
      type: req.query?.type,
      status: req.query?.status,
      startDate: req.query?.startDate,
      endDate: req.query?.endDate,
      sortBy: req.query?.sortBy,
      sortDir: req.query?.sortDir
    }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/referrals/rankings", requireAdmin, (req, res, next) => {
  try {
    res.json(commerceStore.listAdminReferralRankings({
      page: req.query?.page,
      limit: req.query?.limit,
      search: req.query?.search,
      sortBy: req.query?.sortBy,
      sortDir: req.query?.sortDir
    }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/referrals/influencers", requireAdmin, (req, res, next) => {
  try {
    res.json({ influencers: commerceStore.listReferralInfluencers().map(toPublicAdminUser) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/referrals/influencers", requireAdmin, (req, res, next) => {
  try {
    const accountId = String(req.body?.accountId || "").trim();
    const account = commerceStore.setReferralInfluencer(accountId, true);
    if (!account) throw createHttpError(404, "仅可将已注册用户设为达人。");
    res.status(201).json({ influencer: toPublicAdminUser(account) });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/admin/referrals/influencers/:accountId", requireAdmin, (req, res, next) => {
  try {
    const account = commerceStore.setReferralInfluencer(req.params.accountId, false);
    if (!account) throw createHttpError(404, "达人用户不存在。");
    res.json({ influencer: toPublicAdminUser(account) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/store-owners", requireAdmin, async (req, res, next) => {
  try {
    // 商户列表经营数据：设备状态、任务数、币余额与累计购买金额。
    const accounts = commerceStore.listStoreOwners();
    const todayStart = getShanghaiDayStartIso();
    const storeOwners = [];
    for (const account of accounts) {
      const visitorIds = await listStoreOwnerVisitorIds(account.id);
      const stats = orderStore.summarizeTasksForVisitors({ visitorIds, todayStart });
      const storeDevice = printStore.findPrintDeviceByStoreOwner(account.id);
      const storeDeviceHealth = resolveDeviceHealth(storeDevice);
      storeOwners.push({
        ...toPublicAdminUser(account),
        merchantStats: {
          deviceStatus: storeDeviceHealth.healthy ? "在线" : "异常",
          todayTasks: stats.todayTasks,
          totalTasks: stats.totalTasks,
          coinBalance: Number(account.creditBalance || 0),
          totalCoinPurchaseCents: commerceStore.getPaidCoinPurchaseCents(account.id)
        },
        staff: commerceStore.listStoreStaff(account.id).map(toPublicAdminUser)
      });
    }
    res.json({ storeOwners });
  } catch (error) {
    next(error);
  }
});

// 供本地工具生成店家邀请码：只返回店名、微信与邀请短码，不含手机号等敏感信息。
app.get("/api/admin/store-owner-invites", requireAdmin, (_req, res, next) => {
  try {
    const storeOwners = commerceStore.listStoreOwners().map((account) => ({
      accountId: account.id,
      storeName: String(account.storeName || "").trim(),
      wechatId: String(account.storeWechatId || ""),
      inviteCode: commerceStore.getOrCreateReferralLink(account.id)?.token || ""
    }));
    res.json({ storeOwners });
  } catch (error) {
    next(error);
  }
});

function normalizeVideoWorkshopParams(input = {}) {
  const even = (value, fallback, min, max) => {
    let next = Math.trunc(Number(value));
    if (!Number.isFinite(next)) next = fallback;
    next = Math.max(min, Math.min(max, next));
    return next % 2 === 0 ? next : next + 1;
  };
  const numeric = (value, fallback, min, max) => {
    let next = Number(value);
    if (!Number.isFinite(next)) next = fallback;
    return Math.max(min, Math.min(max, next));
  };
  return {
    framesPer: even(input.framesPer, 24, 2, 240),
    endFrames: even(input.endFrames, 92, 2, 600),
    coverSeconds: Math.round(numeric(input.coverSeconds, 2, 0, 10) * 2) / 2,
    zoom: numeric(input.zoom, 0.04, 0, 0.3),
    width: even(input.width, 1080, 360, 2160),
    height: even(input.height, 1620, 360, 2160)
  };
}

app.post("/api/admin/video-workshop/jobs", requireAdmin, express.json({ limit: "8mb" }), async (req, res, next) => {
  try {
    const body = req.body || {};
    const rawJobs = Array.isArray(body.jobs) ? body.jobs : [];
    if (rawJobs.length !== 6) throw createHttpError(400, "请选择 6 个任务后再生成。");
    const jobIds = rawJobs.map((item) => String(item?.jobId || "").trim());
    if (jobIds.some((jobId) => !jobId) || new Set(jobIds).size !== 6) {
      throw createHttpError(400, "任务列表无效，请重新选择。");
    }

    const pairs = [];
    for (let index = 0; index < jobIds.length; index += 1) {
      const jobId = jobIds[index];
      const job = await readImageJob(jobId);
      if (!job) throw createHttpError(404, `任务 ${jobId} 不存在。`);
      if (String(job.status || "") !== "succeeded") throw createHttpError(400, `任务 ${jobId} 尚未完成。`);
      const resultFile = await resolveJobImageFile(job);
      if (!resultFile) throw createHttpError(400, `任务 ${jobId} 缺少转绘图。`);
      const references = Array.isArray(job.originalReferences)
        ? [...job.originalReferences].sort((left, right) => Number(left?.order || 0) - Number(right?.order || 0))
        : [];
      if (!references.length) throw createHttpError(400, `任务 ${jobId} 缺少参考图。`);
      let referenceIndex = Number(rawJobs[index]?.referenceIndex);
      if (!Number.isInteger(referenceIndex) || referenceIndex < 0 || referenceIndex >= references.length) {
        referenceIndex = references.length > 1 ? 1 : 0;
      }
      const referenceFile = getJobReferenceFilePath(jobId, references[referenceIndex].url);
      if (!(await fileExists(referenceFile))) throw createHttpError(400, `任务 ${jobId} 的参考图已不可用。`);
      pairs.push({ before: referenceFile, after: resultFile });
    }

    const params = normalizeVideoWorkshopParams(body.params);
    const match = String(body.endPagePng || "").match(/^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/);
    if (!match) throw createHttpError(400, "结尾页图片无效。");
    const endPageBuffer = Buffer.from(match[1].replace(/\s+/g, ""), "base64");
    if (!endPageBuffer.length) throw createHttpError(400, "结尾页图片为空。");
    if (endPageBuffer.length > 8 * 1024 * 1024) throw createHttpError(413, "结尾页图片过大。");
    const sharp = await loadSharpModule();
    if (!sharp) throw createHttpError(500, "服务器图片处理组件不可用。");
    const endPageMeta = await sharp(endPageBuffer).metadata().catch(() => null);
    if (!endPageMeta || endPageMeta.format !== "png") throw createHttpError(400, "结尾页必须是 PNG 图片。");
    if (endPageMeta.width !== params.width || endPageMeta.height !== params.height) {
      throw createHttpError(400, `结尾页尺寸必须为 ${params.width}×${params.height}。`);
    }

    const job = await videoWorkshop.createJob({
      pairs,
      params,
      endPageBuffer,
      bgm: body.bgm,
      jobIds,
      siteUrl: String(body.siteUrl || "").trim(),
      topText: String(body.topText || "").trim(),
      bottomText: String(body.bottomText || "").trim()
    });
    res.status(201).json({ job });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/video-workshop/jobs", requireAdmin, async (req, res, next) => {
  try {
    const limit = Math.max(1, Math.min(50, Number(req.query?.limit) || 20));
    const jobs = await videoWorkshop.listJobs();
    res.json({
      jobs: jobs.slice(0, limit).map((job) => (
        job.status === "succeeded" ? { ...job, downloadUrl: buildVideoDownloadPath(job) } : job
      ))
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/video-workshop/jobs/:jobId", requireAdmin, async (req, res, next) => {
  try {
    const job = await videoWorkshop.getJob(req.params.jobId);
    if (!job) throw createHttpError(404, "任务不存在。");
    res.json({ job });
  } catch (error) {
    next(error);
  }
});

// 微信内置浏览器不支持直接下载文件，生成可在系统浏览器打开的签名链接（7 天有效）。
function getVideoDownloadSecret() {
  return String(
    process.env.WECHAT_OAUTH_STATE_SECRET ||
    process.env.WECHAT_OAUTH_APP_SECRET ||
    "local-video-download-secret"
  );
}

function signVideoDownload(jobId, expiresAt) {
  return createHmac("sha256", getVideoDownloadSecret()).update(`${jobId}:${expiresAt}`).digest("base64url");
}

// 有效期锚定在任务完成时间，同一任务每次返回的链接保持一致，避免轮询时视频反复重载。
function buildVideoDownloadPath(job) {
  const issuedAt = Date.parse(job.finishedAt || job.createdAt || "") || Date.now();
  const expiresAt = issuedAt + 30 * 24 * 60 * 60 * 1000;
  return `/api/video-workshop/jobs/${encodeURIComponent(job.id)}/file?exp=${expiresAt}&sig=${signVideoDownload(job.id, expiresAt)}`;
}

function assertVideoDownloadSignature(req) {
  const expiresAt = Number(req.query?.exp || 0);
  const signature = String(req.query?.sig || "");
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now() || !signature) {
    throw createHttpError(403, "下载链接已失效，请回后台重新获取。");
  }
  const expected = Buffer.from(signVideoDownload(req.params.jobId, expiresAt));
  const provided = Buffer.from(signature);
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw createHttpError(403, "下载链接无效。");
  }
}

async function serveVideoJobFile(req, res, jobId, { attachment = false } = {}) {
  const job = await videoWorkshop.getJob(jobId);
  if (!job) throw createHttpError(404, "任务不存在。");
  if (job.status !== "succeeded") throw createHttpError(409, "任务尚未生成完成。");
  const filePath = path.join(videoWorkshop.jobDir(job.id), "output.mp4");
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) throw createHttpError(404, "成片文件不存在。");

  res.setHeader("Content-Type", "video/mp4");
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Disposition", `${attachment ? "attachment" : "inline"}; filename="petpaint-video-${job.id}.mp4"`);

  const rangeHeader = String(req.headers.range || "");
  if (!rangeHeader) {
    res.setHeader("Content-Length", info.size);
    createReadStream(filePath).pipe(res);
    return;
  }
  const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!rangeMatch) {
    res.status(416).setHeader("Content-Range", `bytes */${info.size}`);
    res.end();
    return;
  }
  const start = rangeMatch[1] ? Number(rangeMatch[1]) : 0;
  const end = rangeMatch[2] ? Math.min(Number(rangeMatch[2]), info.size - 1) : info.size - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= info.size) {
    res.status(416).setHeader("Content-Range", `bytes */${info.size}`);
    res.end();
    return;
  }
  res.status(206);
  res.setHeader("Content-Range", `bytes ${start}-${end}/${info.size}`);
  res.setHeader("Content-Length", end - start + 1);
  createReadStream(filePath, { start, end }).pipe(res);
}

app.get("/api/video-workshop/jobs/:jobId/file", async (req, res, next) => {
  try {
    assertVideoDownloadSignature(req);
    await serveVideoJobFile(req, res, req.params.jobId, { attachment: req.query?.download === "1" });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/video-workshop/jobs/:jobId/file", requireAdmin, async (req, res, next) => {
  try {
    await serveVideoJobFile(req, res, req.params.jobId, { attachment: req.query?.download === "1" });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/admin/video-workshop/jobs/:jobId", requireAdmin, async (req, res, next) => {
  try {
    await videoWorkshop.deleteJob(req.params.jobId);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/video-workshop/bgm", requireAdmin, async (_req, res, next) => {
  try {
    res.json(await videoWorkshop.listBgm());
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/video-workshop/bgm", requireAdmin, audioUpload.single("file"), async (req, res, next) => {
  try {
    const file = req.file;
    if (!file) throw createHttpError(400, "请选择音频文件。");
    const extension = path.extname(String(file.originalname || "")).toLowerCase();
    if (![".mp3", ".m4a", ".wav", ".aac"].includes(extension)) {
      throw createHttpError(400, "仅支持 mp3 / m4a / wav / aac 音频。");
    }
    const bgm = await videoWorkshop.saveBgm(file.buffer, file.originalname);
    res.status(201).json({ bgm });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/admin/video-workshop/bgm/:bgmId", requireAdmin, async (req, res, next) => {
  try {
    await videoWorkshop.deleteBgm(req.params.bgmId);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/video-workshop/template", requireAdmin, async (_req, res, next) => {
  try {
    res.json({ template: await videoWorkshop.getTemplateInfo() });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/video-workshop/template", requireAdmin, upload.single("file"), async (req, res, next) => {
  try {
    const file = req.file;
    if (!file) throw createHttpError(400, "请选择图片文件。");
    const mimeType = String(file.mimetype || "").toLowerCase();
    if (!["image/png", "image/jpeg", "image/webp"].includes(mimeType)) {
      throw createHttpError(400, "仅支持 PNG / JPEG / WebP 图片。");
    }
    const sharp = await loadSharpModule();
    try {
      await sharp(file.buffer).metadata();
    } catch (error) {
      throw createHttpError(400, "图片无法解析，请更换文件。");
    }
    const template = await videoWorkshop.saveTemplate(file.buffer, {
      originalName: file.originalname,
      mimeType
    });
    res.status(201).json({ template });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/admin/video-workshop/template", requireAdmin, async (_req, res, next) => {
  try {
    await videoWorkshop.deleteTemplate();
    res.json({ ok: true, template: await videoWorkshop.getTemplateInfo() });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/video-workshop/template/file", requireAdmin, async (_req, res, next) => {
  try {
    const template = await videoWorkshop.getTemplateFile();
    if (!template) throw createHttpError(404, "缺少结尾页封面模板图。");
    res.type(template.mimeType || "image/png");
    res.setHeader("Cache-Control", "no-store");
    createReadStream(template.path).pipe(res);
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/store-owners", requireAdmin, (req, res, next) => {
  try {
    const accountId = String(req.body?.accountId || "").trim();
    const wechatId = String(req.body?.wechatId || "").trim();
    const storeName = String(req.body?.storeName || "").trim();
    if (storeName && storeName.length > 30) throw createHttpError(400, "店名最多 30 个字。");
    const account = commerceStore.setStoreOwner(accountId, true, wechatId, storeName);
    if (!account) throw createHttpError(404, "仅可将已注册用户设为小画店家。");
    res.status(201).json({ storeOwner: toPublicAdminUser(account) });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/admin/store-owners/:accountId", requireAdmin, async (req, res, next) => {
  try {
    const accountId = String(req.params.accountId || "").trim();
    const wechatId = String(req.body?.wechatId || "").trim();
    const hasStoreName = req.body?.storeName !== undefined && req.body?.storeName !== null;
    const storeName = hasStoreName ? String(req.body?.storeName || "").trim() : "";
    if (!wechatId && !hasStoreName) throw createHttpError(400, "没有需要更新的内容。");
    let account = commerceStore.readAccount(accountId);
    if (!account?.isStoreOwner) throw createHttpError(404, "小画店家不存在。");
    if (wechatId) {
      account = commerceStore.updateStoreOwnerWechat(accountId, wechatId);
      if (!account) throw createHttpError(404, "小画店家不存在。");
    }
    if (hasStoreName) {
      if (!storeName || storeName.length > 30) throw createHttpError(400, "店名需为 1 到 30 个字。");
      account = commerceStore.updateStoreOwnerName(accountId, storeName);
      if (!account) throw createHttpError(404, "小画店家不存在。");
    }
    res.json({ storeOwner: toPublicAdminUser(account) });
  } catch (error) {
    next(error);
  }
});

function normalizeMerchantPhoneInput(value) {
  const phone = String(value || "").trim();
  if (phone && !/^1[3-9]\d{9}$/.test(phone)) throw createHttpError(400, "请填写正确的 11 位手机号。");
  return phone;
}

function resolveStoreOnsiteUnitPriceCents(settings, fallbackCents) {
  const value = Math.round(Number(settings?.onsiteUnitPriceCents));
  if (Number.isFinite(value) && value > 0) return value;
  return normalizeMoneyCents(fallbackCents, DEFAULT_ONSITE_UNIT_PRICE_CENTS);
}

// 到店自取收款方式按店家配置，未配置时回落到全局默认值。
function resolveStoreOnsitePaymentMode(settings, fallbackMode) {
  const value = String(settings?.onsitePaymentMode || "").trim();
  if (ONSITE_PAYMENT_MODE_VALUES.has(value)) return value;
  return normalizeOnsitePaymentMode(fallbackMode);
}

async function resolveStoreOwnerLogoUrl(accountId, settings) {
  const filePath = path.join(merchantLogoPublicRoot, `${String(accountId || "")}.png`);
  if (!(await fileExists(filePath))) return "";
  const version = String(settings?.logoUpdatedAt || settings?.updatedAt || "");
  return `/merchant-logos/${accountId}.png${version ? `?v=${encodeURIComponent(version)}` : ""}`;
}

// 商户信息维护：店名、店家微信、通知手机号、冰箱贴单价（顾客支付）、确认打印扣币。
app.get("/api/admin/store-owners/:accountId/profile", requireAdmin, async (req, res, next) => {
  try {
    const account = commerceStore.readAccount(String(req.params.accountId || "").trim());
    if (!account?.isStoreOwner) throw createHttpError(404, "小画店家不存在。");
    const settingsMap = await readMerchantSettingsMap();
    const settings = settingsMap[account.id] || {};
    const logoUrl = await resolveStoreOwnerLogoUrl(account.id, settings);
    const globalSettings = await readAppSettings();
    const globalOnsiteUnitPriceCents = globalSettings.onsiteUnitPriceCents;
    const device = printStore.findPrintDeviceByStoreOwner(account.id);
    const staff = commerceStore.listStoreStaff(account.id).map((staffAccount) => {
      const staffSettings = settingsMap[staffAccount.id] || {};
      return {
        ...toPublicAdminUser(staffAccount),
        phone: String(staffSettings.phone || ""),
        notifyEnabled: staffSettings.notifyEnabled !== false
      };
    });
    res.json({
      profile: {
        accountId: account.id,
        storeName: account.storeName || "",
        wechatId: account.storeWechatId || "",
        phone: String(settings.phone || ""),
        onsiteUnitPriceCents: resolveStoreOnsiteUnitPriceCents(settings, globalOnsiteUnitPriceCents),
        onsitePaymentMode: resolveStoreOnsitePaymentMode(settings, globalSettings.onsitePaymentMode),
        confirmPrintCoinCostPerImage: resolveMerchantConfirmPrintCoinCost(settings),
        printServiceEnabled: resolveMerchantPrintServiceEnabled(settings),
        logoUrl,
        logoEnabled: settings.logoEnabled === true
      },
      staff,
      device: device
        ? { ...device, token: printStore.readPrintDeviceToken(device.deviceId), healthy: resolveDeviceHealth(device).healthy }
        : null,
      globalOnsiteUnitPriceCents
    });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/admin/store-owners/:accountId/profile", requireAdmin, async (req, res, next) => {
  try {
    const accountId = String(req.params.accountId || "").trim();
    let account = commerceStore.readAccount(accountId);
    if (!account?.isStoreOwner) throw createHttpError(404, "小画店家不存在。");
    const storeName = String(req.body?.storeName || "").trim();
    if (!storeName || storeName.length > 30) throw createHttpError(400, "店名需为 1 到 30 个字。");
    const wechatId = String(req.body?.wechatId || "").trim().slice(0, 64);
    if (!wechatId) throw createHttpError(400, "店家微信号不能为空，顾客扫码锁定店家时依赖该微信号。");
    const phone = normalizeMerchantPhoneInput(req.body?.phone);
    const onsiteUnitPriceCents = Math.round(Number(req.body?.onsiteUnitPriceCents));
    if (!Number.isFinite(onsiteUnitPriceCents) || onsiteUnitPriceCents < 1 || onsiteUnitPriceCents > 100000) {
      throw createHttpError(400, "冰箱贴单价需在 0.01 元到 1000 元之间。");
    }
    const onsitePaymentMode = String(req.body?.onsitePaymentMode || "").trim();
    if (!ONSITE_PAYMENT_MODE_VALUES.has(onsitePaymentMode)) {
      throw createHttpError(400, "请选择到店自取收款方式。");
    }
    const settingsMap = await readMerchantSettingsMap();
    const confirmPrintCoinCostPerImage = req.body?.confirmPrintCoinCostPerImage !== undefined
      ? Math.trunc(Number(req.body.confirmPrintCoinCostPerImage))
      : resolveMerchantConfirmPrintCoinCost(settingsMap[accountId]);
    if (!Number.isFinite(confirmPrintCoinCostPerImage) || confirmPrintCoinCostPerImage < 0 || confirmPrintCoinCostPerImage > 1000) {
      throw createHttpError(400, "确认收款每张图扣币数需为 0 到 1000 的整数。");
    }
    const printServiceEnabled = req.body?.printServiceEnabled !== undefined
      ? req.body.printServiceEnabled === true || req.body.printServiceEnabled === "true"
      : resolveMerchantPrintServiceEnabled(settingsMap[accountId]);
    account = commerceStore.updateStoreOwnerName(accountId, storeName);
    account = commerceStore.updateStoreOwnerWechat(accountId, wechatId);
    const hasLogoEnabled = req.body?.logoEnabled !== undefined && req.body?.logoEnabled !== null;
    const logoEnabled = hasLogoEnabled ? req.body.logoEnabled === true : settingsMap[accountId]?.logoEnabled === true;
    settingsMap[accountId] = {
      ...(settingsMap[accountId] || {}),
      phone,
      onsiteUnitPriceCents,
      onsitePaymentMode,
      confirmPrintCoinCostPerImage,
      printServiceEnabled,
      logoEnabled,
      updatedAt: new Date().toISOString()
    };
    await writeMerchantSettingsMap(settingsMap);
    const logoUrl = await resolveStoreOwnerLogoUrl(accountId, settingsMap[accountId]);
    res.json({ profile: { accountId, storeName, wechatId, phone, onsiteUnitPriceCents, onsitePaymentMode, confirmPrintCoinCostPerImage, printServiceEnabled, logoUrl, logoEnabled } });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/store-owners/:accountId/logo", requireAdmin, upload.single("logo"), async (req, res, next) => {
  try {
    const accountId = String(req.params.accountId || "").trim();
    const account = commerceStore.readAccount(accountId);
    if (!account?.isStoreOwner) throw createHttpError(404, "小画店家不存在。");
    if (!req.file) throw createHttpError(400, "请选择商户 Logo 图片。");
    const allowedLogoTypes = new Set(["image/png", "image/webp"]);
    if (!allowedLogoTypes.has(String(req.file.mimetype || ""))) {
      throw createHttpError(400, "商户 Logo 仅支持透明背景的 PNG 或 WebP 图片。");
    }
    if (Number(req.file.size || 0) > 2 * 1024 * 1024) {
      throw createHttpError(400, "商户 Logo 请控制在 2MB 以内。");
    }
    const sharp = await loadSharpModule();
    if (!sharp) throw createHttpError(503, "图片处理服务暂不可用，请稍后再试。");
    const metadata = await sharp(req.file.buffer, { animated: false }).metadata();
    if (!metadata?.hasAlpha) {
      throw createHttpError(400, "请上传透明背景的 PNG/WebP Logo。");
    }
    const logoBuffer = await sharp(req.file.buffer, { animated: false })
      .rotate()
      .resize({ width: 512, height: 512, fit: "inside", withoutEnlargement: true })
      .png()
      .toBuffer();
    await mkdir(merchantLogoPublicRoot, { recursive: true });
    await writeFile(path.join(merchantLogoPublicRoot, `${account.id}.png`), logoBuffer);
    const settingsMap = await readMerchantSettingsMap();
    const previousSettings = settingsMap[account.id] || {};
    const logoUpdatedAt = new Date().toISOString();
    const logoEnabled = previousSettings.logoEnabled === undefined ? true : previousSettings.logoEnabled === true;
    settingsMap[account.id] = {
      ...previousSettings,
      logoEnabled,
      logoUpdatedAt,
      updatedAt: logoUpdatedAt
    };
    await writeMerchantSettingsMap(settingsMap);
    res.json({
      logoUrl: await resolveStoreOwnerLogoUrl(account.id, settingsMap[account.id]),
      logoEnabled,
      logoUpdatedAt
    });
  } catch (error) {
    next(error);
  }
});

// 店员通知设置：手机号 + 是否接收通知，按店员账号存储在商户设置里。
app.patch("/api/admin/store-owners/:accountId/staff/:staffAccountId", requireAdmin, async (req, res, next) => {
  try {
    const owner = commerceStore.readAccount(String(req.params.accountId || "").trim());
    if (!owner?.isStoreOwner) throw createHttpError(404, "小画店家不存在。");
    const staffAccountId = String(req.params.staffAccountId || "").trim();
    const bound = commerceStore.listStoreStaff(owner.id).some((item) => item.id === staffAccountId);
    if (!bound) throw createHttpError(404, "该店员未绑定到此店家。");
    const phone = normalizeMerchantPhoneInput(req.body?.phone);
    const notifyEnabled = req.body?.notifyEnabled !== false;
    const settingsMap = await readMerchantSettingsMap();
    settingsMap[staffAccountId] = {
      ...(settingsMap[staffAccountId] || {}),
      phone,
      notifyEnabled,
      updatedAt: new Date().toISOString()
    };
    await writeMerchantSettingsMap(settingsMap);
    res.json({ phone, notifyEnabled });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/admin/print-devices/:deviceId", requireAdmin, (req, res, next) => {
  try {
    const deviceId = String(req.params.deviceId || "").trim();
    let device = printStore.readPrintDevice(deviceId);
    if (!device) throw createHttpError(404, "打印设备不存在。");

    if (Object.prototype.hasOwnProperty.call(req.body || {}, "storeOwnerAccountId")) {
      const rawOwner = req.body?.storeOwnerAccountId;
      const nextOwner = rawOwner == null || rawOwner === "" ? null : String(rawOwner).trim();
      if (nextOwner && device.storeOwnerAccountId != null && String(device.storeOwnerAccountId) !== nextOwner) {
        throw createHttpError(409, "该设备已绑定其他商户，请先解绑。");
      }
      if (nextOwner) {
        const account = commerceStore.readAccount(nextOwner);
        if (!account?.isStoreOwner) throw createHttpError(404, "小画店家不存在。");
      }
      device = printStore.bindPrintDevice(deviceId, nextOwner) || device;
    }

    if (Object.prototype.hasOwnProperty.call(req.body || {}, "label")
      || Object.prototype.hasOwnProperty.call(req.body || {}, "printerName")) {
      device = printStore.updatePrintDevice(deviceId, {
        label: String(req.body?.label ?? device.label ?? ""),
        printerName: String(req.body?.printerName ?? device.printerName ?? "cp1500")
      }) || device;
    }

    res.json({ device });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/print-devices/:deviceId/print-config", requireAdmin, (req, res, next) => {
  try {
    const device = printStore.readPrintDevice(req.params.deviceId);
    if (!device) throw createHttpError(404, "打印设备不存在。");
    res.json({
      config: device.printConfig || DEFAULT_PRINT_CONFIG,
      rev: device.printConfigRev,
      appliedRev: device.printConfigAppliedRev,
      updatedAt: device.printConfigUpdatedAt,
      serverSheetEnabled: isServerSheetEnabled()
    });
  } catch (error) {
    next(error);
  }
});

app.put("/api/admin/print-devices/:deviceId/print-config", requireAdmin, (req, res, next) => {
  try {
    const device = printStore.readPrintDevice(req.params.deviceId);
    if (!device) throw createHttpError(404, "打印设备不存在。");
    let config;
    try {
      config = normalizePrintConfig(req.body?.config ?? req.body);
    } catch (error) {
      throw createHttpError(400, error?.message || "打印参数不合法。");
    }
    const updated = printStore.updatePrintConfig(device.deviceId, config);
    res.json({
      ok: true,
      config: updated.printConfig,
      rev: updated.printConfigRev,
      appliedRev: updated.printConfigAppliedRev,
      updatedAt: updated.printConfigUpdatedAt
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/print-presets", requireAdmin, (req, res, next) => {
  try {
    res.json({ presets: printStore.listPrintPresets() });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/print-presets", requireAdmin, (req, res, next) => {
  try {
    const name = String(req.body?.name || "").trim();
    if (!name) throw createHttpError(400, "请填写预设名称。");
    if (name.length > 40) throw createHttpError(400, "预设名称最长 40 个字符。");
    if (printStore.listPrintPresets().some((preset) => preset.name.toLowerCase() === name.toLowerCase())) {
      throw createHttpError(409, "预设名称已存在。");
    }
    let config;
    try {
      config = normalizePresetConfig(req.body?.config ?? req.body);
    } catch (error) {
      throw createHttpError(400, error?.message || "打印参数不合法。");
    }
    const preset = printStore.createPrintPreset(name, config);
    res.status(201).json({ preset });
  } catch (error) {
    next(error);
  }
});

app.put("/api/admin/print-presets/:presetId", requireAdmin, (req, res, next) => {
  try {
    const preset = printStore.readPrintPreset(req.params.presetId);
    if (!preset) throw createHttpError(404, "打印预设不存在。");
    const name = req.body?.name === undefined ? preset.name : String(req.body.name || "").trim();
    if (!name) throw createHttpError(400, "请填写预设名称。");
    if (name.length > 40) throw createHttpError(400, "预设名称最长 40 个字符。");
    if (printStore.listPrintPresets().some((item) => item.id !== preset.id && item.name.toLowerCase() === name.toLowerCase())) {
      throw createHttpError(409, "预设名称已存在。");
    }
    let config;
    if (req.body?.config !== undefined) {
      try {
        config = normalizePresetConfig(req.body.config);
      } catch (error) {
        throw createHttpError(400, error?.message || "打印参数不合法。");
      }
    }
    res.json({ preset: printStore.updatePrintPreset(preset.id, { name, config }) });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/admin/print-presets/:presetId", requireAdmin, (req, res, next) => {
  try {
    if (!printStore.deletePrintPreset(req.params.presetId)) throw createHttpError(404, "打印预设不存在。");
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/print-devices/:deviceId/print-preview", requireAdmin, async (req, res, next) => {
  try {
    const device = printStore.readPrintDevice(req.params.deviceId);
    if (!device) throw createHttpError(404, "打印设备不存在。");
    let color;
    try {
      color = normalizePrintColor(req.body?.color);
    } catch (error) {
      throw createHttpError(400, error?.message || "色彩参数不合法。");
    }
    const sharp = await loadSharpModule();
    if (!sharp) throw createHttpError(500, "服务器未安装图像处理组件。");
    const samplePath = path.join(rootDir, "public", "product", "acrylic-magnet", "magnet-in-hand.png");
    const base = sharp(samplePath, { limitInputPixels: 40_000_000, animated: false })
      .rotate()
      .flatten({ background: "#ffffff" })
      .toColourspace("srgb")
      .resize({ width: 720, withoutEnlargement: true });
    const encode = (pipeline) => pipeline.jpeg({ quality: 88 }).toBuffer();
    const [original, processed] = await Promise.all([
      encode(base.clone()),
      encode(applyPrintColor(base.clone(), color))
    ]);
    res.json({
      original: `data:image/jpeg;base64,${original.toString("base64")}`,
      processed: `data:image/jpeg;base64,${processed.toString("base64")}`
    });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/admin/print-devices/:deviceId", requireAdmin, (req, res, next) => {
  try {
    const device = printStore.readPrintDevice(req.params.deviceId);
    if (!device) throw createHttpError(404, "打印设备不存在。");
    if (device.storeOwnerAccountId != null) {
      throw createHttpError(400, "该设备已绑定商户，请先解绑，不能直接删除。");
    }
    if (device.lastSeenAt) {
      throw createHttpError(400, "该设备已有上线记录，不能删除，请保留在库存中。");
    }
    const removed = printStore.deletePrintDevice(device.deviceId);
    if (!removed) throw createHttpError(404, "打印设备不存在。");
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.get("/api/public/store-owner/device-status", async (req, res, next) => {
  try {
    const visitor = await getVisitorState(req);
    const storeOwner = getActiveVisitorStoreOwner(visitor);
    if (!storeOwner?.storeOwnerAccountId) {
      return res.json({ healthy: false, code: "no_store", message: "未识别店家", printerState: null, lastSeenAt: null, onsiteUnitPriceCents: null, onsitePaymentMode: null });
    }
    const device = printStore.findPrintDeviceByStoreOwner(storeOwner.storeOwnerAccountId);
    const health = resolveDeviceHealth(device);
    const globalSettings = await readAppSettings();
    const storeSettings = (await readMerchantSettingsMap())[storeOwner.storeOwnerAccountId];
    res.json({
      healthy: health.healthy,
      code: health.code,
      message: health.message,
      printerState: device?.printerState || null,
      lastSeenAt: device?.lastSeenAt || null,
      onsiteUnitPriceCents: resolveStoreOnsiteUnitPriceCents(storeSettings, globalSettings.onsiteUnitPriceCents),
      onsitePaymentMode: resolveStoreOnsitePaymentMode(storeSettings, globalSettings.onsitePaymentMode)
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/print-agent/heartbeat", requirePrintDevice, async (req, res, next) => {
  try {
    // 老版本 agent 不上报 printConfigRev，此时传 -1 表示“未上报”，避免把已应用版本重置为 0。
    const hasPrintConfigRev = Object.prototype.hasOwnProperty.call(req.body || {}, "printConfigRev");
    const reportedPrintConfigRev = Math.max(0, Math.trunc(Number(req.body?.printConfigRev) || 0));
    const device = printStore.touchPrintDevice(req.printDevice.deviceId, {
      printerState: String(req.body?.printerState || "unknown"),
      reasons: Array.isArray(req.body?.reasons) ? req.body.reasons : [],
      hardwareModel: String(req.body?.hardwareModel || req.body?.model || ""),
      firmwareVersion: String(req.body?.firmwareVersion || req.body?.version || ""),
      agentVersion: String(req.body?.agentVersion || ""),
      agentReleaseId: String(req.body?.agentReleaseId || ""),
      agentPreviousVersion: String(req.body?.agentPreviousVersion || ""),
      agentPreviousReleaseId: String(req.body?.agentPreviousReleaseId || ""),
      supportedLayoutModes: req.body?.supportedLayoutModes,
      printConfigAppliedRev: hasPrintConfigRev ? reportedPrintConfigRev : -1
    });
    printStore.confirmAgentUpdateFromHeartbeat(device.deviceId, {
      agentVersion: String(req.body?.agentVersion || ""),
      agentReleaseId: String(req.body?.agentReleaseId || "")
    });
    markPrintDeviceSeen(device.deviceId);
    handlePrintDeviceReasons(device, device.reasons);
    // 只在设备上报的版本落后时才下发，避免每 8 秒重复传输同一份参数。
    const printConfig = Number(device.printConfigRev || 0) > reportedPrintConfigRev
      ? { rev: Number(device.printConfigRev || 0), config: device.printConfig || DEFAULT_PRINT_CONFIG }
      : null;
    // 当前生效的 CUPS 队列（含商户预设）随心跳下发，盒子据此上报对应打印机的状态。
    const effectiveConfig = await resolveMerchantDevicePrintConfig(device);
    res.json({
      ok: true,
      deviceId: device.deviceId,
      printerName: effectiveConfig.printer_name || "",
      pendingJobs: printStore.countPendingJobs(device.deviceId),
      update: printStore.takeAgentUpdate(device.deviceId),
      printConfig
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/print-agent/updates/:releaseId/file", requirePrintDevice, (req, res, next) => {
  try {
    const release = agentUpdates.getRelease(req.params.releaseId);
    if (!release) throw createHttpError(404, "更新包不存在。");
    const device = printStore.readPrintDevice(req.printDevice.deviceId);
    if (!device || device.agentUpdateState !== "pending" || device.agentUpdateTargetReleaseId !== release.releaseId) {
      throw createHttpError(403, "当前设备没有这个更新任务。");
    }
    const file = agentUpdates.readReleaseFile(release.releaseId);
    if (!file) throw createHttpError(404, "更新包文件已丢失。");
    res.sendFile(file.filePath);
  } catch (error) {
    next(error);
  }
});

app.post("/api/print-agent/updates/result", requirePrintDevice, (req, res, next) => {
  try {
    const state = String(req.body?.state || "").trim();
    if (!["applied", "failed", "succeeded"].includes(state)) throw createHttpError(400, "状态不合法。");
    printStore.recordAgentUpdateResult(req.printDevice.deviceId, {
      state,
      kind: String(req.body?.kind || "").trim(),
      releaseId: String(req.body?.releaseId || "").trim(),
      version: String(req.body?.version || "").trim(),
      error: String(req.body?.error || "").trim()
    });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/agent-releases", requireAdmin, async (req, res, next) => {
  try {
    const release = await agentUpdates.createRelease({ note: String(req.body?.note || "").trim() });
    res.status(201).json({ ok: true, release });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/agent-releases", requireAdmin, (req, res, next) => {
  try {
    res.json({ releases: printStore.listAgentReleases(20) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/agent-updates/push", requireAdmin, (req, res, next) => {
  try {
    const deviceIds = Array.isArray(req.body?.deviceIds) ? req.body.deviceIds.map(String) : [];
    const result = agentUpdates.queueUpdate({
      deviceIds,
      all: Boolean(req.body?.all),
      releaseId: String(req.body?.releaseId || "").trim()
    });
    res.json({ ok: true, ...result });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/agent-updates/rollback", requireAdmin, (req, res, next) => {
  try {
    const deviceIds = Array.isArray(req.body?.deviceIds) ? req.body.deviceIds.map(String) : [];
    res.json({ ok: true, ...agentUpdates.queueRollback({ deviceIds }) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/print-agent/jobs/next", requirePrintDevice, async (req, res, next) => {
  try {
    const requestedModes = String(req.query?.layoutModes || "2up")
      .split(",")
      .map((mode) => mode.trim())
      .filter(Boolean);
    const deviceModes = req.printDevice.supportedLayoutModes || [];
    // 服务端整页只在开关打开、盒子明确支持时启用；否则回落到盒子的旧排版链路。
    const serverSheet = isServerSheetEnabled()
      && requestedModes.includes(SERVER_SHEET_MODE)
      && deviceModes.includes(SERVER_SHEET_MODE);
    const modes = requestedModes.filter((mode) => mode === "2up" || deviceModes.includes(mode));
    if (serverSheet && !modes.includes("2up")) modes.push("2up");
    const job = printStore.claimNextJob(req.printDevice.deviceId, modes);
    if (!job) return res.json({ job: null });

    if (serverSheet && (job.layoutMode === "2up" || job.layoutMode === CUSTOM_LAYOUT_MODE)) {
      const { config, printSizeProblem } = await resolveJobPrintConfig(req.printDevice, job);
      if (printSizeProblem) {
        // 商户改了目标尺寸或设备可打印区后，已排队的任务可能放不下，直接标记失败让店家处理。
        printStore.finishPrintJob(job.id, "failed", printSizeProblem);
        return res.json({ job: null });
      }
      const pageCount = job.layoutMode === CUSTOM_LAYOUT_MODE
        ? 1
        : Math.ceil(job.imageUrls.length / layoutCapacity(config.profile).capacity);
      return res.json({
        job: {
          jobId: job.id,
          orderNo: job.orderId,
          layoutMode: job.layoutMode,
          sheetMode: SERVER_SHEET_MODE,
          // 预设携带的 CUPS 队列与参数：盒子按任务切换打印机，无需重启。
          printerName: config.printer_name || "",
          lpOptions: Array.isArray(config.lp_options) ? config.lp_options : [],
          printTimeoutSeconds: Number(config.print_timeout_seconds) || 0,
          copies: job.copies,
          completedCopies: job.completedCopies,
          attempt: job.attempt,
          files: Array.from({ length: pageCount }, (_, index) => ({
            name: `${job.id}-page-${index + 1}`,
            downloadUrl: `/api/print-agent/jobs/${job.id}/sheets/${index}`
          }))
        }
      });
    }

    res.json({
      job: {
        jobId: job.id,
        orderNo: job.orderId,
        layoutMode: job.layoutMode,
        copies: job.copies,
        completedCopies: job.completedCopies,
        attempt: job.attempt,
        files: job.imageUrls.map((url, index) => ({
          name: `${job.id}-${index}`,
          downloadUrl: `/api/print-agent/jobs/${job.id}/files/${index}`
        }))
      }
    });
  } catch (error) {
    next(error);
  }
});

// 服务端整页：按页输出已排版、调色、辅助线、校准补偿和锐化后的可打印 JPEG。
app.get("/api/print-agent/jobs/:jobId/sheets/:pageIndex", requirePrintDevice, async (req, res, next) => {
  try {
    const job = printStore.readPrintJob(req.params.jobId);
    if (!job || job.deviceId !== req.printDevice.deviceId) throw createHttpError(404, "打印任务不存在。");
    const pageIndex = Number(req.params.pageIndex);
    if (!Number.isInteger(pageIndex) || pageIndex < 0) throw createHttpError(400, "页码不合法。");
    const { config, printSizeProblem } = await resolveJobPrintConfig(req.printDevice, job);
    if (printSizeProblem) throw createHttpError(409, printSizeProblem, printSizeProblem);
    const color = config.color || DEFAULT_PRINT_CONFIG.color;
    const configRev = Number(req.printDevice.printConfigRev || 0);
    let filePath;
    if (job.layoutMode === CUSTOM_LAYOUT_MODE) {
      if (pageIndex !== 0) throw createHttpError(404, "页码不存在。");
      const sheetPath = await customPrintService.sheetPath(job);
      filePath = await printSheetService.renderCustom({ job, config, color, configRev, sheetPath });
    } else if (job.layoutMode === "2up") {
      if (pageIndex * layoutCapacity(config.profile).capacity >= job.imageUrls.length) throw createHttpError(404, "页码不存在。");
      filePath = await printSheetService.renderTwoUp({ job, pageIndex, config, color, configRev });
    } else {
      throw createHttpError(400, "不支持的打印版面模式。");
    }
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(filePath);
  } catch (error) {
    next(error);
  }
});

app.get("/api/print-agent/jobs/:jobId/files/:index", requirePrintDevice, async (req, res, next) => {
  try {
    const job = printStore.readPrintJob(req.params.jobId);
    if (!job || job.deviceId !== req.printDevice.deviceId) throw createHttpError(404, "打印任务不存在。");
    const assetUrl = job.imageUrls[Number(req.params.index)];
    if (!assetUrl) throw createHttpError(404, "文件不存在。");
    if (job.layoutMode === CUSTOM_LAYOUT_MODE) {
      // 自定义版面在生成预览时已按设备色彩参数处理好，整页直接下发，避免把白底和裁切线也调色。
      const sheetPath = await customPrintService.sheetPath(job);
      if (!sheetPath) throw createHttpError(404, "文件不存在。");
      res.sendFile(sheetPath);
      return;
    }
    const filePath = resolvePublicAssetFilePath(assetUrl);
    if (!filePath) throw createHttpError(404, "文件不存在。");
    const color = req.printDevice?.printConfig?.color || DEFAULT_PRINT_CONFIG.color;
    if (isNeutralPrintColor(color)) {
      res.sendFile(filePath);
      return;
    }
    const sharp = await loadSharpModule();
    if (!sharp) throw createHttpError(500, "服务器未安装图像处理组件。");
    const buffer = await applyPrintColor(
      sharp(filePath, { limitInputPixels: 40_000_000, animated: false })
        .rotate()
        .flatten({ background: "#ffffff" })
        .toColourspace("srgb"),
      color
    ).jpeg({ quality: 96, chromaSubsampling: "4:4:4" }).toBuffer();
    res.setHeader("Cache-Control", "no-store");
    res.type("image/jpeg").send(buffer);
  } catch (error) {
    next(error);
  }
});

app.post("/api/print-agent/jobs/:jobId/progress", requirePrintDevice, (req, res, next) => {
  try {
    const job = printStore.readPrintJob(req.params.jobId);
    if (!job || job.deviceId !== req.printDevice.deviceId) throw createHttpError(404, "打印任务不存在。");
    const updated = printStore.updateCustomProgress(job.id, req.body?.completedCopies, req.body?.attempt);
    if (!updated) throw createHttpError(409, "任务状态或打印份数已变化。");
    res.json({ job: updated });
  } catch (error) { next(error); }
});

app.post("/api/print-agent/jobs/:jobId/result", requirePrintDevice, (req, res, next) => {
  try {
    const job = printStore.readPrintJob(req.params.jobId);
    if (!job || job.deviceId !== req.printDevice.deviceId) throw createHttpError(404, "打印任务不存在。");
    const status = String(req.body?.status || "").trim();
    if (status !== "printed" && status !== "failed") throw createHttpError(400, "状态不合法。");
    if (job.layoutMode === CUSTOM_LAYOUT_MODE && (job.status !== "claimed" || req.body?.attempt !== job.attempt || (status === "printed" && job.completedCopies !== job.copies))) {
      throw createHttpError(409, "任务状态或打印进度不匹配。");
    }
    const finishedJob = printStore.finishPrintJob(job.id, status, String(req.body?.error || ""));
    if (finishedJob?.status === "failed") notifyPrintJobFailed(finishedJob);
    // 任务结束后清掉整页缓存，避免 data/print-sheets 长期占用空间。
    void printSheetService.removeJob(job.id).catch(() => {});
    res.json({ job: finishedJob });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/print-devices", requireAdmin, (req, res) => {
  const devices = printStore.listPrintDevices().map((device) => {
    const health = resolveDeviceHealth(device);
    return { ...device, healthy: health.healthy, healthCode: health.code };
  });
  res.json({ devices });
});

// 设备库存：统一展示已绑定和未绑定设备，供后台制盘、绑定、解绑和售后使用。
app.get("/api/admin/print-devices/inventory", requireAdmin, (req, res) => {
  const ownerById = new Map(commerceStore.listStoreOwners().map((account) => [String(account.id), account]));
  const devices = printStore.listPrintDevices().map((device) => {
    const health = resolveDeviceHealth(device);
    const owner = device.storeOwnerAccountId == null
      ? null
      : ownerById.get(String(device.storeOwnerAccountId)) || null;
    return {
      ...device,
      healthy: health.healthy,
      healthCode: health.code,
      storeOwnerName: owner?.storeName || "",
      storeOwnerWechatId: owner?.storeWechatId || "",
      storeOwnerUsername: owner ? getAccountDisplayName(owner) : ""
    };
  });
  res.json({
    devices,
    summary: {
      total: devices.length,
      bound: devices.filter((device) => device.storeOwnerAccountId != null).length,
      unbound: devices.filter((device) => device.storeOwnerAccountId == null).length,
      online: devices.filter((device) => device.healthy).length,
      activated: devices.filter((device) => Boolean(device.provisionedAt || device.lastSeenAt)).length
    }
  });
});

app.get("/api/admin/print-devices/available", requireAdmin, (req, res) => {
  const search = String(req.query?.search || "").trim().toLowerCase();
  const devices = printStore.listAvailablePrintDevices()
    .filter((device) => {
      if (!search) return true;
      return `${device.deviceId} ${device.label} ${device.hardwareModel}`.toLowerCase().includes(search);
    })
    .map((device) => {
      const health = resolveDeviceHealth(device);
      return { ...device, healthy: health.healthy, healthCode: health.code };
    });
  res.json({ devices });
});

app.get("/api/admin/print-devices/export", requireAdmin, (req, res, next) => {
  try {
    const includeBound = String(req.query?.includeBound || "") === "1";
    const devices = printStore.listPrintDevices()
      .filter((device) => includeBound || device.storeOwnerAccountId == null);
    const rows = [[
      "deviceId", "token", "label", "hardwareModel", "printerName", "provisionSource", "createdAt"
    ]];
    let skipped = 0;
    for (const device of devices) {
      const token = printStore.readPrintDeviceToken(device.deviceId);
      if (!token) {
        skipped += 1;
        continue;
      }
      rows.push([
        device.deviceId,
        token,
        device.label,
        device.hardwareModel,
        device.printerName,
        device.provisionSource,
        device.createdAt || ""
      ]);
    }
    const escapeCell = (value) => {
      const text = String(value ?? "");
      return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const csv = `\uFEFF${rows.map((row) => row.map(escapeCell).join(",")).join("\r\n")}\r\n`;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="print-devices-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.setHeader("Cache-Control", "no-store");
    if (skipped > 0) res.setHeader("X-Skipped-Devices", String(skipped));
    res.send(csv);
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/print-devices/:deviceId/token", requireAdmin, (req, res, next) => {
  try {
    const device = printStore.readPrintDevice(req.params.deviceId);
    if (!device) throw createHttpError(404, "打印设备不存在。");
    const token = printStore.readPrintDeviceToken(device.deviceId);
    if (!token) throw createHttpError(404, "该设备没有保存明文令牌，无法重新制盘。");
    res.json({ device, token });
  } catch (error) {
    next(error);
  }
});

// 批量创建库存设备：不绑定商户，由 EXE 制盘时逐台注入 token。
app.post("/api/admin/print-devices/batch", requireAdmin, (req, res, next) => {
  try {
    const count = Math.trunc(Number(req.body?.count));
    if (!Number.isFinite(count) || count < 1 || count > 200) {
      throw createHttpError(400, "创建数量需在 1-200 之间。");
    }
    const labelPrefix = String(req.body?.labelPrefix || "N1-").trim().slice(0, 24) || "N1-";
    const hardwareModel = String(req.body?.hardwareModel || "n1").trim().slice(0, 40);
    const printerName = String(req.body?.printerName || "cp1500").trim() || "cp1500";
    const devices = [];
    for (let index = 1; index <= count; index += 1) {
      const { device, token } = printStore.createPrintDevice({
        storeOwnerAccountId: null,
        label: `${labelPrefix}${String(index).padStart(3, "0")}`,
        printerName,
        hardwareModel,
        provisionSource: "usb"
      });
      devices.push({ ...device, token });
    }
    res.status(201).json({ devices });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/print-devices", requireAdmin, (req, res, next) => {
  try {
    const storeOwnerAccountId = req.body?.storeOwnerAccountId;
    if (storeOwnerAccountId != null && storeOwnerAccountId !== "") {
      const account = commerceStore.readAccount(String(storeOwnerAccountId));
      if (!account?.isStoreOwner) throw createHttpError(404, "小画店家不存在。");
    }
    const { device, token } = printStore.createPrintDevice({
      storeOwnerAccountId,
      label: String(req.body?.label || ""),
      printerName: String(req.body?.printerName || "hp518"),
      hardwareModel: String(req.body?.hardwareModel || ""),
      provisionSource: "manual"
    });
    res.status(201).json({ device, token });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/print-jobs", requireAdmin, (req, res) => {
  const orderId = String(req.query?.orderId || "").trim();
  res.json({ jobs: orderId ? printStore.listJobsByOrder(orderId) : printStore.listFailedJobs(20) });
});

app.post("/api/admin/print-jobs/:id/retry", requireAdmin, (req, res, next) => {
  try {
    const job = printStore.readPrintJob(req.params.id);
    if (!job) throw createHttpError(404, "打印任务不存在。");
    if (job.layoutMode === CUSTOM_LAYOUT_MODE) throw createHttpError(409, "自定义打印请在商户工作台核对实际出纸份数后重试。");
    // 失败任务可能没有设备归属，重试时按订单的店家补绑当前设备。
    const order = job.orderId ? orderStore.readOrder(job.orderId) : null;
    const device = order?.storeOwnerAccountId
      ? printStore.findPrintDeviceByStoreOwner(order.storeOwnerAccountId)
      : null;
    res.json({ job: printStore.retryPrintJob(job.id, { deviceId: device?.deviceId || "" }) });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/admin/store-owners/:accountId", requireAdmin, (req, res, next) => {
  try {
    const account = commerceStore.setStoreOwner(req.params.accountId, false);
    if (!account) throw createHttpError(404, "小画店家不存在。");
    res.json({ storeOwner: toPublicAdminUser(account) });
  } catch (error) {
    next(error);
  }
});

// 店员管理：店员先用微信登录过，再由后台按账号绑定到店家；解绑后店员立即失去商户页权限。
app.post("/api/admin/store-owners/:accountId/staff", requireAdmin, (req, res, next) => {
  try {
    const owner = commerceStore.readAccount(req.params.accountId);
    if (!owner?.isStoreOwner) throw createHttpError(404, "小画店家不存在。");
    const staffAccountId = String(req.body?.accountId || "").trim();
    if (!staffAccountId) throw createHttpError(400, "请填写店员账号 ID。");
    if (staffAccountId === owner.id) throw createHttpError(400, "不能把店家自己绑为店员。");
    const result = commerceStore.setStoreStaff(staffAccountId, owner.id);
    if (!result) throw createHttpError(404, "店员账号不存在或尚未注册。");
    if (result.staffError) throw createHttpError(400, result.staffError);
    res.status(201).json({ staff: toPublicAdminUser(result) });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/admin/store-owners/:accountId/staff/:staffAccountId", requireAdmin, (req, res, next) => {
  try {
    const owner = commerceStore.readAccount(req.params.accountId);
    if (!owner?.isStoreOwner) throw createHttpError(404, "小画店家不存在。");
    const result = commerceStore.setStoreStaff(req.params.staffAccountId, "");
    if (!result) throw createHttpError(404, "店员账号不存在。");
    res.json({ staff: toPublicAdminUser(result) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/referrals/withdrawals", requireAdmin, (req, res, next) => {
  try {
    const accountId = String(req.body?.accountId || "").trim();
    const amountCents = Math.round(Number(req.body?.amountYuan || 0) * 100);
    const note = String(req.body?.note || "").trim();
    const account = commerceStore.readAccount(accountId);
    if (!account?.isRegistered) throw createHttpError(404, "推荐用户不存在。");
    if (!amountCents || !note) throw createHttpError(400, "请填写提现金额和备注。");
    const result = commerceStore.withdrawReferralBalance({ accountId, amountCents, note });
    res.status(201).json({ account: toPublicAdminUser(result.account), ledger: result.ledger || null });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/orders", requireAdmin, async (req, res) => {
  try {
    const page = Math.max(Number(req.query.page || 1), 1);
    const limit = Math.min(Math.max(Number(req.query.limit || 20), 1), ORDER_SEARCH_LIMIT);
    const merchantId = normalizeMerchantId(String(req.query.merchantId || ""));
    const orderStatus = normalizeAdminOrderListStatus(String(req.query.orderStatus || ""));
    const orderType = normalizeAdminOrderListType(String(req.query.orderType || ""));
    const search = String(req.query.search || "").trim();
    const startDate = String(req.query.startDate || "").trim();
    const endDate = String(req.query.endDate || "").trim();
    const records = listAdminOrderRecords({ merchantId, orderStatus, orderType, search, startDate, endDate });
    const total = records.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * limit;

    res.json({
      total,
      page: safePage,
      limit,
      orders: records.slice(offset, offset + limit)
    });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "读取订单列表失败。" });
  }
});

app.get("/api/admin/orders/export", requireAdmin, async (req, res) => {
  try {
    const merchantId = normalizeMerchantId(String(req.query.merchantId || ""));
    const orderStatus = normalizeAdminOrderListStatus(String(req.query.orderStatus || ""));
    const orderType = normalizeAdminOrderListType(String(req.query.orderType || ""));
    const search = String(req.query.search || "").trim();
    const startDate = String(req.query.startDate || "").trim();
    const endDate = String(req.query.endDate || "").trim();
    const orders = listAdminOrderRecords({ merchantId, orderStatus, orderType, search, startDate, endDate });

    const rows = [
      ["下单日期", "付款日期", "订单类型", "订单号", "订单状态", "下单用户", "收件人", "收件电话", "地址", "备注", "商品小计", "邮费", "豆豆优惠", "已购币优惠", "实付金额", "来源商户"],
      ...orders.map((order) => [
        formatOrderExportDate(order.createdAt),
        formatOrderExportDate(order.paidAt),
        getAdminOrderRecordTypeLabel(order),
        String(order.orderNo || ""),
        getAdminOrderRecordStatusLabel(order),
        String(order.accountName || ""),
        String(order.recordType === "purchase" ? "" : order.receiverName || ""),
        String(order.receiverPhone || ""),
        order.recordType === "purchase" ? "" : formatOrderExportAddress(order),
        order.recordType === "purchase" ? order.purchaseQuantityText : String(order.remark || ""),
        formatOrderAmount(order.subtotalCents ?? order.amountCents),
        formatOrderAmount(order.shippingFeeCents),
        formatOrderAmount(-Math.max(0, Number(order.beanDiscountCents || 0))),
        formatOrderAmount(-Math.max(0, Number(order.coinDiscountCents || 0))),
        formatOrderAmount(order.recordType === "purchase" ? order.amountCents : getOrderPayableCents(order)),
        String(order.sourceMerchantName || "")
      ])
    ];

    const csv = `\uFEFF${rows.map((row) => row.map(toCsvCell).join(",")).join("\r\n")}\r\n`;
    const filename = `orders-${formatFilenameDate(new Date())}.csv`;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(csv);
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "导出订单明细失败。" });
  }
});

app.get("/api/admin/orders/:orderId", requireAdmin, async (req, res) => {
  try {
    const order = orderStore.readOrderWithRelations(req.params.orderId);
    if (!order) return res.status(404).json({ message: "订单不存在。" });
    res.json({ order: toPublicOrder(order, { includePrivate: true }) });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "读取订单详情失败。" });
  }
});

async function handleAdminOrderOriginalDownload(req, res) {
  try {
    const order = orderStore.readOrderWithRelations(req.params.orderId);
    if (!order) return res.status(404).json({ message: "订单不存在。" });
    const result = await ensureOrderOriginalImageBundle(order);
    await streamOrderOriginalImageBundle(res, result);
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "下载原图失败。" });
  }
}

app.get("/api/admin/orders/:orderId/download-originals", requireAdmin, handleAdminOrderOriginalDownload);
app.post("/api/admin/orders/:orderId/download-originals", requireAdmin, handleAdminOrderOriginalDownload);

app.patch("/api/admin/orders/:orderId", requireAdmin, async (req, res) => {
  try {
    const order = orderStore.readOrderWithRelations(req.params.orderId);
    if (!order) return res.status(404).json({ message: "订单不存在。" });
    if (getOrderStatus(order) === "refunded" && req.body?.orderStatus !== undefined && req.body.orderStatus !== "refunded") {
      throw createHttpError(409, "已退款订单为终态，不能再修改状态。");
    }

    const patch = {};
    if (req.body?.orderStatus !== undefined) {
      const nextOrderStatus = normalizeOrderStatus(req.body.orderStatus, getOrderStatus(order));
      if (nextOrderStatus === "pending_payment") {
        patch.fulfillmentStatus = "new";
        patch.paymentStatus = "unpaid";
        patch.paidAt = "";
        patch.shippedAt = "";
        patch.completedAt = "";
        patch.cancelledAt = "";
        patch.lastPaymentError = "";
      } else if (nextOrderStatus === "pending_shipment") {
        patch.paymentStatus = "paid";
        patch.fulfillmentStatus = "new";
        patch.paidAt = order.paidAt || new Date().toISOString();
        patch.shippedAt = "";
        patch.completedAt = "";
        patch.cancelledAt = "";
        patch.lastPaymentError = "";
      } else if (nextOrderStatus === "shipped") {
        patch.paymentStatus = "paid";
        patch.fulfillmentStatus = "shipped";
        patch.paidAt = order.paidAt || new Date().toISOString();
        if (!order.shippedAt) patch.shippedAt = new Date().toISOString();
        patch.completedAt = "";
        patch.cancelledAt = "";
      } else if (nextOrderStatus === "completed") {
        patch.paymentStatus = "paid";
        patch.fulfillmentStatus = "completed";
        patch.paidAt = order.paidAt || new Date().toISOString();
        patch.shippedAt = order.shippedAt || new Date().toISOString();
        if (!order.completedAt) patch.completedAt = new Date().toISOString();
        patch.cancelledAt = "";
      } else if (nextOrderStatus === "cancelled") {
        patch.fulfillmentStatus = "cancelled";
        if (!order.cancelledAt) patch.cancelledAt = new Date().toISOString();
        if (order.paymentStatus === "unpaid") {
          patch.paymentStatus = "expired";
          patch.lastPaymentError = "订单已取消";
        }
      } else if (nextOrderStatus === "expired") {
        patch.paymentStatus = "expired";
        patch.lastPaymentError = patch.lastPaymentError || "订单已过期";
      } else if (nextOrderStatus === "refunded") {
        if (getOrderStatus(order) === "refunded") throw createHttpError(409, "订单已退款，无需重复操作。");
        const intent = commerceStore.readPaymentIntentByOutTradeNo(order.outTradeNo);
        if (intent?.id) {
          commerceStore.refundPaymentIntent(intent.id, { note: String(req.body?.adminRemark || order.adminRemark || "") });
        } else if (getOrderPayableCents(order) > 0) {
          throw createHttpError(409, "订单支付记录不存在，无法登记退款。");
        }
        patch.paymentStatus = "refunded";
        patch.fulfillmentStatus = "refunded";
        patch.refundedAt = new Date().toISOString();
        patch.completedAt = "";
        patch.cancelledAt = "";
        patch.lastPaymentError = "";
      }
    }

    if (req.body?.paymentStatus !== undefined) {
      const nextPaymentStatus = normalizeOrderPaymentStatus(req.body.paymentStatus, order.paymentStatus);
      if (nextPaymentStatus === "refunded") throw createHttpError(400, "请通过订单状态登记退款。");
      if (nextPaymentStatus === "paid" && order.paymentStatus === "unpaid") {
        patch.paymentStatus = "paid";
        patch.paidAt = order.paidAt || new Date().toISOString();
      } else if (nextPaymentStatus !== order.paymentStatus) {
        patch.paymentStatus = nextPaymentStatus;
      }
    }

    if (req.body?.fulfillmentStatus !== undefined) {
      const nextFulfillmentStatus = normalizeOrderFulfillmentStatus(req.body.fulfillmentStatus, order.fulfillmentStatus);
      if (nextFulfillmentStatus === "refunded") throw createHttpError(400, "请通过订单状态登记退款。");
      patch.fulfillmentStatus = nextFulfillmentStatus;
      if (nextFulfillmentStatus === "shipped" && !order.shippedAt) patch.shippedAt = new Date().toISOString();
      if (nextFulfillmentStatus === "completed" && !order.completedAt) patch.completedAt = new Date().toISOString();
      if (nextFulfillmentStatus === "cancelled") {
        if (!order.cancelledAt) patch.cancelledAt = new Date().toISOString();
        if (order.paymentStatus === "unpaid" && patch.paymentStatus === undefined) {
          patch.paymentStatus = "expired";
          patch.lastPaymentError = "订单已取消";
        }
      }
    }

    if (req.body?.adminRemark !== undefined) {
      patch.adminRemark = String(req.body.adminRemark || "").trim();
    }
    if (req.body?.shippingCarrier !== undefined) {
      const shippingCarrier = normalizeShippingCarrierCode(req.body.shippingCarrier);
      if (req.body.shippingCarrier && !shippingCarrier) throw createHttpError(400, "请选择支持的快递公司。");
      patch.shippingCarrier = shippingCarrier;
    }
    if (req.body?.shippingTrackingNo !== undefined) {
      patch.shippingTrackingNo = String(req.body.shippingTrackingNo || "").trim().slice(0, 120);
    }

    if (patch.paymentStatus === "paid" && order.paymentStatus === "unpaid") {
      await confirmManualOrderPayment(order);
    }
    const updated = orderStore.updateOrder(req.params.orderId, patch);
    if (updated?.fulfillmentStatus === "completed") {
      commerceStore.releaseReferralPaymentForOrder(updated.id);
    }
    queueOrderOriginalImageBundle(updated);
    res.json({ order: toPublicOrder(updated, { includePrivate: true }) });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "更新订单失败。" });
  }
});

app.post("/api/admin/orders/:orderId/confirm-manual-payment", requireAdmin, async (req, res) => {
  try {
    const order = orderStore.readOrderWithRelations(req.params.orderId);
    if (!order) return res.status(404).json({ message: "订单不存在。" });
    const updated = await confirmManualOrderPayment(order);
    queueOrderOriginalImageBundle(updated);
    res.json({ order: toPublicOrder(updated, { includePrivate: true }) });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "确认收款失败。" });
  }
});

app.post("/api/admin/commerce/payments/:paymentIntentId/confirm-manual", requireAdmin, async (req, res) => {
  try {
    const intent = commerceStore.readPaymentIntent(req.params.paymentIntentId);
    if (!intent || !["bean_purchase", "coin_purchase"].includes(intent.kind)) return res.status(404).json({ message: "购买单不存在。" });
    if (intent.status === "paid") return res.json({ payment: toPublicAdminPaymentIntent(intent) });
    if (intent.status === "cancelled" || intent.channel !== "manual_collection") {
      return res.status(409).json({ message: "当前购买单无法人工确认收款。" });
    }
    const settled = commerceStore.settlePayment({
      outTradeNo: intent.outTradeNo,
      transactionId: `MANUAL-${intent.outTradeNo}`,
      paidAt: new Date().toISOString(),
      payload: {
        mode: "manual_collection",
        purchaseNo: String(intent.metadata?.purchaseNo || ""),
        confirmedBy: "admin"
      },
      headers: {}
    });
    res.json({ payment: toPublicAdminPaymentIntent(settled.intent) });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "确认收款失败。" });
  }
});

app.post("/api/admin/commerce/payments/:paymentIntentId/refund", requireAdmin, (req, res, next) => {
  next(createHttpError(410, "购买币和购买豆豆不再通过订单登记退款，请在用户详情中手动扣减余额。"));
});

app.get("/api/admin/settings", requireAdmin, async (_req, res) => {
  try {
    const settings = await readAppSettings();
    res.json({ settings });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取系统设置失败。" });
  }
});

app.patch("/api/admin/settings", requireAdmin, async (req, res) => {
  try {
    const current = await readAppSettings();
    const updated = await saveAppSettings({
      ...current,
      anonymousQuotaLimit: req.body?.anonymousQuotaLimit !== undefined
        ? normalizeAnonymousQuotaLimit(req.body?.anonymousQuotaLimit)
        : current.anonymousQuotaLimit,
      defaultCoinBonus: req.body?.defaultCoinBonus !== undefined
        ? normalizeWalletBonus(req.body?.defaultCoinBonus, WEB_SIGNUP_CREDITS)
        : current.defaultCoinBonus,
      defaultBeanBonus: req.body?.defaultBeanBonus !== undefined
        ? normalizeWalletBonus(req.body?.defaultBeanBonus, WEB_SIGNUP_BEANS)
        : current.defaultBeanBonus,
      coinPurchaseUnitPriceCents: req.body?.coinPurchaseUnitPriceCents !== undefined
        ? normalizeVirtualCreditUnitPriceCents(req.body?.coinPurchaseUnitPriceCents, DEFAULT_COIN_PURCHASE_UNIT_PRICE_CENTS)
        : current.coinPurchaseUnitPriceCents,
      merchantCoinPurchaseUnitPriceCents: req.body?.merchantCoinPurchaseUnitPriceCents !== undefined
        ? normalizeVirtualCreditUnitPriceCents(req.body?.merchantCoinPurchaseUnitPriceCents, DEFAULT_MERCHANT_COIN_PURCHASE_UNIT_PRICE_CENTS)
        : current.merchantCoinPurchaseUnitPriceCents,
      beanPurchaseUnitPriceCents: req.body?.beanPurchaseUnitPriceCents !== undefined
        ? normalizeVirtualCreditUnitPriceCents(req.body?.beanPurchaseUnitPriceCents, DEFAULT_BEAN_PURCHASE_UNIT_PRICE_CENTS)
        : current.beanPurchaseUnitPriceCents,
      referralStandardRateBps: req.body?.referralStandardRateBps !== undefined
        ? normalizeReferralRateBps(req.body?.referralStandardRateBps, DEFAULT_REFERRAL_STANDARD_RATE_BPS)
        : current.referralStandardRateBps,
      referralInfluencerRateBps: req.body?.referralInfluencerRateBps !== undefined
        ? normalizeReferralRateBps(req.body?.referralInfluencerRateBps, DEFAULT_REFERRAL_INFLUENCER_RATE_BPS)
        : current.referralInfluencerRateBps,
      defaultImageProviderId: req.body?.defaultImageProviderId !== undefined
        ? normalizeImageProviderId(req.body?.defaultImageProviderId)
        : current.defaultImageProviderId,
      fridgeMagnetOrderingEnabled: req.body?.fridgeMagnetOrderingEnabled !== undefined
        ? req.body?.fridgeMagnetOrderingEnabled === true
        : current.fridgeMagnetOrderingEnabled,
      fridgeMagnetUnitPriceCents: req.body?.fridgeMagnetUnitPriceCents !== undefined
        ? normalizeMoneyCents(req.body?.fridgeMagnetUnitPriceCents, DEFAULT_FRIDGE_MAGNET_UNIT_PRICE_CENTS)
        : current.fridgeMagnetUnitPriceCents,
      onsiteUnitPriceCents: req.body?.onsiteUnitPriceCents !== undefined
        ? normalizeMoneyCents(req.body?.onsiteUnitPriceCents, DEFAULT_ONSITE_UNIT_PRICE_CENTS)
        : current.onsiteUnitPriceCents,
      singleItemShippingFeeCents: req.body?.singleItemShippingFeeCents !== undefined
        ? normalizeMoneyCents(req.body?.singleItemShippingFeeCents, DEFAULT_SINGLE_ITEM_SHIPPING_FEE_CENTS)
        : current.singleItemShippingFeeCents,
      bodyBookOrderingEnabled: req.body?.bodyBookOrderingEnabled !== undefined
        ? req.body?.bodyBookOrderingEnabled === true
        : current.bodyBookOrderingEnabled,
      bodyBookPriceCents: req.body?.bodyBookPriceCents !== undefined
        ? normalizeMoneyCents(req.body?.bodyBookPriceCents, DEFAULT_BODY_BOOK_PRICE_CENTS)
        : current.bodyBookPriceCents,
      bodyBookShippingFeeCents: req.body?.bodyBookShippingFeeCents !== undefined
        ? normalizeMoneyCents(req.body?.bodyBookShippingFeeCents, DEFAULT_BODY_BOOK_SHIPPING_FEE_CENTS)
        : current.bodyBookShippingFeeCents,
      paymentMode: req.body?.paymentMode !== undefined
        ? normalizeOrderPaymentMode(req.body?.paymentMode)
        : current.paymentMode,
      onsitePaymentMode: req.body?.onsitePaymentMode !== undefined
        ? normalizeOnsitePaymentMode(req.body?.onsitePaymentMode)
        : current.onsitePaymentMode,
      manualPaymentExpireDays: req.body?.manualPaymentExpireDays !== undefined
        ? normalizeManualPaymentExpireDays(req.body?.manualPaymentExpireDays)
        : current.manualPaymentExpireDays,
      contactWechatId: req.body?.contactWechatId !== undefined
        ? normalizeContactWechatId(req.body?.contactWechatId)
        : current.contactWechatId
    });
    res.json({ settings: updated });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "更新系统设置失败。" });
  }
});

app.get("/api/admin/storage", requireAdmin, async (_req, res) => {
  try {
    const summary = await buildStorageSummary();
    res.json(summary);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取存储概览失败。" });
  }
});

app.post("/api/admin/storage/backups", requireAdmin, async (_req, res) => {
  try {
    const backup = await createStorageBackup();
    res.status(201).json({ backup });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "创建备份失败。" });
  }
});

app.post("/api/admin/storage/image-backups", requireAdmin, async (req, res) => {
  try {
    const backup = await createImageRangeBackup(req.body || {});
    res.status(201).json({ backup });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "创建图片备份失败。" });
  }
});

app.get("/api/admin/storage/backups/:backupId/download", requireAdmin, async (req, res) => {
  try {
    const backup = await readStorageBackupMetadata(req.params.backupId);
    if (!backup) return res.status(404).json({ message: "备份不存在。" });
    const filePath = getStorageBackupFilePath(backup.filename);
    if (!(await fileExists(filePath))) {
      return res.status(404).json({ message: "备份文件不存在。" });
    }
    res.download(filePath, backup.filename);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "下载备份失败。" });
  }
});

app.delete("/api/admin/storage/backups/:backupId", requireAdmin, async (req, res) => {
  try {
    const deleted = await deleteStorageBackup(req.params.backupId);
    if (!deleted) return res.status(404).json({ message: "备份不存在。" });
    res.status(204).end();
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "删除备份失败。" });
  }
});

app.post("/api/admin/storage/cleanup", requireAdmin, async (req, res) => {
  try {
    const result = await cleanupStorageHistory(req.body || {});
    res.json(result);
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "清理历史数据失败。" });
  }
});

app.get("/api/admin/monitor/system", requireAdmin, async (_req, res) => {
  try {
    const [cpu, disk] = await Promise.all([sampleCpuUsage(), readDiskUsage(rootDir)]);
    const memTotal = os.totalmem();
    const memFree = os.freemem();
    const memUsed = Math.max(0, memTotal - memFree);
    const processMem = process.memoryUsage();
    res.json({
      timestamp: new Date().toISOString(),
      hostname: os.hostname(),
      platform: os.platform(),
      arch: os.arch(),
      nodeVersion: process.version,
      osUptimeSeconds: Math.floor(os.uptime()),
      processUptimeSeconds: Math.floor(process.uptime()),
      cpu: {
        percent: cpu?.percent ?? null,
        loadAverage: os.loadavg()
      },
      memory: {
        totalBytes: memTotal,
        freeBytes: memFree,
        usedBytes: memUsed,
        percent: memTotal ? Math.round((memUsed / memTotal) * 1000) / 10 : 0
      },
      processMemory: {
        rssBytes: processMem.rss,
        heapUsedBytes: processMem.heapUsed,
        heapTotalBytes: processMem.heapTotal,
        externalBytes: processMem.external,
        arrayBuffersBytes: processMem.arrayBuffers || 0
      },
      disk
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取系统状态失败。" });
  }
});

let lastNetworkSample = null;

app.get("/api/admin/monitor/network", requireAdmin, async (_req, res) => {
  try {
    const now = Date.now();
    const counters = readNetworkCounters();
    if (!counters) {
      return res.json({
        timestamp: new Date().toISOString(),
        supported: false,
        rxBytesPerSec: null,
        txBytesPerSec: null
      });
    }
    let rxBytesPerSec = null;
    let txBytesPerSec = null;
    if (lastNetworkSample && now - lastNetworkSample.at > 0) {
      const dtSec = (now - lastNetworkSample.at) / 1000;
      rxBytesPerSec = Math.max(0, Math.round((counters.rx - lastNetworkSample.rx) / dtSec));
      txBytesPerSec = Math.max(0, Math.round((counters.tx - lastNetworkSample.tx) / dtSec));
    }
    lastNetworkSample = { at: now, rx: counters.rx, tx: counters.tx };
    res.json({
      timestamp: new Date().toISOString(),
      supported: true,
      rxBytesPerSec,
      txBytesPerSec
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取网络状态失败。" });
  }
});

let apiHealthCache = { at: 0, payload: null };
const API_HEALTH_CACHE_TTL_MS = 10 * 1000;

app.get("/api/admin/monitor/api-health", requireAdmin, async (_req, res) => {
  try {
    const now = Date.now();
    if (apiHealthCache.payload && now - apiHealthCache.at < API_HEALTH_CACHE_TTL_MS) {
      return res.json({ ...apiHealthCache.payload, cached: true });
    }
    const jobs = await listImageJobs();
    const providerTasks = new Map();
    for (const job of jobs) {
      const provider = job.provider && typeof job.provider === "object" ? job.provider : null;
      const providerId = String(provider?.id || "").trim();
      if (!providerId) continue;
      let entry = providerTasks.get(providerId);
      if (!entry) {
        entry = {
          providerId,
          name: String(provider?.name || providerId),
          model: String(provider?.model || ""),
          tasks: []
        };
        providerTasks.set(providerId, entry);
      }
      entry.tasks.push({
        status: String(job.status || ""),
        createdAt: job.createdAt || null,
        durationSeconds: Number(job.durationSeconds) > 0 ? Number(job.durationSeconds) : null
      });
    }

    const providers = [];
    for (const entry of providerTasks.values()) {
      const tasks = entry.tasks
        .filter((task) => task.createdAt)
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        .slice(0, 10);
      const completed = tasks.filter((task) => ["succeeded", "failed", "cancelled"].includes(task.status));
      const succeeded = tasks.filter((task) => task.status === "succeeded").length;
      const inProgress = tasks.filter((task) => ["queued", "running", "partial"].includes(task.status)).length;
      const durations = tasks.map((task) => task.durationSeconds).filter((value) => value !== null);
      const avgDurationSeconds = durations.length
        ? Math.round((durations.reduce((sum, value) => sum + value, 0) / durations.length) * 10) / 10
        : null;
      providers.push({
        providerId: entry.providerId,
        name: entry.name,
        model: entry.model,
        taskCount: tasks.length,
        succeeded,
        failed: completed.length - succeeded,
        inProgress,
        successRate: completed.length ? Math.round((succeeded / completed.length) * 1000) / 10 : null,
        avgDurationSeconds
      });
    }
    providers.sort((a, b) => b.taskCount - a.taskCount || b.succeeded - a.succeeded);

    const payload = { timestamp: new Date().toISOString(), providers };
    apiHealthCache = { at: now, payload };
    res.json(payload);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "读取 API 健康度失败。" });
  }
});

app.get("/api/admin/image-jobs/:jobId/result", requireAdmin, async (req, res) => {
  try {
    const job = await readImageJob(req.params.jobId);
    if (!job) return res.status(404).json({ message: "生图任务不存在。" });
    await sendAdminJobImage(res, job);
  } catch (error) {
    console.error(error);
    res.status(error.status || 404).json({ message: error.publicMessage || "读取高清图失败。" });
  }
});

app.get("/api/admin/image-jobs/:jobId/download", requireAdmin, async (req, res) => {
  try {
    const job = await readImageJob(req.params.jobId);
    if (!job) return res.status(404).json({ message: "生图任务不存在。" });
    await sendAdminJobImage(res, job, { asDownload: true });
  } catch (error) {
    console.error(error);
    res.status(error.status || 404).json({ message: error.publicMessage || "下载高清图失败。" });
  }
});

app.get("/api/admin/image-jobs/:jobId/references/:index", requireAdmin, async (req, res) => {
  try {
    const job = await readImageJob(req.params.jobId);
    if (!job) return res.status(404).json({ message: "生图任务不存在。" });
    await sendAdminReferenceImage(res, job, Number(req.params.index));
  } catch (error) {
    console.error(error);
    res.status(error.status || 404).json({ message: error.publicMessage || "读取参考图失败。" });
  }
});

app.get("/api/admin/image-jobs/style/:styleId/package", requireAdmin, async (req, res) => {
  const zipPath = path.join(storageExportTempRoot, `style-images-${Date.now()}-${randomUUID()}.zip`);
  try {
    const styleId = normalizeImageJobStyleIdFilter(req.params.styleId);
    if (!styleId) return res.status(400).json({ message: "风格参数无效。" });
    const styles = await readStyles();
    const jobs = (await listImageJobs())
      .filter((job) => job.status === "succeeded" && matchesImageJobStyle(job, styleId, styles))
      .sort((left, right) => String(left.createdAt || "").localeCompare(String(right.createdAt || "")));
    if (!jobs.length) return res.status(404).json({ message: "该风格暂无生成成功的图片。" });
    const packageJobs = jobs.slice(-STYLE_IMAGE_PACKAGE_MAX_JOBS);
    const styleName = String(packageJobs.find((job) => job.styleName)?.styleName || styles.find((style) => String(style.id || "") === styleId)?.title || styleId)
      .replace(/[\\/:*?"<>|\r\n]+/g, "-")
      .slice(0, 40) || styleId;
    const zipName = `风格图片-${styleName}`;
    const asciiFallbackName = `style-images-${styleId}.zip`;

    const offset = jobs.length - packageJobs.length;
    const manifestEntries = [];
    for (let index = 0; index < packageJobs.length; index += 1) {
      const job = packageJobs[index];
      const seq = String(offset + index + 1).padStart(3, "0");
      const resultFile = await resolveJobImageFile(job);
      if (resultFile) {
        manifestEntries.push({ name: `${seq}-成品${path.extname(resultFile).toLowerCase() || ".png"}`, path: resultFile });
      }
      const references = Array.isArray(job.originalReferences)
        ? [...job.originalReferences].sort((left, right) => Number(left?.order || 0) - Number(right?.order || 0))
        : [];
      for (let referenceIndex = 0; referenceIndex < references.length; referenceIndex += 1) {
        const reference = references[referenceIndex];
        const referenceFile = getJobReferenceFilePath(job.jobId, reference?.url);
        if (!(await fileExists(referenceFile))) continue;
        manifestEntries.push({ name: `${seq}-参考-${referenceIndex + 1}${path.extname(referenceFile).toLowerCase() || ".png"}`, path: referenceFile });
      }
    }
    if (!manifestEntries.length) return res.status(404).json({ message: "该风格的图片文件已不存在。" });

    await mkdir(storageExportTempRoot, { recursive: true });
    await createZipFromManifest(manifestEntries, zipPath);
    if (!(await fileExists(zipPath))) return res.status(500).json({ message: "打包风格图片失败。" });

    // 与首版一致：直接 pipe，不设 Content-Length（显式 Content-Length 在本机亿赛通加密环境下会导致 ERR_INVALID_RESPONSE）。
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${asciiFallbackName}"; filename*=UTF-8''${encodeURIComponent(`${zipName}.zip`)}`);
    res.setHeader("X-Style-Package-Total", String(jobs.length));
    res.setHeader("Cache-Control", "no-store");
    const stream = createReadStream(zipPath);
    const cleanupZip = () => rm(zipPath, { force: true }).catch(() => {});
    stream.on("close", cleanupZip);
    stream.on("error", (streamError) => {
      console.error(streamError);
      if (!res.headersSent) res.status(500).json({ message: "读取风格图片包失败。" });
      else res.destroy(streamError);
    });
    stream.pipe(res);
  } catch (error) {
    await rm(zipPath, { force: true }).catch(() => {});
    console.error(error);
    if (!res.headersSent) {
      res.status(error.status || 500).json({ message: error.publicMessage || "打包风格图片失败。" });
    } else {
      res.destroy(error);
    }
  }
});

app.post("/api/style-groups", requireAdmin, async (req, res) => {
  const styles = await readStyles();
  const styleIds = new Set(styles.map((style) => style.id));
  const groups = await readStyleGroups();
  const group = normalizeStyleGroup(
    {
      id: `group_${Date.now()}`,
      name: req.body.name,
      styleIds: req.body.styleIds,
      size: req.body.size
    },
    styleIds
  );

  groups.unshift(group);
  await saveStyleGroups(groups);
  res.status(201).json(group);
});

app.put("/api/style-groups/:id", requireAdmin, async (req, res) => {
  const styles = await readStyles();
  const styleIds = new Set(styles.map((style) => style.id));
  const groups = await readStyleGroups();
  const index = groups.findIndex((group) => group.id === req.params.id);
  if (index < 0) return res.status(404).json({ message: "风格组不存在。" });

  groups[index] = normalizeStyleGroup(
    {
      ...groups[index],
      name: req.body.name,
      styleIds: req.body.styleIds,
      size: req.body.size
    },
    styleIds
  );
  await saveStyleGroups(groups);
  res.json(groups[index]);
});

app.delete("/api/style-groups/:id", requireAdmin, async (req, res) => {
  const groups = await readStyleGroups();
  const nextGroups = groups.filter((group) => group.id !== req.params.id);
  if (nextGroups.length === groups.length) return res.status(404).json({ message: "风格组不存在。" });

  await saveStyleGroups(nextGroups);
  res.status(204).end();
});

app.post("/api/styles", requireAdmin, async (req, res) => {
  const styles = await readStyles();
  const now = new Date().toISOString();
  const tags = normalizeTags(req.body.tags).length ? normalizeTags(req.body.tags) : ["新风格"];
  const style = {
    id: `style_${Date.now()}`,
    title: normalizeStyleTitle(req.body.title, tags.join(" / ")),
    tags,
    subjectType: normalizeStyleSubjectType(req.body.subjectType),
    drawCardEnabled: normalizeDrawCardEnabled(req.body.drawCardEnabled, true),
    drawCardWeight: normalizeDrawCardWeight(req.body.drawCardWeight),
    image: "/style-previews/default/cover.svg",
    imageUpdatedAt: now,
    prompt: String(req.body.prompt || "在这里填写这个风格对应的提示词。").trim(),
    useStyleImageAsReference: Boolean(req.body.useStyleImageAsReference),
    styleReferenceImages: []
  };
  styles.unshift(style);
  await saveStyles(styles);
  res.status(201).json(style);
});

app.put("/api/styles/order", requireAdmin, async (req, res) => {
  const styles = await readStyles();
  const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : [];
  const currentIds = new Set(styles.map((style) => style.id));
  const nextIds = new Set(ids);
  const hasSameItems = ids.length === styles.length && ids.every((id) => currentIds.has(id)) && nextIds.size === currentIds.size;
  if (!hasSameItems) return res.status(400).json({ message: "排序数据与当前风格列表不匹配。" });

  const styleById = new Map(styles.map((style) => [style.id, style]));
  const nextStyles = ids.map((id) => styleById.get(id));
  await saveStyles(nextStyles);
  res.json(nextStyles);
});

app.put("/api/styles/:id", requireAdmin, async (req, res) => {
  const styles = await readStyles();
  const style = styles.find((item) => item.id === req.params.id);
  if (!style) return res.status(404).json({ message: "风格不存在。" });

  style.tags = normalizeTags(req.body.tags);
  style.title = normalizeStyleTitle(req.body.title, style.title || style.tags.join(" / ") || style.id);
  style.subjectType = normalizeStyleSubjectType(req.body.subjectType, style);
  style.drawCardEnabled = normalizeDrawCardEnabled(req.body.drawCardEnabled, style.drawCardEnabled);
  style.drawCardWeight = normalizeDrawCardWeight(req.body.drawCardWeight);
  style.prompt = String(req.body.prompt || "").trim();
  style.useStyleImageAsReference = Boolean(req.body.useStyleImageAsReference);
  if (Array.isArray(req.body.styleReferenceImages)) {
    style.styleReferenceImages = normalizeStyleReferenceImages(req.body.styleReferenceImages);
  }
  await saveStyles(styles);
  // 级联更新发布记录的风格名，保持发布页与图库风格名一致。
  const nextStyleName = formatStyleName(style);
  const publications = await readStylePublications();
  let publicationsChanged = false;
  for (const publication of publications) {
    if (publication.styleId === style.id && publication.styleName !== nextStyleName) {
      publication.styleName = nextStyleName;
      publication.updatedAt = new Date().toISOString();
      publicationsChanged = true;
    }
  }
  if (publicationsChanged) await saveStylePublications(publications);
  res.json(style);
});

app.delete("/api/styles/:id", requireAdmin, async (req, res) => {
  const styles = await readStyles();
  const nextStyles = styles.filter((item) => item.id !== req.params.id);
  if (nextStyles.length === styles.length) return res.status(404).json({ message: "风格不存在。" });

  await saveStyles(nextStyles);
  await removeStyleFromGroups(req.params.id);
  await deleteMiniImage(req.params.id);
  res.status(204).end();
});

app.post("/api/styles/:id/image", requireAdmin, upload.single("image"), async (req, res) => {
  try {
    const styles = await readStyles();
    const style = styles.find((item) => item.id === req.params.id);
    if (!style) return res.status(404).json({ message: "风格不存在。" });
    if (!req.file) return res.status(400).json({ message: "请选择一张图片。" });

    const ext = extensionForMime(req.file.mimetype);
    const dir = path.join(previewRoot, style.id);
    await mkdir(dir, { recursive: true });
    const filename = `cover.${ext}`;
    await writeFile(path.join(dir, filename), req.file.buffer);
    style.image = `/style-previews/${style.id}/${filename}`;
    style.imageUpdatedAt = new Date().toISOString();
    await saveStyles(styles);
    res.json(await buildStyleResponse(style));
  } catch (error) {
    if (error.message === "UNSUPPORTED_IMAGE_TYPE") {
      return res.status(400).json({ message: "仅支持 JPG、PNG、WebP 或 SVG 图片。" });
    }
    console.error(error);
    res.status(500).json({ message: "图片保存失败。" });
  }
});

app.post("/api/styles/:id/style-references", requireAdmin, upload.array("images", STYLE_REFERENCE_IMAGES_MAX), async (req, res) => {
  try {
    const styles = await readStyles();
    const style = styles.find((item) => item.id === req.params.id);
    if (!style) return res.status(404).json({ message: "风格不存在。" });

    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) return res.status(400).json({ message: "请选择参考图。" });
    if (files.some((file) => !["image/jpeg", "image/png", "image/webp"].includes(file.mimetype))) {
      return res.status(400).json({ message: "自带参考图仅支持 JPG、PNG 或 WebP 图片。" });
    }

    const current = normalizeStyleReferenceImages(style.styleReferenceImages);
    if (current.length + files.length > STYLE_REFERENCE_IMAGES_MAX) {
      return res.status(400).json({ message: `自带参考图最多 ${STYLE_REFERENCE_IMAGES_MAX} 张，需为用户自己上传的参考图留出至少 1 张。` });
    }

    const dir = path.join(previewRoot, style.id);
    await mkdir(dir, { recursive: true });
    const urls = [];
    for (const [index, file] of files.entries()) {
      const filename = `reference-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}.${extensionForMime(file.mimetype)}`;
      await writeFile(path.join(dir, filename), file.buffer);
      urls.push(`/style-previews/${style.id}/${filename}`);
    }
    style.styleReferenceImages = [...current, ...urls];
    // 上传自带参考图即视为开启自动带入，避免草稿被刷新后开关仍为关闭。
    style.useStyleImageAsReference = true;
    await saveStyles(styles);
    res.status(201).json(await buildStyleResponse(style));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "参考图保存失败。" });
  }
});

app.put("/api/styles/:id/style-references", requireAdmin, async (req, res) => {
  try {
    const styles = await readStyles();
    const style = styles.find((item) => item.id === req.params.id);
    if (!style) return res.status(404).json({ message: "风格不存在。" });

    const rawImages = Array.isArray(req.body?.images) ? req.body.images : [];
    if (rawImages.length > STYLE_REFERENCE_IMAGES_MAX) {
      return res.status(400).json({ message: `自带参考图最多 ${STYLE_REFERENCE_IMAGES_MAX} 张。` });
    }
    const images = normalizeStyleReferenceImages(rawImages);
    const dirPrefix = `/style-previews/${style.id}/`;
    if (images.some((url) => !url.startsWith(dirPrefix))) {
      return res.status(400).json({ message: "参考图地址无效。" });
    }

    const removed = normalizeStyleReferenceImages(style.styleReferenceImages).filter((url) => !images.includes(url));
    style.styleReferenceImages = images;
    await saveStyles(styles);
    // 移除的参考图同步删除文件，避免遗留孤儿文件。
    for (const url of removed) {
      await rm(getPreviewFilePath(url), { force: true });
    }
    res.json(await buildStyleResponse(style));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "参考图保存失败。" });
  }
});

app.get("/generated-images/:filename", async (req, res, next) => {
  try {
    const filename = path.basename(String(req.params.filename || ""));
    const jobId = filename.replace(/\.[^.]+$/, "");
    const job = await readImageJob(jobId);
    const file = path.join(generatedImageRoot, filename);
    if (!job || !(await fileExists(file))) throw createHttpError(404, "图片不存在。");

    if (!req.adminSession && (!req.userSession || !req.webAccount?.isRegistered)) {
      throw createHttpError(401, "请先注册并登录后再下载原图。", "请先注册并登录后再下载原图。");
    }
    if (!req.adminSession && !accountOwnsPublicRecord(req.webAccount, job)) {
      throw createHttpError(403, "无权访问该原图。");
    }
    if (!req.adminSession) {
      throw createHttpError(404, "图片不存在。");
    }

    res.type(mimeForExtension(path.extname(file).toLowerCase()) || "application/octet-stream");
    res.sendFile(file);
  } catch (error) {
    next(error);
  }
});
app.get("/draw-card-previews/:filename", async (req, res, next) => {
  try {
    const filename = path.basename(String(req.params.filename || ""));
    const match = /^([a-f0-9-]{36})\.webp$/i.exec(filename);
    if (!match || !isSafeImageJobId(match[1])) throw createHttpError(404, "图片不存在。");
    const jobId = match[1];
    const cachedPath = path.join(generatedPreviewRoot, `${jobId}-card.webp`);
    if (!(await fileExists(cachedPath))) {
      const job = await readImageJob(jobId);
      if (!job || String(job.experienceType || "") !== "draw-card") throw createHttpError(404, "图片不存在。");
      const sourceUrl = String(job.result?.imageUrl || "");
      if (!sourceUrl.startsWith("/generated-images/")) throw createHttpError(404, "图片不存在。");
      const sourcePath = path.join(generatedImageRoot, path.basename(sourceUrl));
      if (path.dirname(sourcePath) !== generatedImageRoot || !(await fileExists(sourcePath))) {
        throw createHttpError(404, "图片不存在。");
      }
      const preview = await createPublicPreview(jobId, await readFile(sourcePath), { variant: "card" });
      if (!preview) throw createHttpError(500, "预览图生成失败。");
    }
    res.type("image/webp");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.sendFile(cachedPath);
  } catch (error) {
    next(error);
  }
});
app.use("/order-assets", express.static(orderAssetPublicRoot));
app.use(express.static(path.join(rootDir, "public")));
app.use("/images-small", express.static(miniImageRoot));
// index.html 引用带 hash 的构建产物，必须禁缓存，否则浏览器会运行旧版本前端。
app.use(express.static(path.join(rootDir, "dist"), {
  setHeaders(res, filepath) {
    if (String(filepath).toLowerCase().endsWith(".html")) {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    }
  }
}));

app.use((error, _req, res, next) => {
  if (!error) return next();
  if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ message: `图片太大，请上传不超过 ${Math.round(UPLOAD_FILE_LIMIT_BYTES / 1024 / 1024)}MB 的图片。` });
  }
  if (error.message === "UNSUPPORTED_IMAGE_TYPE") {
    return res.status(400).json({ message: "仅支持 JPG、PNG、WebP 图片。" });
  }
  if (error.status) {
    return res.status(error.status).json({ message: error.publicMessage || error.message });
  }
  console.error(error);
  return res.status(500).json({ message: "服务器暂时不可用，请稍后再试。" });
});

app.use((req, res) => {
  const pathname = req.path || "/";
  if (pathname === "/body-book" || pathname === "/body-book/") {
    return res.redirect(302, "/book");
  }
  if (pathname === "/fridge" || pathname === "/fridge/" || pathname === "/fridge/magnet" || pathname === "/fridge/magnet/") {
    return res.redirect(302, "/");
  }
  if (pathname === "/" || pathname === "/tasks" || pathname === "/clip" || pathname === "/book" || pathname === "/book/" || pathname === "/book/cart" || pathname === "/book/orders" || pathname === "/book/orders/" || pathname.startsWith("/book/orders/") || pathname === "/fridge/orders" || pathname === "/fridge/orders/" || pathname.startsWith("/fridge/orders/") || pathname === "/gallery" || pathname.startsWith("/admin/") || pathname === "/admin") {
    // index.html 引用带 hash 的构建产物，必须禁缓存，否则浏览器会运行旧版本前端。
    res.setHeader("Cache-Control", "no-store");
    return res.sendFile(path.join(rootDir, "dist", "index.html"));
  }
  if (pathname === "/luck" || pathname === "/manage" || pathname === "/batch") {
    return res.redirect(pathname === "/luck" ? "/" : "/admin/login");
  }
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(path.join(rootDir, "dist", "index.html"));
});

async function repairHistoricalCommissionSnapshots() {
  const merchants = await merchantStore.listMerchants();
  const merchantById = Object.fromEntries(merchants.map((merchant) => [merchant.id, merchant]));
  const result = orderStore.backfillMissingCommissionSnapshots({ merchantById });
  if (result.updatedOrderCount > 0) {
    console.log(`Backfilled commission snapshots for ${result.updatedOrderCount} orders.`);
  }
}

void readAppSettings().catch((error) => console.error("Failed to load app settings", error));

app.listen(port, () => {
  console.log(`Prompt gallery listening on http://127.0.0.1:${port}`);
  if (!process.env.ADMIN_USERNAME || !process.env.ADMIN_PASSWORD) {
    console.warn("Admin credentials are missing. Please set ADMIN_USERNAME and ADMIN_PASSWORD in .env.");
  }
  prepareImageJobStorage()
    .then(migrateLegacyGeneratedImages)
    .then(repairHistoricalCommissionSnapshots)
    .then(watchdogStaleRunningJobs)
    .then(() => {
      scheduleImageQueuePump();
      void preparePendingShipmentOrderOriginalBundles();
    })
    .then(readStyles)
    .then(syncMiniProgram)
    .then(() => console.log("Mini program files synced."))
    .catch((error) => console.error("Startup tasks failed.", error));
});

async function readStyles() {
  const styles = JSON.parse(await readFile(dataPath, "utf-8"));
  return Promise.all(
    styles.map(async (style) => {
      const image = style.image || "/style-previews/default/cover.svg";
      const subjectType = normalizeStyleSubjectType(style.subjectType, style);
      const galleryImage = await getWebGalleryImage(style);
      return {
        id: style.id,
        title: normalizeStyleTitle(style.title, style.tags?.join(" / ") || style.label || style.id),
        tags: normalizeTags(style.tags?.length ? style.tags : [style.label, style.description]),
        subjectType,
        drawCardEnabled: normalizeDrawCardEnabled(style.drawCardEnabled, true),
        drawCardWeight: normalizeDrawCardWeight(style.drawCardWeight),
        image,
        imageUpdatedAt: style.imageUpdatedAt || null,
        galleryImage,
        prompt: String(style.prompt || ""),
        useStyleImageAsReference: Boolean(style.useStyleImageAsReference),
        styleReferenceImages: normalizeStyleReferenceImages(style.styleReferenceImages)
      };
    })
  );
}

async function migrateLegacyGeneratedImages() {
  if (!(await fileExists(legacyGeneratedImageRoot))) {
    return;
  }

  await mkdir(generatedImageRoot, { recursive: true });

  const legacyEntries = await readdir(legacyGeneratedImageRoot, { withFileTypes: true });
  const legacyFiles = legacyEntries.filter((entry) => entry.isFile());
  if (!legacyFiles.length) {
    return;
  }

  for (const entry of legacyFiles) {
    const sourcePath = path.join(legacyGeneratedImageRoot, entry.name);
    const targetPath = path.join(generatedImageRoot, entry.name);
    if (!(await fileExists(targetPath))) {
      await copyFile(sourcePath, targetPath);
    }
  }

  const jobs = await listImageJobs();
  let updatedCount = 0;
  for (const job of jobs) {
    const imageUrl = String(job?.result?.imageUrl || "");
    if (!imageUrl.startsWith("/generated-images/")) continue;
    const filename = path.basename(imageUrl);
    const migratedFilePath = path.join(generatedImageRoot, filename);
    if (!(await fileExists(migratedFilePath))) continue;
    const normalizedJob = toPublicImageJob(job);
    await saveImageJob(normalizedJob);
    updatedCount += 1;
  }

  await rm(legacyGeneratedImageRoot, { recursive: true, force: true });

  console.log(`Legacy generated images migrated: ${legacyFiles.length} files, ${updatedCount} jobs normalized.`);
}

async function readStyleGroups() {
  try {
    const groups = JSON.parse(await readFile(styleGroupsPath, "utf-8"));
    return groups.map((group) => normalizeStyleGroup(group));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function saveStyleGroups(groups) {
  await writeFile(styleGroupsPath, `${JSON.stringify(groups, null, 2)}\n`, "utf-8");
}

function normalizeStyleGroup(group, validStyleIds = null) {
  const normalizedIds = Array.isArray(group?.styleIds)
    ? group.styleIds
        .map((styleId) => String(styleId || "").trim())
        .filter(Boolean)
        .filter((styleId, index, list) => list.indexOf(styleId) === index)
    : [];
  const nextStyleIds = validStyleIds ? normalizedIds.filter((styleId) => validStyleIds.has(styleId)) : normalizedIds;

  return {
    id: String(group?.id || `group_${Date.now()}`),
    name: String(group?.name || "").trim() || "鏈懡鍚嶉鏍肩粍",
    styleIds: nextStyleIds,
    size: normalizeStyleGroupSize(group?.size)
  };
}

function normalizeStyleGroupSize(value) {
  const size = String(value || "").trim();
  return STYLE_GROUP_SIZE_OPTIONS.has(size) ? size : DRAW_CARD_DEFAULT_SIZE;
}

function parseCookies(req) {
  const header = String(req.headers?.cookie || "");
  return header.split(/;\s*/).reduce((accumulator, item) => {
    const separator = item.indexOf("=");
    if (separator <= 0) return accumulator;
    const key = item.slice(0, separator).trim();
    const value = item.slice(separator + 1).trim();
    if (key) accumulator[key] = decodeURIComponent(value);
    return accumulator;
  }, {});
}

function serializeCookie(name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Path=${options.path || "/"}`);
  if (options.httpOnly !== false) parts.push("HttpOnly");
  parts.push(`SameSite=${options.sameSite || "Lax"}`);
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

function appendSetCookie(res, cookie) {
  const current = res.getHeader("Set-Cookie");
  if (!current) {
    res.setHeader("Set-Cookie", cookie);
    return;
  }

  res.setHeader("Set-Cookie", Array.isArray(current) ? current.concat(cookie) : [current, cookie]);
}

function setVisitorCookie(req, res, visitorId) {
  appendSetCookie(res, serializeCookie(VISITOR_COOKIE_NAME, visitorId, {
    maxAge: 60 * 60 * 24 * 365,
    secure: shouldUseSecureCookies(req)
  }));
}

function setWebAccountCookie(req, res, accountId) {
  appendSetCookie(res, serializeCookie(WEB_ACCOUNT_COOKIE_NAME, accountId, {
    maxAge: 60 * 60 * 24 * 365,
    secure: shouldUseSecureCookies(req)
  }));
}

function clearWebAccountCookie(req, res) {
  appendSetCookie(res, serializeCookie(WEB_ACCOUNT_COOKIE_NAME, "", {
    maxAge: 0,
    secure: shouldUseSecureCookies(req)
  }));
}

function setWebDeviceCookie(req, res, deviceId) {
  appendSetCookie(res, serializeCookie(WEB_DEVICE_COOKIE_NAME, deviceId, {
    maxAge: 60 * 60 * 24 * 365,
    secure: shouldUseSecureCookies(req)
  }));
}

function setUserSessionCookie(req, res, sessionId) {
  appendSetCookie(res, serializeCookie(USER_SESSION_COOKIE_NAME, sessionId, {
    maxAge: USER_SESSION_TTL_MS / 1000,
    secure: shouldUseSecureCookies(req)
  }));
}

function setWechatOAuthStateCookie(req, res, state) {
  appendSetCookie(res, serializeCookie(WEB_WECHAT_OAUTH_STATE_COOKIE_NAME, state, {
    maxAge: 10 * 60,
    secure: shouldUseSecureCookies(req)
  }));
}

function clearWechatOAuthStateCookie(req, res) {
  appendSetCookie(res, serializeCookie(WEB_WECHAT_OAUTH_STATE_COOKIE_NAME, "", {
    maxAge: 0,
    secure: shouldUseSecureCookies(req)
  }));
}

function clearUserSessionCookie(req, res) {
  appendSetCookie(res, serializeCookie(USER_SESSION_COOKIE_NAME, "", {
    maxAge: 0,
    secure: shouldUseSecureCookies(req)
  }));
}

function setAdminCookie(req, res, sessionId) {
  appendSetCookie(res, serializeCookie(ADMIN_COOKIE_NAME, sessionId, {
    maxAge: ADMIN_SESSION_TTL_MS / 1000,
    secure: shouldUseSecureCookies(req)
  }));
}

function clearAdminCookie(req, res) {
  appendSetCookie(res, serializeCookie(ADMIN_COOKIE_NAME, "", {
    maxAge: 0,
    secure: shouldUseSecureCookies(req)
  }));
}

async function visitorSessionMiddleware(req, res, next) {
  try {
    const cookies = parseCookies(req);
    const current = cookies[VISITOR_COOKIE_NAME];
    const visitorId = isSafeVisitorId(current) ? current : randomUUID();
    req.visitorId = visitorId;
    if (visitorId !== current) setVisitorCookie(req, res, visitorId);
    next();
  } catch (error) {
    next(error);
  }
}

async function webAccountSessionMiddleware(req, res, next) {
  try {
    const cookies = parseCookies(req);
    const accountId = cookies[WEB_ACCOUNT_COOKIE_NAME];
    // 设备标识用于新手奖励限领：清掉账户 cookie 后仍能识别同一设备。
    // 页面导航时下发，保证后续接口请求都带着同一个设备标识；静态资源跳过。
    let deviceId = String(cookies[WEB_DEVICE_COOKIE_NAME] || "");
    if (!isSafeAccountId(deviceId)) {
      deviceId = "";
      const looksLikeStaticAsset = /\.[a-z0-9]{2,8}$/i.test(req.path);
      if (!looksLikeStaticAsset) {
        deviceId = randomUUID();
        setWebDeviceCookie(req, res, deviceId);
      }
    }
    req.webDeviceId = deviceId;
    req.webClientIp = getClientIp(req);
    req.webAccount = isSafeAccountId(accountId) ? commerceStore.readAccount(accountId) : null;
    if (req.webAccount) commerceStore.linkVisitor(req.webAccount.id, req.visitorId);
    // 懒创建：没有 cookie 时不再为每个请求新建 browser_guest 账户。
    // 此前页面 HTML、静态资源、预取请求和爬虫都会各建一个账户，是账户膨胀的主因。
    // 现在由真正需要账户身份的接口调用 req.ensureWebAccount() 按需创建。
    req.ensureWebAccount = async () => {
      if (req.webAccount) return req.webAccount;
      // 小程序只使用微信账户，不为未授权用户创建访客账户。
      const isMiniProgramRequest = String(req.get("X-PetPaint-Client") || "").toLowerCase() === "miniprogram";
      const isPublicAvatarRequest = req.path.startsWith("/api/public/account-avatars/") || req.path.startsWith("/account-avatars/");
      if (isMiniProgramRequest || isPublicAvatarRequest) return null;
      // 爬虫不需要账户，避免脚本反复领取新手奖励。
      const userAgent = String(req.get("user-agent") || "").toLowerCase();
      const looksLikeBot = /\b(bot|crawler|spider|scrapy|curl|wget|python-requests|headless|slurp|bingpreview|facebookexternalhit|semrush|ahrefs|bytespider|yandex|baiduspider|petalbot|gptbot|claudebot|ccbot)\b/.test(userAgent);
      if (looksLikeBot) return null;
      const settings = await readAppSettings();
      // 扫码进入的访客：新客奖励由绑定商户代付；未绑定商户仍由平台出资。
      const visitorState = await getVisitorState(req);
      const signupStoreOwner = getActiveVisitorStoreOwner(visitorState);
      req.webAccount = commerceStore.createOrGetBrowserAccount({
        visitorId: req.visitorId,
        signupCredits: settings.defaultCoinBonus,
        signupBeans: settings.defaultBeanBonus,
        clientIp: req.webClientIp,
        deviceId: req.webDeviceId,
        signupFunderAccountId: signupStoreOwner?.storeOwnerAccountId || ""
      });
      setWebAccountCookie(req, res, req.webAccount.id);
      return req.webAccount;
    };
    next();
  } catch (error) {
    next(error);
  }
}

async function handleGetPublicExperienceSessionReference(req, res, experienceType) {
  const config = getPublicExperienceConfig(experienceType);
  try {
    const session = await readDrawCardSession(req.params.sessionId);
    if (!session || normalizePublicExperienceType(session.experienceType) !== config.experienceType) {
      return res.status(404).json({ message: config.missingSessionMessage });
    }
    assertVisitorOwnsSession(req, session, config);

    const reference = await readPublicExperienceSessionReference(session);
    res.setHeader("Cache-Control", "private, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type(reference.mimeType);
    res.sendFile(reference.file);
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ message: error.publicMessage || "读取参考图失败，请稍后再试。" });
  }
}

async function userSessionMiddleware(req, res, next) {
  try {
    const cookies = parseCookies(req);
    const sessionId = cookies[USER_SESSION_COOKIE_NAME];
    req.userSession = sessionId && isSafeAccountId(sessionId) ? commerceStore.readUserSession(sessionId) : null;
    if (!req.userSession) {
      if (sessionId) clearUserSessionCookie(req, res);
      return next();
    }
    req.webAccount = req.userSession.account;
    commerceStore.linkVisitor(req.webAccount.id, req.visitorId);
    if (req.webAccount.accountStatus === "disabled") req.accountDisabled = true;
    return next();
  } catch (error) {
    return next(error);
  }
}

function shouldUseSecureCookies(req) {
  const forwardedProto = String(req?.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  if (forwardedProto === "https") return true;
  if (req?.secure) return true;
  if (req?.socket?.encrypted) return true;
  return false;
}

async function adminSessionMiddleware(req, _res, next) {
  try {
    const cookies = parseCookies(req);
    const sessionId = cookies[ADMIN_COOKIE_NAME];
    req.adminSession = sessionId && isSafeAdminSessionId(sessionId) ? await readAdminSession(sessionId) : null;
    next();
  } catch (error) {
    next(error);
  }
}

function requireAdmin(req, _res, next) {
  if (!req.adminSession) {
    return next(createHttpError(401, "请先登录后台。"));
  }
  return next();
}

function createHttpError(status, publicMessage) {
  const error = new Error(publicMessage);
  error.status = status;
  error.publicMessage = publicMessage;
  return error;
}

function getClientIp(req) {
  // nginx 会用 $remote_addr 覆盖 X-Real-IP，优先使用它，避免客户端伪造 X-Forwarded-For
  // 绕过按 IP 的新手奖励限领。没有反向代理时退回 XFF 最后一跳 / socket 地址。
  const realIp = String(req.headers["x-real-ip"] || "").trim();
  if (realIp) return realIp;
  const forwardedChain = String(req.headers["x-forwarded-for"] || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (forwardedChain.length) return forwardedChain[forwardedChain.length - 1];
  return String(req.socket?.remoteAddress || "") || "unknown";
}

function pruneTimestamps(store, key, windowMs, now) {
  const existing = store.get(key) || [];
  const next = existing.filter((timestamp) => now - timestamp < windowMs);
  store.set(key, next);
  return next;
}

function enforcePublicRateLimits(req) {
  const now = Date.now();
  const visitorEntries = pruneTimestamps(visitorRequestLog, req.visitorId, VISITOR_RATE_WINDOW_MS, now);
  if (visitorEntries.length >= VISITOR_RATE_LIMIT) {
    throw createHttpError(429, "当前操作过于频繁，请稍后再试。");
  }
  visitorEntries.push(now);

  const ip = getClientIp(req);
  const ipEntries = pruneTimestamps(ipRequestLog, ip, IP_RATE_WINDOW_MS, now);
  if (ipEntries.length >= IP_RATE_LIMIT) {
    throw createHttpError(429, "当前网络请求过于频繁，请稍后再试。");
  }
  ipEntries.push(now);
}

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readJsonStringFieldFromText(text, fieldName) {
  const pattern = new RegExp(`"${escapeRegExp(fieldName)}"\\s*:\\s*"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"`);
  const match = String(text || "").match(pattern);
  if (!match) return "";
  try {
    return JSON.parse(`"${match[1]}"`);
  } catch {
    return String(match[1] || "");
  }
}

function readJsonNullableStringFieldFromText(text, fieldName) {
  const pattern = new RegExp(`"${escapeRegExp(fieldName)}"\\s*:\\s*(null|"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)")`);
  const match = String(text || "").match(pattern);
  if (!match) return null;
  if (match[1] === "null") return null;
  try {
    return JSON.parse(`"${match[2]}"`);
  } catch {
    return String(match[2] || "");
  }
}

function readJsonNumberFieldFromText(text, fieldName) {
  const pattern = new RegExp(`"${escapeRegExp(fieldName)}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`);
  const match = String(text || "").match(pattern);
  if (!match) return NaN;
  return Number(match[1]);
}

function readJsonRawValueFromText(text, fieldName) {
  const pattern = new RegExp(`"${escapeRegExp(fieldName)}"\\s*:\\s*(null|true|false|-?\\d+(?:\\.\\d+)?|"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)")`);
  const match = String(text || "").match(pattern);
  return match?.[1] || "";
}

function pickLatestIsoString(...values) {
  return values
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .sort((left, right) => left.localeCompare(right))
    .at(-1) || "";
}

function pickEarliestIsoString(...values) {
  return values
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .sort((left, right) => left.localeCompare(right))[0] || "";
}

async function inferVisitorStateFromArtifacts(visitorId, currentText = "") {
  const [settings, inviteCodes] = await Promise.all([readAppSettings(), readInviteCodes()]);
  const anonymousQuotaLimit = normalizeAnonymousQuotaLimit(settings?.anonymousQuotaLimit);
  const matchingInvites = inviteCodes
    .filter((invite) => Array.isArray(invite?.redeemedByVisitorIds) && invite.redeemedByVisitorIds.map(String).includes(visitorId))
    .sort((left, right) => String(left.updatedAt || "").localeCompare(String(right.updatedAt || "")));
  const invitedAtFromInvite = matchingInvites[0]?.updatedAt || "";
  const recoveredInviteQuotaBonus = matchingInvites.reduce((sum, invite) => sum + normalizeInviteQuotaBonus(invite?.quotaBonus), 0);
  const chargedDrawCardSessionIds = [];
  let recoveredChargedQuotaUsed = 0;
  let latestDrawCardActivityAt = "";
  let earliestDrawCardCreatedAt = "";

  await mkdir(drawCardSessionRoot, { recursive: true });
  const drawCardEntries = await readdir(drawCardSessionRoot, { withFileTypes: true });
  for (const entry of drawCardEntries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const text = await readFile(path.join(drawCardSessionRoot, entry.name), "utf-8");
    if (!text.includes(`"ownerVisitorId": "${visitorId}"`)) continue;

    const sessionId = readJsonStringFieldFromText(text, "sessionId") || entry.name.replace(/\.json$/, "");
    const quotaChargedAt = readJsonRawValueFromText(text, "quotaChargedAt");
    if (sessionId && quotaChargedAt && quotaChargedAt !== "null") {
      chargedDrawCardSessionIds.push(sessionId);
      const quotaChargedCount = readJsonNumberFieldFromText(text, "quotaChargedCount");
      recoveredChargedQuotaUsed += Number.isFinite(quotaChargedCount) ? Math.max(0, Math.round(quotaChargedCount)) : 1;
    }

    latestDrawCardActivityAt = pickLatestIsoString(
      latestDrawCardActivityAt,
      readJsonStringFieldFromText(text, "updatedAt"),
      readJsonStringFieldFromText(text, "completedAt"),
      readJsonStringFieldFromText(text, "createdAt")
    );
    earliestDrawCardCreatedAt = pickEarliestIsoString(
      earliestDrawCardCreatedAt,
      readJsonStringFieldFromText(text, "createdAt")
    );
  }

  let latestVisitActivityAt = "";
  let earliestVisitCreatedAt = "";
  let activeVisitSessionId = "";
  let sourceMerchantId = readJsonStringFieldFromText(currentText, "sourceMerchantId");
  let sourceMerchantName = readJsonStringFieldFromText(currentText, "sourceMerchantName");
  let storeOwnerAccountId = readJsonStringFieldFromText(currentText, "storeOwnerAccountId");
  let storeOwnerName = readJsonStringFieldFromText(currentText, "storeOwnerName");
  let storeOwnerWechatId = readJsonStringFieldFromText(currentText, "storeOwnerWechatId");

  await mkdir(visitSessionRoot, { recursive: true });
  const visitEntries = await readdir(visitSessionRoot, { withFileTypes: true });
  for (const entry of visitEntries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const text = await readFile(path.join(visitSessionRoot, entry.name), "utf-8");
    if (!text.includes(`"visitorId": "${visitorId}"`)) continue;

    const status = readJsonStringFieldFromText(text, "status");
    const updatedAt = pickLatestIsoString(
      readJsonStringFieldFromText(text, "updatedAt"),
      readJsonStringFieldFromText(text, "endedAt"),
      readJsonStringFieldFromText(text, "lastHeartbeatAt"),
      readJsonStringFieldFromText(text, "startedAt")
    );
    if (updatedAt && updatedAt >= latestVisitActivityAt) {
      latestVisitActivityAt = updatedAt;
      if (status === "active") {
        activeVisitSessionId = readJsonStringFieldFromText(text, "sessionId");
      }
      sourceMerchantId = readJsonStringFieldFromText(text, "sourceMerchantId") || sourceMerchantId;
      sourceMerchantName = readJsonStringFieldFromText(text, "sourceMerchantName") || sourceMerchantName;
    }
    earliestVisitCreatedAt = pickEarliestIsoString(
      earliestVisitCreatedAt,
      readJsonStringFieldFromText(text, "createdAt"),
      readJsonStringFieldFromText(text, "startedAt")
    );
  }

  const uniqueChargedSessionIds = [...new Set(chargedDrawCardSessionIds)];
  const recoveredQuotaLimit = readJsonNumberFieldFromText(currentText, "quotaLimit");
  const recoveredQuotaUsed = readJsonNumberFieldFromText(currentText, "quotaUsed");
  const recoveredCreatedAt = readJsonStringFieldFromText(currentText, "createdAt");
  const recoveredUpdatedAt = readJsonStringFieldFromText(currentText, "updatedAt");
  const recoveredLastActiveAt = readJsonStringFieldFromText(currentText, "lastActiveAt");
  const recoveredContactMessage = readJsonStringFieldFromText(currentText, "contactMessage");
  const recoveredSourceClaimedAt = readJsonNullableStringFieldFromText(currentText, "sourceClaimedAt");
  const recoveredSourceExpiresAt = readJsonNullableStringFieldFromText(currentText, "sourceExpiresAt");
  const recoveredStoreOwnerClaimedAt = readJsonNullableStringFieldFromText(currentText, "storeOwnerClaimedAt");
  const recoveredStoreOwnerExpiresAt = readJsonNullableStringFieldFromText(currentText, "storeOwnerExpiresAt");
  const createdAt = pickEarliestIsoString(recoveredCreatedAt, invitedAtFromInvite, earliestVisitCreatedAt, earliestDrawCardCreatedAt) || new Date().toISOString();
  const updatedAt = pickLatestIsoString(recoveredUpdatedAt, latestVisitActivityAt, latestDrawCardActivityAt, invitedAtFromInvite, createdAt) || createdAt;
  const lastActiveAt = pickLatestIsoString(recoveredLastActiveAt, latestVisitActivityAt, latestDrawCardActivityAt, updatedAt) || updatedAt;

  return {
    visitorId,
    tier: "anonymous",
    quotaLimit: Number.isFinite(recoveredQuotaLimit)
      ? Math.max(0, Math.round(recoveredQuotaLimit))
      : anonymousQuotaLimit + recoveredInviteQuotaBonus,
    quotaUsed: Math.max(recoveredChargedQuotaUsed, uniqueChargedSessionIds.length, Number.isFinite(recoveredQuotaUsed) ? Math.max(0, Math.round(recoveredQuotaUsed)) : 0),
    chargedDrawCardSessionIds: uniqueChargedSessionIds,
    sourceMerchantId,
    sourceMerchantName,
    sourceClaimedAt: recoveredSourceClaimedAt,
    sourceExpiresAt: recoveredSourceExpiresAt,
    storeOwnerAccountId,
    storeOwnerName,
    storeOwnerWechatId,
    storeOwnerClaimedAt: recoveredStoreOwnerClaimedAt,
    storeOwnerExpiresAt: recoveredStoreOwnerExpiresAt,
    invitedAt: null,
    contactMessage: recoveredContactMessage || DEFAULT_CONTACT_MESSAGE,
    lastActiveAt,
    activeVisitSessionId,
    createdAt,
    updatedAt
  };
}

async function backupCorruptedVisitorStateFile(visitorId) {
  const sourcePath = getVisitorStatePath(visitorId);
  const destinationPath = path.join(visitorStateRoot, `${visitorId}.corrupt-${formatFilenameDate(new Date())}.bak`);
  await copyFile(sourcePath, destinationPath);
  return destinationPath;
}

async function recoverCorruptedVisitorState(visitorId, rawText, parseError) {
  const backupPath = await backupCorruptedVisitorStateFile(visitorId);
  const recoveredVisitor = await saveVisitorState(await inferVisitorStateFromArtifacts(visitorId, rawText));
  console.warn(`Recovered corrupted visitor state for ${visitorId}. Backup: ${backupPath}`);
  if (parseError) {
    console.warn(parseError);
  }
  return recoveredVisitor;
}

async function readVisitorState(visitorId) {
  if (!isSafeVisitorId(visitorId)) return null;
  try {
    const rawText = await readFile(getVisitorStatePath(visitorId), "utf-8");
    try {
      return normalizeVisitorState(JSON.parse(rawText));
    } catch (error) {
      return recoverCorruptedVisitorState(visitorId, rawText, error);
    }
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function saveVisitorState(visitor) {
  await mkdir(visitorStateRoot, { recursive: true });
  const safeVisitor = normalizeVisitorState(visitor);
  await writeFile(getVisitorStatePath(safeVisitor.visitorId), `${JSON.stringify(safeVisitor, null, 2)}\n`, "utf-8");
  return safeVisitor;
}

function normalizeVisitorState(visitor) {
  // Redeeming a legacy invite code only grants a quota bonus; it is not a
  // referral relationship. Only registered accounts can be marked invited.
  const tier = "anonymous";
  const quotaLimit = Number(visitor?.quotaLimit || DEFAULT_VISITOR_ANONYMOUS_LIMIT);
  const quotaUsed = Math.max(0, Number(visitor?.quotaUsed || 0));
  const chargedDrawCardSessionIds = Array.isArray(visitor?.chargedDrawCardSessionIds)
    ? visitor.chargedDrawCardSessionIds.map((sessionId) => String(sessionId || "")).filter(Boolean)
    : [];
  const rawSourceExpiresAt = visitor?.sourceExpiresAt || null;
  const sourceExpiresAtTime = rawSourceExpiresAt ? new Date(rawSourceExpiresAt).getTime() : NaN;
  const sourceIsActive = Number.isFinite(sourceExpiresAtTime) && sourceExpiresAtTime > Date.now();
  const rawStoreOwnerExpiresAt = visitor?.storeOwnerExpiresAt || null;
  const storeOwnerExpiresAtTime = rawStoreOwnerExpiresAt ? new Date(rawStoreOwnerExpiresAt).getTime() : NaN;
  const storeOwnerIsActive = Number.isFinite(storeOwnerExpiresAtTime) && storeOwnerExpiresAtTime > Date.now();
  return {
    visitorId: String(visitor?.visitorId || randomUUID()),
    tier,
    quotaLimit,
    quotaUsed,
    chargedDrawCardSessionIds,
    sourceMerchantId: sourceIsActive ? String(visitor?.sourceMerchantId || "").trim() : "",
    sourceMerchantName: sourceIsActive ? String(visitor?.sourceMerchantName || "").trim() : "",
    sourceClaimedAt: sourceIsActive ? visitor?.sourceClaimedAt || null : null,
    sourceExpiresAt: sourceIsActive ? rawSourceExpiresAt : null,
    storeOwnerAccountId: storeOwnerIsActive ? String(visitor?.storeOwnerAccountId || "").trim() : "",
    storeOwnerName: storeOwnerIsActive ? String(visitor?.storeOwnerName || "").trim() : "",
    storeOwnerWechatId: storeOwnerIsActive ? String(visitor?.storeOwnerWechatId || "").trim() : "",
    storeOwnerClaimedAt: storeOwnerIsActive ? visitor?.storeOwnerClaimedAt || null : null,
    storeOwnerExpiresAt: storeOwnerIsActive ? rawStoreOwnerExpiresAt : null,
    invitedAt: null,
    contactMessage: String(visitor?.contactMessage || DEFAULT_CONTACT_MESSAGE),
    lastActiveAt: visitor?.lastActiveAt || visitor?.updatedAt || visitor?.createdAt || new Date().toISOString(),
    activeVisitSessionId: isSafeVisitSessionId(visitor?.activeVisitSessionId) ? String(visitor.activeVisitSessionId) : "",
    createdAt: visitor?.createdAt || new Date().toISOString(),
    updatedAt: visitor?.updatedAt || new Date().toISOString()
  };
}

async function readVisitSession(sessionId) {
  if (!isSafeVisitSessionId(sessionId)) return null;
  try {
    return normalizeVisitSession(JSON.parse(await readFile(getVisitSessionPath(sessionId), "utf-8")));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (error instanceof SyntaxError) {
      console.warn(`Ignoring malformed visit-session file: ${sessionId}`);
      return null;
    }
    throw error;
  }
}

async function saveVisitSession(session) {
  await mkdir(visitSessionRoot, { recursive: true });
  const safeSession = normalizeVisitSession(session);
  await writeFile(getVisitSessionPath(safeSession.sessionId), `${JSON.stringify(safeSession, null, 2)}\n`, "utf-8");
  return safeSession;
}

async function listVisitSessions() {
  await mkdir(visitSessionRoot, { recursive: true });
  const entries = await readdir(visitSessionRoot, { withFileTypes: true });
  const sessions = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => readVisitSession(entry.name.replace(/\.json$/, "")))
  );
  return sessions.filter(Boolean);
}

function normalizeVisitSessionRoute(route) {
  const current = String(route || "").trim();
  if (!current) return "/";
  if (!current.startsWith("/")) return `/${current}`;
  return current.slice(0, 200);
}

function parseIsoTime(value) {
  const time = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(time) ? time : NaN;
}

function computeElapsedSeconds(startedAt, endedAt) {
  const startedAtMs = parseIsoTime(startedAt);
  const endedAtMs = parseIsoTime(endedAt);
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(endedAtMs)) return null;
  return Math.max(0, Math.round((endedAtMs - startedAtMs) / 1000));
}

function getVisitSessionLastActivityAt(session) {
  if (!session) return null;
  return session.lastHeartbeatAt || session.endedAt || session.startedAt || session.updatedAt || session.createdAt || null;
}

async function resolveVisitSessionSource(rawSource, currentAccount) {
  const requestedType = String(rawSource?.type || "").trim().toLowerCase();
  const token = String(rawSource?.token || "").trim();
  const currentAccountId = String(currentAccount?.id || "");
  if (requestedType === "invite" && token) {
    const referral = commerceStore.resolveReferralLink(token);
    if (referral?.referrerAccountId && referral.referrerAccountId !== currentAccountId) {
      return { type: "invite", accountId: String(referral.referrerAccountId) };
    }
  }
  if (requestedType === "share" && token) {
    try {
      const sharedSession = await findSharedBodyBookSession(token);
      const owner = commerceStore.readAccount(sharedSession.ownerAccountId);
      if (owner?.isRegistered && owner.id !== currentAccountId) {
        return { type: "share", accountId: String(owner.id) };
      }
    } catch {}
  }
  return { type: "organic", accountId: "" };
}

function normalizeVisitSession(session) {
  const now = new Date().toISOString();
  const startedAt = session?.startedAt || session?.createdAt || now;
  const lastHeartbeatAt = session?.lastHeartbeatAt || startedAt;
  const status = ["active", "ended", "timed_out"].includes(String(session?.status || "").trim())
    ? String(session.status || "").trim()
    : "active";
  const endedAt = status === "active" ? null : session?.endedAt || lastHeartbeatAt || startedAt;
  const durationSeconds = status === "active"
    ? null
    : (() => {
        const next = Number(session?.durationSeconds);
        if (Number.isFinite(next)) return Math.max(0, Math.round(next));
        return computeElapsedSeconds(startedAt, endedAt);
      })();

  return {
    sessionId: String(session?.sessionId || randomUUID()),
    visitorId: String(session?.visitorId || ""),
    accountId: String(session?.accountId || ""),
    sourceType: ["invite", "share", "organic"].includes(String(session?.sourceType || "").trim()) ? String(session.sourceType).trim() : "organic",
    sourceAccountId: String(session?.sourceAccountId || ""),
    experienceType: normalizePublicExperienceType(session?.experienceType),
    route: normalizeVisitSessionRoute(session?.route),
    browser: normalizeBrowserDescription(session?.browser),
    sourceMerchantId: String(session?.sourceMerchantId || "").trim(),
    sourceMerchantName: String(session?.sourceMerchantName || "").trim(),
    startedAt,
    lastHeartbeatAt,
    endedAt,
    durationSeconds,
    status,
    createdAt: session?.createdAt || startedAt,
    updatedAt: session?.updatedAt || endedAt || lastHeartbeatAt || startedAt
  };
}

async function finalizeVisitSession(session, { status = "ended", endedAt = "", updatedAt = "" } = {}) {
  const current = normalizeVisitSession(session);
  if (current.status !== "active") return current;
  const nextUpdatedAt = updatedAt || new Date().toISOString();
  const safeEndedAt = endedAt || (status === "timed_out" ? current.lastHeartbeatAt || current.startedAt : nextUpdatedAt);
  const nextSession = await saveVisitSession({
    ...current,
    endedAt: safeEndedAt,
    durationSeconds: computeElapsedSeconds(current.startedAt, safeEndedAt),
    status,
    updatedAt: nextUpdatedAt
  });

  const visitor = await readVisitorState(current.visitorId);
  if (visitor?.activeVisitSessionId === current.sessionId) {
    await saveVisitorState({
      ...visitor,
      activeVisitSessionId: "",
      lastActiveAt: getVisitSessionLastActivityAt(nextSession) || visitor.lastActiveAt || visitor.updatedAt,
      updatedAt: nextUpdatedAt
    });
  }

  return nextSession;
}

async function closeTimedOutVisitSessions(referenceTime = Date.now()) {
  const sessions = await listVisitSessions();
  const nowMs = Number(referenceTime);
  const timedOutSessions = sessions.filter((session) => {
    if (session.status !== "active") return false;
    const lastActivityAtMs = parseIsoTime(getVisitSessionLastActivityAt(session));
    if (!Number.isFinite(lastActivityAtMs)) return false;
    return nowMs - lastActivityAtMs >= VISIT_SESSION_TIMEOUT_MS;
  });

  await Promise.all(
    timedOutSessions.map((session) =>
      finalizeVisitSession(session, {
        status: "timed_out",
        endedAt: session.lastHeartbeatAt || session.startedAt || new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString()
      })
    )
  );
}

async function getVisitorState(req) {
  const existing = await readVisitorState(req.visitorId);
  if (existing) return existing;
  const now = new Date().toISOString();
  const settings = await readAppSettings();
  return saveVisitorState({
    visitorId: req.visitorId,
    tier: "anonymous",
    quotaLimit: normalizeAnonymousQuotaLimit(settings.anonymousQuotaLimit),
    quotaUsed: 0,
    invitedAt: null,
    contactMessage: DEFAULT_CONTACT_MESSAGE,
    createdAt: now,
    updatedAt: now
  });
}

async function readAppSettings() {
  try {
    const parsed = JSON.parse(await readFile(appSettingsPath, "utf-8"));
    const settings = normalizeAppSettings(parsed);
    commerceStore.configureReferralRates(settings);
    return settings;
  } catch (error) {
    if (error.code === "ENOENT") {
      const settings = normalizeAppSettings({});
      commerceStore.configureReferralRates(settings);
      return settings;
    }
    throw error;
  }
}

async function saveAppSettings(settings) {
  const safeSettings = normalizeAppSettings(settings);
  await writeFile(appSettingsPath, `${JSON.stringify(safeSettings, null, 2)}\n`, "utf-8");
  commerceStore.configureReferralRates(safeSettings);
  return safeSettings;
}

async function readStoredApiProviders() {
  return readStoredApiProvidersSync();
}

async function saveStoredApiProviders(providers) {
  const safeProviders = normalizeStoredApiProviders(providers);
  await writeFile(apiProviderDataPath, `${JSON.stringify(safeProviders, null, 2)}\n`, "utf-8");
  return safeProviders;
}

function normalizeAppSettings(settings) {
  return {
    anonymousQuotaLimit: normalizeAnonymousQuotaLimit(settings?.anonymousQuotaLimit),
    defaultCoinBonus: normalizeWalletBonus(settings?.defaultCoinBonus, WEB_SIGNUP_CREDITS),
    defaultBeanBonus: normalizeWalletBonus(settings?.defaultBeanBonus, WEB_SIGNUP_BEANS),
    coinPurchaseUnitPriceCents: normalizeVirtualCreditUnitPriceCents(settings?.coinPurchaseUnitPriceCents, DEFAULT_COIN_PURCHASE_UNIT_PRICE_CENTS),
    merchantCoinPurchaseUnitPriceCents: normalizeVirtualCreditUnitPriceCents(settings?.merchantCoinPurchaseUnitPriceCents, DEFAULT_MERCHANT_COIN_PURCHASE_UNIT_PRICE_CENTS),
    beanPurchaseUnitPriceCents: normalizeVirtualCreditUnitPriceCents(settings?.beanPurchaseUnitPriceCents, DEFAULT_BEAN_PURCHASE_UNIT_PRICE_CENTS),
    referralStandardRateBps: normalizeReferralRateBps(settings?.referralStandardRateBps, DEFAULT_REFERRAL_STANDARD_RATE_BPS),
    referralInfluencerRateBps: normalizeReferralRateBps(settings?.referralInfluencerRateBps, DEFAULT_REFERRAL_INFLUENCER_RATE_BPS),
    defaultImageProviderId: normalizeImageProviderId(settings?.defaultImageProviderId),
    fridgeMagnetOrderingEnabled: settings?.fridgeMagnetOrderingEnabled === true,
    fridgeMagnetUnitPriceCents: normalizeMoneyCents(settings?.fridgeMagnetUnitPriceCents, DEFAULT_FRIDGE_MAGNET_UNIT_PRICE_CENTS),
    onsiteUnitPriceCents: normalizeMoneyCents(settings?.onsiteUnitPriceCents, DEFAULT_ONSITE_UNIT_PRICE_CENTS),
    singleItemShippingFeeCents: normalizeMoneyCents(settings?.singleItemShippingFeeCents, DEFAULT_SINGLE_ITEM_SHIPPING_FEE_CENTS),
    bodyBookOrderingEnabled: settings?.bodyBookOrderingEnabled === true,
    bodyBookPriceCents: normalizeMoneyCents(settings?.bodyBookPriceCents, DEFAULT_BODY_BOOK_PRICE_CENTS),
    bodyBookShippingFeeCents: normalizeMoneyCents(settings?.bodyBookShippingFeeCents, DEFAULT_BODY_BOOK_SHIPPING_FEE_CENTS),
    paymentMode: normalizeOrderPaymentMode(settings?.paymentMode),
    onsitePaymentMode: normalizeOnsitePaymentMode(settings?.onsitePaymentMode),
    manualPaymentExpireDays: normalizeManualPaymentExpireDays(settings?.manualPaymentExpireDays),
    contactWechatId: normalizeContactWechatId(settings?.contactWechatId)
  };
}

function normalizeAnonymousQuotaLimit(value) {
  const next = Number(value);
  if (!Number.isFinite(next)) return DEFAULT_VISITOR_ANONYMOUS_LIMIT;
  return Math.min(Math.max(Math.round(next), 1), 50);
}

function normalizeInviteBonus(value, fallback = 5) {
  const next = Number(value);
  if (!Number.isFinite(next)) return fallback;
  return Math.min(Math.max(Math.round(next), 0), 999);
}

function normalizeBrowserDescription(value) {
  const browser = String(value || "").trim();
  return browser.slice(0, 80);
}

function describeRequestBrowser(req) {
  const userAgent = String(req?.headers?.["user-agent"] || "");
  if (!userAgent) return "未知浏览器";
  const platform = /Android/i.test(userAgent)
    ? "Android"
    : /iPhone|iPad|iPod/i.test(userAgent)
      ? "iOS"
      : /Windows/i.test(userAgent)
        ? "Windows"
        : /Macintosh/i.test(userAgent)
          ? "macOS"
          : "其他";
  const browser = /MicroMessenger/i.test(userAgent)
    ? "微信"
    : /Edg\//i.test(userAgent)
      ? "Edge"
      : /CriOS/i.test(userAgent)
        ? "Chrome"
        : /Chrome\//i.test(userAgent)
          ? "Chrome"
          : /Firefox\//i.test(userAgent)
            ? "Firefox"
            : /Safari\//i.test(userAgent)
              ? "Safari"
              : "其他浏览器";
  return `${browser} · ${platform}`;
}

function normalizeWalletBonus(value, fallback) {
  const next = Number(value);
  if (!Number.isFinite(next)) return fallback;
  return Math.min(Math.max(Math.round(next), 0), 999);
}

function normalizeInviteQuotaBonus(value) {
  return normalizeInviteBonus(value, VISITOR_INVITE_BONUS);
}

function normalizeApiProviderId(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 48);
}

function normalizeApiProviderName(value, fallback = "") {
  const next = String(value || "").trim();
  return next || String(fallback || "").trim();
}

function normalizeApiProviderBaseUrl(value) {
  return String(value || "").trim().replace(/\/+$/g, "");
}

function normalizeApiProviderModel(value, fallback) {
  const next = String(value || "").trim();
  return next || fallback;
}

function normalizeApiProviderRoute(value, fallback = "images") {
  const next = String(value || "").trim().toLowerCase();
  if (next === "responses") return "responses";
  if (next === "chat_completions" || next === "chat-completions" || next === "chat") return "chat_completions";
  if (next === "ark_images" || next === "ark-images" || next === "ark" || next === "volc_ark" || next === "doubao_images") return "ark_images";
  if (next === "images") return "images";
  return fallback;
}

function normalizeImageFailoverMode(value, fallback = "auto") {
  const next = String(value || "").trim().toLowerCase();
  if (["stop", "strict", "error", "disabled", "off"].includes(next)) return "stop";
  if (["auto", "fallback", "on", "enabled"].includes(next)) return "auto";
  return fallback;
}

function normalizeApiProviderEnabled(value, fallback = true) {
  if (value === undefined || value === null || value === "") return Boolean(fallback);
  if (typeof value === "boolean") return value;
  const next = String(value || "").trim().toLowerCase();
  if (["false", "0", "no", "off", "disabled"].includes(next)) return false;
  if (["true", "1", "yes", "on", "enabled"].includes(next)) return true;
  return Boolean(fallback);
}

function parseProviderIdList(value) {
  return String(value || "")
    .split(",")
    .map((item) => normalizeApiProviderId(item))
    .filter(Boolean)
    .filter((item, index, list) => list.indexOf(item) === index);
}

function normalizeStoredApiProvider(provider) {
  const id = normalizeApiProviderId(provider?.id);
  if (!id) return null;

  return {
    id,
    name: normalizeApiProviderName(provider?.name, id),
    baseUrl: normalizeApiProviderBaseUrl(provider?.baseUrl),
    apiKey: String(provider?.apiKey || "").trim(),
    model: normalizeApiProviderModel(provider?.model, process.env.OPENAI_IMAGE_MODEL || "gpt-image-2"),
    route: normalizeApiProviderRoute(provider?.route, "images"),
    visionModel: normalizeApiProviderModel(provider?.visionModel, process.env.OPENAI_VISION_MODEL || DEFAULT_SUBJECT_CLASSIFIER_MODEL),
    enabled: normalizeApiProviderEnabled(provider?.enabled, true)
  };
}

function normalizeStoredApiProviders(providers) {
  if (!Array.isArray(providers)) return [];

  const normalized = [];
  const seenIds = new Set();

  providers.forEach((provider) => {
    const safeProvider = normalizeStoredApiProvider(provider);
    if (!safeProvider || seenIds.has(safeProvider.id)) return;
    seenIds.add(safeProvider.id);
    normalized.push(safeProvider);
  });

  return normalized;
}

function readStoredApiProvidersSync() {
  try {
    if (!existsSync(apiProviderDataPath)) return [];
    const parsed = JSON.parse(readFileSync(apiProviderDataPath, "utf-8"));
    return normalizeStoredApiProviders(parsed);
  } catch (error) {
    console.warn("Failed to read stored API providers.", error?.message || error);
    return [];
  }
}

function createPublicError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  error.publicMessage = message;
  return error;
}

function normalizeAdminApiProviderPayload(payload, options = {}) {
  const providerId = normalizeApiProviderId(options.providerId || payload?.id);
  if (!providerId) {
    throw createPublicError("供应商 ID 只能包含字母、数字、- 和 _。");
  }

  const safeProvider = normalizeStoredApiProvider({
    ...payload,
    id: providerId
  });

  if (!safeProvider) {
    throw createPublicError("供应商配置无效。");
  }

  if (safeProvider.enabled) {
    if (!safeProvider.baseUrl) {
      throw createPublicError("启用中的供应商必须填写 Base URL。");
    }
    if (!isUsableApiKey(safeProvider.apiKey)) {
      throw createPublicError("启用中的供应商必须填写有效的 API Key。");
    }
  }

  return safeProvider;
}

function getApiProviderSourceLabel(source) {
  if (source === "env") return ".env";
  if (source === "env+page") return "页面覆盖 .env";
  return "页面配置";
}

function toAdminApiProvider(provider) {
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    model: provider.model,
    route: provider.route,
    visionModel: provider.visionModel,
    enabled: provider.enabled !== false,
    source: provider.source,
    sourceLabel: getApiProviderSourceLabel(provider.source),
    hasEnvFallback: provider.hasEnvFallback === true
  };
}

function getImageProviderFailoverMode() {
  return "auto";
}

function mergeConfiguredProviders(envProviders, storedProviders) {
  const mergedProviders = [];
  const storedById = new Map((storedProviders || []).map((provider) => [provider.id, provider]));

  (envProviders || []).forEach((envProvider) => {
    const override = storedById.get(envProvider.id);
    if (override) {
      storedById.delete(envProvider.id);
    }

    mergedProviders.push({
      ...envProvider,
      ...(override || {}),
      id: envProvider.id,
      name: normalizeApiProviderName(override?.name, envProvider.name),
      baseUrl: normalizeApiProviderBaseUrl(override?.baseUrl || envProvider.baseUrl),
      apiKey: String(override?.apiKey || envProvider.apiKey || "").trim(),
      model: normalizeApiProviderModel(override?.model, envProvider.model),
      route: normalizeApiProviderRoute(override?.route, envProvider.route),
      visionModel: normalizeApiProviderModel(override?.visionModel, envProvider.visionModel),
      enabled: override ? override.enabled !== false : envProvider.enabled !== false,
      source: override ? "env+page" : "env",
      hasEnvFallback: true
    });
  });

  storedById.forEach((provider) => {
    mergedProviders.push({
      ...provider,
      source: "page",
      hasEnvFallback: false
    });
  });

  return mergedProviders;
}

function getAdminApiProviderConfigs() {
  return mergeConfiguredProviders(getEnvImageProviders(), readStoredApiProvidersSync()).map(toAdminApiProvider);
}

async function buildAdminApiProviderResponse() {
  const settings = await readAppSettings();
  const providers = getAdminApiProviderConfigs();
  return {
    defaultProviderId: getDefaultProviderId(getImageProviders(), settings),
    failoverMode: getImageProviderFailoverMode(),
    providerPriorityIds: providers.map((provider) => provider.id),
    providers: providers.map((provider) => ({ ...provider, health: getImageProviderHealthView(provider.id) }))
  };
}

function parseEnvAssignmentLine(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const separator = trimmed.indexOf("=");
  if (separator < 1) return null;
  return {
    key: trimmed.slice(0, separator).trim(),
    value: trimmed.slice(separator + 1)
  };
}

function readLocalEnvLines() {
  if (!existsSync(localEnvPath)) return [];
  return readFileSync(localEnvPath, "utf-8").split(/\r?\n/);
}

function formatLocalEnvValue(value) {
  const text = String(value ?? "");
  if (!text) return "";
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(text)) return text;
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function setLocalEnvKey(lines, key, value) {
  const rendered = `${key}=${formatLocalEnvValue(value)}`;
  const nextLines = [];
  let replaced = false;

  lines.forEach((line) => {
    const parsed = parseEnvAssignmentLine(line);
    if (parsed?.key === key) {
      if (!replaced) {
        nextLines.push(rendered);
        replaced = true;
      }
      return;
    }
    nextLines.push(line);
  });

  if (!replaced) nextLines.push(rendered);
  return nextLines;
}

function removeLocalEnvKey(lines, key) {
  return lines.filter((line) => parseEnvAssignmentLine(line)?.key !== key);
}

async function writeLocalEnvLines(lines) {
  const nextLines = Array.isArray(lines) ? [...lines] : [];
  while (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") nextLines.pop();
  await writeFile(localEnvPath, `${nextLines.join("\n")}\n`, "utf-8");
}

async function mutateLocalEnv(mutator) {
  let lines = readLocalEnvLines();
  const touchedValues = new Map();

  const api = {
    set(key, value) {
      lines = setLocalEnvKey(lines, key, value);
      touchedValues.set(key, String(value ?? ""));
    },
    remove(key) {
      lines = removeLocalEnvKey(lines, key);
      touchedValues.set(key, null);
    }
  };

  await mutator(api);
  await writeLocalEnvLines(lines);

  touchedValues.forEach((value, key) => {
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  });
}

function getImageProviderEnvVariableNames(providerId) {
  const key = providerEnvKey(providerId);
  return [
    `IMAGE_API_${key}_NAME`,
    `IMAGE_API_${key}_BASE_URL`,
    `IMAGE_API_${key}_KEY`,
    `IMAGE_API_${key}_MODEL`,
    `IMAGE_API_${key}_ROUTE`,
    `IMAGE_API_${key}_VISION_MODEL`,
    `IMAGE_API_${key}_ENABLED`
  ];
}

async function saveAdminApiProviderToEnv(provider, options = {}) {
  const currentPriorityIds = parseProviderIdList(process.env.IMAGE_API_PROVIDERS);
  const nextPriorityIds = currentPriorityIds.includes(provider.id)
    ? currentPriorityIds
    : currentPriorityIds.concat(provider.id);

  const key = providerEnvKey(provider.id);
  await mutateLocalEnv((env) => {
    env.set("IMAGE_API_PROVIDERS", nextPriorityIds.join(","));
    env.remove("IMAGE_API_PROVIDER");
    env.set("IMAGE_API_FAILOVER_MODE", "auto");
    env.set(`IMAGE_API_${key}_NAME`, provider.name);
    env.set(`IMAGE_API_${key}_BASE_URL`, provider.baseUrl);
    env.set(`IMAGE_API_${key}_KEY`, provider.apiKey);
    env.set(`IMAGE_API_${key}_MODEL`, provider.model);
    env.set(`IMAGE_API_${key}_ROUTE`, provider.route || "images");
    env.set(`IMAGE_API_${key}_VISION_MODEL`, provider.visionModel || DEFAULT_SUBJECT_CLASSIFIER_MODEL);
    env.set(`IMAGE_API_${key}_ENABLED`, provider.enabled ? "true" : "false");
  });

  const storedProviders = await readStoredApiProviders();
  if (storedProviders.some((item) => item.id === provider.id)) {
    await saveStoredApiProviders(storedProviders.filter((item) => item.id !== provider.id));
  }

  return buildAdminApiProviderResponse();
}

async function deleteAdminApiProviderFromEnv(providerId) {
  const currentPriorityIds = parseProviderIdList(process.env.IMAGE_API_PROVIDERS);
  const nextPriorityIds = currentPriorityIds.filter((item) => item !== providerId);
  const envKeys = getImageProviderEnvVariableNames(providerId);

  await mutateLocalEnv((env) => {
    if (nextPriorityIds.length) env.set("IMAGE_API_PROVIDERS", nextPriorityIds.join(","));
    else env.remove("IMAGE_API_PROVIDERS");

    envKeys.forEach((key) => env.remove(key));

    if (normalizeApiProviderId(process.env.IMAGE_API_PROVIDER) === providerId) {
      env.remove("IMAGE_API_PROVIDER");
    }
  });

  const storedProviders = await readStoredApiProviders();
  if (storedProviders.some((item) => item.id === providerId)) {
    await saveStoredApiProviders(storedProviders.filter((item) => item.id !== providerId));
  }

  const settings = await readAppSettings();
  if (settings.defaultImageProviderId === providerId) {
    await saveAppSettings({
      ...settings,
      defaultImageProviderId: ""
    });
  }

  return buildAdminApiProviderResponse();
}

async function saveAdminApiProviderSettings(payload) {
  const adminProviders = getAdminApiProviderConfigs();
  const knownIds = new Set(adminProviders.map((provider) => provider.id));
  const currentPriorityIds = adminProviders.map((provider) => provider.id);
  const requestedPriorityIds = Array.isArray(payload?.providerPriorityIds)
    ? payload.providerPriorityIds.map((item) => normalizeApiProviderId(item)).filter(Boolean)
    : currentPriorityIds;
  const orderedPriorityIds = requestedPriorityIds
    .filter((item, index, list) => list.indexOf(item) === index)
    .filter((item) => knownIds.has(item))
    .concat(currentPriorityIds.filter((item) => !requestedPriorityIds.includes(item)));

  await mutateLocalEnv((env) => {
    if (orderedPriorityIds.length) env.set("IMAGE_API_PROVIDERS", orderedPriorityIds.join(","));
    else env.remove("IMAGE_API_PROVIDERS");
    env.remove("IMAGE_API_PROVIDER");
    env.set("IMAGE_API_FAILOVER_MODE", "auto");
  });

  const settings = await readAppSettings();
  if (settings.defaultImageProviderId) {
    await saveAppSettings({
      ...settings,
      defaultImageProviderId: ""
    });
  }

  return buildAdminApiProviderResponse();
}

function normalizeImageProviderId(value, providers = getImageProviders()) {
  const next = String(value || "").trim();
  if (!next) return "";
  return providers.some((provider) => provider.id === next) ? next : "";
}

function normalizeMoneyCents(value, fallback) {
  const next = Number(value);
  if (!Number.isFinite(next)) return fallback;
  return Math.min(Math.max(Math.round(next), 0), 99999999);
}

function normalizeOrderPaymentMode(value) {
  const next = String(value || DEFAULT_ORDER_PAYMENT_MODE).trim();
  return ORDER_PAYMENT_MODE_VALUES.has(next) ? next : DEFAULT_ORDER_PAYMENT_MODE;
}

// 到店自取默认由店家线下收款，不再创建微信支付单；需要线上支付时单独切回 wechat。
function normalizeOnsitePaymentMode(value) {
  const next = String(value || DEFAULT_ONSITE_PAYMENT_MODE).trim();
  return ONSITE_PAYMENT_MODE_VALUES.has(next) ? next : DEFAULT_ONSITE_PAYMENT_MODE;
}

function normalizeManualPaymentExpireDays(value) {
  const next = Number(value);
  if (!Number.isFinite(next)) return DEFAULT_MANUAL_PAYMENT_EXPIRE_DAYS;
  return Math.min(Math.max(Math.round(next), 1), 365);
}

function normalizeContactWechatId(value) {
  const next = String(value || "").trim();
  return next || DEFAULT_CONTACT_WECHAT_ID;
}

function normalizeMerchantId(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 24);
}

function getMerchantSigningSecret() {
  return String(
    process.env.MERCHANT_SOURCE_SIGNING_SECRET ||
    process.env.ADMIN_PASSWORD ||
    "prompt-gallery-local-merchant-source"
  );
}

function createMerchantSignature(merchantId) {
  const safeMerchantId = normalizeMerchantId(merchantId);
  const digest = createHmac("sha256", getMerchantSigningSecret())
    .update(safeMerchantId)
    .digest()
    .subarray(0, MERCHANT_SIGNATURE_BYTES);
  return Buffer.from(digest).toString("base64url");
}

function isValidMerchantSignature(merchantId, signature) {
  return safeCompareString(createMerchantSignature(merchantId), String(signature || "").trim());
}

function buildRequestOrigin(req) {
  const configuredOrigin = String(
    process.env.PUBLIC_SITE_URL ||
    process.env.APP_PUBLIC_BASE_URL ||
    process.env.PUBLIC_BASE_URL ||
    ""
  ).trim().replace(/\/+$/g, "");
  if (configuredOrigin) return configuredOrigin;
  const forwardedProto = String(req.get("x-forwarded-proto") || "").split(",")[0].trim();
  const proto = forwardedProto || req.protocol || (shouldUseSecureCookies(req) ? "https" : "http");
  const host = String(req.get("x-forwarded-host") || req.get("host") || "").split(",")[0].trim();
  return host ? `${proto}://${host}` : "";
}

function buildMerchantLandingUrl(req, merchantId) {
  const origin = buildRequestOrigin(req);
  const safeMerchantId = normalizeMerchantId(merchantId);
  const signature = createMerchantSignature(safeMerchantId);
  const url = new URL(`/q/${safeMerchantId}/${signature}`, origin || "http://localhost");
  return origin ? url.toString() : `${url.pathname}${url.search}`;
}

function toPublicMerchant(req, merchant) {
  if (!merchant) return null;
  return {
    id: merchant.id,
    name: merchant.name,
    status: merchant.status,
    commissionRateBps: merchant.commissionRateBps,
    note: merchant.note,
    landingUrl: buildMerchantLandingUrl(req, merchant.id),
    signature: createMerchantSignature(merchant.id),
    createdAt: merchant.createdAt,
    updatedAt: merchant.updatedAt
  };
}

function getActiveVisitorMerchantSource(visitor) {
  const safeVisitor = normalizeVisitorState(visitor);
  if (!safeVisitor.sourceMerchantId || !safeVisitor.sourceExpiresAt) return null;
  return {
    sourceMerchantId: safeVisitor.sourceMerchantId,
    sourceMerchantName: safeVisitor.sourceMerchantName,
    sourceClaimedAt: safeVisitor.sourceClaimedAt,
    sourceExpiresAt: safeVisitor.sourceExpiresAt
  };
}

async function claimMerchantSourceForVisitor(req, merchantId, signature) {
  const safeMerchantId = normalizeMerchantId(merchantId);
  if (!safeMerchantId || !signature) throw createHttpError(400, "缺少商户来源参数。");
  if (!isValidMerchantSignature(safeMerchantId, signature)) throw createHttpError(400, "商户来源签名无效。");

  const merchant = await merchantStore.readMerchantById(safeMerchantId);
  if (!merchant || merchant.status !== "active") throw createHttpError(404, "商户不存在或已停用。");

  const visitor = await getVisitorState(req);
  const currentSource = getActiveVisitorMerchantSource(visitor);
  if (currentSource?.sourceMerchantId) {
    return {
      visitor,
      claimedNow: false,
      locked: true
    };
  }

  const now = new Date();
  const sourceExpiresAt = new Date(now.getTime() + MERCHANT_SOURCE_LOCK_MS).toISOString();
  const nextVisitor = await saveVisitorState({
    ...visitor,
    sourceMerchantId: merchant.id,
    sourceMerchantName: merchant.name,
    sourceClaimedAt: now.toISOString(),
    sourceExpiresAt,
    updatedAt: now.toISOString()
  });

  return {
    visitor: nextVisitor,
    claimedNow: true,
    locked: true
  };
}

function getActiveVisitorStoreOwner(visitor) {
  const safeVisitor = normalizeVisitorState(visitor);
  if (!safeVisitor.storeOwnerAccountId || !safeVisitor.storeOwnerExpiresAt) return null;
  return {
    storeOwnerAccountId: safeVisitor.storeOwnerAccountId,
    storeOwnerName: safeVisitor.storeOwnerName,
    storeOwnerWechatId: safeVisitor.storeOwnerWechatId,
    storeOwnerClaimedAt: safeVisitor.storeOwnerClaimedAt,
    storeOwnerExpiresAt: safeVisitor.storeOwnerExpiresAt
  };
}

async function claimStoreOwnerForVisitor(req, inviteToken) {
  const safeToken = String(inviteToken || "").trim();
  if (!safeToken) throw createHttpError(400, "缺少店家邀请参数。");
  const link = commerceStore.resolveReferralLink(safeToken);
  if (!link) throw createHttpError(404, "邀请链接不存在或已失效。");
  const owner = commerceStore.readAccount(link.referrerAccountId);
  if (!owner?.isRegistered || !owner.isStoreOwner || !owner.storeWechatId) {
    throw createHttpError(404, "该邀请对应的用户不是小画店家。");
  }

  // 到店归属不等于邀请关系；店主可扫本店码，自我邀请仍由邀请逻辑单独拒绝。
  const visitor = await getVisitorState(req);
  // 到店归属按“最近一次扫码”为准：允许重新绑定到本次扫码的店家，
  // 否则用户扫了另一家店的码后会显示上一家店的横幅、并把订单派给上一家店。
  const now = new Date();
  const storeOwnerExpiresAt = new Date(now.getTime() + MERCHANT_SOURCE_LOCK_MS).toISOString();
  const nextVisitor = await saveVisitorState({
    ...visitor,
    storeOwnerAccountId: owner.id,
    storeOwnerName: String(owner.storeName || "").trim() || getAccountDisplayName(owner),
    storeOwnerWechatId: owner.storeWechatId,
    storeOwnerClaimedAt: now.toISOString(),
    storeOwnerExpiresAt,
    updatedAt: now.toISOString()
  });
  if (visitor.storeOwnerAccountId !== owner.id) {
    // 工作台可能在扫码前已缓存访客列表；到店归属变化后，原图鉴权应立即读到新归属。
    storeOwnerVisitorIdsCache.delete(owner.id);
    if (visitor.storeOwnerAccountId) storeOwnerVisitorIdsCache.delete(visitor.storeOwnerAccountId);
  }

  return {
    visitor: nextVisitor,
    claimedNow: true,
    locked: true
  };
}

async function resolveOrderMerchantSource(req) {
  const visitor = await getVisitorState(req);
  const activeSource = getActiveVisitorMerchantSource(visitor);
  if (!activeSource?.sourceMerchantId) {
    return {
      sourceMerchantId: "",
      sourceMerchantName: "",
      commissionRateBps: 0,
      sourceClaimedAt: null
    };
  }

  const merchant = await merchantStore.readMerchantById(activeSource.sourceMerchantId);
  if (!merchant || merchant.status !== "active") {
    return {
      sourceMerchantId: activeSource.sourceMerchantId,
      sourceMerchantName: activeSource.sourceMerchantName,
      commissionRateBps: 0,
      sourceClaimedAt: activeSource.sourceClaimedAt || null
    };
  }

  return {
    sourceMerchantId: merchant.id,
    sourceMerchantName: merchant.name,
    commissionRateBps: merchant.commissionRateBps,
    sourceClaimedAt: activeSource.sourceClaimedAt || null
  };
}

function sanitizeFilesystemSegment(value, fallback = "item") {
  const normalized = String(value || "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
    .replace(/\s+/g, "")
    .trim();
  return normalized || fallback;
}

function extensionForContentType(contentType = "") {
  const normalized = String(contentType || "").toLowerCase();
  if (normalized.includes("image/png")) return ".png";
  if (normalized.includes("image/jpeg")) return ".jpg";
  if (normalized.includes("image/webp")) return ".webp";
  return "";
}

function extensionForRemoteUrl(url) {
  try {
    const pathname = new URL(String(url || "")).pathname;
    const ext = path.extname(pathname).toLowerCase();
    if ([".png", ".jpg", ".jpeg", ".webp"].includes(ext)) return ext;
  } catch {}
  return "";
}

async function resolveOrderOriginalCandidates(order) {
  const archivedCandidates = await resolveArchivedOrderOriginalCandidates(order);
  const items = Array.isArray(order?.items)
    ? order.items.slice().sort((left, right) => Number(left?.sortOrder || 0) - Number(right?.sortOrder || 0))
    : [];
  const archivedSortOrders = new Set(archivedCandidates.map((candidate) => Number(candidate.sortOrder)).filter(Number.isFinite));
  const jobs = await Promise.all(items.map((item) => readImageJob(item.jobId)));
  const candidates = [...archivedCandidates];
  const seenKeys = new Set();

  archivedCandidates.forEach((candidate) => {
    if (candidate.sourceType === "archived") seenKeys.add(`archived:${candidate.archivedFilePath}`);
    if (candidate.sourceType === "stored") seenKeys.add(`stored:${candidate.storedFilePath}`);
  });

  jobs.forEach((job, index) => {
    const item = items[index];
    const sortOrder = Number(item?.sortOrder ?? index);
    if (archivedSortOrders.has(sortOrder)) return;
    if (!job?.jobId) return;

    const generatedFilePath = path.join(generatedImageRoot, path.basename(String(job?.result?.imageUrl || "")));
    const hasGeneratedImage = String(job?.result?.imageUrl || "").startsWith("/generated-images/");
    if (hasGeneratedImage) {
      const key = `generated:${generatedFilePath}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        candidates.push({
          sourceType: "generated",
          jobId: job.jobId,
          sortOrder,
          generatedFilePath,
          mimeType: String(job?.result?.mimeType || "")
        });
      }
    }

    const remoteUrl = String(job?.result?.originalImageUrl || "").trim();
    if (remoteUrl && !hasGeneratedImage) {
      const key = `remote:${remoteUrl}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        candidates.push({
          sourceType: "remote",
          jobId: job.jobId,
          sortOrder,
          remoteUrl
        });
      }
    }
  });

  return candidates.sort((left, right) => Number(left.sortOrder || 0) - Number(right.sortOrder || 0));
}

async function resolveArchivedOrderOriginalCandidates(order) {
  const dir = path.join(orderOriginalArchiveRoot, String(order?.id || ""));
  const entries = (await fileExists(dir))
    ? await readdir(dir, { withFileTypes: true })
    : [];
  const originalEntries = entries.filter((entry) => entry.isFile());
  const items = Array.isArray(order?.items)
    ? order.items.slice().sort((left, right) => Number(left?.sortOrder || 0) - Number(right?.sortOrder || 0))
    : [];

  if (!items.length) {
    return originalEntries
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((entry, index) => ({
        sourceType: "archived",
        jobId: "",
        sortOrder: index,
        archivedFilePath: path.join(dir, entry.name)
      }));
  }

  const archiveByPosition = new Map(originalEntries.map((entry) => [path.parse(entry.name).name, entry]));
  const candidates = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const sortOrder = Number(item?.sortOrder ?? index);
    const archiveName = `original-${String(sortOrder + 1).padStart(2, "0")}`;
    const archivedEntry = archiveByPosition.get(archiveName);
    if (archivedEntry) {
      candidates.push({
        sourceType: "archived",
        jobId: String(item?.jobId || ""),
        sortOrder,
        archivedFilePath: path.join(dir, archivedEntry.name)
      });
      continue;
    }

    // Built-in learning pages are shipped with the product rather than made by
    // an image job. Older orders may not have archived them, so recover the
    // original image from the order asset (or built-in public asset) at download
    // time.
    if (String(order?.experienceType || "") !== "body-book" || !String(item?.jobId || "").startsWith("built-in:")) continue;
    const storedFilePath = resolvePublicAssetFilePath(item?.imageUrl);
    if (storedFilePath && await fileExists(storedFilePath)) {
      candidates.push({
        sourceType: "stored",
        jobId: String(item.jobId),
        sortOrder,
        storedFilePath
      });
    }
  }

  return candidates;
}

function getOrderOriginalBundlePath(order) {
  const orderId = path.basename(String(order?.id || "order"));
  // A versioned path intentionally leaves previous downloads intact, while
  // upgrading old tar-with-a-.zip-extension files and colour-book exports.
  const suffix = isColorBookOrder(order)
    ? `-${ORDER_ORIGINAL_BUNDLE_VERSION}-${COLOR_BOOK_PRINT_BUNDLE_VERSION}`
    : `-${ORDER_ORIGINAL_BUNDLE_VERSION}`;
  return path.join(orderOriginalArchiveRoot, `${orderId}${suffix}.zip`);
}

function isColorBookOrder(order) {
  if (String(order?.experienceType || "") !== "body-book") return false;
  if (String(order?.bodyBookThemeName || "").trim() === String(getBookTheme("color")?.name || "颜色认知书")) return true;
  // Keep older colour-book orders working even when their theme name predates
  // the order metadata field. Built-in object-page IDs are unique to this book.
  return Array.isArray(order?.items) && order.items.some((item) =>
    /^built-in:(?:red|orange|yellow|green|blue|purple|pink|black)-objects$/i.test(String(item?.jobId || ""))
  );
}

function isBodyBookOrder(order) {
  return String(order?.experienceType || "") === "body-book";
}

function queueOrderOriginalImageBundle(order) {
  if (!order?.id || order.paymentStatus !== "paid" || order.fulfillmentStatus === "cancelled") return;
  void ensureOrderOriginalImageBundle(order).catch((error) => {
    console.error(`Failed to prepare original-image ZIP for order ${order.id}.`, error);
  });
}

async function preparePendingShipmentOrderOriginalBundles() {
  const limit = 100;
  let page = 1;
  let prepared = 0;
  while (true) {
    const result = orderStore.listOrders({ orderStatus: "pending_shipment", page, limit });
    for (const order of result.items) {
      try {
        await ensureOrderOriginalImageBundle(order);
        prepared += 1;
      } catch (error) {
        console.error(`Failed to prepare original-image ZIP for pending order ${order.id}.`, error);
      }
    }
    if (page * limit >= result.total) break;
    page += 1;
  }
  if (prepared > 0) console.log(`Prepared original-image ZIPs for ${prepared} pending-shipment orders.`);
}

async function ensureOrderOriginalImageBundle(order) {
  const zipPath = getOrderOriginalBundlePath(order);
  if (await fileExists(zipPath)) {
    return { zipPath, filename: getOrderOriginalBundleFilename(order) };
  }

  const orderId = String(order?.id || "");
  const activeBuild = orderOriginalBundleBuilds.get(orderId);
  if (activeBuild) return activeBuild;

  const build = buildOrderOriginalImageBundle(order)
    .finally(() => orderOriginalBundleBuilds.delete(orderId));
  orderOriginalBundleBuilds.set(orderId, build);
  return build;
}

function getOrderOriginalBundleFilename(order) {
  const folderName = sanitizeFilesystemSegment(`${order.orderNo}_${order.receiverName}_${order.receiverPhone}`, order.orderNo || "order");
  return `${folderName}.zip`;
}

function normalizeVirtualCreditUnitPriceCents(value, fallback) {
  const next = Number(value);
  if (!Number.isFinite(next)) return fallback;
  return Math.min(Math.max(Math.round(next), 1), 99999999);
}

function normalizeReferralRateBps(value, fallback) {
  const next = Number(value);
  if (!Number.isFinite(next)) return fallback;
  return Math.min(10000, Math.max(0, Math.round(next)));
}

function getBodyBookOriginalProjectFolders(order, rootFolderPath) {
  const books = Array.isArray(order?.bodyBookBooks) ? order.bodyBookBooks : [];
  if (books.length < 2) return new Map();
  return new Map(books.map((book, index) => [
    String(book?.projectId || ""),
    path.join(rootFolderPath, `${String(index + 1).padStart(2, "0")}-${sanitizeFilesystemSegment(book?.title || book?.themeName, `认知书${index + 1}`)}`)
  ]).filter(([projectId]) => projectId));
}

function getBodyBookProjectIdFromOrderItemJobId(jobId) {
  const match = String(jobId || "").match(/^(?:body-book|built-in):([^:]+):/);
  return match?.[1] || "";
}

async function buildOrderOriginalImageBundle(order) {
  const candidates = await resolveOrderOriginalCandidates(order);
  if (!candidates.length) {
    throw createHttpError(404, "该历史订单关联的任务原图已被清理，当前无法下载。");
  }

  const folderName = path.basename(getOrderOriginalBundleFilename(order), ".zip");
  await mkdir(storageExportTempRoot, { recursive: true });
  const bundleId = randomUUID();
  const tempDir = path.join(storageExportTempRoot, `order-originals-${bundleId}`);
  const folderPath = path.join(tempDir, folderName);
  const stagingZipPath = path.join(storageExportTempRoot, `order-originals-${bundleId}.zip`);
  const zipPath = getOrderOriginalBundlePath(order);
  const applyColorBookPrintBleed = isColorBookOrder(order);
  const projectFolders = isBodyBookOrder(order) ? getBodyBookOriginalProjectFolders(order, folderPath) : new Map();
  const usesProjectFolders = projectFolders.size > 1;
  await mkdir(folderPath, { recursive: true });

  const downloadedFiles = [];
  const fileCountByFolder = new Map();
  const failedSources = [];
  try {
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];

      try {
        const source = await readOrderOriginalCandidate(candidate);
        const ext = applyColorBookPrintBleed
          ? ".png"
          : source.extension || extensionForContentType(candidate.mimeType) || ".png";
        const projectId = usesProjectFolders ? getBodyBookProjectIdFromOrderItemJobId(candidate.jobId) : "";
        const targetFolder = projectFolders.get(projectId) || folderPath;
        const nextFileIndex = (fileCountByFolder.get(targetFolder) || 0) + 1;
        fileCountByFolder.set(targetFolder, nextFileIndex);
        await mkdir(targetFolder, { recursive: true });
        const isBackCoverCandidate = isBodyBookOrder(order) && /:back-cover$/i.test(String(candidate.jobId || ""));
        const filename = `original-${String(nextFileIndex).padStart(2, "0")}${isBackCoverCandidate ? "-封底" : ""}${ext}`;
        const filePath = path.join(targetFolder, filename);
        if (applyColorBookPrintBleed) {
          await writeColorBookPrintBleedImage({ input: source.input, outputPath: filePath });
        } else if (source.filePath) {
          await copyFile(source.filePath, filePath);
        } else {
          await writeFile(filePath, source.input);
        }
        downloadedFiles.push({ filePath, projectId, targetFolder, jobId: candidate.jobId });
      } catch (error) {
        failedSources.push({
          sourceType: candidate.sourceType,
          jobId: candidate.jobId,
          message: error.publicMessage || error.message || "下载失败"
        });
      }
    }

    if (!downloadedFiles.length) {
      throw createHttpError(404, failedSources[0]?.message || "该历史订单关联的任务原图已被清理，当前无法下载。");
    }

    // Physical books always carry the same supplied QR-code back cover. It is
    // added after all page originals so print operators can use it directly as
    // the final page, without altering customer artwork or its preview.
    if (isBodyBookOrder(order)) {
      if (!(await fileExists(bodyBookPrintBackCoverPath))) {
        throw createHttpError(500, "服务器未找到认知书固定封底文件。");
      }
      const backCoverFolders = usesProjectFolders
        ? [...new Set(downloadedFiles.map((file) => file.targetFolder))]
        : [folderPath];
      for (const targetFolder of backCoverFolders) {
        const alreadyIncluded = downloadedFiles.some((file) => file.targetFolder === targetFolder && /:back-cover$/i.test(String(file.jobId || "")));
        if (alreadyIncluded) continue;
        const nextFileIndex = (fileCountByFolder.get(targetFolder) || 0) + 1;
        fileCountByFolder.set(targetFolder, nextFileIndex);
        const backCoverPath = path.join(targetFolder, `original-${String(nextFileIndex).padStart(2, "0")}-封底.jpg`);
        await copyFile(bodyBookPrintBackCoverPath, backCoverPath);
        downloadedFiles.push({ filePath: backCoverPath, projectId: "", targetFolder, jobId: "built-in:back-cover" });
      }
    }

    await createZipFromDirectory(tempDir, stagingZipPath);
    await mkdir(path.dirname(zipPath), { recursive: true });
    await rename(stagingZipPath, zipPath);
    return {
      downloadedCount: downloadedFiles.length,
      failedSources,
      filename: getOrderOriginalBundleFilename(order),
      folderName,
      zipPath
    };
  } catch (error) {
    throw error;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
    await rm(stagingZipPath, { force: true });
  }
}

async function readOrderOriginalCandidate(candidate) {
  if (candidate.sourceType === "archived" || candidate.sourceType === "stored" || candidate.sourceType === "generated") {
    const filePath = candidate.sourceType === "archived"
      ? candidate.archivedFilePath
      : candidate.sourceType === "stored"
        ? candidate.storedFilePath
        : candidate.generatedFilePath;
    if (!(await fileExists(filePath))) {
      const label = candidate.sourceType === "stored" ? "认知书内置认知页原图" : "已保存的生成原图";
      throw createHttpError(404, `服务器未找到${label}。`);
    }
    return { input: filePath, filePath, extension: path.extname(filePath).toLowerCase() };
  }

  if (candidate.sourceType === "remote") {
    const response = await fetch(candidate.remoteUrl);
    if (!response.ok) {
      throw createHttpError(response.status === 404 ? 404 : 502, `下载原图失败：${response.status}`);
    }
    const contentType = String(response.headers.get("content-type") || "");
    return {
      input: Buffer.from(await response.arrayBuffer()),
      filePath: "",
      extension: extensionForContentType(contentType) || extensionForRemoteUrl(candidate.remoteUrl)
    };
  }

  throw createHttpError(400, "不支持的订单原图来源。");
}

async function writeColorBookPrintBleedImage({ input, outputPath }) {
  const sharp = await loadSharpModule();
  if (!sharp) throw createHttpError(500, "服务器未安装印刷出血处理组件。");

  const source = sharp(input, { animated: false });
  const metadata = await source.metadata();
  const width = Number(metadata.width || 0);
  const height = Number(metadata.height || 0);
  if (!width || !height) throw createHttpError(422, "无法读取认知书页面尺寸。");

  const bleed = Math.max(1, Math.round(Math.min(width, height) * COLOR_BOOK_PRINT_BLEED_RATIO));
  const background = await getPrintBleedBackgroundColor(sharp, input, width, height);
  await sharp({
    create: {
      width: width + bleed * 2,
      height: height + bleed * 2,
      channels: 4,
      background
    }
  })
    .composite([{ input, left: bleed, top: bleed }])
    .png()
    .toFile(outputPath);
}

async function getPrintBleedBackgroundColor(sharp, input, width, height) {
  const sampleSize = Math.max(8, Math.min(64, Math.floor(Math.min(width, height) * 0.06)));
  const positions = [
    { left: 0, top: 0 },
    { left: width - sampleSize, top: 0 },
    { left: 0, top: height - sampleSize },
    { left: width - sampleSize, top: height - sampleSize }
  ];
  const samples = [];
  for (const position of positions) {
    const { data, info } = await sharp(input, { animated: false })
      .extract({ ...position, width: sampleSize, height: sampleSize })
      .raw()
      .toBuffer({ resolveWithObject: true });
    for (let index = 0; index < data.length; index += info.channels) {
      if (info.channels === 4 && data[index + 3] < 220) continue;
      samples.push([data[index], data[index + 1], data[index + 2]]);
    }
  }
  if (!samples.length) return { r: 255, g: 255, b: 255, alpha: 1 };

  const bins = new Map();
  for (const pixel of samples) {
    const key = pixel.map((channel) => Math.round(channel / 16) * 16).join(",");
    const group = bins.get(key) || [];
    group.push(pixel);
    bins.set(key, group);
  }
  const dominant = [...bins.values()].sort((left, right) => right.length - left.length)[0];
  const median = (values) => values.slice().sort((left, right) => left - right)[Math.floor(values.length / 2)];
  return {
    r: median(dominant.map((pixel) => pixel[0])),
    g: median(dominant.map((pixel) => pixel[1])),
    b: median(dominant.map((pixel) => pixel[2])),
    alpha: 1
  };
}

async function streamOrderOriginalImageBundle(res, bundle) {
  const fileInfo = await stat(bundle.zipPath);
  res.status(200);
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Length", String(fileInfo.size));
  res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(bundle.filename)}`);
  res.setHeader("Cache-Control", "private, no-store");
  const stream = createReadStream(bundle.zipPath);
  stream.on("error", (error) => {
    console.error(error);
    if (!res.headersSent) res.status(500).json({ message: "读取原图压缩包失败。" });
    else res.destroy(error);
  });
  stream.pipe(res);
}

async function buildStoredOrderItems({ orderId, requestedItems, likedJobById }) {
  const storedItems = [];
  const orderAssetDir = path.join(orderAssetPublicRoot, String(orderId || ""));
  const orderOriginalDir = path.join(orderOriginalArchiveRoot, String(orderId || ""));
  await mkdir(orderAssetDir, { recursive: true });
  await mkdir(orderOriginalDir, { recursive: true });

  for (let index = 0; index < requestedItems.length; index += 1) {
    const item = requestedItems[index];
    const job = likedJobById.get(item.jobId);
    const archivedAssets = await archiveOrderItemAssets({
      orderId,
      orderAssetDir,
      orderOriginalDir,
      job,
      itemIndex: index
    });

    storedItems.push({
      orderId,
      jobId: String(job?.jobId || ""),
      styleId: String(job?.styleId || ""),
      styleName: String(job?.styleName || ""),
      imageUrl: archivedAssets.imageUrl,
      thumbnailUrl: archivedAssets.thumbnailUrl,
      quantity: item.quantity,
      sortOrder: index
    });
  }

  return storedItems;
}

function normalizeBodyBookOrderItems(payload) {
  const rawItems = Array.isArray(payload?.bodyBookItems) && payload.bodyBookItems.length
    ? payload.bodyBookItems
    : [{ projectId: payload?.bodyBookProjectId || payload?.projectId, quantity: 1 }];
  const byProject = new Map();
  rawItems.forEach((item) => {
    const projectId = String(item?.projectId || item?.bodyBookProjectId || "").trim();
    const quantity = Math.trunc(Number(item?.quantity || 0));
    if (!projectId) throw createHttpError(400, "请选择要下单的认知书。");
    if (!Number.isInteger(quantity) || quantity < 1) throw createHttpError(400, "认知书数量必须是正整数。");
    byProject.set(projectId, (byProject.get(projectId) || 0) + quantity);
  });
  const items = [...byProject.entries()].map(([projectId, quantity]) => ({ projectId, quantity }));
  const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);
  if (!items.length) throw createHttpError(400, "请选择要下单的认知书。");
  if (totalQuantity > 20) throw createHttpError(400, "一次最多下单 20 本认知书。");
  return { items, totalQuantity };
}

async function prepareBodyBookOrderEntry({ req, projectId, quantity }) {
  const project = await readBodyBookSession(projectId);
  if (!project) throw createHttpError(404, "这本认知书工程不存在或已删除。");
  assertWebAccountOwnsBodyBookSession(req, project);
  const current = await synchronizeBodyBookSession(project);
  const theme = getBookTheme(current.themeId) || getBookTheme("body");
  const hasRequiredPageCount = current.pages.length === getBodyBookSelectionPageCount(theme, current.layoutVersion);
  const pages = getBodyBookPrintPages(current);
  const cover = pages.find((page) => page.key === "cover") || null;
  if (!hasRequiredPageCount || !cover || !pages.length || pages.some((page) => page.status !== "succeeded" || !page.result?.imageUrl || (!page.isBuiltIn && !page.jobId))) {
    throw createHttpError(409, "实体认知书固定为 1 张封面页和 16 张内页，请先调整为正确页数并完成生成后再下单。");
  }
  const sourceJobs = await Promise.all(pages.filter((page) => !page.isBuiltIn).map((page) => readImageJob(page.jobId)));
  if (sourceJobs.some((job) => !job || job.status !== "succeeded" || !job.result?.imageUrl)) {
    throw createHttpError(409, "认知书图片尚未准备完成，请稍后重试。");
  }
  return { project: current, theme, pages, sourceJobs, quantity };
}

async function createBodyBookPhysicalOrder({ req, pricing }) {
  const bodyBookPricing = pricing?.bodyBook || {};
  if (!bodyBookPricing.enabled) throw createHttpError(403, "认知书实体书下单暂未开放。");
  const requestedBookItems = normalizeBodyBookOrderItems(req.body || {});
  const bookEntries = await Promise.all(requestedBookItems.items.map((item) => prepareBodyBookOrderEntry({ req, ...item })));
  const address = normalizeOrderAddress(req.body || {});
  assertValidOrderAddress(address);
  const requestedItems = [];
  const jobsById = new Map();
  const bodyBookBooks = [];
  bookEntries.forEach((entry) => {
    const pageByJobId = new Map(entry.pages.map((page) => [page.jobId, page]));
    entry.sourceJobs.forEach((job) => {
      const page = pageByJobId.get(String(job?.jobId || ""));
      const orderItemJobId = `body-book:${entry.project.sessionId}:${job.jobId}`;
      requestedItems.push({ jobId: orderItemJobId, quantity: entry.quantity });
      jobsById.set(orderItemJobId, { ...job, jobId: orderItemJobId, styleId: "body-book", styleName: String(page?.title || job?.styleName || "认知书页面") });
    });
    entry.pages.filter((page) => page.isBuiltIn).forEach((page) => {
      const orderItemJobId = `built-in:${entry.project.sessionId}:${page.key}`;
      requestedItems.push({ jobId: orderItemJobId, quantity: entry.quantity });
      jobsById.set(orderItemJobId, { jobId: orderItemJobId, status: "succeeded", result: page.result, styleId: "body-book", styleName: String(page.title || "认知书页面") });
    });
    const cover = entry.pages.find((page) => page.key === "cover");
    bodyBookBooks.push({
      projectId: entry.project.sessionId,
      title: entry.project.title || entry.theme.title || entry.theme.name || "认知书",
      themeName: entry.theme.name || "认知书",
      coverUrl: String(cover?.result?.thumbnailUrl || cover?.result?.imageUrl || ""),
      pageCount: entry.pages.length,
      quantity: entry.quantity,
      pages: entry.pages.map((page) => ({ key: page.key, title: page.title || "认知书页面", imageUrl: String(page.result?.imageUrl || ""), thumbnailUrl: String(page.result?.thumbnailUrl || page.result?.imageUrl || ""), archiveJobId: page.isBuiltIn ? `built-in:${entry.project.sessionId}:${page.key}` : `body-book:${entry.project.sessionId}:${page.jobId}` }))
    });
  });
  const amount = calculateBodyBookOrderAmounts(bodyBookPricing, requestedBookItems.totalQuantity);
  const redemptionEntitlements = commerceStore.getRedemptionEntitlementSummary(req.webAccount.id);
  const redemptionBookCount = Math.min(requestedBookItems.totalQuantity, Math.max(0, Number(redemptionEntitlements.bodyBookPrintCount || 0)));
  const redemptionDiscountCents = redemptionBookCount * amount.unitPriceCents + (redemptionBookCount === requestedBookItems.totalQuantity ? amount.shippingFeeCents : 0);
  const paymentMode = normalizeOrderPaymentMode(pricing?.paymentMode);
  const merchantSource = await resolveOrderMerchantSource(req);
  const now = new Date();
  const createdAt = now.toISOString();
  const orderId = randomUUID();
  const expiresAt = new Date(now.getTime() + getOrderExpireMs(pricing)).toISOString();
  const storedOrderItems = await buildStoredOrderItems({
    orderId,
    requestedItems,
    likedJobById: jobsById
  });
  const archivedItemByJobId = new Map(storedOrderItems.map((item) => [item.jobId, item]));
  const archivedBodyBookBooks = bodyBookBooks.map((book) => ({
    ...book,
    coverUrl: archivedItemByJobId.get(book.pages.find((page) => page.key === "cover")?.archiveJobId)?.thumbnailUrl || book.coverUrl,
    pages: book.pages.map(({ archiveJobId, ...page }) => {
      const archived = archivedItemByJobId.get(archiveJobId);
      return { ...page, imageUrl: archived?.imageUrl || page.imageUrl, thumbnailUrl: archived?.thumbnailUrl || page.thumbnailUrl };
    })
  }));
  const beanDiscountCents = 0;
  const payableCents = Math.max(0, amount.totalCents - redemptionDiscountCents);
  const isAlreadyPaid = payableCents === 0;
  if (redemptionBookCount > 0) {
    try {
      commerceStore.consumeRedemptionEntitlement({
        accountId: req.webAccount.id,
        entitlementType: "body_book_print",
        quantity: redemptionBookCount,
        referenceId: orderId
      });
    } catch (error) {
      throw createHttpError(409, error.message || "实体认知书兑换券不足。", "实体认知书兑换券不足，请先兑换或联系客服。");
    }
  }
  let created;
  try {
    created = orderStore.createOrder({
    order: {
      id: orderId,
      orderNo: generateOrderNo(),
      visitorId: req.visitorId,
      accountId: req.webAccount.id,
      publicToken: randomUUID(),
      experienceType: "body-book",
      bodyBookThemeName: archivedBodyBookBooks.map((book) => book.themeName).join("、"),
      paymentStatus: isAlreadyPaid ? "paid" : "unpaid",
      fulfillmentStatus: "new",
      itemCount: amount.itemCount,
      unitPriceCents: amount.unitPriceCents,
      shippingFeeCents: amount.shippingFeeCents,
      subtotalCents: amount.subtotalCents,
      totalCents: amount.totalCents,
      beanDiscountCents,
      payableCents,
      remark: address.remark,
      receiverName: address.receiverName,
      receiverPhone: address.receiverPhone,
      province: address.province,
      city: address.city,
      district: address.district,
      addressDetail: address.addressDetail,
      sourceMerchantId: merchantSource.sourceMerchantId,
      sourceMerchantName: merchantSource.sourceMerchantName,
      commissionRateBps: merchantSource.commissionRateBps,
      sourceClaimedAt: merchantSource.sourceClaimedAt,
      wechatOpenId: "",
      wechatTransactionId: isAlreadyPaid && redemptionBookCount > 0 ? `REDEMPTION-${orderId}` : "",
      outTradeNo: generateWechatOutTradeNo("BB"),
      lastPaymentChannel: isAlreadyPaid && redemptionBookCount > 0 ? "redemption_code" : (paymentMode === "manual" ? "manual_collection" : ""),
      lastPaymentError: "",
      expiresAt,
      paidAt: isAlreadyPaid ? createdAt : null,
      createdAt,
      updatedAt: createdAt
    },
    items: storedOrderItems,
    bodyBookBooks: archivedBodyBookBooks,
    initialPaymentEvent: {
      eventType: "order_created",
      eventId: `${orderId}:order_created`,
      success: true,
      payload: {
        projects: archivedBodyBookBooks.map((book) => ({ projectId: book.projectId, quantity: book.quantity, pageCount: book.pageCount })),
        totalCents: amount.totalCents,
        beanDiscountCents,
        redemptionBookCount,
        redemptionDiscountCents,
        payableCents,
        paymentMode,
        usesPrintRedemption: redemptionBookCount > 0
      }
    }
    });
  } catch (error) {
    if (redemptionBookCount > 0) commerceStore.restoreRedemptionEntitlement({ accountId: req.webAccount.id, entitlementType: "body_book_print", referenceId: orderId });
    throw error;
  }
  if (isAlreadyPaid && redemptionBookCount > 0) {
    const paidOrder = orderStore.updateOrderAndAppendEvent(created.id, {}, {
      eventType: "redemption_entitlement_consumed",
      eventId: `redemption:${created.id}`,
      success: true,
      payload: { entitlementType: "body_book_print", quantity: redemptionBookCount, redemptionDiscountCents }
    });
    return {
      order: toPublicOrder(paidOrder, { includeToken: true }),
      payment: { status: "already_paid", mode: "redemption_code", expiresAt: created.expiresAt }
    };
  }
  const paymentIntent = commerceStore.createPaymentIntent({
    accountId: req.webAccount.id,
    outTradeNo: created.outTradeNo,
    kind: "body_book_order",
    amountCents: created.payableCents,
    targetOrderId: created.id,
    expiresAt: created.expiresAt,
    metadata: {
      orderNo: created.orderNo,
      projects: archivedBodyBookBooks.map((book) => ({ projectId: book.projectId, quantity: book.quantity, pageCount: book.pageCount })),
      itemCount: amount.itemCount,
      beanDiscountCents,
      redemptionBookCount,
      redemptionDiscountCents,
      payableCents
    }
  });
  return {
    order: toPublicOrder(created, { includeToken: true }),
    payment: prepareInitialOrderPayment(created, pricing, paymentIntent)
  };
}

async function archiveOrderItemAssets({ orderId, orderAssetDir, orderOriginalDir, job, itemIndex }) {
  const previewFallback = String(job?.result?.previewUrl || job?.result?.thumbnailUrl || "");
  const thumbnailFallback = String(job?.result?.thumbnailUrl || job?.result?.previewUrl || "");
  const previewArchivedUrl = await copyOrderAssetFile({
    assetUrl: previewFallback,
    targetDir: orderAssetDir,
    outputName: `item-${String(itemIndex + 1).padStart(2, "0")}-preview`
  });
  const thumbnailArchivedUrl = await copyOrderAssetFile({
    assetUrl: thumbnailFallback,
    targetDir: orderAssetDir,
    outputName: `item-${String(itemIndex + 1).padStart(2, "0")}-thumbnail`
  });
  await archiveOrderOriginalFile({
    job,
    targetDir: orderOriginalDir,
    outputName: `original-${String(itemIndex + 1).padStart(2, "0")}`
  });

  return {
    imageUrl: previewArchivedUrl || previewFallback || thumbnailArchivedUrl || thumbnailFallback,
    thumbnailUrl: thumbnailArchivedUrl || thumbnailFallback || previewArchivedUrl || previewFallback
  };
}

async function copyOrderAssetFile({ assetUrl, targetDir, outputName }) {
  const sourcePath = resolvePublicAssetFilePath(assetUrl);
  if (!sourcePath || !(await fileExists(sourcePath))) return "";
  const ext = path.extname(sourcePath).toLowerCase() || ".webp";
  const filename = `${outputName}${ext}`;
  const targetPath = path.join(targetDir, filename);
  await copyFile(sourcePath, targetPath);
  return `/order-assets/${path.basename(targetDir)}/${filename}`;
}

async function archiveOrderOriginalFile({ job, targetDir, outputName }) {
  const localImagePath = await resolveJobImageFile(job);
  if (localImagePath && await fileExists(localImagePath)) {
    const ext = path.extname(localImagePath).toLowerCase() || ".png";
    await copyFile(localImagePath, path.join(targetDir, `${outputName}${ext}`));
    return;
  }

  const remoteUrl = String(job?.result?.originalImageUrl || "").trim();
  if (!remoteUrl) return;

  try {
    const response = await fetch(remoteUrl);
    if (!response.ok) return;
    const arrayBuffer = await response.arrayBuffer();
    const contentType = String(response.headers.get("content-type") || "");
    const ext = extensionForContentType(contentType) || extensionForRemoteUrl(remoteUrl) || ".png";
    await writeFile(path.join(targetDir, `${outputName}${ext}`), Buffer.from(arrayBuffer));
  } catch {}
}

function resolvePublicAssetFilePath(assetUrl) {
  const value = String(assetUrl || "").trim();
  if (!value) return "";
  if (value.startsWith("/generated-previews/")) {
    return path.join(generatedPreviewRoot, path.basename(value));
  }
  if (value.startsWith("/generated-thumbnails/")) {
    return path.join(generatedThumbnailRoot, path.basename(value));
  }
  if (value.startsWith("/generated-images/")) {
    return path.join(generatedImageRoot, path.basename(value));
  }
  if (value.startsWith("/order-assets/")) {
    const relativePath = value.replace(/^\/order-assets\//, "").split("/").join(path.sep);
    return path.join(orderAssetPublicRoot, relativePath);
  }
  // 原图只通过设备令牌鉴权的接口读取，不对公网静态暴露。
  if (value.startsWith("/order-original-downloads/")) {
    const relativePath = value.replace(/^\/order-original-downloads\//, "").split("/").join(path.sep);
    return path.join(orderOriginalArchiveRoot, relativePath);
  }
  if (value.startsWith("/body-book-color-pages/")) {
    return path.join(rootDir, "public", "body-book-color-pages", path.basename(value));
  }
  if (value.startsWith("/body-book-preset-pages/")) {
    return path.join(bodyBookPresetPageRoot, path.basename(value));
  }
  return "";
}

async function buildStorageSummary() {
  const [directoryStats, backupFiles, appSettings] = await Promise.all([
    Promise.all([
      summarizeStorageDirectory("任务记录", imageJobRoot, "jobRecords"),
      summarizeStorageDirectory("抽卡会话", drawCardSessionRoot, "drawCardSessions"),
      summarizeStorageDirectory("访客额度", visitorStateRoot, "visitorStates"),
      summarizeStorageDirectory("后台会话", adminSessionRoot, "adminSessions"),
      summarizeStorageDirectory("临时参考图", tempReferenceRoot, "tempReferences"),
      summarizeStorageDirectory("高清原图", generatedImageRoot, "generatedImages"),
      summarizeStorageDirectory("公开预览图", generatedPreviewRoot, "generatedPreviews"),
      summarizeStorageDirectory("任务缩略图", generatedThumbnailRoot, "generatedThumbnails"),
      summarizeStorageDirectory("任务参考图", jobReferenceRoot, "jobReferences"),
      summarizeStorageDirectory("参考图缩略图", jobReferenceThumbnailRoot, "jobReferenceThumbnails"),
      summarizeStorageDirectory("商户自定义打印", customPrintRoot, "customPrints")
    ]),
    listStorageBackups(),
    readAppSettings()
  ]);

  return {
    directories: directoryStats,
    backups: backupFiles,
    totals: {
      bytes: directoryStats.reduce((sum, item) => sum + item.bytes, 0),
      files: directoryStats.reduce((sum, item) => sum + item.files, 0)
    },
    cleanupDefaults: {
      retentionDays: normalizeCleanupRetentionDays(appSettings?.storageHistoryRetentionDays)
    }
  };
}

async function summarizeStorageDirectory(label, dirPath, key) {
  const stats = await getDirectoryTreeStats(dirPath);
  return {
    key,
    label,
    path: path.relative(rootDir, dirPath).replace(/\\/g, "/"),
    bytes: stats.bytes,
    files: stats.files,
    directories: stats.directories
  };
}

async function getDirectoryTreeStats(targetPath) {
  if (!(await fileExists(targetPath))) {
    return { bytes: 0, files: 0, directories: 0 };
  }

  const rootStat = await stat(targetPath);
  if (!rootStat.isDirectory()) {
    return {
      bytes: Number(rootStat.size || 0),
      files: 1,
      directories: 0
    };
  }

  let bytes = 0;
  let files = 0;
  let directories = 0;
  const queue = [targetPath];

  while (queue.length) {
    const current = queue.pop();
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        directories += 1;
        queue.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const entryStat = await stat(fullPath);
      files += 1;
      bytes += Number(entryStat.size || 0);
    }
  }

  return { bytes, files, directories };
}

async function listStorageBackups() {
  await mkdir(storageBackupRoot, { recursive: true });
  const entries = await readdir(storageBackupRoot, { withFileTypes: true });
  const backups = await Promise.all(
    entries
      .filter((entry) => {
        if (!entry.isFile()) return false;
        const ext = path.extname(entry.name).toLowerCase();
        if (ext === ".zip") return true;
        if (ext !== ".json") return false;
        return !entry.name.endsWith(".backup.json");
      })
      .map((entry) => readStorageBackupMetadata(entry.name))
  );
  return backups
    .filter(Boolean)
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
}

async function createStorageBackup() {
  await mkdir(storageBackupRoot, { recursive: true });
  const now = new Date();
  const backupId = randomUUID();
  const timestamp = formatBackupTimestamp(now);
  const filename = `storage-backup-${timestamp}-${backupId.slice(0, 8)}.json`;
  const payload = {
    meta: {
      backupId,
      kind: BACKUP_KIND_CONFIG,
      filename,
      createdAt: now.toISOString(),
      version: 1
    },
    data: {
      styles: await readStyles(),
      styleGroups: await readStyleGroups(),
      inviteCodes: await readInviteCodes(),
      merchants: await merchantStore.listMerchants(),
      appSettings: await readAppSettings()
    }
  };
  const filePath = getStorageBackupFilePath(filename);
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
  return {
    backupId,
    kind: BACKUP_KIND_CONFIG,
    filename,
    createdAt: payload.meta.createdAt,
    sizeBytes: Buffer.byteLength(`${JSON.stringify(payload, null, 2)}\n`, "utf-8"),
    version: payload.meta.version
  };
}

async function readStorageBackupMetadata(backupId) {
  const filePath = await resolveStorageBackupPathById(backupId);
  if (!filePath) return null;
  const fileStat = await stat(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const raw = ext === ".json"
    ? JSON.parse(await readFile(filePath, "utf-8"))
    : await readZipBackupSidecar(filePath);
  const meta = raw?.meta || {};
  const kind = String(meta.kind || (ext === ".zip" ? BACKUP_KIND_IMAGE_RANGE : BACKUP_KIND_CONFIG));
  return {
    backupId: String(meta.backupId || backupId),
    kind,
    filename: path.basename(filePath),
    createdAt: meta.createdAt || fileStat.mtime.toISOString(),
    sizeBytes: Number(fileStat.size || 0),
    version: Number(meta.version || 1),
    dateRange: meta.dateRange || null
  };
}

async function resolveStorageBackupPathById(backupId) {
  const normalizedId = String(backupId || "").trim();
  if (!normalizedId) return null;

  const directFilename = normalizedId.endsWith(".json") ? normalizedId : `${normalizedId}.json`;
  const directPath = path.join(storageBackupRoot, directFilename);
  if (await fileExists(directPath)) {
    return directPath;
  }

  const directZipPath = normalizedId.endsWith(".zip") ? path.join(storageBackupRoot, normalizedId) : path.join(storageBackupRoot, `${normalizedId}.zip`);
  if (await fileExists(directZipPath)) {
    return directZipPath;
  }

  const entries = await readdir(storageBackupRoot, { withFileTypes: true });
  const matched = entries.find((entry) => entry.isFile() && [".json", ".zip"].includes(path.extname(entry.name).toLowerCase()) && entry.name.includes(normalizedId));
  if (matched) {
    return path.join(storageBackupRoot, matched.name);
  }

  for (const entry of entries) {
    if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== ".json") continue;
    const fullPath = path.join(storageBackupRoot, entry.name);
    try {
      const raw = JSON.parse(await readFile(fullPath, "utf-8"));
      if (String(raw?.meta?.backupId || "").trim() === normalizedId) {
        if (String(raw?.meta?.kind || "") === BACKUP_KIND_IMAGE_RANGE) {
          const zipPath = getZipPathFromSidecar(fullPath, raw?.meta?.filename);
          if (zipPath && await fileExists(zipPath)) {
            return zipPath;
          }
        }
        return fullPath;
      }
    } catch {
      continue;
    }
  }

  return null;
}

function getStorageBackupFilePath(filename) {
  return path.join(storageBackupRoot, path.basename(String(filename || "")));
}

async function deleteStorageBackup(backupId) {
  const filePath = await resolveStorageBackupPathById(backupId);
  if (!filePath) return false;
  await rm(filePath, { force: true });
  if (path.extname(filePath).toLowerCase() === ".zip") {
    await rm(getZipBackupSidecarPath(filePath), { force: true });
  }
  return true;
}

async function createImageRangeBackup(options) {
  const startDate = normalizeDateInput(options.startDate);
  const endDate = normalizeDateInput(options.endDate);
  if (!startDate) {
    throw createHttpError(400, "请选择开始日期。");
  }
  if (!endDate) {
    throw createHttpError(400, "请选择结束日期。");
  }
  if (startDate > endDate) {
    throw createHttpError(400, "开始日期不能晚于结束日期。");
  }

  const startTime = new Date(`${startDate}T00:00:00`).getTime();
  const endTime = new Date(`${endDate}T23:59:59.999`).getTime();
  const jobItems = await collectImageBackupOriginals(startTime, endTime);
  const tempReferenceItems = await collectImageBackupTempReferences(startTime, endTime);
  const allItems = jobItems.concat(tempReferenceItems).sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));

  if (!allItems.length) {
    throw createHttpError(400, "所选日期范围内没有可备份图片。");
  }

  await mkdir(storageBackupRoot, { recursive: true });
  await mkdir(storageExportTempRoot, { recursive: true });

  const backupId = randomUUID();
  const zipFilename = `${startDate.replace(/-/g, "")}-${endDate.replace(/-/g, "")}.zip`;
  const tempDir = path.join(storageExportTempRoot, backupId);
  const createdAt = new Date().toISOString();

  try {
    await mkdir(tempDir, { recursive: true });
    const manifest = {
      version: 1,
      kind: BACKUP_KIND_IMAGE_RANGE,
      backupId,
      dateRange: { startDate, endDate },
      generatedAt: createdAt,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "local",
      items: []
    };

    for (const item of allItems) {
      const relativeArchivePath = item.archivePath.replace(/\//g, path.sep);
      const targetPath = path.join(tempDir, relativeArchivePath);
      await mkdir(path.dirname(targetPath), { recursive: true });
      await copyFile(item.sourceFilePath, targetPath);
      manifest.items.push({
        type: item.type,
        date: item.date,
        jobId: item.jobId || null,
        referenceId: item.referenceId || null,
        sourcePath: item.sourcePath,
        archivePath: item.archivePath,
        createdAt: item.createdAt
      });
    }

    await writeFile(path.join(tempDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");

    const outputPath = path.join(storageBackupRoot, zipFilename);
    const sidecarPath = getZipBackupSidecarPath(outputPath);
    if (await fileExists(outputPath)) {
      await rm(outputPath, { force: true });
    }
    if (await fileExists(sidecarPath)) {
      await rm(sidecarPath, { force: true });
    }
    await createZipFromDirectory(tempDir, outputPath);
    await writeFile(sidecarPath, `${JSON.stringify({
      meta: {
        backupId,
        kind: BACKUP_KIND_IMAGE_RANGE,
        filename: zipFilename,
        createdAt,
        version: 1,
        dateRange: { startDate, endDate }
      }
    }, null, 2)}\n`, "utf-8");

    return {
      backupId,
      kind: BACKUP_KIND_IMAGE_RANGE,
      filename: zipFilename,
      createdAt,
      sizeBytes: Number((await stat(outputPath)).size || 0),
      version: 1,
      dateRange: { startDate, endDate }
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function collectImageBackupOriginals(startTime, endTime) {
  const jobs = await listImageJobs();
  const items = [];

  for (const job of jobs) {
    const imageFilePath = await resolveJobImageFile(job);
    if (!imageFilePath) continue;
    const createdAt = String(job?.createdAt || "");
    const time = new Date(createdAt).getTime();
    if (!Number.isFinite(time) || time < startTime || time > endTime) continue;
    const date = formatArchiveDate(createdAt);
    const filename = path.basename(imageFilePath);
    items.push({
      type: "original",
      date,
      jobId: String(job.jobId || ""),
      referenceId: "",
      sourcePath: toRelativeStoragePath(imageFilePath),
      sourceFilePath: imageFilePath,
      archivePath: `${date}/originals/${filename}`,
      createdAt
    });
  }

  return items;
}

async function collectImageBackupTempReferences(startTime, endTime) {
  if (!(await fileExists(tempReferenceRoot))) return [];
  const entries = await readdir(tempReferenceRoot, { withFileTypes: true });
  const items = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const referenceId = entry.name;
    const dir = path.join(tempReferenceRoot, referenceId);
    const metadataPath = path.join(dir, "metadata.json");
    let metadata = null;

    try {
      metadata = JSON.parse(await readFile(metadataPath, "utf-8"));
    } catch {
      metadata = null;
    }

    const fallbackStat = await stat(dir);
    const createdAt = String(metadata?.createdAt || fallbackStat.mtime.toISOString());
    const time = new Date(createdAt).getTime();
    if (!Number.isFinite(time) || time < startTime || time > endTime) continue;
    const date = formatArchiveDate(createdAt);
    const fileEntries = await readdir(dir, { withFileTypes: true });

    for (const fileEntry of fileEntries) {
      if (!fileEntry.isFile() || fileEntry.name === "metadata.json") continue;
      const filePath = path.join(dir, fileEntry.name);
      items.push({
        type: "temp-reference",
        date,
        jobId: "",
        referenceId,
        sourcePath: toRelativeStoragePath(filePath),
        sourceFilePath: filePath,
        archivePath: `${date}/temp-references/${referenceId}/${fileEntry.name}`,
        createdAt
      });
    }
  }

  return items;
}

function normalizeDateInput(value) {
  const text = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return "";
  const date = new Date(`${text}T00:00:00`);
  if (Number.isNaN(date.getTime())) return "";
  return text;
}

function formatArchiveDate(value) {
  const date = new Date(value);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function normalizeImageJobPage(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_IMAGE_JOB_PAGE;
  const page = Number(value);
  if (!Number.isInteger(page) || page < 1) {
    throw createHttpError(400, "页码参数无效。");
  }
  return page;
}

function normalizeImageJobLimit(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_IMAGE_JOB_LIMIT;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1) {
    throw createHttpError(400, "每页数量参数无效。");
  }
  return Math.min(limit, MAX_IMAGE_JOB_LIMIT);
}

function normalizeImageJobQueryStatus(value) {
  const status = String(value || "all").trim() || "all";
  if (!IMAGE_JOB_QUERY_STATUS_VALUES.has(status)) {
    throw createHttpError(400, "任务状态参数无效。");
  }
  return status;
}

function normalizeImageJobSearch(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizeImageJobQueryDate(value) {
  if (value === undefined || value === null || value === "") return "";
  const normalized = normalizeDateInput(value);
  if (!normalized) {
    throw createHttpError(400, "日期参数无效。");
  }
  return normalized;
}

function normalizeBooleanQuery(value) {
  const text = String(value || "").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(text);
}

function matchesImageJobStatus(job, status) {
  if (status === "all") return true;
  return String(job?.status || "") === status;
}

function matchesImageJobLikedOnly(job, likedOnly) {
  if (!likedOnly) return true;
  return Boolean(job?.isLiked);
}

function matchesImageJobDate(job, date) {
  if (!date) return true;
  const createdAt = String(job?.createdAt || "");
  if (!createdAt) return false;
  const time = new Date(createdAt).getTime();
  if (!Number.isFinite(time)) return false;
  return formatArchiveDate(createdAt) === date;
}

function matchesImageJobSearch(job, search, owner = null) {
  if (!search) return true;
  const haystack = [
    job?.jobId,
    job?.prompt,
    job?.styleName,
    job?.styleGroupName,
    owner?.name,
    owner?.email,
    owner?.visitorId,
    owner?.accountId
  ]
    .map((value) => String(value || "").toLowerCase())
    .join("\n");
  return haystack.includes(search);
}

function toRelativeStoragePath(filePath) {
  return path.relative(rootDir, filePath).replace(/\\/g, "/");
}

async function createZipFromDirectory(sourceDir, outputPath) {
  // GNU tar's `-a` flag does not create a ZIP archive for a `.zip` filename;
  // it silently writes a tar stream instead. Use Python's standard-library
  // zipfile module so downloads are genuine ZIPs on both Windows and Linux.
  const pythonCommand = process.platform === "win32" ? "python" : "python3";
  const script = [
    "import pathlib, sys, zipfile",
    "source = pathlib.Path(sys.argv[1])",
    "output = pathlib.Path(sys.argv[2])",
    "with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:",
    "    for file_path in sorted(path for path in source.rglob('*') if path.is_file()):",
    "        archive.write(file_path, file_path.relative_to(source).as_posix())"
  ].join("\n");
  await execFileAsync(pythonCommand, ["-c", script, sourceDir, outputPath]);
}

async function createZipFromManifest(manifestEntries, outputPath) {
  // 按清单打包：manifestEntries 为 [{ name, path }]，name 是 zip 内的文件名。
  // 与 createZipFromDirectory 一样复用 Python 标准库，避免引入额外依赖。
  const manifestPath = path.join(storageExportTempRoot, `zip-manifest-${randomUUID()}.json`);
  await mkdir(storageExportTempRoot, { recursive: true });
  await writeFile(manifestPath, JSON.stringify(manifestEntries));
  const pythonCommand = process.platform === "win32" ? "python" : "python3";
  const script = [
    "import json, pathlib, sys, zipfile",
    "manifest = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding='utf-8'))",
    "output = pathlib.Path(sys.argv[2])",
    "used = set()",
    "with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:",
    "    for entry in manifest:",
    "        name = str(entry.get('name') or '')",
    "        file_path = pathlib.Path(str(entry.get('path') or ''))",
    "        if not name or name in used or not file_path.is_file():",
    "            continue",
    "        used.add(name)",
    "        archive.write(file_path, name)"
  ].join("\n");
  try {
    await execFileAsync(pythonCommand, ["-c", script, manifestPath, outputPath]);
  } finally {
    await rm(manifestPath, { force: true });
  }
}

async function createXlsxWorkbookFile(sheets) {
  // Keep this dependency-free: the service already relies on Python's standard
  // library for ZIP exports, and XLSX is a ZIP package of XML worksheets.
  const exportId = randomUUID();
  const inputPath = path.join(storageExportTempRoot, `xlsx-${exportId}.json`);
  const outputPath = path.join(storageExportTempRoot, `xlsx-${exportId}.xlsx`);
  const pythonCommand = process.platform === "win32" ? "python" : "python3";
  const script = [
    "import html, json, pathlib, sys, zipfile",
    "payload = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding='utf-8'))",
    "output = pathlib.Path(sys.argv[2])",
    "def esc(value): return html.escape(str(value if value is not None else ''), quote=False)",
    "def col(index):",
    "    result = ''",
    "    while index:",
    "        index, remainder = divmod(index - 1, 26)",
    "        result = chr(65 + remainder) + result",
    "    return result",
    "def cell(ref, value, style):",
    "    if isinstance(value, bool): return f'<c r=\\\"{ref}\\\" s=\\\"{style}\\\" t=\\\"b\\\"><v>{1 if value else 0}</v></c>'",
    "    if isinstance(value, (int, float)) and not isinstance(value, bool): return f'<c r=\\\"{ref}\\\" s=\\\"{style}\\\"><v>{value}</v></c>'",
    "    return f'<c r=\\\"{ref}\\\" s=\\\"{style}\\\" t=\\\"inlineStr\\\"><is><t>{esc(value)}</t></is></c>'",
    "def sheet_xml(rows):",
    "    width = max([len(row) for row in rows] or [1])",
    "    height = max(1, len(rows))",
    "    xml_rows = []",
    "    for row_number, row in enumerate(rows or [[]], 1):",
    "        cells = ''.join(cell(f'{col(column_number)}{row_number}', value, 1 if row_number == 1 else 0) for column_number, value in enumerate(row, 1))",
    "        xml_rows.append(f'<row r=\\\"{row_number}\\\">{cells}</row>')",
    "    columns = ''.join(f'<col min=\\\"{index}\\\" max=\\\"{index}\\\" width=\\\"{min(42, max(12, 14))}\\\" customWidth=\\\"1\\\"/>' for index in range(1, width + 1))",
    "    return f'<?xml version=\\\"1.0\\\" encoding=\\\"UTF-8\\\" standalone=\\\"yes\\\"?><worksheet xmlns=\\\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\\\"><dimension ref=\\\"A1:{col(width)}{height}\\\"/><sheetViews><sheetView workbookViewId=\\\"0\\\"><pane ySplit=\\\"1\\\" topLeftCell=\\\"A2\\\" activePane=\\\"bottomLeft\\\" state=\\\"frozen\\\"/></sheetView></sheetViews><cols>{columns}</cols><sheetData>{''.join(xml_rows)}</sheetData></worksheet>'",
    "safe_sheets = payload[:31] or [{'name': '明细', 'rows': [[]]}]",
    "sheet_entries = []",
    "used_names = set()",
    "for index, item in enumerate(safe_sheets, 1):",
    "    base = str(item.get('name') or f'Sheet{index}')[:31]",
    "    name = base",
    "    suffix = 2",
    "    while name in used_names:",
    "        name = f'{base[:28]}_{suffix}'",
    "        suffix += 1",
    "    used_names.add(name)",
    "    sheet_entries.append((name, item.get('rows') or [[]]))",
    "content_types = ['<?xml version=\\\"1.0\\\" encoding=\\\"UTF-8\\\" standalone=\\\"yes\\\"?><Types xmlns=\\\"http://schemas.openxmlformats.org/package/2006/content-types\\\"><Default Extension=\\\"rels\\\" ContentType=\\\"application/vnd.openxmlformats-package.relationships+xml\\\"/><Default Extension=\\\"xml\\\" ContentType=\\\"application/xml\\\"/><Override PartName=\\\"/xl/workbook.xml\\\" ContentType=\\\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\\\"/><Override PartName=\\\"/xl/styles.xml\\\" ContentType=\\\"application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml\\\"/>']",
    "content_types += [f'<Override PartName=\\\"/xl/worksheets/sheet{index}.xml\\\" ContentType=\\\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\\\"/>' for index in range(1, len(sheet_entries) + 1)]",
    "content_types.append('</Types>')",
    "workbook_sheets = ''.join(f'<sheet name=\\\"{esc(name)}\\\" sheetId=\\\"{index}\\\" r:id=\\\"rId{index}\\\"/>' for index, (name, _) in enumerate(sheet_entries, 1))",
    "workbook = f'<?xml version=\\\"1.0\\\" encoding=\\\"UTF-8\\\" standalone=\\\"yes\\\"?><workbook xmlns=\\\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\\\" xmlns:r=\\\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\\\"><sheets>{workbook_sheets}</sheets></workbook>'",
    "rels = ''.join(f'<Relationship Id=\\\"rId{index}\\\" Type=\\\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\\\" Target=\\\"worksheets/sheet{index}.xml\\\"/>' for index in range(1, len(sheet_entries) + 1)) + f'<Relationship Id=\\\"rId{len(sheet_entries) + 1}\\\" Type=\\\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles\\\" Target=\\\"styles.xml\\\"/>'",
    "workbook_rels = f'<?xml version=\\\"1.0\\\" encoding=\\\"UTF-8\\\" standalone=\\\"yes\\\"?><Relationships xmlns=\\\"http://schemas.openxmlformats.org/package/2006/relationships\\\">{rels}</Relationships>'",
    "root_rels = '<?xml version=\\\"1.0\\\" encoding=\\\"UTF-8\\\" standalone=\\\"yes\\\"?><Relationships xmlns=\\\"http://schemas.openxmlformats.org/package/2006/relationships\\\"><Relationship Id=\\\"rId1\\\" Type=\\\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\\\" Target=\\\"xl/workbook.xml\\\"/></Relationships>'",
    "styles = '<?xml version=\\\"1.0\\\" encoding=\\\"UTF-8\\\" standalone=\\\"yes\\\"?><styleSheet xmlns=\\\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\\\"><fonts count=\\\"2\\\"><font><sz val=\\\"11\\\"/><name val=\\\"Arial\\\"/></font><font><b/><color rgb=\\\"FFFFFFFF\\\"/><sz val=\\\"11\\\"/><name val=\\\"Arial\\\"/></font></fonts><fills count=\\\"3\\\"><fill><patternFill patternType=\\\"none\\\"/></fill><fill><patternFill patternType=\\\"gray125\\\"/></fill><fill><patternFill patternType=\\\"solid\\\"><fgColor rgb=\\\"FF0071E3\\\"/><bgColor indexed=\\\"64\\\"/></patternFill></fill></fills><borders count=\\\"1\\\"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count=\\\"1\\\"><xf numFmtId=\\\"0\\\" fontId=\\\"0\\\" fillId=\\\"0\\\" borderId=\\\"0\\\"/></cellStyleXfs><cellXfs count=\\\"2\\\"><xf numFmtId=\\\"0\\\" fontId=\\\"0\\\" fillId=\\\"0\\\" borderId=\\\"0\\\" xfId=\\\"0\\\"/><xf numFmtId=\\\"0\\\" fontId=\\\"1\\\" fillId=\\\"2\\\" borderId=\\\"0\\\" xfId=\\\"0\\\" applyFont=\\\"1\\\" applyFill=\\\"1\\\"/></cellXfs></styleSheet>'",
    "with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as archive:",
    "    archive.writestr('[Content_Types].xml', ''.join(content_types))",
    "    archive.writestr('_rels/.rels', root_rels)",
    "    archive.writestr('xl/workbook.xml', workbook)",
    "    archive.writestr('xl/_rels/workbook.xml.rels', workbook_rels)",
    "    archive.writestr('xl/styles.xml', styles)",
    "    for index, (_, rows) in enumerate(sheet_entries, 1): archive.writestr(f'xl/worksheets/sheet{index}.xml', sheet_xml(rows))"
  ].join("\n");
  await mkdir(storageExportTempRoot, { recursive: true });
  await writeFile(inputPath, JSON.stringify(Array.isArray(sheets) ? sheets : []), "utf-8");
  let created = false;
  try {
    await execFileAsync(pythonCommand, ["-c", script, inputPath, outputPath]);
    created = true;
    return outputPath;
  } finally {
    await rm(inputPath, { force: true });
    if (!created) await rm(outputPath, { force: true });
  }
}

function getZipBackupSidecarPath(zipFilePath) {
  const parsed = path.parse(zipFilePath);
  return path.join(parsed.dir, `${parsed.name}.backup.json`);
}

function getZipPathFromSidecar(sidecarPath, filename) {
  if (filename) {
    return path.join(path.dirname(sidecarPath), path.basename(String(filename)));
  }
  const parsed = path.parse(sidecarPath);
  const baseName = parsed.name.replace(/\.backup$/, "");
  return path.join(parsed.dir, `${baseName}.zip`);
}

async function readZipBackupSidecar(zipFilePath) {
  const sidecarPath = getZipBackupSidecarPath(zipFilePath);
  if (!(await fileExists(sidecarPath))) return null;
  try {
    return JSON.parse(await readFile(sidecarPath, "utf-8"));
  } catch {
    return null;
  }
}

async function cleanupStorageHistory(options) {
  const retentionDays = normalizeCleanupRetentionDays(options.retentionDays);
  const beforeTime = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const cleanVisitors = options.cleanVisitors === true;
  const cleanAdminSessions = options.cleanAdminSessions === true;
  const cleanTempReferences = options.cleanTempReferences !== false;
  const clearAllHistory = options.clearAllHistory !== false;

  const result = {
    retentionDays,
    clearAllHistory,
    deleted: {
      imageJobs: 0,
      drawCardSessions: 0,
      visitorStates: 0,
      adminSessions: 0,
      tempReferences: 0
    }
  };

  result.deleted.imageJobs = clearAllHistory ? await cleanupAllImageJobs() : await cleanupImageJobsBefore(beforeTime);
  result.deleted.drawCardSessions = clearAllHistory ? await cleanupAllJsonFiles(drawCardSessionRoot) : await cleanupJsonFilesBefore(drawCardSessionRoot, beforeTime);
  if (cleanVisitors) {
    result.deleted.visitorStates = clearAllHistory ? await cleanupAllJsonFiles(visitorStateRoot) : await cleanupJsonFilesBefore(visitorStateRoot, beforeTime);
  }
  if (cleanAdminSessions) {
    result.deleted.adminSessions = clearAllHistory ? await cleanupAllJsonFiles(adminSessionRoot) : await cleanupJsonFilesBefore(adminSessionRoot, beforeTime);
  }
  if (cleanTempReferences) {
    result.deleted.tempReferences = clearAllHistory ? await cleanupAllDirectories(tempReferenceRoot) : await cleanupDirectoriesBefore(tempReferenceRoot, beforeTime);
  }

  return result;
}

function normalizeCleanupRetentionDays(value) {
  const next = Number(value);
  if (!Number.isFinite(next)) return DEFAULT_STORAGE_CLEANUP_DAYS;
  return Math.min(Math.max(Math.round(next), 0), MAX_STORAGE_CLEANUP_DAYS);
}

async function cleanupImageJobsBefore(beforeTime) {
  const jobs = await listImageJobs();
  const targets = jobs.filter((job) => {
    const updatedAt = new Date(job?.updatedAt || job?.completedAt || job?.createdAt || 0).getTime();
    return Number.isFinite(updatedAt) && updatedAt <= beforeTime;
  });
  for (const job of targets) {
    activeImageJobs.get(job.jobId)?.abortController?.abort?.();
    await deleteImageJob(job);
  }
  return targets.length;
}

async function cleanupAllImageJobs() {
  const jobs = await listImageJobs();
  for (const job of jobs) {
    activeImageJobs.get(job.jobId)?.abortController?.abort?.();
    await deleteImageJob(job);
  }
  return jobs.length;
}

async function cleanupAllJsonFiles(dirPath) {
  if (!(await fileExists(dirPath))) return 0;
  const entries = await readdir(dirPath, { withFileTypes: true });
  let deleted = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    await rm(path.join(dirPath, entry.name), { force: true });
    deleted += 1;
  }
  return deleted;
}

async function cleanupJsonFilesBefore(dirPath, beforeTime) {
  if (!(await fileExists(dirPath))) return 0;
  const entries = await readdir(dirPath, { withFileTypes: true });
  let deleted = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const fullPath = path.join(dirPath, entry.name);
    const entryStat = await stat(fullPath);
    if (Number(entryStat.mtimeMs || 0) > beforeTime) continue;
    await rm(fullPath, { force: true });
    deleted += 1;
  }
  return deleted;
}

async function cleanupDirectoriesBefore(dirPath, beforeTime) {
  if (!(await fileExists(dirPath))) return 0;
  const entries = await readdir(dirPath, { withFileTypes: true });
  let deleted = 0;
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    const entryStat = await stat(fullPath);
    if (Number(entryStat.mtimeMs || 0) > beforeTime) continue;
    await rm(fullPath, { recursive: true, force: true });
    deleted += 1;
  }
  return deleted;
}

async function cleanupAllDirectories(dirPath) {
  if (!(await fileExists(dirPath))) return 0;
  const entries = await readdir(dirPath, { withFileTypes: true });
  let deleted = 0;
  for (const entry of entries) {
    await rm(path.join(dirPath, entry.name), { recursive: true, force: true });
    deleted += 1;
  }
  return deleted;
}

function formatBackupTimestamp(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  const second = String(date.getSeconds()).padStart(2, "0");
  return `${year}${month}${day}-${hour}${minute}${second}`;
}

function toPublicVisitorState(visitor) {
  const safeVisitor = normalizeVisitorState(visitor);
  return {
    visitorId: safeVisitor.visitorId,
    tier: safeVisitor.tier,
    quotaLimit: safeVisitor.quotaLimit,
    quotaUsed: safeVisitor.quotaUsed,
    quotaRemaining: Math.max(0, safeVisitor.quotaLimit - safeVisitor.quotaUsed),
    canGenerate: safeVisitor.quotaUsed < safeVisitor.quotaLimit,
    contactMessage: safeVisitor.contactMessage,
    sourceMerchantId: safeVisitor.sourceMerchantId,
    sourceMerchantName: safeVisitor.sourceMerchantName,
    sourceClaimedAt: safeVisitor.sourceClaimedAt,
    sourceExpiresAt: safeVisitor.sourceExpiresAt,
    storeOwnerAccountId: safeVisitor.storeOwnerAccountId,
    storeOwnerName: safeVisitor.storeOwnerName,
    storeOwnerWechatId: safeVisitor.storeOwnerWechatId,
    storeOwnerClaimedAt: safeVisitor.storeOwnerClaimedAt,
    storeOwnerExpiresAt: safeVisitor.storeOwnerExpiresAt
  };
}

async function listVisitorStates() {
  await mkdir(visitorStateRoot, { recursive: true });
  const entries = await readdir(visitorStateRoot, { withFileTypes: true });
  const visitors = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => readVisitorState(entry.name.replace(/\.json$/, "")))
  );
  return visitors.filter(Boolean);
}

function toPublicAdminVisitor(visitor) {
  const safeVisitor = normalizeVisitorState(visitor);
  return {
    visitorId: safeVisitor.visitorId,
    tier: safeVisitor.tier,
    quotaLimit: safeVisitor.quotaLimit,
    quotaUsed: safeVisitor.quotaUsed,
    quotaRemaining: Math.max(0, safeVisitor.quotaLimit - safeVisitor.quotaUsed),
    sourceMerchantId: safeVisitor.sourceMerchantId,
    sourceMerchantName: safeVisitor.sourceMerchantName,
    sourceClaimedAt: safeVisitor.sourceClaimedAt,
    sourceExpiresAt: safeVisitor.sourceExpiresAt,
    storeOwnerAccountId: safeVisitor.storeOwnerAccountId,
    storeOwnerName: safeVisitor.storeOwnerName,
    storeOwnerWechatId: safeVisitor.storeOwnerWechatId,
    storeOwnerClaimedAt: safeVisitor.storeOwnerClaimedAt,
    storeOwnerExpiresAt: safeVisitor.storeOwnerExpiresAt,
    invitedAt: safeVisitor.invitedAt,
    createdAt: safeVisitor.createdAt,
    updatedAt: safeVisitor.updatedAt
  };
}

function toPublicVisitSession(session) {
  const safeSession = normalizeVisitSession(session);
  return {
    sessionId: safeSession.sessionId,
    visitorId: safeSession.visitorId,
    experienceType: safeSession.experienceType,
    route: safeSession.route,
    sourceMerchantId: safeSession.sourceMerchantId,
    sourceMerchantName: safeSession.sourceMerchantName,
    startedAt: safeSession.startedAt,
    lastHeartbeatAt: safeSession.lastHeartbeatAt,
    endedAt: safeSession.endedAt,
    durationSeconds: safeSession.durationSeconds,
    status: safeSession.status,
    createdAt: safeSession.createdAt,
    updatedAt: safeSession.updatedAt
  };
}

function toPublicAdminVisitorRecord(record) {
  const rawLastVisitDurationSeconds = record?.lastVisitDurationSeconds;
  return {
    visitorId: String(record?.visitorId || ""),
    sourceMerchantId: String(record?.sourceMerchantId || ""),
    sourceMerchantName: String(record?.sourceMerchantName || ""),
    lastActiveAt: record?.lastActiveAt || null,
    lastVisitDurationSeconds: rawLastVisitDurationSeconds === null || rawLastVisitDurationSeconds === undefined || rawLastVisitDurationSeconds === ""
      ? null
      : Number.isFinite(Number(rawLastVisitDurationSeconds))
        ? Math.max(0, Math.round(Number(rawLastVisitDurationSeconds)))
        : null,
    generationCount: Math.max(0, Number(record?.generationCount || 0)),
    orderTotalCents: Math.max(0, Number(record?.orderTotalCents || 0)),
    createdAt: record?.createdAt || null,
    updatedAt: record?.updatedAt || null
  };
}

function getOrderPricingSnapshot(settings) {
  const safeSettings = normalizeAppSettings(settings);
  return {
    enabled: safeSettings.fridgeMagnetOrderingEnabled === true,
    coinPurchaseUnitPriceCents: safeSettings.coinPurchaseUnitPriceCents,
    merchantCoinPurchaseUnitPriceCents: safeSettings.merchantCoinPurchaseUnitPriceCents,
    beanPurchaseUnitPriceCents: safeSettings.beanPurchaseUnitPriceCents,
    unitPriceCents: safeSettings.fridgeMagnetUnitPriceCents,
    singleItemShippingFeeCents: safeSettings.singleItemShippingFeeCents,
    freeShippingItemCount: DEFAULT_FREE_SHIPPING_ITEM_COUNT,
    paymentMode: safeSettings.paymentMode,
    manualPaymentExpireDays: safeSettings.manualPaymentExpireDays,
    contactWechatId: safeSettings.contactWechatId,
    onsite: {
      enabled: safeSettings.onsiteUnitPriceCents > 0,
      unitPriceCents: safeSettings.onsiteUnitPriceCents,
      paymentMode: safeSettings.onsitePaymentMode
    },
    bodyBook: {
      enabled: safeSettings.bodyBookOrderingEnabled === true && safeSettings.bodyBookPriceCents > 0,
      priceCents: safeSettings.bodyBookPriceCents,
      shippingFeeCents: safeSettings.bodyBookShippingFeeCents
    }
  };
}

// 到店订单的收款方式按订单所属店家解析，未识别到店家时回落到全局配置。
async function resolveOrderOnsitePaymentMode(order, pricing) {
  const storeOwnerAccountId = String(order?.storeOwnerAccountId || "");
  if (!storeOwnerAccountId) return normalizeOnsitePaymentMode(pricing?.onsite?.paymentMode);
  const storeSettings = (await readMerchantSettingsMap())[storeOwnerAccountId];
  return resolveStoreOnsitePaymentMode(storeSettings, pricing?.onsite?.paymentMode);
}

async function buildOrderPricingConfig(order) {
  const pricing = getOrderPricingSnapshot(await readAppSettings());
  if (normalizeOrderFulfillmentMode(order?.fulfillmentMode) !== "onsite") return pricing;
  return {
    ...pricing,
    onsite: {
      ...pricing.onsite,
      paymentMode: await resolveOrderOnsitePaymentMode(order, pricing)
    }
  };
}

// 商户工作台购币按商户价并应用阶梯折扣，普通用户按普通价。
async function resolveCoinPurchaseUnitPriceCents(req, pricing, coinCount) {
  let isMerchant = false;
  try {
    await resolveMerchantAccess(req);
    isMerchant = true;
  } catch {}
  if (!isMerchant) return pricing.coinPurchaseUnitPriceCents;
  if (coinCount < MERCHANT_COIN_MIN_PURCHASE_COUNT) {
    throw createHttpError(400, "商户购买币每次至少 100 币。");
  }
  return getMerchantCoinUnitPriceCents(pricing.merchantCoinPurchaseUnitPriceCents, coinCount);
}

async function enrichBodyBookOrderThemeName(order) {
  if (!order || order.experienceType !== "body-book" || order.bodyBookThemeName) return order;
  try {
    const fullOrder = orderStore.readOrderWithRelations(order.id);
    const createdEvent = fullOrder?.paymentEvents?.find((event) => event.eventType === "order_created");
    const projectId = String(createdEvent?.payload?.projectId || "").trim();
    const project = projectId ? await readBodyBookSession(projectId) : null;
    const themeName = getBookTheme(project?.themeId)?.name || "";
    return themeName ? { ...order, bodyBookThemeName: themeName } : order;
  } catch {
    return order;
  }
}

function calculateBodyBookOrderAmounts(pricing, quantity = 1) {
  const priceCents = normalizeMoneyCents(pricing?.priceCents, DEFAULT_BODY_BOOK_PRICE_CENTS);
  const shippingFeeCents = normalizeMoneyCents(pricing?.shippingFeeCents, DEFAULT_BODY_BOOK_SHIPPING_FEE_CENTS);
  const itemCount = Math.max(1, Math.trunc(Number(quantity || 1)));
  const subtotalCents = priceCents * itemCount;
  return {
    itemCount,
    unitPriceCents: priceCents,
    shippingFeeCents,
    subtotalCents,
    totalCents: subtotalCents + shippingFeeCents
  };
}

function normalizeBeanPurchaseCount(value) {
  const beanCount = Math.trunc(Number(value || 0));
  if (!Number.isFinite(beanCount) || beanCount < 1 || beanCount > 1000) {
    throw createHttpError(400, "购买数量需为 1 到 1000 之间的整数。");
  }
  return beanCount;
}

function normalizeCoinPurchaseCount(value) {
  const coinCount = Math.trunc(Number(value || 0));
  if (!Number.isFinite(coinCount) || coinCount < 1 || coinCount > 1000) {
    throw createHttpError(400, "购买数量需为 1 到 1000 之间的整数。");
  }
  return coinCount;
}

// 商户购币阶梯价：100 币起充；300 币 8 折，500 币及以上 6 折。
const MERCHANT_COIN_MIN_PURCHASE_COUNT = 100;
function getMerchantCoinUnitPriceCents(baseUnitPriceCents, coinCount) {
  const base = Math.max(1, Math.trunc(Number(baseUnitPriceCents || 0)));
  const rate = coinCount >= 500 ? 0.6 : coinCount >= 300 ? 0.8 : 1;
  return Math.max(1, Math.round(base * rate));
}

function getOrderPayableCents(order) {
  return Math.max(0, Math.trunc(Number(order?.payableCents ?? order?.totalCents ?? 0)));
}

function getOrderExpireMs(pricing) {
  const paymentMode = normalizeOrderPaymentMode(pricing?.paymentMode);
  if (paymentMode === "manual") {
    return normalizeManualPaymentExpireDays(pricing?.manualPaymentExpireDays) * 24 * 60 * 60 * 1000;
  }
  return ORDER_PAYMENT_EXPIRE_MS;
}

function prepareInitialOrderPayment(order, pricing, intent) {
  const paymentMode = normalizeOrderPaymentMode(pricing?.paymentMode);
  if (paymentMode !== "manual") {
    return {
      status: "payment_required",
      mode: "wechat",
      expiresAt: order.expiresAt
    };
  }
  commerceStore.markPaymentPrepared(intent.id, {
    channel: "manual_collection",
    eventId: `${order.id}:manual_collection`,
    payload: { mode: "manual", orderNo: order.orderNo }
  });
  return {
    status: "manual_payment_required",
    mode: "manual",
    channel: "manual_collection",
    expiresAt: order.expiresAt
  };
}

function prepareInitialBeanPurchasePayment(intent, pricing) {
  const paymentMode = normalizeOrderPaymentMode(pricing?.paymentMode);
  if (paymentMode !== "manual") {
    return {
      status: "payment_required",
      mode: "wechat",
      expiresAt: intent.expiresAt
    };
  }
  commerceStore.markPaymentPrepared(intent.id, {
    channel: "manual_collection",
    eventId: `${intent.id}:manual_collection`,
    payload: { mode: "manual", purchaseNo: String(intent.metadata?.purchaseNo || "") }
  });
  return {
    status: "manual_payment_required",
    mode: "manual",
    channel: "manual_collection",
    expiresAt: intent.expiresAt
  };
}

function prepareInitialCoinPurchasePayment(intent, pricing) {
  const paymentMode = normalizeOrderPaymentMode(pricing?.paymentMode);
  if (paymentMode !== "manual") {
    return {
      status: "payment_required",
      mode: "wechat",
      expiresAt: intent.expiresAt
    };
  }
  commerceStore.markPaymentPrepared(intent.id, {
    channel: "manual_collection",
    eventId: `${intent.id}:manual_collection`,
    payload: { mode: "manual", purchaseNo: String(intent.metadata?.purchaseNo || "") }
  });
  return {
    status: "manual_payment_required",
    mode: "manual",
    channel: "manual_collection",
    expiresAt: intent.expiresAt
  };
}

async function prepareOrderPayment({ req, order, intent, pricing, oauthCode = "" }) {
  const paymentMode = normalizeOrderPaymentMode(pricing?.paymentMode);
  if (paymentMode === "manual" || order.lastPaymentChannel === "manual_collection") {
    return prepareInitialOrderPayment(order, { ...pricing, paymentMode: "manual" }, intent);
  }
  if (intent.status === "cancelled") throw createHttpError(409, "该订单已取消，无法继续支付。");

  if (!isValidWechatOutTradeNo(order.outTradeNo)) {
    const nextOutTradeNo = generateWechatOutTradeNo(order.experienceType === "body-book" ? "BB" : "FM");
    const repairedOrder = orderStore.replaceOrderOutTradeNo(order.id, nextOutTradeNo);
    const repairedIntent = commerceStore.replacePaymentIntentOutTradeNo(intent.id, nextOutTradeNo);
    if (!repairedOrder || !repairedIntent) throw createHttpError(500, "修复微信支付单失败，请重新下单。", "支付单修复失败，请重新下单。");
    order = repairedOrder;
    intent = repairedIntent;
  }

  const description = order.experienceType === "body-book" ? "宝宝认知书实体书" : "AI 定制冰箱贴";
  if (isMiniProgramRequest(req)) {
    const payment = await createWechatJsapiPayment({
      intent,
      openId: getMiniProgramPaymentOpenId(req),
      description,
      config: assertWechatMiniProgramPaymentConfigured()
    });
    orderStore.updateOrder(order.id, {
      wechatOpenId: String(req.webAccount?.openId || ""),
      lastPaymentChannel: payment.channel,
      lastPaymentError: ""
    });
    return { ...payment, mode: "wechat", expiresAt: order.expiresAt };
  }
  if (isWechatBrowser(req)) {
    if (!oauthCode) {
      return {
        status: "requires_authorization",
        mode: "wechat",
        channel: "wechat_jsapi",
        authorizationUrl: createOrderPaymentAuthorizationUrl(req, order)
      };
    }
    const openId = await fetchWechatOpenId(oauthCode);
    const payment = await createWechatJsapiPayment({ intent, openId, description });
    orderStore.updateOrder(order.id, {
      wechatOpenId: openId,
      lastPaymentChannel: payment.channel,
      lastPaymentError: ""
    });
    return { ...payment, mode: "wechat", expiresAt: order.expiresAt };
  }

  const payment = await createWechatNativePayment({ intent, description });
  orderStore.updateOrder(order.id, {
    lastPaymentChannel: payment.channel,
    lastPaymentError: ""
  });
  return { ...payment, mode: "wechat", expiresAt: order.expiresAt };
}

async function prepareBeanPurchasePayment({ req, intent, pricing, oauthCode = "" }) {
  const paymentMode = normalizeOrderPaymentMode(pricing?.paymentMode);
  if (paymentMode === "manual" || intent.channel === "manual_collection") {
    return prepareInitialBeanPurchasePayment(intent, { ...pricing, paymentMode: "manual" });
  }
  if (intent.status === "cancelled") throw createHttpError(409, "该购买单已取消，无法继续支付。");
  if (!isValidWechatOutTradeNo(intent.outTradeNo)) {
    const repaired = commerceStore.replacePaymentIntentOutTradeNo(intent.id, generateWechatOutTradeNo("BP"));
    if (!repaired) throw createHttpError(500, "修复微信支付单失败，请重新购买。", "支付单修复失败，请重新购买。");
    intent = repaired;
  }
  if (isMiniProgramRequest(req)) {
    const payment = await createWechatJsapiPayment({
      intent,
      openId: getMiniProgramPaymentOpenId(req),
      description: "购买豆豆",
      config: assertWechatMiniProgramPaymentConfigured()
    });
    return { ...payment, mode: "wechat", expiresAt: intent.expiresAt };
  }
  if (isWechatBrowser(req)) {
    if (!oauthCode) {
      return {
        status: "requires_authorization",
        mode: "wechat",
        channel: "wechat_jsapi",
        authorizationUrl: createBeanPurchasePaymentAuthorizationUrl(req, intent)
      };
    }
    const openId = await fetchWechatOpenId(oauthCode);
    const payment = await createWechatJsapiPayment({ intent, openId, description: "购买豆豆" });
    return { ...payment, mode: "wechat", expiresAt: intent.expiresAt };
  }
  const payment = await createWechatNativePayment({ intent, description: "购买豆豆" });
  return { ...payment, mode: "wechat", expiresAt: intent.expiresAt };
}

async function prepareCoinPurchasePayment({ req, intent, pricing, oauthCode = "" }) {
  const paymentMode = normalizeOrderPaymentMode(pricing?.paymentMode);
  if (paymentMode === "manual" || intent.channel === "manual_collection") {
    return prepareInitialCoinPurchasePayment(intent, { ...pricing, paymentMode: "manual" });
  }
  if (intent.status === "cancelled") throw createHttpError(409, "该购买单已取消，无法继续支付。");
  if (!isValidWechatOutTradeNo(intent.outTradeNo)) {
    const repaired = commerceStore.replacePaymentIntentOutTradeNo(intent.id, generateWechatOutTradeNo("CP"));
    if (!repaired) throw createHttpError(500, "修复微信支付单失败，请重新购买。", "支付单修复失败，请重新购买。");
    intent = repaired;
  }
  if (isMiniProgramRequest(req)) {
    const payment = await createWechatJsapiPayment({
      intent,
      openId: getMiniProgramPaymentOpenId(req),
      description: "购买币",
      config: assertWechatMiniProgramPaymentConfigured()
    });
    return { ...payment, mode: "wechat", expiresAt: intent.expiresAt };
  }
  if (isWechatBrowser(req)) {
    if (!oauthCode) {
      return {
        status: "requires_authorization",
        mode: "wechat",
        channel: "wechat_jsapi",
        authorizationUrl: createCoinPurchasePaymentAuthorizationUrl(req, intent)
      };
    }
    const openId = await fetchWechatOpenId(oauthCode);
    const payment = await createWechatJsapiPayment({ intent, openId, description: "购买币" });
    return { ...payment, mode: "wechat", expiresAt: intent.expiresAt };
  }
  const payment = await createWechatNativePayment({ intent, description: "购买币" });
  return { ...payment, mode: "wechat", expiresAt: intent.expiresAt };
}

function calculateOrderAmounts(itemCount, pricing) {
  const safeItemCount = Math.max(0, Number(itemCount || 0));
  const safeUnitPrice = normalizeMoneyCents(pricing?.unitPriceCents, DEFAULT_FRIDGE_MAGNET_UNIT_PRICE_CENTS);
  const safeShipping = normalizeMoneyCents(pricing?.singleItemShippingFeeCents, DEFAULT_SINGLE_ITEM_SHIPPING_FEE_CENTS);
  const subtotalCents = safeItemCount * safeUnitPrice;
  const shippingFeeCents = safeItemCount === 1 ? safeShipping : 0;
  return {
    itemCount: safeItemCount,
    unitPriceCents: safeUnitPrice,
    shippingFeeCents,
    subtotalCents,
    totalCents: subtotalCents + shippingFeeCents
  };
}

function calculateOnsiteOrderAmounts(pricing, quantity = 1) {
  const priceCents = normalizeMoneyCents(pricing?.unitPriceCents, DEFAULT_ONSITE_UNIT_PRICE_CENTS);
  const itemCount = Math.max(1, Math.trunc(Number(quantity || 1)));
  const subtotalCents = priceCents * itemCount;
  return {
    itemCount,
    unitPriceCents: priceCents,
    shippingFeeCents: 0,
    subtotalCents,
    totalCents: subtotalCents
  };
}

function normalizeOrderFulfillmentMode(value) {
  const mode = String(value || "").trim().toLowerCase();
  return mode === "onsite" ? "onsite" : "mail";
}

function normalizeRequestedOrderItems(payload) {
  const rawItems = Array.isArray(payload?.items) ? payload.items : [];
  const fallbackJobIds = Array.isArray(payload?.jobIds) ? payload.jobIds : [];
  const sourceItems = rawItems.length
    ? rawItems
    : fallbackJobIds.map((jobId) => ({ jobId, quantity: 1 }));
  const quantitiesByJobId = new Map();

  sourceItems.forEach((rawItem) => {
    const jobId = String(rawItem?.jobId || "").trim();
    if (!jobId) return;

    const quantity = Object.prototype.hasOwnProperty.call(rawItem || {}, "quantity")
      ? normalizeRequestedOrderItemQuantity(rawItem.quantity)
      : 1;
    if (quantity === 0) return;
    const nextQuantity = (quantitiesByJobId.get(jobId) || 0) + quantity;
    if (nextQuantity > 99) {
      throw createHttpError(400, "同款数量需在 1 到 99 之间。");
    }
    quantitiesByJobId.set(jobId, nextQuantity);
  });

  return Array.from(quantitiesByJobId.entries()).map(([jobId, quantity]) => ({
    jobId,
    quantity
  }));
}

function normalizeRequestedOrderItemQuantity(value) {
  const quantity = Number(value);
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 99) {
    throw createHttpError(400, "同款数量需在 0 到 99 之间。");
  }
  return quantity;
}

function normalizeOrderPaymentStatus(value, fallback = "unpaid") {
  const current = String(value || fallback).trim();
  return ORDER_PAYMENT_STATUS_VALUES.has(current) ? current : fallback;
}

function normalizeOrderFulfillmentStatus(value, fallback = "new") {
  const current = String(value || fallback).trim();
  return ORDER_FULFILLMENT_STATUS_VALUES.has(current) ? current : fallback;
}

function normalizeOrderStatus(value, fallback = "pending_payment") {
  const current = String(value || fallback).trim();
  return ORDER_STATUS_VALUES.has(current) ? current : fallback;
}

function maskPhone(phone) {
  const normalized = String(phone || "").replace(/\s+/g, "");
  if (normalized.length < 7) return normalized;
  return `${normalized.slice(0, 3)}****${normalized.slice(-4)}`;
}

function generateOrderNo() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const hour = String(now.getHours()).padStart(2, "0");
  const minute = String(now.getMinutes()).padStart(2, "0");
  const second = String(now.getSeconds()).padStart(2, "0");
  const random = Math.random().toString().slice(2, 8);
  return `FM${year}${month}${day}${hour}${minute}${second}${random}`;
}

function generateWechatOutTradeNo(prefix = "WX") {
  const safePrefix = String(prefix || "WX").replace(/[^0-9A-Za-z]/g, "").slice(0, 6) || "WX";
  const randomPartLength = 32 - safePrefix.length;
  return `${safePrefix}${randomUUID().replace(/-/g, "").slice(0, randomPartLength)}`;
}

function isValidWechatOutTradeNo(value) {
  return /^[0-9A-Za-z_-]{6,32}$/.test(String(value || ""));
}

function buildOrderReturnUrl(req, order) {
  const origin = getRequestOrigin(req);
  const prefix = order?.experienceType === "body-book" ? "/book/orders" : "/fridge/orders";
  return `${origin}${prefix}/${encodeURIComponent(order.id)}?token=${encodeURIComponent(order.publicToken)}`;
}

function getRequestOrigin(req) {
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  const protocol = forwardedProto || (req.secure ? "https" : "http");
  return `${protocol}://${host}`;
}

function getWechatConfig() {
  return {
    appId: String(process.env.WECHAT_PAY_APP_ID || "").trim(),
    mchId: String(process.env.WECHAT_PAY_MCH_ID || "").trim(),
    apiV3Key: String(process.env.WECHAT_PAY_API_V3_KEY || "").trim(),
    serialNo: String(process.env.WECHAT_PAY_SERIAL_NO || "").trim(),
    privateKey: normalizePem(process.env.WECHAT_PAY_PRIVATE_KEY),
    notifyUrl: String(process.env.WECHAT_PAY_NOTIFY_URL || "").trim(),
    oauthRedirectUrl: String(process.env.WECHAT_OAUTH_REDIRECT_URL || "").trim()
  };
}

function getWechatMiniProgramConfig() {
  return {
    appId: String(process.env.WECHAT_MINIPROGRAM_APP_ID || "").trim(),
    appSecret: String(process.env.WECHAT_MINIPROGRAM_APP_SECRET || "").trim()
  };
}

function getWechatMiniProgramPaymentConfig() {
  return {
    ...getWechatConfig(),
    appId: String(process.env.WECHAT_MINIPROGRAM_APP_ID || "").trim()
  };
}

async function fetchWechatMiniProgramIdentity(code) {
  const config = getWechatMiniProgramConfig();
  if (!config.appId || !config.appSecret) {
    throw createHttpError(503, "小程序微信登录未完成配置。", "小程序登录暂未配置完成，请联系管理员。");
  }
  const url = new URL("https://api.weixin.qq.com/sns/jscode2session");
  url.searchParams.set("appid", config.appId);
  url.searchParams.set("secret", config.appSecret);
  url.searchParams.set("js_code", String(code || ""));
  url.searchParams.set("grant_type", "authorization_code");
  const response = await fetch(url, { method: "GET" });
  const payload = await response.json().catch(() => ({}));
  const openId = String(payload.openid || "").trim();
  if (!response.ok || payload.errcode || !openId) {
    throw createHttpError(502, payload.errmsg || "小程序微信登录失败，请稍后重试。");
  }
  return { openId, nickname: "", avatarUrl: "" };
}

function isTrustedWechatAvatarUrl(value) {
  try {
    const url = new URL(String(value || "").trim());
    const hostname = url.hostname.toLowerCase();
    return url.protocol === "https:" && (hostname === "qlogo.cn" || hostname.endsWith(".qlogo.cn"));
  } catch {
    return false;
  }
}

async function fetchTrustedWechatAvatar(avatarUrl) {
  const allowedContentTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
  const maxBytes = 3 * 1024 * 1024;
  let currentUrl = String(avatarUrl || "").trim();

  for (let redirectCount = 0; redirectCount < 4; redirectCount += 1) {
    if (!isTrustedWechatAvatarUrl(currentUrl)) throw createHttpError(400, "微信头像地址无效。");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    let response;
    try {
      response = await fetch(currentUrl, { redirect: "manual", signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw createHttpError(502, "微信头像跳转失败。");
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    if (!response.ok) throw createHttpError(502, "微信头像加载失败。");

    const contentType = String(response.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
    const contentLength = Number(response.headers.get("content-length") || 0);
    if (!allowedContentTypes.has(contentType) || (contentLength && contentLength > maxBytes)) {
      throw createHttpError(502, "微信头像格式无效。");
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > maxBytes) throw createHttpError(502, "微信头像文件无效。");
    return { contentType, bytes };
  }

  throw createHttpError(502, "微信头像跳转次数过多。");
}

function normalizeShippingCarrierCode(value) {
  const normalized = String(value || "").trim().toLowerCase().replace(/\s+/g, "");
  if (!normalized) return "";
  return SHIPPING_CARRIER_OPTIONS.find((carrier) =>
    carrier.code === normalized || carrier.aliases.some((alias) => alias.toLowerCase() === normalized)
  )?.code || "";
}

function getShippingCarrierName(value) {
  const carrierCode = normalizeShippingCarrierCode(value);
  return SHIPPING_CARRIER_OPTIONS.find((carrier) => carrier.code === carrierCode)?.name || "";
}

function normalizePem(value) {
  return String(value || "").trim().replace(/\\n/g, "\n");
}

async function toPublicWebAccountState(req, account) {
  const visitor = await getVisitorState(req).catch(() => null);
  const storeOwner = getActiveVisitorStoreOwner(visitor);
  const storeOwnerFields = {
    storeOwnerAccountId: storeOwner?.storeOwnerAccountId || "",
    storeOwnerName: storeOwner?.storeOwnerName || "",
    storeOwnerWechatId: storeOwner?.storeOwnerWechatId || "",
    storeOwnerExpiresAt: storeOwner?.storeOwnerExpiresAt || null
  };
  if (!account) {
    // 懒创建：没有账户时不写库，按新手奖励回显一份预览余额，
    // 等用户真正开始制作/下单时再创建账户并写入账本。
    // 已被该 IP / 设备领过时不再显示奖励，避免"显示 5 币、建号变 0 币"。
    const eligible = commerceStore.isSignupBonusEligible({
      ip: req.webClientIp || getClientIp(req),
      deviceId: req.webDeviceId || ""
    });
    const settings = eligible ? await readAppSettings() : null;
    const previewCoins = eligible ? Math.max(0, Math.trunc(Number(settings.defaultCoinBonus || 0))) : 0;
    const previewBeans = eligible ? Math.max(0, Math.trunc(Number(settings.defaultBeanBonus || 0))) : 0;
    return {
      visitorId: req.visitorId,
      tier: "web_account",
      authenticated: true,
      isMerchant: false,
      quotaLimit: previewCoins,
      quotaUsed: 0,
      quotaRemaining: previewCoins,
      canGenerate: previewCoins > 0,
      contactMessage: "",
      account: {
        id: "",
        isGuest: true,
        isRegistered: false,
        username: "新访客",
        defaultWechatNickname: "",
        hasWechatProfile: false,
        wechatAvatarUrl: "/account-avatars/default-avatar.svg",
        email: "",
        accountStatus: "active",
        coinBalance: previewCoins,
        beanBalance: previewBeans,
        referralBalanceCents: 0,
        referralPendingCents: 0,
        canRedeemOriginalDownloads: false,
        paidOriginalDownloadCents: 0,
        originalDownloadAllowance: { paidCents: 0, unlimited: false, total: 0, used: 0, remaining: 0, adjustment: 0 },
        createdAt: null
      },
      redemptionEntitlements: { fridgeMagnetItemCount: 0, bodyBookPrintCount: 0 },
      ...storeOwnerFields,
      authorizationUrl: ""
    };
  }
  const publicAccount = toPublicCommerceAccount(account);
  return {
    visitorId: req.visitorId,
    tier: "web_account",
    authenticated: true,
    isMerchant: Boolean(resolveMerchantIdentity(account).merchantAccount),
    quotaLimit: publicAccount.coinBalance,
    quotaUsed: 0,
    quotaRemaining: publicAccount.coinBalance,
    canGenerate: publicAccount.accountStatus !== "disabled" && publicAccount.coinBalance > 0,
    contactMessage: publicAccount.accountStatus === "disabled" ? "该账户已被禁用，请联系管理员。" : "",
    account: publicAccount,
    redemptionEntitlements: commerceStore.getRedemptionEntitlementSummary(publicAccount.id),
    ...storeOwnerFields,
    authorizationUrl: ""
  };
}

function getWebWechatOAuthConfig(req = null) {
  const appId = String(process.env.WECHAT_PAY_APP_ID || "").trim();
  const appSecret = String(process.env.WECHAT_OAUTH_APP_SECRET || "").trim();
  const configuredRedirectUrl = String(process.env.WECHAT_WEB_OAUTH_REDIRECT_URL || "").trim();
  return {
    appId,
    appSecret,
    redirectUrl: configuredRedirectUrl || (req ? `${getRequestOrigin(req)}/api/auth/wechat/callback` : ""),
    stateSecret: String(process.env.WECHAT_OAUTH_STATE_SECRET || appSecret || "").trim()
  };
}

function safeReturnPath(value) {
  const text = String(value || "").trim();
  if (!text) return "/";
  try {
    const parsed = new URL(text, "https://local.invalid");
    if (!parsed.pathname.startsWith("/")) return "/";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}

function createWebWechatOAuthState(returnTo) {
  const config = getWebWechatOAuthConfig();
  if (!config.stateSecret) throw createHttpError(503, "微信网页授权未完成配置：缺少 WECHAT_OAUTH_APP_SECRET。", "微信网页授权尚未配置完成。");
  const payload = Buffer.from(JSON.stringify({
    returnTo: safeReturnPath(returnTo),
    nonce: randomUUID(),
    expiresAt: Date.now() + 10 * 60 * 1000
  }), "utf-8").toString("base64url");
  const signature = createHmac("sha256", config.stateSecret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function verifyWebWechatOAuthState(value) {
  const [payload, signature] = String(value || "").split(".");
  const config = getWebWechatOAuthConfig();
  if (!payload || !signature || !config.stateSecret) throw createHttpError(400, "微信授权状态无效，请重新发起授权。", "微信授权已失效，请重试。");
  const expected = createHmac("sha256", config.stateSecret).update(payload).digest("base64url");
  if (!safeCompareString(signature, expected)) throw createHttpError(400, "微信授权状态校验失败。", "微信授权已失效，请重试。");
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8"));
  } catch {
    throw createHttpError(400, "微信授权状态格式错误。", "微信授权已失效，请重试。");
  }
  if (!Number.isFinite(Number(parsed?.expiresAt)) || Number(parsed.expiresAt) < Date.now()) {
    throw createHttpError(400, "微信授权状态已过期。", "微信授权已过期，请重试。");
  }
  return { returnTo: safeReturnPath(parsed.returnTo) };
}

function createWebWechatAuthorizationUrl(req, returnTo = "/") {
  if (!isWechatBrowser(req)) return "";
  const config = getWebWechatOAuthConfig(req);
  if (!config.appId || !config.appSecret || !config.redirectUrl) return "";
  const state = createWebWechatOAuthState(returnTo);
  return `https://open.weixin.qq.com/connect/oauth2/authorize?appid=${encodeURIComponent(config.appId)}&redirect_uri=${encodeURIComponent(config.redirectUrl)}&response_type=code&scope=snsapi_userinfo&state=${encodeURIComponent(state)}#wechat_redirect`;
}

async function fetchWechatWebUserProfile(code) {
  const config = getWebWechatOAuthConfig();
  if (!config.appId || !config.appSecret) {
    throw createHttpError(503, "微信网页授权未完成配置：缺少 WECHAT_PAY_APP_ID 或 WECHAT_OAUTH_APP_SECRET。", "微信网页授权尚未配置完成。");
  }
  const url = new URL("https://api.weixin.qq.com/sns/oauth2/access_token");
  url.searchParams.set("appid", config.appId);
  url.searchParams.set("secret", config.appSecret);
  url.searchParams.set("code", String(code || ""));
  url.searchParams.set("grant_type", "authorization_code");
  const response = await fetch(url, { method: "GET" });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.errcode) throw createHttpError(502, payload.errmsg || "获取微信授权令牌失败。", "微信授权失败，请稍后重试。");
  const accessToken = String(payload.access_token || "").trim();
  const openId = String(payload.openid || "").trim();
  if (!accessToken || !openId) throw createHttpError(502, "微信未返回用户授权信息。", "微信授权失败，请稍后重试。");
  const profileUrl = new URL("https://api.weixin.qq.com/sns/userinfo");
  profileUrl.searchParams.set("access_token", accessToken);
  profileUrl.searchParams.set("openid", openId);
  profileUrl.searchParams.set("lang", "zh_CN");
  const profileResponse = await fetch(profileUrl, { method: "GET" });
  const profilePayload = await profileResponse.json().catch(() => ({}));
  if (!profileResponse.ok || profilePayload.errcode) {
    throw createHttpError(502, profilePayload.errmsg || "获取微信用户资料失败。", "微信授权失败，请稍后重试。");
  }
  return {
    openId,
    nickname: String(profilePayload.nickname || "").trim(),
    avatarUrl: String(profilePayload.headimgurl || "").trim()
  };
}

async function requireWebAccount(req, _res, next) {
  try {
    if (req.accountDisabled || req.webAccount?.accountStatus === "disabled") {
      return next(createHttpError(403, "该账户已被禁用，请联系管理员。"));
    }
    if (req.webAccount) return next();
    const account = await req.ensureWebAccount?.();
    if (account) return next();
    return next(createHttpError(401, "访客账户初始化失败，请刷新后重试。"));
  } catch (error) {
    next(error);
  }
}

function assertRegisteredAccount(req) {
  if (req.webAccount?.accountStatus === "disabled") throw createHttpError(403, "该账户已被禁用，请联系管理员。");
  if (!req.userSession || !req.webAccount?.isRegistered) {
    throw createHttpError(401, "请先完成注册后再提交定制订单。", "请先注册并登录后再提交定制订单。");
  }
}

function toPublicCommerceAccount(account) {
  if (!account) return null;
  const avatarUrl = String(account.wechatAvatarUrl || "").trim();
  const localAvatarUrl = /^\/account-avatars\/(?:[0-9a-f-]+\.(?:jpg|png|webp)|default-avatar\.svg)$/i.test(avatarUrl) ? avatarUrl : "";
  const defaultNickname = buildDefaultWechatNickname(account.id);
  return {
    id: account.id,
    isGuest: !account.isRegistered,
    isRegistered: Boolean(account.isRegistered),
    username: getAccountDisplayName(account, defaultNickname),
    defaultWechatNickname: defaultNickname,
    hasWechatProfile: Boolean(account.wechatNickname && account.wechatAvatarUrl),
    wechatAvatarUrl: localAvatarUrl || (avatarUrl ? `/api/public/account-avatars/${encodeURIComponent(account.id)}` : "/account-avatars/default-avatar.svg"),
    email: account.email || "",
    accountStatus: account.accountStatus || "active",
    coinBalance: Math.max(0, Number(account.coinBalance ?? account.creditBalance ?? 0)),
    beanBalance: Math.max(0, Number(account.beanBalance || 0)),
    referralBalanceCents: Math.max(0, Number(account.referralBalanceCents || 0)),
    referralPendingCents: Math.max(0, Number(account.referralPendingCents || 0)),
    canRedeemOriginalDownloads: commerceStore.hasPaidCustomizedOrder(account.id),
    paidOriginalDownloadCents: commerceStore.getPaidOriginalDownloadCents(account.id),
    originalDownloadAllowance: commerceStore.getOriginalDownloadAllowance(account.id),
    createdAt: account.createdAt || null
  };
}

function buildDefaultWechatNickname(accountId) {
  const compactId = String(accountId || "").replace(/[^0-9a-f]/gi, "").slice(-10);
  const serial = Number.parseInt(compactId || "0", 16) % 100000000;
  return `小画家${String(serial).padStart(8, "0")}`;
}

function getAccountDisplayName(account, defaultNickname = "") {
  if (!account) return "";
  const username = String(account?.username || "").trim();
  if (username && username !== "微信用户") return username;
  const wechatNickname = String(account?.wechatNickname || "").trim();
  if (wechatNickname && wechatNickname !== "微信用户") return wechatNickname;
  return defaultNickname || buildDefaultWechatNickname(account?.id);
}

function toPublicCreditLedger(entry) {
  return {
    id: entry.id,
    accountId: entry.accountId,
    delta: Number(entry.delta || 0),
    balanceAfter: Number(entry.balanceAfter || 0),
    reason: entry.reason || "",
    referenceType: entry.referenceType || "",
    referenceId: entry.referenceId || "",
    note: entry.note || "",
    createdAt: entry.createdAt || null
  };
}

function toPublicAdminUser(account) {
  const recordType = String(account?.recordType || "registered");
  const originalDownloadAllowance = recordType === "registered" && account?.id
    ? commerceStore.getOriginalDownloadAllowance(account.id)
    : null;
  const redemptionEntitlements = recordType === "registered" && account?.id
    ? commerceStore.getRedemptionEntitlementSummary(account.id)
    : { fridgeMagnetItemCount: 0, bodyBookPrintCount: 0 };
  const bodyBookCouponCents = recordType === "registered" && account?.id ? commerceStore.getBodyBookCouponBalance(account.id) : 0;
  return {
    id: account.id,
    recordType,
    accountId: String(account.accountId || (recordType === "registered" ? account.id : "")),
    visitorId: String(account.visitorId || ""),
    username: getAccountDisplayName(account),
    email: account.email || "",
    status: account.accountStatus || "active",
    coinBalance: Number(account.coinBalance ?? account.creditBalance ?? 0),
    beanBalance: Number(account.beanBalance || 0),
    isReferralInfluencer: account.isReferralInfluencer === true,
    isStoreOwner: account.isStoreOwner === true,
    storeWechatId: String(account.storeWechatId || ""),
    storeName: String(account.storeName || ""),
    registeredAt: account.registeredAt || null,
    lastLoginAt: account.lastLoginAt || null,
    createdAt: account.createdAt || null,
    updatedAt: account.updatedAt || null,
    visitorCount: Number(account.visitorCount || 0),
    orderCount: Number(account.orderCount || 0),
    generationCount: Number(account.generationCount || 0),
    paidTotalCents: Number(account.paidTotalCents || 0),
    originalDownloadAllowance,
    redemptionEntitlements,
    bodyBookCouponCents,
    visitorTier: String(account.visitorTier || ""),
    browser: String(account.browser || ""),
    inviter: toPublicAdminInviter(account),
    invitationSource: String(account.invitationSource || "")
  };
}

function toPublicAdminInviter(account) {
  const id = String(account?.inviterAccountId || "");
  if (!id) return null;
  const raw = {
    id,
    username: String(account?.inviterUsername || ""),
    wechatNickname: String(account?.inviterWechatNickname || ""),
    email: String(account?.inviterEmail || "")
  };
  return {
    id,
    name: getAccountDisplayName(raw, raw.email || `用户 ${id.slice(0, 8)}`),
    email: raw.email
  };
}

function getVisitRecordPageLabel(experienceType) {
  return normalizePublicExperienceType(experienceType) === "body-book" ? "认知书" : "小画";
}

function getVisitBrowserType(browser) {
  const value = String(browser || "");
  if (value.includes("微信")) return "微信浏览器";
  if (/Android|iOS/i.test(value)) return "手机浏览器";
  return "PC浏览器";
}

function getVisitSessionDurationSeconds(session) {
  const current = normalizeVisitSession(session);
  if (current.durationSeconds !== null && current.durationSeconds !== undefined && current.durationSeconds !== "" && Number.isFinite(Number(current.durationSeconds))) {
    return Math.max(0, Math.round(Number(current.durationSeconds)));
  }
  return computeElapsedSeconds(current.startedAt, current.lastHeartbeatAt || current.endedAt || current.startedAt);
}

function visitRecordEventIsInSession(eventTime, session) {
  const eventAt = parseIsoTime(eventTime);
  const startedAt = parseIsoTime(session?.startedAt);
  const endedAt = parseIsoTime(session?.endedAt || session?.lastHeartbeatAt || session?.startedAt);
  if (!Number.isFinite(eventAt) || !Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return false;
  return eventAt >= startedAt && eventAt <= endedAt;
}

function resolveVisitSessionAccount(session, accountById, registeredAccountByVisitorId) {
  const directAccount = accountById.get(String(session?.accountId || ""));
  if (directAccount?.isRegistered) return directAccount;
  return registeredAccountByVisitorId.get(String(session?.visitorId || "")) || null;
}

function isVisitRecordOwnedBySession(record, session, account) {
  const recordAccountId = String(record?.ownerAccountId || record?.accountId || "");
  const recordVisitorId = String(record?.ownerVisitorId || record?.visitorId || "");
  if (account?.id && recordAccountId === String(account.id)) return true;
  return Boolean(recordVisitorId) && recordVisitorId === String(session?.visitorId || "");
}

function getChinaVisitDateKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${byType.year || ""}-${byType.month || ""}-${byType.day || ""}`;
}

function normalizeVisitRecordDateFilter(value) {
  const date = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "";
}

function normalizeVisitRecordNumberFilter(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function matchesAdminVisitRecord(record, filters) {
  const userKeyword = String(filters.user || "").trim().toLowerCase();
  const sourceUserKeyword = String(filters.sourceUser || "").trim().toLowerCase();
  const visitDate = getChinaVisitDateKey(record.visitedAt);
  const minDuration = normalizeVisitRecordNumberFilter(filters.durationMin);
  const maxDuration = normalizeVisitRecordNumberFilter(filters.durationMax);
  const minGeneration = normalizeVisitRecordNumberFilter(filters.generationMin);
  const maxGeneration = normalizeVisitRecordNumberFilter(filters.generationMax);
  const minOrderYuan = normalizeVisitRecordNumberFilter(filters.orderMin);
  const maxOrderYuan = normalizeVisitRecordNumberFilter(filters.orderMax);
  if (userKeyword && ![record.userName, record.userEmail, record.visitorId].join("\n").toLowerCase().includes(userKeyword)) return false;
  if (filters.userType && record.userType !== filters.userType) return false;
  if (filters.startDate && (!visitDate || visitDate < filters.startDate)) return false;
  if (filters.endDate && (!visitDate || visitDate > filters.endDate)) return false;
  if (minDuration !== null && Number(record.durationSeconds || 0) < minDuration) return false;
  if (maxDuration !== null && Number(record.durationSeconds || 0) > maxDuration) return false;
  if (filters.pageType && record.page !== filters.pageType) return false;
  if (filters.browserType && record.browserType !== filters.browserType) return false;
  if (filters.sourceType && record.sourceType !== filters.sourceType) return false;
  if (sourceUserKeyword && ![record.sourceUserName, record.sourceUserEmail].join("\n").toLowerCase().includes(sourceUserKeyword)) return false;
  if (minGeneration !== null && Number(record.generationCount || 0) < minGeneration) return false;
  if (maxGeneration !== null && Number(record.generationCount || 0) > maxGeneration) return false;
  if (minOrderYuan !== null && Number(record.orderTotalCents || 0) < Math.round(minOrderYuan * 100)) return false;
  if (maxOrderYuan !== null && Number(record.orderTotalCents || 0) > Math.round(maxOrderYuan * 100)) return false;
  return true;
}

async function listAdminVisitRecords({ page = 1, limit = ADMIN_VISIT_RECORD_LIMIT, exportAll = false, user = "", userType = "", startDate = "", endDate = "", durationMin = "", durationMax = "", pageType = "", browserType = "", sourceType = "", sourceUser = "", generationMin = "", generationMax = "", orderMin = "", orderMax = "" } = {}) {
  await closeTimedOutVisitSessions();
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit || ADMIN_VISIT_RECORD_LIMIT)), 1), 100);
  const requestedPage = Math.max(Math.trunc(Number(page || 1)), 1);
  const filters = {
    user: String(user || "").slice(0, 180),
    userType: ["registered", "visitor"].includes(String(userType || "")) ? String(userType) : "",
    startDate: normalizeVisitRecordDateFilter(startDate),
    endDate: normalizeVisitRecordDateFilter(endDate),
    durationMin,
    durationMax,
    pageType: ["小画", "认知书"].includes(String(pageType || "")) ? String(pageType) : "",
    browserType: ["微信浏览器", "手机浏览器", "PC浏览器"].includes(String(browserType || "")) ? String(browserType) : "",
    sourceType: ["invite", "share", "organic"].includes(String(sourceType || "")) ? String(sourceType) : "",
    sourceUser: String(sourceUser || "").slice(0, 180),
    generationMin,
    generationMax,
    orderMin,
    orderMax
  };
  const [visitSessions, accounts, jobs, drawCardSessions] = await Promise.all([
    listVisitSessions(),
    Promise.resolve(commerceStore.listAdminAccounts()),
    listImageJobs(),
    listDrawCardSessions()
  ]);
  const orders = orderStore.listOrdersForExport();
  const accountById = new Map(accounts.map((account) => [String(account.id || ""), account]));
  const registeredAccountByVisitorId = new Map();
  accounts.filter((account) => account.isRegistered).forEach((account) => {
    (Array.isArray(account.visitorIds) ? account.visitorIds : []).forEach((visitorId) => {
      registeredAccountByVisitorId.set(String(visitorId || ""), account);
    });
  });
  // Older task records can already identify a registered owner even when the
  // visitor binding was not persisted yet. Use that ownership to classify the
  // historical visit as the same actual user.
  jobs.forEach((job) => {
    const account = accountById.get(String(job?.ownerAccountId || ""));
    if (account?.isRegistered && job?.ownerVisitorId) {
      registeredAccountByVisitorId.set(String(job.ownerVisitorId), account);
    }
  });

  const records = visitSessions
    .map(normalizeVisitSession)
    .filter((session) => ["draw-card", "fridge-magnet", "body-book"].includes(session.experienceType))
    .filter((session) => getVisitSessionDurationSeconds(session) > 5)
    .map((session) => {
      const account = resolveVisitSessionAccount(session, accountById, registeredAccountByVisitorId);
      const experienceType = session.experienceType;
      const generationCount = experienceType === "body-book"
        ? jobs.filter((job) =>
            !job?.ownerAdmin &&
            normalizePublicExperienceType(job?.experienceType) === experienceType &&
            isVisitRecordOwnedBySession(job, session, account) &&
            visitRecordEventIsInSession(job?.createdAt, session)
          ).length
        : drawCardSessions.filter((drawSession) =>
            normalizePublicExperienceType(drawSession?.experienceType) === experienceType &&
            isVisitRecordOwnedBySession(drawSession, session, account) &&
            visitRecordEventIsInSession(drawSession?.createdAt, session)
          ).length;
      const orderTotalCents = orders
        .filter((order) =>
          String(order?.fulfillmentStatus || "") !== "cancelled" &&
          String(order?.fulfillmentStatus || "") !== "refunded" &&
          !order?.cancelledAt &&
          !order?.refundedAt &&
          isVisitRecordOwnedBySession(order, session, account) &&
          visitRecordEventIsInSession(order?.createdAt, session)
        )
        .reduce((total, order) => total + Math.max(0, Number(order?.totalCents || 0)), 0);
      const accountDisplayName = account
        ? getAccountDisplayName(account, account.email || `用户 ${String(account.id || "").slice(0, 8)}`)
        : "";
      const sourceAccount = accountById.get(String(session.sourceAccountId || ""));
      const sourceAccountDisplayName = sourceAccount?.isRegistered
        ? getAccountDisplayName(sourceAccount, sourceAccount.email || `用户 ${String(sourceAccount.id || "").slice(0, 8)}`)
        : "";
      return {
        sessionId: session.sessionId,
        userType: account ? "registered" : "visitor",
        userName: accountDisplayName || String(session.visitorId || "访客 ID 未记录"),
        userEmail: account ? String(account.email || "") : "",
        visitorId: String(session.visitorId || ""),
        visitedAt: session.startedAt,
        durationSeconds: getVisitSessionDurationSeconds(session),
        isActive: session.status === "active",
        page: getVisitRecordPageLabel(experienceType),
        browserType: getVisitBrowserType(session.browser),
        sourceType: session.sourceType || "organic",
        sourceUserName: sourceAccountDisplayName,
        sourceUserEmail: sourceAccount?.isRegistered ? String(sourceAccount.email || "") : "",
        generationCount,
        orderTotalCents
      };
    })
    .filter((record) => matchesAdminVisitRecord(record, filters))
    .sort((left, right) => String(right.visitedAt || "").localeCompare(String(left.visitedAt || "")));
  const total = records.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const safePage = Math.min(requestedPage, totalPages);
  return {
    records: exportAll ? records : records.slice((safePage - 1) * safeLimit, safePage * safeLimit),
    total,
    page: safePage,
    limit: safeLimit
  };
}

async function listAdminUserRecords({
  page = 1,
  limit = 20,
  search = "",
  status = "",
  type = "",
  lastLoginStart = "",
  lastLoginEnd = "",
  registeredStart = "",
  registeredEnd = ""
} = {}) {
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit || 20)), 1), 100);
  const requestedPage = Math.max(Math.trunc(Number(page || 1)), 1);
  const keyword = String(search || "").trim().toLowerCase();
  const safeStatus = ["active", "disabled"].includes(String(status || "")) ? String(status) : "";
  const safeType = ["registered", "visitor"].includes(String(type || "")) ? String(type) : "";
  const safeLastLoginStart = normalizeVisitRecordDateFilter(lastLoginStart);
  const safeLastLoginEnd = normalizeVisitRecordDateFilter(lastLoginEnd);
  const safeRegisteredStart = normalizeVisitRecordDateFilter(registeredStart);
  const safeRegisteredEnd = normalizeVisitRecordDateFilter(registeredEnd);
  const perfStartedAt = process.hrtime.bigint();
  const perfTimings = {};
  const [visitors, jobs, visitSessions] = await Promise.all([
    measurePerf(perfTimings, "visitors", listVisitorStates),
    measurePerf(perfTimings, "jobs", listImageJobs),
    measurePerf(perfTimings, "sessions", listVisitSessions)
  ]);
  const visitorGenerationCount = new Map();
  const accountGenerationCount = new Map();
  jobs.forEach((job) => {
    if (job?.ownerAdmin === true) return;
    const visitorId = String(job?.ownerVisitorId || "");
    const accountId = String(job?.ownerAccountId || "");
    if (accountId) {
      accountGenerationCount.set(accountId, Number(accountGenerationCount.get(accountId) || 0) + 1);
      return;
    }
    if (!visitorId) return;
    visitorGenerationCount.set(visitorId, Number(visitorGenerationCount.get(visitorId) || 0) + 1);
  });
  // 只查"注册账户 + 与有生成记录的访客/任务相关联的账户"，
  // 不再全量扫描 12 万访客账户（同步查询会阻塞事件循环）。
  const accountsStartedAt = process.hrtime.bigint();
  const accounts = commerceStore.listAdminAccountSummaries({
    visitorIds: Array.from(visitorGenerationCount.keys()),
    accountIds: Array.from(accountGenerationCount.keys())
  });
  const accountsMs = Number(process.hrtime.bigint() - accountsStartedAt) / 1e6;
  const accountById = new Map(accounts.map((account) => [String(account.id || ""), account]));
  const accountByVisitorId = new Map();
  const registeredVisitorOwnerCount = new Map();
  const latestSessionByVisitorId = new Map();
  const visitorById = new Map(visitors.map((visitor) => {
    const safeVisitor = normalizeVisitorState(visitor);
    return [safeVisitor.visitorId, safeVisitor];
  }));
  accounts.filter((account) => account.isRegistered).forEach((account) => {
    new Set(Array.isArray(account.visitorIds) ? account.visitorIds : []).forEach((visitorId) => {
      const safeVisitorId = String(visitorId || "");
      if (!safeVisitorId) return;
      registeredVisitorOwnerCount.set(safeVisitorId, Number(registeredVisitorOwnerCount.get(safeVisitorId) || 0) + 1);
    });
  });
  visitSessions.forEach((session) => {
    const safeSession = normalizeVisitSession(session);
    if (!safeSession.visitorId) return;
    const current = latestSessionByVisitorId.get(safeSession.visitorId);
    if (!current || String(getVisitSessionLastActivityAt(safeSession) || "").localeCompare(String(getVisitSessionLastActivityAt(current) || "")) > 0) {
      latestSessionByVisitorId.set(safeSession.visitorId, safeSession);
    }
  });
  accounts.forEach((account) => {
    const visitorIds = Array.isArray(account.visitorIds) ? account.visitorIds : [];
    visitorIds.forEach((visitorId) => {
      const current = accountByVisitorId.get(visitorId);
      if (!current || (!current.isRegistered && account.isRegistered)) accountByVisitorId.set(visitorId, account);
    });
    if (account.channel === "browser_guest" && account.openId) {
      const current = accountByVisitorId.get(account.openId);
      if (!current || (!current.isRegistered && account.isRegistered)) accountByVisitorId.set(account.openId, account);
    }
  });
  // Older jobs can already carry the registered account ID while the legacy
  // visitor-to-account mapping is absent. Treat that task ownership as a
  // binding too, so the same person is not shown once as a user and again as
  // an independent visitor.
  jobs.forEach((job) => {
    const visitorId = String(job?.ownerVisitorId || "");
    const account = accountById.get(String(job?.ownerAccountId || ""));
    if (visitorId && account?.isRegistered) accountByVisitorId.set(visitorId, account);
  });
  const latestActivityByAccountId = new Map();
  accounts.forEach((account) => {
    const activity = [account.lastLoginAt];
    const visitorIds = Array.isArray(account.visitorIds) ? account.visitorIds : [];
    visitorIds.forEach((visitorId) => {
      const visitor = visitorById.get(visitorId);
      const session = latestSessionByVisitorId.get(visitorId);
      activity.push(getVisitSessionLastActivityAt(session), visitor?.lastActiveAt, visitor?.updatedAt);
    });
    const latestActivity = activity
      .filter(Boolean)
      .map((value) => String(value))
      .sort()
      .at(-1) || null;
    latestActivityByAccountId.set(account.id, latestActivity);
  });

  const records = [
    ...accounts
      .filter((account) => account.isRegistered)
      .map((account) => ({
        ...account,
        recordType: "registered",
        accountId: account.id,
        visitorId: "",
        generationCount: Number(accountGenerationCount.get(account.id) || 0) + (Array.isArray(account.visitorIds) ? account.visitorIds.reduce((total, visitorId) => {
          const safeVisitorId = String(visitorId || "");
          return total + (Number(registeredVisitorOwnerCount.get(safeVisitorId) || 0) <= 1 ? Number(visitorGenerationCount.get(safeVisitorId) || 0) : 0);
        }, 0) : 0),
        lastLoginAt: latestActivityByAccountId.get(account.id) || account.lastLoginAt
      })),
    ...visitors
      .filter((visitor) => {
        const visitorId = String(visitor?.visitorId || "");
        return Number(visitorGenerationCount.get(visitorId) || 0) > 0 && !accountByVisitorId.get(visitorId)?.isRegistered;
      })
      .map((visitor) => {
      const safeVisitor = normalizeVisitorState(visitor);
      const linkedAccount = accountByVisitorId.get(safeVisitor.visitorId) || null;
      const latestSession = latestSessionByVisitorId.get(safeVisitor.visitorId) || null;
      const visitorLabel = `访客 ${safeVisitor.visitorId.slice(0, 8)}`;
      return {
        ...(linkedAccount || {}),
        id: safeVisitor.visitorId,
        recordType: "visitor",
        accountId: String(linkedAccount?.id || ""),
        visitorId: safeVisitor.visitorId,
        username: visitorLabel,
        email: "",
        accountStatus: linkedAccount?.accountStatus || "active",
        creditBalance: Number(linkedAccount?.creditBalance || 0),
        beanBalance: Number(linkedAccount?.beanBalance || 0),
        visitorCount: 0,
        orderCount: 0,
        generationCount: Number(visitorGenerationCount.get(safeVisitor.visitorId) || 0),
        paidTotalCents: 0,
        visitorTier: safeVisitor.tier,
        browser: latestSession?.browser || "未知（历史访问未记录）",
        invitationSource: safeVisitor.tier === "invited" ? "兑换码兑换（未记录来源）" : "",
        registeredAt: null,
        lastLoginAt: getVisitSessionLastActivityAt(latestSession) || safeVisitor.lastActiveAt || safeVisitor.updatedAt || null,
        createdAt: safeVisitor.createdAt || null,
        updatedAt: safeVisitor.updatedAt || null
      };
    })
  ]
    .filter((record) => !safeType || record.recordType === safeType)
    .filter((record) => !safeStatus || String(record.accountStatus || "active") === safeStatus)
    .filter((record) => matchesAdminUserDateFilters(record, {
      lastLoginStart: safeLastLoginStart,
      lastLoginEnd: safeLastLoginEnd,
      registeredStart: safeRegisteredStart,
      registeredEnd: safeRegisteredEnd
    }))
    .filter((record) => {
      if (!keyword) return true;
      return [record.username, record.email, record.id, record.accountId, record.visitorId, record.wechatNickname]
        .map((value) => String(value || "").toLowerCase())
        .join("\n")
        .includes(keyword);
    })
    .sort((left, right) => String(right.lastLoginAt || right.updatedAt || right.createdAt || "").localeCompare(String(left.lastLoginAt || left.updatedAt || left.createdAt || "")));
  const total = records.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const safePage = Math.min(requestedPage, totalPages);
  const totalMs = Number(process.hrtime.bigint() - perfStartedAt) / 1e6;
  if (PERF_LOG_ENABLED || totalMs >= PERF_SLOW_MS) {
    const ms = (value) => Math.round(value);
    console.info(
      `[perf] /api/admin/users total=${ms(totalMs)}ms | accounts=${ms(accountsMs)}ms | visitors=${ms(perfTimings.visitors || 0)}ms jobs=${ms(perfTimings.jobs || 0)}ms sessions=${ms(perfTimings.sessions || 0)}ms | records=${total} | q=${JSON.stringify({
        page: requestedPage,
        limit: safeLimit,
        search: keyword ? keyword.slice(0, 20) : "",
        status: safeStatus,
        type: safeType
      })}`
    );
  }
  return {
    total,
    page: safePage,
    limit: safeLimit,
    items: records.slice((safePage - 1) * safeLimit, safePage * safeLimit)
  };
}

function matchesAdminUserDateFilters(record, filters) {
  const lastLoginDate = getChinaVisitDateKey(record?.lastLoginAt);
  const registeredDate = getChinaVisitDateKey(record?.registeredAt);
  if (filters.lastLoginStart && (!lastLoginDate || lastLoginDate < filters.lastLoginStart)) return false;
  if (filters.lastLoginEnd && (!lastLoginDate || lastLoginDate > filters.lastLoginEnd)) return false;
  if (filters.registeredStart && (!registeredDate || registeredDate < filters.registeredStart)) return false;
  if (filters.registeredEnd && (!registeredDate || registeredDate > filters.registeredEnd)) return false;
  return true;
}

function normalizeEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : "";
}

function normalizeUsername(value) {
  const username = String(value || "").trim();
  return username.length >= 2 && username.length <= 32 ? username : "";
}

function isValidPassword(value) {
  return String(value || "").length >= 8 && String(value || "").length <= 256;
}

function hashPassword(password) {
  const salt = randomUUID().replace(/-/g, "");
  return `${salt}:${scryptSync(String(password || ""), salt, 64).toString("base64")}`;
}

function verifyPassword(password, storedHash) {
  const [salt, expected] = String(storedHash || "").split(":");
  if (!salt || !expected) return false;
  const actual = scryptSync(String(password || ""), salt, 64).toString("base64");
  return safeCompareString(expected, actual);
}

function getEmailCodeSecret() {
  return String(process.env.EMAIL_CODE_SECRET || process.env.TENCENTCLOUD_SECRET_KEY || process.env.WECHAT_OAUTH_STATE_SECRET || "local-email-code-secret");
}

function hashEmailVerificationCode({ email, purpose, code }) {
  return createHmac("sha256", getEmailCodeSecret())
    .update(`${String(email || "").trim().toLowerCase()}|${String(purpose || "").trim()}|${String(code || "")}`)
    .digest("base64url");
}

async function toLoggedAuthHttpError(action, error) {
  await writeAuthDebugLog(action, error);
  return toAuthHttpError(error);
}

async function writeAuthDebugLog(action, error) {
  if (!isEmailCodeLogOnly()) return;
  try {
    await mkdir(path.dirname(authDebugLogPath), { recursive: true });
    const entry = {
      at: new Date().toISOString(),
      action,
      code: error?.code || "",
      status: error?.status || null,
      message: error?.message || String(error || ""),
      stack: error?.stack || ""
    };
    await appendFile(authDebugLogPath, `${JSON.stringify(entry)}\n`, "utf-8");
  } catch {
    // Logging must never mask the original auth failure.
  }
}

function toAuthHttpError(error) {
  if (error?.status) return error;
  const code = String(error?.code || "");
  if (code === "CODE_RATE_LIMIT") return createHttpError(429, "验证码发送过于频繁，请 60 秒后重试。");
  if (code === "CODE_EXPIRED") return createHttpError(400, "验证码已过期，请重新获取。");
  if (code === "CODE_ATTEMPTS_EXCEEDED") return createHttpError(429, "验证码错误次数过多，请重新获取。");
  if (code === "CODE_INVALID") return createHttpError(400, "验证码不正确。");
  if (code === "EMAIL_EXISTS") return createHttpError(409, "该邮箱已注册，请直接登录。");
  if (code === "USERNAME_EXISTS") return createHttpError(409, "用户名已被使用。");
  if (code === "ALREADY_REGISTERED") return createHttpError(409, "当前账户已完成注册。");
  if (isEmailCodeLogOnly()) return createHttpError(500, `本地认证错误：${error?.message || "未知错误。"}`);
  return error;
}

function isEmailCodeLogOnly() {
  return String(process.env.EMAIL_CODE_LOG_ONLY || "").trim().toLowerCase() === "true";
}

async function sendEmailVerificationCode({ email, code, purpose }) {
  if (isEmailCodeLogOnly()) {
    console.info(`[email-code:development] ${purpose} ${email}: ${code}`);
    return;
  }
  const secretId = String(process.env.TENCENTCLOUD_SECRET_ID || "").trim();
  const secretKey = String(process.env.TENCENTCLOUD_SECRET_KEY || "").trim();
  const region = String(process.env.TENCENTCLOUD_SES_REGION || "").trim();
  const fromEmail = String(process.env.TENCENTCLOUD_SES_FROM_EMAIL || "").trim();
  const templateId = Number(process.env.TENCENTCLOUD_SES_TEMPLATE_ID || 0);
  if (!secretId || !secretKey || !region || !fromEmail || !templateId) {
    throw createHttpError(503, "邮箱服务尚未配置。请联系管理员或在本地启用 EMAIL_CODE_LOG_ONLY。", "邮箱验证码服务尚未配置。");
  }
  let tencentcloud;
  try {
    tencentcloud = await import("tencentcloud-sdk-nodejs");
  } catch {
    throw createHttpError(503, "腾讯云 SES 依赖未安装。", "邮箱验证码服务暂不可用。");
  }
  const sdk = tencentcloud.default || tencentcloud;
  const Client = sdk.ses?.v20201002?.Client;
  if (!Client) throw createHttpError(503, "腾讯云 SES 客户端初始化失败。", "邮箱验证码服务暂不可用。");
  const client = new Client({ credential: { secretId, secretKey }, region, profile: { httpProfile: { endpoint: "ses.tencentcloudapi.com" } } });
  try {
    await client.SendEmail({
      FromEmailAddress: fromEmail,
      Destination: [email],
      Subject: "AI小画家邮箱验证码",
      Template: { TemplateID: templateId, TemplateData: JSON.stringify({ code, minutes: "10" }) }
    });
  } catch (error) {
    console.error("Tencent SES send failed", error);
    throw createHttpError(502, "腾讯云 SES 发送失败。", "验证码发送失败，请稍后重试。");
  }
}

function toPublicPaymentIntent(intent) {
  if (!intent) return null;
  return {
    id: intent.id,
    kind: intent.kind,
    amountCents: intent.amountCents,
    creditAmount: intent.creditAmount,
    status: intent.status,
    channel: intent.channel,
    metadata: intent.metadata,
    expiresAt: intent.expiresAt,
    paidAt: intent.paidAt,
    refundedAt: intent.refundedAt || null,
    createdAt: intent.createdAt
  };
}

function toPublicBeanPurchase(intent) {
  const payment = toPublicPaymentIntent(intent);
  if (!payment) return null;
  return {
    ...payment,
    purchaseNo: String(intent.metadata?.purchaseNo || ""),
    beanCount: Math.max(0, Math.trunc(Number(intent.metadata?.beanCount || intent.creditAmount || 0))),
    unitPriceCents: Math.max(1, Math.trunc(Number(intent.metadata?.unitPriceCents || DEFAULT_BEAN_PURCHASE_UNIT_PRICE_CENTS)))
  };
}

function toPublicCoinPurchase(intent) {
  const payment = toPublicPaymentIntent(intent);
  if (!payment) return null;
  return {
    ...payment,
    purchaseNo: String(intent.metadata?.purchaseNo || ""),
    coinCount: Math.max(0, Math.trunc(Number(intent.metadata?.coinCount || intent.creditAmount || 0))),
    unitPriceCents: Math.max(1, Math.trunc(Number(intent.metadata?.unitPriceCents || DEFAULT_COIN_PURCHASE_UNIT_PRICE_CENTS)))
  };
}

function toPublicAdminPaymentIntent(intent) {
  return {
    ...toPublicPaymentIntent(intent),
    accountId: intent.accountId,
    targetOrderId: intent.targetOrderId,
    outTradeNo: intent.outTradeNo,
    transactionId: intent.transactionId,
    metadata: intent.metadata
  };
}

function normalizeAdminOrderListType(value) {
  const type = String(value || "").trim();
  return new Set(["fridge", "body_book", "coin_purchase", "bean_purchase"]).has(type) ? type : "";
}

function normalizeAdminOrderListStatus(value) {
  const status = String(value || "").trim();
  return ORDER_STATUS_VALUES.has(status) || status === "paid" ? status : "";
}

function getAdminPurchaseOrderStatus(intent) {
  if (intent?.status === "paid") return "paid";
  if (intent?.status === "refunded") return "refunded";
  if (intent?.status === "cancelled") return "cancelled";
  if (intent?.expiresAt && Date.parse(intent.expiresAt) <= Date.now()) return "expired";
  return "pending_payment";
}

function getAdminPurchaseOrderStatusLabel(intent) {
  const status = getAdminPurchaseOrderStatus(intent);
  if (status === "paid") return "已支付";
  if (status === "refunded") return "已退款";
  if (status === "cancelled") return "已取消";
  if (status === "expired") return "已过期";
  return intent?.channel === "manual_collection" ? "待确认收款" : "待付款";
}

function getAdminOrderRecordTypeLabel(record) {
  if (record?.recordType === "purchase") return record.orderType === "coin_purchase" ? "购买币" : "购买豆豆";
  return record?.experienceType === "body-book" ? "认知书实体书" : "冰箱贴定制";
}

function getAdminOrderRecordStatusLabel(record) {
  if (record?.recordType === "purchase") return record.purchaseStatusLabel || getAdminPurchaseOrderStatusLabel(record);
  return getOrderStatusLabel(record);
}

function isWithinAdminOrderDateRange(createdAt, startDate, endDate) {
  const createdAtMs = Date.parse(createdAt || "");
  if (!Number.isFinite(createdAtMs)) return false;
  if (startDate && createdAtMs < Date.parse(`${startDate}T00:00:00.000Z`)) return false;
  if (endDate && createdAtMs > Date.parse(`${endDate}T23:59:59.999Z`)) return false;
  return true;
}

function listAdminOrderRecords({ merchantId = "", orderStatus = "", orderType = "", search = "", startDate = "", endDate = "" } = {}) {
  const records = [];
  const includePhysicalOrders = !orderType || ["fridge", "body_book"].includes(orderType);
  const includePurchases = !merchantId && (!orderType || ["coin_purchase", "bean_purchase"].includes(orderType));
  const physicalOrderStatus = ORDER_STATUS_VALUES.has(orderStatus) ? orderStatus : "";
  const searchText = String(search || "").trim().toLocaleLowerCase();

  if (includePhysicalOrders) {
    // The order store owns only physical-order fields. Load the filtered date /
    // status set first, then match the registered account here so the admin
    // search box can also find the actual person who placed the order.
    const physicalOrders = orderStore.listOrdersForExport({ merchantId, orderStatus: physicalOrderStatus, startDate, endDate });
    physicalOrders.forEach((order) => {
      if (orderType === "fridge" && order.experienceType === "body-book") return;
      if (orderType === "body_book" && order.experienceType !== "body-book") return;
      const account = commerceStore.readAccount(order.accountId);
      const accountName = String(getAccountDisplayName(account) || account?.email || account?.id || "用户");
      if (searchText && ![
        order.orderNo, order.outTradeNo, order.receiverName, order.receiverPhone,
        order.sourceMerchantName, accountName, account?.email, account?.id, order.accountId
      ].some((value) => String(value || "").toLocaleLowerCase().includes(searchText))) return;
      records.push({
        ...toPublicOrder(order, { includePrivate: true }),
        recordType: "order",
        orderType: order.experienceType === "body-book" ? "body_book" : "fridge",
        accountName,
        accountEmail: String(account?.email || ""),
        accountId: String(account?.id || order.accountId || "")
      });
    });
  }

  if (includePurchases) {
    commerceStore.listAllPaymentIntents(500).forEach((intent) => {
      if (!["coin_purchase", "bean_purchase"].includes(intent.kind)) return;
      if (orderType && intent.kind !== orderType) return;
      const purchaseStatus = getAdminPurchaseOrderStatus(intent);
      if (orderStatus && purchaseStatus !== orderStatus) return;
      if (!isWithinAdminOrderDateRange(intent.createdAt, startDate, endDate)) return;
      const account = commerceStore.readAccount(intent.accountId);
      const accountName = String(getAccountDisplayName(account) || account?.email || account?.id || "用户");
      const purchaseNo = String(intent.metadata?.purchaseNo || intent.outTradeNo || intent.id);
      const purchaseQuantity = Math.max(0, Number(intent.kind === "coin_purchase" ? intent.metadata?.coinCount : intent.metadata?.beanCount) || Number(intent.creditAmount || 0));
      if (searchText && ![purchaseNo, intent.outTradeNo, accountName, account?.email, intent.accountId].some((value) => String(value || "").toLocaleLowerCase().includes(searchText))) return;
      records.push({
        ...toPublicAdminPaymentIntent(intent),
        recordType: "purchase",
        orderType: intent.kind,
        orderNo: purchaseNo,
        orderStatus: purchaseStatus,
        purchaseStatusLabel: getAdminPurchaseOrderStatusLabel(intent),
        purchaseQuantityText: `${purchaseQuantity} ${intent.kind === "coin_purchase" ? "币" : "豆"}`,
        accountName,
        accountEmail: String(account?.email || ""),
        accountId: String(account?.id || intent.accountId || ""),
        canConfirmManual: purchaseStatus === "pending_payment" && intent.channel === "manual_collection"
      });
    });
  }

  return records.sort((left, right) => Date.parse(right.createdAt || "") - Date.parse(left.createdAt || ""));
}

function assertWechatPaymentConfigured({ requireOAuth = false } = {}) {
  const config = getWechatConfig();
  const missing = [];
  if (!config.appId) missing.push("WECHAT_PAY_APP_ID");
  if (!config.mchId) missing.push("WECHAT_PAY_MCH_ID");
  if (!config.apiV3Key) missing.push("WECHAT_PAY_API_V3_KEY");
  if (!config.serialNo) missing.push("WECHAT_PAY_SERIAL_NO");
  if (!config.privateKey) missing.push("WECHAT_PAY_PRIVATE_KEY");
  if (!config.notifyUrl) missing.push("WECHAT_PAY_NOTIFY_URL");
  if (requireOAuth && !config.oauthRedirectUrl) missing.push("WECHAT_OAUTH_REDIRECT_URL");
  if (missing.length) {
    throw createHttpError(503, `微信支付配置缺失：${missing.join("、")}`);
  }
  return config;
}

function assertWechatMiniProgramPaymentConfigured() {
  const config = getWechatMiniProgramPaymentConfig();
  const missing = [];
  if (!config.appId) missing.push("WECHAT_MINIPROGRAM_APP_ID");
  if (!config.mchId) missing.push("WECHAT_PAY_MCH_ID");
  if (!config.apiV3Key) missing.push("WECHAT_PAY_API_V3_KEY");
  if (!config.serialNo) missing.push("WECHAT_PAY_SERIAL_NO");
  if (!config.privateKey) missing.push("WECHAT_PAY_PRIVATE_KEY");
  if (!config.notifyUrl) missing.push("WECHAT_PAY_NOTIFY_URL");
  if (missing.length) {
    throw createHttpError(503, `小程序微信支付配置缺失：${missing.join("、")}`);
  }
  return config;
}

function isWechatBrowser(req) {
  const userAgent = String(req.headers["user-agent"] || "");
  return /MicroMessenger/i.test(userAgent);
}

function isMiniProgramRequest(req) {
  return String(req.headers["x-petpaint-client"] || "").trim().toLowerCase() === "miniprogram";
}

function getMiniProgramPaymentOpenId(req) {
  if (req.webAccount?.channel !== "web_wechat" || !String(req.webAccount?.openId || "").trim()) {
    throw createHttpError(403, "小程序内微信支付需使用微信登录账户。", "请先在“登录 / 切换账号”中使用微信登录，再完成支付。");
  }
  return String(req.webAccount.openId).trim();
}

function isLocalMockPaymentEnabled(req) {
  if (String(process.env.LOCAL_MOCK_PAYMENT || "").trim().toLowerCase() !== "true") return false;
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim().replace(/:\d+$/, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function getOrderPaymentOAuthStateSecret() {
  return String(process.env.WECHAT_OAUTH_STATE_SECRET || process.env.WECHAT_OAUTH_APP_SECRET || "").trim();
}

function createOrderPaymentOAuthState(order) {
  const stateSecret = getOrderPaymentOAuthStateSecret();
  if (!stateSecret) throw createHttpError(503, "微信网页授权未完成配置：缺少 WECHAT_OAUTH_STATE_SECRET 或 WECHAT_OAUTH_APP_SECRET。", "微信网页授权尚未配置完成。");
  const payload = Buffer.from(JSON.stringify({
    orderId: String(order?.id || ""),
    accountId: String(order?.accountId || ""),
    nonce: randomUUID(),
    expiresAt: Date.now() + 10 * 60 * 1000
  }), "utf-8").toString("base64url");
  const signature = createHmac("sha256", stateSecret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function createBeanPurchasePaymentOAuthState(intent) {
  const stateSecret = getOrderPaymentOAuthStateSecret();
  if (!stateSecret) throw createHttpError(503, "微信网页授权未完成配置：缺少 WECHAT_OAUTH_STATE_SECRET 或 WECHAT_OAUTH_APP_SECRET。", "微信网页授权尚未配置完成。");
  const payload = Buffer.from(JSON.stringify({
    intentId: String(intent?.id || ""),
    accountId: String(intent?.accountId || ""),
    nonce: randomUUID(),
    expiresAt: Date.now() + 10 * 60 * 1000
  }), "utf-8").toString("base64url");
  const signature = createHmac("sha256", stateSecret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function verifyOrderPaymentOAuthState(value) {
  const [payload, signature] = String(value || "").split(".");
  const stateSecret = getOrderPaymentOAuthStateSecret();
  if (!payload || !signature || !stateSecret) throw createHttpError(400, "微信授权状态无效，请重新发起授权。", "微信授权已失效，请重试。");
  const expected = createHmac("sha256", stateSecret).update(payload).digest("base64url");
  if (!safeCompareString(signature, expected)) throw createHttpError(400, "微信授权状态校验失败。", "微信授权已失效，请重试。");
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8"));
  } catch {
    throw createHttpError(400, "微信授权状态格式错误。", "微信授权已失效，请重试。");
  }
  if (!Number.isFinite(Number(parsed?.expiresAt)) || Number(parsed.expiresAt) < Date.now()) {
    throw createHttpError(400, "微信授权状态已过期。", "微信授权已过期，请重试。");
  }
  const isOrderState = isSafeAccountId(parsed?.orderId);
  const isBeanPurchaseState = isSafeAccountId(parsed?.intentId);
  if ((!isOrderState && !isBeanPurchaseState) || !isSafeAccountId(parsed?.accountId)) {
    throw createHttpError(400, "微信授权状态无效，请重新发起授权。", "微信授权已失效，请重试。");
  }
  return isBeanPurchaseState
    ? { intentId: parsed.intentId, accountId: parsed.accountId }
    : { orderId: parsed.orderId, accountId: parsed.accountId };
}

function createOrderPaymentAuthorizationUrl(req, order) {
  const config = assertWechatPaymentConfigured({ requireOAuth: true });
  const state = createOrderPaymentOAuthState(order);
  const redirectUri = encodeURIComponent(config.oauthRedirectUrl);
  return `https://open.weixin.qq.com/connect/oauth2/authorize?appid=${encodeURIComponent(config.appId)}&redirect_uri=${redirectUri}&response_type=code&scope=snsapi_base&state=${encodeURIComponent(state)}#wechat_redirect`;
}

function createBeanPurchasePaymentAuthorizationUrl(req, intent) {
  const config = assertWechatPaymentConfigured({ requireOAuth: true });
  const state = createBeanPurchasePaymentOAuthState(intent);
  const redirectUri = encodeURIComponent(config.oauthRedirectUrl);
  return `https://open.weixin.qq.com/connect/oauth2/authorize?appid=${encodeURIComponent(config.appId)}&redirect_uri=${redirectUri}&response_type=code&scope=snsapi_base&state=${encodeURIComponent(state)}#wechat_redirect`;
}

function createCoinPurchasePaymentAuthorizationUrl(req, intent) {
  const config = assertWechatPaymentConfigured({ requireOAuth: true });
  const state = createBeanPurchasePaymentOAuthState(intent);
  const redirectUri = encodeURIComponent(config.oauthRedirectUrl);
  return `https://open.weixin.qq.com/connect/oauth2/authorize?appid=${encodeURIComponent(config.appId)}&redirect_uri=${redirectUri}&response_type=code&scope=snsapi_base&state=${encodeURIComponent(state)}#wechat_redirect`;
}

async function fetchWechatOpenId(code) {
  const config = assertWechatPaymentConfigured({ requireOAuth: true });
  const oauthAppSecret = String(process.env.WECHAT_OAUTH_APP_SECRET || "").trim();
  if (!oauthAppSecret) {
    throw createHttpError(503, "微信网页授权未完成配置：缺少 WECHAT_OAUTH_APP_SECRET。");
  }
  const url = new URL("https://api.weixin.qq.com/sns/oauth2/access_token");
  url.searchParams.set("appid", config.appId);
  url.searchParams.set("secret", oauthAppSecret);
  url.searchParams.set("code", String(code || ""));
  url.searchParams.set("grant_type", "authorization_code");

  const response = await fetch(url, { method: "GET" });
  const payload = await response.json();
  if (!response.ok || payload.errcode) {
    throw createHttpError(502, payload.errmsg || "获取微信用户标识失败。");
  }
  const openId = String(payload.openid || "").trim();
  if (!openId) throw createHttpError(502, "微信未返回 openid。");
  return openId;
}

function verifyWechatNotifySignature(req, bodyText) {
  const signature = String(req.get("Wechatpay-Signature") || "");
  const nonce = String(req.get("Wechatpay-Nonce") || "");
  const timestamp = String(req.get("Wechatpay-Timestamp") || "");
  const publicKeyPem = normalizePem(process.env.WECHAT_PAY_PLATFORM_PUBLIC_KEY);
  if (!publicKeyPem) {
    throw createHttpError(503, "微信支付平台证书公钥未配置：WECHAT_PAY_PLATFORM_PUBLIC_KEY。");
  }
  if (!signature || !nonce || !timestamp) {
    throw createHttpError(400, "微信支付回调签名头缺失。");
  }

  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${timestamp}\n${nonce}\n${bodyText}\n`);
  verifier.end();
  const ok = verifier.verify(createPublicKey(publicKeyPem), signature, "base64");
  if (!ok) throw createHttpError(401, "微信支付回调验签失败。");
}

function buildWechatAuthorizationHeader(method, urlPath, body = "", config = assertWechatPaymentConfigured()) {
  const nonceStr = randomUUID().replace(/-/g, "");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const message = `${method}\n${urlPath}\n${timestamp}\n${nonceStr}\n${body}\n`;
  const signer = createSign("RSA-SHA256");
  signer.update(message);
  signer.end();
  const signature = signer.sign(createPrivateKey(config.privateKey), "base64");
  const value = [
    `mchid="${config.mchId}"`,
    `nonce_str="${nonceStr}"`,
    `signature="${signature}"`,
    `timestamp="${timestamp}"`,
    `serial_no="${config.serialNo}"`
  ].join(",");
  return `WECHATPAY2-SHA256-RSA2048 ${value}`;
}

async function callWechatPayApi(method, pathname, bodyObject = null, config = assertWechatPaymentConfigured()) {
  const bodyText = bodyObject ? JSON.stringify(bodyObject) : "";
  const response = await fetch(`https://api.mch.weixin.qq.com${pathname}`, {
    method,
    headers: {
      Accept: "application/json",
      Authorization: buildWechatAuthorizationHeader(method, pathname, bodyText, config),
      "Content-Type": "application/json",
      "User-Agent": "PromptReferenceBoard/1.0",
      ...(config.serialNo ? { "Wechatpay-Serial": config.serialNo } : {})
    },
    body: bodyText || undefined
  });
  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};
  if (!response.ok) {
    throw createHttpError(502, payload.message || payload.detail || `微信支付请求失败（${response.status}）`);
  }
  return payload;
}

function signJsapiPayParams({ appId, timeStamp, nonceStr, prepayId, config = assertWechatPaymentConfigured() }) {
  const packageValue = `prepay_id=${prepayId}`;
  const message = `${appId}\n${timeStamp}\n${nonceStr}\n${packageValue}\n`;
  const signer = createSign("RSA-SHA256");
  signer.update(message);
  signer.end();
  return signer.sign(createPrivateKey(config.privateKey), "base64");
}

async function createWechatJsapiPayment({ intent, openId, description, config = assertWechatPaymentConfigured() }) {
  if (!intent?.id || !intent?.outTradeNo) throw createHttpError(500, "支付单不存在。", "支付单创建失败，请重试。");
  if (!openId) throw createHttpError(401, "缺少微信账户标识。", "请重新完成微信授权。");
  const payload = await callWechatPayApi("POST", "/v3/pay/transactions/jsapi", {
    appid: config.appId,
    mchid: config.mchId,
    description: String(description || "AI 小画订单").slice(0, 127),
    out_trade_no: intent.outTradeNo,
    time_expire: intent.expiresAt || undefined,
    notify_url: config.notifyUrl,
    amount: { total: intent.amountCents, currency: "CNY" },
    payer: { openid: openId }
  }, config);
  const prepayId = String(payload.prepay_id || "").trim();
  if (!prepayId) throw createHttpError(502, "微信支付未返回预支付标识。", "支付创建失败，请重试。");
  const nonceStr = randomUUID().replace(/-/g, "");
  const timeStamp = String(Math.floor(Date.now() / 1000));
  const paySign = signJsapiPayParams({ appId: config.appId, timeStamp, nonceStr, prepayId, config });
  commerceStore.markPaymentPrepared(intent.id, {
    channel: "wechat_jsapi",
    eventId: prepayId,
    payload
  });
  return {
    status: "ready",
    channel: "wechat_jsapi",
    prepayId,
    jsapi: {
      appId: config.appId,
      timeStamp,
      nonceStr,
      package: `prepay_id=${prepayId}`,
      signType: "RSA",
      paySign
    }
  };
}

async function createWechatNativePayment({ intent, description, config = assertWechatPaymentConfigured() }) {
  if (!intent?.id || !intent?.outTradeNo) throw createHttpError(500, "支付单不存在。", "支付单创建失败，请重试。");
  const payload = await callWechatPayApi("POST", "/v3/pay/transactions/native", {
    appid: config.appId,
    mchid: config.mchId,
    description: String(description || "AI 小画订单").slice(0, 127),
    out_trade_no: intent.outTradeNo,
    time_expire: intent.expiresAt || undefined,
    notify_url: config.notifyUrl,
    amount: { total: intent.amountCents, currency: "CNY" }
  }, config);
  const codeUrl = String(payload.code_url || "").trim();
  if (!codeUrl) throw createHttpError(502, "微信支付未返回扫码支付地址。", "支付创建失败，请重试。");
  commerceStore.markPaymentPrepared(intent.id, {
    channel: "wechat_native",
    eventId: String(payload.prepay_id || `${intent.id}:native:${Date.now()}`),
    payload
  });
  return {
    status: "ready",
    channel: "wechat_native",
    prepayId: String(payload.prepay_id || ""),
    codeUrl
  };
}

function normalizePhoneNumber(value) {
  return String(value || "").replace(/[^\d]/g, "");
}

function validateMainlandPhone(value) {
  return /^1\d{10}$/.test(normalizePhoneNumber(value));
}

function normalizeOrderAddress(payload) {
  const mergedAddress = String(payload?.address || payload?.addressDetail || "").trim();
  return {
    receiverName: String(payload?.receiverName || "").trim(),
    receiverPhone: normalizePhoneNumber(payload?.receiverPhone || ""),
    province: String(payload?.province || "").trim(),
    city: String(payload?.city || "").trim(),
    district: String(payload?.district || "").trim(),
    addressDetail: mergedAddress,
    remark: String(payload?.remark || "").trim()
  };
}

function assertValidOrderAddress(address) {
  if (!address.receiverName) throw createHttpError(400, "请填写收件人姓名。");
  if (!validateMainlandPhone(address.receiverPhone)) throw createHttpError(400, "请填写正确的手机号。");
  if (!address.addressDetail) throw createHttpError(400, "请填写收货地址。");
}

function assertOrderOwnership(req, order, token = "") {
  if (!order) throw createHttpError(404, "订单不存在。");
  if (order.visitorId === req.visitorId) return;
  if (token && safeCompareString(token, order.publicToken)) return;
  throw createHttpError(403, "无权访问该订单。");
}

function safeCompareString(left, right) {
  const leftBuffer = Buffer.from(String(left || ""));
  const rightBuffer = Buffer.from(String(right || ""));
  if (leftBuffer.length !== rightBuffer.length) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}

function toPublicOrder(order, options = {}) {
  if (!order) return null;
  const includePrivate = Boolean(options.includePrivate);
  const includeToken = Boolean(options.includeToken);
  const safeOrder = {
    ...order,
    paymentStatus: normalizeOrderPaymentStatus(order.paymentStatus),
    fulfillmentStatus: normalizeOrderFulfillmentStatus(order.fulfillmentStatus),
    fulfillmentMode: normalizeOrderFulfillmentMode(order.fulfillmentMode),
    storeName: String(order.storeName || ""),
    items: Array.isArray(order.items) ? order.items : [],
    bodyBookBooks: Array.isArray(order.bodyBookBooks) ? order.bodyBookBooks : [],
    paymentEvents: Array.isArray(order.paymentEvents) ? order.paymentEvents : []
  };
  const redemptionUsage = getOrderRedemptionUsage(safeOrder);
  const onsitePrintJob = safeOrder.fulfillmentMode === "onsite"
    ? printStore.findPrintJobByOrder(safeOrder.id)
    : null;
  const shippingCarrier = normalizeShippingCarrierCode(safeOrder.shippingCarrier);
  return {
    id: safeOrder.id,
    orderNo: safeOrder.orderNo,
    experienceType: safeOrder.experienceType,
    bodyBookThemeName: safeOrder.bodyBookThemeName,
    orderStatus: getOrderStatus(safeOrder),
    paymentStatus: safeOrder.paymentStatus,
    fulfillmentStatus: safeOrder.fulfillmentStatus,
    fulfillmentMode: safeOrder.fulfillmentMode,
    storeName: safeOrder.storeName,
    printStatus: onsitePrintJob?.status || null,
    printError: includePrivate ? String(onsitePrintJob?.errorMessage || "") : "",
    itemCount: safeOrder.itemCount,
    unitPriceCents: safeOrder.unitPriceCents,
    shippingFeeCents: safeOrder.shippingFeeCents,
    subtotalCents: safeOrder.subtotalCents,
    totalCents: safeOrder.totalCents,
    beanDiscountCents: Math.max(0, Number(safeOrder.beanDiscountCents || 0)),
    coinDiscountCents: Math.max(0, Number(safeOrder.coinDiscountCents || 0)),
    entityCouponDiscountCents: Math.max(0, Number(safeOrder.beanDiscountCents || 0)) + Math.max(0, Number(safeOrder.coinDiscountCents || 0)),
    fridgeMagnetRedemptionCount: redemptionUsage.fridgeMagnetItemCount,
    bodyBookPrintRedemptionCount: redemptionUsage.bodyBookPrintCount,
    payableCents: getOrderPayableCents(safeOrder),
    remark: safeOrder.remark,
    receiverName: safeOrder.receiverName,
    publicToken: includeToken ? safeOrder.publicToken : "",
    receiverPhone: includePrivate ? safeOrder.receiverPhone : maskPhone(safeOrder.receiverPhone),
    province: safeOrder.province,
    city: safeOrder.city,
    district: safeOrder.district,
    addressDetail: safeOrder.addressDetail,
    sourceMerchantId: safeOrder.sourceMerchantId,
    sourceMerchantName: safeOrder.sourceMerchantName,
    commissionRateBps: Number(safeOrder.commissionRateBps || 0),
    sourceClaimedAt: safeOrder.sourceClaimedAt,
    adminRemark: includePrivate ? safeOrder.adminRemark : "",
    lastPaymentChannel: safeOrder.lastPaymentChannel,
    lastPaymentError: safeOrder.lastPaymentError,
    expiresAt: safeOrder.expiresAt,
    paidAt: safeOrder.paidAt,
    shippedAt: safeOrder.shippedAt,
    shippingCarrier,
    shippingCarrierName: getShippingCarrierName(shippingCarrier),
    shippingTrackingNo: safeOrder.shippingTrackingNo,
    completedAt: safeOrder.completedAt,
    cancelledAt: safeOrder.cancelledAt,
    refundedAt: safeOrder.refundedAt || null,
    createdAt: safeOrder.createdAt,
    updatedAt: safeOrder.updatedAt,
    wechatTransactionId: includePrivate ? safeOrder.wechatTransactionId : "",
    outTradeNo: includePrivate ? safeOrder.outTradeNo : "",
    items: safeOrder.items.map((item) => ({
      orderId: item.orderId,
      jobId: item.jobId,
      styleId: item.styleId,
      styleName: item.styleName,
      imageUrl: item.imageUrl,
      thumbnailUrl: item.thumbnailUrl,
      quantity: Math.max(1, Number(item.quantity || 1)),
      sortOrder: item.sortOrder
    })),
    bodyBookBooks: safeOrder.bodyBookBooks.map((book) => ({
      projectId: book.projectId,
      title: book.title,
      themeName: book.themeName,
      coverUrl: book.coverUrl,
      pageCount: book.pageCount,
      quantity: book.quantity,
      pages: Array.isArray(book.pages) ? book.pages : []
    })),
    paymentEvents: includePrivate ? safeOrder.paymentEvents : []
  };
}

function getOrderRedemptionUsage(order) {
  const events = Array.isArray(order?.paymentEvents) ? order.paymentEvents : [];
  const createdPayload = events.find((event) => event?.eventType === "order_created")?.payload || {};
  const consumedEvents = events.filter((event) => event?.eventType === "redemption_entitlement_consumed");
  const consumedCount = (type) => consumedEvents
    .filter((event) => String(event?.payload?.entitlementType || "") === type)
    .reduce((sum, event) => sum + Math.max(0, Math.trunc(Number(event?.payload?.quantity || 0))), 0);
  const fridgeMagnetItemCount = Math.max(
    consumedCount("fridge_magnet_item"),
    createdPayload?.usesFridgeRedemption ? Math.max(0, Math.trunc(Number(createdPayload?.itemCount || order?.itemCount || 0))) : 0
  );
  const bodyBookPrintCount = Math.max(
    consumedCount("body_book_print"),
    Math.max(0, Math.trunc(Number(createdPayload?.redemptionBookCount || 0)))
  );
  return { fridgeMagnetItemCount, bodyBookPrintCount };
}

const PRINT_DEVICE_STALE_MS = 60 * 1000;
const PRINT_DEVICE_ERROR_REASONS = new Set([
  "media-empty-error",
  "media-empty-warning",
  "media-jam-error",
  "cover-open-error",
  "offline-report",
  "printer-disconnected",
  "shutdown"
]);

function resolveDeviceHealth(device) {
  if (!device) return { healthy: false, code: "no_device", message: "当前设备异常，请提醒店家" };
  const lastSeenMs = Date.parse(device.lastSeenAt || "");
  if (!Number.isFinite(lastSeenMs) || Date.now() - lastSeenMs > PRINT_DEVICE_STALE_MS) {
    return { healthy: false, code: "offline", message: "当前设备异常，请提醒店家" };
  }
  if (String(device.printerState || "") === "stopped") {
    return { healthy: false, code: "stopped", message: "当前设备异常，请提醒店家" };
  }
  const reasons = Array.isArray(device.reasons) ? device.reasons : [];
  if (reasons.some((reason) => PRINT_DEVICE_ERROR_REASONS.has(String(reason || "")))) {
    return { healthy: false, code: "printer_error", message: "当前设备异常，请提醒店家" };
  }
  return { healthy: true, code: "ok", message: "当前设备正常，可提交制作" };
}

// 心跳上报的 reason 转成商户能看懂的中文提示。
const PRINT_DEVICE_REASON_TEXT = {
  "media-empty-error": "缺纸",
  "media-empty-warning": "缺纸",
  "media-jam-error": "卡纸",
  "cover-open-error": "机盖未关好",
  "offline-report": "打印机离线",
  "printer-disconnected": "未检测到打印机，请检查 USB 线",
  "spool-area-full-report": "出纸托盘已满",
  "shutdown": "设备已关机"
};

// 打印异常微信通知：使用服务号「设备报警提醒」模板消息，字段为设备名称、报警原因。
const DEFAULT_WECHAT_ALERT_TEMPLATE_ID = "2HffOpp7Y7plQQYHCfPNqGWjC9YPGvOYIZWPe6Aj7t8";
// 模板 thing 类型变量最多 20 个字符，超出会导致下发失败。
const WECHAT_ALERT_THING_MAX_LENGTH = 20;

function toWechatThingValue(value) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > WECHAT_ALERT_THING_MAX_LENGTH
    ? `${text.slice(0, WECHAT_ALERT_THING_MAX_LENGTH - 1)}…`
    : text;
}
const WECHAT_ALERT_OFFLINE_MS = 5 * 60 * 1000;

function getWechatAlertConfig() {
  return {
    appId: String(process.env.WECHAT_PAY_APP_ID || "").trim(),
    appSecret: String(process.env.WECHAT_OAUTH_APP_SECRET || "").trim(),
    templateId: String(process.env.WECHAT_ALERT_TEMPLATE_ID || DEFAULT_WECHAT_ALERT_TEMPLATE_ID).trim(),
    logOnly: String(process.env.WECHAT_ALERT_LOG_ONLY || "true").toLowerCase() !== "false",
    dailyLimit: Math.max(1, Math.trunc(Number(process.env.WECHAT_ALERT_DAILY_LIMIT || 10)))
  };
}

function maskWechatOpenId(openId) {
  const value = String(openId || "");
  return value.length <= 8 ? value : `${value.slice(0, 6)}***${value.slice(-2)}`;
}

let wechatAlertTokenCache = { token: "", expiresAt: 0 };
let wechatAlertTokenPending = null;

async function requestWechatAlertAccessToken() {
  const { appId, appSecret } = getWechatAlertConfig();
  if (!appId || !appSecret) throw new Error("缺少 WECHAT_PAY_APP_ID 或 WECHAT_OAUTH_APP_SECRET");
  const url = new URL("https://api.weixin.qq.com/cgi-bin/token");
  url.searchParams.set("grant_type", "client_credential");
  url.searchParams.set("appid", appId);
  url.searchParams.set("secret", appSecret);
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.errcode || !payload.access_token) {
    throw new Error(`获取 access_token 失败：${payload.errcode || response.status} ${payload.errmsg || ""}`.trim());
  }
  return {
    token: String(payload.access_token),
    expiresAt: Date.now() + Math.max(60, Number(payload.expires_in || 7200) - 300) * 1000
  };
}

async function getWechatAlertAccessToken(force = false) {
  if (!force && wechatAlertTokenCache.token && wechatAlertTokenCache.expiresAt > Date.now()) {
    return wechatAlertTokenCache.token;
  }
  if (!wechatAlertTokenPending) {
    wechatAlertTokenPending = requestWechatAlertAccessToken()
      .then((result) => {
        wechatAlertTokenCache = result;
        return result.token;
      })
      .finally(() => {
        wechatAlertTokenPending = null;
      });
  }
  return wechatAlertTokenPending;
}

// 公众号 JS-SDK：jsapi_ticket 与 access_token 共用调用配额，缓存 7000 秒并做并发去重。
let wechatJsapiTicketCache = { ticket: "", expiresAt: 0 };
let wechatJsapiTicketPending = null;

async function requestWechatJsapiTicket() {
  const token = await getWechatAlertAccessToken();
  const url = new URL("https://api.weixin.qq.com/cgi-bin/ticket/getticket");
  url.searchParams.set("access_token", token);
  url.searchParams.set("type", "jsapi");
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || Number(payload.errcode || 0) !== 0 || !payload.ticket) {
    throw new Error(`获取 jsapi_ticket 失败：${payload.errcode || response.status} ${payload.errmsg || ""}`.trim());
  }
  return {
    ticket: String(payload.ticket),
    expiresAt: Date.now() + Math.max(60, Number(payload.expires_in || 7200) - 300) * 1000
  };
}

async function getWechatJsapiTicket(force = false) {
  if (!force && wechatJsapiTicketCache.ticket && wechatJsapiTicketCache.expiresAt > Date.now()) {
    return wechatJsapiTicketCache.ticket;
  }
  if (!wechatJsapiTicketPending) {
    wechatJsapiTicketPending = requestWechatJsapiTicket()
      .then((result) => {
        wechatJsapiTicketCache = result;
        return result.ticket;
      })
      .finally(() => {
        wechatJsapiTicketPending = null;
      });
  }
  return wechatJsapiTicketPending;
}

// 计算 JS-SDK config 签名：url 必须与前端当前页面地址一致且不含 #。
function buildWechatJsapiSignature({ ticket, nonceStr, timestamp, url }) {
  const raw = `jsapi_ticket=${ticket}&noncestr=${nonceStr}&timestamp=${timestamp}&url=${url}`;
  return createHash("sha1").update(raw).digest("hex");
}

// 工作台提示：未关注服务号时展示关注二维码。缓存 60 秒，兼顾接口调用量与「我已关注」的刷新体感。
const WECHAT_FOLLOW_STATE_TTL_MS = 60 * 1000;
const wechatFollowStateCache = new Map();

async function readWechatFollowState(openId) {
  const normalized = String(openId || "").trim();
  if (!normalized) return { followed: false, hasOpenId: false };
  const cached = wechatFollowStateCache.get(normalized);
  if (cached && Date.now() - cached.at < WECHAT_FOLLOW_STATE_TTL_MS) return cached.state;
  try {
    const token = await getWechatAlertAccessToken();
    const url = new URL("https://api.weixin.qq.com/cgi-bin/user/info");
    url.searchParams.set("access_token", token);
    url.searchParams.set("openid", normalized);
    url.searchParams.set("lang", "zh_CN");
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const payload = await response.json().catch(() => ({}));
    const errcode = Number(payload.errcode || 0);
    // 43004 未关注、40003 openid 无效按未关注处理；其他错误不打扰商户。
    const state = errcode === 0
      ? { followed: Number(payload.subscribe) === 1, hasOpenId: true }
      : [43004, 40003].includes(errcode)
        ? { followed: false, hasOpenId: true }
        : { followed: true, hasOpenId: true };
    wechatFollowStateCache.set(normalized, { at: Date.now(), state });
    return state;
  } catch (error) {
    return { followed: true, hasOpenId: true };
  }
}

async function postWechatTemplateMessage({ openId, deviceName, reason, token, config }) {
  const url = new URL("https://api.weixin.qq.com/cgi-bin/message/template/send");
  url.searchParams.set("access_token", token);
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      touser: openId,
      template_id: config.templateId,
      url: "https://www.petpaint.top/",
      data: {
        thing14: { value: toWechatThingValue(deviceName) },
        thing5: { value: toWechatThingValue(reason) }
      }
    }),
    signal: AbortSignal.timeout(10000)
  });
  return response.json().catch(() => ({}));
}

async function sendWechatTemplateMessage({ openId, deviceName, reason, config }) {
  let token = await getWechatAlertAccessToken();
  let payload = await postWechatTemplateMessage({ openId, deviceName, reason, token, config });
  const tokenErrorCodes = new Set([40001, 40014, 42001]);
  if (tokenErrorCodes.has(Number(payload.errcode))) {
    token = await getWechatAlertAccessToken(true);
    payload = await postWechatTemplateMessage({ openId, deviceName, reason, token, config });
  }
  if (payload.errcode) {
    throw new Error(`模板消息发送失败：${payload.errcode} ${payload.errmsg || ""}`.trim());
  }
  return payload;
}

const wechatAlertDedup = new Map();
const wechatAlertDailyCount = new Map();

function shouldSendWechatAlert(key, cooldownMs) {
  const now = Date.now();
  const until = Number(wechatAlertDedup.get(key) || 0);
  if (until > now) return false;
  wechatAlertDedup.set(key, now + cooldownMs);
  if (wechatAlertDedup.size > 1000) {
    for (const [itemKey, expiresAt] of wechatAlertDedup) {
      if (Number(expiresAt) <= now) wechatAlertDedup.delete(itemKey);
    }
  }
  return true;
}

function consumeWechatAlertQuota(openId, limit) {
  const day = new Date().toISOString().slice(0, 10);
  const current = wechatAlertDailyCount.get(openId);
  if (!current || current.day !== day) {
    wechatAlertDailyCount.set(openId, { day, count: 1 });
    return true;
  }
  if (current.count >= limit) return false;
  current.count += 1;
  return true;
}

async function listWechatAlertRecipients(storeOwnerAccountId) {
  const owner = commerceStore.readAccount(String(storeOwnerAccountId || ""));
  if (!owner) return [];
  const settingsMap = await readMerchantSettingsMap();
  // 店主在工作台关掉「消息提醒」后，整个店铺都不再收微信提醒（含店员）。
  if (settingsMap[owner.id]?.wechatAlertEnabled === false) return [];
  const accounts = [owner, ...commerceStore.listStoreStaff(owner.id)];
  const seenOpenIds = new Set();
  const recipients = [];
  for (const account of accounts) {
    const openId = String(account?.openId || "").trim();
    if (!openId || seenOpenIds.has(openId)) continue;
    if (account.id !== owner.id && settingsMap[account.id]?.notifyEnabled === false) continue;
    seenOpenIds.add(openId);
    recipients.push({ accountId: account.id, openId });
  }
  return recipients;
}

async function dispatchWechatAlert({ storeOwnerAccountId, deviceName, reason, dedupKey, cooldownMs = 10 * 60 * 1000 }) {
  const config = getWechatAlertConfig();
  if (!config.templateId) return;
  if (!shouldSendWechatAlert(dedupKey, cooldownMs)) return;
  const recipients = await listWechatAlertRecipients(storeOwnerAccountId);
  if (!recipients.length) {
    console.log(`[wechat-alert] 跳过：商户 ${storeOwnerAccountId} 没有可接收通知的微信账号`);
    return;
  }
  for (const recipient of recipients) {
    if (!consumeWechatAlertQuota(recipient.openId, config.dailyLimit)) {
      console.warn(`[wechat-alert] 跳过：${maskWechatOpenId(recipient.openId)} 已达到每日上限`);
      continue;
    }
    if (config.logOnly) {
      console.log(`[wechat-alert][log] to=${maskWechatOpenId(recipient.openId)} device=${deviceName} reason=${reason}`);
      continue;
    }
    try {
      await sendWechatTemplateMessage({ openId: recipient.openId, deviceName, reason, config });
      console.log(`[wechat-alert] 已发送 to=${maskWechatOpenId(recipient.openId)}`);
    } catch (error) {
      console.error(`[wechat-alert] 发送失败 to=${maskWechatOpenId(recipient.openId)}：${error.message}`);
    }
  }
}

function queueWechatAlert(payload) {
  dispatchWechatAlert(payload).catch((error) => {
    console.error("[wechat-alert] 处理通知失败", error);
  });
}

const printDeviceAlertStates = new Map();

function markPrintDeviceSeen(deviceId) {
  const state = printDeviceAlertStates.get(String(deviceId || ""));
  if (!state) return;
  state.online = true;
  state.offlineSince = 0;
  state.alerted = false;
}

function buildWechatAlertDeviceLabel(device) {
  const label = String(device?.label || "").trim();
  return label || String(device?.deviceId || "").trim() || "打印设备";
}

function handlePrintDeviceReasons(device, reasons) {
  if (!device?.storeOwnerAccountId) return;
  const activeReasons = [...new Set((Array.isArray(reasons) ? reasons : [])
    .map((reason) => String(reason || ""))
    .filter((reason) => PRINT_DEVICE_ERROR_REASONS.has(reason)))];
  const reasonTexts = [...new Set(activeReasons.map((reason) => PRINT_DEVICE_REASON_TEXT[reason] || reason))];
  if (!reasonTexts.length && String(device.printerState || "") === "stopped") {
    reasonTexts.push("打印机已停止");
  }
  if (!reasonTexts.length) return;
  queueWechatAlert({
    storeOwnerAccountId: device.storeOwnerAccountId,
    deviceName: buildWechatAlertDeviceLabel(device),
    reason: reasonTexts.join("、"),
    dedupKey: `device-reason:${device.deviceId}:${activeReasons.sort().join(",") || "stopped"}`,
    cooldownMs: 10 * 60 * 1000
  });
}

async function scanPrintDeviceAlerts() {
  const now = Date.now();
  for (const device of printStore.listPrintDevices()) {
    if (!device.lastSeenAt || !device.storeOwnerAccountId) continue;
    const lastSeenMs = Date.parse(device.lastSeenAt);
    const online = Number.isFinite(lastSeenMs) && now - lastSeenMs <= PRINT_DEVICE_STALE_MS;
    let state = printDeviceAlertStates.get(device.deviceId);
    if (!state) {
      state = { online, offlineSince: online ? 0 : now, alerted: false };
      printDeviceAlertStates.set(device.deviceId, state);
    }
    if (online) {
      state.online = true;
      state.offlineSince = 0;
      state.alerted = false;
      continue;
    }
    if (state.online) {
      state.online = false;
      state.offlineSince = now;
      state.alerted = false;
    }
    if (state.alerted || now - state.offlineSince < WECHAT_ALERT_OFFLINE_MS) continue;
    state.alerted = true;
    queueWechatAlert({
      storeOwnerAccountId: device.storeOwnerAccountId,
      deviceName: buildWechatAlertDeviceLabel(device),
      reason: "设备已离线超过5分钟",
      dedupKey: `device-offline:${device.deviceId}`,
      cooldownMs: 30 * 60 * 1000
    });
  }
}

function notifyPrintJobFailed(job) {
  if (!job || job.status !== "failed") return;
  const device = job.deviceId ? printStore.readPrintDevice(job.deviceId) : null;
  const storeOwnerAccountId = device?.storeOwnerAccountId;
  if (!storeOwnerAccountId) return;
  const reason = String(job.errorMessage || "").trim().slice(0, 80);
  queueWechatAlert({
    storeOwnerAccountId,
    deviceName: buildWechatAlertDeviceLabel(device),
    reason: `任务#${job.id}打印失败${reason ? `：${reason}` : ""}`,
    dedupKey: `print-job:${job.id}`,
    cooldownMs: 24 * 60 * 60 * 1000
  });
}

setInterval(() => {
  scanPrintDeviceAlerts().catch((error) => {
    console.error("[wechat-alert] 巡检设备离线失败", error);
  });
}, 60 * 1000).unref?.();

function collectOrderGeneratedImages(order) {
  const items = Array.isArray(order?.items) ? order.items : [];
  const urls = [];
  items.forEach((item) => {
    const url = String(item?.imageUrl || "").trim();
    if (url && !urls.includes(url)) urls.push(url);
  });
  return urls;
}

// 打印必须用无水印原图，预览图（generated-previews）带水印，不能直接送去出纸。
function collectOrderOriginalImages(order) {
  const orderId = String(order?.id || "").trim();
  if (!orderId) return [];
  const dir = path.join(orderOriginalArchiveRoot, orderId);
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((name) => /\.(png|jpe?g|webp)$/i.test(name))
      .sort((left, right) => left.localeCompare(right))
      .map((name) => `/order-original-downloads/${orderId}/${name}`);
  } catch {
    return [];
  }
}

async function enqueueOnsitePrintJob(order) {
  if (!order || normalizeOrderFulfillmentMode(order.fulfillmentMode) !== "onsite") return null;
  // 线下收款的到店订单由店家在工作台确认收款后手动入队，支付回调不自动打印。
  if (String(order.lastPaymentChannel || "") === "offline_merchant" && order.paymentStatus !== "paid") return null;
  // 后台关闭“打印服务”的店家只确认收款，不创建打印任务。
  const settingsMap = await readMerchantSettingsMap();
  if (!resolveMerchantPrintServiceEnabled(settingsMap[order.storeOwnerAccountId])) return null;
  try {
    if (printStore.findPrintJobByOrder(order.id)) return null;
    const originals = collectOrderOriginalImages(order);
    const imageUrls = originals.length ? originals : collectOrderGeneratedImages(order);
    const device = printStore.findPrintDeviceByStoreOwner(order.storeOwnerAccountId);
    if (!device) {
      return printStore.createPrintJob({
        orderId: order.id,
        deviceId: "",
        imageUrls,
        status: "failed",
        errorMessage: "该店家未绑定打印设备"
      });
    }
    return printStore.createPrintJob({ orderId: order.id, deviceId: device.deviceId, imageUrls });
  } catch (error) {
    console.error("[print] 创建打印任务失败", error);
    return null;
  }
}

function requirePrintDevice(req, res, next) {
  const header = String(req.get("Authorization") || "");
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const device = token ? printStore.findPrintDeviceByTokenHash(token) : null;
  if (!device) return res.status(401).json({ message: "设备令牌无效。" });
  req.printDevice = device;
  next();
}

async function confirmManualOrderPayment(order) {
  if (!order) throw createHttpError(404, "订单不存在。");
  if (order.paymentStatus === "paid") return order;
  if (order.paymentStatus !== "unpaid" || order.fulfillmentStatus === "cancelled") {
    throw createHttpError(409, "当前订单无法确认收款。");
  }

  const intent = commerceStore.readPaymentIntentByOutTradeNo(order.outTradeNo);
  if (!intent || !["physical_order", "body_book_order"].includes(intent.kind) || intent.targetOrderId !== order.id || intent.accountId !== order.accountId || intent.amountCents !== getOrderPayableCents(order)) {
    throw createHttpError(409, "订单支付记录不存在，无法确认收款。");
  }
  if (intent.status === "cancelled") throw createHttpError(409, "订单支付记录已取消，无法确认收款。");

  const paidAt = new Date().toISOString();
  const transactionId = `MANUAL-${order.outTradeNo}`;
  commerceStore.settlePayment({
    outTradeNo: order.outTradeNo,
    transactionId,
    paidAt,
    payload: {
      mode: "manual_collection",
      orderId: order.id,
      orderNo: order.orderNo,
      confirmedBy: "admin"
    },
    headers: {}
  });
  const paidOrder = orderStore.updateOrderAndAppendEvent(order.id, {
    paymentStatus: "paid",
    fulfillmentStatus: "new",
    lastPaymentChannel: "manual_collection",
    lastPaymentError: "",
    wechatTransactionId: transactionId,
    paidAt
  }, {
    eventType: "manual_payment_confirmed",
    eventId: transactionId,
    success: true,
    payload: { mode: "manual_collection", confirmedBy: "admin" }
  });
  await enqueueOnsitePrintJob(paidOrder);
  return paidOrder;
}

function getOrderStatus(order) {
  const fulfillmentStatus = normalizeOrderFulfillmentStatus(order?.fulfillmentStatus, "new");
  const paymentStatus = normalizeOrderPaymentStatus(order?.paymentStatus, "unpaid");
  if (fulfillmentStatus === "refunded" || paymentStatus === "refunded") return "refunded";
  if (fulfillmentStatus === "cancelled") return "cancelled";
  if (fulfillmentStatus === "completed") return "completed";
  if (fulfillmentStatus === "shipped") return "shipped";
  if (paymentStatus === "paid") return "pending_shipment";
  if (paymentStatus === "expired") return "expired";
  return "pending_payment";
}

function getOrderStatusLabel(order) {
  const status = getOrderStatus(order);
  if (status === "pending_payment") return "待付款";
  if (status === "pending_shipment") return "待发货";
  if (status === "shipped") return "已发货";
  if (status === "completed") return "已完成";
  if (status === "cancelled") return "已取消";
  if (status === "expired") return "已过期";
  if (status === "refunded") return "已退款";
  return status || "未知";
}

function getExportPhysicalOrderTypeLabel(order) {
  return String(order?.experienceType || "") === "body-book" ? "认知书" : "冰箱贴";
}

function getExportPaymentStatusLabel(status) {
  const labels = {
    unpaid: "待付款",
    paid: "已支付",
    failed: "支付失败",
    expired: "已过期",
    refunded: "已退款"
  };
  return labels[String(status || "")] || "未知";
}

function getExportFulfillmentStatusLabel(status) {
  const labels = {
    new: "待处理",
    in_production: "制作中",
    shipped: "已发货",
    completed: "已完成",
    cancelled: "已取消",
    refunded: "已退款"
  };
  return labels[String(status || "")] || "未知";
}

function formatOrderExportDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  const second = String(date.getSeconds()).padStart(2, "0");
  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

function formatOrderExportAddress(order) {
  const detail = String(order?.addressDetail || "").trim();
  const region = [order?.province, order?.city, order?.district].map((item) => String(item || "").trim()).filter(Boolean).join("");
  if (!region) return detail;
  if (!detail) return region;
  return detail.startsWith(region) ? detail : `${region}${detail}`;
}

function formatOrderAmount(value) {
  return (Number(value || 0) / 100).toFixed(2);
}

function toCsvCell(value) {
  const text = String(value ?? "");
  return `"${text.replace(/"/g, "\"\"")}"`;
}

function formatFilenameDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  const second = String(date.getSeconds()).padStart(2, "0");
  return `${year}${month}${day}-${hour}${minute}${second}`;
}

async function readInviteCodes() {
  try {
    const codes = JSON.parse(await readFile(inviteCodePath, "utf-8"));
    return Array.isArray(codes) ? codes.map(normalizeInviteCode) : [];
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function saveInviteCodes(inviteCodes) {
  await writeFile(inviteCodePath, `${JSON.stringify(inviteCodes.map(normalizeInviteCode), null, 2)}\n`, "utf-8");
}

function normalizeInviteCode(inviteCode) {
  const legacyCoinBonus = inviteCode?.quotaBonus;
  return {
    id: String(inviteCode?.id || randomUUID()),
    code: String(inviteCode?.code || "").trim().toUpperCase(),
    enabled: inviteCode?.enabled !== false,
    maxRedemptions: 1,
    // `quotaBonus` was the old, single-wallet field. Keep it only so old
    // visitor records can still be read; each new redemption uses both wallets.
    quotaBonus: normalizeInviteQuotaBonus(legacyCoinBonus),
    coinBonus: normalizeInviteBonus(inviteCode?.coinBonus ?? legacyCoinBonus, 5),
    beanBonus: normalizeInviteBonus(inviteCode?.beanBonus, 10),
    fridgeMagnetItemCount: normalizeRedemptionEntitlementCount(inviteCode?.fridgeMagnetItemCount),
    bodyBookPrintCount: normalizeRedemptionEntitlementCount(inviteCode?.bodyBookPrintCount),
    bodyBookCouponCents: Math.min(Math.max(Math.trunc(Number(inviteCode?.bodyBookCouponCents || 0)), 0), 99900),
    originalDownloadAllowanceCount: normalizeRedemptionEntitlementCount(inviteCode?.originalDownloadAllowanceCount),
    storeOwnerAccountId: String(inviteCode?.storeOwnerAccountId || ""),
    storeOwnerName: String(inviteCode?.storeOwnerName || ""),
    // 商户自行生成的兑换码会记录出资商户和批次，用于作废退币。
    funderAccountId: String(inviteCode?.funderAccountId || ""),
    funderName: String(inviteCode?.funderName || ""),
    batchId: String(inviteCode?.batchId || ""),
    redeemedCount: Math.max(0, Number(inviteCode?.redeemedCount || 0)),
    redeemedByVisitorIds: Array.isArray(inviteCode?.redeemedByVisitorIds) ? inviteCode.redeemedByVisitorIds.map(String) : [],
    redeemedByAccountIds: Array.isArray(inviteCode?.redeemedByAccountIds) ? inviteCode.redeemedByAccountIds.map(String) : [],
    createdAt: inviteCode?.createdAt || new Date().toISOString(),
    updatedAt: inviteCode?.updatedAt || new Date().toISOString()
  };
}

function toPublicInviteCode(inviteCode) {
  const safeInvite = normalizeInviteCode(inviteCode);
  return {
    id: safeInvite.id,
    code: safeInvite.code,
    enabled: safeInvite.enabled,
    maxRedemptions: safeInvite.maxRedemptions,
    coinBonus: safeInvite.coinBonus,
    beanBonus: safeInvite.beanBonus,
    fridgeMagnetItemCount: safeInvite.fridgeMagnetItemCount,
    bodyBookPrintCount: safeInvite.bodyBookPrintCount,
    bodyBookCouponCents: safeInvite.bodyBookCouponCents,
    originalDownloadAllowanceCount: safeInvite.originalDownloadAllowanceCount,
    storeOwnerAccountId: safeInvite.storeOwnerAccountId,
    storeOwnerName: safeInvite.storeOwnerName,
    funderAccountId: safeInvite.funderAccountId,
    funderName: safeInvite.funderName,
    batchId: safeInvite.batchId,
    redeemedCount: safeInvite.redeemedCount,
    remainingRedemptions: Math.max(0, safeInvite.maxRedemptions - safeInvite.redeemedCount),
    createdAt: safeInvite.createdAt,
    updatedAt: safeInvite.updatedAt
  };
}

function normalizeRedemptionEntitlementCount(value) {
  const normalized = Math.trunc(Number(value || 0));
  return Number.isFinite(normalized) ? Math.min(Math.max(normalized, 0), 999) : 0;
}

async function createInviteCodes(count, prefix = "", coinBonus = 5, beanBonus = 10, fridgeMagnetItemCount = 0, bodyBookPrintCount = 0, originalDownloadAllowanceCount = 0, bodyBookCouponCents = 0, storeOwnerAccountId = "", storeOwnerName = "", funderAccountId = "", funderName = "", batchId = "") {
  const inviteCodes = await readInviteCodes();
  const now = new Date().toISOString();
  const created = Array.from({ length: count }, () => normalizeInviteCode({
    id: randomUUID(),
    code: generateInviteCode(prefix),
    enabled: true,
    maxRedemptions: INVITE_DEFAULT_MAX_REDEMPTIONS,
    coinBonus,
    beanBonus,
    fridgeMagnetItemCount,
    bodyBookPrintCount,
    bodyBookCouponCents,
    originalDownloadAllowanceCount,
    storeOwnerAccountId,
    storeOwnerName,
    funderAccountId,
    funderName,
    batchId,
    redeemedCount: 0,
    redeemedByVisitorIds: [],
    redeemedByAccountIds: [],
    createdAt: now,
    updatedAt: now
  }));
  await saveInviteCodes(inviteCodes.concat(created));
  return created;
}

function generateInviteCode(prefix = "") {
  const base = randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
  return prefix ? `${prefix}-${base}` : base;
}

async function updateInviteCode(id, patch) {
  const inviteCodes = await readInviteCodes();
  const index = inviteCodes.findIndex((item) => item.id === id);
  if (index < 0) return null;
  inviteCodes[index] = normalizeInviteCode({
    ...inviteCodes[index],
    enabled: patch.enabled === undefined ? inviteCodes[index].enabled : Boolean(patch.enabled),
    updatedAt: new Date().toISOString()
  });
  await saveInviteCodes(inviteCodes);
  return inviteCodes[index];
}

async function redeemInviteCode(req, code) {
  const inviteCodes = await readInviteCodes();
  const normalizedCode = String(code || "").trim().toUpperCase();
  const invite = inviteCodes.find((item) => item.code === normalizedCode);
  if (!invite || !invite.enabled) {
    throw createHttpError(400, "兑换码无效或已停用。");
  }
  if (invite.redeemedCount >= invite.maxRedemptions) {
    throw createHttpError(400, "兑换码已被使用。");
  }
  if (invite.redeemedByAccountIds.includes(String(req.webAccount?.id || ""))) {
    throw createHttpError(400, "你已兑换过这个兑换码。");
  }

  invite.redeemedCount += 1;
  invite.redeemedByVisitorIds = invite.redeemedByVisitorIds.concat(req.visitorId);
  invite.redeemedByAccountIds = invite.redeemedByAccountIds.concat(String(req.webAccount.id));
  invite.updatedAt = new Date().toISOString();
  await saveInviteCodes(inviteCodes);
  return {
    id: invite.id,
    coinBonus: invite.coinBonus,
    beanBonus: invite.beanBonus,
    fridgeMagnetItemCount: invite.fridgeMagnetItemCount,
    bodyBookPrintCount: invite.bodyBookPrintCount,
    bodyBookCouponCents: invite.bodyBookCouponCents,
    originalDownloadAllowanceCount: invite.originalDownloadAllowanceCount
  };
}

async function disableInviteCode(id) {
  return updateInviteCode(id, { enabled: false });
}

async function upgradeVisitorByInvite(req, quotaBonus = VISITOR_INVITE_BONUS) {
  const visitor = await getVisitorState(req);
  return saveVisitorState({
    ...visitor,
    tier: "anonymous",
    quotaLimit: Math.max(0, Number(visitor.quotaLimit || 0)) + normalizeInviteQuotaBonus(quotaBonus),
    invitedAt: null,
    updatedAt: new Date().toISOString()
  });
}

function enforceVisitorQuota(visitor, cost) {
  const remaining = Math.max(0, Number(visitor.quotaLimit || 0) - Number(visitor.quotaUsed || 0));
  if (remaining < cost) {
    throw createHttpError(403, visitor.contactMessage || DEFAULT_CONTACT_MESSAGE);
  }
}

async function consumeVisitorQuota(visitorId, cost) {
  const current = await readVisitorState(visitorId);
  if (!current) return;
  await saveVisitorState({
    ...current,
    quotaUsed: Math.max(0, Number(current.quotaUsed || 0)) + Math.max(0, Number(cost || 0)),
    updatedAt: new Date().toISOString()
  });
}

async function consumeVisitorQuotaForDrawCardSession(visitorId, sessionId, cost) {
  const current = await readVisitorState(visitorId);
  if (!current) return "missing_visitor";

  const chargedSessionIds = Array.isArray(current.chargedDrawCardSessionIds)
    ? current.chargedDrawCardSessionIds.map((value) => String(value || "")).filter(Boolean)
    : [];

  if (chargedSessionIds.includes(sessionId)) {
    return "already_charged";
  }

  await saveVisitorState({
    ...current,
    quotaUsed: Math.max(0, Number(current.quotaUsed || 0)) + Math.max(0, Number(cost || 0)),
    chargedDrawCardSessionIds: chargedSessionIds.concat(sessionId),
    updatedAt: new Date().toISOString()
  });
  return "charged";
}

async function estimateDrawCardQuotaCost(options = {}) {
  if (normalizePublicExperienceType(options?.experienceType) !== "draw-card") return 1;
  if (options?.blindBox) return LUCKY_DRAW_STYLE_COUNT;
  const selectedCount = parseSelectedStyleIds(options?.selectedStyleIds).length;
  if (selectedCount > 0) return normalizeDrawCardCount(selectedCount, DRAW_CARD_MIN_STYLE_COUNT);
  return normalizeDrawCardCount(options?.requestedDrawCount);
}

async function enforceVisitorRunningJobLimit(visitorId, config = getPublicExperienceConfig(DEFAULT_PUBLIC_EXPERIENCE_TYPE)) {
  const jobs = await listImageJobs();
  const running = jobs.filter((job) => job.visibility === "public" && job.ownerVisitorId === visitorId && ["queued", "running"].includes(job.status));
  const limit = config?.experienceType === "draw-card" ? VISITOR_RUNNING_DRAW_CARD_JOB_LIMIT : VISITOR_RUNNING_JOB_LIMIT;
  if (running.length >= limit) {
    throw createHttpError(409, config?.runningLimitMessage || "当前已有进行中的公开生成，请等待这一轮完成。");
  }
}

async function verifyAdminCredentials(username, password) {
  const expectedUsername = String(process.env.ADMIN_USERNAME || "").trim();
  const expectedPassword = String(process.env.ADMIN_PASSWORD || "");
  if (!expectedUsername || !expectedPassword) {
    throw createHttpError(503, "后台账号尚未配置。");
  }
  if (!safeCompare(username, expectedUsername) || !safeCompare(password, expectedPassword)) {
    throw createHttpError(401, "账号或密码错误。");
  }
}

function safeCompare(left, right) {
  const leftHash = createHash("sha256").update(String(left || "")).digest();
  const rightHash = createHash("sha256").update(String(right || "")).digest();
  return timingSafeEqual(leftHash, rightHash);
}

async function createAdminSession() {
  const now = Date.now();
  const session = {
    sessionId: randomUUID(),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ADMIN_SESSION_TTL_MS).toISOString()
  };
  await mkdir(adminSessionRoot, { recursive: true });
  await writeFile(getAdminSessionPath(session.sessionId), `${JSON.stringify(session, null, 2)}\n`, "utf-8");
  return session;
}

async function readAdminSession(sessionId) {
  if (!isSafeAdminSessionId(sessionId)) return null;
  try {
    const session = JSON.parse(await readFile(getAdminSessionPath(sessionId), "utf-8"));
    if (new Date(session.expiresAt).getTime() <= Date.now()) {
      await deleteAdminSession(sessionId);
      return null;
    }
    return session;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function deleteAdminSession(sessionId) {
  if (!isSafeAdminSessionId(sessionId)) return;
  await rm(getAdminSessionPath(sessionId), { force: true });
}

function toPublicAdminSession(session) {
  return {
    sessionId: String(session?.sessionId || ""),
    expiresAt: session?.expiresAt || null
  };
}

function assertVisitorOwnsSession(req, session, config = getPublicExperienceConfig(session?.experienceType)) {
  if (!accountOwnsPublicRecord(req.webAccount, session)) {
    throw createHttpError(403, `无权访问该${config?.label || "公开"}记录。`);
  }
}

function assertCanToggleLike(req, job) {
  if (job.visibility !== "public" || !accountOwnsPublicRecord(req.webAccount, job)) {
    throw createHttpError(403, "无权操作该结果。");
  }
}

function assertCanDownloadClipOriginal(req, job) {
  if (!job) {
    throw createHttpError(404, "卡夹图片不存在。");
  }
  if (
    job.visibility !== "public" ||
    !accountOwnsPublicRecord(req.webAccount, job) ||
    job.status !== "succeeded"
  ) {
    throw createHttpError(403, "无权下载该原图。");
  }
}

function toPublicClipItem(job) {
  const result = normalizeJobResult(job.result);
  return {
    jobId: String(job.jobId || ""),
    experienceType: normalizePublicExperienceType(job.experienceType),
    styleId: String(job.styleId || ""),
    styleName: String(job.styleName || ""),
    imageUrl: String(result?.previewUrl || result?.thumbnailUrl || ""),
    thumbnailUrl: String(result?.thumbnailUrl || result?.previewUrl || ""),
    isLiked: Boolean(job.isLiked),
    likedAt: job.likedAt || null
  };
}

async function listAdminUserImageAssets({ accountId = "", visitorId = "" } = {}) {
  const safeAccountId = String(accountId || "");
  const safeVisitorId = String(visitorId || "");
  const [jobs, accounts] = await Promise.all([
    listImageJobs(),
    Promise.resolve(commerceStore.listAdminAccounts())
  ]);
  const visitorOwnerCounts = new Map();
  accounts.filter((account) => account.isRegistered).forEach((account) => {
    new Set(Array.isArray(account.visitorIds) ? account.visitorIds : []).forEach((visitorId) => {
      const safeVisitorId = String(visitorId || "");
      if (!safeVisitorId) return;
      visitorOwnerCounts.set(safeVisitorId, Number(visitorOwnerCounts.get(safeVisitorId) || 0) + 1);
    });
  });
  const legacyVisitorIds = new Set(safeAccountId ? (
    commerceStore.listVisitorIds(safeAccountId)
      .map((visitorId) => String(visitorId || ""))
      .filter((visitorId) => visitorId && Number(visitorOwnerCounts.get(visitorId) || 0) <= 1)
  ) : [safeVisitorId]);
  const ownsAsset = (job) => {
    if (!job || job.ownerAdmin === true || job.status !== "succeeded") return false;
    const ownerAccountId = String(job.ownerAccountId || "");
    if (safeAccountId && ownerAccountId) return ownerAccountId === safeAccountId;
    if (!safeAccountId && ownerAccountId) return false;
    // A legacy browser-only task can be recovered only when that browser ID
    // was never linked to another registered user; shared-browser history is
    // deliberately not guessed and therefore cannot leak across accounts.
    return legacyVisitorIds.has(String(job.ownerVisitorId || ""));
  };
  const toAsset = (job) => ({
    ...toPublicClipItem(job),
    createdAt: job.createdAt || null,
    completedAt: job.completedAt || null
  });
  const sortByRecent = (left, right) => String(right.likedAt || right.completedAt || right.createdAt || "").localeCompare(String(left.likedAt || left.completedAt || left.createdAt || ""));
  const ownedJobs = jobs.filter(ownsAsset);
  return {
    clipItems: ownedJobs.filter((job) => job.isLiked).sort(sortByRecent).map(toAsset),
    bodyBookItems: ownedJobs.filter((job) => !job.isLiked && normalizePublicExperienceType(job.experienceType) === "body-book").sort(sortByRecent).map(toAsset),
    historyItems: ownedJobs.filter((job) => !job.isLiked && normalizePublicExperienceType(job.experienceType) !== "body-book").sort(sortByRecent).map(toAsset)
  };
}

async function permanentlyDeleteAdminUser(account) {
  const accountId = String(account?.id || "");
  if (!accountId || !account?.isRegistered) throw createHttpError(404, "用户不存在。");

  const visitorIds = [...new Set(commerceStore.listVisitorIds(accountId))];
  const ownedVisitorIds = new Set(visitorIds);
  const ownsRecord = (record) => {
    const ownerAccountId = String(record?.ownerAccountId || "");
    return ownerAccountId ? ownerAccountId === accountId : ownedVisitorIds.has(String(record?.ownerVisitorId || ""));
  };
  const [jobs, drawCardSessions, bodyBookSessions, visitSessions] = await Promise.all([
    listImageJobs(),
    listDrawCardSessions(),
    listBodyBookSessions(),
    listVisitSessions()
  ]);
  const ownedJobs = jobs.filter(ownsRecord);
  const ownedDrawCardSessions = drawCardSessions.filter(ownsRecord);
  const ownedBodyBookSessions = bodyBookSessions.filter(ownsRecord);
  const ownedVisitSessions = visitSessions.filter((session) => ownedVisitorIds.has(String(session?.visitorId || "")));
  const orderIds = orderStore.deleteOrdersForAccount({ accountId, visitorIds });

  await Promise.all(orderIds.map(async (orderId) => {
    if (!isSafeImageJobId(orderId)) return;
    await Promise.all([
      rm(path.join(orderAssetPublicRoot, orderId), { recursive: true, force: true }),
      rm(path.join(orderOriginalArchiveRoot, orderId), { recursive: true, force: true })
    ]);
  }));

  await Promise.all(ownedJobs.map(async (job) => {
    const current = await readImageJob(job.jobId);
    if (!current) return;
    if (["queued", "running"].includes(current.status)) {
      activeImageJobs.get(current.jobId)?.abortController?.abort?.();
      await saveImageJob({
        ...current,
        status: "cancelled",
        message: "用户账户已删除，任务已停止。",
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      });
    }
    await deleteImageJob(current);
  }));

  await Promise.all([
    ...ownedDrawCardSessions.map((session) => rm(getDrawCardSessionPath(session.sessionId), { force: true })),
    ...ownedBodyBookSessions.flatMap((session) => [
      rm(getBodyBookSessionPath(session.sessionId), { force: true }),
      rm(path.join(bodyBookSessionRoot, session.sessionId), { recursive: true, force: true })
    ]),
    ...ownedVisitSessions.map((session) => rm(getVisitSessionPath(session.sessionId), { force: true })),
    ...visitorIds.map((visitorId) => deleteVisitorStateArtifacts(visitorId)),
    deleteTemporaryReferencesForVisitors(ownedVisitorIds),
    deleteAccountAvatarFile(account.wechatAvatarUrl)
  ]);

  const deleted = commerceStore.permanentlyDeleteRegisteredAccount(accountId);
  if (!deleted) throw createHttpError(404, "用户不存在。");
  return {
    deletedOrderCount: orderIds.length,
    deletedImageCount: ownedJobs.length,
    deletedProjectCount: ownedDrawCardSessions.length + ownedBodyBookSessions.length
  };
}

async function deleteVisitorStateArtifacts(visitorId) {
  if (!isSafeVisitorId(visitorId)) return;
  await mkdir(visitorStateRoot, { recursive: true });
  const prefix = `${visitorId}.`;
  const entries = await readdir(visitorStateRoot, { withFileTypes: true });
  await Promise.all(entries
    .filter((entry) => entry.isFile() && entry.name.startsWith(prefix))
    .map((entry) => rm(path.join(visitorStateRoot, entry.name), { force: true })));
}

async function deleteTemporaryReferencesForVisitors(visitorIds) {
  if (!visitorIds?.size) return;
  await mkdir(tempReferenceRoot, { recursive: true });
  const entries = await readdir(tempReferenceRoot, { withFileTypes: true });
  await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
    try {
      const metadata = JSON.parse(await readFile(path.join(tempReferenceRoot, entry.name, "metadata.json"), "utf-8"));
      if (visitorIds.has(String(metadata?.ownerVisitorId || ""))) {
        await rm(path.join(tempReferenceRoot, entry.name), { recursive: true, force: true });
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }));
}

async function deleteAccountAvatarFile(avatarUrl) {
  const match = String(avatarUrl || "").match(/^\/account-avatars\/([0-9a-f-]+\.(?:jpg|png|webp))$/i);
  if (!match) return;
  await rm(path.join(accountAvatarPublicRoot, match[1]), { force: true });
}

function toPublicDrawCardStyle(style) {
  const galleryImage = String(style?.galleryImage || style?.image || "");
  return {
    id: String(style?.id || ""),
    title: normalizeStyleTitle(style?.title, formatStyleName(style)),
    name: formatStyleName(style),
    tags: Array.isArray(style?.tags) ? style.tags.filter(Boolean) : [],
    subjectType: normalizeStyleSubjectType(style?.subjectType, style),
    image: String(style?.image || ""),
    galleryImage,
    imageUpdatedAt: style?.imageUpdatedAt || null
  };
}

function summarizeTelemetryPhases(telemetry) {
  const safeTelemetry = telemetry && typeof telemetry === "object" ? telemetry : {};
  const client = safeTelemetry.client && typeof safeTelemetry.client === "object" ? safeTelemetry.client : {};
  const server = safeTelemetry.server && typeof safeTelemetry.server === "object" ? safeTelemetry.server : {};
  return [
    { key: "client_prepare", label: "本地压图", valueMs: normalizeTelemetryNumber(client.prepareReferenceMs) },
    { key: "upload_parse", label: "上传解析", valueMs: normalizeTelemetryNumber(server.uploadParseMs) },
    { key: "session_create", label: "建会话", valueMs: normalizeTelemetryNumber(server.sessionCreateMs) },
    { key: "reference_persist", label: "参考图落盘", valueMs: normalizeTelemetryNumber(server.totalReferencePersistMs) },
    { key: "reference_thumbnail", label: "参考图缩略图", valueMs: normalizeTelemetryNumber(server.totalReferenceThumbnailMs) },
    { key: "final_total", label: "整轮总耗时", valueMs: normalizeTelemetryNumber(server.finalElapsedMs) }
  ].filter((item) => item.valueMs !== null);
}

function toPublicAdminDrawCardSession(session, publicJobs = []) {
  const current = normalizeDrawCardSession(session);
  const phases = summarizeTelemetryPhases(current.telemetry);
  const config = getPublicExperienceConfig(current.experienceType);
  return {
    sessionId: current.sessionId,
    traceId: current.traceId,
    experienceType: current.experienceType,
    experienceLabel: config.label,
    ownerVisitorId: current.ownerVisitorId,
    status: current.status,
    message: current.message,
    createdAt: current.createdAt,
    updatedAt: current.updatedAt,
    completedAt: current.completedAt,
    failedReason: current.failedReason,
    styleCount: current.items.length,
    requestedDrawCount: current.requestedDrawCount,
    requestedSubjectType: current.requestedSubjectType,
    jobSummary: current.telemetry.jobs,
    telemetry: current.telemetry,
    phases,
    charged: Boolean(current.quotaChargedAt),
    quotaChargedAt: current.quotaChargedAt,
    quotaChargedCount: current.quotaChargedCount,
    items: current.items,
    jobs: publicJobs
  };
}

async function sendAdminJobImage(res, job, options = {}) {
  const file = await resolveJobImageFile(job);
  if (!file) throw createHttpError(404, "高清图不存在。");
  const mimeType = mimeForExtension(path.extname(file).toLowerCase()) || "application/octet-stream";
  if (options.asDownload) {
    res.setHeader("Content-Disposition", `attachment; filename="${path.basename(file)}"`);
  }
  res.type(mimeType);
  res.sendFile(file);
}

async function sendPublicClipOriginalImage(res, job, resolvedFile = "") {
  const file = resolvedFile || await resolveJobImageFile(job);
  if (!file) throw createHttpError(404, "原图不存在。");
  const mimeType = mimeForExtension(path.extname(file).toLowerCase()) || "application/octet-stream";
  res.setHeader("Content-Disposition", `inline; filename="${path.basename(file)}"`);
  res.setHeader("Cache-Control", "private, max-age=300");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.type(mimeType);
  res.sendFile(file);
}

async function sendBodyBookOriginalImage(res, page, file, { inline = false } = {}) {
  const extension = path.extname(file).toLowerCase() || ".png";
  const safeKey = String(page?.key || "page").replace(/[^a-z0-9_-]/gi, "-") || "page";
  const filename = `my-first-book-${safeKey}${extension}`;
  res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.type(mimeForExtension(extension) || "application/octet-stream");
  res.sendFile(file);
}

async function sendAdminReferenceImage(res, job, index) {
  const references = Array.isArray(job.originalReferences) ? [...job.originalReferences].sort((left, right) => Number(left.order || 0) - Number(right.order || 0)) : [];
  const reference = references[index];
  if (!reference) throw createHttpError(404, "参考图不存在。");
  const file = getJobReferenceFilePath(job.jobId, reference.url);
  if (!(await fileExists(file))) throw createHttpError(404, "参考图不存在。");
  res.type(reference.mimeType || mimeForExtension(path.extname(file).toLowerCase()) || "application/octet-stream");
  res.sendFile(file);
}

async function readPublicExperienceSessionReference(session) {
  const sessionItems = Array.isArray(session?.items) ? [...session.items].sort((left, right) => Number(left?.order || 0) - Number(right?.order || 0)) : [];
  const jobId = String(sessionItems.find((item) => item?.jobId)?.jobId || "");
  if (!jobId) throw createHttpError(404, "该任务未找到可用参考图。", "该任务未找到可用参考图。");

  const job = await readImageJob(jobId);
  const references = Array.isArray(job?.originalReferences) ? [...job.originalReferences].sort((left, right) => Number(left?.order || 0) - Number(right?.order || 0)) : [];
  // 风格自身若带参考图会排在前面，用户上传的照片始终位于最后。
  const reference = references[references.length - 1];
  if (!reference) throw createHttpError(404, "该任务未找到可用参考图。", "该任务未找到可用参考图。");

  const file = getJobReferenceFilePath(jobId, reference.url);
  if (!(await fileExists(file))) throw createHttpError(404, "该任务参考图已不可用。", "该任务参考图已不可用。");
  return {
    file,
    mimeType: String(reference.mimeType || mimeForExtension(path.extname(file).toLowerCase()) || "application/octet-stream")
  };
}

async function resolveJobImageFile(job) {
  const imageUrl = String(job?.result?.imageUrl || "");
  if (!imageUrl) return "";
  if (imageUrl.startsWith("/generated-images/")) {
    const filename = path.basename(imageUrl);
    const fullPath = path.join(generatedImageRoot, filename);
    return (await fileExists(fullPath)) ? fullPath : "";
  }
  const publicAssetPath = resolvePublicAssetFilePath(imageUrl);
  if (publicAssetPath && await fileExists(publicAssetPath)) return publicAssetPath;
  return "";
}

async function resolveBodyBookPageImageFile(page) {
  const jobId = String(page?.jobId || "");
  if (jobId) {
    const job = await readImageJob(jobId);
    const file = await resolveJobImageFile(job);
    if (file) return file;
  }
  const publicAssetPath = resolvePublicAssetFilePath(page?.result?.imageUrl);
  return publicAssetPath && await fileExists(publicAssetPath) ? publicAssetPath : "";
}

function getJobReferenceFilePath(jobId, url) {
  return path.join(jobReferenceRoot, String(jobId), path.basename(String(url || "")));
}

async function removeStyleFromGroups(styleId) {
  const groups = await readStyleGroups();
  const nextGroups = groups.map((group) => ({
    ...group,
    styleIds: group.styleIds.filter((currentId) => currentId !== styleId)
  }));
  await saveStyleGroups(nextGroups);
}

async function createDrawCardSession(file, visitor, options = {}) {
  const config = getPublicExperienceConfig(options?.experienceType);
  const traceId = String(options?.traceId || "").trim() || randomUUID();
  const requestStartedAtMs = normalizeTelemetryNumber(options?.requestStartedAtMs) || nowMs();
  const clientMetrics = options?.clientMetrics && typeof options.clientMetrics === "object" ? options.clientMetrics : {};
  const clientPlatform = normalizeClientPlatform(options?.clientPlatform);
  const sessionCreateStartedAtMs = nowMs();
  const [groups, styles] = await Promise.all([readStyleGroups(), readStyles()]);
  const requestedStyleIds = config.experienceType === "draw-card" ? parseSelectedStyleIds(options?.selectedStyleIds) : [];
  const blindBox = config.experienceType === "draw-card" && requestedStyleIds.length === 0 && Boolean(options?.blindBox);
  const requestedDrawCount = config.experienceType === "draw-card" ? normalizeDrawCardCount(blindBox ? LUCKY_DRAW_STYLE_COUNT : options?.requestedDrawCount) : 1;
  const requestedSubjectType = config.experienceType === "draw-card" ? normalizeUserSelectedSubject(options?.requestedSubjectType) : "";
  const blindBoxPreference = blindBox ? normalizeBlindBoxPreference(options?.blindBoxPreference) : "";
  if (requestedStyleIds.length > DRAW_CARD_MAX_STYLE_COUNT) {
    const error = new Error("Too many selected styles");
    error.status = 400;
    error.publicMessage = `最多选择 ${DRAW_CARD_MAX_STYLE_COUNT} 种风格。`;
    throw error;
  }
  if (config.experienceType === "draw-card" && !blindBox && requestedStyleIds.length === 0 && !requestedSubjectType) {
    const error = new Error("Missing draw card subject type");
    error.status = 400;
    error.publicMessage = "请选择照片主体类型。";
    throw error;
  }

  const usesManualSelectedStyles = config.experienceType === "draw-card" && requestedStyleIds.length > 0;
  const usesAllStylesForExperience = config.experienceType === "draw-card" && !usesManualSelectedStyles;
  const group = usesAllStylesForExperience
    ? {
        id: "all-styles-random",
        name: "全部风格随机",
        size: DRAW_CARD_DEFAULT_SIZE
      }
    : usesManualSelectedStyles
      ? {
          id: "manual-selected-styles",
          name: "自选风格",
          size: DRAW_CARD_DEFAULT_SIZE
        }
    : groups.find((item) => String(item.name || "").trim() === config.styleGroupName);
  if (!group) {
    const error = new Error(`${config.label} group not found`);
    error.status = 503;
    error.publicMessage = config.unavailableMessage;
    throw error;
  }

  const styleMap = new Map(styles.map((style) => [style.id, style]));
  const sourceStyles = usesAllStylesForExperience
    ? styles.slice()
    : usesManualSelectedStyles
      ? requestedStyleIds.map((styleId) => styleMap.get(styleId)).filter(Boolean)
      : (group.styleIds || []).map((styleId) => styleMap.get(styleId)).filter(Boolean);
  if (usesManualSelectedStyles && sourceStyles.length !== requestedStyleIds.length) {
    const error = new Error("Selected styles are invalid");
    error.status = 400;
    error.publicMessage = "所选风格不存在，或已被删除。";
    throw error;
  }
  if (usesManualSelectedStyles && filterDrawCardEligibleStyles(sourceStyles).length !== sourceStyles.length) {
    const error = new Error("Selected styles are not available for draw card");
    error.status = 400;
    error.publicMessage = "所选风格当前不可用于抽卡，请重新选择。";
    throw error;
  }
  if (!sourceStyles.length) {
    const error = new Error(`${config.label} styles are empty`);
    error.status = 503;
    error.publicMessage = config.unavailableMessage;
    throw error;
  }

  let subjectClassification = usesManualSelectedStyles || usesAllStylesForExperience
    ? {
        subject: usesAllStylesForExperience ? requestedSubjectType : SUBJECT_UNKNOWN,
        confidence: null,
        providerId: "",
        provider: "",
        model: "",
        durationMs: null,
        reason: usesAllStylesForExperience ? "user_selected" : "manual_selection"
      }
    : await classifyUploadedSubject(file, {
        traceId,
        providerId: options?.subjectClassifierProviderId
      });
  const matchedStyles = usesManualSelectedStyles
    ? sourceStyles
    : blindBox
      ? sourceStyles
      : usesAllStylesForExperience
        ? selectStylesForUserSubject(sourceStyles, requestedSubjectType)
        : selectStylesForDetectedSubject(sourceStyles, subjectClassification.subject);
  const drawCardEligibleStyles = usesAllStylesForExperience ? filterDrawCardEligibleStyles(matchedStyles) : matchedStyles;
  const blindBoxCandidateStyles = blindBox
    ? filterBlindBoxCandidateStyles(drawCardEligibleStyles)
    : drawCardEligibleStyles;
  if (blindBox && blindBoxCandidateStyles.length < LUCKY_DRAW_STYLE_COUNT) {
    const error = new Error("Not enough draw card styles for lucky draw");
    error.status = 503;
    error.publicMessage = "当前可用风格不足 5 种，请稍后再试。";
    throw error;
  }
  const blindBoxSelection = blindBox
    ? await selectBlindBoxStyle(file, blindBoxCandidateStyles, {
        traceId,
        providerId: options?.subjectClassifierProviderId,
        preference: blindBoxPreference,
        recentStyleIds: options?.recentBlindBoxStyleIds || []
      })
    : null;
  if (blindBoxSelection) {
    subjectClassification = {
      subject: blindBoxSelection.subject,
      confidence: blindBoxSelection.confidence,
      providerId: blindBoxSelection.providerId,
      provider: blindBoxSelection.provider,
      model: blindBoxSelection.model,
      durationMs: blindBoxSelection.durationMs,
      reason: blindBoxSelection.fallbackUsed ? `blind_box_fallback:${blindBoxSelection.reason}` : "blind_box"
    };
  }
  const selectedStyles = blindBox
    ? (blindBoxSelection?.styles?.length ? blindBoxSelection.styles.slice(0, LUCKY_DRAW_STYLE_COUNT) : sampleWeightedStyles(drawCardEligibleStyles, LUCKY_DRAW_STYLE_COUNT))
    : usesManualSelectedStyles
      ? sourceStyles
      : usesAllStylesForExperience
        ? sampleWeightedStyles(drawCardEligibleStyles, requestedDrawCount)
        : matchedStyles;
  const originalStyleCount = sourceStyles.length;
  const matchedStyleCount = matchedStyles.length;
  const drawCardEligibleStyleCount = drawCardEligibleStyles.length;
  const filteredStyleCount = selectedStyles.length;
  if (!selectedStyles.length) {
    const error = new Error(`${config.label} styles are empty after filtering`);
    error.status = 503;
    error.publicMessage = config.unavailableMessage;
    throw error;
  }
  const styleSource = usesManualSelectedStyles ? "manual_selection" : blindBox ? "blind_box" : usesAllStylesForExperience ? "all_styles" : "group";

  const providers = getImageProviders(clientPlatform);
  const settings = await readAppSettings();
  const provider = resolveImageProvider("", providers, settings);
  if (!provider) {
    const error = new Error("No image providers configured");
    error.status = 503;
    error.publicMessage = config.unavailableMessage;
    throw error;
  }

  const sessionId = randomUUID();
  const now = new Date().toISOString();
  const ownerVisitorId = String(visitor?.visitorId || "");
  const ownerAccountId = String(options?.accountId || "");
  if (!ownerAccountId) throw createHttpError(401, "缺少网页账户。", "请先完成微信授权。");
  const uploadedBytes = Number(file.size || file.buffer?.length || 0);
  const sharedReferenceFiles = [
    {
      originalname: file.originalname || "draw-card-reference",
      mimetype: file.mimetype,
      size: Number(file.size || file.buffer?.length || 0),
      buffer: Buffer.from(file.buffer)
    }
  ];
  const providerChain = getProviderFallbackChain("", providers, settings);
  const preparedJobs = [];
  const sessionItems = [];
  let chargedJobIds = [];
  let totalReferencePersistMs = 0;
  let totalReferenceThumbnailMs = 0;
  let totalReferenceBytes = 0;

  logDrawCardTelemetry("session_create_started", {
    traceId,
    sessionId,
    clientPlatform,
    visitorId: ownerVisitorId,
    subject: subjectClassification.subject,
    subjectConfidence: subjectClassification.confidence,
    subjectProviderId: subjectClassification.providerId,
    styleSource,
    requestedStyleCount: requestedStyleIds.length,
    requestedDrawCount,
    requestedSubjectType,
    blindBox,
    blindBoxPreference,
    blindBoxRankedStyleIds: blindBoxSelection?.rankedStyleIds || [],
    blindBoxReason: blindBoxSelection?.reason || "",
    blindBoxFallback: Boolean(blindBoxSelection?.fallbackUsed),
    originalStyleCount,
    matchedStyleCount,
    drawCardEligibleStyleCount,
    styleCount: filteredStyleCount,
    uploadedBytes,
    uploadParseMs: elapsedMs(requestStartedAtMs)
  });

  try {
    for (const [order, style] of selectedStyles.entries()) {
      const prompt = String(style.prompt || "").trim();
      const styleStartedAtMs = nowMs();
      const referenceFiles = await buildBatchReferenceFiles(style, sharedReferenceFiles);
      const jobId = randomUUID();
      const styleName = formatStyleName(style);
      const persistedReferenceResult = await persistImageJobReferences(jobId, referenceFiles, {
        includeMetrics: true,
        telemetry: {
          traceId,
          sessionId,
          jobId,
          styleId: String(style.id || ""),
          styleName,
          order
        }
      });
      const originalReferences = persistedReferenceResult.references;
      totalReferencePersistMs += Number(persistedReferenceResult.metrics?.persistMs || 0);
      totalReferenceThumbnailMs += Number(persistedReferenceResult.metrics?.thumbnailMs || 0);
      totalReferenceBytes += Number(persistedReferenceResult.metrics?.totalBytes || 0);
      const job = {
        jobId,
        experienceType: config.experienceType,
        clientPlatform,
        status: "queued",
        message: "任务已提交，等待生成。",
        result: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
        prompt: buildPublicExperiencePrompt(prompt, config),
        size: group.size,
        referenceCount: referenceFiles.length,
        originalReferences,
        styleId: String(style.id || ""),
        styleName,
        styleGroupId: group.id,
        styleGroupName: group.name,
        provider: {
          id: provider.id,
          name: provider.name,
          model: provider.model
        },
        mode: referenceFiles.length ? "edit" : "generation",
        ownerVisitorId,
        ownerAccountId,
        visibility: "public",
        telemetry: {
          traceId,
          sessionId,
          styleId: String(style.id || ""),
          styleName,
          order,
          clientPlatform,
          providerCallMs: null,
          persistResultMs: null,
          totalJobMs: null
        }
      };

      preparedJobs.push({
        job,
        runArgs: {
          jobId,
          body: {
            size: group.size,
            quality: "medium",
            output_format: "png",
            background: config.experienceType === "fridge-magnet" ? "opaque" : "auto",
            moderation: "auto",
            styleId: style.id,
            styleName,
            styleGroupId: group.id,
            styleGroupName: group.name
          },
          files: referenceFiles.map(cloneReferenceFile),
          outputFormat: "png",
          prompt: buildPublicExperiencePrompt(prompt, config),
          provider,
          providers: providerChain,
          telemetry: {
            traceId,
            sessionId,
            visitorId: ownerVisitorId,
            styleId: String(style.id || ""),
            styleName,
            order,
            clientPlatform
          }
        }
      });
      sessionItems.push({
        order,
        jobId,
        styleId: String(style.id || ""),
        styleName
      });

      logDrawCardTelemetry("style_job_prepared", {
        traceId,
        sessionId,
        jobId,
        styleId: String(style.id || ""),
        styleName,
        order,
        referenceCount: referenceFiles.length,
        stylePrepareMs: elapsedMs(styleStartedAtMs),
        referencePersistMs: Number(persistedReferenceResult.metrics?.persistMs || 0),
        referenceThumbnailMs: Number(persistedReferenceResult.metrics?.thumbnailMs || 0)
      });
    }

    await Promise.all(preparedJobs.map((item) => saveImageJob(item.job)));
    if (preparedJobs.length) {
      const charge = commerceStore.debitCreditsForGenerationJobs({
        accountId: ownerAccountId,
        jobIds: preparedJobs.map((item) => item.job.jobId),
        reason: "image_generation"
      });
      chargedJobIds = charge.chargedJobIds;
    }

    const session = await saveDrawCardSession({
      sessionId,
      traceId,
      experienceType: config.experienceType,
      clientPlatform,
      ownerVisitorId,
      ownerAccountId,
      status: "queued",
      message: config.waitingMessage,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      failedReason: "",
      quotaChargedAt: chargedJobIds.length ? new Date().toISOString() : null,
      quotaChargedCount: chargedJobIds.length,
      chargedJobIds,
      refundedJobIds: [],
      requestedDrawCount: usesAllStylesForExperience ? requestedDrawCount : selectedStyles.length,
      requestedSubjectType,
      telemetry: {
        client: {
          prepareReferenceMs: clientMetrics.prepareReferenceMs,
          originalBytes: clientMetrics.originalBytes,
          uploadedBytes: clientMetrics.uploadedBytes || uploadedBytes,
          originalWidth: clientMetrics.originalWidth,
          originalHeight: clientMetrics.originalHeight,
          uploadedWidth: clientMetrics.uploadedWidth,
          uploadedHeight: clientMetrics.uploadedHeight,
          wasCompressed: Boolean(clientMetrics.wasCompressed)
        },
        server: {
          clientPlatform,
          uploadParseMs: elapsedMs(requestStartedAtMs),
          sessionCreateMs: elapsedMs(sessionCreateStartedAtMs),
          requestAcceptedMs: elapsedMs(requestStartedAtMs),
          subject: subjectClassification.subject,
          subjectConfidence: subjectClassification.confidence,
          subjectProviderId: subjectClassification.providerId,
          subjectProvider: subjectClassification.provider,
          subjectModel: subjectClassification.model,
          subjectClassificationMs: normalizeTelemetryNumber(subjectClassification.durationMs),
          styleSource,
          requestedDrawCount,
          requestedSubjectType,
          blindBox,
          blindBoxPreference,
          blindBoxRankedStyleIds: blindBoxSelection?.rankedStyleIds || [],
          blindBoxReason: blindBoxSelection?.reason || "",
          blindBoxFallback: Boolean(blindBoxSelection?.fallbackUsed),
          originalStyleCount,
          matchedStyleCount,
          drawCardEligibleStyleCount,
          filteredStyleCount,
          totalReferencePersistMs,
          totalReferenceThumbnailMs,
          totalReferenceBytes,
          finalStatus: "queued",
          finalElapsedMs: null,
          quotaChargeStatus: chargedJobIds.length ? "charged_on_submit" : "not_charged",
          charged: chargedJobIds.length > 0,
          quotaChargedCount: chargedJobIds.length
        },
        jobs: summarizeDrawCardJobStatuses(sessionItems.map((item) => ({ status: item.status || "queued" })))
      },
      results: [],
      items: sessionItems
    });

    logDrawCardTelemetry("session_created", {
      traceId,
      sessionId,
      clientPlatform,
      visitorId: ownerVisitorId,
      subject: subjectClassification.subject,
      subjectConfidence: subjectClassification.confidence,
      subjectProviderId: subjectClassification.providerId,
      styleSource,
      requestedDrawCount,
      requestedSubjectType,
      blindBox,
      blindBoxPreference,
      blindBoxRankedStyleIds: blindBoxSelection?.rankedStyleIds || [],
      blindBoxReason: blindBoxSelection?.reason || "",
      blindBoxFallback: Boolean(blindBoxSelection?.fallbackUsed),
      originalStyleCount,
      matchedStyleCount,
      drawCardEligibleStyleCount,
      styleCount: filteredStyleCount,
      sessionCreateMs: elapsedMs(sessionCreateStartedAtMs),
      requestAcceptedMs: elapsedMs(requestStartedAtMs),
      totalReferencePersistMs,
      totalReferenceThumbnailMs,
      totalReferenceBytes
    });

    preparedJobs.forEach((item) => {
      runImageJob(item.runArgs).catch((error) => {
        console.error("Draw card image job failed.", error);
      });
    });

    return session;
  } catch (error) {
    if (chargedJobIds.length) {
      try {
        commerceStore.refundCreditsForGenerationJobs({
          accountId: ownerAccountId,
          jobIds: chargedJobIds,
          reason: "image_generation_submit_refund"
        });
      } catch (refundError) {
        console.error("Failed to refund draw card submission charge.", refundError);
      }
    }
    await Promise.all(
      preparedJobs.map(async (item) => {
        await deleteJobReferences(item.job);
        await rm(getImageJobPath(item.job.jobId), { force: true });
      })
    );
    invalidateImageJobsCache();
    await rm(getDrawCardSessionPath(sessionId), { force: true });
    logDrawCardTelemetry("session_create_failed", {
      traceId,
      sessionId,
      visitorId: ownerVisitorId,
      elapsedMs: elapsedMs(sessionCreateStartedAtMs),
      message: error.publicMessage || error.message || "unknown error"
    });
    throw error;
  }
}

async function readDrawCardSession(sessionId) {
  if (!isSafeDrawCardSessionId(sessionId)) return null;
  try {
    const rawText = await readFile(getDrawCardSessionPath(sessionId), "utf-8");
    try {
      return normalizeDrawCardSession(JSON.parse(rawText));
    } catch (error) {
      console.warn(`Skipping unreadable draw card session: ${sessionId}`);
      console.warn(error);
      return null;
    }
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function listDrawCardSessions() {
  await mkdir(drawCardSessionRoot, { recursive: true });
  const entries = await readdir(drawCardSessionRoot, { withFileTypes: true });
  const sessions = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => readDrawCardSession(entry.name.replace(/\.json$/, "")))
  );
  return sessions.filter(Boolean);
}

async function readLatestAccountDrawCardSession(account, visitorId, experienceType = "") {
  if (!account?.id || !isSafeVisitorId(visitorId)) return null;
  const sessions = await listDrawCardSessions();
  const latest = sessions
    .filter(
      (session) =>
        accountOwnsPublicRecord(account, session) &&
        (!experienceType || normalizePublicExperienceType(session.experienceType) === normalizePublicExperienceType(experienceType))
    )
    .sort((left, right) =>
      String(right.updatedAt || right.completedAt || right.createdAt || "").localeCompare(
        String(left.updatedAt || left.completedAt || left.createdAt || "")
      )
    )[0];

  if (!latest) return null;
  if (!["queued", "running", "succeeded", "partial"].includes(String(latest.status || ""))) return null;
  return latest;
}

async function collectRecentDrawCardStyleIds(account, { sessionsLimit = 3, days = 7 } = {}) {
  if (!account?.id) return [];
  const cutoffAt = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
  const sessions = await listDrawCardSessions();
  const recentSessions = sessions
    .filter(
      (session) =>
        accountOwnsPublicRecord(account, session) &&
        normalizePublicExperienceType(session.experienceType) === "draw-card" &&
        String(session.createdAt || "") >= cutoffAt
    )
    .sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")))
    .slice(0, sessionsLimit);
  const styleIds = [];
  for (const session of recentSessions) {
    for (const item of Array.isArray(session?.items) ? session.items : []) {
      const styleId = String(item?.styleId || "").trim();
      if (styleId && !styleIds.includes(styleId)) styleIds.push(styleId);
    }
  }
  return styleIds;
}

async function listRecentDrawCardTasks(account, { hours = 24 } = {}) {
  if (!account?.id) return [];
  const cutoffAt = new Date(Date.now() - hours * 3600 * 1000).toISOString();
  const sessions = await listDrawCardSessions();
  const owned = sessions.filter(
    (session) =>
      accountOwnsPublicRecord(account, session) &&
      normalizePublicExperienceType(session.experienceType) === "draw-card" &&
      String(session.createdAt || "") >= cutoffAt
  );
  const tasks = [];
  const recentEstimatedWaitSeconds = (await estimateDrawCardWaitSecondsFromRecentJobs()) ?? 120;
  for (const rawSession of owned) {
    const session = await synchronizeDrawCardSession(rawSession);
    for (const item of session?.items || []) {
      tasks.push({
        sessionId: session.sessionId,
        blindBox: Boolean(session.blindBox),
        torn: Boolean(session.torn || session.tornAt),
        order: item.order,
        jobId: item.jobId,
        styleId: item.styleId,
        styleName: item.styleName,
        status: item.status,
        errorMessage: item.errorMessage || "",
        result: item.result ? toPublicPreviewResult(item.result) : null,
        createdAt: item.createdAt || session.createdAt || "",
        updatedAt: session.updatedAt || session.completedAt || session.createdAt || "",
        estimatedWaitSeconds: recentEstimatedWaitSeconds
      });
    }
  }
  // 按任务发起时间倒序，最新的排在最前面。
  return tasks.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
}

async function saveDrawCardSession(session) {
  await mkdir(drawCardSessionRoot, { recursive: true });
  const safeSession = normalizeDrawCardSession(session);
  await writeFile(getDrawCardSessionPath(safeSession.sessionId), `${JSON.stringify(safeSession, null, 2)}\n`, "utf-8");
  return safeSession;
}

async function withDrawCardSessionSyncLock(sessionId, task) {
  const key = String(sessionId || "");
  const previous = drawCardSessionSyncLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  drawCardSessionSyncLocks.set(key, current);
  await previous.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (drawCardSessionSyncLocks.get(key) === current) {
      drawCardSessionSyncLocks.delete(key);
    }
  }
}

async function synchronizeDrawCardSession(session) {
  const normalizedSession = normalizeDrawCardSession(session);
  const config = getPublicExperienceConfig(normalizedSession.experienceType);
  return withDrawCardSessionSyncLock(normalizedSession.sessionId, async () => {
    const current = (await readDrawCardSession(normalizedSession.sessionId)) || normalizedSession;
    const jobs = await Promise.all(current.items.map((item) => readImageJob(item.jobId)));
    const normalizedItems = current.items.map((item, index) => {
      const job = jobs[index];
      const imageUrl = String(job?.result?.previewUrl || job?.result?.thumbnailUrl || job?.result?.imageUrl || "");
      const thumbnailUrl = String(job?.result?.thumbnailUrl || job?.result?.previewUrl || job?.result?.imageUrl || "");
      const originalImageUrl = String(job?.result?.originalImageUrl || "");
      const previewUrl = String(job?.result?.previewUrl || job?.result?.thumbnailUrl || job?.result?.imageUrl || "");
      const status = String(job?.status || "failed");
      return {
        ...item,
        status,
        createdAt: String(job?.createdAt || item?.createdAt || ""),
        result: status === "succeeded"
          ? {
              imageUrl,
              thumbnailUrl,
              originalImageUrl,
              previewUrl,
              isLiked: Boolean(job?.isLiked),
              likedAt: job?.likedAt || null
            }
          : null,
        errorMessage: ["failed", "cancelled"].includes(status)
          ? String(job?.message || (status === "cancelled" ? "任务已停止。" : "生成失败。"))
          : ""
      };
    });

    let nextStatus = "queued";
    let nextMessage = config.waitingMessage;
    let completedAt = null;
    let failedReason = "";
    const results = normalizedItems
      .filter((item) => item.status === "succeeded" && item.result)
      .map((item) => ({
        order: item.order,
        jobId: item.jobId,
        styleId: item.styleId,
        styleName: item.styleName,
        imageUrl: String(item.result?.imageUrl || item.result?.previewUrl || ""),
        thumbnailUrl: String(item.result?.thumbnailUrl || item.result?.imageUrl || ""),
        originalImageUrl: String(item.result?.originalImageUrl || ""),
        previewUrl: String(item.result?.previewUrl || item.result?.imageUrl || ""),
        isLiked: Boolean(item.result?.isLiked),
        likedAt: item.result?.likedAt || null
      }))
      .sort((a, b) => a.order - b.order);
    const summary = summarizeDrawCardJobStatuses(normalizedItems);
    const hasQueued = summary.queued > 0;
    const hasRunning = summary.running > 0;
    const successCount = summary.succeeded;
    const failedCount = summary.failed + summary.cancelled;
    const hasPending = hasQueued || hasRunning;
    const chargedJobIds = new Set(current.chargedJobIds || []);
    const refundedJobIds = new Set(current.refundedJobIds || []);
    const failedJobIds = normalizedItems
      .filter((item) => ["failed", "cancelled"].includes(item.status) && chargedJobIds.has(item.jobId) && !refundedJobIds.has(item.jobId))
      .map((item) => item.jobId);
    let billingError = "";
    if (failedJobIds.length) {
      try {
        const refund = commerceStore.refundCreditsForGenerationJobs({
          accountId: current.ownerAccountId,
          jobIds: failedJobIds,
          reason: "image_generation_refund"
        });
        refund.refundedJobIds.forEach((jobId) => refundedJobIds.add(jobId));
      } catch (error) {
        billingError = error.publicMessage || error.message || "币退款失败，请联系客服。";
      }
    }
    const quotaChargedAt = current.quotaChargedAt || null;
    const quotaChargedCount = Math.max(0, chargedJobIds.size - refundedJobIds.size);
    const quotaChargeStatus = billingError
      ? "refund_failed"
      : refundedJobIds.size > 0
        ? "partially_refunded"
        : chargedJobIds.size > 0
          ? "charged_on_submit"
          : "not_charged";

    if (jobs.length && successCount === jobs.length) {
      nextStatus = "succeeded";
      nextMessage = config.successMessage;
      completedAt = current.completedAt || new Date().toISOString();
    } else if (hasPending) {
      nextStatus = hasRunning ? "running" : "queued";
      nextMessage = config.waitingMessage;
    } else if (successCount > 0 && failedCount > 0) {
      nextStatus = "partial";
      nextMessage = config.partialMessage;
      completedAt = current.completedAt || new Date().toISOString();
    } else if (failedCount > 0 && successCount === 0) {
      nextStatus = "failed";
      nextMessage = config.failureMessage;
      completedAt = current.completedAt || new Date().toISOString();
      failedReason = config.failureMessage;
    } else if (jobs.some((job) => job?.status === "running")) {
      nextStatus = "running";
      nextMessage = config.waitingMessage;
    } else {
      nextStatus = "queued";
      nextMessage = config.waitingMessage;
    }

    const nextTelemetry = {
      client: {
        ...(current.telemetry?.client || {})
      },
      server: {
        ...(current.telemetry?.server || {}),
        finalStatus: nextStatus,
        finalElapsedMs: completedAt && current.createdAt
          ? Math.max(0, Math.round(new Date(completedAt).getTime() - new Date(current.createdAt).getTime()))
          : current.telemetry?.server?.finalElapsedMs || null,
        quotaChargeStatus,
        charged: quotaChargedCount > 0,
        quotaChargedCount
      },
      jobs: summarizeDrawCardJobStatuses(normalizedItems)
    };

    logDrawCardTelemetry("session_status_updated", {
      traceId: current.traceId,
      sessionId: current.sessionId,
      visitorId: current.ownerVisitorId,
      status: nextStatus,
      failedReason,
      quotaChargeStatus: nextTelemetry.server.quotaChargeStatus,
      charged: nextTelemetry.server.charged,
      quotaChargedCount,
      jobSummary: nextTelemetry.jobs
    });

    return saveDrawCardSession({
      ...current,
      experienceType: config.experienceType,
      status: nextStatus,
      message: nextMessage,
      updatedAt: new Date().toISOString(),
      completedAt,
      failedReason,
      quotaChargedAt,
      quotaChargedCount,
      chargedJobIds: [...chargedJobIds],
      refundedJobIds: [...refundedJobIds],
      billingError,
      telemetry: nextTelemetry,
      results,
      items: normalizedItems
    });
  });
}

async function synchronizeDrawCardSessionByJobId(jobId) {
  if (!isSafeImageJobId(jobId)) return null;
  const sessions = await listDrawCardSessions();
  const session = sessions.find((current) => current.items.some((item) => item.jobId === jobId));
  if (!session) return null;
  return synchronizeDrawCardSession(session);
}

async function cancelDrawCardSiblingJobs(jobs) {
  const cancellableJobs = jobs.filter((job) => job && ["queued", "running"].includes(job.status));
  await Promise.all(
    cancellableJobs.map(async (job) => {
      activeImageJobs.get(job.jobId)?.abortController.abort();
      await saveImageJob({
        ...job,
        status: "cancelled",
        message: "任务已停止。",
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      });
    })
  );
}

function normalizeDrawCardSession(session) {
  const telemetry = session?.telemetry && typeof session.telemetry === "object" ? session.telemetry : {};
  const telemetryClient = telemetry.client && typeof telemetry.client === "object" ? telemetry.client : {};
  const telemetryServer = telemetry.server && typeof telemetry.server === "object" ? telemetry.server : {};
  const config = getPublicExperienceConfig(session?.experienceType);
  const existingItemCount = Array.isArray(session?.items) ? session.items.length : 0;
  const requestedDrawCount = config.experienceType === "draw-card"
    ? normalizeDrawCardCount(session?.requestedDrawCount ?? telemetryServer.requestedDrawCount, existingItemCount || DRAW_CARD_DEFAULT_STYLE_COUNT)
    : Number(session?.requestedDrawCount || 0);
  const requestedSubjectType = config.experienceType === "draw-card"
    ? normalizeUserSelectedSubject(session?.requestedSubjectType || telemetryServer.requestedSubjectType)
    : "";
  const rawQuotaChargedCount = Number(session?.quotaChargedCount ?? telemetryServer.quotaChargedCount);
  const legacyQuotaChargedCount = Number.isFinite(rawQuotaChargedCount)
    ? Math.max(0, Math.round(rawQuotaChargedCount))
    : session?.quotaChargedAt
      ? 1
      : 0;
  const chargedJobIds = Array.isArray(session?.chargedJobIds) ? session.chargedJobIds.map(String).filter(Boolean) : [];
  const refundedJobIds = Array.isArray(session?.refundedJobIds) ? session.refundedJobIds.map(String).filter(Boolean) : [];
  const quotaChargedCount = chargedJobIds.length
    ? Math.max(0, chargedJobIds.length - new Set(refundedJobIds).size)
    : legacyQuotaChargedCount;
  const normalizedResults = Array.isArray(session?.results)
    ? session.results
        .map((result, index) => {
          const jobId = String(result?.jobId || "");
          const cardPreviewUrl = config.experienceType === "draw-card" && isSafeImageJobId(jobId)
            ? `/draw-card-previews/${jobId}.webp`
            : "";
          return {
            order: Number(result?.order ?? index),
            jobId,
            styleId: String(result?.styleId || ""),
            styleName: String(result?.styleName || ""),
            imageUrl: String(result?.imageUrl || result?.previewUrl || ""),
            thumbnailUrl: String(result?.thumbnailUrl || ""),
            originalImageUrl: String(result?.originalImageUrl || ""),
            previewUrl: String(result?.previewUrl || result?.thumbnailUrl || result?.imageUrl || ""),
            cardPreviewUrl,
            isLiked: Boolean(result?.isLiked),
            likedAt: result?.likedAt || null
          };
        })
        .sort((a, b) => a.order - b.order)
    : [];
  const resultByJobId = new Map(normalizedResults.map((result) => [result.jobId, result]));
  const normalizedItems = Array.isArray(session?.items)
    ? session.items
        .map((item, index) => {
          const jobId = String(item?.jobId || "");
          const fallbackResult = resultByJobId.get(jobId) || null;
          const itemResult = item?.result && typeof item.result === "object" ? item.result : fallbackResult;
          const cardPreviewUrl = config.experienceType === "draw-card" && isSafeImageJobId(jobId)
            ? `/draw-card-previews/${jobId}.webp`
            : "";
          return {
            order: Number(item?.order ?? index),
            jobId,
            styleId: String(item?.styleId || ""),
            styleName: String(item?.styleName || ""),
            status: String(item?.status || (itemResult ? "succeeded" : "queued")),
            createdAt: String(item?.createdAt || ""),
            result: itemResult
              ? {
                  imageUrl: String(itemResult.imageUrl || itemResult.previewUrl || ""),
                  thumbnailUrl: String(itemResult.thumbnailUrl || itemResult.imageUrl || ""),
                  originalImageUrl: String(itemResult.originalImageUrl || ""),
                  previewUrl: String(itemResult.previewUrl || itemResult.thumbnailUrl || itemResult.imageUrl || ""),
                  cardPreviewUrl,
                  isLiked: Boolean(itemResult.isLiked),
                  likedAt: itemResult.likedAt || null
                }
              : null,
            errorMessage: String(item?.errorMessage || "")
          };
        })
        .sort((a, b) => a.order - b.order)
    : [];
  const summary = summarizeDrawCardJobStatuses(normalizedItems);
  const tornAt = String(session?.tornAt || "");
  return {
    sessionId: String(session?.sessionId || ""),
    traceId: String(session?.traceId || ""),
    experienceType: config.experienceType,
    clientPlatform: normalizeClientPlatform(session?.clientPlatform || telemetryServer.clientPlatform || telemetryClient.clientPlatform || "web"),
    ownerVisitorId: String(session?.ownerVisitorId || ""),
    ownerAccountId: String(session?.ownerAccountId || ""),
    status: String(session?.status || "queued"),
    message: String(session?.message || config.waitingMessage),
    createdAt: session?.createdAt || null,
    updatedAt: session?.updatedAt || null,
    completedAt: session?.completedAt || null,
    tornAt: tornAt || null,
    torn: Boolean(tornAt),
    blindBox: Boolean(session?.blindBox || telemetryServer.blindBox || telemetryServer.styleSource === "blind_box"),
    blindBoxPreference: String(session?.blindBoxPreference || telemetryServer.blindBoxPreference || ""),
    failedReason: String(session?.failedReason || ""),
    quotaChargedAt: session?.quotaChargedAt || null,
    quotaChargedCount,
    chargedJobIds,
    refundedJobIds,
    billingError: String(session?.billingError || ""),
    requestedDrawCount,
    requestedSubjectType,
    telemetry: {
      client: {
        prepareReferenceMs: normalizeTelemetryNumber(telemetryClient.prepareReferenceMs),
        originalBytes: normalizeTelemetryNumber(telemetryClient.originalBytes),
        uploadedBytes: normalizeTelemetryNumber(telemetryClient.uploadedBytes),
        originalWidth: normalizeTelemetryNumber(telemetryClient.originalWidth),
        originalHeight: normalizeTelemetryNumber(telemetryClient.originalHeight),
        uploadedWidth: normalizeTelemetryNumber(telemetryClient.uploadedWidth),
        uploadedHeight: normalizeTelemetryNumber(telemetryClient.uploadedHeight),
        wasCompressed: Boolean(telemetryClient.wasCompressed)
      },
      server: {
        clientPlatform: normalizeClientPlatform(telemetryServer.clientPlatform || session?.clientPlatform || "web"),
        uploadParseMs: normalizeTelemetryNumber(telemetryServer.uploadParseMs),
        sessionCreateMs: normalizeTelemetryNumber(telemetryServer.sessionCreateMs),
        requestAcceptedMs: normalizeTelemetryNumber(telemetryServer.requestAcceptedMs),
        subject: normalizeDetectedSubject(telemetryServer.subject),
        subjectConfidence: clampConfidence(telemetryServer.subjectConfidence),
        subjectProviderId: String(telemetryServer.subjectProviderId || ""),
        subjectProvider: String(telemetryServer.subjectProvider || ""),
        subjectModel: String(telemetryServer.subjectModel || ""),
        subjectClassificationMs: normalizeTelemetryNumber(telemetryServer.subjectClassificationMs),
        styleSource: String(telemetryServer.styleSource || ""),
        requestedDrawCount,
        requestedSubjectType,
        originalStyleCount: normalizeTelemetryNumber(telemetryServer.originalStyleCount),
        matchedStyleCount: normalizeTelemetryNumber(telemetryServer.matchedStyleCount),
        drawCardEligibleStyleCount: normalizeTelemetryNumber(telemetryServer.drawCardEligibleStyleCount),
        filteredStyleCount: normalizeTelemetryNumber(telemetryServer.filteredStyleCount),
        totalReferencePersistMs: normalizeTelemetryNumber(telemetryServer.totalReferencePersistMs),
        totalReferenceThumbnailMs: normalizeTelemetryNumber(telemetryServer.totalReferenceThumbnailMs),
        totalReferenceBytes: normalizeTelemetryNumber(telemetryServer.totalReferenceBytes),
        finalStatus: String(telemetryServer.finalStatus || ""),
        finalElapsedMs: normalizeTelemetryNumber(telemetryServer.finalElapsedMs),
        quotaChargeStatus: String(telemetryServer.quotaChargeStatus || ""),
        charged: Boolean(telemetryServer.charged),
        quotaChargedCount
      },
      jobs: summary
    },
    charged: quotaChargedCount > 0,
    summary,
    results: normalizedResults,
    items: normalizedItems
  };
}

function toPublicDrawCardSession(session) {
  const current = normalizeDrawCardSession(session);
  return {
    sessionId: current.sessionId,
    traceId: current.traceId,
    experienceType: current.experienceType,
    status: current.status,
    message: current.message,
    estimatedWaitSeconds: estimateImageWaitSeconds(current.experienceType),
    createdAt: current.createdAt,
    updatedAt: current.updatedAt,
    completedAt: current.completedAt,
    torn: current.torn,
    tornAt: current.tornAt,
    blindBox: current.blindBox,
    blindBoxPreference: current.blindBoxPreference,
    failedReason: current.failedReason,
    charged: current.charged,
    quotaChargedAt: current.quotaChargedAt,
    quotaChargedCount: current.quotaChargedCount,
    quotaRefundedCount: current.refundedJobIds.length,
    billingError: current.billingError,
    requestedDrawCount: current.requestedDrawCount,
    requestedSubjectType: current.requestedSubjectType,
    summary: current.summary,
    telemetry: current.telemetry,
    results: current.results.map(toPublicPreviewResult),
    items: current.items.map((item) => item?.result ? { ...item, result: toPublicPreviewResult(item.result) } : item)
  };
}

function getBookTheme(themeId) {
  return BOOK_THEME_DEFINITIONS.find((theme) => theme.id === String(themeId || "").trim().toLowerCase()) || null;
}

function getBaseBookThemeId(themeOrId) {
  const id = String(typeof themeOrId === "object" ? themeOrId?.baseThemeId || themeOrId?.id : themeOrId || "").trim().toLowerCase();
  return id.endsWith(CARTOON_THEME_SUFFIX) ? id.slice(0, -CARTOON_THEME_SUFFIX.length) : id;
}

function isBodyBookCartoonTheme(themeOrId) {
  const theme = typeof themeOrId === "object" ? themeOrId : getBookTheme(themeOrId);
  return ["flat-cartoon", "animated-3d-cartoon"].includes(theme?.visualVariant) || String(theme?.id || themeOrId || "").trim().toLowerCase().endsWith(CARTOON_THEME_SUFFIX);
}

function getBodyBookReferenceLimit(themeOrSession) {
  const theme = getBookTheme(themeOrSession?.themeId) || (typeof themeOrSession === "object" ? themeOrSession : getBookTheme(themeOrSession));
  const category = String(theme?.themeCategory || (isBodyBookCartoonTheme(theme) ? "cartoon" : getBaseBookThemeId(theme) === "kindergarten" ? "picturebook" : "realistic"));
  return ["cartoon", "picturebook"].includes(category) ? 1 : BODY_BOOK_MAX_REFERENCE_COUNT;
}

function getBaseBookTheme(themeOrId) {
  return getBookTheme(getBaseBookThemeId(themeOrId)) || getBookTheme("body");
}

function normalizeBodyBookPersonalization(value, theme, requireChildName = false) {
  if (String(theme?.id || "") !== "kindergarten") return {};
  const rawName = typeof value === "object" && value !== null ? value.childName : "";
  const childName = String(rawName || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 12);
  if (requireChildName && !childName) throw createHttpError(400, "请填写孩子昵称（最多 12 个字符）。");
  return { childName };
}

function toPublicBookTheme(theme, layoutVersion = getNewBodyBookLayoutVersion(theme)) {
  const pages = getBodyBookPageDefinitions(theme, layoutVersion);
  return {
    id: theme.id,
    baseThemeId: getBaseBookThemeId(theme),
    visualVariant: String(theme.visualVariant || ""),
    themeCategory: String(theme.themeCategory || (isBodyBookCartoonTheme(theme) ? "cartoon" : getBaseBookThemeId(theme) === "kindergarten" ? "picturebook" : "realistic")),
    name: theme.name,
    englishName: theme.englishName,
    title: theme.title,
    pageCount: getBodyBookPrintPageCount(theme),
    // This is the product's fixed generation allowance, not the number of
    // optional topics currently available in the picker. For example, the
    // career theme exposes more topic choices but each physical book still
    // contains exactly 17 generated pages.
    generationPageCount: getBodyBookSelectionPageCount(theme, layoutVersion),
    contents: pages
  };
}

function getBodyBookPart(partKey, themeId = "body") {
  const key = String(partKey || "").trim().toLowerCase();
  return getBookTheme(themeId)?.parts.find((part) => part.key === key) || null;
}

function buildBodyBookCoverPrompt(theme = getBookTheme("body"), personalization = {}) {
  const profile = getBodyBookPromptProfile(theme);
  if (getBaseBookThemeId(theme) === "kindergarten") {
    const childName = String(personalization?.childName || "小朋友").trim() || "小朋友";
    return `Use the uploaded child photos only as a loose visual-trait reference: retain the child's broad age impression, hairstyle silhouette, hair color, and general skin-tone family, but do NOT reproduce the exact face, photo pose, photographic skin texture, or a realistic portrait. Use the FIRST reference photo as the clothing reference: preserve its main garment colors, pattern or graphic feeling, neckline, sleeve length, and overall outfit silhouette, but redraw those clothing traits in a simple hand-drawn style. Redraw the child as a simple, slightly abstract, fully hand-drawn picture-book character with soft colored-pencil outlines, watercolor fills, uneven crayon texture, and an expressive rounded face. Create one square 1:1 cover illustration for ages 2.5 to 4. ${profile.coverScene}. Use a warm cream full-bleed paper page with hand-torn paper shapes and a few original washi-tape and sticker details. Reserve a clear 15% crop-safe margin on all four sides: keep every important part of the child, all text, and all essential decorative elements inside this safe area. Keep the child large, joyful, and unmistakably central. Render these words clearly as part of the hand-drawn cover layout: the large Chinese title exactly "${childName}去幼儿园啦", the smaller English title exactly "My First Day at Kindergarten", and the short Chinese line exactly "第一天，勇敢出发！". Place the title in a calm high-contrast upper-third area and leave the lower third open for a printed story caption. No other letters, numbers, logos, watermarks, school names, or imitation artwork. Never use photorealism, camera lighting, realistic skin pores, 3D animation, busy rooms, deep perspective, clutter, or frightening expressions.`;
  }
  if (isBodyBookCartoonTheme(theme)) return buildCartoonBodyBookCoverPrompt(theme, profile);
  const pageBackground = getBaseBookThemeId(theme) === "color" ? "a pure white (#FFFFFF) studio-paper page only" : "a clean white or warm-cream studio page";
  return `Use the uploaded baby photo as the only identity reference. Preserve the baby's facial features, skin tone, age impression, and natural hair. Do not copy the clothing, pose, props, or background from the reference photo; follow this page's theme art direction instead. Create one square 1:1 cover for a bilingual 0-3 year-old ${theme.name}. The main title should read exactly: "${theme.englishName}". The Chinese subtitle should read exactly: "${theme.title}". Beneath it, add the small English line: "A Bilingual Book for Babies" and the small Chinese line: "中英双语 · 0-3岁宝宝启蒙". Use rounded, highly legible sans-serif typography; make the English title playful with a refined natural rainbow palette, while keeping Chinese text dark and clear. Add a small pink circular badge in the upper-right that reads "0-3岁适用". Compose the baby as the clear central subject in a realistic, detailed professional baby portrait with soft warm daylight and natural skin texture. Theme scene: ${profile.coverScene}. Use ${pageBackground}, ${profile.accents} accents, ample breathing room, subtle paper texture, and a few neat cutout-style elements with fine white outlines. DK children's encyclopedia style: premium early-learning editorial layout, white-background cutout-object collage composition, realistic baby photography blended with restrained children's illustration, bright but gentle, clean and modern. Do not create a busy room, scenic background, deep depth, extra people, watermark, border, illegible decorative text, collage panels, or 3D animation look.`;
}

function buildBodyBookPartPrompt(part, order, theme = getBookTheme("body"), personalization = {}) {
  if (isBodyBookCartoonTheme(theme)) return buildCartoonBodyBookPartPrompt(part, order, theme);
  if (getBaseBookThemeId(theme) === "color") return buildColorBookPartPrompt(part, order, theme);
  if (getBaseBookThemeId(theme) === "kindergarten") return buildKindergartenBookPagePrompt(part, order, theme, personalization);
  const profile = getBodyBookPromptProfile(theme);
  const visualDirection = getBodyBookPartVisualDirection(getBaseBookThemeId(theme), part?.conceptKey || part?.colorKey || part?.key);
  const concept = getBodyBookLearningConcept(part);
  return `Use the uploaded baby photo as the only identity reference. Preserve the baby's facial features, skin tone, age impression, and natural hair. Do not copy the clothing, pose, props, or background from the reference photo; follow this page's theme art direction instead. Create one square 1:1 bilingual ${theme.name} learning card for ages 0-3. The sole learning concept is "${concept.english} / ${concept.chinese}". The image must attempt to render this heading exactly: "${concept.chinese} ${concept.english}". Include this short bilingual sentence exactly: "${part.copy}". The terms "宝宝页", "Baby Page", "${concept.chinese}宝宝页", and "${concept.english} Baby" are internal production labels: never render them anywhere in the image, title, subtitle, or decorative text. Make the requested concept immediate and unmistakable; do not introduce competing learning concepts. Theme scene: ${profile.cardScene}. Mandatory page-specific art direction: ${visualDirection} Keep the same baby recognizable, but change the outfit, body position, action, and any prop to match this learning concept. Do not reuse a generic repeated outfit, standing pose, waving pose, or the same pose from another page. Use a white or warm-cream page, ${profile.accents} accents, soft warm natural light, natural skin texture, and generous white space. Add one clear dotted arrow or visual cue pointing to the requested concept, plus only one or two small matching ${profile.icons}. Use clean black or deep-charcoal rounded sans-serif type, with the learning word larger than the supporting sentence. DK children's encyclopedia style: white-background cutout-object collage composition, realistic baby photography blended with subtle cutout illustration, thin white outlines, a soft paper texture, gentle bright color, and no harsh shadows. No extra people, no busy room, no scenic environment, no deep background, no watermark, no border, no collage panels, no unrelated objects, no unreadable decorative text, and no 3D animation look.`;
}

function buildCartoonBodyBookCoverPrompt(theme, profile) {
  const baseTheme = getBaseBookTheme(theme);
  return `Use the uploaded child photos only as loose visual-trait reference. Keep the child's broad age impression, hairstyle silhouette, hair color, general skin-tone family, and one or two recognizable clothing details, but do NOT reproduce the exact face, photo pose, photographic skin texture, or a realistic likeness. Create one square 1:1 bilingual cover for the 0-3 year-old ${baseTheme.name}. Draw one single child in a premium family-friendly animated-feature 3D cartoon style: rounded sculpted forms, expressive simplified facial features, soft matte materials, gentle global illumination, and polished non-photorealistic digital animation art. Use a pure solid white (#FFFFFF) full-bleed background: no warm yellow, cream, beige, ivory, off-white, paper texture, grain, gradient, shadow wash, or colored backdrop. Theme scene: ${getCartoonCoverScene(baseTheme)}. Every visible subject, including the child, vehicles, animals, objects, icons, and decorations, must use this same animated-feature 3D cartoon style; do not mix in photographs, realistic product renders, realistic animals, or cutout photos. The main title should read exactly: "${baseTheme.englishName}". The Chinese subtitle should read exactly: "${baseTheme.title}". Beneath it, add the small English line: "A Bilingual Book for Babies" and the small Chinese line: "中英双语 · 0-3岁宝宝启蒙". Match the original photography-version cover typography treatment: rounded, highly legible sans-serif type; make the English title playful with a refined natural rainbow palette, while keeping all Chinese text dark and clear; add a small pink circular badge in the upper-right that reads exactly "0-3岁适用". Do not write "Cartoon Edition", "动画卡通版", "手绘卡通版", or any other style label anywhere in the image. Keep the child, every word, arrow, prop, and important decoration entirely inside the central 80% by 80% safe area, at least 10% away from every canvas edge. No extra people, logos, watermark, border, crowded room, deep perspective, photorealistic skin pores, photography, live-action lighting, photographic collage, or unreadable decorative text.`;
}

function buildCartoonBodyBookPartPrompt(part, order, theme) {
  const baseTheme = getBaseBookTheme(theme);
  const profile = getBodyBookPromptProfile(theme);
  const concept = getBodyBookLearningConcept(part);
  return `Use the uploaded child photos only as loose visual-trait reference. Retain broad age impression, hairstyle silhouette, hair color, general skin-tone family, and one or two recognizable clothing details, but do NOT reproduce the exact face, photo pose, photographic skin texture, or a realistic likeness. Create one square 1:1 bilingual ${baseTheme.name} learning card for ages 0-3. The sole learning concept is "${concept.english} / ${concept.chinese}". Render the heading exactly: "${concept.chinese} ${concept.english}" and the supporting sentence exactly: "${part.copy}". Draw exactly one child in a premium family-friendly animated-feature 3D cartoon style: rounded sculpted forms, expressive simplified facial features, soft matte materials, gentle global illumination, and polished non-photorealistic digital animation art. Use a pure solid white (#FFFFFF) full-bleed background: no warm yellow, cream, beige, ivory, off-white, paper texture, grain, gradient, shadow wash, or colored backdrop. Page scene: ${getCartoonPageScene(baseTheme, concept, part)}. Every visible subject, including the child, vehicle, animal, prop, arrow, icon, and background decoration, must use this same animated-feature 3D cartoon style. Never mix in photography, realistic animals, realistic vehicles, product renders, or photographic cutouts. Theme-appropriate clothing and props may take priority when needed, while retaining the child's hairstyle, skin-tone family, and a small recognizable clothing detail. Make the learning concept immediate and unmistakable, with at most one clear arrow or visual cue and one or two matching ${profile.icons}. Keep the child, every word, arrow, prop, and important decoration entirely inside the central 80% by 80% safe area, at least 10% away from every canvas edge. The only allowed text is the exact heading and supporting sentence specified above. The page's sequence/order is internal metadata only: never render a page number, page count, numeral, badge, or any other extra text. Never use photorealism, realistic skin pores, photography, live-action lighting, photographic collage, extra people, a busy room, deep background, watermark, border, unrelated objects, internal production labels, or unreadable decorative text.`;
}

function getCartoonCoverScene(theme) {
  const baseThemeId = getBaseBookThemeId(theme);
  const scenes = {
    body: "the child naturally pointing to a few simple illustrated body-part cues, with restrained learning arrows",
    career: "the child in one charming illustrated career outfit, with a small matching cartoon prop and a few career symbols",
    color: "the child in a playful rainbow color-block outfit, surrounded by six clearly separated friendly everyday cartoon objects in different colors",
    emotion: "the child showing a warm expressive cartoon face with a small calm ring of simple emotion symbols",
    transport: "the child surrounded by six clearly separated friendly, recognizable animated cartoon vehicles; never real vehicles or photographs",
    animal: "the child surrounded by six friendly, recognizable animated cartoon animals; never real animals or photographs",
    daily: "the child in a cheerful illustrated everyday moment, surrounded by a few clearly separated daily-routine cartoon objects"
  };
  return scenes[baseThemeId] || "the child in a clear, friendly illustrated learning scene";
}

function getCartoonPageScene(theme, concept, part) {
  const baseThemeId = getBaseBookThemeId(theme);
  const label = `${concept.english} / ${concept.chinese}`;
  const scenes = {
    body: `a close cartoon pose where the requested body part for ${label} is large and unmistakable, with one simple illustrated arrow`,
    career: `the child wearing a child-safe animated cartoon version of the ${concept.english} profession outfit and using one simple matching cartoon prop`,
    color: `the child wearing the requested ${concept.english} color and interacting with one clear matching-color illustrated learning object`,
    emotion: `a close cartoon pose showing the ${concept.english} feeling gently through expression, posture, clothing, and one small matching symbol`,
    transport: `the child safely playing with one clearly recognizable animated cartoon toy ${concept.english}; never show a real, photographed, ride-on, or rendered vehicle`,
    animal: `the child beside one friendly, recognizable animated cartoon ${concept.english} animal; never show a real, photographed, or rendered animal`,
    daily: `the child performing the ${concept.english} routine in one clear, safe, simplified cartoon action with only the necessary illustrated props`
  };
  return scenes[baseThemeId] || `a clear illustrated learning scene for ${label}`;
}

function buildKindergartenBookPagePrompt(part, order, theme = getBookTheme("kindergarten"), personalization = {}) {
  const profile = getBodyBookPromptProfile(theme);
  const visualDirection = getBodyBookPartVisualDirection("kindergarten", part?.key);
  const concept = getBodyBookLearningConcept(part);
  const story = String(part?.story || part?.copy || concept.chinese);
  const englishStory = String(part?.englishCopy || concept.english);
  const outfitContinuity = part?.key === "wake-up"
    ? "This is the only pajama page: dress the child in one cute, comfortable, hand-drawn pajama set. Do not use the reference photo's clothing colors, pattern, or outfit details for this page."
    : "The FIRST reference photo is the mandatory clothing-trait source for every non-wake-up page. Preserve its main garment colors, pattern or graphic feeling, neckline, sleeve length, garment silhouette, and shoe style; redraw this same outfit in the hand-drawn picture-book style on every page. Do not substitute a generic school outfit or change its colors, pattern, clothing style, or shoes. The backpack appears only when the story action calls for it and is otherwise put away.";
  return `Use the uploaded child photos only as a loose visual-trait reference: retain the child's broad age impression, hairstyle silhouette, hair color, and general skin-tone family, but do NOT reproduce the exact face, photo pose, photographic skin texture, or a realistic portrait. Redraw the child as the same simple, slightly abstract, fully hand-drawn picture-book character on every page, with colored-pencil outlines, watercolor fills, uneven crayon texture, and a soft expressive rounded face. Create one square 1:1 INNER STORY PAGE about "${concept.english} / ${concept.chinese}". Story moment: ${story}. ${profile.cardScene}. ${outfitContinuity} Mandatory page-specific scene direction: ${visualDirection} Use a warm cream full-bleed paper page, hand-torn paper shapes, and a few restrained ${profile.icons}. Reserve a clear 15% crop-safe margin on all four sides: keep every important part of the child, all text, and all essential decorative elements inside this safe area. Keep the child unmistakably central; any teacher, caregiver, or classmates must be simplified supporting characters, never additional focal children. Render this text clearly in the illustration: Chinese heading exactly "${concept.chinese}"; small English heading exactly "${concept.english}"; Chinese story sentence exactly "${story}"; small English story sentence exactly "${englishStory}". Put the two headings in a calm upper-corner hand-drawn label and the story sentences in a clean lower-third caption area, always within the crop-safe margin. The page order is internal metadata only: never render a page number, page count, numeral, sequence label, badge, or any other extra text. Never use photorealism, camera lighting, realistic skin pores, 3D animation, busy rooms, deep perspective, clutter, distressing emotions, or unrelated props.`;
}

function getBodyBookLearningConcept(part) {
  const chinese = String(part?.chinese || "")
    .replace(/(?:宝宝页|物品页|预设页|认知页)$/u, "")
    .trim();
  const english = String(part?.english || "")
    .replace(/\s+(?:Baby|Objects|Preset|Page)$/iu, "")
    .trim();
  return {
    chinese: chinese || String(part?.chinese || "").trim(),
    english: english || String(part?.english || "").trim()
  };
}

function getBodyBookPartVisualDirection(themeId, partKey) {
  const directions = {
    body: {
      head: "Dress the baby in a soft sage-green short-sleeve bodysuit; show a three-quarter seated pose with both hands gently patting the top of their head.",
      eyes: "Dress the baby in a pale-yellow knit romper; show the baby holding soft toy binoculars at chest level and looking toward a tiny star, with eyes fully visible.",
      ears: "Dress the baby in a light-blue overall set; show the baby leaning their head slightly and cupping one ear as if listening to a tiny illustrated bell.",
      nose: "Dress the baby in a soft apricot romper; show the baby gently smelling one small flower held near the nose, with the nose unobstructed.",
      mouth: "Dress the baby in a warm-cream bib romper; show a close smiling pose blowing a tiny illustrated bubble, with the mouth clearly visible.",
      cheeks: "Dress the baby in a blush-pink knit cardigan over a cream romper; show a close seated smile with both open palms gently resting on the cheeks, keeping both cheeks fully visible.",
      chin: "Dress the baby in a soft sky-blue bib romper; show a relaxed close seated pose with one finger gently touching below the lower lip, keeping the chin fully visible and unobstructed.",
      hair: "Dress the baby in a soft lavender cardigan over a cream romper; show a close seated pose gently touching a small lock of hair with one hand, with the hair fully visible.",
      teeth: "Dress the baby in a clean mint-green cotton romper and a small towel bib; show a happy open smile while safely holding a toddler toothbrush beside the teeth.",
      arms: "Dress the baby in a short-sleeve coral romper; show both bare arms stretched wide toward two small friendly stars.",
      hands: "Dress the baby in a simple sky-blue short-sleeve top and soft shorts; show both open hands touching a textured fabric square.",
      fingers: "Dress the baby in a soft yellow romper; show one hand close to the camera with fingers gently spread around a large soft fabric flower.",
      legs: "Dress the baby in a soft coral T-shirt and short cotton bloomers; show a safe floor-seated pose with both bare legs stretched forward and gently kicking toward one small soft ball, with legs fully visible.",
      feet: "Dress the baby in a short-sleeve cotton bodysuit and contrasting soft socks; show a safe seated pose with both feet lifted toward a small ball.",
      toes: "Dress the baby in a pale aqua romper; show a safe seated pose with bare toes lightly touching a tiny soft ball, with toes clearly visible.",
      tummy: "Dress the baby in a two-piece cotton outfit with a softly lifted shirt edge; show a gentle seated giggle with one hand resting on the tummy, always modest and age-appropriate.",
      knees: "Dress the baby in soft mustard overalls with bare knees visible; show a stable crawling or kneeling play pose beside one small block."
    },
    emotion: {
      happy: "Dress the baby in a sunshine-yellow romper with a tiny smiling-sun patch; show a bright open smile while clapping both hands.",
      sad: "Dress the baby in a soft powder-blue knit romper; show a mild, non-distressing pout while gently cuddling one small cloud-shaped plush.",
      angry: "Dress the baby in a coral-red cotton overall set; show a gentle scrunched-brow expression with tiny relaxed fists, never shouting, crying, or looking distressed.",
      surprised: "Dress the baby in a lavender romper with a star patch; show wide eyes, a softly open mouth, and both hands raised near the cheeks beside one tiny pop-up star.",
      scared: "Dress the baby in a cozy mint-green hooded romper; show a mild uncertain expression while peeking from behind one friendly moon-shaped plush, never horror-themed.",
      shy: "Dress the baby in a blush-pink cardigan over a cream romper; show a small smile with the chin lowered and one hand partly covering the cheek.",
      excited: "Dress the baby in a bright teal-and-yellow sporty romper; show an energetic seated bounce with both arms lifted beside two small confetti marks.",
      calm: "Dress the baby in a soft aqua cotton sleep suit; show a relaxed cross-legged seated pose holding one small leaf, with a peaceful closed-mouth smile.",
      proud: "Dress the baby in a warm-orange overall set with a small gold-star badge; show a confident upright seated pose holding up one finished block tower.",
      sleepy: "Dress the baby in a soft lilac sleep suit; show a gentle yawn with one hand near the mouth while hugging one small cloud-shaped cushion, with a calm sleepy expression.",
      curious: "Dress the baby in a mint-green overall set; show a forward-leaning seated pose with wide attentive eyes looking through a large safe cardboard magnifying-glass prop at one small leaf.",
      upset: "Dress the baby in a soft powder-pink romper; show a mild, non-distressing lower-lip pout while gently holding one small heart-shaped cushion, never crying or showing tears.",
      expectant: "Dress the baby in a sunny-yellow cardigan over a cream romper; show an eager forward-leaning seated pose with hands lightly clasped and bright attentive eyes looking at one small wrapped surprise box.",
      bored: "Dress the baby in a pale-gray cotton romper; show a gentle resting-cheek-on-hand seated pose beside one closed picture book, with a mild neutral expression and no distress.",
      confused: "Dress the baby in a soft lavender overall set; show a gentle tilted-head seated pose with one hand slightly raised beside two small floating question-mark doodles, never distressed.",
      loving: "Dress the baby in a warm peach romper with a tiny heart patch; show a soft affectionate smile while hugging one small heart-shaped cushion, with two restrained heart doodles nearby."
    },
    transport: {
      car: "Dress the baby in a soft red driving jacket, navy shorts, and a small matching driver cap; show a floor-seated pose joyfully playing with one red toy car. Never show any real full-size car, ride-on vehicle, or driving scene.",
      bus: "Dress the baby in a sunny-yellow travel romper and a tiny soft cap; show a floor-seated pose pushing one yellow toy bus. Never show any real bus, ride-on vehicle, or bus interior.",
      train: "Dress the baby in blue-and-white conductor-inspired overalls and a soft conductor cap; show a floor-seated pose connecting two small wooden toy train carriages. Never show any real train, railway station, or ride-on train.",
      airplane: "Dress the baby in a sky-blue pilot-inspired romper and a soft aviator cap; show the baby holding and looking up at one small toy passenger airplane. Never show any real airplane, airport, stroller, or aircraft cabin.",
      boat: "Dress the baby in a navy-and-white sailor romper and a soft sailor hat; show a seated pose floating one small toy sailboat in a shallow blue play-water tray. Never show any real boat, open water, or life jacket.",
      bicycle: "Dress the baby in a mint-green helmet and a sporty romper; show a seated pose rolling one small toy bicycle across a simple play mat. Never show a real adult bicycle, child seat, or ride-on bicycle.",
      truck: "Dress the baby in an orange utility vest over a cream romper and a soft cap; show a floor-seated pose loading two soft blocks into one toy dump truck. Never show any real full-size truck, construction site, or ride-on vehicle.",
      taxi: "Dress the baby in a bright-yellow city-travel jacket and a small matching cap; show the baby safely buckled into a rear child seat inside a real full-size yellow taxi, with the taxi body clearly visible. Never generate a toy or ride-on taxi.",
      ambulance: "Dress the baby in a white-and-red helper romper with a tiny heart badge; show a floor-seated pose gently playing with one toy ambulance and a small toy bandage kit. Never show a real ambulance, hospital scene, or ride-on vehicle.",
      metro: "Dress the baby in a bright-blue travel jacket and a soft cap; show a floor-seated pose pushing one silver toy metro train with a blue stripe. Never show any real metro, railway station, or ride-on train.",
      motorcycle: "Dress the baby in a red riding jacket and a small soft safety helmet; show a floor-seated pose pushing one red toy motorcycle. Never show any real motorcycle, ride-on vehicle, or helmet straps.",
      ship: "Dress the baby in a navy sailor romper and a soft sailor hat; show the baby safely seated with a life jacket on a real full-size passenger ship deck, with the real hull and cabin clearly visible. Never generate a toy ship.",
      helicopter: "Dress the baby in a sky-blue pilot-inspired romper and a soft aviator cap; show the baby safely seated in an airport stroller near a real full-size helicopter, with real rotor blades, cockpit, and landing skids clearly visible. Never generate a toy or cartoon helicopter.",
      "fire-truck": "Dress the baby in a red helper jacket and a soft firefighter hat; show a floor-seated pose gently playing with one red toy fire truck and a small toy ladder. Never show a real fire truck, fire station, or ride-on vehicle.",
      "school-bus": "Dress the baby in a yellow travel jacket and a small backpack; show the baby safely seated in a real full-size school bus child seat by a window, with the real yellow bus body clearly visible. Never generate a toy or cartoon school bus.",
      tractor: "Dress the baby in soft green overalls and a sun hat; show the baby safely seated in a child stroller beside a real full-size tractor, with the large rear wheel and front loader clearly visible. Never generate a toy tractor.",
      "cable-car": "Dress the baby in a warm red travel jacket and a soft knit beanie; show the baby safely secured in a stroller inside a real full-size cable-car cabin, with the real cabin windows, suspension arm, and cable clearly visible. Never generate a toy, miniature, or cartoon cable car.",
      excavator: "Dress the baby in a bright-yellow utility vest over a cream romper and a soft safety helmet; show a floor-seated pose scooping two soft blocks with one yellow toy excavator. Never show any real full-size excavator, construction site, or ride-on vehicle.",
      "police-car": "Dress the baby in a navy-and-white helper romper and a small soft police cap; show a floor-seated pose gently pushing one black-and-white toy police car. Never show a real police car, emergency scene, or ride-on vehicle."
    },
    animal: {
      cat: "Dress the baby in a soft gray-and-white kitten romper with plush cat ears and a tiny tail; show a playful seated pawing pose beside a calm, real domestic shorthaired cat photographed in full detail. The cat must have natural fur, eyes, paws, and whiskers; never use a plush, toy, cartoon, illustrated, or CGI cat.",
      dog: "Dress the baby in a warm-brown puppy romper with floppy plush ears; show the baby holding a soft toy bone at a safe distance from a calm, real small dog photographed in full detail. The dog must have natural fur and anatomy; never use a plush, toy, cartoon, illustrated, or CGI dog.",
      rabbit: "Dress the baby in a cream bunny romper with long plush ears and a small pom-pom tail; show a gentle crouching hop pose beside a calm, real rabbit photographed in full detail, with natural fur and long ears. Never use a toy or illustrated rabbit.",
      horse: "Dress the baby in a chestnut-brown riding-inspired romper and a soft helmet; show a seated pose beside a separate full-bodied photograph cutout of a calm, real horse at a safe visual distance. The horse must have natural coat, mane, hooves, and anatomy; never use a toy or illustration.",
      cow: "Dress the baby in a black-and-white spotted romper with soft cow ears; show a gentle seated pose beside a separate full-bodied photograph cutout of a calm, real dairy cow at a safe visual distance. The cow must have natural coat texture and anatomy; never use a plush, toy, cartoon, illustrated, or CGI cow.",
      duck: "Dress the baby in a sunny-yellow duck romper with a small orange beak hood; show a gentle arms-out waddling pose beside a real duck photographed in full detail, with natural feathers, beak, and webbed feet. Never use a toy or illustrated duck.",
      goldfish: "Dress the baby in a soft orange fish-inspired romper; show a seated pose looking toward a clear glass bowl containing one real goldfish with natural scales and fins. Never use a toy, cartoon, illustrated, or CGI fish.",
      turtle: "Dress the baby in a leaf-green turtle romper with a soft shell detail; show a seated reaching pose beside a real turtle photographed in full detail, with natural shell plates, eyes, and legs. Never use a toy or illustrated turtle.",
      monkey: "Dress the baby in a warm-brown monkey romper with round soft ears; show a playful seated pose beside a separate full-bodied photograph cutout of a real monkey at a safe visual distance. The monkey must have natural fur and anatomy; never use a plush, toy, cartoon, illustrated, or CGI monkey.",
      bear: "Dress the baby in a honey-brown bear romper with round plush ears; show a seated cuddle pose beside a separate, full-bodied photograph cutout of a real bear at a safe visual distance. The bear must have natural fur and anatomy; never use a plush, toy, cartoon, illustrated, or CGI bear.",
      lion: "Dress the baby in a golden-yellow lion romper with a soft felt mane hood; show a cheerful little roar pose beside a separate, full-bodied photograph cutout of a real lion at a safe visual distance. The lion must have natural fur, mane, and anatomy; never use a toy or illustration.",
      elephant: "Dress the baby in a pale-gray elephant romper with floppy ears and a soft fabric trunk hood; show the baby reaching toward a separate, full-bodied photograph cutout of a real elephant at a safe visual distance. The elephant must have natural skin texture, trunk, and anatomy; never use a toy or illustration.",
      giraffe: "Dress the baby in a yellow-and-brown spotted giraffe romper with small plush ossicones; show the baby stretching both arms high toward a separate, full-bodied photograph cutout of a real giraffe at a safe visual distance. The giraffe must have natural coat pattern and anatomy; never use a toy or illustration.",
      penguin: "Dress the baby in a black-and-white penguin romper with a tiny orange beak hood; show a balanced waddling pose beside a real penguin photographed in full detail. The penguin must have natural feathers, flippers, and anatomy; never use a plush, toy, cartoon, illustrated, or CGI penguin.",
      butterfly: "Dress the baby in a pastel butterfly romper with soft colorful wings; show a gentle arms-open fluttering pose while looking at a real butterfly macro photograph with natural wing detail. Never use a toy, cartoon, or illustrated butterfly.",
      sheep: "Dress the baby in a warm-cream lamb-inspired romper with soft floppy ears; show a gentle seated pose beside a separate full-bodied photograph cutout of one calm real sheep at a safe visual distance. The sheep must have natural wool, face, hooves, and anatomy; never use a plush, toy, cartoon, illustrated, or CGI sheep."
    },
    daily: {
      "wake-up": "Dress the baby in soft striped pajamas; show the baby sitting up and stretching both arms beside one tiny illustrated sun and a folded blanket.",
      "brush-teeth": "Dress the baby in a clean mint-green cotton romper with a small towel bib; show the baby safely holding a toddler toothbrush near the mouth, with a tiny cup beside it.",
      eat: "Dress the baby in a warm-cream romper and a colorful bib; show the baby seated in a simple high chair, holding a toddler spoon toward one small bowl.",
      "wash-hands": "Dress the baby in a rolled-sleeve sky-blue top and soft shorts; show both hands under a small illustrated faucet with soap bubbles, no realistic bathroom scene.",
      play: "Dress the baby in a bright primary-color play romper; show a floor-seated pose stacking two or three chunky blocks.",
      read: "Dress the baby in a cozy rust-orange cardigan over a cream romper; show a cross-legged seated pose turning the page of one large picture book.",
      "tidy-up": "Dress the baby in denim-look overalls and a soft yellow T-shirt; show the baby placing one block into a small toy basket.",
      "wash-face": "Dress the baby in a soft peach cotton romper and a small towel bib; show the baby gently patting one cheek with a warm washcloth beside a tiny bowl of water, with no realistic bathroom scene.",
      "get-dressed": "Dress the baby in a simple cream bodysuit; show a seated pose lifting one arm into a bright cardigan, with one folded shirt as the only extra clothing item.",
      "put-on-shoes": "Dress the baby in a soft blue top and shorts; show a safe seated pose holding one small toddler shoe near a bare foot.",
      "drink-water": "Dress the baby in a light aqua romper and a small bib; show the baby safely holding a small handled cup of water with both hands.",
      "say-hello": "Dress the baby in a cheerful yellow cardigan over a cream romper; show a friendly standing-supported or seated wave beside one tiny speech bubble that says Hello.",
      bath: "Dress the baby in a hooded towel wrap with a duck-shaped towel hood; show a safe seated splash pose in a simplified illustrated baby tub with only a rubber duck.",
      sleep: "Dress the baby in a soft moon-and-star sleep suit; show a curled, peaceful side-lying pose hugging one small moon plush, with no realistic bedroom.",
      "comb-hair": "Dress the baby in a pale-yellow cotton romper with a small bib; show a safe seated pose gently brushing their own hair with one soft toddler hairbrush, keeping the hair clearly visible and using no realistic bathroom scene.",
      "go-for-a-walk": "Dress the baby in a light denim jacket, soft leggings, and toddler sneakers; show a safe standing-supported or early-walking pose taking a few small steps along one simple dotted path, carrying one tiny fabric backpack and with no realistic street scene."
    },
    kindergarten: {
      "first-day": "Show a confident standing pose at home holding a small paper sun, with a morning window and one simple calendar sticker.",
      "wake-up": "Show the child sitting up in a small cozy bed and stretching both arms toward a painted morning sun, with no realistic bedroom clutter.",
      "wash-and-dress": "Show the child happily patting their face with a small towel beside one illustrated toothbrush cup, with no realistic bathroom.",
      backpack: "Show the child proudly putting on a small backpack beside one hand-drawn star sticker.",
      arrive: "Show the child arriving at a friendly, simple hand-painted kindergarten gate with flowers and a sun; never show a real school logo or readable sign.",
      goodbye: "Show a gentle hug goodbye with one simplified, warmly drawn adult caregiver shown from the side, then the child giving a small wave. Keep the child calm and supported, never crying or distressed.",
      teacher: "Show one friendly hand-drawn teacher kneeling at the child's height with an open welcoming gesture and a small star sticker, keeping the child as the visual focus.",
      cubby: "Show the child carefully placing the small backpack into one simple cubby with a picture-symbol label only; never include readable words or a school name.",
      friends: "Show the child and two simplified hand-drawn classmates smiling and waving hello in a roomy, uncluttered play area.",
      play: "Show the child floor-seated with two simplified classmates, happily stacking a small tower of colorful blocks.",
      snack: "Show the child seated at a simple little table enjoying a small fruit snack, with one cup and no branded packaging.",
      lunch: "Show clean hands beside a simple illustrated sink, then a small lunch tray with vegetables and rice in the same gentle scene.",
      outdoor: "Show the child running or jumping along a simple chalk path outdoors with one ball and a few friendly classmates in the distance.",
      nap: "Show the child peacefully lying on a small mat under a light blanket, hugging one tiny cloud pillow, with calm moon and star stickers.",
      "miss-home": "Show a mild thoughtful expression while a friendly hand-drawn teacher sits nearby at child height, offering a comforting hug and a small heart-shaped cushion. The child must look safe and gently reassured, never upset or crying.",
      pickup: "Show the child happily walking toward one simplified caregiver at a kindergarten gate during warm afternoon light, with a painted setting sun and a small tomorrow-star sticker."
    }
  };

  const fallback = "Dress the baby in a theme-appropriate soft outfit and show one clearly different, safe, age-appropriate action that directly teaches the requested concept.";
  return directions[getBaseBookThemeId(themeId)]?.[String(partKey || "").toLowerCase()] || fallback;
}

function buildColorBookPartPrompt(part, order, theme = getBookTheme("color")) {
  const details = getColorBookVisualDetails(part?.colorKey || part?.key);
  const concept = getBodyBookLearningConcept(part);
  const colorChinese = concept.chinese;
  const colorEnglish = concept.english;
  return `Use the uploaded baby photo as the only identity reference. Strictly preserve the baby's facial features, age impression, skin tone, natural hair, and Asian baby appearance. Do not copy the reference clothing, pose, props, or background. Create one square 1:1 INNER PAGE (not a cover) for a 0-3-year-old bilingual color-learning picture book. The only learning concept is "${colorEnglish} / ${colorChinese}".

Composition: make the baby the central half-body subject, recognizably the same child from the reference. Dress the baby in a clearly ${details.colorName} ${details.outfit} and a coordinated ${details.headwear}. The baby should naturally hold, touch, or look at one clear ${details.colorName} learning object. The requested color must be visually dominant and unmistakable.

Use a bright, clean full-page ${details.colorName} background. Give the baby a neat thick white cutout outline. At the top, include one large hand-drawn speech bubble with the exact Chinese text: "我们一起来认识${colorChinese}！" The color word "${colorChinese}" must use ${details.colorName} lettering or a contrasting shade of the same color family; the remaining text is dark brown. Use large rounded, highly legible Chinese type. The only Chinese text allowed anywhere on this page is exactly "我们一起来认识${colorChinese}！" Never include the words "宝宝页", "物品页", "内页", or any page-type label. Add only three to five small matching doodles or sticker-like objects from this family: ${details.objects}. Keep them far from the baby's face and leave generous breathing room.

Style: warm, high-saturation but gentle early-learning picture-book cover-style illustration; realistic detailed baby photography blended with restrained children's doodle illustration, subtle paper texture, soft warm daylight, natural skin texture, clean layout. No page number, no English title, no extra people, no room, no landscape, no deep background, no watermark, no border, no collage panels, no unrelated color as a focal point, no unreadable decorative text, and no 3D animation look.`;
}

function buildColorObjectPagePrompt(part) {
  const details = getColorBookVisualDetails(part?.colorKey || part?.key);
  return `Create one square 1:1 static bilingual object-recognition page for a 0-3-year-old color book. Theme: ${part.chinese} / ${part.english}. Use a ${details.colorName} paper-texture outer background and a warm-cream rounded rectangle card with a hand-stitched ${details.colorName} dashed border. At the top render exactly: "${part.chinese}！" and "${part.english}!" in large rounded, highly legible ${details.colorName} lettering. Show six simple, separated, easy-to-recognize ${details.colorName} objects in a tidy 3 by 2 grid: ${details.objects}. Each object must have a white sticker outline and a Chinese-and-English name label beneath it. Bright, soft, handmade cut-paper learning-card style; low contrast shadows; no baby, no people, no page number, no watermark, no border outside the card, and no unrelated colors as focal points.`;
}

function getColorBookVisualDetails(colorKey) {
  const details = {
    red: { colorName: "red", outfit: "soft cotton romper or hoodie", headwear: "matching red fruit- or ladybug-inspired knit hat", objects: "a red apple, strawberry, cherry, ladybug, red balloon, and red toy car" },
    orange: { colorName: "orange", outfit: "soft orange romper or hoodie", headwear: "matching orange fox- or citrus-inspired knit hat", objects: "an orange, tangerine, carrot, pumpkin, orange fox toy, and orange ball" },
    yellow: { colorName: "yellow", outfit: "soft yellow romper or hoodie", headwear: "matching yellow bee- or chick-inspired knit hat", objects: "a yellow duck, sun, banana, lemon, star, and little chick" },
    green: { colorName: "green", outfit: "soft green romper or hoodie", headwear: "matching green frog- or leaf-inspired knit hat", objects: "a green apple, pear, broccoli, leaf, friendly frog toy, and small cactus" },
    blue: { colorName: "blue", outfit: "soft blue romper or hoodie", headwear: "matching blue whale- or cloud-inspired knit hat", objects: "a blue whale toy, blue fish, blue balloon, blue car, blue rain cloud, and blue building block" },
    purple: { colorName: "purple", outfit: "soft purple romper or hoodie", headwear: "matching purple grape- or butterfly-inspired knit hat", objects: "a bunch of grapes, plum, eggplant, purple butterfly, purple flower, and purple toy block" },
    pink: { colorName: "pink", outfit: "soft pink romper or hoodie", headwear: "matching pink bunny- or flower-inspired knit hat", objects: "a pink flower, strawberry, flamingo toy, pink balloon, pink bunny toy, and pink heart" },
    brown: { colorName: "brown", outfit: "soft warm-brown corduroy romper", headwear: "matching brown bear- or acorn-inspired knit hat", objects: "a brown teddy bear, acorn, chocolate biscuit, brown puppy toy, wooden block, and brown leaf" },
    gray: { colorName: "gray", outfit: "soft dove-gray cotton romper", headwear: "matching gray elephant- or cloud-inspired knit hat", objects: "a gray elephant toy, gray cloud, pebble, gray mouse toy, gray building block, and gray rain boot" },
    black: { colorName: "black", outfit: "soft black romper or hoodie with subtle white piping", headwear: "matching black cat-inspired knit hat", objects: "a little black cat, black hat, black toy car, black shoe, black umbrella, and black crayon" },
    white: { colorName: "white", outfit: "soft white textured romper with light warm-gray piping", headwear: "matching white bunny- or cloud-inspired knit hat", objects: "a white rabbit toy, sheep, cloud, moon, daisy, and white building block, each edged so it remains visible on white" }
  };
  return details[String(colorKey || "").toLowerCase()] || { colorName: "requested", outfit: "soft cotton romper", headwear: "matching playful knit hat", objects: "five or six clear, everyday learning objects in the requested color" };
}

function getBodyBookPromptProfile(theme) {
  return BODY_BOOK_PROMPT_PROFILES[getBaseBookThemeId(theme)] || BODY_BOOK_PROMPT_PROFILES.body;
}

async function createBodyBookSession(file, visitor, accountId, theme) {
  const { provider, providers } = await getBodyBookGenerationConfig();

  const sessionId = randomUUID();
  const now = new Date().toISOString();
  const reference = await persistBodyBookReference(sessionId, file);
  const session = await saveBodyBookSession({
    sessionId,
    experienceType: "body-book",
    themeId: theme.id,
    ownerAccountId: String(accountId || ""),
    ownerVisitorId: String(visitor?.visitorId || ""),
    stage: "cover_generating",
    status: "queued",
    message: "正在生成认知书封面。",
    createdAt: now,
    updatedAt: now,
    lastContentUpdatedAt: now,
    coverConfirmedAt: null,
    reference,
    chargedJobIds: [],
    refundedJobIds: [],
    billingError: "",
    cover: { key: "cover", title: "封面 Cover", order: 0, version: 1, jobId: "", status: "queued", result: null, errorMessage: "", historyJobIds: [] },
    cards: theme.parts.map((part, index) => ({
      ...part,
      order: index + 1,
      version: 0,
      jobId: "",
      status: "not_started",
      result: null,
      errorMessage: "",
      historyJobIds: []
    }))
  });
  const queued = await createBodyBookImageJob(session, {
    key: "cover",
    title: "封面 Cover",
    order: 0,
    version: 1,
    prompt: buildBodyBookCoverPrompt(theme),
    bookTitle: theme.englishName,
    bookSubtitle: theme.title
  }, provider, providers);
  const next = await saveBodyBookSession({
    ...session,
    cover: { ...session.cover, jobId: queued.job.jobId },
    updatedAt: new Date().toISOString()
  });
  queued.run();
  return next;
}

async function startBodyBookCards(session) {
  const { provider, providers } = await getBodyBookGenerationConfig();
  const theme = getBookTheme(session.themeId) || getBookTheme("body");
  const now = new Date().toISOString();
  const nextSession = {
    ...session,
    stage: "cards_generating",
    status: "queued",
    message: `正在生成 ${session.cards.length} 张${theme.name}认知卡。`,
    coverConfirmedAt: session.coverConfirmedAt || now,
    updatedAt: now
  };
  const queued = await Promise.all(nextSession.cards.map((card) => createBodyBookImageJob(nextSession, {
    key: card.key,
    title: `${card.english} ${card.chinese}`,
    order: card.order,
    version: 1,
    prompt: buildBodyBookPartPrompt(card, card.order, theme),
    bookTitle: theme.englishName,
    bookSubtitle: theme.name
  }, provider, providers)));
  const jobByKey = new Map(queued.map((item) => [item.key, item.job.jobId]));
  const saved = await saveBodyBookSession({
    ...nextSession,
    cards: nextSession.cards.map((card) => ({ ...card, version: 1, jobId: jobByKey.get(card.key) || "", status: "queued" }))
  });
  queued.forEach((item) => item.run());
  return saved;
}

async function regenerateBodyBookCard(session, part, options = {}) {
  const { provider, providers } = await getBodyBookGenerationConfig();
  const theme = getBookTheme(session.themeId) || getBookTheme("body");
  const card = session.cards.find((item) => item.key === part.key);
  const version = Math.max(0, Number(card?.version || 0)) + 1;
  const prompt = normalizeBodyBookPrompt(options.prompt, card?.prompt || buildBodyBookPartPrompt(part, Number(card?.order || 1), theme));
  const reference = options.referenceFile
    ? await persistBodyBookReference(session.sessionId, options.referenceFile, `card-${part.key}-${version}`)
    : card?.reference || session.reference;
  const queued = await createBodyBookImageJob(session, {
    key: part.key,
    title: `${part.english} ${part.chinese}`,
    order: Number(card?.order || 1),
    version,
    prompt,
    bookTitle: theme.englishName,
    bookSubtitle: theme.name
  }, provider, providers, reference);
  const next = await saveBodyBookSession({
    ...session,
    stage: "cards_generating",
    status: "running",
    message: `正在重新生成${part.chinese}认知卡。`,
    cards: session.cards.map((item) => item.key === part.key
      ? { ...item, version, jobId: queued.job.jobId, status: "queued", result: null, errorMessage: "", prompt, reference, historyJobIds: [...(item.historyJobIds || []), item.jobId].filter(Boolean) }
      : item),
    updatedAt: new Date().toISOString()
  });
  queued.run();
  return next;
}

async function createBodyBookImageJob(session, slot, provider, providers, referenceMetadata = session.references || [session.reference]) {
  const references = await readBodyBookReferences(session, referenceMetadata);
  const jobId = randomUUID();
  const originalReferences = await persistImageJobReferences(jobId, references);
  const isKindergartenBook = getBaseBookThemeId(session?.themeId) === "kindergarten";
  const isCartoonBook = isBodyBookCartoonTheme(session?.themeId);
  const subjectLabel = isKindergartenBook || isCartoonBook ? "child" : "baby";
  const identityRule = isKindergartenBook
    ? "All uploaded reference photos are of the same child. Use them only for broad visual continuity: approximate age impression, hairstyle silhouette, hair color, and general skin-tone family. Do not reproduce the exact face, pose, or a photorealistic likeness. The FIRST reference photo is the deliberate exception for clothing: preserve its clothing colors, pattern feeling, silhouette, and shoe style as hand-drawn outfit traits. The result must remain a stylized hand-drawn child character, not a portrait photograph. Do not blend the reference photos into multiple children."
    : isCartoonBook
      ? "All uploaded reference photos are of the same child. Use them only for broad visual traits: approximate age impression, hairstyle silhouette, hair color, general skin-tone family, and one or two clothing cues. Do not reproduce the exact face, pose, photo background, photographic skin texture, or a realistic likeness. Draw one simplified animated-feature 3D cartoon child, never a portrait photograph, and do not blend the references into multiple children."
    : `All uploaded reference photos are photos of the same ${subjectLabel}. Use them only to preserve one ${subjectLabel}'s consistent facial features, skin tone, age impression, and natural hair. Do not blend them into multiple people, and do not generate more than one ${subjectLabel}.`;
  const prompt = `${slot.prompt}\n\nIdentity reference rule: ${identityRule}`;
  const now = new Date().toISOString();
  const job = {
    jobId,
    experienceType: "body-book",
    status: "queued",
    message: "任务已提交，等待生成。",
    result: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    prompt,
    size: BODY_BOOK_SIZE,
    referenceCount: references.length,
    originalReferences,
    styleId: slot.key,
    styleName: slot.title,
    styleGroupId: "body-book",
    styleGroupName: (getBookTheme(session.themeId) || getBookTheme("body")).name,
    provider: { id: provider.id, name: provider.name, model: provider.model },
    mode: BODY_BOOK_MOCK_MODE ? "mock" : "edit",
    bodyBookProjectId: session.sessionId,
    ownerVisitorId: session.ownerVisitorId,
    ownerAccountId: session.ownerAccountId,
    visibility: "public",
    telemetry: { sessionId: session.sessionId, styleId: slot.key, styleName: slot.title, order: slot.order }
  };
  await saveImageJob(job);
  return {
    key: slot.key,
    job,
    run: () => BODY_BOOK_MOCK_MODE
      ? runImageJob({ jobId, kind: "body-book-mock", sessionId: session.sessionId, slot })
      : runImageJob({
          jobId,
          body: { size: BODY_BOOK_SIZE, quality: "medium", output_format: "png", background: "opaque", moderation: "auto" },
          files: references.map((reference) => ({ ...reference, buffer: Buffer.from(reference.buffer) })),
          outputFormat: "png",
          prompt,
          provider,
          providers,
          telemetry: { sessionId: session.sessionId, visitorId: session.ownerVisitorId, styleId: slot.key, styleName: slot.title, order: slot.order }
        }).catch((error) => console.error("Body book image job failed.", error))
  };
}

async function getBodyBookGenerationConfig() {
  if (BODY_BOOK_MOCK_MODE) {
    return { provider: BODY_BOOK_MOCK_PROVIDER, providers: [] };
  }
  const availableProviders = getImageProviders();
  const settings = await readAppSettings();
  const provider = resolveImageProvider("", availableProviders, settings);
  if (!provider) throw createHttpError(503, "暂无可用的生图服务，请稍后再试。");
  return { provider, providers: getProviderFallbackChain("", availableProviders, settings) };
}

async function runBodyBookMockJob({ jobId, sessionId, slot }) {
  let job = await readImageJob(jobId);
  if (!job || job.status === "cancelled") return;
  await saveImageJob({
    ...job,
    status: "running",
    message: "开发模拟：正在准备示例图片。",
    updatedAt: new Date().toISOString()
  });

  // Stagger completion so the page exercises its per-image polling and refresh states.
  await new Promise((resolve) => setTimeout(resolve, 600 + Math.max(0, Number(slot?.order || 0)) * 420));
  job = await readImageJob(jobId);
  if (!job || job.status === "cancelled") return;
  const rawResult = await createBodyBookMockResult(jobId, slot);
  const result = await applyKindergartenBookTypesetting(job, rawResult);
  await saveImageJob({
    ...job,
    status: "succeeded",
    message: "开发模拟：示例图片已准备好。",
    result,
    provider: BODY_BOOK_MOCK_PROVIDER,
    updatedAt: new Date().toISOString(),
    completedAt: new Date().toISOString()
  });
  await synchronizeBodyBookSessionByJobId(jobId);
}

async function createBodyBookMockResult(jobId, slot) {
  const isCover = slot?.key === "cover";
  const isKindergarten = Boolean(slot?.kindergarten);
  const heading = isKindergarten ? "" : isCover ? String(slot?.bookTitle || "My First Book") : String(slot?.title || "Learning Card");
  const subheading = isKindergarten ? "" : String(slot?.bookSubtitle || (isCover ? "我的第一本认知书" : "开发模拟"));
  const filename = `${jobId}.svg`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <rect width="1024" height="1024" fill="#f7f4eb"/>
  <rect x="58" y="58" width="908" height="908" rx="20" fill="#fffdf8" stroke="#c7d4c9" stroke-width="4"/>
  <text x="110" y="148" fill="#315d50" font-family="Arial, sans-serif" font-size="28" font-weight="700" letter-spacing="3">${isKindergarten ? "" : "BABY BODY BOOK"}</text>
  <text x="110" y="222" fill="#273d37" font-family="Georgia, serif" font-size="64" font-weight="700">${escapeBodyBookMockText(heading)}</text>
  <text x="110" y="270" fill="#5e766e" font-family="Arial, sans-serif" font-size="28">${escapeBodyBookMockText(subheading)}</text>
  <circle cx="512" cy="540" r="192" fill="#d9e7d5"/>
  <circle cx="512" cy="483" r="104" fill="#f3c9ad"/>
  <path d="M420 472c15-104 154-125 191 1-42-34-141-31-191-1z" fill="#455f4f"/>
  <circle cx="474" cy="493" r="10" fill="#36443c"/><circle cx="550" cy="493" r="10" fill="#36443c"/>
  <path d="M476 548q36 30 72 0" fill="none" stroke="#b76761" stroke-width="10" stroke-linecap="round"/>
  <path d="M403 745c27-126 190-126 218 0" fill="#96b79f"/>
  <path d="M250 700c90-70 150-80 204-74" fill="none" stroke="#8ea88d" stroke-width="8" stroke-dasharray="12 14"/>
  <circle cx="240" cy="708" r="42" fill="#f4c36d"/>
  <rect x="110" y="850" width="804" height="54" rx="12" fill="#edf3eb"/>
  <text x="140" y="886" fill="#416455" font-family="Arial, sans-serif" font-size="22">${isKindergarten ? "" : "Development placeholder · No image API request"}</text>
</svg>`;
  await mkdir(generatedImageRoot, { recursive: true });
  await writeFile(path.join(generatedImageRoot, filename), svg, "utf-8");
  const imageUrl = `/generated-images/${filename}`;
  return {
    imageDataUrl: "",
    imageUrl,
    mimeType: "image/svg+xml",
    previewUrl: imageUrl,
    thumbnailUrl: imageUrl,
    originalImageUrl: "",
    provider: BODY_BOOK_MOCK_PROVIDER,
    mode: "mock"
  };
}

function escapeBodyBookMockText(value) {
  return String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;");
}

function normalizeBodyBookPrompt(value, fallback) {
  const prompt = String(value || "").trim();
  return (prompt || String(fallback || "").trim()).slice(0, 6000);
}

async function legacySynchronizeBodyBookSession(session) {
  const sessionId = String(session?.sessionId || "");
  return withBodyBookSessionSyncLock(sessionId, async () => {
    const current = (await readBodyBookSession(sessionId)) || session;
    const cover = await hydrateBodyBookItem(current.cover);
    const cards = await Promise.all((current.cards || []).map(hydrateBodyBookItem));
    const chargedJobIds = new Set(current.chargedJobIds || []);
    const refundedJobIds = new Set(current.refundedJobIds || []);
    const failedJobIds = [cover, ...cards]
      .filter((item) => ["failed", "cancelled"].includes(item.status) && chargedJobIds.has(item.jobId) && !refundedJobIds.has(item.jobId))
      .map((item) => item.jobId);
    let billingError = "";
    if (BODY_BOOK_BILLING_ENABLED && failedJobIds.length) {
      try {
        const refund = commerceStore.refundBeansForGenerationJobs({
          accountId: current.ownerAccountId,
          jobIds: failedJobIds,
          reason: "body_book_generation_refund"
        });
        refund.refundedJobIds.forEach((jobId) => refundedJobIds.add(jobId));
      } catch (error) {
        billingError = error.publicMessage || error.message || "豆豆退款失败，请联系客服。";
      }
    }
    const cardSummary = summarizeBodyBookItems(cards);
    let stage = current.stage;
    let status = current.status;
    let message = current.message;
    if (cover.status === "failed" || cover.status === "cancelled") {
      stage = "cover_failed";
      status = "failed";
      message = cover.errorMessage || "封面生成失败，请换张照片重新开始。";
    } else if (["queued", "running"].includes(cover.status)) {
      stage = "cover_generating";
      status = cover.status;
      message = "正在生成认知书封面。";
    } else if (!current.coverConfirmedAt) {
      stage = "cover_review";
      status = "succeeded";
      message = `封面已生成，请确认后继续制作 ${current.cards.length} 张认知卡。`;
    } else if (cardSummary.pending > 0 || cardSummary.notStarted > 0) {
      stage = "cards_generating";
      status = cardSummary.running > 0 ? "running" : "queued";
      message = `正在生成认知卡（${cardSummary.succeeded}/${current.cards.length}）。`;
    } else if (cardSummary.failed > 0) {
      stage = "cards_partial";
      status = "partial";
      message = "部分认知卡生成失败，可单独重新生成。";
    } else {
      stage = "complete";
      status = "succeeded";
      message = "宝宝身体认知书已制作完成。";
    }
    return saveBodyBookSession({
      ...current,
      cover,
      cards,
      stage,
      status,
      message,
      chargedJobIds: [...chargedJobIds],
      refundedJobIds: [...refundedJobIds],
      billingError,
      updatedAt: new Date().toISOString(),
      completedAt: stage === "complete" || stage === "cards_partial" || stage === "cover_failed" ? current.completedAt || new Date().toISOString() : null
    });
  });
}

async function hydrateBodyBookItem(item) {
  if (!item?.jobId) return { ...item, status: item?.status || "not_started", result: item?.result || null, errorMessage: item?.errorMessage || "" };
  const job = await readImageJob(item.jobId);
  const status = String(job?.status || "failed");
  return {
    ...item,
    status,
    // 用户保存过自定义提示词的页面以页面数据为准，不能用生成任务里的旧模板提示词覆盖。
    prompt: item?.hasCustomPrompt ? String(item?.prompt || "") : String(job?.prompt || item?.prompt || ""),
    result: status === "succeeded" ? normalizeJobResult(job?.result) : null,
    errorMessage: ["failed", "cancelled"].includes(status) ? String(job?.message || "生成失败，请重试。") : ""
  };
}

function summarizeBodyBookItems(items) {
  return (items || []).reduce((summary, item) => {
    summary.total += 1;
    if (item.status === "succeeded") summary.succeeded += 1;
    else if (item.status === "running") { summary.running += 1; summary.pending += 1; }
    else if (item.status === "queued") { summary.queued += 1; summary.pending += 1; }
    else if (item.status === "not_started") summary.notStarted += 1;
    else summary.failed += 1;
    return summary;
  }, { total: 0, succeeded: 0, running: 0, queued: 0, pending: 0, notStarted: 0, failed: 0 });
}

function legacyNormalizeBodyBookSession(session) {
  const cardsByKey = new Map(Array.isArray(session?.cards) ? session.cards.map((item) => [String(item?.key || ""), item]) : []);
  return {
    sessionId: String(session?.sessionId || ""),
    experienceType: "body-book",
    themeId: getBookTheme(session?.themeId)?.id || "body",
    ownerAccountId: String(session?.ownerAccountId || ""),
    ownerVisitorId: String(session?.ownerVisitorId || ""),
    stage: String(session?.stage || "cover_generating"),
    status: String(session?.status || "queued"),
    message: String(session?.message || "正在生成认知书封面。"),
    createdAt: session?.createdAt || null,
    updatedAt: session?.updatedAt || null,
    completedAt: session?.completedAt || null,
    savedAt: session?.savedAt || null,
    coverConfirmedAt: session?.coverConfirmedAt || null,
    reference: session?.reference && typeof session.reference === "object" ? session.reference : {},
    chargedJobIds: Array.isArray(session?.chargedJobIds) ? session.chargedJobIds.map(String).filter(Boolean) : [],
    billingError: String(session?.billingError || ""),
    cover: normalizeBodyBookItem(session?.cover, { key: "cover", title: "封面 Cover", order: 0 }),
    cards: (getBookTheme(session?.themeId)?.parts || BODY_BOOK_PARTS).map((part, index) => normalizeBodyBookItem(cardsByKey.get(part.key), { ...part, order: index + 1 }))
  };
}

function normalizeBodyBookItem(item, defaults) {
  return {
    ...defaults,
    ...(item || {}),
    key: String(item?.key || defaults.key),
    title: String(item?.title || defaults.title || `${defaults.english || ""} ${defaults.chinese || ""}`.trim()),
    order: Number(item?.order ?? defaults.order),
    version: Math.max(0, Number(item?.version || 0)),
    jobId: String(item?.jobId || ""),
    status: String(item?.status || (item?.jobId ? "queued" : "not_started")),
    prompt: normalizeBodyBookPrompt(item?.prompt, defaults.key === "cover" ? buildBodyBookCoverPrompt() : buildBodyBookPartPrompt(defaults, Number(item?.order ?? defaults.order))),
    reference: item?.reference && typeof item.reference === "object" ? item.reference : null,
    result: item?.result ? normalizeJobResult(item.result) : null,
    errorMessage: String(item?.errorMessage || ""),
    historyJobIds: Array.isArray(item?.historyJobIds) ? item.historyJobIds.map(String).filter(Boolean) : []
  };
}

function legacyToPublicBodyBookSession(session) {
  const current = normalizeBodyBookSession(session);
  return {
    sessionId: current.sessionId,
    experienceType: current.experienceType,
    theme: toPublicBookTheme(getBookTheme(current.themeId) || getBookTheme("body"), current.layoutVersion),
    stage: current.stage,
    status: current.status,
    message: current.message,
    createdAt: current.createdAt,
    updatedAt: current.updatedAt,
    completedAt: current.completedAt,
    savedAt: current.savedAt,
    coverConfirmedAt: current.coverConfirmedAt,
    billingError: current.billingError,
    chargedCount: current.chargedJobIds.length,
    mockMode: BODY_BOOK_MOCK_MODE,
    billingEnabled: BODY_BOOK_BILLING_ENABLED,
    referenceUrl: `/api/body-book/sessions/${encodeURIComponent(current.sessionId)}/reference`,
    cover: current.cover,
    cards: current.cards.map((card) => ({
      ...card,
      referenceUrl: `/api/body-book/sessions/${encodeURIComponent(current.sessionId)}/cards/${encodeURIComponent(card.key)}/reference`
    })),
    summary: { coverSucceeded: current.cover.status === "succeeded", cards: summarizeBodyBookItems(current.cards) }
  };
}

function legacyToPublicBodyBookLibraryItem(session) {
  const current = normalizeBodyBookSession(session);
  const theme = getBookTheme(current.themeId) || getBookTheme("body");
  return {
    sessionId: current.sessionId,
    savedAt: current.savedAt || null,
    theme: toPublicBookTheme(theme, current.layoutVersion),
    title: theme.englishName,
    cover: current.cover,
    cards: current.cards,
    mockMode: BODY_BOOK_MOCK_MODE
  };
}

async function saveBodyBookSession(session) {
  await mkdir(bodyBookSessionRoot, { recursive: true });
  await mkdir(bodyBookShowcaseRoot, { recursive: true });
  const safeSession = normalizeBodyBookSession(session);
  await writeFile(getBodyBookSessionPath(safeSession.sessionId), `${JSON.stringify(safeSession, null, 2)}\n`, "utf-8");
  return safeSession;
}

async function legacyDeleteBodyBookSession(session) {
  const current = normalizeBodyBookSession(session);
  if (!current.savedAt || !isSafeImageJobId(current.sessionId)) {
    throw createHttpError(409, "仅可删除已保存的认知书。");
  }
  const jobIds = [...new Set([current.cover, ...(current.cards || [])].map((item) => item?.jobId).filter(isSafeImageJobId))];
  await Promise.all(jobIds.map(async (jobId) => {
    const job = await readImageJob(jobId);
    if (job) await deleteImageJob(job);
  }));
  await rm(getBodyBookSessionPath(current.sessionId), { force: true });
  await rm(path.join(bodyBookSessionRoot, current.sessionId), { recursive: true, force: true });
}

async function readBodyBookSession(sessionId) {
  if (!isSafeImageJobId(sessionId)) return null;
  try {
    return normalizeBodyBookSession(JSON.parse(await readFile(getBodyBookSessionPath(sessionId), "utf-8")));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function listBodyBookSessions() {
  await mkdir(bodyBookSessionRoot, { recursive: true });
  const entries = await readdir(bodyBookSessionRoot, { withFileTypes: true });
  const sessions = await Promise.all(entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json")).map((entry) => readBodyBookSession(entry.name.replace(/\.json$/, ""))));
  return sessions.filter(Boolean);
}

async function readLatestBodyBookSession(accountId) {
  const sessions = await listBodyBookSessions();
  return sessions.filter((session) => session.ownerAccountId === String(accountId || "")).sort((left, right) => String(right.updatedAt || right.createdAt || "").localeCompare(String(left.updatedAt || left.createdAt || "")))[0] || null;
}

async function assertNoRunningBodyBookSession(accountId) {
  const latest = await readLatestBodyBookSession(accountId);
  const current = latest ? await synchronizeBodyBookSession(latest) : null;
  if (current && ["cover_generating", "cards_generating"].includes(current.stage)) {
    throw createHttpError(409, "当前已有一本正在制作的认知书，请等待完成。", "当前已有一本正在制作的认知书，请等待完成。");
  }
}

function assertWebAccountOwnsBodyBookSession(req, session) {
  if (!req.webAccount?.id || String(session?.ownerAccountId || "") !== req.webAccount.id) {
    throw createHttpError(403, "无权访问这本认知书。");
  }
}

async function persistBodyBookReference(sessionId, file, key = "reference") {
  const extension = extensionForMime(file.mimetype);
  const filename = `${String(key || "reference").replace(/[^a-z0-9-]/gi, "-")}.${extension}`;
  const directory = path.join(bodyBookSessionRoot, sessionId);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, filename), file.buffer);
  return { filename, mimeType: file.mimetype, size: Number(file.size || file.buffer?.length || 0), originalName: String(file.originalname || filename) };
}

function normalizeBodyBookReferences(references, fallback = null, limit = BODY_BOOK_MAX_REFERENCE_COUNT) {
  const values = Array.isArray(references) ? references : fallback ? [fallback] : [];
  return values
    .filter((reference) => reference && typeof reference === "object" && String(reference.filename || ""))
    .slice(0, limit);
}

async function persistBodyBookReferences(sessionId, files, keyPrefix = "reference", limit = BODY_BOOK_MAX_REFERENCE_COUNT) {
  const safeFiles = (Array.isArray(files) ? files : [files])
    .filter(Boolean)
    .slice(0, limit);
  return Promise.all(safeFiles.map((file, index) => persistBodyBookReference(sessionId, file, `${keyPrefix}-${index + 1}`)));
}

async function readBodyBookReference(session, referenceMetadata = session?.reference) {
  const filename = path.basename(String(referenceMetadata?.filename || ""));
  if (!filename || !isSafeImageJobId(session?.sessionId)) throw createHttpError(500, "认知书参考图不存在，请换图重新开始。");
  const buffer = await readFile(path.join(bodyBookSessionRoot, session.sessionId, filename));
  return { originalname: String(referenceMetadata.originalName || filename), mimetype: String(referenceMetadata.mimeType || "image/jpeg"), size: buffer.length, buffer };
}

async function sendBodyBookReferenceThumbnail(res, reference) {
  try {
    const sharp = await loadSharpModule();
    const thumbnail = await sharp(reference.buffer)
      .rotate()
      .resize({ width: REFERENCE_THUMBNAIL_MAX_EDGE, height: REFERENCE_THUMBNAIL_MAX_EDGE, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 72 })
      .toBuffer();
    res.set("Cache-Control", "private, max-age=31536000, immutable");
    res.type("image/webp").send(thumbnail);
  } catch {
    res.set("Cache-Control", "private, max-age=31536000, immutable");
    res.type(reference.mimetype).send(reference.buffer);
  }
}

async function readBodyBookReferences(session, references = session?.references) {
  const normalized = normalizeBodyBookReferences(references, session?.reference, getBodyBookReferenceLimit(session));
  if (!normalized.length) throw createHttpError(500, "认知书参考图不存在，请换图重新开始。");
  return Promise.all(normalized.map((reference) => readBodyBookReference(session, reference)));
}

async function withBodyBookSessionSyncLock(sessionId, task) {
  const key = String(sessionId || "");
  const previous = bodyBookSessionSyncLocks.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(task);
  bodyBookSessionSyncLocks.set(key, current);
  try {
    return await current;
  } finally {
    if (bodyBookSessionSyncLocks.get(key) === current) bodyBookSessionSyncLocks.delete(key);
  }
}

async function legacySynchronizeBodyBookSessionByJobId(jobId) {
  if (!isSafeImageJobId(jobId)) return null;
  const sessions = await listBodyBookSessions();
  const session = sessions.find((item) => item.cover?.jobId === jobId || item.cards?.some((card) => card.jobId === jobId));
  return session ? synchronizeBodyBookSession(session) : null;
}

// Body-book projects use one selected-page collection. The declarations below
// intentionally supersede the original fixed cover/cards workflow above while
// keeping existing JSON files readable during the rollout.
function getNewBodyBookLayoutVersion(theme) {
  return PAIRED_PRESET_BOOK_THEME_IDS.has(getBaseBookThemeId(theme))
    ? PAIRED_PRESET_LAYOUT_VERSION
    : LEGACY_BODY_BOOK_LAYOUT_VERSION;
}

function getBodyBookLayoutVersion(theme, layoutVersion = "") {
  if (layoutVersion === PAIRED_PRESET_LAYOUT_VERSION && PAIRED_PRESET_BOOK_THEME_IDS.has(getBaseBookThemeId(theme))) {
    return PAIRED_PRESET_LAYOUT_VERSION;
  }
  // Colour books shipped with this paired structure before layout versions were
  // persisted, so retain their existing behaviour for every historical project.
  if (getBaseBookThemeId(theme) === "color") return PAIRED_PRESET_LAYOUT_VERSION;
  return LEGACY_BODY_BOOK_LAYOUT_VERSION;
}

function getPairedPresetBookParts(theme) {
  return (PAIRED_PRESET_BOOK_PARTS[getBaseBookThemeId(theme)] || [])
    .map(([key, chinese, english, copy]) => ({ key, chinese, english, copy }));
}

function getBodyBookPageDefinitions(theme = getBookTheme("body"), layoutVersion = getNewBodyBookLayoutVersion(theme)) {
  const resolved = theme || getBookTheme("body");
  const baseThemeId = getBaseBookThemeId(resolved);
  const pairedLayout = getBodyBookLayoutVersion(resolved, layoutVersion) === PAIRED_PRESET_LAYOUT_VERSION;
  if (baseThemeId === "color" || pairedLayout) {
    const parts = baseThemeId === "color" ? resolved.parts || [] : getPairedPresetBookParts(resolved);
    const innerPages = parts.flatMap((part, index) => {
      const babyOrder = index * 2 + 1;
      return [
        {
          ...part,
          key: `${part.key}-baby`,
          conceptKey: part.key,
          colorKey: baseThemeId === "color" ? part.key : "",
          pageType: "baby",
          chinese: part.chinese,
          english: part.english,
          title: `${part.chinese} ${part.english}`,
          order: babyOrder
        },
        {
          ...part,
          key: `${part.key}-objects`,
          conceptKey: part.key,
          colorKey: baseThemeId === "color" ? part.key : "",
          pageType: "objects",
          isBuiltIn: true,
          isRequired: true,
          chinese: part.chinese,
          english: part.english,
          title: `${part.chinese}认知页 ${part.english}`,
          order: babyOrder + 1
        }
      ];
    });
    return [
      { key: "cover", chinese: "封面", english: "Cover", title: "封面 Cover", order: 0, pageType: "cover", isRequired: true },
      ...innerPages,
      { key: "back-cover", chinese: "封底", english: "Back Cover", title: "封底 Back Cover", order: 17, pageType: "back-cover", isBuiltIn: true, isRequired: true }
    ];
  }
  return [
    { key: "cover", chinese: "封面", english: "Cover", title: "封面 Cover", order: 0, pageType: "cover", isRequired: true },
    ...(resolved?.parts || []).map((part, index) => ({ ...part, title: `${part.chinese} ${part.english}`, order: index + 1 })),
    { key: "back-cover", chinese: "封底", english: "Back Cover", title: "封底 Back Cover", order: (resolved?.parts || []).length + 1, pageType: "back-cover", isBuiltIn: true, isRequired: true }
  ];
}

function getBodyBookPageDefinition(theme, key, layoutVersion) {
  const normalizedKey = String(key || "").trim().toLowerCase();
  return getBodyBookPageDefinitions(theme, layoutVersion).find((page) => page.key === normalizedKey) || null;
}

function getBodyBookSelectablePageDefinitions(theme, layoutVersion) {
  return getBodyBookPageDefinitions(theme, layoutVersion)
    .filter((page) => !page.isBuiltIn && page.pageType !== "back-cover");
}

function getBodyBookPrintPageCount(_theme) {
  // Every physical book includes the fixed QR-code back cover in addition to
  // the cover and 16 inner pages.
  return 18;
}

function getBodyBookSelectionPageCount(theme, layoutVersion) {
  const resolved = getBookTheme(theme?.id || theme);
  return getBodyBookLayoutVersion(resolved, layoutVersion) === PAIRED_PRESET_LAYOUT_VERSION ? 9 : 17;
}

function ensureBodyBookCoverKey(keys, theme, layoutVersion) {
  const selected = new Set(keys || []);
  selected.add("cover");
  return getBodyBookSelectablePageDefinitions(theme, layoutVersion).map((page) => page.key).filter((key) => selected.has(key));
}

function parseBodyBookPageKeys(value, theme, layoutVersion) {
  let keys = value;
  if (typeof value === "string") {
    try { keys = JSON.parse(value); } catch { keys = []; }
  }
  const requested = new Set(Array.isArray(keys) ? keys.map((key) => String(key || "").trim().toLowerCase()).filter(Boolean) : []);
  return getBodyBookSelectablePageDefinitions(theme, layoutVersion).map((page) => page.key).filter((key) => requested.has(key));
}

function parseBodyBookPagePrompts(value, theme, layoutVersion) {
  let prompts = value;
  if (typeof value === "string") {
    try { prompts = JSON.parse(value); } catch { prompts = {}; }
  }
  if (!prompts || typeof prompts !== "object" || Array.isArray(prompts)) return {};
  const validKeys = new Set(getBodyBookSelectablePageDefinitions(theme, layoutVersion).map((page) => page.key));
  return Object.fromEntries(Object.entries(prompts)
    .filter(([key, prompt]) => validKeys.has(String(key).toLowerCase()) && typeof prompt === "string")
    .map(([key, prompt]) => [String(key).toLowerCase(), String(prompt).slice(0, 6000)]));
}

function createBodyBookPage(definition, theme, references, current = {}, personalization = {}) {
  const prompt = definition.key === "cover"
    ? buildBodyBookCoverPrompt(theme, personalization)
    : definition.pageType === "objects"
      ? buildBuiltInPresetBookPagePrompt(definition, theme)
      : buildBodyBookPartPrompt(definition, definition.order, theme, personalization);
  if (definition.isBuiltIn) {
    return {
      ...definition,
      key: definition.key,
      title: definition.title,
      order: definition.order,
      version: 1,
      jobId: "",
      status: "succeeded",
      prompt,
      hasCustomPrompt: false,
      reference: null,
      result: getBuiltInPresetBookPageResult(definition, theme),
      errorMessage: "",
      historyJobIds: []
    };
  }
  const referenceLimit = getBodyBookReferenceLimit(theme);
  // referencesCleared marks pages whose per-page references were explicitly
  // removed by the user; they must fall back to the project references at
  // generation time instead of being silently refilled here.
  const referencesCleared = Boolean(current?.referencesCleared);
  const currentReferences = normalizeBodyBookReferences(current?.references, current?.reference, referenceLimit);
  const pageReferences = referencesCleared ? [] : currentReferences.length ? currentReferences : normalizeBodyBookReferences(references, null, referenceLimit);
  const concept = getBodyBookLearningConcept(definition);
  return {
    ...definition,
    ...current,
    key: definition.key,
    chinese: concept.chinese,
    english: concept.english,
    title: definition.title,
    order: definition.order,
    isRequired: Boolean(definition.isRequired),
    version: Math.max(0, Number(current?.version || 0)),
    jobId: String(current?.jobId || ""),
    status: String(current?.status || (current?.jobId ? "queued" : "not_started")),
    // Automatic prompts are regenerated from the current safe template. This
    // also repairs older projects that persisted internal page labels such as
    // “汽车宝宝页 / Car Baby” before those labels were separated from content.
    prompt: normalizeBodyBookPrompt(current?.hasCustomPrompt ? current?.prompt : prompt, prompt),
    hasCustomPrompt: Boolean(current?.hasCustomPrompt),
    references: pageReferences,
    reference: pageReferences[0] || null,
    referencesCleared,
    result: current?.result ? normalizeJobResult(current.result) : null,
    errorMessage: String(current?.errorMessage || ""),
    historyJobIds: Array.isArray(current?.historyJobIds) ? current.historyJobIds.map(String).filter(Boolean) : []
  };
}

function getBuiltInPresetBookPageResult(definition, theme) {
  const isBackCover = definition?.pageType === "back-cover";
  const baseThemeId = getBaseBookThemeId(theme);
  const isColorBook = baseThemeId === "color";
  const filename = isBackCover ? "back-cover.svg" : `${definition?.conceptKey || definition?.colorKey || "red"}-objects.png`;
  const imageUrl = isBackCover
    ? "/body-book-color-pages/print-back-cover.jpg"
    : isColorBook
    ? `/body-book-color-pages/${filename}`
    : `/body-book-preset-pages/${baseThemeId || "body"}-${String(definition?.conceptKey || "item")}.png`;
  const thumbnailUrl = isBackCover
    ? "/body-book-color-pages/print-back-cover.webp"
    : isColorBook
      ? `/body-book-color-pages/thumbnails/${definition?.colorKey || "red"}-objects.webp`
      : `/body-book-preset-pages/thumbnails/${baseThemeId || "body"}-${String(definition?.conceptKey || "item")}.webp`;
  return {
    imageDataUrl: "",
    imageUrl,
    previewUrl: imageUrl,
    thumbnailUrl,
    originalImageUrl: imageUrl,
    mimeType: isBackCover ? "image/jpeg" : "image/png",
    provider: isColorBook ? "built-in-color-pages" : "built-in-preset-pages",
    mode: "built-in"
  };
}

function buildBuiltInPresetBookPagePrompt(definition, theme) {
  if (getBaseBookThemeId(theme) === "color") return buildColorObjectPagePrompt(definition);
  const conceptKey = String(definition?.conceptKey || definition?.key || "").replace(/-objects$/i, "").toLowerCase();
  const baseThemeId = getBaseBookThemeId(theme);
  const subjectNoun = baseThemeId === "transport" ? "vehicle" : baseThemeId === "animal" ? "animal" : "body part";
  const defaultArtDirection = baseThemeId === "transport"
    ? `a clean studio photo cutout of only the requested ${subjectNoun}, shown complete in side view`
    : "a hand-drawn close-up of only the requested body part; do not show a whole child";
  const artDirection = BODY_BOOK_PRESET_PAGE_ART_DIRECTIONS[`${baseThemeId}:${conceptKey}`]
    || BODY_BOOK_PRESET_PAGE_ART_DIRECTIONS[conceptKey]
    || defaultArtDirection;
  const englishLabel = String(definition?.english || "").toLowerCase();
  return `Create one square 1:1 static preschool ${subjectNoun} recognition page. Subject: ${artDirection}. Use a warm, gentle hand-drawn colored-pencil and crayon illustration with subtle paper texture, clean outlines, soft warm tones, and a simple white or warm-cream background. Print layout requirement: the background must extend continuously to all four edges as a full-bleed image. Keep the entire illustrated ${subjectNoun} and both text labels inside the central safe area, with at least 10% of the canvas width as empty background on every side; nothing important may touch or approach an outer edge. The ${subjectNoun} must be large, centered, immediately recognizable, and the only illustrated subject. Render exactly two text labels and no other text: the Chinese label "${definition?.chinese || ""}" and the English label "${englishLabel}". Use large, clear, rounded hand-drawn type, with the Chinese label above the English label. Do not include a sentence, page number, arrow, icon, prop, sound symbol, border, watermark, decorative lettering, or additional labels. Do not show a full child, portrait, full head, face, torso, limbs, clothing, or any unrelated subject beyond the minimum detail needed for this page.`;
}

// Editable project pages deliberately exclude paired preset artwork. The
// artwork is supplied by the product and is inserted only in the print order.
function getBodyBookPrintPages(session) {
  const theme = getBookTheme(session?.themeId) || getBookTheme("body");
  const layoutVersion = getBodyBookLayoutVersion(theme, session?.layoutVersion);
  const projectPages = Array.isArray(session?.pages) ? session.pages : [];
  const byKey = new Map(projectPages.map((page) => [String(page?.key || "").toLowerCase(), page]));
  const reference = session?.reference && typeof session.reference === "object" ? session.reference : {};
  const references = normalizeBodyBookReferences(session?.references, reference, getBodyBookReferenceLimit(theme));

  let pages;
  if (layoutVersion !== PAIRED_PRESET_LAYOUT_VERSION) {
    pages = projectPages
      .filter((page) => page.pageType !== "back-cover")
      .sort((left, right) => Number(left.order || 0) - Number(right.order || 0));
  } else {
    pages = getBodyBookPageDefinitions(theme, layoutVersion)
      .filter((definition) => definition.pageType !== "back-cover")
      .flatMap((definition) => {
        if (definition.pageType === "objects") {
          const babyKey = `${definition.conceptKey || definition.colorKey}-baby`;
          return byKey.has(babyKey) ? [createBodyBookPage(definition, theme, references, {}, session?.personalization)] : [];
        }
        const existing = byKey.get(definition.key);
        return existing ? [createBodyBookPage(definition, theme, references, existing, session?.personalization)] : [];
      });
  }

  const backCoverDefinition = getBodyBookPageDefinitions(theme, layoutVersion).find((definition) => definition.pageType === "back-cover")
    || { key: "back-cover", chinese: "封底", english: "Back Cover", title: "封底 Back Cover", order: pages.length, pageType: "back-cover", isBuiltIn: true, isRequired: true };
  return [
    ...pages,
    createBodyBookPage(backCoverDefinition, theme, references, {}, session?.personalization)
  ];
}

async function createBodyBookProject({ files, pageReferenceFiles = new Map(), pagePrompts = {}, visitor, accountId, theme, layoutVersion = getNewBodyBookLayoutVersion(theme), contentKeys, generationKeys, personalization = {} }) {
  const sessionId = randomUUID();
  const now = new Date().toISOString();
  const referenceLimit = getBodyBookReferenceLimit(theme);
  const references = await persistBodyBookReferences(sessionId, files, "reference", referenceLimit);
  const reference = references[0];
  const selectedKeys = ensureBodyBookCoverKey(parseBodyBookPageKeys(contentKeys, theme, layoutVersion), theme, layoutVersion);
  const pageReferences = new Map(await Promise.all(selectedKeys.map(async (key) => {
    const pageFiles = pageReferenceFiles.get(key);
    const pageReferences = pageFiles?.length
      ? await persistBodyBookReferences(sessionId, pageFiles, `page-${key}`, referenceLimit)
      : references;
    return [key, pageReferences];
  })));
  const session = await saveBodyBookSession({
    schemaVersion: 2,
    sessionId,
    experienceType: "body-book",
    themeId: theme.id,
    layoutVersion,
    personalization: normalizeBodyBookPersonalization(personalization, theme),
    ownerAccountId: String(accountId || ""),
    ownerVisitorId: String(visitor?.visitorId || ""),
    stage: "ready",
    status: "idle",
    message: "请选择页面并开始生成。",
    createdAt: now,
    updatedAt: now,
    lastContentUpdatedAt: now,
    completedAt: null,
    savedAt: null,
    reference: references[0] || reference,
    references,
    chargedJobIds: [],
    billingError: "",
    pages: selectedKeys.map((key) => createBodyBookPage(
      getBodyBookPageDefinition(theme, key, layoutVersion),
      theme,
      pageReferences.get(key) || references,
      { prompt: pagePrompts[key], hasCustomPrompt: Boolean(String(pagePrompts[key] || "").trim()) },
      personalization
    ))
  });
  return generateBodyBookPages(session, generationKeys);
}

async function updateBodyBookProjectPages(session, contentKeys) {
  const current = normalizeBodyBookSession(session);
  const theme = getBookTheme(current.themeId) || getBookTheme("body");
  const selectedKeys = ensureBodyBookCoverKey(parseBodyBookPageKeys(contentKeys, theme, current.layoutVersion), theme, current.layoutVersion);
  const selected = new Set(selectedKeys);
  const removed = current.pages.filter((page) => !selected.has(page.key));
  await discardBodyBookPages(removed);
  const byKey = new Map(current.pages.map((page) => [page.key, page]));
  return saveBodyBookSession({
    ...current,
    pages: selectedKeys.map((key) => createBodyBookPage(getBodyBookPageDefinition(theme, key, current.layoutVersion), theme, current.references, byKey.get(key), current.personalization)),
    updatedAt: new Date().toISOString(),
    lastContentUpdatedAt: new Date().toISOString(),
    message: "内容已更新，可继续生成。"
  });
}

async function replaceBodyBookProjectReference(session, file, referenceIndex = null) {
  const current = normalizeBodyBookSession(session);
  const referenceLimit = getBodyBookReferenceLimit(current);
  const references = [...current.references];
  const isAppend = referenceIndex === null || referenceIndex === undefined || referenceIndex === "";
  const index = isAppend ? references.length : Number(referenceIndex);
  if (!Number.isInteger(index) || index < 0 || index > references.length || (!isAppend && index >= references.length)) {
    throw createHttpError(400, "参考图序号无效。"
    );
  }
  if (isAppend && references.length >= referenceLimit) {
    throw createHttpError(400, `最多上传 ${referenceLimit} 张宝宝照片。`);
  }
  const nextReference = await persistBodyBookReference(current.sessionId, file, `reference-${index + 1}-${Date.now()}`);
  if (isAppend) references.push(nextReference);
  else references[index] = nextReference;
  const reference = references[0];
  return saveBodyBookSession({
    ...current,
    reference,
    references,
    pages: current.pages.map((page) => page.isBuiltIn ? page : { ...page, reference, references: [...references] }),
    updatedAt: new Date().toISOString(),
    lastContentUpdatedAt: new Date().toISOString(),
    message: "已更新所有页面的参考图。"
  });
}

async function deleteBodyBookProjectReference(session, referenceIndex) {
  const current = normalizeBodyBookSession(session);
  const references = [...current.references];
  const index = Number(referenceIndex);
  if (!Number.isInteger(index) || index < 0 || index >= references.length) {
    throw createHttpError(400, "参考图序号无效。");
  }
  references.splice(index, 1);
  const reference = references[0] || null;
  return saveBodyBookSession({
    ...current,
    reference,
    references,
    pages: current.pages.map((page) => page.isBuiltIn ? page : { ...page, reference, references: [...references] }),
    updatedAt: new Date().toISOString(),
    lastContentUpdatedAt: new Date().toISOString(),
    message: references.length ? "已更新所有页面的参考图。" : "已删除全部参考图，请重新上传宝宝照片。"
  });
}

async function replaceBodyBookPageReference(session, pageKey, file, referenceIndex = null) {
  const current = normalizeBodyBookSession(session);
  const referenceLimit = getBodyBookReferenceLimit(current);
  const page = current.pages.find((item) => item.key === String(pageKey || "").toLowerCase());
  if (!page) throw createHttpError(404, "找不到该认知书页面。");
  if (page.isBuiltIn) throw createHttpError(409, "项目内置认知页不需要替换参考图。");
  const references = [...normalizeBodyBookReferences(page.references, page.reference)];
  const isAppend = referenceIndex === null || referenceIndex === undefined || referenceIndex === "";
  const index = isAppend ? references.length : Number(referenceIndex);
  if (!Number.isInteger(index) || index < 0 || index > references.length || (!isAppend && index >= references.length)) throw createHttpError(400, "参考图序号无效。");
  if (isAppend && references.length >= referenceLimit) throw createHttpError(400, `每页最多上传 ${referenceLimit} 张宝宝照片。`);
  const nextReference = await persistBodyBookReference(current.sessionId, file, `page-${page.key}-${index + 1}-${Date.now()}`);
  if (isAppend) references.push(nextReference);
  else references[index] = nextReference;
  const reference = references[0];
  return saveBodyBookSession({
    ...current,
    pages: current.pages.map((item) => item.key === page.key ? { ...item, reference, references, referencesCleared: false } : item),
    updatedAt: new Date().toISOString(),
    lastContentUpdatedAt: new Date().toISOString(),
    message: `已更新${page.chinese || page.title}的参考图。`
  });
}

async function deleteBodyBookPageReference(session, pageKey, referenceIndex) {
  const current = normalizeBodyBookSession(session);
  const page = current.pages.find((item) => item.key === String(pageKey || "").toLowerCase());
  if (!page || page.isBuiltIn) throw createHttpError(404, "找不到可编辑的认知书页面。");
  const references = [...normalizeBodyBookReferences(page.references, page.reference)];
  const index = Number(referenceIndex);
  if (!Number.isInteger(index) || index < 0 || index >= references.length) throw createHttpError(400, "参考图序号无效。");
  references.splice(index, 1);
  return saveBodyBookSession({
    ...current,
    pages: current.pages.map((item) => item.key === page.key ? { ...item, reference: references[0], references, referencesCleared: !references.length } : item),
    updatedAt: new Date().toISOString(),
    lastContentUpdatedAt: new Date().toISOString(),
    message: `已更新${page.chinese || page.title}的参考图。`
  });
}

// Pages with cleared references fall back to the project references when
// generating; otherwise their own references (with project fill-in) are used.
function getBodyBookPageGenerationReferences(page, globalReferences, referenceLimit) {
  const pageReferences = page?.referencesCleared ? [] : normalizeBodyBookReferences(page?.references, page?.reference, referenceLimit);
  return pageReferences.length ? pageReferences : globalReferences;
}

// 单页提示词的默认值（封面与普通内页构造方式不同；内置预置页不可编辑，无需处理）。
function buildBodyBookPageDefaultPrompt(page, theme, personalization) {
  return page.key === "cover"
    ? buildBodyBookCoverPrompt(theme, personalization)
    : buildBodyBookPartPrompt(page, page.order, theme, personalization);
}

// 持久化单页提示词：非空值视为用户自定义（hasCustomPrompt=true，模板升级不再覆盖）；
// 空值表示恢复该页默认模板提示词。
async function updateBodyBookPagePrompt(session, pageKey, promptOverride) {
  const current = normalizeBodyBookSession(session);
  const page = current.pages.find((item) => item.key === String(pageKey || "").toLowerCase());
  if (!page || page.isBuiltIn) throw createHttpError(404, "找不到可编辑的认知书页面。");
  if (["queued", "running"].includes(page.status)) throw createHttpError(409, "该页面正在生成，请生成完成后再修改提示词。");
  const requestedPrompt = String(promptOverride || "").trim();
  if (requestedPrompt.length > 6000) throw createHttpError(400, "提示词最多 6000 字。");
  const theme = getBookTheme(current.themeId) || getBookTheme("body");
  const defaultPrompt = buildBodyBookPageDefaultPrompt(page, theme, current.personalization);
  return saveBodyBookSession({
    ...current,
    pages: current.pages.map((item) => item.key === page.key ? { ...item, prompt: requestedPrompt || defaultPrompt, hasCustomPrompt: Boolean(requestedPrompt) } : item),
    updatedAt: new Date().toISOString(),
    lastContentUpdatedAt: new Date().toISOString(),
    message: `已保存${page.chinese || page.title}的提示词。`
  });
}

async function generateBodyBookPages(session, pageKeys, pagePrompts = {}) {
  const current = normalizeBodyBookSession(session);
  const theme = getBookTheme(current.themeId) || getBookTheme("body");
  const requested = new Set(parseBodyBookPageKeys(pageKeys, theme, current.layoutVersion));
  const pages = current.pages.filter((page) => requested.has(page.key) && !page.isBuiltIn && !["queued", "running"].includes(page.status));
  if (!pages.length) return current;
  const globalReferences = normalizeBodyBookReferences(current.references, current.reference, getBodyBookReferenceLimit(theme));
  if (pages.some((page) => !getBodyBookPageGenerationReferences(page, globalReferences, getBodyBookReferenceLimit(theme)).length)) {
    throw createHttpError(409, "存在尚未上传参考图的任务");
  }
  const { provider, providers } = await getBodyBookGenerationConfig();
  const queued = await Promise.all(pages.map(async (page) => {
    const version = Math.max(0, Number(page.version || 0)) + 1;
    const fallbackPrompt = page.key === "cover"
      ? buildBodyBookCoverPrompt(theme, current.personalization)
      : buildBodyBookPartPrompt(page, page.order, theme, current.personalization);
    const requestedPrompt = pagePrompts && typeof pagePrompts === "object" ? pagePrompts[page.key] : "";
    const hasRequestedPrompt = Boolean(String(requestedPrompt || "").trim());
    const prompt = hasRequestedPrompt
      ? normalizeBodyBookPrompt(requestedPrompt, fallbackPrompt)
      : page.hasCustomPrompt
        ? normalizeBodyBookPrompt(page.prompt, fallbackPrompt)
        : fallbackPrompt;
    const slot = {
      key: page.key,
      title: page.title,
      order: page.order,
      version,
      prompt,
      kindergarten: theme.id === "kindergarten",
      bookTitle: theme.englishName,
      bookSubtitle: page.key === "cover" ? theme.title : theme.name
    };
    const entry = await createBodyBookImageJob(current, slot, provider, providers, getBodyBookPageGenerationReferences(page, globalReferences, getBodyBookReferenceLimit(theme)));
    return { key: page.key, version, prompt, hasCustomPrompt: hasRequestedPrompt || page.hasCustomPrompt, jobId: entry.job.jobId, run: entry.run };
  }));
  const byKey = new Map(queued.map((entry) => [entry.key, entry]));
  const chargedJobIds = BODY_BOOK_BILLING_ENABLED
    ? commerceStore.debitBeansForGenerationJobs({
        accountId: current.ownerAccountId,
        jobIds: queued.map((entry) => entry.jobId),
        reason: "body_book_generation"
      }).chargedJobIds
    : [];
  let next;
  try {
    next = await saveBodyBookSession({
    ...current,
    pages: current.pages.map((page) => {
      const entry = byKey.get(page.key);
      return !entry ? page : {
        ...page,
        version: entry.version,
        jobId: entry.jobId,
        status: "queued",
        result: null,
        errorMessage: "",
        prompt: entry.prompt,
        hasCustomPrompt: entry.hasCustomPrompt,
        historyJobIds: [...(page.historyJobIds || []), page.jobId].filter(Boolean)
      };
    }),
    stage: "generating",
    status: "queued",
    message: `正在生成 ${queued.length} 张图片。`,
    chargedJobIds: [...new Set([...(current.chargedJobIds || []), ...chargedJobIds])],
    refundedJobIds: current.refundedJobIds || [],
    billingError: "",
    completedAt: null,
    updatedAt: new Date().toISOString(),
    lastContentUpdatedAt: new Date().toISOString()
    });
  } catch (error) {
    if (chargedJobIds.length) {
      try {
        commerceStore.refundBeansForGenerationJobs({
          accountId: current.ownerAccountId,
          jobIds: chargedJobIds,
          reason: "body_book_generation_submit_refund"
        });
      } catch (refundError) {
        console.error("Failed to refund body book submission charge.", refundError);
      }
    }
    throw error;
  }
  queued.forEach((entry) => entry.run());
  return next;
}

async function discardBodyBookPages(pages) {
  const jobIds = [...new Set((pages || []).flatMap((page) => [page?.jobId, ...(page?.historyJobIds || [])]).filter(isSafeImageJobId))];
  await Promise.all(jobIds.map(async (jobId) => {
    const job = await readImageJob(jobId);
    if (job) await deleteImageJob(job);
  }));
}

async function synchronizeBodyBookSession(session) {
  const sessionId = String(session?.sessionId || "");
  return withBodyBookSessionSyncLock(sessionId, async () => {
    const current = normalizeBodyBookSession((await readBodyBookSession(sessionId)) || session);
    const pages = await Promise.all(current.pages.map(hydrateBodyBookItem));
    const chargedJobIds = new Set(current.chargedJobIds || []);
    const refundedJobIds = new Set(current.refundedJobIds || []);
    const failedJobIds = pages
      .filter((page) => ["failed", "cancelled"].includes(page.status) && chargedJobIds.has(page.jobId) && !refundedJobIds.has(page.jobId))
      .map((page) => page.jobId);
    let billingError = "";
    if (BODY_BOOK_BILLING_ENABLED && failedJobIds.length) {
      try {
        const refund = commerceStore.refundBeansForGenerationJobs({
          accountId: current.ownerAccountId,
          jobIds: failedJobIds,
          reason: "body_book_generation_refund"
        });
        refund.refundedJobIds.forEach((jobId) => refundedJobIds.add(jobId));
      } catch (error) {
        billingError = error.publicMessage || error.message || "豆豆退款失败，请联系客服。";
      }
    }
    const summary = summarizeBodyBookItems(pages);
    const hasSucceededPage = pages.some((page) => page.status === "succeeded" && !page.isBuiltIn);
    let stage = "ready";
    let status = "idle";
    let message = "请选择页面并开始生成。";
    if (summary.pending > 0) {
      stage = "generating";
      status = summary.running > 0 ? "running" : "queued";
      message = `正在生成图片（${summary.succeeded}/${summary.total}）。`;
    } else if (summary.total === 0) {
      message = "请添加至少一个认知书内容。";
    } else if (summary.failed > 0) {
      stage = "partial";
      status = "partial";
      message = "部分图片生成失败，可单张或批量重试。";
    } else if (hasSucceededPage) {
      stage = "ready";
      status = "succeeded";
      message = "图片已保存，可继续编辑或生成更多页面。";
    }
    const now = new Date().toISOString();
    return saveBodyBookSession({
      ...current,
      schemaVersion: 2,
      pages,
      stage,
      status,
      message,
      chargedJobIds: [...chargedJobIds],
      refundedJobIds: [...refundedJobIds],
      billingError,
      savedAt: current.savedAt || (hasSucceededPage ? now : null),
      updatedAt: now,
      completedAt: summary.pending === 0 && hasSucceededPage ? current.completedAt || now : null
    });
  });
}

function normalizeBodyBookSession(session) {
  const theme = getBookTheme(session?.themeId) || getBookTheme("body");
  const layoutVersion = getBodyBookLayoutVersion(theme, session?.layoutVersion);
  const hasProjectPages = Array.isArray(session?.pages);
  const legacyItems = hasProjectPages ? session.pages : [session?.cover, ...(Array.isArray(session?.cards) ? session.cards : [])].filter(Boolean);
  const byKey = new Map(legacyItems.map((item) => [String(item?.key || "").toLowerCase(), item]));
  if (getBaseBookThemeId(theme) === "color") {
    for (const part of theme.parts) {
      const legacyPage = byKey.get(part.key);
      const babyKey = `${part.key}-baby`;
      if (legacyPage && !byKey.has(babyKey)) byKey.set(babyKey, { ...legacyPage, key: babyKey, colorKey: part.key, pageType: "baby" });
    }
  }
  const selectedKeys = getBodyBookSelectablePageDefinitions(theme, layoutVersion)
    .map((page) => page.key)
    .filter((key) => byKey.has(key));
  const reference = session?.reference && typeof session.reference === "object" ? session.reference : {};
  const references = normalizeBodyBookReferences(session?.references, reference, getBodyBookReferenceLimit(theme));
  return {
    schemaVersion: 2,
    sessionId: String(session?.sessionId || ""),
    experienceType: "body-book",
    themeId: theme.id,
    layoutVersion,
    personalization: normalizeBodyBookPersonalization(session?.personalization, theme),
    ownerAccountId: String(session?.ownerAccountId || ""),
    ownerVisitorId: String(session?.ownerVisitorId || ""),
    stage: String(session?.stage || "ready"),
    status: String(session?.status || "idle"),
    message: String(session?.message || "请选择页面并开始生成。"),
    createdAt: session?.createdAt || null,
    updatedAt: session?.updatedAt || null,
    lastContentUpdatedAt: session?.lastContentUpdatedAt || null,
    completedAt: session?.completedAt || null,
    savedAt: session?.savedAt || null,
    share: normalizeBodyBookShare(session?.share),
    reference: references[0] || reference,
    references,
    chargedJobIds: Array.isArray(session?.chargedJobIds) ? session.chargedJobIds.map(String).filter(Boolean) : [],
    refundedJobIds: Array.isArray(session?.refundedJobIds) ? session.refundedJobIds.map(String).filter(Boolean) : [],
    billingError: String(session?.billingError || ""),
    pages: selectedKeys.map((key) => createBodyBookPage(getBodyBookPageDefinition(theme, key, layoutVersion), theme, references, byKey.get(key), session?.personalization))
  };
}

function toPublicBodyBookSession(session, accountId = "") {
  const current = normalizeBodyBookSession(session);
  return {
    projectId: current.sessionId,
    sessionId: current.sessionId,
    experienceType: current.experienceType,
    layoutVersion: current.layoutVersion,
    personalization: current.personalization,
    // Use the project's persisted layout. New body/transport/animal books use
    // paired-preset-v2, while existing projects must continue to expose their
    // original legacy-v1 17 editable pages.
    theme: toPublicBookTheme(getBookTheme(current.themeId) || getBookTheme("body"), current.layoutVersion),
    stage: current.stage,
    status: current.status,
    message: current.message,
    createdAt: current.createdAt,
    updatedAt: current.updatedAt,
    lastContentUpdatedAt: getBodyBookContentUpdatedAt(current),
    completedAt: current.completedAt,
    savedAt: current.savedAt,
    share: toPublicBodyBookShare(current.share),
    originalDownloadAccess: Boolean(accountId) && commerceStore.canDownloadBookOriginal(accountId, current.sessionId),
    originalDownloadAllowance: accountId ? commerceStore.getOriginalDownloadAllowance(accountId) : null,
    billingError: current.billingError,
    chargedCount: Math.max(0, current.chargedJobIds.length - new Set(current.refundedJobIds).size),
    refundedCount: current.refundedJobIds.length,
    mockMode: BODY_BOOK_MOCK_MODE,
    billingEnabled: BODY_BOOK_BILLING_ENABLED,
    referenceUrl: `/api/body-book/projects/${encodeURIComponent(current.sessionId)}/reference`,
    referenceUrls: current.references.map((reference, index) => buildBodyBookReferenceUrl(current.sessionId, index, reference)),
    referenceThumbnailUrls: current.references.map((reference, index) => buildBodyBookReferenceThumbnailUrl(current.sessionId, index, reference)),
    pages: current.pages.map((page) => ({
      ...page,
      result: toPublicPreviewResult(page.result),
      originalDownloadAccess: Boolean(accountId) && commerceStore.canDownloadBookOriginal(accountId, current.sessionId),
      originalDownloadAvailable: Boolean(accountId) && commerceStore.canDownloadBookOriginal(accountId, current.sessionId),
      usesProjectReference: page.references?.every((reference, index) => String(reference?.filename || "") === String(current.references[index]?.filename || "")),
      referenceUrl: `/api/body-book/projects/${encodeURIComponent(current.sessionId)}/pages/${encodeURIComponent(page.key)}/reference`,
      referenceUrls: (page.references || []).map((reference, index) => buildBodyBookReferenceUrl(current.sessionId, index, reference, page.key)),
      referenceThumbnailUrls: (page.references || []).map((reference, index) => buildBodyBookReferenceThumbnailUrl(current.sessionId, index, reference, page.key))
    })),
    printPreviewPages: getBodyBookPrintPages(current),
    summary: summarizeBodyBookItems(current.pages)
  };
}

function normalizeBodyBookShare(share) {
  const token = String(share?.token || "").trim().toLowerCase();
  const enabled = Boolean(share?.enabled) && isSafeBodyBookShareToken(token);
  return {
    token: enabled ? token : "",
    enabled,
    createdAt: enabled && share?.createdAt ? String(share.createdAt) : null,
    referralToken: enabled ? String(share?.referralToken || "").trim() : ""
  };
}

function toPublicBodyBookShare(share) {
  return {
    enabled: Boolean(share?.enabled),
    createdAt: share?.enabled ? share.createdAt || null : null
  };
}

function isSafeBodyBookShareToken(value) {
  return /^[a-f0-9]{32}$/i.test(String(value || ""));
}

function createBodyBookShareToken() {
  return randomUUID().replace(/-/g, "");
}

function normalizeDrawShare(share) {
  const token = String(share?.token || "").trim().toLowerCase();
  const enabled = Boolean(share?.enabled) && isSafeDrawShareToken(token);
  return {
    token: enabled ? token : "",
    enabled,
    createdAt: enabled && share?.createdAt ? String(share.createdAt) : null,
    referralToken: enabled ? String(share?.referralToken || "").trim() : ""
  };
}

function toPublicDrawShare(share) {
  return { enabled: Boolean(share?.enabled), createdAt: share?.enabled ? share.createdAt || null : null };
}

function isSafeDrawShareToken(value) {
  return /^[a-f0-9]{32}$/i.test(String(value || ""));
}

function createDrawShareToken() {
  return randomUUID().replace(/-/g, "");
}

async function findSharedDrawImage(token) {
  const safeToken = String(token || "").trim().toLowerCase();
  if (!isSafeDrawShareToken(safeToken)) throw createHttpError(404, "分享链接已失效或不存在。");
  const job = (await listImageJobs()).find((item) => {
    const share = normalizeDrawShare(item?.share);
    return share.enabled && share.token === safeToken && item.status === "succeeded" && item.visibility === "public";
  });
  if (!job) throw createHttpError(404, "分享链接已失效或不存在。");
  return job;
}

function toPublicSharedDrawImage(job) {
  const share = normalizeDrawShare(job?.share);
  const result = normalizeJobResult(job?.result);
  if (!share.enabled || !result?.previewUrl && !result?.thumbnailUrl) {
    throw createHttpError(404, "分享内容暂时不可访问。");
  }
  const imageUrl = `/api/draw/shares/${encodeURIComponent(share.token)}/preview`;
  const originalUrl = `/api/draw/shares/${encodeURIComponent(share.token)}/image`;
  const userReferences = getSharedDrawUserReferences(job).map((reference, index) => ({
    previewUrl: `/api/draw/shares/${encodeURIComponent(share.token)}/references/${index}/preview`,
    originalUrl: `/api/draw/shares/${encodeURIComponent(share.token)}/references/${index}`,
    thumbnailUrl: String(reference.thumbnailUrl || "")
  }));
  return {
    styleId: String(job?.styleId || ""),
    styleName: String(job?.styleName || "小画"),
    imageUrl,
    originalUrl,
    previewUrl: imageUrl,
    thumbnailUrl: String(result.thumbnailUrl || result.previewUrl || ""),
    references: userReferences,
    makeUrl: share.referralToken ? `/?invite=${encodeURIComponent(share.referralToken)}` : "/"
  };
}

function getSharedDrawUserReferences(job) {
  const references = Array.isArray(job?.originalReferences)
    ? [...job.originalReferences].sort((left, right) => Number(left?.order || 0) - Number(right?.order || 0))
    : [];
  return references.filter((reference) => !/-style-reference\./i.test(String(reference?.name || "")) && String(reference?.url || ""));
}

async function resolveSharedDrawPreviewFile(job, referenceIndex = -1) {
  const safeJobId = String(job?.jobId || "").replace(/[^a-z0-9_-]/gi, "-");
  if (!safeJobId) return "";
  const isReference = referenceIndex >= 0;
  const suffix = isReference ? `-reference-${referenceIndex}` : "";
  const outputPath = path.join(generatedSharePreviewRoot, `${safeJobId}${suffix}.webp`);
  if (await fileExists(outputPath)) return outputPath;

  let sourcePath = "";
  if (isReference) {
    const reference = getSharedDrawUserReferences(job)[referenceIndex];
    if (!reference) return "";
    sourcePath = getJobReferenceFilePath(job.jobId, reference.url);
  } else {
    sourcePath = await resolveJobImageFile(job);
  }
  if (!sourcePath || !(await fileExists(sourcePath))) return "";

  const sharp = await loadSharpModule();
  if (!sharp) return "";
  try {
    const transformed = await sharp(sourcePath, { animated: false })
      .rotate()
      .resize({ width: PUBLIC_PREVIEW_MAX_EDGE, height: PUBLIC_PREVIEW_MAX_EDGE, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 86 })
      .toBuffer();
    await mkdir(generatedSharePreviewRoot, { recursive: true });
    await writeFile(outputPath, transformed);
    return outputPath;
  } catch (error) {
    console.warn("Share preview generation skipped.", error?.message || error);
    return "";
  }
}

async function findSharedBodyBookSession(token) {
  const safeToken = String(token || "").trim().toLowerCase();
  if (!isSafeBodyBookShareToken(safeToken)) throw createHttpError(404, "分享链接已失效或不存在。");
  const sessions = await listBodyBookSessions();
  const session = sessions.find((item) => {
    const share = normalizeBodyBookShare(item?.share);
    return share.enabled && share.token === safeToken;
  });
  if (!session) throw createHttpError(404, "分享链接已失效或不存在。");
  return session;
}

async function findBodyBookProjectIdForJob(jobId) {
  const safeJobId = String(jobId || "");
  if (!safeJobId) return "";
  const session = (await listBodyBookSessions()).find((item) =>
    normalizeBodyBookSession(item).pages.some((page) => String(page.jobId || "") === safeJobId)
  );
  return String(session?.sessionId || "");
}

function toPublicSharedBodyBook(session) {
  const current = normalizeBodyBookSession(session);
  const theme = getBookTheme(current.themeId) || getBookTheme("body");
  const share = normalizeBodyBookShare(current.share);
  if (!share.enabled) throw createHttpError(404, "分享链接已失效或不存在。");
  const succeededBabyKeys = new Set(current.pages
    .filter((page) => !page.isBuiltIn && page.status === "succeeded" && page.result?.imageUrl)
    .map((page) => String(page.key || "").toLowerCase()));
  const pages = getBodyBookPrintPages(current)
    .filter((page) => {
      if (page.isBuiltIn) {
        if (page.pageType === "back-cover") return Boolean(page.result?.thumbnailUrl || page.result?.previewUrl);
        const conceptKey = String(page.conceptKey || page.colorKey || "").trim().toLowerCase();
        return Boolean(conceptKey) && succeededBabyKeys.has(`${conceptKey}-baby`);
      }
      return page.status === "succeeded" && page.result?.imageUrl;
    })
    .map((page) => ({
      key: page.key,
      title: page.title,
      chinese: page.chinese,
      english: page.english,
      order: page.order,
      isBuiltIn: Boolean(page.isBuiltIn),
      thumbnailUrl: page.result?.thumbnailUrl || page.result?.previewUrl || "",
      previewUrl: page.result?.previewUrl || page.result?.thumbnailUrl || ""
    }));
  if (!pages.length) throw createHttpError(404, "分享内容暂时不可访问。");
  return {
    title: theme.title || theme.name,
    themeName: theme.name,
    englishName: theme.englishName,
    pageCount: pages.length,
    pages,
    makeUrl: share.referralToken
      ? `/book?invite=${encodeURIComponent(share.referralToken)}&share=${encodeURIComponent(share.token)}`
      : "/book"
  };
}

function buildBodyBookReferenceUrl(sessionId, referenceIndex, reference, pageKey = "") {
  const base = pageKey
    ? `/api/body-book/projects/${encodeURIComponent(sessionId)}/pages/${encodeURIComponent(pageKey)}/reference/${referenceIndex}`
    : `/api/body-book/projects/${encodeURIComponent(sessionId)}/reference/${referenceIndex}`;
  return `${base}?v=${encodeURIComponent(String(reference?.filename || referenceIndex))}`;
}

function buildBodyBookReferenceThumbnailUrl(sessionId, referenceIndex, reference, pageKey = "") {
  const base = pageKey
    ? `/api/body-book/projects/${encodeURIComponent(sessionId)}/pages/${encodeURIComponent(pageKey)}/reference/${referenceIndex}/thumbnail`
    : `/api/body-book/projects/${encodeURIComponent(sessionId)}/reference/${referenceIndex}/thumbnail`;
  return `${base}?v=${encodeURIComponent(String(reference?.filename || referenceIndex))}`;
}

function getBodyBookContentUpdatedAt(session) {
  const current = normalizeBodyBookSession(session);
  // `updatedAt` is a technical persistence timestamp: it also changes while
  // job statuses are synchronized in the background.  The library must only
  // show a time caused by creating, editing, or regenerating book content.
  return current.lastContentUpdatedAt || current.savedAt || current.createdAt || null;
}

function toPublicBodyBookLibraryItem(session) {
  const current = normalizeBodyBookSession(session);
  const theme = getBookTheme(current.themeId) || getBookTheme("body");
  const thumbnailPage = current.pages.find((page) => page.key === "cover" && page.status === "succeeded" && page.result?.imageUrl)
    || current.pages.find((page) => page.status === "succeeded" && !page.isBuiltIn && page.result?.imageUrl)
    || current.pages.find((page) => page.status === "succeeded" && page.result?.imageUrl)
    || null;
  return {
    projectId: current.sessionId,
    sessionId: current.sessionId,
    savedAt: current.savedAt || null,
    updatedAt: getBodyBookContentUpdatedAt(current),
    theme: toPublicBookTheme(theme, current.layoutVersion),
    title: theme.name,
    thumbnail: thumbnailPage?.result?.thumbnailUrl || thumbnailPage?.result?.previewUrl || thumbnailPage?.result?.imageUrl || "",
    pages: current.pages,
    mockMode: BODY_BOOK_MOCK_MODE
  };
}

async function deleteBodyBookSession(session) {
  const current = normalizeBodyBookSession(session);
  if (!isSafeImageJobId(current.sessionId)) throw createHttpError(409, "认知书工程标识无效。");
  await discardBodyBookPages(current.pages);
  await rm(getBodyBookSessionPath(current.sessionId), { force: true });
  await rm(path.join(bodyBookSessionRoot, current.sessionId), { recursive: true, force: true });
}

async function synchronizeBodyBookSessionByJobId(jobId) {
  if (!isSafeImageJobId(jobId)) return null;
  const sessions = await listBodyBookSessions();
  const session = sessions.find((item) => item.pages?.some((page) => page.jobId === jobId));
  return session ? synchronizeBodyBookSession(session) : null;
}

async function prepareImageJobStorage() {
  await mkdir(imageJobRoot, { recursive: true });
  await mkdir(drawCardSessionRoot, { recursive: true });
  await mkdir(bodyBookSessionRoot, { recursive: true });
  await mkdir(bodyBookShowcaseRoot, { recursive: true });
  await mkdir(visitSessionRoot, { recursive: true });
  await mkdir(tempReferenceRoot, { recursive: true });
  await mkdir(visitorStateRoot, { recursive: true });
  await mkdir(adminSessionRoot, { recursive: true });
  await mkdir(generatedImageRoot, { recursive: true });
  await mkdir(generatedPreviewRoot, { recursive: true });
  await mkdir(generatedThumbnailRoot, { recursive: true });
  await mkdir(jobReferenceRoot, { recursive: true });
  await mkdir(jobReferenceThumbnailRoot, { recursive: true });

  const entries = await readdir(imageJobRoot, { withFileTypes: true });
  await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map(async (entry) => {
        const job = await readImageJob(entry.name.replace(/\.json$/, ""));
        if (!job || !["queued", "running"].includes(job.status)) return;
        await saveImageJob({
          ...job,
          status: "queued",
          message: "服务重启，任务已恢复排队。",
          updatedAt: new Date().toISOString(),
          completedAt: null
        });
        queuedImageJobIds.add(job.jobId);
      })
  );
}

async function createTemporaryReference(file, ownerVisitorId = "") {
  const referenceId = randomUUID();
  const dir = path.join(tempReferenceRoot, referenceId);
  const extension = extensionForMime(file.mimetype);
  const filename = `reference.${extension}`;
  const metadata = {
    referenceId,
    name: file.originalname || `reference.${extension}`,
    mimeType: file.mimetype,
    size: Number(file.size || file.buffer?.length || 0),
    filename,
    ownerVisitorId: String(ownerVisitorId || ""),
    createdAt: new Date().toISOString()
  };

  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, filename), file.buffer);
  await writeFile(path.join(dir, "metadata.json"), `${JSON.stringify(metadata, null, 2)}\n`, "utf-8");

  return metadata;
}

async function collectReferenceFiles(uploadedFiles, referenceIds) {
  if (!referenceIds.length) return uploadedFiles;
  const temporaryFiles = await Promise.all(referenceIds.map(readTemporaryReference));
  return [...temporaryFiles, ...uploadedFiles];
}

function parseReferenceIds(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.map(String).map((item) => item.trim()).filter(Boolean);
  }

  const text = String(value).trim();
  if (!text) return [];

  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed.map(String).map((item) => item.trim()).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  return text
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

async function readTemporaryReference(referenceId) {
  if (!isSafeReferenceId(referenceId)) {
    const error = new Error("Reference not found");
    error.status = 400;
    error.publicMessage = "Reference image is missing or expired.";
    throw error;
  }

  const dir = path.join(tempReferenceRoot, String(referenceId));
  const metadataPath = path.join(dir, "metadata.json");
  let metadata;

  try {
    metadata = JSON.parse(await readFile(metadataPath, "utf-8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      const nextError = new Error("Reference not found");
      nextError.status = 400;
      nextError.publicMessage = "Reference image is missing or expired.";
      throw nextError;
    }
    throw error;
  }

  const buffer = await readFile(path.join(dir, metadata.filename));
  return {
    originalname: metadata.name,
    mimetype: metadata.mimeType,
    size: metadata.size,
    buffer
  };
}

async function deleteTemporaryReferences(referenceIds) {
  if (!referenceIds?.length) return;
  await Promise.all(referenceIds.map((referenceId) => deleteTemporaryReference(referenceId)));
}

async function deleteTemporaryReference(referenceId) {
  if (!isSafeReferenceId(referenceId)) return;
  await rm(path.join(tempReferenceRoot, String(referenceId)), { recursive: true, force: true });
}

function runImageJob(runArgs) {
  const jobId = String(runArgs?.jobId || "");
  if (!jobId) return Promise.resolve();
  queuedImageJobRuns.set(jobId, runArgs);
  queuedImageJobIds.add(jobId);
  scheduleImageQueuePump();
  return Promise.resolve();
}

function getBodyBookShowcaseManifestPath() {
  return path.join(bodyBookShowcaseRoot, "current.json");
}

async function readBodyBookShowcaseManifest() {
  try {
    return JSON.parse(await readFile(getBodyBookShowcaseManifestPath(), "utf-8"));
  } catch {
    return null;
  }
}

function getBodyBookShowcasePreviewUrl(job, page) {
  const candidates = [job?.result?.previewUrl, job?.result?.thumbnailUrl, page?.src];
  return candidates.map((value) => String(value || "")).find((value) => value && !value.startsWith("/generated-images/")) || "";
}

function getBodyBookShowcaseBackCoverPage(themeId, order = 999) {
  const theme = getBookTheme(themeId) || getBookTheme("body");
  const definition = getBodyBookPageDefinitions(theme, getNewBodyBookLayoutVersion(theme)).find((page) => page.pageType === "back-cover");
  const result = getBuiltInPresetBookPageResult(definition || { key: "back-cover", pageType: "back-cover" }, theme);
  return {
    key: "back-cover",
    title: "封底 Back Cover",
    order,
    type: "preset",
    pageType: "back-cover",
    src: result.thumbnailUrl,
    status: "succeeded",
    jobId: ""
  };
}

async function getBodyBookShowcasePayload() {
  const manifest = await readBodyBookShowcaseManifest();
  if (!manifest?.batchId || !Array.isArray(manifest?.themes)) return { batch: null, themes: [] };
  const jobs = await Promise.all(manifest.themes.flatMap((theme) => theme.pages || []).filter((page) => page.jobId).map((page) => readImageJob(page.jobId)));
  const jobById = new Map(jobs.filter(Boolean).map((job) => [job.jobId, job]));
  const counts = { succeeded: 0, failed: 0, remaining: 0, running: 0, total: 0 };
  const themes = manifest.themes.map((theme) => {
    const manifestPages = Array.isArray(theme.pages) ? theme.pages : [];
    const pages = manifestPages.some((page) => page?.key === "back-cover")
      ? manifestPages
      : [...manifestPages, getBodyBookShowcaseBackCoverPage(theme.themeId, manifestPages.length)];
    return {
      ...theme,
      pages: pages.map((page) => {
      const job = page.jobId ? jobById.get(page.jobId) : null;
      if (job) {
        counts.total += 1;
        if (job.status === "succeeded") counts.succeeded += 1;
        else if (job.status === "failed" || job.status === "cancelled") counts.failed += 1;
        else {
          counts.remaining += 1;
          if (job.status === "running") counts.running += 1;
        }
      }
      return {
        ...page,
        status: job?.status || page.status || "succeeded",
        // Showcase pages are always served from a WebP preview/thumbnail.
        // Never expose the private full-resolution original in the book preview.
        src: getBodyBookShowcasePreviewUrl(job, page),
        jobId: page.jobId || ""
      };
      })
    };
  });
  return { batch: { batchId: manifest.batchId, childName: manifest.childName, ...counts }, themes };
}

async function createBodyBookShowcaseBatch(file, { childName = "乐乐" } = {}) {
  await cancelCurrentBodyBookShowcaseBatch();
  const batchId = randomUUID();
  const now = new Date().toISOString();
  const manifest = { batchId, childName, createdAt: now, status: "creating", themes: [] };
  await mkdir(bodyBookShowcaseRoot, { recursive: true });
  await writeFile(getBodyBookShowcaseManifestPath(), `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
  const { provider, providers } = await getBodyBookGenerationConfig();
  for (const theme of BOOK_THEME_DEFINITIONS) {
    // Reference storage and image-job access both require a UUID-shaped
    // session id.  The showcase batch and theme remain on the manifest/job
    // metadata, so the virtual session itself can use an opaque UUID.
    const sessionId = randomUUID();
    const references = await persistBodyBookReferences(sessionId, [file], BODY_BOOK_SHOWCASE_REFERENCE_FILENAME, getBodyBookReferenceLimit(theme));
    const layoutVersion = getNewBodyBookLayoutVersion(theme);
    const definitions = getBodyBookPageDefinitions(theme, layoutVersion);
    const session = {
      sessionId,
      themeId: theme.id,
      layoutVersion,
      personalization: theme.id === "kindergarten" ? { childName } : {},
      ownerAccountId: "",
      ownerVisitorId: "",
      references,
      reference: references[0],
      stage: "showcase_generating",
      status: "queued",
      message: "正在生成主题效果样书。",
      createdAt: now,
      updatedAt: now,
      pages: definitions
        .filter((definition) => !definition.isBuiltIn)
        .map((definition) => createBodyBookPage(definition, theme, references, {}, theme.id === "kindergarten" ? { childName } : {}))
    };
    await saveBodyBookSession(session);
    const themeEntry = { themeId: theme.id, name: theme.name, title: theme.title, pages: [] };
    for (const definition of definitions) {
      if (definition.isBuiltIn) {
        const result = getBuiltInPresetBookPageResult(definition, theme);
        themeEntry.pages.push({ key: definition.key, title: definition.title, order: definition.order, type: "preset", src: result.previewUrl || result.thumbnailUrl, status: "succeeded", jobId: "" });
        continue;
      }
      const prompt = definition.key === "cover"
        ? buildBodyBookCoverPrompt(theme, session.personalization)
        : buildBodyBookPartPrompt(definition, definition.order, theme, session.personalization);
      const entry = await createBodyBookImageJob(session, {
        key: definition.key,
        title: definition.title,
        order: definition.order,
        version: 1,
        prompt,
        kindergarten: theme.id === "kindergarten",
        bookTitle: theme.englishName,
        bookSubtitle: theme.name
      }, provider, providers, references);
      const job = await readImageJob(entry.job.jobId);
      await saveImageJob({
        ...job,
        ownerAdmin: true,
        visibility: "admin",
        showcase: { batchId, themeId: theme.id, themeName: theme.name, pageKey: definition.key, pageTitle: definition.title, pageOrder: definition.order, retryCount: 0 }
      });
      themeEntry.pages.push({ key: definition.key, title: definition.title, order: definition.order, type: definition.key === "cover" ? "cover" : "baby", src: "", status: "queued", jobId: entry.job.jobId });
      entry.run();
    }
    manifest.themes.push(themeEntry);
    await writeFile(getBodyBookShowcaseManifestPath(), `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
  }
  manifest.status = "queued";
  await writeFile(getBodyBookShowcaseManifestPath(), `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
  scheduleImageQueuePump();
  return getBodyBookShowcasePayload();
}

async function cancelCurrentBodyBookShowcaseBatch() {
  const manifest = await readBodyBookShowcaseManifest();
  if (!manifest?.batchId || !Array.isArray(manifest.themes)) return;
  const jobIds = manifest.themes
    .flatMap((theme) => theme?.pages || [])
    .map((page) => String(page?.jobId || ""))
    .filter(isSafeImageJobId);
  await Promise.all(jobIds.map(async (jobId) => {
    queuedImageJobIds.delete(jobId);
    queuedImageJobRuns.delete(jobId);
    activeImageJobs.get(jobId)?.abortController?.abort();
    const job = await readImageJob(jobId);
    if (!job || !["queued", "running"].includes(job.status)) return;
    await saveImageJob({
      ...job,
      status: "cancelled",
      message: "样书批次已被新的重建任务替换。",
      updatedAt: new Date().toISOString(),
      completedAt: new Date().toISOString()
    });
  }));
}

function scheduleImageQueuePump() {
  if (imageQueuePumpScheduled) return;
  imageQueuePumpScheduled = true;
  queueMicrotask(() => {
    imageQueuePumpScheduled = false;
    void pumpImageQueue();
  });
}

async function pumpImageQueue() {
  // 单泵互斥：同一时刻只允许一个泵在推进队列，避免多个泵并发取到
  // 同一个任务导致重复启动。每次推进最多补足到并发上限。
  if (imageQueuePumpRunning) return;
  imageQueuePumpRunning = true;
  try {
    // 最多同时运行 IMAGE_JOB_CONCURRENCY 个任务，其余留在队列中等待。
    // 每个任务完成后都会再次触发 pump，接住运行期间新提交的任务。
    while (activeImageJobRunCount < IMAGE_JOB_CONCURRENCY) {
      const next = await takeNextQueuedImageJob();
      if (!next) return;
      queuedImageJobIds.delete(next.jobId);
      queuedImageJobRuns.delete(next.jobId);
      activeImageJobs.set(next.jobId, { queued: true });
      activeImageJobRunCount += 1;
      armImageJobWatchdog(next.jobId);
      const runner = next.kind === "body-book-mock"
        ? runBodyBookMockJob(next)
        : executeImageJob(next);
      Promise.resolve(runner)
        .catch((error) => failQueuedImageJob(next.jobId, error))
        .finally(() => {
          activeImageJobRunCount = Math.max(0, activeImageJobRunCount - 1);
          activeImageJobs.delete(next.jobId);
          clearImageJobWatchdog(next.jobId);
          scheduleImageQueuePump();
        });
    }
  } finally {
    imageQueuePumpRunning = false;
    if (queuedImageJobIds.size && activeImageJobRunCount < IMAGE_JOB_CONCURRENCY) scheduleImageQueuePump();
  }
}

function armImageJobWatchdog(jobId) {
  clearImageJobWatchdog(jobId);
  const timer = setTimeout(() => {
    imageJobWatchdogTimers.delete(jobId);
    void watchdogFailRunningImageJob(jobId);
  }, IMAGE_JOB_TIMEOUT_MS);
  imageJobWatchdogTimers.set(jobId, timer);
}

function clearImageJobWatchdog(jobId) {
  const timer = imageJobWatchdogTimers.get(jobId);
  if (!timer) return;
  clearTimeout(timer);
  imageJobWatchdogTimers.delete(jobId);
}

async function watchdogFailRunningImageJob(jobId) {
  const active = activeImageJobs.get(jobId);
  if (active?.abortController) {
    // 执行中的任务：中止底层调用，让 executeImageJob 的 catch 负责
    // 落库失败状态并触发会话同步（含失败退款）。
    active.watchdogReason = "生成超时，已自动终止。你可以重新提交一次。";
    active.abortController.abort();
    return;
  }
  const job = await readImageJob(jobId);
  if (!job || !["queued", "running"].includes(job.status)) return;
  await saveImageJob({
    ...job,
    status: "failed",
    message: "生成超时，已自动终止。你可以重新提交一次。",
    result: null,
    telemetry: {
      ...(job.telemetry || {}),
      finalError: "generation timeout",
      totalJobMs: IMAGE_JOB_TIMEOUT_MS
    },
    updatedAt: new Date().toISOString(),
    completedAt: new Date().toISOString()
  });
  await synchronizeDrawCardSessionByJobId(jobId);
  await synchronizeBodyBookSessionByJobId(jobId);
}

// 服务重启后，磁盘上可能残留未完成的 running/queued 任务（内存队列已清空），
// 这些任务永远不会再被推进，需要统一标记失败并触发退款。
async function watchdogStaleRunningJobs() {
  const jobs = await listImageJobs();
  const staleBeforeMs = Date.now() - IMAGE_JOB_TIMEOUT_MS;
  const staleJobs = jobs.filter((job) => {
    if (!["queued", "running"].includes(job.status)) return false;
    const lastAtMs = new Date(String(job.updatedAt || job.createdAt || "")).getTime();
    return Number.isFinite(lastAtMs) && lastAtMs > 0 && lastAtMs < staleBeforeMs;
  });
  await Promise.all(staleJobs.map(async (job) => {
    await saveImageJob({
      ...job,
      status: "failed",
      message: "服务重启导致任务中断，已自动终止。你可以重新提交一次。",
      result: null,
      telemetry: {
        ...(job.telemetry || {}),
        finalError: "server restart interrupted job",
        totalJobMs: IMAGE_JOB_TIMEOUT_MS
      },
      updatedAt: new Date().toISOString(),
      completedAt: new Date().toISOString()
    });
    await synchronizeDrawCardSessionByJobId(job.jobId);
    await synchronizeBodyBookSessionByJobId(job.jobId);
  }));
  if (staleJobs.length) {
    console.log(`Marked ${staleJobs.length} stale image job(s) as failed after restart.`);
  }
}

function recordImageJobDuration(experienceType, ms) {
  const key = String(experienceType || "draw-card");
  const samples = imageJobDurationSamples.get(key) || [];
  samples.push(Math.max(1000, Number(ms) || 0));
  if (samples.length > 20) samples.shift();
  imageJobDurationSamples.set(key, samples);
}

function estimateImageWaitSeconds(experienceType) {
  const key = String(experienceType || "draw-card");
  const samples = imageJobDurationSamples.get(key) || [];
  if (!samples.length) return null;
  const sorted = [...samples].sort((left, right) => left - right);
  const median = sorted[Math.floor(sorted.length / 2)];
  return Math.min(180, Math.max(10, Math.round(median / 1000)));
}

// 基于持久化的最近 10 个已完成抽卡任务的实际耗时预估等待时间（中位数），
// 结果缓存 60 秒，避免每次轮询都扫描全部任务文件。
const recentJobsWaitEstimateState = { value: null, expiresAt: 0, pending: null };

async function estimateDrawCardWaitSecondsFromRecentJobs() {
  const now = Date.now();
  if (recentJobsWaitEstimateState.expiresAt > now) {
    return recentJobsWaitEstimateState.value;
  }
  if (!recentJobsWaitEstimateState.pending) {
    recentJobsWaitEstimateState.pending = listImageJobs()
      .then((jobs) => {
        const durations = jobs
          .filter((job) =>
            job?.status === "succeeded" &&
            normalizePublicExperienceType(job.experienceType) === "draw-card" &&
            Number(job.durationSeconds) > 0
          )
          .sort((left, right) =>
            String(right.completedAt || right.updatedAt || "").localeCompare(String(left.completedAt || left.updatedAt || ""))
          )
          .slice(0, 10)
          .map((job) => Math.round(Number(job.durationSeconds)))
          .sort((left, right) => left - right);
        const value = durations.length
          ? Math.min(600, Math.max(10, durations[Math.floor(durations.length / 2)]))
          : null;
        recentJobsWaitEstimateState.value = value;
        recentJobsWaitEstimateState.expiresAt = Date.now() + 60 * 1000;
        return value;
      })
      .catch((error) => {
        console.error("Failed to estimate draw-card wait seconds from recent jobs:", error);
        return null;
      })
      .finally(() => {
        recentJobsWaitEstimateState.pending = null;
      });
  }
  return recentJobsWaitEstimateState.pending;
}

async function takeNextQueuedImageJob() {
  const pending = [];
  for (const jobId of queuedImageJobIds) {
    const job = await readImageJob(jobId);
    if (!job || job.status !== "queued") {
      queuedImageJobIds.delete(jobId);
      queuedImageJobRuns.delete(jobId);
      continue;
    }
    pending.push(job);
  }
  if (!pending.length) return null;
  pending.sort((left, right) => {
    const leftPriority = left.showcase?.batchId ? 1 : 0;
    const rightPriority = right.showcase?.batchId ? 1 : 0;
    if (leftPriority !== rightPriority) return leftPriority - rightPriority;
    return String(left.createdAt || "").localeCompare(String(right.createdAt || ""));
  });
  const job = pending[0];
  const inMemoryRun = queuedImageJobRuns.get(job.jobId);
  if (inMemoryRun) return inMemoryRun;
  try {
    return await buildPersistedImageJobRun(job);
  } catch (error) {
    queuedImageJobIds.delete(job.jobId);
    await failQueuedImageJob(job.jobId, error);
    return takeNextQueuedImageJob();
  }
}

async function failQueuedImageJob(jobId, error) {
  activeImageJobs.delete(jobId);
  const job = await readImageJob(jobId);
  if (!job || job.status === "cancelled") return;
  const retryCount = Math.max(0, Number(job.showcase?.retryCount || 0));
  if (job.showcase?.batchId && retryCount < 1) {
    await saveImageJob({
      ...job,
      status: "queued",
      message: "任务准备失败，正在自动重试（第 1 次）。",
      showcase: { ...job.showcase, retryCount: retryCount + 1 },
      updatedAt: new Date().toISOString(),
      completedAt: null
    });
    queuedImageJobIds.add(jobId);
    return;
  }
  await saveImageJob({
    ...job,
    status: "failed",
    message: error?.publicMessage || error?.message || "任务准备失败。",
    updatedAt: new Date().toISOString(),
    completedAt: new Date().toISOString()
  });
}

async function buildPersistedImageJobRun(job) {
  if (job.mode === "mock" && job.experienceType === "body-book") {
    return {
      jobId: job.jobId,
      kind: "body-book-mock",
      sessionId: String(job.telemetry?.sessionId || ""),
      slot: {
        key: job.styleId,
        title: job.styleName,
        order: Number(job.telemetry?.order || 0),
        kindergarten: getBaseBookThemeId((await readBodyBookSession(String(job.telemetry?.sessionId || "")))?.themeId) === "kindergarten"
      }
    };
  }
  const clientPlatform = normalizeClientPlatform(job?.clientPlatform || job?.telemetry?.clientPlatform || "web");
  const providers = getImageProviders(clientPlatform);
  const settings = await readAppSettings();
  const provider = resolveImageProvider(job?.provider?.id, providers, settings);
  if (!provider) throw new Error(`任务 ${job.jobId} 的生图供应商不可用。`);
  const providerChain = clientPlatform === "miniprogram"
    ? [provider].concat(providers.filter((item) => item.id !== provider.id))
    : getProviderFallbackChain(provider.id, providers, settings);
  const references = await readPersistedImageJobReferences(job);
  return {
    jobId: job.jobId,
    body: { size: job.size || "1024x1024", quality: "medium", output_format: "png", background: "opaque", moderation: "auto" },
    files: references,
    outputFormat: "png",
    prompt: job.prompt,
    provider,
    providers: providerChain,
    telemetry: job.telemetry || null
  };
}

async function readPersistedImageJobReferences(job) {
  const references = Array.isArray(job?.originalReferences) ? [...job.originalReferences].sort((left, right) => Number(left.order || 0) - Number(right.order || 0)) : [];
  return Promise.all(references.map(async (reference) => {
    const filePath = getJobReferenceFilePath(job.jobId, reference.url);
    const buffer = await readFile(filePath);
    return { originalname: reference.name || path.basename(filePath), mimetype: reference.mimeType || mimeForExtension(path.extname(filePath)) || "image/png", size: buffer.length, buffer };
  }));
}

async function executeImageJob({ jobId, body, files, outputFormat, prompt, provider, providers, telemetry = null }) {
  let job = await readImageJob(jobId);
  if (!job || job.status === "cancelled") {
    activeImageJobs.delete(jobId);
    return;
  }
  const abortController = new AbortController();
  activeImageJobs.set(jobId, { abortController });
  const jobRunStartedAtMs = nowMs();
  const clientPlatform = normalizeClientPlatform(telemetry?.clientPlatform || job?.clientPlatform || job?.telemetry?.clientPlatform || "web");

  logDrawCardTelemetry("job_started", {
    traceId: telemetry?.traceId || "",
    sessionId: telemetry?.sessionId || "",
    clientPlatform,
    visitorId: telemetry?.visitorId || "",
    jobId,
    styleId: telemetry?.styleId || "",
    styleName: telemetry?.styleName || "",
    order: normalizeTelemetryNumber(telemetry?.order),
    referenceCount: Array.isArray(files) ? files.length : 0,
    mode: Array.isArray(files) && files.length ? "edit" : "generation",
    providerId: provider?.id || "",
    providerModel: provider?.model || "",
    requestedProviderIdRaw: String(telemetry?.requestedProviderIdRaw || "")
  });

  job = await saveImageJob({
    ...job,
    status: "running",
    message: "正在生成图片。",
    telemetry: {
      ...(job.telemetry || {}),
      traceId: telemetry?.traceId || job.telemetry?.traceId || "",
      sessionId: telemetry?.sessionId || job.telemetry?.sessionId || "",
      clientPlatform,
      styleId: telemetry?.styleId || job.telemetry?.styleId || "",
      styleName: telemetry?.styleName || job.telemetry?.styleName || "",
      order: normalizeTelemetryNumber(telemetry?.order ?? job.telemetry?.order),
      requestedProviderIdRaw: String(telemetry?.requestedProviderIdRaw || job.telemetry?.requestedProviderIdRaw || ""),
      requestedProvider: job.telemetry?.requestedProvider || toTelemetryProvider(provider),
      providerChain: job.telemetry?.providerChain?.length ? job.telemetry.providerChain : toTelemetryProviderList(providers),
      attempts: job.telemetry?.attempts || [],
      finalProvider: job.telemetry?.finalProvider || null,
      finalError: "",
      providerCallMs: null,
      persistResultMs: null,
      totalJobMs: null
    },
    updatedAt: new Date().toISOString()
  });

  try {
    const providerCallStartedAtMs = nowMs();
    const execution = await executeImageJobWithFailover({
      body,
      files,
      outputFormat,
      prompt,
      provider,
      providers,
      signal: abortController.signal,
      telemetry,
      onProviderAttemptStart: () => {
        // 每次切换到下一个供应商时刷新任务看门狗，让每个兜底供应商都
        // 拥有独立的超时窗口，避免被第一个供应商消耗掉的总预算误终止。
        clearImageJobWatchdog(jobId);
        armImageJobWatchdog(jobId);
      },
      isRetryableAbort: () => Boolean(activeImageJobs.get(jobId)?.watchdogReason)
    });
    const providerCallMs = elapsedMs(providerCallStartedAtMs);
    const result = execution.result;
    const latestJob = await readImageJob(jobId);
    if (!latestJob || latestJob.status === "cancelled") return;
    const persistResultStartedAtMs = nowMs();
    const persistedResult = await persistImageJobResult(jobId, result, outputFormat, {
      generateDrawCardPreview: String(latestJob?.experienceType || "") === "draw-card"
    });
    const publicResult = await applyKindergartenBookTypesetting(latestJob, persistedResult);
    const persistResultMs = elapsedMs(persistResultStartedAtMs);
    await saveImageJob({
      ...latestJob,
      status: "succeeded",
      message: "生成完成。",
      result: {
        ...publicResult,
        provider: execution.provider
      },
      provider: execution.provider,
      telemetry: {
        ...(latestJob.telemetry || {}),
        traceId: telemetry?.traceId || latestJob.telemetry?.traceId || "",
        sessionId: telemetry?.sessionId || latestJob.telemetry?.sessionId || "",
        clientPlatform,
        styleId: telemetry?.styleId || latestJob.telemetry?.styleId || "",
        styleName: telemetry?.styleName || latestJob.telemetry?.styleName || "",
        order: normalizeTelemetryNumber(telemetry?.order ?? latestJob.telemetry?.order),
        requestedProviderIdRaw: String(telemetry?.requestedProviderIdRaw || latestJob.telemetry?.requestedProviderIdRaw || ""),
        requestedProvider: latestJob.telemetry?.requestedProvider || toTelemetryProvider(provider),
        providerChain: latestJob.telemetry?.providerChain?.length ? latestJob.telemetry.providerChain : toTelemetryProviderList(providers),
        attempts: toTelemetryProviderAttempts(execution.attempts),
        finalProvider: toTelemetryProvider(execution.provider),
        finalError: "",
        providerCallMs,
        persistResultMs,
        totalJobMs: elapsedMs(jobRunStartedAtMs)
      },
      updatedAt: new Date().toISOString(),
      completedAt: new Date().toISOString()
    });
    logDrawCardTelemetry("job_succeeded", {
      traceId: telemetry?.traceId || "",
      sessionId: telemetry?.sessionId || "",
      clientPlatform,
      visitorId: telemetry?.visitorId || "",
      jobId,
      styleId: telemetry?.styleId || "",
      styleName: telemetry?.styleName || "",
      order: normalizeTelemetryNumber(telemetry?.order),
      providerId: execution.provider?.id || provider?.id || "",
      providerModel: execution.provider?.model || provider?.model || "",
      requestedProviderIdRaw: String(telemetry?.requestedProviderIdRaw || ""),
      attemptCount: Array.isArray(execution.attempts) ? execution.attempts.length : 0,
      providerCallMs,
      persistResultMs,
      totalJobMs: elapsedMs(jobRunStartedAtMs)
    });
    recordImageJobDuration(String(job.experienceType || "draw-card"), elapsedMs(jobRunStartedAtMs));
    await synchronizeDrawCardSessionByJobId(jobId);
    await synchronizeBodyBookSessionByJobId(jobId);
  } catch (error) {
    const latestJob = await readImageJob(jobId);
    if (!latestJob || latestJob.status === "cancelled") return;
    const showcaseRetries = Math.max(0, Number(latestJob.showcase?.retryCount || 0));
    if (latestJob.showcase?.batchId && error.name !== "AbortError" && showcaseRetries < 1) {
      await saveImageJob({
        ...latestJob,
        status: "queued",
        message: "生成失败，正在自动重试（第 1 次）。",
        showcase: { ...latestJob.showcase, retryCount: showcaseRetries + 1 },
        result: null,
        updatedAt: new Date().toISOString(),
        completedAt: null
      });
      queuedImageJobIds.add(jobId);
      return;
    }
    const watchdogReason = activeImageJobs.get(jobId)?.watchdogReason || "";
    await saveImageJob({
      ...latestJob,
      status: "failed",
      message: error.name === "AbortError" ? (watchdogReason || "任务已停止。") : error.publicMessage || error.message || "生图失败，请稍后再试。",
      result: null,
      telemetry: {
        ...(latestJob.telemetry || {}),
        traceId: telemetry?.traceId || latestJob.telemetry?.traceId || "",
        sessionId: telemetry?.sessionId || latestJob.telemetry?.sessionId || "",
        clientPlatform,
        styleId: telemetry?.styleId || latestJob.telemetry?.styleId || "",
        styleName: telemetry?.styleName || latestJob.telemetry?.styleName || "",
        order: normalizeTelemetryNumber(telemetry?.order ?? latestJob.telemetry?.order),
        requestedProviderIdRaw: String(telemetry?.requestedProviderIdRaw || latestJob.telemetry?.requestedProviderIdRaw || ""),
        requestedProvider: latestJob.telemetry?.requestedProvider || toTelemetryProvider(provider),
        providerChain: latestJob.telemetry?.providerChain?.length ? latestJob.telemetry.providerChain : toTelemetryProviderList(providers),
        attempts: toTelemetryProviderAttempts(error.imageProviderAttempts || latestJob.telemetry?.attempts),
        finalProvider: null,
        finalError: normalizeTelemetryText(error.message || error.publicMessage || "unknown error", 180),
        providerCallMs: latestJob.telemetry?.providerCallMs ?? null,
        persistResultMs: latestJob.telemetry?.persistResultMs ?? null,
        totalJobMs: elapsedMs(jobRunStartedAtMs)
      },
      updatedAt: new Date().toISOString(),
      completedAt: new Date().toISOString()
    });
    logDrawCardTelemetry("job_failed", {
      traceId: telemetry?.traceId || "",
      sessionId: telemetry?.sessionId || "",
      clientPlatform,
      visitorId: telemetry?.visitorId || "",
      jobId,
      styleId: telemetry?.styleId || "",
      styleName: telemetry?.styleName || "",
      order: normalizeTelemetryNumber(telemetry?.order),
      providerId: provider?.id || "",
      providerModel: provider?.model || "",
      requestedProviderIdRaw: String(telemetry?.requestedProviderIdRaw || ""),
      attemptCount: Array.isArray(error.imageProviderAttempts) ? error.imageProviderAttempts.length : 0,
      totalJobMs: elapsedMs(jobRunStartedAtMs),
      message: error.message || error.publicMessage || "unknown error"
    });
    await synchronizeDrawCardSessionByJobId(jobId);
    await synchronizeBodyBookSessionByJobId(jobId);
  } finally {
    activeImageJobs.delete(jobId);
  }
}

function isMerchantLogoJobType(job) {
  const experienceType = String(job?.experienceType || "");
  return experienceType === "draw-card" || experienceType === "fridge-magnet";
}

async function resolveJobMerchantLogoBuffer(job) {
  try {
    if (!isMerchantLogoJobType(job)) return null;
    const visitorId = String(job?.ownerVisitorId || "");
    if (!isSafeVisitorId(visitorId)) return null;
    const visitor = await readVisitorState(visitorId);
    const storeOwner = getActiveVisitorStoreOwner(visitor);
    const accountId = String(storeOwner?.storeOwnerAccountId || "");
    if (!accountId || !isSafeAccountId(accountId)) return null;
    const settings = (await readMerchantSettingsMap())[accountId];
    if (settings?.logoEnabled !== true) return null;
    const logoPath = path.join(merchantLogoPublicRoot, `${accountId}.png`);
    if (!(await fileExists(logoPath))) return null;
    return await readFile(logoPath);
  } catch (error) {
    console.warn("Merchant logo lookup skipped.", error?.message || error);
    return null;
  }
}

async function applyMerchantLogoToOriginal(jobId, bytes, mimeType) {
  if (!bytes?.length) return bytes;
  try {
    const job = await readImageJob(jobId);
    if (!job) return bytes;
    const logoBuffer = await resolveJobMerchantLogoBuffer(job);
    if (!logoBuffer) return bytes;
    const sharp = await loadSharpModule();
    if (!sharp) return bytes;
    const metadata = await sharp(bytes, { animated: false }).metadata();
    const orientation = Number(metadata?.orientation || 1);
    const swapDimensions = orientation >= 5 && orientation <= 8;
    const sourceWidth = Number(metadata?.width || 0);
    const sourceHeight = Number(metadata?.height || 0);
    const width = swapDimensions ? sourceHeight : sourceWidth;
    const height = swapDimensions ? sourceWidth : sourceHeight;
    if (!width || !height) return bytes;
    const margin = Math.max(16, Math.round(Math.min(width, height) * 0.025));
    const maxLogoWidth = Math.max(48, Math.round(width * 0.22));
    const maxLogoHeight = Math.max(24, Math.round(height * 0.06));
    const resizedLogo = await sharp(logoBuffer, { animated: false })
      .resize({ width: maxLogoWidth, height: maxLogoHeight, fit: "inside", withoutEnlargement: true })
      .png()
      .toBuffer({ resolveWithObject: true });
    const logoWidth = Number(resizedLogo.info?.width || 0);
    const logoHeight = Number(resizedLogo.info?.height || 0);
    if (!logoWidth || !logoHeight) return bytes;
    const left = Math.max(0, width - logoWidth - margin);
    const top = Math.max(0, height - logoHeight - margin);
    const pipeline = sharp(bytes, { animated: false })
      .rotate()
      .composite([{ input: resizedLogo.data, left, top }]);
    if (mimeType === "image/png") {
      pipeline.png();
    } else if (mimeType === "image/webp") {
      pipeline.webp({ quality: 90 });
    } else {
      pipeline.jpeg({ quality: 92 });
    }
    return await pipeline.toBuffer();
  } catch (error) {
    console.warn(`Merchant logo composite skipped for job ${jobId}.`, error?.message || error);
    return bytes;
  }
}

function createBatchQrOverlay(width, height, { url, text = BATCH_QR_TEXT } = {}) {
  const safeWidth = Math.max(1, Math.round(width || 1024));
  const safeHeight = Math.max(1, Math.round(height || 1024));
  const minSide = Math.min(safeWidth, safeHeight);
  // 二维码边长按短边的 17% 取整（1024 短边时为 175），白边收紧并整体更贴近左上角，减少对画面的遮挡。
  const qrSize = Math.max(72, Math.round(minSide * 0.171));
  const padding = Math.max(6, Math.round(qrSize * 0.07));
  const plateWidth = qrSize + padding * 2;
  const margin = Math.max(10, Math.round(minSide * 0.015));
  const labelFontSize = Math.max(
    12,
    Math.min(
      Math.round(qrSize * 0.11),
      Math.floor((plateWidth - padding * 2) / Math.max(1, PUBLIC_PREVIEW_WATERMARK_LABEL.advanceEm))
    )
  );
  const labelHeight = Math.round(labelFontSize * 1.35);
  const gap = Math.max(4, Math.round(qrSize * 0.1));
  const plateHeight = padding + qrSize + gap + labelHeight + Math.round(padding * 0.6);
  const left = margin;
  const top = margin;
  const labelScale = labelFontSize / PUBLIC_PREVIEW_WATERMARK_LABEL.unitsPerEm;
  const labelX = left + padding;
  const labelY = top + padding + qrSize + gap + labelFontSize;
  const safeText = String(text || "").replace(/[<>&"]/g, "");
  return Buffer.from(`<svg width="${safeWidth}" height="${safeHeight}" viewBox="0 0 ${safeWidth} ${safeHeight}" xmlns="http://www.w3.org/2000/svg">
  <title>${safeText}</title>
  <rect x="${left}" y="${top}" width="${plateWidth}" height="${plateHeight}" rx="${Math.round(plateWidth * 0.06)}" fill="#ffffff" fill-opacity="0.96" stroke="#e5e7eb" stroke-width="2"/>
  ${renderPublicPreviewQr({
    url,
    x: left + padding,
    y: top + padding,
    size: qrSize,
    quiet: Math.round(qrSize * 0.08)
  })}
  <path d="${PUBLIC_PREVIEW_WATERMARK_LABEL.path}" transform="translate(${labelX} ${labelY}) scale(${labelScale} ${-labelScale})" fill="#0b0b0d"/>
</svg>`);
}

async function applyBatchQrToOriginal(jobId, bytes, mimeType) {
  if (!bytes?.length) return { bytes, applied: false };
  try {
    const job = await readImageJob(jobId);
    const options = job?.batchOptions || {};
    const qrUrl = String(options.qrUrl || "").trim();
    if (!options.qrEnabled || !qrUrl) return { bytes, applied: false };
    const sharp = await loadSharpModule();
    if (!sharp) return { bytes, applied: false };
    const metadata = await sharp(bytes, { animated: false }).metadata();
    const orientation = Number(metadata?.orientation || 1);
    const swapDimensions = orientation >= 5 && orientation <= 8;
    const sourceWidth = Number(metadata?.width || 0);
    const sourceHeight = Number(metadata?.height || 0);
    const width = swapDimensions ? sourceHeight : sourceWidth;
    const height = swapDimensions ? sourceWidth : sourceHeight;
    if (!width || !height) return { bytes, applied: false };
    const overlay = createBatchQrOverlay(width, height, {
      url: qrUrl,
      text: options.qrText || BATCH_QR_TEXT
    });
    const pipeline = sharp(bytes, { animated: false })
      .rotate()
      .composite([{ input: overlay, top: 0, left: 0 }]);
    if (mimeType === "image/png") {
      pipeline.png();
    } else if (mimeType === "image/webp") {
      pipeline.webp({ quality: 90 });
    } else {
      pipeline.jpeg({ quality: 92 });
    }
    return { bytes: await pipeline.toBuffer(), applied: true };
  } catch (error) {
    console.warn(`Batch QR composite skipped for job ${jobId}.`, error?.message || error);
    return { bytes, applied: false };
  }
}

async function persistImageJobResult(jobId, result, outputFormat, options = {}) {
  if (!result.imageDataUrl) return persistRemoteImageJobResult(jobId, result, outputFormat, options);

  const match = result.imageDataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,(.+)$/);
  if (!match) return persistRemoteImageJobResult(jobId, result, outputFormat, options);

  const extension = extensionForMime(match[1] || `image/${outputFormat}`);
  const filename = `${jobId}.${extension}`;
  const bytes = Buffer.from(match[2], "base64");
  await mkdir(generatedImageRoot, { recursive: true });
  const originalPath = path.join(generatedImageRoot, filename);
  // 先把批量二维码写入原图，再用最终字节生成预览/缩略图；商户 Logo 仍只写入无水印原图。
  const qrResult = await applyBatchQrToOriginal(jobId, bytes, match[1]);
  const finalBytes = qrResult?.bytes || bytes;
  await writeFile(originalPath, finalBytes);
  const preview = await createPublicPreview(jobId, finalBytes, { plain: Boolean(qrResult?.applied) });
  const cardPreview = options?.generateDrawCardPreview
    ? await createPublicPreview(jobId, finalBytes, { variant: "card" })
    : null;
  const thumbnail = await createGeneratedImageThumbnail(jobId, finalBytes);
  const logoedBytes = await applyMerchantLogoToOriginal(jobId, finalBytes, match[1]);
  if (logoedBytes !== finalBytes) await writeFile(originalPath, logoedBytes);

  return {
    ...result,
    imageDataUrl: "",
    imageUrl: `/generated-images/${filename}`,
    mimeType: match[1],
    previewUrl: preview?.url || thumbnail?.url || "",
    cardPreviewUrl: cardPreview?.url || "",
    previewWidth: preview?.width || null,
    previewHeight: preview?.height || null,
    thumbnailUrl: thumbnail?.url || "",
    thumbnailWidth: thumbnail?.width || null,
    thumbnailHeight: thumbnail?.height || null
  };
}

async function persistRemoteImageJobResult(jobId, result, outputFormat, options = {}) {
  if (!result.imageUrl || !/^https?:\/\//i.test(result.imageUrl)) return result;

  const response = await fetch(result.imageUrl);
  if (!response.ok) return result;

  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim() || result.mimeType || `image/${outputFormat}`;
  if (!["image/jpeg", "image/png", "image/webp"].includes(contentType)) return result;

  const extension = extensionForMime(contentType);
  const filename = `${jobId}.${extension}`;
  const bytes = Buffer.from(await response.arrayBuffer());
  await mkdir(generatedImageRoot, { recursive: true });
  const originalPath = path.join(generatedImageRoot, filename);
  // 先把批量二维码写入原图，再用最终字节生成预览/缩略图；商户 Logo 仍只写入无水印原图。
  const qrResult = await applyBatchQrToOriginal(jobId, bytes, contentType);
  const finalBytes = qrResult?.bytes || bytes;
  await writeFile(originalPath, finalBytes);
  const preview = await createPublicPreview(jobId, finalBytes, { plain: Boolean(qrResult?.applied) });
  const cardPreview = options?.generateDrawCardPreview
    ? await createPublicPreview(jobId, finalBytes, { variant: "card" })
    : null;
  const thumbnail = await createGeneratedImageThumbnail(jobId, finalBytes);
  const logoedBytes = await applyMerchantLogoToOriginal(jobId, finalBytes, contentType);
  if (logoedBytes !== finalBytes) await writeFile(originalPath, logoedBytes);

  return {
    ...result,
    imageDataUrl: "",
    imageUrl: `/generated-images/${filename}`,
    mimeType: contentType,
    originalImageUrl: result.imageUrl,
    previewUrl: preview?.url || thumbnail?.url || "",
    cardPreviewUrl: cardPreview?.url || "",
    previewWidth: preview?.width || null,
    previewHeight: preview?.height || null,
    thumbnailUrl: thumbnail?.url || "",
    thumbnailWidth: thumbnail?.width || null,
    thumbnailHeight: thumbnail?.height || null
  };
}

async function applyKindergartenBookTypesetting(job, result) {
  if (String(job?.experienceType || "") !== "body-book" || !result?.imageUrl) return result;
  const sessionId = String(job?.telemetry?.sessionId || "");
  const session = sessionId ? await readBodyBookSession(sessionId) : null;
  const current = session ? normalizeBodyBookSession(session) : null;
  if (!current || current.themeId !== "kindergarten") return result;
  const page = current.pages.find((item) => item.key === String(job?.styleId || ""));
  if (!page) return result;

  const sourceFilename = path.basename(String(result.imageUrl || ""));
  const sourcePath = path.join(generatedImageRoot, sourceFilename);
  if (!sourceFilename || path.dirname(sourcePath) !== generatedImageRoot || !existsSync(sourcePath)) return result;

  try {
    const sharp = await loadSharpModule();
    if (!sharp) return result;
    const source = await readFile(sourcePath);
    const metadata = await sharp(source, { animated: false }).metadata();
    const width = Number(metadata.width || 1024) || 1024;
    const height = Number(metadata.height || 1024) || 1024;
    const overlay = createKindergartenBookTextOverlay({ page, childName: current.personalization?.childName || "", width, height });
    const rendered = await sharp(source, { animated: false }).rotate().composite([{ input: overlay, top: 0, left: 0 }]).png().toBuffer();
    const filename = `${job.jobId}.png`;
    await writeFile(path.join(generatedImageRoot, filename), rendered);
    const preview = await createPublicPreview(job.jobId, rendered);
    const thumbnail = await createGeneratedImageThumbnail(job.jobId, rendered);
    return {
      ...result,
      imageDataUrl: "",
      imageUrl: `/generated-images/${filename}`,
      mimeType: "image/png",
      previewUrl: preview?.url || thumbnail?.url || "",
      previewWidth: preview?.width || null,
      previewHeight: preview?.height || null,
      thumbnailUrl: thumbnail?.url || "",
      thumbnailWidth: thumbnail?.width || null,
      thumbnailHeight: thumbnail?.height || null,
      typeset: "kindergarten-story-v1"
    };
  } catch (error) {
    console.warn("Kindergarten story typesetting skipped.", error?.message || error);
    return result;
  }
}

function createKindergartenBookTextOverlay({ page, childName, width, height }) {
  const safeWidth = Math.max(1, Math.round(width || 1024));
  const safeHeight = Math.max(1, Math.round(height || 1024));
  const isCover = page?.key === "cover";
  const title = isCover ? `${String(childName || "小朋友")}去幼儿园啦` : String(page?.chinese || "我的入园第一天");
  const english = isCover ? "My First Day at Kindergarten" : String(page?.englishCopy || page?.english || "My First Day");
  const story = isCover ? "第一天，勇敢出发！" : String(page?.story || page?.copy || "");
  const titleSize = Math.round(safeWidth * (isCover ? 0.065 : 0.052));
  const bodySize = Math.round(safeWidth * 0.032);
  const englishSize = Math.round(safeWidth * 0.025);
  // Keep all server-rendered story text inside the same 15% crop-safe area
  // required from the image model, so print trimming cannot cut the wording.
  const padding = Math.round(safeWidth * 0.15);
  const panelHeight = Math.round(safeHeight * (isCover ? 0.22 : 0.19));
  const panelY = safeHeight - panelHeight - Math.round(safeHeight * 0.15);
  const titleLines = wrapKindergartenOverlayText(title, Math.max(10, Math.floor((safeWidth - padding * 2) / titleSize * 1.75)));
  const storyLines = wrapKindergartenOverlayText(story, Math.max(12, Math.floor((safeWidth - padding * 2) / bodySize * 1.55)));
  const titleY = panelY + Math.round(panelHeight * 0.29);
  const englishY = titleY + titleLines.length * Math.round(titleSize * 1.08) + Math.round(englishSize * 1.3);
  const storyY = englishY + Math.round(englishSize * 1.8);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${safeWidth}" height="${safeHeight}" viewBox="0 0 ${safeWidth} ${safeHeight}">
  <rect x="${padding}" y="${panelY}" width="${safeWidth - padding * 2}" height="${panelHeight}" rx="${Math.round(safeWidth * 0.025)}" fill="#fffaf0" fill-opacity="0.93" stroke="#e2b787" stroke-width="${Math.max(2, Math.round(safeWidth * 0.003))}"/>
  <text x="${padding}" y="${titleY}" fill="#3c2a23" font-family="Microsoft YaHei, Noto Sans CJK SC, PingFang SC, sans-serif" font-size="${titleSize}" font-weight="700">${kindergartenOverlayTspans(titleLines, titleSize * 1.08, padding)}</text>
  <text x="${padding}" y="${englishY}" fill="#8a5c44" font-family="Arial, sans-serif" font-size="${englishSize}" font-weight="700" letter-spacing="0.6">${escapeKindergartenOverlayText(english)}</text>
  <text x="${padding}" y="${storyY}" fill="#5a4539" font-family="Microsoft YaHei, Noto Sans CJK SC, PingFang SC, sans-serif" font-size="${bodySize}">${kindergartenOverlayTspans(storyLines, bodySize * 1.35, padding)}</text>
  </svg>`;
}

function wrapKindergartenOverlayText(value, lineLength) {
  const characters = Array.from(String(value || ""));
  const lines = [];
  for (let index = 0; index < characters.length; index += lineLength) lines.push(characters.slice(index, index + lineLength).join(""));
  return lines.length ? lines.slice(0, 2) : [""];
}

function kindergartenOverlayTspans(lines, lineHeight, x) {
  return (lines || []).map((line, index) => index === 0
    ? escapeKindergartenOverlayText(line)
    : `<tspan x="${Math.round(x || 0)}" dy="${Math.round(lineHeight)}">${escapeKindergartenOverlayText(line)}</tspan>`).join("");
}

function escapeKindergartenOverlayText(value) {
  return String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function sleepMs(durationMs) {
  return new Promise((resolve) => setTimeout(resolve, durationMs));
}

async function readProcStatCpu() {
  const text = await readFile("/proc/stat", "utf-8");
  const line = text.split("\n").find((entry) => entry.startsWith("cpu "));
  if (!line) return null;
  const parts = line.trim().split(/\s+/).slice(1).map(Number);
  if (parts.length < 4 || parts.some((part) => !Number.isFinite(part))) return null;
  const idle = parts[3] + (Number.isFinite(parts[4]) ? parts[4] : 0);
  const total = parts.reduce((sum, part) => sum + part, 0);
  return { idle, total };
}

async function sampleCpuUsage() {
  if (os.platform() !== "linux") return null;
  try {
    const before = await readProcStatCpu();
    if (!before) return null;
    await sleepMs(250);
    const after = await readProcStatCpu();
    if (!after) return null;
    const idleDelta = Math.max(0, after.idle - before.idle);
    const totalDelta = Math.max(0, after.total - before.total);
    if (totalDelta <= 0) return null;
    const percent = Math.round(((totalDelta - idleDelta) / totalDelta) * 1000) / 10;
    return { percent: Math.min(100, Math.max(0, percent)) };
  } catch {
    return null;
  }
}

async function readDiskUsage(dirPath) {
  try {
    const info = await statfs(dirPath);
    if (!info || !Number.isFinite(info.blocks) || !Number.isFinite(info.bsize)) return null;
    const totalBytes = info.blocks * info.bsize;
    const freeBytes = (Number.isFinite(info.bavail) ? info.bavail : info.bfree) * info.bsize;
    const usedBytes = Math.max(0, (info.blocks - info.bfree) * info.bsize);
    return {
      path: path.relative(rootDir, dirPath).replace(/\\/g, "/") || ".",
      totalBytes,
      freeBytes,
      usedBytes,
      percent: totalBytes ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0
    };
  } catch {
    return null;
  }
}

function readNetworkCounters() {
  if (os.platform() !== "linux") return null;
  try {
    const text = readFileSync("/proc/net/dev", "utf-8");
    let rx = 0;
    let tx = 0;
    for (const line of text.split("\n")) {
      const match = line.match(/^\s*([^:\s]+):\s*(\d+)\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+(\d+)/);
      if (!match) continue;
      if (match[1] === "lo") continue;
      rx += Number(match[2]) || 0;
      tx += Number(match[3]) || 0;
    }
    return { rx, tx };
  } catch {
    return null;
  }
}

function normalizeStylePublicationTags(value) {
  const raw = Array.isArray(value) ? value : String(value || "").split(/[,，\s]+/);
  const tags = [...new Set(raw.map((item) => String(item || "").trim()).filter(Boolean))];
  if (tags.some((tag) => !STYLE_PUBLICATION_TAGS.includes(tag))) {
    throw createHttpError(400, "发布标签只能选择：推荐、儿童、宠物、旅行、日常、幽默。" );
  }
  return tags;
}

// 读取某条发布在指定标签下的排序号；未设置时返回 null。
function getStylePublicationSort(publication, tag) {
  const value = Number(publication?.sortOrders?.[tag]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

// 归一化每条发布的每标签排序：丢弃不属于该发布标签的排序项，并把每个标签内的排序压缩为连续的 1..N。
// 未设置排序的成员（例如新加入的标签）按创建时间追加到该标签末尾，即“默认排最后”。
function normalizeStylePublicationSortOrders(publications) {
  const next = publications.map((publication) => ({ ...publication }));
  for (const publication of next) {
    const tags = Array.isArray(publication.tags) ? publication.tags : [];
    const sortOrders = publication.sortOrders && typeof publication.sortOrders === "object" ? { ...publication.sortOrders } : {};
    for (const tag of Object.keys(sortOrders)) {
      if (!tags.includes(tag)) delete sortOrders[tag];
    }
    publication.sortOrders = sortOrders;
  }
  for (const tag of STYLE_PUBLICATION_TAGS) {
    const members = next.filter((publication) => Array.isArray(publication.tags) && publication.tags.includes(tag));
    const ranked = members
      .filter((publication) => getStylePublicationSort(publication, tag) !== null)
      .sort((a, b) => getStylePublicationSort(a, tag) - getStylePublicationSort(b, tag));
    const unranked = members
      .filter((publication) => getStylePublicationSort(publication, tag) === null)
      .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
    const seen = new Set();
    let position = 1;
    for (const publication of ranked) {
      if (seen.has(publication.publicationId)) continue;
      seen.add(publication.publicationId);
      publication.sortOrders[tag] = position++;
    }
    for (const publication of unranked) {
      if (seen.has(publication.publicationId)) continue;
      seen.add(publication.publicationId);
      publication.sortOrders[tag] = position++;
    }
  }
  return next;
}

// 把某条发布移到指定标签的第 position 位；大于当前总数视为移到最后，区间内的其他图顺延/前移补位。
function setStylePublicationSort(publications, publicationId, tagName, rawPosition) {
  if (!STYLE_PUBLICATION_TAGS.includes(tagName)) {
    throw createHttpError(400, "排序标签无效。" );
  }
  const target = Number(rawPosition);
  if (!Number.isFinite(target) || target < 1) {
    throw createHttpError(400, "排序号必须是不小于 1 的整数。" );
  }
  const index = publications.findIndex((item) => item.publicationId === publicationId);
  if (index === -1) return normalizeStylePublicationSortOrders(publications);
  const publication = publications[index];
  if (!Array.isArray(publication.tags) || !publication.tags.includes(tagName)) {
    throw createHttpError(400, "该风格发布不属于此标签，无法设置排序。" );
  }
  const members = publications
    .map((item, i) => ({ item, i }))
    .filter(({ item }) => Array.isArray(item.tags) && item.tags.includes(tagName));
  const maxRank = members.length;
  const currentRank = getStylePublicationSort(publication, tagName) ?? maxRank;
  const nextRank = Math.min(Math.max(Math.round(target), 1), maxRank);
  if (currentRank === nextRank) return normalizeStylePublicationSortOrders(publications);
  const rest = members
    .filter(({ item }) => item.publicationId !== publicationId)
    .sort((a, b) => (getStylePublicationSort(a.item, tagName) ?? Number.MAX_SAFE_INTEGER) - (getStylePublicationSort(b.item, tagName) ?? Number.MAX_SAFE_INTEGER));
  const ordered = [];
  let rank = 1;
  for (const { item } of rest) {
    if (rank === nextRank) ordered.push({ item: publication, rank: rank++ });
    ordered.push({ item, rank: rank++ });
  }
  if (ordered.length === rest.length) ordered.push({ item: publication, rank: rank++ });
  for (const entry of ordered) {
    if (!entry.item.sortOrders || typeof entry.item.sortOrders !== "object") entry.item.sortOrders = {};
    entry.item.sortOrders[tagName] = entry.rank;
  }
  return normalizeStylePublicationSortOrders(publications);
}

function getStylePublicationId(effectImageUrl) {
  return createHash("sha256").update(String(effectImageUrl || "").trim()).digest("hex").slice(0, 32);
}

function toPublicStylePublication(publication) {
  return {
    publicationId: String(publication.publicationId || ""),
    styleId: String(publication.styleId || ""),
    styleName: String(publication.styleName || ""),
    tags: normalizeTags(publication.tags),
    effectImageUrl: String(publication.effectImageUrl || ""),
    effectGridImageUrl: String(publication.effectGridImageUrl || publication.effectImageUrl || ""),
    effectGridWidth: Number(publication.effectGridWidth) || null,
    effectGridHeight: Number(publication.effectGridHeight) || null,
    referenceImageUrl: String(publication.referenceImageUrl || ""),
    createdAt: publication.createdAt || null,
    updatedAt: publication.updatedAt || null
  };
}

function toAdminStylePublication(publication) {
  return {
    ...toPublicStylePublication(publication),
    jobId: String(publication.jobId || ""),
    prompt: String(publication.prompt || ""),
    sourceEffectImageUrl: String(publication.sourceEffectImageUrl || ""),
    sourceReferenceImageUrl: String(publication.sourceReferenceImageUrl || ""),
    sortOrders: publication.sortOrders && typeof publication.sortOrders === "object" ? { ...publication.sortOrders } : {}
  };
}

async function readStylePublications() {
  try {
    const raw = await readFile(stylePublicationDataPath, "utf-8");
    // 兼容早期误写入文件末尾的字面量 "\\n"，正常保存时仍只使用真实换行。
    const normalized = raw.replace(/\\n\s*$/, "\n");
    const parsed = JSON.parse(normalized);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function saveStylePublications(publications) {
  await mkdir(path.dirname(stylePublicationDataPath), { recursive: true });
  await writeFile(stylePublicationDataPath, `${JSON.stringify(publications, null, 2)}\n`);
  return publications;
}

async function listStylePublications() {
  return (await readStylePublications()).filter((item) => item && item.publicationId && item.effectImageUrl);
}

async function createStylePublicationFromJob(job, tags, style) {
  const sourceEffectFile = await resolveJobImageFile(job);
  if (!sourceEffectFile) throw createHttpError(404, "任务生成图不存在，无法发布。" );
  const references = Array.isArray(job.originalReferences)
    ? [...job.originalReferences].sort((left, right) => Number(left?.order || 0) - Number(right?.order || 0))
    : [];
  const userReference = references[references.length - 1];
  const sourceReferenceFile = userReference ? getJobReferenceFilePath(job.jobId, userReference.url) : "";
  if (!sourceReferenceFile || !(await fileExists(sourceReferenceFile))) {
    throw createHttpError(400, "当前任务没有可发布的用户原参考图。" );
  }

  const publicationId = getStylePublicationId(String(job.result?.imageUrl || ""));
  const publicationDir = path.join(stylePublicationRoot, publicationId);
  const effectSourceBytes = await readFile(sourceEffectFile);
  const referenceSourceBytes = await readFile(sourceReferenceFile);
  const effectThumbnail = await createImageThumbnail({
    buffer: effectSourceBytes,
    outputRoot: publicationDir,
    outputName: "effect",
    urlPrefix: `/style-publications/${publicationId}`,
    maxEdge: PUBLIC_PREVIEW_MAX_EDGE
  });
  const effectGridThumbnail = await createImageThumbnail({
    buffer: effectSourceBytes,
    outputRoot: publicationDir,
    outputName: "effect-small",
    urlPrefix: `/style-publications/${publicationId}`,
    maxEdge: STYLE_GRID_PREVIEW_MAX_EDGE
  });
  const referenceThumbnail = await createImageThumbnail({
    buffer: referenceSourceBytes,
    outputRoot: publicationDir,
    outputName: "reference",
    urlPrefix: `/style-publications/${publicationId}`,
    maxEdge: REFERENCE_THUMBNAIL_MAX_EDGE
  });
  if (!effectThumbnail || !referenceThumbnail) {
    throw createHttpError(500, "压缩发布图片失败，请检查图片处理依赖。" );
  }

  const now = new Date().toISOString();
  const publication = {
    publicationId,
    jobId: String(job.jobId || ""),
    styleId: String(style?.id || ""),
    styleName: formatStyleName(style),
    prompt: String(job.prompt || ""),
    tags: normalizeStylePublicationTags(tags),
    effectImageUrl: effectThumbnail.url,
    effectGridImageUrl: (effectGridThumbnail && effectGridThumbnail.url) ? effectGridThumbnail.url : effectThumbnail.url,
    effectGridWidth: effectGridThumbnail?.width || null,
    effectGridHeight: effectGridThumbnail?.height || null,
    referenceImageUrl: referenceThumbnail.url,
    sourceEffectImageUrl: String(job.result?.imageUrl || ""),
    sourceReferenceImageUrl: String(userReference.url || ""),
    createdAt: now,
    updatedAt: now
  };
  const publications = await listStylePublications();
  const existingIndex = publications.findIndex((item) => item.publicationId === publicationId);
  if (existingIndex >= 0) {
    publication.createdAt = publications[existingIndex].createdAt || now;
    publication.sortOrders = { ...(publications[existingIndex].sortOrders || {}) };
    publications[existingIndex] = publication;
  } else {
    publication.sortOrders = {};
    publications.push(publication);
  }
  // 归一化排序：保留已有标签的排序，新标签默认排到末尾（当前最大排序 +1），移除的标签删除排序并补位。
  const normalized = normalizeStylePublicationSortOrders(publications);
  await saveStylePublications(normalized);
  return normalized.find((item) => item.publicationId === publicationId) || publication;
}

async function readImageJob(jobId) {
  if (!isSafeImageJobId(jobId)) return null;
  try {
    return JSON.parse(await readFile(getImageJobPath(jobId), "utf-8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// 任务记录页轮询频繁，全量读盘几千个 JSON 太慢，用内存缓存兜住，
// 只在 saveImageJob / 删除任务时失效。
let imageJobsCache = null;
let imageJobsCacheEpoch = 0;

function invalidateImageJobsCache() {
  imageJobsCache = null;
  imageJobsCacheEpoch += 1;
}

// 任务列表解析"发起用户"只需要账户身份信息，不需要订单统计。
// listAdminAccounts 在 12 万账户下要 4 秒以上且为同步查询，
// 会阻塞整个事件循环，因此这里改用轻量查询并延长 TTL。
const ADMIN_ACCOUNT_IDENTITIES_CACHE_TTL_MS = 5 * 60 * 1000;
let adminAccountIdentitiesCache = null;

function listAccountIdentitiesCached() {
  const now = Date.now();
  if (
    adminAccountIdentitiesCache &&
    now - adminAccountIdentitiesCache.cachedAt < ADMIN_ACCOUNT_IDENTITIES_CACHE_TTL_MS
  ) {
    return adminAccountIdentitiesCache.value;
  }
  const value = commerceStore.listAccountIdentities();
  adminAccountIdentitiesCache = { value, cachedAt: now };
  return value;
}

async function listImageJobs() {
  const epochAtStart = imageJobsCacheEpoch;
  if (imageJobsCache) return imageJobsCache;
  await mkdir(imageJobRoot, { recursive: true });
  const entries = await readdir(imageJobRoot, { withFileTypes: true });
  const jobs = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => readImageJob(entry.name.replace(/\.json$/, "")))
  );
  const filteredJobs = jobs.filter(Boolean);
  // 读盘耗时数秒，期间若有任务写入/删除（缓存被失效过），
  // 本次 readdir 快照很可能已错过新文件，绝不能入缓存，否则新任务会"消失"。
  if (imageJobsCacheEpoch === epochAtStart && !imageJobsCache) {
    imageJobsCache = filteredJobs;
  }
  return filteredJobs;
}

// A registration upgrades the current browser-guest row in place, so its
// wallet and body books already keep the same account ID. Older image-job
// files did not persist ownerAccountId, however; stamp them during upgrade so
// the browser visitor ID can no longer expose them after an account switch.
async function migrateGuestAssetsToRegisteredAccount({ accountId, visitorId }) {
  const safeAccountId = String(accountId || "");
  const safeVisitorId = String(visitorId || "");
  if (!safeAccountId || !safeVisitorId) return;
  const jobs = await listImageJobs();
  const legacyGuestJobs = jobs.filter((job) =>
    job.visibility === "public" &&
    String(job.ownerVisitorId || "") === safeVisitorId &&
    !String(job.ownerAccountId || "")
  );
  await Promise.all(legacyGuestJobs.map((job) => saveImageJob({ ...job, ownerAccountId: safeAccountId })));

  const sessions = await listDrawCardSessions();
  const legacyGuestSessions = sessions.filter((session) =>
    String(session.ownerVisitorId || "") === safeVisitorId &&
    !String(session.ownerAccountId || "")
  );
  await Promise.all(legacyGuestSessions.map((session) => saveDrawCardSession({ ...session, ownerAccountId: safeAccountId })));

  const bodyBookSessions = await listBodyBookSessions();
  const legacyBodyBookSessions = bodyBookSessions.filter((session) =>
    String(session.ownerVisitorId || "") === safeVisitorId &&
    !String(session.ownerAccountId || "")
  );
  await Promise.all(legacyBodyBookSessions.map((session) => saveBodyBookSession({ ...session, ownerAccountId: safeAccountId })));
}

async function getMergeableGuestAssets({ guestAccount, visitorId }) {
  if (!guestAccount?.id || guestAccount.isRegistered || !visitorId) {
    return { clipCount: 0, projectCount: 0, savedBookCount: 0, hasAssets: false };
  }
  const guestAccountId = String(guestAccount.id);
  const safeVisitorId = String(visitorId);
  const [jobs, books] = await Promise.all([listImageJobs(), listBodyBookSessions()]);
  const clipCount = jobs.filter((job) =>
    job.visibility === "public" &&
    job.isLiked &&
    (String(job.ownerAccountId || "") === guestAccountId || (!String(job.ownerAccountId || "") && String(job.ownerVisitorId || "") === safeVisitorId))
  ).length;
  const projectCount = books.filter((book) =>
    (String(book.ownerAccountId || "") === guestAccountId || (!String(book.ownerAccountId || "") && String(book.ownerVisitorId || "") === safeVisitorId))
  ).length;
  return { clipCount, projectCount, savedBookCount: projectCount, hasAssets: clipCount > 0 || projectCount > 0 };
}

async function mergeGuestAssetsIntoAccount({ account, visitorId, mergeClip, mergeBodyBooks }) {
  const guestAccount = commerceStore.readAccountByOpenId(visitorId, "browser_guest");
  if (!guestAccount || guestAccount.id === account.id) return { mergedClipCount: 0, mergedProjectCount: 0, mergedSavedBookCount: 0 };
  const guestAccountId = String(guestAccount.id);
  const safeVisitorId = String(visitorId || "");
  let mergedClipCount = 0;
  let mergedSavedBookCount = 0;

  if (mergeClip) {
    const jobs = await listImageJobs();
    const guestClipJobs = jobs.filter((job) =>
      job.visibility === "public" &&
      job.isLiked &&
      (String(job.ownerAccountId || "") === guestAccountId || (!String(job.ownerAccountId || "") && String(job.ownerVisitorId || "") === safeVisitorId))
    );
    await Promise.all(guestClipJobs.map((job) => saveImageJob({ ...job, ownerAccountId: account.id })));
    mergedClipCount = guestClipJobs.length;
  }

  if (mergeBodyBooks) {
    const books = await listBodyBookSessions();
    const guestBooks = books.filter((book) =>
      (String(book.ownerAccountId || "") === guestAccountId || (!String(book.ownerAccountId || "") && String(book.ownerVisitorId || "") === safeVisitorId))
    );
    await Promise.all(guestBooks.map((book) => saveBodyBookSession({ ...book, ownerAccountId: account.id })));
    const bookJobIds = [...new Set(guestBooks.flatMap((book) =>
      (book.pages || []).flatMap((page) => [page?.jobId, ...(page?.historyJobIds || [])]).filter(isSafeImageJobId)
    ))];
    const bookJobs = await Promise.all(bookJobIds.map((jobId) => readImageJob(jobId)));
    await Promise.all(bookJobs
      .filter((job) => job && (
        String(job.ownerAccountId || "") === guestAccountId ||
        (!String(job.ownerAccountId || "") && String(job.ownerVisitorId || "") === safeVisitorId)
      ))
      .map((job) => saveImageJob({ ...job, ownerAccountId: account.id }))
    );
    mergedSavedBookCount = guestBooks.length;
  }

  return { mergedClipCount, mergedProjectCount: mergedSavedBookCount, mergedSavedBookCount };
}

async function queryImageJobs(options = {}) {
  const page = normalizeImageJobPage(options.page);
  const limit = normalizeImageJobLimit(options.limit);
  const status = normalizeImageJobQueryStatus(options.status);
  const search = normalizeImageJobSearch(options.search);
  const date = normalizeImageJobQueryDate(options.date);
  const likedOnly = normalizeBooleanQuery(options.likedOnly);
  const owner = normalizeImageJobOwnerFilter(options.owner);
  const styleId = normalizeImageJobStyleIdFilter(options.styleId);
  const perfStartedAt = process.hrtime.bigint();
  const perfTimings = {};
  const jobsCacheHit = Boolean(imageJobsCache);
  const accountsCacheFresh = Boolean(
    adminAccountIdentitiesCache &&
      Date.now() - adminAccountIdentitiesCache.cachedAt < ADMIN_ACCOUNT_IDENTITIES_CACHE_TTL_MS
  );
  const [jobs, styles, accounts, visitors] = await Promise.all([
    measurePerf(perfTimings, "jobs", listImageJobs),
    measurePerf(perfTimings, "styles", readStyles),
    measurePerf(perfTimings, "accounts", () => Promise.resolve(listAccountIdentitiesCached())),
    measurePerf(perfTimings, "visitors", listVisitorStates)
  ]);
  const loadMs = Number(process.hrtime.bigint() - perfStartedAt) / 1e6;
  const ownerContext = buildImageJobOwnerContext(accounts, visitors);
  const stylesByPrompt = new Map();
  styles.forEach((style) => {
    const key = normalizeStylePromptMatchKey(style.prompt);
    if (!key) return;
    const matches = stylesByPrompt.get(key) || [];
    matches.push(style);
    stylesByPrompt.set(key, matches);
  });
  const filterStartedAt = process.hrtime.bigint();
  const jobsWithOwners = jobs.map((job) => ({ job, owner: resolveImageJobOwner(job, ownerContext) }));
  const ownerOptions = Array.from(new Map(jobsWithOwners.map(({ owner: item }) => [item.key, item])).values())
    .sort((left, right) => left.name.localeCompare(right.name, "zh-CN"))
    .map((item) => ({ key: item.key, name: item.name, type: item.type }));
  const filteredJobs = jobsWithOwners
    .filter(({ job }) => matchesImageJobStatus(job, status))
    .filter(({ job }) => matchesImageJobStyle(job, styleId, styles))
    .filter(({ job }) => matchesImageJobLikedOnly(job, likedOnly))
    .filter(({ job }) => matchesImageJobDate(job, date))
    .filter(({ owner: item }) => !owner || item.key === owner)
    .filter(({ job, owner: item }) => matchesImageJobSearch(job, search, item))
    .sort(({ job: left }, { job: right }) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
  const filterMs = Number(process.hrtime.bigint() - filterStartedAt) / 1e6;
  const total = filteredJobs.length;
  const totalPages = total > 0 ? Math.ceil(total / limit) : 1;
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * limit;
  const showcaseJobs = jobs.filter((job) => job?.showcase?.batchId);
  const showcaseProgressByBatch = new Map();
  showcaseJobs.forEach((job) => {
    const batchId = String(job.showcase.batchId);
    const progress = showcaseProgressByBatch.get(batchId) || { succeeded: 0, failed: 0, remaining: 0 };
    if (job.status === "succeeded") progress.succeeded += 1;
    else if (["failed", "cancelled"].includes(job.status)) progress.failed += 1;
    else progress.remaining += 1;
    showcaseProgressByBatch.set(batchId, progress);
  });
  const renderStartedAt = process.hrtime.bigint();
  const result = {
    jobs: filteredJobs.slice(start, start + limit).map(({ job, owner: jobOwner }) => {
      const matches = stylesByPrompt.get(normalizeStylePromptMatchKey(job.prompt)) || [];
      const matchedStyle = matches.length === 1 ? matches[0] : null;
      return {
        ...toPublicImageJob(job),
        showcaseProgress: job.showcase?.batchId ? showcaseProgressByBatch.get(String(job.showcase.batchId)) || null : null,
        owner: jobOwner,
        stylePreviewMatch: matchedStyle
          ? {
              id: String(matchedStyle.id || ""),
              name: formatStyleName(matchedStyle),
              subjectType: normalizeStyleSubjectType(matchedStyle.subjectType, matchedStyle),
              drawCardEnabled: normalizeDrawCardEnabled(matchedStyle.drawCardEnabled, true)
            }
          : null
      };
    }),
    total,
    page: safePage,
    limit,
    ownerOptions
  };
  const renderMs = Number(process.hrtime.bigint() - renderStartedAt) / 1e6;
  const totalMs = Number(process.hrtime.bigint() - perfStartedAt) / 1e6;
  if (PERF_LOG_ENABLED || totalMs >= PERF_SLOW_MS) {
    const ms = (value) => Math.round(value);
    console.info(
      `[perf] /api/image-jobs total=${ms(totalMs)}ms | load=${ms(loadMs)}ms (jobs=${ms(perfTimings.jobs || 0)}, styles=${ms(perfTimings.styles || 0)}, accounts=${ms(perfTimings.accounts || 0)}, visitors=${ms(perfTimings.visitors || 0)}) | filter=${ms(filterMs)}ms | render=${ms(renderMs)}ms | jobs=${jobs.length} matched=${total} | jobsCache=${jobsCacheHit ? "hit" : "miss"} accountsCache=${accountsCacheFresh ? "fresh" : "expired"} | q=${JSON.stringify({
        page,
        limit,
        status,
        search: search ? `${search.slice(0, 20)}${search.length > 20 ? "…" : ""}` : "",
        date,
        likedOnly,
        owner,
        styleId
      })}`
    );
  }
  return result;
}

function normalizeImageJobOwnerFilter(value) {
  const owner = String(value || "").trim();
  return owner.length <= 180 ? owner : "";
}

function normalizeImageJobStyleIdFilter(value) {
  const styleId = String(value || "").trim();
  return styleId.length <= 120 ? styleId : "";
}

function matchesImageJobStyle(job, styleId, styles) {
  if (!styleId) return true;
  if (String(job?.styleId || "") === styleId) return true;
  // 历史任务可能未记录 styleId 或记录的是已删除风格的 id，回退用提示词匹配（与任务记录页 stylePreviewMatch 同一机制）。
  const style = (Array.isArray(styles) ? styles : []).find((item) => String(item?.id || "") === styleId);
  if (!style) return false;
  const stylePromptKey = normalizeStylePromptMatchKey(style.prompt);
  return Boolean(stylePromptKey) && normalizeStylePromptMatchKey(job?.prompt) === stylePromptKey;
}

function buildImageJobOwnerContext(accounts, visitors) {
  const accountById = new Map();
  const accountByVisitorId = new Map();
  (Array.isArray(accounts) ? accounts : []).forEach((account) => {
    accountById.set(String(account.id || ""), account);
    const visitorIds = Array.isArray(account.visitorIds) ? account.visitorIds : [];
    visitorIds.forEach((visitorId) => {
      const current = accountByVisitorId.get(visitorId);
      if (!current || (!current.isRegistered && account.isRegistered)) accountByVisitorId.set(visitorId, account);
    });
    if (account.channel === "browser_guest" && account.openId) accountByVisitorId.set(account.openId, account);
  });
  return {
    accountById,
    accountByVisitorId,
    visitorById: new Map((Array.isArray(visitors) ? visitors : []).map((visitor) => {
      const safeVisitor = normalizeVisitorState(visitor);
      return [safeVisitor.visitorId, safeVisitor];
    }))
  };
}

function resolveImageJobOwner(job, context) {
  if (job?.ownerAdmin === true) {
    return { key: "admin", type: "admin", accountId: "", visitorId: "", name: "后台管理", email: "" };
  }
  const accountId = String(job?.ownerAccountId || "");
  const visitorId = String(job?.ownerVisitorId || "");
  const visitorAccount = visitorId ? context.accountByVisitorId.get(visitorId) : null;
  const directAccount = accountId ? context.accountById.get(accountId) : null;
  const account = visitorAccount?.isRegistered ? visitorAccount : directAccount || visitorAccount || null;
  if (account?.isRegistered) {
    const name = getAccountDisplayName(account, account.email || `用户 ${String(account.id || "").slice(0, 8)}`);
    return { key: `registered:${account.id}`, type: "registered", accountId: String(account.id || ""), visitorId, name, email: String(account.email || "") };
  }
  const resolvedVisitorId = visitorId || String(account?.openId || "") || accountId;
  const visitor = context.visitorById.get(resolvedVisitorId);
  const shortId = String(resolvedVisitorId || "未知").slice(0, 8);
  return {
    key: `visitor:${resolvedVisitorId || "unknown"}`,
    type: "visitor",
    accountId: String(account?.id || accountId || ""),
    visitorId: resolvedVisitorId,
    name: `访客 ${shortId}`,
    email: "",
    tier: String(visitor?.tier || "")
  };
}

function normalizeStylePromptMatchKey(value) {
  return String(value || "").replace(/\r\n?/g, "\n").trim();
}

function findStylesMatchingJobPrompt(styles, prompt) {
  const key = normalizeStylePromptMatchKey(prompt);
  if (!key) return [];
  return (Array.isArray(styles) ? styles : []).filter((style) => normalizeStylePromptMatchKey(style.prompt) === key);
}

async function deleteImageJob(job) {
  queuedImageJobIds.delete(job.jobId);
  queuedImageJobRuns.delete(job.jobId);
  activeImageJobs.delete(job.jobId);
  await deleteGeneratedImage(job);
  await deleteJobReferences(job);
  await rm(getImageJobPath(job.jobId), { force: true });
  invalidateImageJobsCache();
}

async function deleteGeneratedImage(job) {
  if (job?.jobId) {
    await rm(path.join(generatedPreviewRoot, `${job.jobId}.webp`), { force: true });
    await rm(path.join(generatedThumbnailRoot, `${job.jobId}.webp`), { force: true });
    const sharePreviewFiles = await readdir(generatedSharePreviewRoot).catch(() => []);
    await Promise.all(sharePreviewFiles
      .filter((filename) => filename === `${job.jobId}.webp` || filename.startsWith(`${job.jobId}-reference-`))
      .map((filename) => rm(path.join(generatedSharePreviewRoot, filename), { force: true })));
  }

  const imageUrl = job.result?.imageUrl;
  if (!imageUrl || !imageUrl.startsWith("/generated-images/")) return;
  const filename = path.basename(imageUrl);
  await rm(path.join(generatedImageRoot, filename), { force: true });
}

async function deleteJobReferences(job) {
  if (!job?.jobId) return;
  await rm(path.join(jobReferenceRoot, String(job.jobId)), { recursive: true, force: true });
  await rm(path.join(jobReferenceThumbnailRoot, String(job.jobId)), { recursive: true, force: true });
}

async function saveImageJob(job) {
  await mkdir(imageJobRoot, { recursive: true });
  const safeJob = toPublicImageJob(job);
  await writeFile(getImageJobPath(safeJob.jobId), `${JSON.stringify(safeJob, null, 2)}\n`);
  invalidateImageJobsCache();
  return safeJob;
}

async function persistImageJobReferences(jobId, referenceFiles, options = {}) {
  const includeMetrics = Boolean(options?.includeMetrics);
  const telemetry = options?.telemetry && typeof options.telemetry === "object" ? options.telemetry : null;
  if (!referenceFiles.length) {
    return includeMetrics
      ? {
          references: [],
          metrics: {
            persistMs: 0,
            thumbnailMs: 0,
            totalBytes: 0
          }
        }
      : [];
  }

  const jobDir = path.join(jobReferenceRoot, String(jobId));
  await mkdir(jobDir, { recursive: true });
  const persistStartedAtMs = nowMs();
  let totalThumbnailMs = 0;
  let totalBytes = 0;

  const references = await Promise.all(
    referenceFiles.map(async (file, index) => {
      const fileStartedAtMs = nowMs();
      const extension = extensionForMime(file.mimetype);
      const filename = `${index + 1}-${Date.now()}.${extension}`;
      await writeFile(path.join(jobDir, filename), file.buffer);
      const thumbnailStartedAtMs = nowMs();
      const thumbnail = await createReferenceThumbnail(jobId, filename, file.buffer, file.mimetype);
      const thumbnailMs = elapsedMs(thumbnailStartedAtMs);
      totalThumbnailMs += thumbnailMs;
      totalBytes += Number(file.size || file.buffer?.length || 0);
      logDrawCardTelemetry("reference_file_persisted", {
        traceId: telemetry?.traceId || "",
        sessionId: telemetry?.sessionId || "",
        jobId,
        styleId: telemetry?.styleId || "",
        styleName: telemetry?.styleName || "",
        order: normalizeTelemetryNumber(telemetry?.order),
        referenceIndex: index,
        bytes: Number(file.size || file.buffer?.length || 0),
        mimeType: file.mimetype,
        filePersistMs: elapsedMs(fileStartedAtMs),
        thumbnailMs
      });
      return {
        name: file.originalname || `reference-${index + 1}.${extension}`,
        mimeType: file.mimetype,
        order: index,
        url: `/job-references/${jobId}/${filename}`,
        thumbnailUrl: thumbnail?.url || "",
        thumbnailWidth: thumbnail?.width || null,
        thumbnailHeight: thumbnail?.height || null
      };
    })
  );

  if (!includeMetrics) {
    return references;
  }

  return {
    references,
    metrics: {
      persistMs: elapsedMs(persistStartedAtMs),
      thumbnailMs: totalThumbnailMs,
      totalBytes
    }
  };
}

async function buildBatchReferenceFiles(style, sharedReferenceFiles) {
  const styleReferences = await createStyleReferenceFiles(style);
  const files = styleReferences.concat(sharedReferenceFiles.map(cloneReferenceFile));

  if (files.length > BATCH_MAX_REFERENCES_PER_JOB) {
    const error = new Error(styleReferences.length
      ? `该风格自带 ${styleReferences.length} 张参考图，再上传的参考图最多 ${BATCH_MAX_REFERENCES_PER_JOB - styleReferences.length} 张。`
      : `At most ${BATCH_MAX_REFERENCES_PER_JOB} reference images are allowed.`);
    error.status = 400;
    error.publicMessage = error.message;
    throw error;
  }

  return files;
}

// 风格自带参考图优先使用多图列表，未配置时回落到示例图单图（兼容旧风格）。
async function createStyleReferenceFiles(style) {
  if (!style?.useStyleImageAsReference) return [];
  const urls = normalizeStyleReferenceImages(style.styleReferenceImages);
  if (urls.length) {
    const files = [];
    for (const [index, url] of urls.entries()) {
      const file = await readPreviewReferenceFile(url, `${String(style.id || "style")}-style-reference-${index + 1}`);
      if (file) files.push(file);
    }
    if (files.length) return files;
  }
  const legacy = await createStyleReferenceFile(style);
  return legacy ? [legacy] : [];
}

async function readPreviewReferenceFile(url, basename) {
  const previewPath = getPreviewFilePath(url);
  const ext = path.extname(String(previewPath || "")).toLowerCase();
  const mimeType = mimeForExtension(ext);
  if (!previewPath || !mimeType || mimeType === "image/svg+xml") return null;
  if (!(await fileExists(previewPath))) return null;

  const buffer = await readFile(previewPath);
  return {
    originalname: `${basename}.${extensionForMime(mimeType)}`,
    mimetype: mimeType,
    size: buffer.length,
    buffer
  };
}

async function createStyleReferenceFile(style) {
  const previewPath = getPreviewFilePath(style?.image);
  const ext = path.extname(String(previewPath || "")).toLowerCase();
  const mimeType = mimeForExtension(ext);
  let buffer = null;

  if (!style || !style.useStyleImageAsReference || !previewPath || !mimeType || mimeType === "image/svg+xml") {
    return null;
  }

  if (!(await fileExists(previewPath))) {
    return null;
  }

  buffer = await readFile(previewPath);
  return {
    originalname: `${String(style.id || "style")}-style-reference.${extensionForMime(mimeType)}`,
    mimetype: mimeType,
    size: buffer.length,
    buffer: buffer
  };
}

function cloneReferenceFile(file) {
  return {
    originalname: file.originalname,
    mimetype: file.mimetype,
    size: file.size,
    buffer: Buffer.from(file.buffer)
  };
}

function formatStyleName(style) {
  const title = normalizeStyleTitle(style?.title, "");
  if (title) return title;
  const tags = Array.isArray(style?.tags) ? style.tags.filter(Boolean) : [];
  return tags.length ? tags.join(" / ") : String(style?.id || "");
}

function toPublicImageJob(job) {
  const result = normalizeJobResult(job.result);
  return {
    jobId: String(job.jobId || ""),
    experienceType: ["admin-provider-test", "video-workshop"].includes(job.experienceType)
      ? job.experienceType
      : normalizePublicExperienceType(job.experienceType),
    clientPlatform: normalizeClientPlatform(job.clientPlatform || job.telemetry?.clientPlatform || "web"),
    status: job.status,
    message: job.message || "",
    result,
    createdAt: job.createdAt || null,
    updatedAt: job.updatedAt || null,
    completedAt: job.completedAt || null,
    prompt: String(job.prompt || ""),
    size: String(job.size || ""),
    referenceCount: Number(job.referenceCount || 0),
    originalReferences: normalizeJobReferences(job.originalReferences),
    styleId: String(job.styleId || ""),
    styleName: String(job.styleName || ""),
    styleGroupId: String(job.styleGroupId || ""),
    styleGroupName: String(job.styleGroupName || ""),
    batchOptions: job.batchOptions ? {
      comparison: job.batchOptions.comparison === true,
      comparisonLayout: job.batchOptions.comparison === true
        ? (job.batchOptions.comparisonLayout === "horizontal" ? "horizontal" : "vertical")
        : "",
      qrEnabled: job.batchOptions.qrEnabled === true,
      qrUrl: String(job.batchOptions.qrUrl || ""),
      qrText: String(job.batchOptions.qrText || "")
    } : null,
    bodyBookProjectId: String(job.bodyBookProjectId || ""),
    durationSeconds: computeDurationSeconds(job),
    totalTokens: Number(result?.usage?.total_tokens || result?.usage?.totalTokens || 0),
    provider: job.provider || null,
    mode: job.mode || result?.mode || "",
    isLiked: Boolean(job.isLiked),
    likedAt: job.likedAt || null,
    share: normalizeDrawShare(job.share),
    ownerAccountId: String(job.ownerAccountId || ""),
    ownerVisitorId: String(job.ownerVisitorId || ""),
    ownerAdmin: job.ownerAdmin === true,
    visibility: String(job.visibility || "admin"),
    showcase: job.showcase?.batchId ? {
      batchId: String(job.showcase.batchId),
      themeId: String(job.showcase.themeId || ""),
      themeName: String(job.showcase.themeName || ""),
      pageKey: String(job.showcase.pageKey || ""),
      pageTitle: String(job.showcase.pageTitle || ""),
      pageOrder: Number(job.showcase.pageOrder || 0),
      retryCount: Math.max(0, Number(job.showcase.retryCount || 0))
    } : null,
    telemetry: normalizeJobTelemetry(job.telemetry)
  };
}

function normalizeJobTelemetry(telemetry) {
  const current = telemetry && typeof telemetry === "object" ? telemetry : {};
  return {
    traceId: String(current.traceId || ""),
    sessionId: String(current.sessionId || ""),
    clientPlatform: normalizeClientPlatform(current.clientPlatform || "web"),
    styleId: String(current.styleId || ""),
    styleName: String(current.styleName || ""),
    order: normalizeTelemetryNumber(current.order),
    requestedProviderIdRaw: String(current.requestedProviderIdRaw || ""),
    requestedProvider: toTelemetryProvider(current.requestedProvider),
    providerChain: toTelemetryProviderList(current.providerChain),
    attempts: toTelemetryProviderAttempts(current.attempts),
    finalProvider: toTelemetryProvider(current.finalProvider),
    finalError: normalizeTelemetryText(current.finalError, 180),
    providerCallMs: normalizeTelemetryNumber(current.providerCallMs),
    persistResultMs: normalizeTelemetryNumber(current.persistResultMs),
    totalJobMs: normalizeTelemetryNumber(current.totalJobMs)
  };
}

function normalizeJobResult(result) {
  if (!result || typeof result !== "object") return null;
  return {
    ...result,
    imageDataUrl: String(result.imageDataUrl || ""),
    imageUrl: String(result.imageUrl || ""),
    originalImageUrl: String(result.originalImageUrl || ""),
    previewUrl: String(result.previewUrl || result.thumbnailUrl || ""),
    previewWidth: Number(result.previewWidth || 0) || null,
    previewHeight: Number(result.previewHeight || 0) || null,
    thumbnailUrl: String(result.thumbnailUrl || ""),
    thumbnailWidth: Number(result.thumbnailWidth || 0) || null,
    thumbnailHeight: Number(result.thumbnailHeight || 0) || null
  };
}

function toPublicPreviewResult(result) {
  const current = normalizeJobResult(result);
  if (!current) return null;
  return {
    ...current,
    imageDataUrl: "",
    imageUrl: String(current.previewUrl || current.thumbnailUrl || ""),
    originalImageUrl: ""
  };
}

function normalizeJobReferences(references) {
  return Array.isArray(references)
    ? references.map((reference) => ({
        ...reference,
        name: String(reference?.name || ""),
        mimeType: String(reference?.mimeType || ""),
        order: Number(reference?.order || 0),
        url: String(reference?.url || ""),
        thumbnailUrl: String(reference?.thumbnailUrl || ""),
        thumbnailWidth: Number(reference?.thumbnailWidth || 0) || null,
        thumbnailHeight: Number(reference?.thumbnailHeight || 0) || null
      }))
    : [];
}

async function createGeneratedImageThumbnail(jobId, bytes) {
  return createImageThumbnail({
    buffer: bytes,
    outputRoot: generatedThumbnailRoot,
    outputName: String(jobId || ""),
    urlPrefix: "/generated-thumbnails",
    maxEdge: RESULT_THUMBNAIL_MAX_EDGE
  });
}

async function createPublicPreview(jobId, bytes, { plain = false, variant = "default" } = {}) {
  const sharp = await loadSharpModule();
  if (!sharp || !bytes?.length) return null;

  try {
    const resized = await sharp(bytes, { animated: false })
      .rotate()
      .resize({
        width: PUBLIC_PREVIEW_MAX_EDGE,
        height: PUBLIC_PREVIEW_MAX_EDGE,
        fit: "inside",
        withoutEnlargement: true
      })
      .toBuffer({ resolveWithObject: true });
    const width = Number(resized.info?.width || 0) || PUBLIC_PREVIEW_MAX_EDGE;
    const height = Number(resized.info?.height || 0) || PUBLIC_PREVIEW_MAX_EDGE;
    const isCardVariant = variant === "card";
    // 批量二维码任务使用无水印预览，避免底部黑条遮住右下角二维码。
    const watermark = isCardVariant
      ? createPublicPreviewWatermark(width, height, "", { showBar: false, strongerPattern: true })
      : createPublicPreviewWatermark(width, height, buildPublicPreviewQrUrl(await resolvePublicPreviewQrTarget(jobId)));
    const pipeline = plain
      ? sharp(resized.data, { animated: false })
      : sharp(resized.data, { animated: false }).composite([{ input: watermark }]);
    const transformed = await pipeline.webp({ quality: 88 }).toBuffer({ resolveWithObject: true });
    const filename = isCardVariant ? `${jobId}-card.webp` : `${jobId}.webp`;
    await mkdir(generatedPreviewRoot, { recursive: true });
    await writeFile(path.join(generatedPreviewRoot, filename), transformed.data);
    return {
      url: `/generated-previews/${filename}`,
      width: Number(transformed.info?.width || 0) || null,
      height: Number(transformed.info?.height || 0) || null,
      mimeType: "image/webp"
    };
  } catch (error) {
    console.warn("Preview generation skipped.", error?.message || error);
    return null;
  }
}

// 二维码带上该图的风格与分享者邀请码，扫码后直达“做同款”并计入邀请。
async function resolvePublicPreviewQrTarget(jobId) {
  try {
    const job = await readImageJob(jobId);
    if (!job) return {};
    // 认知书等类型的 styleId 是页面 key，不是真实风格 id，不能用于做同款。
    const rawStyleId = String(job.styleId || job.telemetry?.styleId || "").trim();
    const styleId = String(job.experienceType || "") === "draw-card" && /^style_\d+$/.test(rawStyleId) ? rawStyleId : "";
    const ownerAccountId = String(job.ownerAccountId || "").trim();
    let referralCode = "";
    if (ownerAccountId) {
      try {
        // 访客账户不能邀请新用户，此时二维码只保留风格、不带邀请码。
        referralCode = String(commerceStore.getOrCreateReferralLink(ownerAccountId)?.token || "");
      } catch {
        referralCode = "";
      }
    }
    return { styleId, referralCode };
  } catch {
    return {};
  }
}

function createPublicPreviewWatermark(width, height, qrUrl = "", { showBar = true, strongerPattern = false } = {}) {
  const safeWidth = Math.max(1, Math.round(width || PUBLIC_PREVIEW_MAX_EDGE));
  const safeHeight = Math.max(1, Math.round(height || PUBLIC_PREVIEW_MAX_EDGE));
  const barHeight = Math.max(96, Math.floor(safeHeight * 0.14));
  const labelX = Math.max(24, Math.floor(safeWidth * 0.035));
  const labelY = safeHeight - Math.max(22, Math.floor(barHeight * 0.36));
  // 右侧二维码白底方块，垂直居中于底部黑条。
  const qrPlate = Math.max(72, Math.floor(barHeight * 0.86));
  const qrQuiet = Math.max(6, Math.round(qrPlate * 0.08));
  const qrX = safeWidth - labelX - qrPlate;
  const qrY = Math.max(0, safeHeight - barHeight) + Math.floor((barHeight - qrPlate) / 2);
  const labelMaxWidth = Math.max(60, qrX - Math.max(10, Math.floor(qrPlate * 0.18)) - labelX);
  // 短文案按底栏高度放大，并受可用宽度约束，避免与二维码重叠。
  const labelFontSize = Math.max(
    16,
    Math.min(
      Math.floor(barHeight * 0.42),
      Math.floor(labelMaxWidth / Math.max(1, PUBLIC_PREVIEW_WATERMARK_LABEL.advanceEm))
    )
  );
  const labelScale = labelFontSize / PUBLIC_PREVIEW_WATERMARK_LABEL.unitsPerEm;
  const patternFontSize = Math.max(20, Math.floor(safeWidth * 0.032));
  const patternWidth = Math.max(220, Math.floor(safeWidth * 0.23));
  const patternHeight = Math.max(140, Math.floor(safeHeight * 0.17));
  const patternFillOpacity = strongerPattern ? 0.3 : 0.13;
  const patternStrokeOpacity = strongerPattern ? 0.16 : 0.1;
  const watermarkOutlineScale = patternFontSize / PUBLIC_PREVIEW_WATERMARK_OUTLINE_FONT_SIZE;
  const watermarkOutlineAdvance = PUBLIC_PREVIEW_WATERMARK_OUTLINE_ADVANCE * watermarkOutlineScale;
  const watermarkOutlineY = Math.floor(patternHeight * 0.6) - PUBLIC_PREVIEW_WATERMARK_OUTLINE_BASELINE * watermarkOutlineScale;
  const watermarkOutlineOffsets = [-watermarkOutlineAdvance, 0, watermarkOutlineAdvance, watermarkOutlineAdvance * 2];
  const watermarkOutlinePaths = watermarkOutlineOffsets.map((offset) => `
    <path
      d="${PUBLIC_PREVIEW_WATERMARK_OUTLINE_PATH}"
      transform="translate(${offset} ${watermarkOutlineY}) scale(${watermarkOutlineScale})"
      fill="#ffffff"
      fill-opacity="${patternFillOpacity}"
      stroke="#101114"
      stroke-opacity="${patternStrokeOpacity}"
      stroke-width="${1 / watermarkOutlineScale}"
    />
  `).join("");
  const bottomBarMarkup = showBar
    ? `
      <rect x="0" y="${Math.max(0, safeHeight - barHeight)}" width="${safeWidth}" height="${barHeight}" fill="#08080a" fill-opacity="0.82" />
      <path
        d="${PUBLIC_PREVIEW_WATERMARK_LABEL.path}"
        transform="translate(${labelX} ${labelY}) scale(${labelScale} ${-labelScale})"
        fill="#ffffff"
      />
      ${renderPublicPreviewQr({ url: qrUrl, x: qrX, y: qrY, size: qrPlate, quiet: qrQuiet })}
    `
    : "";

  return Buffer.from(`
    <svg width="${safeWidth}" height="${safeHeight}" viewBox="0 0 ${safeWidth} ${safeHeight}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <pattern id="preview-diagonal-pattern" patternUnits="userSpaceOnUse" width="${patternWidth}" height="${patternHeight}" patternTransform="rotate(-28)">
          ${watermarkOutlinePaths}
        </pattern>
      </defs>
      <rect x="0" y="0" width="${safeWidth}" height="${safeHeight}" fill="url(#preview-diagonal-pattern)" />
      ${bottomBarMarkup}
    </svg>
  `);
}

function getVisitorStatePath(visitorId) {
  return path.join(visitorStateRoot, `${visitorId}.json`);
}

function getAdminSessionPath(sessionId) {
  return path.join(adminSessionRoot, `${sessionId}.json`);
}

function isSafeVisitorId(visitorId) {
  return /^[a-f0-9-]{36}$/i.test(String(visitorId || ""));
}

function assertWebAccountOwnsOrder(req, order) {
  if (!order) throw createHttpError(404, "订单不存在。");
  if (!req.webAccount || !order.accountId || order.accountId !== req.webAccount.id) {
    throw createHttpError(403, "无权访问该订单。");
  }
}

function accountOwnsVisitor(account, visitorId) {
  if (!account?.id || !visitorId) return false;
  return commerceStore.listVisitorIds(account.id).includes(String(visitorId));
}

function accountOwnsPublicRecord(account, record) {
  if (!account?.id || !record) return false;
  const ownerAccountId = String(record.ownerAccountId || "");
  return ownerAccountId ? ownerAccountId === String(account.id) : accountOwnsVisitor(account, record.ownerVisitorId);
}

function isSafeAccountId(accountId) {
  return /^[a-f0-9-]{36}$/i.test(String(accountId || ""));
}

function isSafeAdminSessionId(sessionId) {
  return /^[a-f0-9-]{36}$/i.test(String(sessionId || ""));
}

async function createReferenceThumbnail(jobId, filename, bytes, mimeType) {
  if (mimeType === "image/svg+xml") return null;
  const baseName = path.basename(filename, path.extname(filename));
  return createImageThumbnail({
    buffer: bytes,
    outputRoot: path.join(jobReferenceThumbnailRoot, String(jobId)),
    outputName: baseName,
    urlPrefix: `/job-reference-thumbnails/${jobId}`,
    maxEdge: REFERENCE_THUMBNAIL_MAX_EDGE
  });
}

async function createImageThumbnail({ buffer, outputRoot, outputName, urlPrefix, maxEdge }) {
  const sharp = await loadSharpModule();
  let transformed = null;
  let outputPath = "";

  if (!sharp || !buffer?.length || !outputName || !urlPrefix) {
    return null;
  }

  try {
    transformed = await sharp(buffer, { animated: false })
      .rotate()
      .resize({
        width: maxEdge,
        height: maxEdge,
        fit: "inside",
        withoutEnlargement: true
      })
      .webp({ quality: 78 })
      .toBuffer({ resolveWithObject: true });

    outputPath = path.join(outputRoot, `${outputName}.webp`);
    await mkdir(outputRoot, { recursive: true });
    await writeFile(outputPath, transformed.data);

    return {
      url: `${urlPrefix}/${outputName}.webp`,
      width: Number(transformed.info?.width || 0) || null,
      height: Number(transformed.info?.height || 0) || null,
      mimeType: "image/webp"
    };
  } catch (error) {
    console.warn("Thumbnail generation skipped.", error?.message || error);
    return null;
  }
}

async function loadSharpModule() {
  if (sharpModulePromise !== undefined) {
    return sharpModulePromise;
  }

  sharpModulePromise = import("sharp")
    .then((module) => module.default || module)
    .catch((error) => {
      console.warn("sharp is not installed. Thumbnail generation is disabled until dependencies are updated.", error?.message || error);
      return null;
    });

  return sharpModulePromise;
}

function computeDurationSeconds(job) {
  if (!job.createdAt || !job.completedAt) return null;
  const startedAt = new Date(job.createdAt).getTime();
  const completedAt = new Date(job.completedAt).getTime();
  if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt)) return null;
  return Math.max(0, Math.round((completedAt - startedAt) / 1000));
}

function getDrawCardSessionPath(sessionId) {
  return path.join(drawCardSessionRoot, `${sessionId}.json`);
}

function getBodyBookSessionPath(sessionId) {
  return path.join(bodyBookSessionRoot, `${sessionId}.json`);
}

function getVisitSessionPath(sessionId) {
  return path.join(visitSessionRoot, `${sessionId}.json`);
}

function getImageJobPath(jobId) {
  return path.join(imageJobRoot, `${jobId}.json`);
}

function isSafeDrawCardSessionId(sessionId) {
  return /^[a-f0-9-]{36}$/i.test(String(sessionId || ""));
}

function isSafeVisitSessionId(sessionId) {
  return /^[a-f0-9-]{36}$/i.test(String(sessionId || ""));
}

function isSafeImageJobId(jobId) {
  return /^[a-f0-9-]{36}$/i.test(String(jobId || ""));
}

function isSafeReferenceId(referenceId) {
  return /^[a-f0-9-]{36}$/i.test(String(referenceId || ""));
}

function encodeArkReferenceFileAsDataUrl(file) {
  let mimeType = String(file?.mimetype || file?.mimeType || "image/jpeg").trim().toLowerCase() || "image/jpeg";
  if (mimeType === "image/jpg") mimeType = "image/jpeg";
  const bytes = Buffer.isBuffer(file?.buffer) ? file.buffer : Buffer.from(file?.buffer || []);
  return `data:${mimeType};base64,${bytes.toString("base64")}`;
}

function buildArkImagesPayload(prompt, files, outputFormat, provider, body) {
  const payload = {
    model: provider.model,
    prompt,
    response_format: "b64_json",
    watermark: false
  };
  const size = normalizeImageSizeForProvider(provider, body?.size);
  if (size && size !== "auto") payload.size = size;
  if (outputFormat === "png" || outputFormat === "jpeg") payload.output_format = outputFormat;
  const background = normalizeOption(body?.background, ["auto", "opaque", "transparent"], "auto");
  if (background === "opaque" || background === "transparent") payload.background = background;
  if (Array.isArray(files) && files.length) {
    payload.image = files.slice(0, 10).map(encodeArkReferenceFileAsDataUrl);
  }
  return payload;
}

// 火山方舟 Seedream：统一走 JSON /images/generations，参考图通过 image 字段的 data URL 传入。
async function createArkImagesImage(files, prompt, outputFormat, provider, body, mode, signal) {
  const payload = buildArkImagesPayload(prompt, files, outputFormat, provider, body);
  const response = await callImageProviderApi(provider, "/images/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  }, signal);
  return formatImageResponse(response, outputFormat, mode);
}

async function createImageGeneration(prompt, outputFormat, provider, body, signal) {
  const route = normalizeApiProviderRoute(provider?.route, "images");
  if (route === "responses") {
    return createResponsesImage([], prompt, outputFormat, provider, body, "generation", signal);
  }
  if (route === "chat_completions") {
    return createChatCompletionsImage([], prompt, outputFormat, provider, body, "generation", signal);
  }
  if (route === "ark_images") {
    return createArkImagesImage([], prompt, outputFormat, provider, body, "generation", signal);
  }

  const payload = {
    model: provider.model,
    prompt,
    size: normalizeImageSizeForProvider(provider, body.size),
    quality: normalizeOption(body.quality, ["low", "medium", "high", "auto"], "medium"),
    n: 1,
    output_format: outputFormat,
    background: normalizeOption(body.background, ["auto", "opaque", "transparent"], "auto"),
    moderation: normalizeOption(body.moderation, ["auto", "low"], "auto")
  };

  const response = await callImageProviderApi(provider, "/images/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  }, signal);
  return formatImageResponse(response, outputFormat, "generation");
}

async function createImageEdit(files, prompt, outputFormat, provider, body, signal) {
  const route = normalizeApiProviderRoute(provider?.route, "images");
  if (route === "responses") {
    return createResponsesImage(files, prompt, outputFormat, provider, body, "edit", signal);
  }
  if (route === "chat_completions") {
    return createChatCompletionsImage(files, prompt, outputFormat, provider, body, "edit", signal);
  }
  if (route === "ark_images") {
    return createArkImagesImage(files, prompt, outputFormat, provider, body, "edit", signal);
  }

  const formData = new FormData();
  formData.append("model", provider.model);
  formData.append("prompt", prompt);
  formData.append("size", normalizeImageSizeForProvider(provider, body.size));
  formData.append("quality", normalizeOption(body.quality, ["low", "medium", "high", "auto"], "medium"));
  formData.append("n", "1");
  formData.append("output_format", outputFormat);
  formData.append("background", normalizeOption(body.background, ["auto", "opaque", "transparent"], "auto"));
  formData.append("moderation", normalizeOption(body.moderation, ["auto", "low"], "auto"));
  files.forEach((file, index) => {
    formData.append("image", new Blob([file.buffer], { type: file.mimetype }), file.originalname || `reference-${index + 1}.${extensionForMime(file.mimetype)}`);
  });

  const response = await callImageProviderApi(provider, "/images/edits", {
    method: "POST",
    body: formData
  }, signal);
  return formatImageResponse(response, outputFormat, "edit");
}

function mimeTypeForOutputFormat(outputFormat) {
  return outputFormat === "jpeg" ? "image/jpeg" : `image/${outputFormat}`;
}

function buildAlternateImageApiPrompt(prompt, body, hasReferences = false) {
  const basePrompt = String(prompt || "").trim();
  const instructions = [];
  const size = normalizeSize(body?.size);
  const background = normalizeOption(body?.background, ["auto", "opaque", "transparent"], "auto");
  const quality = normalizeOption(body?.quality, ["low", "medium", "high", "auto"], "medium");

  if (hasReferences) instructions.push("Use the provided reference image inputs during generation.");
  if (size !== "auto") instructions.push(`Target output size: ${size}.`);
  if (background !== "auto") instructions.push(`Background preference: ${background}.`);
  if (quality !== "auto") instructions.push(`Quality preference: ${quality}.`);
  instructions.push("Return the generated image result directly without extra narration.");

  return instructions.length ? `${basePrompt}\n\nAdditional generation instructions:\n- ${instructions.join("\n- ")}` : basePrompt;
}

function encodeReferenceFileAsDataUrl(file) {
  const mimeType = String(file?.mimetype || file?.mimeType || "image/jpeg").trim() || "image/jpeg";
  const bytes = Buffer.isBuffer(file?.buffer) ? file.buffer : Buffer.from(file?.buffer || []);
  return `data:${mimeType};base64,${bytes.toString("base64")}`;
}

function buildResponsesInput(prompt, files, body) {
  const content = [{ type: "input_text", text: buildAlternateImageApiPrompt(prompt, body, files.length > 0) }];
  files.forEach((file) => {
    content.push({
      type: "input_image",
      image_url: encodeReferenceFileAsDataUrl(file)
    });
  });
  return [{ role: "user", content }];
}

function buildChatMessages(prompt, files, body) {
  const content = [{ type: "text", text: buildAlternateImageApiPrompt(prompt, body, files.length > 0) }];
  files.forEach((file) => {
    content.push({
      type: "image_url",
      image_url: {
        url: encodeReferenceFileAsDataUrl(file)
      }
    });
  });
  return [{ role: "user", content }];
}

async function createResponsesImage(files, prompt, outputFormat, provider, body, mode, signal) {
  const primaryPayload = {
    model: provider.model,
    stream: false,
    input: buildResponsesInput(prompt, files, body)
  };

  const primaryResponse = await callImageProviderApi(provider, "/responses", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(primaryPayload)
  }, signal);

  try {
    return formatFlexibleImageResponse(primaryResponse, outputFormat, mode);
  } catch (error) {
    if (error.message !== "Missing image data") throw error;
  }

  const toolResponse = await callImageProviderApi(provider, "/responses", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...primaryPayload,
      tools: [{ type: "image_generation" }]
    })
  }, signal);
  return formatFlexibleImageResponse(toolResponse, outputFormat, mode);
}

async function createChatCompletionsImage(files, prompt, outputFormat, provider, body, mode, signal) {
  const payload = {
    model: provider.model,
    stream: false,
    messages: buildChatMessages(prompt, files, body)
  };
  const response = await callImageProviderApi(provider, "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  }, signal);
  return formatFlexibleImageResponse(response, outputFormat, mode);
}

function resolveImageProviderEndpoint(provider, hasReferences) {
  const route = normalizeApiProviderRoute(provider?.route, "images");
  if (route === "responses") return "/responses";
  if (route === "chat_completions") return "/chat/completions";
  if (route === "ark_images") return "/images/generations";
  return hasReferences ? "/images/edits" : "/images/generations";
}

async function executeImageJobWithFailover({ body, files, outputFormat, prompt, provider, providers, signal, telemetry, onProviderAttemptStart, isRetryableAbort }) {
  const providerChain = Array.isArray(providers) && providers.length ? providers : provider ? [provider] : [];
  if (!providerChain.length) {
    const error = new Error("No image providers configured");
    error.publicMessage = "暂无可用的生图服务，请稍后再试。";
    error.status = 503;
    throw error;
  }

  let lastError = null;
  const attempts = [];
  for (const currentProvider of providerChain) {
    // 每个供应商尝试都获得独立的超时窗口：第一个供应商的耗时不应消耗掉
    // 整个任务的超时预算，导致后续兜底供应商刚启动就被看门狗误终止。
    onProviderAttemptStart?.();
    const attemptStartedAtMs = nowMs();
    const endpoint = resolveImageProviderEndpoint(currentProvider, files.length > 0);
    const attemptProvider = {
      id: currentProvider.id,
      name: currentProvider.name,
      model: currentProvider.model
    };
    try {
      const result = files.length
        ? await createImageEdit(files, prompt, outputFormat, currentProvider, body, signal)
        : await createImageGeneration(prompt, outputFormat, currentProvider, body, signal);
      const attempt = {
        provider: attemptProvider,
        endpoint,
        status: "succeeded",
        durationMs: elapsedMs(attemptStartedAtMs),
        statusCode: 200,
        message: ""
      };
      attempts.push(attempt);
      recordImageProviderHealth(currentProvider.id, { succeeded: true, attempt });
      return {
        result,
        provider: attemptProvider,
        attempts
      };
    } catch (error) {
      const attempt = {
        provider: attemptProvider,
        endpoint,
        status: error.name === "AbortError" ? "aborted" : "failed",
        durationMs: elapsedMs(attemptStartedAtMs),
        statusCode: error.status || null,
        message: error.message || error.publicMessage || ""
      };
      attempts.push(attempt);
      recordImageProviderHealth(currentProvider.id, { succeeded: false, attempt });
      error.imageProviderAttempts = attempts;
      if (error.name === "AbortError") {
        // 看门狗超时中止：只当作本次尝试失败，继续尝试下一个兜底供应商；
        // 用户主动取消：立即终止整个任务，不再切换供应商。
        if (typeof isRetryableAbort === "function" && isRetryableAbort()) {
          lastError = error;
          continue;
        }
        throw error;
      }
      lastError = error;
    }
  }

  if (lastError && providerChain.length > 1 && lastError.name !== "AbortError") {
    const wrappedError = new Error(lastError.message || "Image generation failed");
    wrappedError.status = lastError.status || 502;
    wrappedError.publicMessage = appendImageFailoverSummary(lastError.publicMessage || "图片生成失败，请稍后再试。");
    wrappedError.imageProviderAttempts = attempts;
    throw wrappedError;
  }

  if (lastError) lastError.imageProviderAttempts = attempts;
  throw lastError || new Error("Image generation failed");
}

function normalizeProviderResponseCharset(contentType) {
  const raw = String(contentType || "");
  const match = raw.match(/charset\s*=\s*["']?([^;"'\s]+)/i);
  const charset = String(match?.[1] || "").trim().toLowerCase();
  if (!charset) return "utf-8";
  if (charset === "gbk" || charset === "gb2312") return "gb18030";
  return charset;
}

async function readProviderApiText(response) {
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) return "";
  const charset = normalizeProviderResponseCharset(response.headers.get("content-type"));
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function extractProviderApiErrorMessage(payload, text, status) {
  if (payload && typeof payload === "object") {
    const nestedMessage = payload.error?.message;
    if (nestedMessage) return String(nestedMessage).trim();
    if (payload.message) return String(payload.message).trim();
  }

  const rawText = String(text || "").trim();
  if (rawText) return rawText;
  return `接口返回 ${status}`;
}

async function callImageProviderApi(provider, endpoint, options, externalSignal) {
  const baseUrl = provider.baseUrl.replace(/\/+$/, "");
  const controller = new AbortController();
  const abortFromExternalSignal = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", abortFromExternalSignal, { once: true });
  }
  const timeoutMs = normalizeTimeout(process.env.KUAIPAO_IMAGE_TIMEOUT_MS);
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`${baseUrl}${endpoint}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${provider.apiKey}`,
        ...(options.headers || {})
      },
      signal: controller.signal
    });
    const text = await readProviderApiText(response);
    let payload = {};
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch (error) {
        if (response.ok) throw error;
      }
    }

    if (!response.ok) {
      const message = extractProviderApiErrorMessage(payload, text, response.status);
      const error = new Error(message);
      error.status = response.status;
      const endpointLabel =
        endpoint === "/images/edits"
          ? "参考图编辑接口"
          : endpoint === "/images/generations"
            ? "生图接口"
            : endpoint === "/responses"
              ? "Responses 接口"
              : endpoint === "/chat/completions"
                ? "Chat Completions 接口"
                : `${endpoint} 接口`;
      error.publicMessage = `${provider.name} ${endpointLabel}调用失败：${message}`;
      throw error;
    }

    return payload;
  } catch (error) {
    if (error.name === "AbortError") {
      error.publicMessage = `生图请求超过 ${Math.round(timeoutMs / 1000)} 秒仍未完成。可以降低尺寸或质量后重试，或在 .env 中调大 KUAIPAO_IMAGE_TIMEOUT_MS。`;
      error.status = 504;
    } else if (error instanceof SyntaxError) {
      error.publicMessage = "中转接口返回了无法解析的结果。";
      error.status = 502;
    } else if (isLikelyImageProviderConnectionError(error)) {
      error.publicMessage = buildImageProviderConnectionErrorMessage(provider, endpoint);
      error.status = 502;
    }
    throw error;
  } finally {
    externalSignal?.removeEventListener("abort", abortFromExternalSignal);
    clearTimeout(timeout);
  }
}

function formatImageResponse(payload, outputFormat, mode) {
  const firstImage = payload.data?.[0];
  const b64 = firstImage?.b64_json;
  const url = firstImage?.url;
  if (!b64 && !url) {
    const error = new Error("Missing image data");
    error.status = 502;
    error.publicMessage = "中转接口没有返回图片数据。";
    throw error;
  }

  const mimeType = outputFormat === "jpeg" ? "image/jpeg" : `image/${outputFormat}`;
  return {
    imageDataUrl: b64 ? `data:${mimeType};base64,${b64}` : "",
    imageUrl: url || "",
    mimeType,
    usage: payload.usage || null,
    mode
  };
}

function normalizeSize(value) {
  const size = String(value || "auto").trim();
  if (size === "auto") return "auto";
  return /^\d{2,5}x\d{2,5}$/.test(size) ? size : "auto";
}

// 部分供应商（如快跑 gpt-image-2.6-flare）要求图片宽高必须是 16 的倍数，
// 这里对这类供应商把 1365x1024 之类的尺寸对齐到最近的 16 倍数，避免请求被 400 拒绝。
const IMAGE_PROVIDER_SIZE_ALIGNMENT = {
  kuaipao: 16,
  kuaipao2: 16
};

function normalizeImageSizeForProvider(provider, value) {
  const size = normalizeSize(value);
  if (size === "auto") return size;
  const providerId = String(provider?.id || "").trim().toLowerCase();
  const alignment = IMAGE_PROVIDER_SIZE_ALIGNMENT[providerId] || 0;
  if (!alignment) return size;
  const [width, height] = size.split("x").map((item) => Number(item));
  const align = (num) => Math.max(alignment, Math.round(num / alignment) * alignment);
  return `${align(width)}x${align(height)}`;
}

function normalizeOption(value, allowed, fallback) {
  const item = String(value || fallback).trim();
  return allowed.includes(item) ? item : fallback;
}

function normalizeTimeout(value) {
  const timeout = Number(value || 1800000);
  if (!Number.isFinite(timeout)) return 1800000;
  return Math.min(Math.max(timeout, 60000), 3600000);
}

// 判断某次供应商调用失败是否由“供应商自身问题”引起（区别于用户图片问题）。
// 判断依据：HTTP 状态码 + 错误信息关键词。5xx / 429 / 408 / 连接类错误 / 超时
// / 401 / 403 / 404 视为供应商自身原因；4xx 中明确指向图片内容本身的
// （图片无法解析、内容违规、格式不支持等）视为用户图片问题。
function isProviderCausedAttemptFailure(attempt) {
  if (!attempt || !attempt.provider) return false;
  if (attempt.status === "aborted") return false;
  const status = Number(attempt.statusCode) || 0;
  const message = String(attempt.message || "").toLowerCase();
  const hasInfrastructureKeyword =
    /fetch failed|econn|network|socket|timed out|timeout|gateway|upstream|unavailable|internal server|bad gateway|service temporarily|temporarily unavailable|html|tengine|nginx|cloudflare|could not|too many requests|quota|rate limit|insufficient|billing|payment|balance|account|server error/i.test(
      message
    );
  if (status >= 500 || status === 429 || status === 408) return true;
  if (hasInfrastructureKeyword) return true;
  if (status === 401 || status === 403 || status === 404) return true;
  if (status >= 400 && status < 500) {
    const userInputKeyword =
      /image|photo|reference|input_image|attachment|file|invalid_request_error|content|moderation|safety|violat|banned|bad request|unsupported image|corrupt|decod|too large|安全|政策|被拦截|不适合|违规|审核|不安全|not allowed|policy/i.test(
        message
      );
    return !userInputKeyword;
  }
  return false;
}

// 记录一次供应商调用结果：成功即视为恢复（清空累计错误）；失败且属于供应商
// 自身原因时记入滚动窗口，供降级判断使用。用户图片问题不计入降级。
function recordImageProviderHealth(providerId, { succeeded = false, attempt = null } = {}) {
  if (!providerId) return;
  if (succeeded) {
    providerHealthState.delete(providerId);
    return;
  }
  if (!isProviderCausedAttemptFailure(attempt)) return;
  const now = nowMs();
  const entry = providerHealthState.get(providerId) || { failures: [] };
  entry.failures.push({ at: now });
  providerHealthState.set(providerId, entry);
  pruneImageProviderHealth(now);
}

function pruneImageProviderHealth(now = nowMs()) {
  for (const [providerId, entry] of providerHealthState) {
    entry.failures = entry.failures.filter((item) => now - item.at < IMAGE_PROVIDER_DEMOTION_WINDOW_MS);
    if (!entry.failures.length) providerHealthState.delete(providerId);
  }
}

function isImageProviderDemoted(providerId, now = nowMs()) {
  const entry = providerHealthState.get(providerId);
  if (!entry || !entry.failures.length) return false;
  return entry.failures.filter((item) => now - item.at < IMAGE_PROVIDER_DEMOTION_WINDOW_MS).length >= IMAGE_PROVIDER_DEMOTION_THRESHOLD;
}

// 按健康状态稳定重排：未降级的保持原配置顺序在前，已降级的全部排到最后。
function orderImageProvidersByHealth(providers) {
  const healthy = [];
  const demoted = [];
  for (const provider of providers) {
    (isImageProviderDemoted(provider.id) ? demoted : healthy).push(provider);
  }
  return healthy.concat(demoted);
}

function getImageProviderHealthView(providerId) {
  const entry = providerHealthState.get(providerId);
  const now = nowMs();
  const failures = Array.isArray(entry?.failures)
    ? entry.failures.filter((item) => now - item.at < IMAGE_PROVIDER_DEMOTION_WINDOW_MS)
    : [];
  return {
    degraded: isImageProviderDemoted(providerId, now),
    failureCount: failures.length,
    threshold: IMAGE_PROVIDER_DEMOTION_THRESHOLD,
    windowMs: IMAGE_PROVIDER_DEMOTION_WINDOW_MS,
    failures: failures.map((item) => ({ at: new Date(item.at).toISOString() }))
  };
}

function normalizeClientPlatform(value) {
  const next = String(value || "").trim().toLowerCase();
  if (["miniprogram", "mini-program", "mini_program", "weapp", "wechat-miniprogram"].includes(next)) return "miniprogram";
  return "web";
}

function resolveRequestClientPlatform(req) {
  const headerValue = req?.get?.("x-client-platform") || req?.headers?.["x-client-platform"] || "";
  const bodyValue = req?.body?.clientPlatform || req?.body?.client_platform || "";
  if (String(headerValue || bodyValue).trim()) return normalizeClientPlatform(headerValue || bodyValue);
  const userAgent = String(req?.get?.("user-agent") || "");
  if (/miniprogram/i.test(userAgent)) return "miniprogram";
  return "web";
}

function getPlatformImageProviderIds(platform = "web") {
  const normalizedPlatform = normalizeClientPlatform(platform);
  if (normalizedPlatform === "miniprogram") {
    const configured = String(process.env.MINIPROGRAM_IMAGE_API_PROVIDERS ?? "").trim();
    if (!configured) return parseProviderIdList(process.env.IMAGE_API_PROVIDERS);
    return parseProviderIdList(configured);
  }
  return parseProviderIdList(process.env.IMAGE_API_PROVIDERS);
}

function getImageProviders(platform = "web") {
  const normalizedPlatform = normalizeClientPlatform(platform);
  const priorityIds = getPlatformImageProviderIds(normalizedPlatform);
  const priorityIdSet = new Set(priorityIds);
  const miniProgramIds = normalizedPlatform === "miniprogram"
    ? priorityIdSet
    : new Set(getPlatformImageProviderIds("miniprogram"));
  const mergedProviders = mergeConfiguredProviders(getEnvImageProviders(), readStoredApiProvidersSync());
  const providers = mergedProviders
    .filter((provider) => provider.enabled !== false && isUsableApiKey(provider.apiKey) && provider.baseUrl)
    .filter((provider) => {
      if (normalizedPlatform === "miniprogram") return priorityIdSet.has(provider.id);
      return priorityIdSet.has(provider.id) || !miniProgramIds.has(provider.id);
    })
    .map((provider) => ({
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      model: provider.model,
      route: provider.route || "images",
      visionModel: provider.visionModel || DEFAULT_SUBJECT_CLASSIFIER_MODEL
    }));
  const providerMap = new Map(providers.map((provider) => [provider.id, provider]));
  const ordered = [];
  priorityIds.forEach((id) => {
    const matched = providerMap.get(id);
    if (!matched) return;
    ordered.push(matched);
    providerMap.delete(id);
  });
  providerMap.forEach((provider) => ordered.push(provider));
  return orderImageProvidersByHealth(ordered);
}

function getEnvImageProviders() {
  const ids = Array.from(new Set([
    ...getPlatformImageProviderIds("web"),
    ...getPlatformImageProviderIds("miniprogram")
  ]));
  const providers = ids.map(readConfiguredProvider).filter(Boolean);
  const legacy = readLegacyKuaipaoProvider();
  if (legacy && !providers.some((provider) => provider.id === legacy.id)) providers.unshift(legacy);
  return providers;
}

function readConfiguredProvider(id) {
  const key = providerEnvKey(id);
  const apiKey = process.env[`IMAGE_API_${key}_KEY`];
  const baseUrl = normalizeApiProviderBaseUrl(process.env[`IMAGE_API_${key}_BASE_URL`]);
  const enabled = normalizeApiProviderEnabled(process.env[`IMAGE_API_${key}_ENABLED`], true);
  if ((!isUsableApiKey(apiKey) || !baseUrl) && enabled) return null;
  return {
    id,
    name: process.env[`IMAGE_API_${key}_NAME`] || id,
    baseUrl,
    apiKey,
    model: process.env[`IMAGE_API_${key}_MODEL`] || process.env.OPENAI_IMAGE_MODEL || "gpt-image-2",
    route: normalizeApiProviderRoute(process.env[`IMAGE_API_${key}_ROUTE`], "images"),
    visionModel: process.env[`IMAGE_API_${key}_VISION_MODEL`] || process.env.OPENAI_VISION_MODEL || DEFAULT_SUBJECT_CLASSIFIER_MODEL,
    enabled
  };
}

function formatFlexibleImageResponse(payload, outputFormat, mode) {
  const extracted = extractImageCandidateFromPayload(payload, outputFormat);
  if (!extracted.imageDataUrl && !extracted.imageUrl) {
    const error = new Error("Missing image data");
    error.status = 502;
    error.publicMessage = "中转接口没有返回图片数据。";
    throw error;
  }

  return {
    imageDataUrl: extracted.imageDataUrl || "",
    imageUrl: extracted.imageUrl || "",
    mimeType: extracted.mimeType || mimeTypeForOutputFormat(outputFormat),
    usage: payload.usage || null,
    mode
  };
}

function extractImageCandidateFromPayload(payload, outputFormat) {
  return (
    extractImageCandidate(payload?.data?.[0], outputFormat, "data") ||
    extractImageCandidate(payload?.output, outputFormat, "output") ||
    extractImageCandidate(payload?.choices, outputFormat, "choices") ||
    extractImageCandidate(payload, outputFormat, "payload") ||
    { imageDataUrl: "", imageUrl: "", mimeType: mimeTypeForOutputFormat(outputFormat) }
  );
}

function extractImageCandidate(value, outputFormat, keyHint = "") {
  if (!value) return null;

  if (typeof value === "string") {
    return extractImageCandidateFromString(value, outputFormat, keyHint);
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractImageCandidate(item, outputFormat, keyHint);
      if (found) return found;
    }
    return null;
  }

  if (typeof value !== "object") return null;

  if (typeof value.url === "string") {
    const directUrl = extractImageCandidateFromString(value.url, outputFormat, "url");
    if (directUrl) return directUrl;
  }

  if (typeof value.b64_json === "string") {
    const directB64 = extractImageCandidateFromString(value.b64_json, outputFormat, "b64_json");
    if (directB64) return directB64;
  }

  if (typeof value.result === "string" || (value.result && typeof value.result === "object")) {
    const directResult = extractImageCandidate(value.result, outputFormat, "result");
    if (directResult) return directResult;
  }

  if (typeof value.image_url === "string" || (value.image_url && typeof value.image_url === "object")) {
    const imageUrl = extractImageCandidate(value.image_url, outputFormat, "image_url");
    if (imageUrl) return imageUrl;
  }

  if (typeof value.output_text === "string") {
    const outputText = extractImageCandidateFromString(value.output_text, outputFormat, "output_text");
    if (outputText) return outputText;
  }

  if (typeof value.text === "string") {
    const textCandidate = extractImageCandidateFromString(value.text, outputFormat, "text");
    if (textCandidate) return textCandidate;
  }

  if (typeof value.content === "string" || Array.isArray(value.content)) {
    const contentCandidate = extractImageCandidate(value.content, outputFormat, "content");
    if (contentCandidate) return contentCandidate;
  }

  for (const [nextKey, nextValue] of Object.entries(value)) {
    if (["url", "b64_json", "result", "image_url", "output_text", "text", "content", "input", "messages"].includes(nextKey)) continue;
    const found = extractImageCandidate(nextValue, outputFormat, nextKey);
    if (found) return found;
  }

  return null;
}

function extractImageCandidateFromString(value, outputFormat, keyHint = "") {
  const text = String(value || "").trim();
  if (!text) return null;

  if (/^data:image\//i.test(text)) {
    return {
      imageDataUrl: text,
      imageUrl: "",
      mimeType: String(text.match(/^data:(image\/[^;]+);/i)?.[1] || mimeTypeForOutputFormat(outputFormat))
    };
  }

  if (/^https?:\/\//i.test(text)) {
    return {
      imageDataUrl: "",
      imageUrl: text,
      mimeType: mimeTypeForOutputFormat(outputFormat)
    };
  }

  const dataUrlMatch = text.match(/data:image\/[^;]+;base64,[A-Za-z0-9+/=\r\n]+/i);
  if (dataUrlMatch) {
    return extractImageCandidateFromString(dataUrlMatch[0], outputFormat, "data_url");
  }

  const markdownUrlMatch = text.match(/!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/i);
  if (markdownUrlMatch?.[1]) {
    return {
      imageDataUrl: "",
      imageUrl: markdownUrlMatch[1],
      mimeType: mimeTypeForOutputFormat(outputFormat)
    };
  }

  const plainUrlMatch = text.match(/https?:\/\/[^\s"'`<>()]+/i);
  if (plainUrlMatch?.[0]) {
    return {
      imageDataUrl: "",
      imageUrl: plainUrlMatch[0],
      mimeType: mimeTypeForOutputFormat(outputFormat)
    };
  }

  const normalizedKey = String(keyHint || "").trim().toLowerCase();
  if ((normalizedKey.includes("b64") || normalizedKey.includes("base64") || normalizedKey === "result" || normalizedKey === "data") && looksLikeBase64ImageData(text)) {
    const base64 = text.replace(/\s+/g, "");
    return {
      imageDataUrl: `data:${mimeTypeForOutputFormat(outputFormat)};base64,${base64}`,
      imageUrl: "",
      mimeType: mimeTypeForOutputFormat(outputFormat)
    };
  }

  return null;
}

function looksLikeBase64ImageData(value) {
  const text = String(value || "").replace(/\s+/g, "");
  return text.length >= 128 && text.length % 4 === 0 && /^[A-Za-z0-9+/=]+$/.test(text);
}

function readLegacyKuaipaoProvider() {
  const apiKey = process.env.KUAIPAO_API_KEY || process.env.OPENAI_API_KEY;
  if (!isUsableApiKey(apiKey)) return null;
  return {
    id: "kuaipao",
    name: "蹇窇",
    baseUrl: normalizeApiProviderBaseUrl(process.env.KUAIPAO_BASE_URL || "https://kuaipao.pro/v1"),
    apiKey,
    model: process.env.OPENAI_IMAGE_MODEL || "gpt-image-2",
    route: "images",
    visionModel: process.env.OPENAI_VISION_MODEL || DEFAULT_SUBJECT_CLASSIFIER_MODEL,
    enabled: true
  };
}

function resolveImageProvider(requestedId, providers, settings = null) {
  if (!providers.length) return null;
  const id = normalizeImageProviderId(requestedId, providers) || getDefaultProviderId(providers, settings);
  return providers.find((provider) => provider.id === id) || providers[0];
}

function getProviderFallbackChain(requestedId, providers, settings = null) {
  const selected = resolveImageProvider(requestedId, providers, settings);
  if (!selected) return [];
  const explicitId = normalizeImageProviderId(requestedId, providers);
  if (explicitId || getImageProviderFailoverMode() === "stop") return [selected];

  return [selected]
    .concat(providers.filter((provider) => provider.id !== selected.id))
    .filter((provider, index, list) => list.findIndex((item) => item.id === provider.id) === index);
}

function getDefaultProviderId(providers, settings = null) {
  return providers[0]?.id || "";
}

function isLikelyImageProviderConnectionError(error) {
  if (!error || error.name === "AbortError" || error instanceof SyntaxError) return false;
  const message = String(error.message || "").toLowerCase();
  const causeCode = String(error.cause?.code || "").toUpperCase();
  return (
    error instanceof TypeError ||
    message === "fetch failed" ||
    message.includes("econn") ||
    message.includes("network") ||
    message.includes("socket") ||
    message.includes("timed out") ||
    causeCode === "ECONNREFUSED" ||
    causeCode === "ECONNRESET" ||
    causeCode === "ENOTFOUND" ||
    causeCode === "EAI_AGAIN" ||
    causeCode === "ETIMEDOUT" ||
    causeCode === "UND_ERR_CONNECT_TIMEOUT" ||
    causeCode === "UND_ERR_HEADERS_TIMEOUT" ||
    causeCode === "UND_ERR_SOCKET"
  );
}

function buildImageProviderConnectionErrorMessage(provider, endpoint) {
  const label =
    endpoint === "/images/edits"
      ? "参考图编辑接口"
      : endpoint === "/images/generations"
        ? "生图接口"
        : endpoint === "/responses"
          ? "Responses 接口"
          : endpoint === "/chat/completions"
            ? "Chat Completions 接口"
            : `${endpoint} 接口`;
  return `${provider.name} ${label}连接失败，请检查网络、接口地址和密钥配置，或稍后再试。`;
}

function appendImageFailoverSummary(message) {
  const base = String(message || "").trim() || "图片生成失败，请稍后再试。";
  if (base.includes("已尝试切换备用供应商")) return base;
  return `${base} 已尝试切换备用供应商，但当前配置的供应商都未成功响应。`;
}

function providerEnvKey(id) {
  return String(id || "").trim().replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
}

function isUsableApiKey(apiKey) {
  return Boolean(
    apiKey &&
      apiKey !== "your_openai_api_key_here" &&
      apiKey !== "your_kuaipao_api_key_here" &&
      apiKey !== "your_kuaipao_nano2_api_key_here" &&
      apiKey !== "your_duckcoding_api_key_here"
  );
}

async function saveStyles(styles) {
  const storedStyles = styles.map((style) => ({
    id: String(style?.id || "").trim(),
    title: normalizeStyleTitle(style?.title, normalizeTags(style?.tags).join(" / ") || style?.id),
    tags: normalizeTags(style?.tags),
    subjectType: normalizeStyleSubjectType(style?.subjectType, style),
    drawCardEnabled: normalizeDrawCardEnabled(style?.drawCardEnabled, true),
    drawCardWeight: normalizeDrawCardWeight(style?.drawCardWeight),
    image: String(style?.image || "/style-previews/default/cover.svg").trim() || "/style-previews/default/cover.svg",
    imageUpdatedAt: style?.imageUpdatedAt || null,
    prompt: String(style?.prompt || ""),
    useStyleImageAsReference: Boolean(style?.useStyleImageAsReference),
    styleReferenceImages: normalizeStyleReferenceImages(style?.styleReferenceImages)
  }));
  await writeFile(dataPath, `${JSON.stringify(storedStyles, null, 2)}\n`, "utf-8");
  await syncMiniProgram(storedStyles);
}

async function syncMiniProgram(styles) {
  await mkdir(path.dirname(miniDataPath), { recursive: true });
  await mkdir(miniImageRoot, { recursive: true });
  const miniStyles = await Promise.all(
    styles.map(async (style, index) => {
      const miniImage = await ensureMiniImage(style, getStyleGalleryImage(style));
      return {
        id: style.id,
        sort: index,
        title: normalizeStyleTitle(style.title, normalizeTags(style.tags).join(" / ") || style.id),
        tags: normalizeTags(style.tags),
        subjectType: normalizeStyleSubjectType(style.subjectType, style),
        drawCardEnabled: normalizeDrawCardEnabled(style.drawCardEnabled, true),
        drawCardWeight: normalizeDrawCardWeight(style.drawCardWeight),
        image: miniImage,
        prompt: String(style.prompt || ""),
        useStyleImageAsReference: Boolean(style.useStyleImageAsReference)
      };
    })
  );
  const js = `const styles = ${JSON.stringify(miniStyles, null, 2)};\n\nmodule.exports = {\n  styles\n};\n`;
  await writeFile(miniDataPath, js, "utf-8");
}

async function ensureMiniImage(style, image = style.image) {
  const previewPath = getPreviewFilePath(image);
  if (!previewPath) {
    await deleteMiniImage(style.id);
    return "";
  }

  const ext = path.extname(previewPath).toLowerCase();
  const mimeType = mimeForExtension(ext);
  if (!mimeType || !(await fileExists(previewPath))) {
    await deleteMiniImage(style.id);
    return "";
  }

  if (mimeType === "image/svg+xml") {
    const targetPath = path.join(miniImageRoot, `${style.id}.svg`);
    await rm(path.join(miniImageRoot, `${style.id}.jpg`), { force: true });
    if (await shouldUpdateMiniImage(previewPath, targetPath)) {
      await mkdir(miniImageRoot, { recursive: true });
      await copyFile(previewPath, targetPath);
    }
    return `/images-small/${style.id}.svg`;
  }

  const targetPath = path.join(miniImageRoot, `${style.id}.jpg`);
  await rm(path.join(miniImageRoot, `${style.id}.svg`), { force: true });
  if (!(await shouldCompressMiniImage(previewPath, targetPath))) return `/images-small/${style.id}.jpg`;

  await compressMiniImage(style.id, previewPath, mimeType);
  return `/images-small/${style.id}.jpg`;
}

async function getWebGalleryImage(style) {
  const safeId = String(style?.id || "").trim();
  const originalImage = getStyleGalleryImage(style);
  if (!safeId) {
    return originalImage;
  }

  if (await fileExists(path.join(miniImageRoot, `${safeId}.jpg`))) {
    return `/images-small/${safeId}.jpg`;
  }

  if (await fileExists(path.join(miniImageRoot, `${safeId}.svg`))) {
    return `/images-small/${safeId}.svg`;
  }

  return originalImage;
}

function getStyleGalleryImage(style) {
  const image = String(style?.image || "").trim();
  return image || "/style-previews/default/cover.svg";
}

async function buildStyleResponse(style) {
  const galleryImage = await getWebGalleryImage(style);
  return {
    ...style,
    galleryImage,
    styleReferenceImages: normalizeStyleReferenceImages(style.styleReferenceImages)
  };
}

async function saveStyleExampleImage(style, bytes, mimeType) {
  const ext = extensionForMime(mimeType);
  const styleId = String(style?.id || "").trim();
  if (!styleId || !bytes?.length) throw new Error("UNSUPPORTED_IMAGE_TYPE");

  const dir = path.join(previewRoot, styleId);
  const filename = `cover.${ext}`;
  const imageUrl = `/style-previews/${styleId}/${filename}`;
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, filename), bytes);
  style.image = imageUrl;
  style.imageUpdatedAt = new Date().toISOString();
  return style;
}

async function shouldCompressMiniImage(sourcePath, targetPath) {
  return shouldUpdateMiniImage(sourcePath, targetPath);
}

async function shouldUpdateMiniImage(sourcePath, targetPath) {
  if (!(await fileExists(targetPath))) return true;
  const [sourceInfo, targetInfo] = await Promise.all([stat(sourcePath), stat(targetPath)]);
  return sourceInfo.mtimeMs > targetInfo.mtimeMs;
}

async function compressMiniImage(styleId, sourcePath, mimeType) {
  if (mimeType === "image/svg+xml") return;
  const targetPath = path.join(miniImageRoot, `${styleId}.jpg`);
  await mkdir(miniImageRoot, { recursive: true });

  const sharp = await loadSharpModule();
  if (!sharp) throw new Error("SHARP_UNAVAILABLE");
  await sharp(sourcePath)
    .resize({
      width: 480,
      height: 480,
      fit: "inside",
      withoutEnlargement: true
    })
    .jpeg({ quality: 56 })
    .toFile(targetPath);
}

async function writeStyleCoverImage(styleId, dir, bytes, mimeType) {
  if (mimeType === "image/svg+xml") {
    const filename = "cover.svg";
    await writeFile(path.join(dir, filename), bytes);
    return `/style-previews/${styleId}/${filename}`;
  }

  const sharp = await loadSharpModule();
  if (sharp) {
    const filename = "cover.webp";
    await sharp(bytes)
      .resize({
        width: 512,
        height: 512,
        fit: "inside",
        withoutEnlargement: true
      })
      .webp({ quality: 80 })
      .toFile(path.join(dir, filename));
    return `/style-previews/${styleId}/${filename}`;
  }

  const ext = extensionForMime(mimeType);
  const filename = `cover.${ext}`;
  await writeFile(path.join(dir, filename), bytes);
  return `/style-previews/${styleId}/${filename}`;
}

function getPreviewFilePath(imagePath) {
  const normalized = String(imagePath || "");
  const relative = normalized.replace(/^\/+/, "");

  if (!normalized) return "";
  if (normalized.startsWith("/style-previews/")) return path.join(rootDir, "public", relative);
  if (normalized.startsWith("/images-small/")) return path.join(rootDir, "wechat-miniprogram", "miniprogram", relative);
  return "";
}

async function deleteMiniImage(styleId) {
  await rm(path.join(miniImageRoot, `${styleId}.jpg`), { force: true });
  await rm(path.join(miniImageRoot, `${styleId}.svg`), { force: true });
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function normalizeTags(value) {
  const raw = Array.isArray(value) ? value : String(value || "").split(/[,锛屻€乗n]/);
  return [...new Set(raw.map((item) => String(item).trim()).filter(Boolean))];
}

function normalizeStyleTitle(value, fallback = "") {
  const title = String(value || "").trim().replace(/\s+/g, " ");
  if (title) return title.slice(0, 40);
  return String(fallback || "").trim().replace(/\s+/g, " ").slice(0, 40);
}

// 风格自带参考图按顺序保存为 /style-previews/<styleId>/... 的地址列表。
function normalizeStyleReferenceImages(value) {
  const raw = Array.isArray(value) ? value : [];
  const urls = [];
  for (const item of raw) {
    const url = String(item || "").trim();
    if (!url.startsWith("/style-previews/")) continue;
    if (urls.includes(url)) continue;
    urls.push(url);
    if (urls.length >= STYLE_REFERENCE_IMAGES_MAX) break;
  }
  return urls;
}

function extensionForMime(mimeType) {
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/webp") return "webp";
  if (mimeType === "image/svg+xml") return "svg";
  return "png";
}

function mimeForExtension(ext) {
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".svg") return "image/svg+xml";
  return "";
}

function loadLocalEnv() {
  if (!existsSync(localEnvPath)) return;

  const lines = readFileSync(localEnvPath, "utf-8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator === -1) continue;
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim().replace(/^["']|["']$/g, "");
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}
