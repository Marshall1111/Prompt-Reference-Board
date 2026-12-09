import React, { useEffect, useState } from "react";

const PROFILE_FIELDS = [
  { key: "sheet_width_mm", label: "纸张宽度 (mm)", step: "0.01" },
  { key: "sheet_height_mm", label: "纸张高度 (mm)", step: "0.01" },
  { key: "piece_width_mm", label: "成品宽度 (mm)", step: "0.01" },
  { key: "piece_height_mm", label: "成品高度 (mm)", step: "0.01" },
  { key: "gap_mm", label: "成品间距 (mm)", step: "0.01" },
  { key: "print_x0_mm", label: "可打印区左边界 (mm)", step: "0.001" },
  { key: "print_x1_mm", label: "可打印区右边界 (mm)", step: "0.001" },
  { key: "print_y0_mm", label: "可打印区上边界 (mm)", step: "0.001" },
  { key: "print_y1_mm", label: "可打印区下边界 (mm)", step: "0.001" }
];

const CALIBRATION_FIELDS = [
  { key: "scale_x", label: "横向缩放", step: "0.001" },
  { key: "scale_y", label: "纵向缩放", step: "0.001" },
  { key: "offset_x_mm", label: "横向偏移 (mm)", step: "0.01" },
  { key: "offset_y_mm", label: "纵向偏移 (mm)", step: "0.01" },
  { key: "print_seconds_per_sheet", label: "每张出纸耗时 (秒)", step: "1" }
];

const COLOR_FIELDS = [
  { key: "brightness", label: "亮度", step: "0.01" },
  { key: "contrast", label: "对比度", step: "0.01" },
  { key: "saturation", label: "饱和度", step: "0.01" },
  { key: "sharpen", label: "额外锐化（0 关闭）", step: "0.1" }
];

// 与服务端 DEFAULT_PRINT_COLOR 保持一致；预设值来自与佳能官方软件成品的对比。
// 锐化默认 0：盒子本身已有一次 UnsharpMask，服务端再叠加会过锐。
const CANON_COLOR_PRESET = { brightness: 0.96, contrast: 1.12, saturation: 1.25, sharpen: 0 };

// 与服务端 DEFAULT_PRINT_GUIDE 保持一致。
const GUIDE_DEFAULTS = { enabled: true, color: "#BEBEBE", width_px: 2 };

async function readJson(response) {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.message || `请求失败（${response.status}）`);
  return payload;
}

function toForm(config) {
  const profile = config?.profile || {};
  const color = config?.color || {};
  const form = {};
  for (const field of [...PROFILE_FIELDS, ...CALIBRATION_FIELDS]) {
    const source = PROFILE_FIELDS.some((item) => item.key === field.key) ? profile : config;
    form[field.key] = source?.[field.key] ?? "";
  }
  for (const field of COLOR_FIELDS) {
    form[field.key] = color[field.key] ?? CANON_COLOR_PRESET[field.key];
  }
  const guide = config?.guide || {};
  form.guide_enabled = guide.enabled !== false;
  form.guide_color = guide.color || GUIDE_DEFAULTS.color;
  form.guide_width_px = guide.width_px ?? GUIDE_DEFAULTS.width_px;
  form.media = config?.media || "";
  return form;
}

