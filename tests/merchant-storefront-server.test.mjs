// Use real session, checkout and download handlers, with isolated data and no AI calls.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, cp, symlink, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:net";
import sharp from "sharp";

test("a store owner can scan their own code, place an onsite order and unlock the original", async (t) => {
  const project = fileURLToPath(new URL("../", import.meta.url));
  const root = await mkdtemp(path.join(tmpdir(), "merchant-storefront-test-"));
  let child;
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => { child.once("exit", resolve); child.kill(); });
    }
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(path.join(root, "data"));
  await cp(path.join(project, "server"), path.join(root, "server"), { recursive: true });
  await cp(path.join(project, "shared"), path.join(root, "shared"), { recursive: true });
  await symlink(path.join(project, "node_modules"), path.join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  await writeFile(path.join(root, "package.json"), '{"type":"module"}');
  await writeFile(path.join(root, "seed.mjs"), `
    import { randomUUID } from 'node:crypto';
    import { fileURLToPath } from 'node:url';
    import { createCommerceStore } from './server/commerce-store.js';
    import { createOrderStore } from './server/order-store.js';
    const dbPath = fileURLToPath(new URL('./data/orders.sqlite', import.meta.url));
    createOrderStore({ dbPath });
    const commerce = createCommerceStore({ dbPath });
    const owner = commerce.createOrGetWebAccount({ openId: 'isolated-owner', visitorId: randomUUID(), signupCredits: 10 });
    commerce.setStoreOwner(owner.id, true, 'test-store-wechat', '测试店');
    const storeCode = commerce.getOrCreateReferralLink(owner.id).token;
    console.log(JSON.stringify({ owner, storeCode, sessionId: commerce.createUserSession(owner.id).id }));
  `);
  const { stdout } = await promisify(execFile)(process.execPath, [path.join(root, "seed.mjs")], { windowsHide: true });
  const fixture = JSON.parse(stdout);
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  child = spawn(process.execPath, ["server/index.js"], {
    cwd: root, windowsHide: true,
    env: { ...process.env, PORT: String(port), WECHAT_ALERT_LOG_ONLY: "true", BODY_BOOK_GENERATION_MODE: "mock" }
  });
  await new Promise((resolve, reject) => {
    let logs = "";
    const timeout = setTimeout(() => reject(new Error(`Server did not start: ${logs}`)), 15000);
    child.stderr.on("data", (chunk) => { logs += chunk; });
    child.stdout.on("data", (chunk) => {
      logs += chunk;
      if (logs.includes("Prompt gallery listening")) { clearTimeout(timeout); resolve(); }
    });
    child.once("error", (error) => { clearTimeout(timeout); reject(error); });
    child.once("exit", () => { clearTimeout(timeout); reject(new Error(`Server exited: ${logs}`)); });
  });
  const base = `http://127.0.0.1:${port}`;
  const workbench = { Cookie: `pg_user_session=${fixture.sessionId}` };
  const post = (url, body, headers) => fetch(base + url, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });

  // Warm the workbench visitor cache before the owner scans their code.
  assert.equal((await fetch(base + "/api/merchant/tasks", { headers: workbench })).status, 200);
  const visitorId = randomUUID();
  const storefront = { Cookie: `${workbench.Cookie}; pg_visitor=${visitorId}` };
  const scan = await post("/api/public/store-owner/claim", { invite: fixture.storeCode }, storefront);
  assert.equal(scan.status, 200, "the owner can claim their own storefront");
  const storeContext = await scan.json();
  assert.equal(storeContext.storeOwnerAccountId, fixture.owner.id);
  assert.equal(storeContext.storeOwnerName, "测试店");
  for (const [action, field] of [["visit", "recorded"], ["capture", "captured"]]) {
    const referral = await post(`/api/referrals/${action}`, { token: fixture.storeCode }, storefront);
    assert.equal(referral.status, 200);
    assert.equal((await referral.json())[field], false, "own storefront is not a referral");
  }

  // Seed a completed image so the rest of the workflow never calls an AI provider.
  const jobId = randomUUID();
  const original = await sharp({ create: { width: 100, height: 100, channels: 3, background: "blue" } }).png().toBuffer();
  const timestamp = new Date().toISOString();
  await mkdir(path.join(root, "data", "image-jobs"), { recursive: true });
  await mkdir(path.join(root, "data", "private-generated-images"), { recursive: true });
  await writeFile(path.join(root, "data", "image-jobs", `${jobId}.json`), JSON.stringify({
    jobId, visibility: "public", status: "succeeded", experienceType: "draw-card",
    ownerAccountId: fixture.owner.id, ownerVisitorId: visitorId, styleName: "测试风格",
    createdAt: timestamp, completedAt: timestamp, result: { imageUrl: `/generated-images/${jobId}.png` }
  }));
  await writeFile(path.join(root, "data", "private-generated-images", `${jobId}.png`), original);
  const orderResponse = await post("/api/orders", { experienceType: "draw-card", fulfillmentMode: "onsite", jobIds: [jobId] }, storefront);
  const checkout = await orderResponse.json();
  assert.equal(orderResponse.status, 201, JSON.stringify(checkout));
  const { order, payment } = checkout;
  assert.equal(payment.mode, "offline");
  const pendingTasks = await (await fetch(base + "/api/merchant/tasks", { headers: workbench })).json();
  const pending = pendingTasks.items.find((task) => task.taskNo === order.orderNo);
  assert.equal(pending?.canConfirm, true, "the owner's order is in the store workbench");
  const before = await fetch(base + `/api/merchant/jobs/${jobId}/original`, { headers: workbench });
  assert.equal(before.status, 403, "the original stays locked until confirmation");
  assert.match((await before.json()).message, /确认收款/);
  const confirmed = await post(`/api/merchant/tasks/${order.orderNo}/confirm`, {}, workbench);
  assert.equal(confirmed.status, 200, "the owner can confirm their store's order");
  const unlockedTasks = await (await fetch(base + "/api/merchant/tasks", { headers: workbench })).json();
  const unlocked = unlockedTasks.items.find((task) => task.taskNo === order.orderNo);
  assert.equal(unlocked?.paymentStatus, "paid");
  assert.equal(unlocked?.originalLocked, false);
  const originalResponse = await fetch(base + unlocked.images[0].originalUrl, { headers: workbench });
  assert.equal(originalResponse.status, 200, "the original is immediately available");
  assert.deepEqual(Buffer.from(await originalResponse.arrayBuffer()), original);
});
