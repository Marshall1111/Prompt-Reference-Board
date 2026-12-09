import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { createPrintStore } from "../server/print-store.js";

test("print presets can be created, listed, updated and deleted", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "print-presets-"));
  const store = createPrintStore({ dbPath: path.join(dir, "orders.sqlite") });
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));

  assert.deepEqual(store.listPrintPresets(), []);

  const created = store.createPrintPreset("CP1500-6寸-国产相纸", { media: "na_index-4x6_4x6in" });
  assert.equal(created.name, "CP1500-6寸-国产相纸");
  assert.deepEqual(created.config, { media: "na_index-4x6_4x6in" });
  assert.equal(store.listPrintPresets().length, 1);

  const updated = store.updatePrintPreset(created.id, {
    name: "CP1500-6寸-原装相纸",
    config: { media: "na_index-4x6_4x6in", print_seconds_per_sheet: 60 }
  });
  assert.equal(updated.name, "CP1500-6寸-原装相纸");
  assert.equal(updated.config.print_seconds_per_sheet, 60);
  assert.equal(store.readPrintPreset(created.id).name, "CP1500-6寸-原装相纸");

  assert.throws(
    () => store.createPrintPreset("CP1500-6寸-原装相纸", {}),
    /UNIQUE|unique|constraint/i
  );
  assert.equal(store.updatePrintPreset("missing", { name: "x" }), null);

  assert.equal(store.deletePrintPreset(created.id), true);
  assert.equal(store.readPrintPreset(created.id), null);
});