export default function PrintConfigDialog({ device, onClose, onSaved }) {
  const [form, setForm] = useState(null);
  const [meta, setMeta] = useState({ rev: 0, appliedRev: 0, serverSheetEnabled: false });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [presets, setPresets] = useState([]);
  const [presetId, setPresetId] = useState("");
  const [presetName, setPresetName] = useState("");
  const [presetBusy, setPresetBusy] = useState(false);

  useEffect(() => {
    let disposed = false;
    (async () => {
      try {
        const payload = await readJson(await fetch(`/api/admin/print-devices/${encodeURIComponent(device.deviceId)}/print-config`));
        if (disposed) return;
        setForm(toForm(payload.config));
        setMeta({
          rev: Number(payload.rev || 0),
          appliedRev: Number(payload.appliedRev || 0),
          serverSheetEnabled: Boolean(payload.serverSheetEnabled)
        });
      } catch (nextError) {
        if (!disposed) setError(nextError.message || "读取打印参数失败。");
      } finally {
        if (!disposed) setLoading(false);
      }
    })();
    return () => {
      disposed = true;
    };
  }, [device.deviceId]);

  useEffect(() => {
    let disposed = false;
    (async () => {
      try {
        const payload = await readJson(await fetch("/api/admin/print-presets"));
        if (!disposed) setPresets(Array.isArray(payload.presets) ? payload.presets : []);
      } catch {
        // 预设加载失败不影响当前设备参数的编辑与保存。
      }
    })();
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    if (!form) return undefined;
    let disposed = false;
    const timer = setTimeout(async () => {
      setPreviewing(true);
      setPreviewError("");
      try {
        const color = {};
        for (const field of COLOR_FIELDS) color[field.key] = form[field.key];
        const payload = await readJson(await fetch(`/api/admin/print-devices/${encodeURIComponent(device.deviceId)}/print-preview`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ color })
        }));
        if (!disposed) setPreview(payload);
      } catch (nextError) {
        if (!disposed) setPreviewError(nextError.message || "预览生成失败。");
      } finally {
        if (!disposed) setPreviewing(false);
      }
    }, 400);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [device.deviceId, form]);

  function updateField(key, value) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function applyCanonPreset() {
    setForm((current) => ({ ...current, ...CANON_COLOR_PRESET }));
  }

  function buildConfig() {
    if (!form) return null;
    const profile = {};
    for (const field of PROFILE_FIELDS) profile[field.key] = form[field.key];
    const color = {};
    for (const field of COLOR_FIELDS) color[field.key] = form[field.key];
    const config = {
      profile,
      color,
      guide: {
        enabled: Boolean(form.guide_enabled),
        color: form.guide_color,
        width_px: form.guide_width_px
      },
      media: form.media
    };
    for (const field of CALIBRATION_FIELDS) config[field.key] = form[field.key];
    return config;
  }

  function selectPreset(id) {
    setPresetId(id);
    const preset = presets.find((item) => item.id === id);
    if (preset) setPresetName(preset.name);
  }

  function loadPreset() {
    const preset = presets.find((item) => item.id === presetId);
    if (!preset) return;
    setForm(toForm(preset.config));
    setError("");
    setNotice(`已载入预设「${preset.name}」，确认参数后点“保存并下发”应用到当前设备。`);
  }

  async function savePreset(overwrite) {
    const name = presetName.trim();
    if (!name) {
      setError("请填写预设名称。");
      return;
    }
    const config = buildConfig();
    if (!config) return;
    setPresetBusy(true);
    setError("");
    setNotice("");
    const isOverwrite = Boolean(overwrite && presetId);
    try {
      const target = isOverwrite
        ? `/api/admin/print-presets/${encodeURIComponent(presetId)}`
        : "/api/admin/print-presets";
      const payload = await readJson(await fetch(target, {
        method: isOverwrite ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, config })
      }));
      const preset = payload.preset;
      setPresets((current) => [preset, ...current.filter((item) => item.id !== preset.id)]);
      setPresetId(preset.id);
      setPresetName(preset.name);
      setNotice(`已${isOverwrite ? "覆盖" : "保存"}预设「${preset.name}」。`);
    } catch (nextError) {
      setError(nextError.message || "保存打印预设失败。");
    } finally {
      setPresetBusy(false);
    }
  }

  async function deletePreset() {
    const preset = presets.find((item) => item.id === presetId);
    if (!preset) return;
    if (!window.confirm(`删除预设「${preset.name}」？不会影响设备当前配置。`)) return;
    setPresetBusy(true);
    setError("");
    setNotice("");
    try {
      await readJson(await fetch(`/api/admin/print-presets/${encodeURIComponent(preset.id)}`, { method: "DELETE" }));
      setPresets((current) => current.filter((item) => item.id !== preset.id));
      setPresetId("");
      setPresetName("");
      setNotice("打印预设已删除。");
    } catch (nextError) {
      setError(nextError.message || "删除打印预设失败。");
    } finally {
      setPresetBusy(false);
    }
  }

  async function submit() {
    if (!form) return;
    const config = buildConfig();
    if (!config) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const payload = await readJson(await fetch(`/api/admin/print-devices/${encodeURIComponent(device.deviceId)}/print-config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config })
      }));
      setMeta((current) => ({ ...current, rev: Number(payload.rev || 0), appliedRev: Number(payload.appliedRev || 0) }));
      setNotice("已保存。色彩参数下一张打印即生效；版面校准会随下一次心跳（约 8 秒）应用到设备。");
      onSaved?.();
    } catch (nextError) {
      setError(nextError.message || "保存打印参数失败。");
    } finally {
      setSaving(false);
    }
  }

  const applied = meta.rev > 0 && meta.appliedRev >= meta.rev;
  const supportedModes = Array.isArray(device.supportedLayoutModes) ? device.supportedLayoutModes : [];
  const serverSheetReady = supportedModes.includes("server-sheet-v1");
  const layoutModeText = meta.serverSheetEnabled && serverSheetReady
    ? "服务端整页（已启用）"
    : serverSheetReady
      ? "服务端整页（设备已支持，服务端开关未启用）"
      : "盒子本地排版（升级 Agent 后可切换服务端整页）";

  return <div className="referral-withdrawal-backdrop" role="presentation" onClick={onClose}>
    <div className="referral-withdrawal-modal store-profile-modal print-config-modal" onClick={(event) => event.stopPropagation()}>
      <div className="task-toolbar compact-toolbar">
        <div>
          <p className="eyebrow">Print config</p>
          <h3>打印参数 · {device.label || device.deviceId}</h3>
          <p className="storage-note">色彩参数在服务端处理，保存后下一张打印直接生效；版面与校准参数会随设备心跳下发，不修改打印机的 IP 和地址。</p>
        </div>
        <button className="secondary-button" onClick={onClose} type="button">关闭</button>
      </div>

      {error ? <p className="error-note">{error}</p> : null}
      {notice ? <p className="success-note">{notice}</p> : null}
      {loading ? <p className="storage-note">正在读取打印参数…</p> : null}

      {form ? <>
        <p className="storage-note">当前版本 rev {meta.rev} · {applied ? "设备已生效" : "等待设备应用"}{meta.appliedRev ? `（设备已应用 rev ${meta.appliedRev}）` : ""}</p>
        <p className="storage-note">当前排版：{layoutModeText}。服务端整页会把排版、调色、裁切辅助线、校准补偿和锐化一次完成，盒子只负责下载整页并提交打印机。</p>
        <p className="storage-note">打印预设只保存打印参数，不包含设备 IP、CUPS 队列和 token；载入后仍需点“保存并下发”才会应用到当前设备。</p>
        <div className="print-preset-bar">
          <label className="field-label">打印预设
            <select className="field-inline-input" onChange={(event) => selectPreset(event.target.value)} value={presetId}>
              <option value="">选择预设…</option>
              {presets.map((preset) => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
            </select>
          </label>
          <button className="secondary-button" disabled={!presetId} onClick={loadPreset} type="button">载入</button>
          <button className="secondary-button" disabled={!presetId || presetBusy} onClick={() => savePreset(true)} type="button">覆盖</button>
          <button className="secondary-button" disabled={!presetId || presetBusy} onClick={deletePreset} type="button">删除</button>
        </div>
        <div className="print-preset-bar">
          <label className="field-label">预设名称
            <input className="field-inline-input" maxLength={40} onChange={(event) => setPresetName(event.target.value)} placeholder="例如 CP1500-6寸-国产相纸" value={presetName} />
          </label>
          <button className="secondary-button" disabled={!presetName.trim() || presetBusy} onClick={() => savePreset(false)} type="button">另存为预设</button>
        </div>
        <div className="print-config-grid">
          {PROFILE_FIELDS.map((field) => <label className="field-label" key={field.key}>{field.label}
            <input className="field-inline-input" onChange={(event) => updateField(field.key, event.target.value)} step={field.step} type="number" value={form[field.key]} />
          </label>)}
        </div>
        <div className="print-config-grid">
          {CALIBRATION_FIELDS.map((field) => <label className="field-label" key={field.key}>{field.label}
            <input className="field-inline-input" onChange={(event) => updateField(field.key, event.target.value)} step={field.step} type="number" value={form[field.key]} />
          </label>)}
          <label className="field-label">介质名称
            <input className="field-inline-input" onChange={(event) => updateField("media", event.target.value)} value={form.media} />
          </label>
        </div>
        <p className="storage-note">裁切辅助线会同时用于 2up 自动排版和自定义版面：沿照片四边延伸到纸边的细线，方便对位裁切。</p>
        <div className="print-config-grid">
          <label className="field-label">裁切辅助线
            <input checked={Boolean(form.guide_enabled)} onChange={(event) => updateField("guide_enabled", event.target.checked)} type="checkbox" />
          </label>
          <label className="field-label">辅助线颜色
            <input className="field-inline-input" disabled={!form.guide_enabled} onChange={(event) => updateField("guide_color", event.target.value)} type="color" value={form.guide_color} />
          </label>
          <label className="field-label">辅助线宽度 (px)
            <input className="field-inline-input" disabled={!form.guide_enabled} max="10" min="1" onChange={(event) => updateField("guide_width_px", event.target.value)} step="1" type="number" value={form.guide_width_px} />
          </label>
        </div>
        <p className="storage-note">色彩与额外锐化在服务端下发图片前完成，保存后下一张打印即生效，无需升级设备；盒子自身的锐化仍保留，额外锐化建议从 0.3～0.6 试起。</p>
        <div className="print-config-grid">
          {COLOR_FIELDS.map((field) => <label className="field-label" key={field.key}>{field.label}
            <input className="field-inline-input" onChange={(event) => updateField(field.key, event.target.value)} step={field.step} type="number" value={form[field.key]} />
          </label>)}
          <button className="secondary-button" onClick={applyCanonPreset} type="button">套用佳能风格预设</button>
        </div>
        <div className="print-preview-panel">
          <div className="print-preview-item">
            <span>原图</span>
            {preview ? <img alt="原图预览" src={preview.original} /> : <p className="storage-note">{previewing ? "正在生成预览…" : "暂无预览"}</p>}
          </div>
          <div className="print-preview-item">
            <span>按当前参数</span>
            {preview ? <img alt="调色预览" src={preview.processed} /> : <p className="storage-note">{previewing ? "正在生成预览…" : "暂无预览"}</p>}
          </div>
        </div>
        {previewError ? <p className="error-note">{previewError}</p> : null}
        <div className="merchant-modal-actions">
          <button className="maintenance-button" disabled={saving} onClick={submit} type="button">{saving ? "保存中" : "保存并下发"}</button>
        </div>
      </> : null}
    </div>
  </div>;
}
