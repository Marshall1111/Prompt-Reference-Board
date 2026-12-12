import React, { useEffect, useMemo, useState } from "react";
import { PRINT_DPI, insetGuideRects, layoutCapacity, mmToPixels, planLayoutPage } from "../shared/print-2up-layout.js";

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
const PAPER_FIELDS = PROFILE_FIELDS.slice(0, 5);
const PRINT_AREA_FIELDS = PROFILE_FIELDS.slice(5);

const CALIBRATION_FIELDS = [
  { key: "scale_x", label: "横向缩放", step: "0.001" },
  { key: "scale_y", label: "纵向缩放", step: "0.001" },
  { key: "offset_x_mm", label: "横向偏移 (mm)", step: "0.01" },
  { key: "offset_y_mm", label: "纵向偏移 (mm)", step: "0.01" },
  { key: "print_seconds_per_sheet", label: "每张出纸耗时 (秒)", step: "1" }
];
// 缩放/偏移不再在界面上展示，但继续随配置保存，避免重置历史校准值。
const DEVICE_FIELDS = CALIBRATION_FIELDS.slice(4);

const COLOR_FIELDS = [
  { key: "brightness", label: "亮度", step: "0.01" },
  { key: "contrast", label: "对比度", step: "0.01" },
  { key: "saturation", label: "饱和度", step: "0.01" },
  { key: "sharpen", label: "额外锐化（0 关闭）", step: "0.1" },
  { key: "red_gain", label: "红色增益", step: "0.01" },
  { key: "green_gain", label: "绿色增益", step: "0.01" },
  { key: "blue_gain", label: "蓝色增益", step: "0.01" }
];

// 与服务端 DEFAULT_PRINT_COLOR 保持一致；预设值来自与佳能官方软件成品的对比。
// 锐化默认 0：盒子本身已有一次 UnsharpMask，服务端再叠加会过锐。
const CANON_COLOR_PRESET = { brightness: 0.96, contrast: 1.12, saturation: 1.25, sharpen: 0, red_gain: 1, green_gain: 1, blue_gain: 1 };

// 与服务端 DEFAULT_PRINT_GUIDE 保持一致。
const GUIDE_DEFAULTS = {
  enabled: true,
  color: "#BEBEBE",
  width_px: 2,
  inset_enabled: false,
  inset_width_mm: 0,
  inset_height_mm: 0
};

async function readJson(response) {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.message || `请求失败（${response.status}）`);
  return payload;
}

const LAYOUT_PREVIEW_PAD_PX = 150;
const LAYOUT_PREVIEW_SOURCE_WIDTH = 1000;
const pixelsToMm = (pixels) => pixels * 25.4 / PRINT_DPI;
const formatMm = (value) => String(Math.round(value * 10) / 10);

// 纯前端排版预览：与服务端共用 planLayoutPage，参数一改立即重算。
function LayoutPreview({ form }) {
  const data = useMemo(() => {
    const profile = {};
    for (const field of PROFILE_FIELDS) profile[field.key] = Number(form[field.key]);
    profile.piece_orientation = form.piece_orientation || "auto";
    const areaWidth = profile.print_x1_mm - profile.print_x0_mm;
    const areaHeight = profile.print_y1_mm - profile.print_y0_mm;
    const valid = Number.isFinite(profile.sheet_width_mm) && profile.sheet_width_mm > 0
      && Number.isFinite(profile.sheet_height_mm) && profile.sheet_height_mm > 0
      && Number.isFinite(profile.piece_width_mm) && profile.piece_width_mm > 0
      && Number.isFinite(profile.piece_height_mm) && profile.piece_height_mm > 0
      && Number.isFinite(areaWidth) && areaWidth > 0
      && Number.isFinite(areaHeight) && areaHeight > 0;
    if (!valid) return { error: "请填写完整的纸张、成品和可打印区尺寸。" };

    const capacity = layoutCapacity(profile);
    const source = {
      width: LAYOUT_PREVIEW_SOURCE_WIDTH,
      height: Math.max(1, Math.round(LAYOUT_PREVIEW_SOURCE_WIDTH * profile.piece_height_mm / profile.piece_width_mm))
    };
    const plan = planLayoutPage(Array.from({ length: capacity.capacity }, () => source), profile);
    const guide = {
      enabled: Boolean(form.guide_enabled),
      inset_enabled: Boolean(form.guide_enabled) && Boolean(form.guide_inset_enabled),
      inset_width_mm: Number(form.guide_inset_width_mm) || 0,
      inset_height_mm: Number(form.guide_inset_height_mm) || 0
    };
    const cutRects = insetGuideRects(plan.placements, guide);
    const outerXs = new Set();
    const outerYs = new Set();
    const cutXs = new Set();
    const cutYs = new Set();
    if (guide.enabled) {
      for (const rect of plan.placements) {
        outerXs.add(rect.x);
        outerXs.add(rect.x + rect.width);
        outerYs.add(rect.y);
        outerYs.add(rect.y + rect.height);
      }
      if (guide.inset_enabled && guide.inset_width_mm > 0 && guide.inset_height_mm > 0) {
        for (const rect of cutRects) {
          cutXs.add(rect.x);
          cutXs.add(rect.x + rect.width);
          cutYs.add(rect.y);
          cutYs.add(rect.y + rect.height);
        }
      }
    }
    return {
      profile,
      capacity,
      plan,
      outerXs: [...outerXs],
      outerYs: [...outerYs],
      cutXs: [...cutXs],
      cutYs: [...cutYs]
    };  }, [form]);

  if (data.error) {
    return <aside className="print-layout-preview">
      <div className="print-layout-preview-head"><strong>排版预览</strong></div>
      <p className="storage-note">{data.error}</p>
    </aside>;
  }

  const { profile, capacity, plan, outerXs, outerYs, cutXs, cutYs } = data;
  const first = plan.placements[0];
  const sheetWidth = plan.pageWidth;
  const sheetHeight = plan.pageHeight;
  const pad = LAYOUT_PREVIEW_PAD_PX;
  const areaLeft = mmToPixels(profile.print_x0_mm);
  const areaTop = mmToPixels(profile.print_y0_mm);
  const areaRight = mmToPixels(profile.print_x1_mm);
  const areaBottom = mmToPixels(profile.print_y1_mm);
  const cutWidth = Number(form.guide_inset_width_mm) || 0;
  const cutHeight = Number(form.guide_inset_height_mm) || 0;
  const showCut = Boolean(form.guide_enabled && form.guide_inset_enabled) && cutWidth > 0 && cutHeight > 0;
  const direction = capacity.orientation === "landscape" ? "横放" : "竖放";
  const autoRotated = capacity.orientation === "landscape" && (form.piece_orientation || "auto") === "auto";

  return <aside className="print-layout-preview">
    <div className="print-layout-preview-head">
      <strong>排版预览</strong>
      <span>{autoRotated ? "自动旋转" : direction}</span>
    </div>
    <p className="print-layout-summary">
      每页最多 <strong>{capacity.capacity} 张</strong>
      {first ? ` · 单张约 ${formatMm(pixelsToMm(first.width))}×${formatMm(pixelsToMm(first.height))}mm` : ""}
      {first?.rotate ? "（裁切后转回竖版）" : ""}
    </p>
    <p className="storage-note">
      {Number(profile.gap_mm) > 0 ? `成品间距 ${formatMm(Number(profile.gap_mm))}mm · ` : ""}
      {showCut
        ? `成品裁切 ${formatMm(cutWidth)}×${formatMm(cutHeight)}mm`
        : "未启用成品内缩裁切"}
    </p>
    <svg
      aria-label="排版预览"
      className="print-layout-svg"
      role="img"
      viewBox={`${-pad} ${-pad} ${sheetWidth + pad * 2} ${sheetHeight + pad * 2}`}
    >
      <rect className="print-layout-paper" height={sheetHeight} width={sheetWidth} x="0" y="0" />
      <rect
        className="print-layout-area"
        height={areaBottom - areaTop}
        width={areaRight - areaLeft}
        x={areaLeft}
        y={areaTop}
      />
      <text className="print-layout-area-label" x={areaLeft} y={Math.max(30, areaTop - 16)}>
        可打印区 {formatMm(pixelsToMm(areaRight - areaLeft))}×{formatMm(pixelsToMm(areaBottom - areaTop))}mm
      </text>
      {outerXs.map((x) => <line className="print-layout-guide" key={`ox-${x}`} x1={x} x2={x} y1="0" y2={sheetHeight} />)}
      {outerYs.map((y) => <line className="print-layout-guide" key={`oy-${y}`} x1="0" x2={sheetWidth} y1={y} y2={y} />)}
      {cutXs.map((x) => <line className="print-layout-cut-guide" key={`cx-${x}`} x1={x} x2={x} y1="0" y2={sheetHeight} />)}
      {cutYs.map((y) => <line className="print-layout-cut-guide" key={`cy-${y}`} x1="0" x2={sheetWidth} y1={y} y2={y} />)}
      {plan.placements.map((placement, index) => <g key={index}>
        <rect
          className="print-layout-piece"
          height={placement.height}
          width={placement.width}
          x={placement.x}
          y={placement.y}
        />
        <text
          className="print-layout-piece-label"
          textAnchor="middle"
          x={placement.x + placement.width / 2}
          y={placement.y + placement.height / 2 - 4}
        >
          {formatMm(pixelsToMm(placement.width))}×{formatMm(pixelsToMm(placement.height))}
        </text>
        <text
          className="print-layout-piece-sub"
          textAnchor="middle"
          x={placement.x + placement.width / 2}
          y={placement.y + placement.height / 2 + 34}
        >
          {placement.rotate ? "横放" : "竖放"}
        </text>
      </g>)}
      <g className="print-layout-dimension">
        <line x1="0" x2={sheetWidth} y1={sheetHeight + 46} y2={sheetHeight + 46} />
        <line x1="0" x2="0" y1={sheetHeight + 32} y2={sheetHeight + 60} />
        <line x1={sheetWidth} x2={sheetWidth} y1={sheetHeight + 32} y2={sheetHeight + 60} />
        <text textAnchor="middle" x={sheetWidth / 2} y={sheetHeight + 94}>
          纸张宽度 {formatMm(pixelsToMm(sheetWidth))}mm
        </text>
        <line x1={-46} x2={-46} y1="0" y2={sheetHeight} />
        <line x1={-60} x2={-32} y1="0" y2="0" />
        <line x1={-60} x2={-32} y1={sheetHeight} y2={sheetHeight} />
        <text
          textAnchor="middle"
          transform={`rotate(-90 ${-96} ${sheetHeight / 2})`}
          x={-96}
          y={sheetHeight / 2}
        >
          纸张高度 {formatMm(pixelsToMm(sheetHeight))}mm
        </text>
      </g>
    </svg>
    <p className="storage-note print-layout-legend">
      灰线是照片边缘延长线；橙色虚线是成品裁切位置，实际只印在照片外留白区。
    </p>
  </aside>;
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
  form.guide_inset_enabled = Boolean(guide.inset_enabled);
  form.guide_inset_width_mm = guide.inset_width_mm ?? GUIDE_DEFAULTS.inset_width_mm;
  form.guide_inset_height_mm = guide.inset_height_mm ?? GUIDE_DEFAULTS.inset_height_mm;
  form.piece_orientation = profile.piece_orientation || "auto";
  form.media = config?.media || "";
  // 预设可携带目标 CUPS 队列与参数，任务级下发给盒子，切换预设即可换打印机。
  form.printer_name = config?.printer_name || "";
  form.lp_options = Array.isArray(config?.lp_options) ? config.lp_options.join(" ") : "";
  // 整页渲染 DPI：预设级参数，CP1500 保持 300，HP 可设 600。
  form.dpi = Number(config?.dpi) === 600 ? 600 : 300;
  // 单页超时：0 表示沿用 Agent 默认（180 秒 + 每张出纸耗时）。
  form.print_timeout_seconds = Number(config?.print_timeout_seconds) || 0;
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
    profile.piece_orientation = form.piece_orientation || "auto";
    const color = {};
    for (const field of COLOR_FIELDS) color[field.key] = form[field.key];
    const config = {
      profile,
      color,
      guide: {
        enabled: Boolean(form.guide_enabled),
        color: form.guide_color,
        width_px: form.guide_width_px,
        inset_enabled: Boolean(form.guide_inset_enabled),
        inset_width_mm: Number(form.guide_inset_width_mm) || 0,
        inset_height_mm: Number(form.guide_inset_height_mm) || 0
      },
      media: form.media,
      printer_name: String(form.printer_name || "").trim(),
      lp_options: String(form.lp_options || "").split(/\s+/).filter(Boolean),
      dpi: Number(form.dpi) === 600 ? 600 : 300,
      print_timeout_seconds: Math.max(0, Number(form.print_timeout_seconds) || 0)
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
    setForm((current) => {
      if (!current) return current;
      // 预设只覆盖纸张/可打印区/介质/色彩；成品尺寸由商户在工作台设置，保留当前值。
      const next = toForm(preset.config);
      next.piece_width_mm = current.piece_width_mm;
      next.piece_height_mm = current.piece_height_mm;
      next.piece_orientation = current.piece_orientation;
      return next;
    });
    setError("");
    setNotice(`已载入预设「${preset.name}」，确认纸张参数后点“保存并下发”应用到当前设备；成品尺寸请在商户工作台设置。`);
  }

  async function savePreset(overwrite) {
    const name = presetName.trim();
    if (!name) {
      setError("请填写预设名称。");
      return;
    }
    const config = buildConfig();
    if (!config) return;
    // 预设不保存成品尺寸，避免换纸张后沿用上一款产品的尺寸。
    delete config.profile.piece_width_mm;
    delete config.profile.piece_height_mm;
    delete config.profile.piece_orientation;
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
        <p className="storage-note">打印预设保存纸张、可打印区、介质、色彩、出纸参数以及目标 CUPS 队列；不包含成品尺寸、设备 IP 和 token。成品尺寸由商户在工作台设置，系统会按预设纸张自动计算每页张数。切换预设即可切换打印机，无需重启盒子 Agent。</p>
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
        <div className="print-config-body">
          <div className="print-config-fields">
            <section className="print-config-section">
              <h4>纸张与成品</h4>
              <p className="storage-note">纸张是打印机整页尺寸；成品是每张小卡允许的最大尺寸，图片会等比缩放，不拉伸、不裁切。</p>
              <div className="print-config-grid">
                {PAPER_FIELDS.map((field) => <label className="field-label" key={field.key}>{field.label}
                  <input className="field-inline-input" onChange={(event) => updateField(field.key, event.target.value)} step={field.step} type="number" value={form[field.key]} />
                </label>)}
                <label className="field-label">成品方向
                  <select className="field-inline-input" onChange={(event) => updateField("piece_orientation", event.target.value)} value={form.piece_orientation}>
                    <option value="auto">自动（推荐）</option>
                    <option value="portrait">竖版</option>
                    <option value="landscape">横版</option>
                  </select>
                </label>
              </div>
              <p className="storage-note">“自动”会在竖放只能排 1 张时旋转 90° 横放；例如 54×86 小卡在 100×148 相纸上可一页排 2 张，裁切后把卡片转回竖版。</p>
            </section>

            <section className="print-config-section">
              <h4>可打印区</h4>
              <p className="storage-note">打印机在整页纸张上的实际可打印范围，用来计算排版位置，一般按校准结果填写。</p>
              <div className="print-config-grid">
                {PRINT_AREA_FIELDS.map((field) => <label className="field-label" key={field.key}>{field.label}
                  <input className="field-inline-input" onChange={(event) => updateField(field.key, event.target.value)} step={field.step} type="number" value={form[field.key]} />
                </label>)}
              </div>
            </section>

            <section className="print-config-section">
              <h4>裁切辅助线</h4>
              <p className="storage-note">辅助线只印在照片外的留白区，照片上不会印线；成品内缩线用于打印尺寸略大于成品时定位裁切。</p>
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
              <div className="print-config-grid">
                <label className="field-label">成品内缩裁切线
                  <input checked={Boolean(form.guide_inset_enabled)} disabled={!form.guide_enabled} onChange={(event) => updateField("guide_inset_enabled", event.target.checked)} type="checkbox" />
                </label>
                <label className="field-label">成品裁切宽度 (mm)
                  <input className="field-inline-input" disabled={!form.guide_enabled || !form.guide_inset_enabled} max="1000" min="0" onChange={(event) => updateField("guide_inset_width_mm", event.target.value)} step="0.1" type="number" value={form.guide_inset_width_mm} />
                </label>
                <label className="field-label">成品裁切高度 (mm)
                  <input className="field-inline-input" disabled={!form.guide_enabled || !form.guide_inset_enabled} max="1000" min="0" onChange={(event) => updateField("guide_inset_height_mm", event.target.value)} step="0.1" type="number" value={form.guide_inset_height_mm} />
                </label>
              </div>
              <p className="storage-note">例如打印 57.4×86、最终裁成 54×86：勾选内缩裁切线，成品宽度填 54、高度填 86，程序会把裁切位置延长到照片外留白区，横放打印时会自动交换宽高。</p>
            </section>

            <section className="print-config-section">
              <h4>出纸与介质</h4>
              <p className="storage-note">每张出纸耗时用于判断印刷完成；CUPS 队列名决定任务交给哪台打印机，参数按空格分隔（如 <code>-o media=A4 -o MediaType=CoatedMatte -o OutputMode=Photo -o print-scaling=none</code>）。切换预设即可换打印机，无需重启盒子。整页渲染 DPI 只影响当前预设：CP1500 用 300，HP 等可设 600。</p>
              <div className="print-config-grid">
                {DEVICE_FIELDS.map((field) => <label className="field-label" key={field.key}>{field.label}
                  <input className="field-inline-input" onChange={(event) => updateField(field.key, event.target.value)} step={field.step} type="number" value={form[field.key]} />
                </label>)}
                <label className="field-label">介质名称
                  <input className="field-inline-input" onChange={(event) => updateField("media", event.target.value)} value={form.media} />
                </label>
                <label className="field-label">整页渲染 DPI
                  <select className="field-inline-input" onChange={(event) => updateField("dpi", event.target.value)} value={form.dpi}>
                    <option value="300">300 DPI</option>
                    <option value="600">600 DPI</option>
                  </select>
                </label>
                <label className="field-label">单页超时（秒，0=自动）
                  <input className="field-inline-input" onChange={(event) => updateField("print_timeout_seconds", event.target.value)} value={form.print_timeout_seconds} />
                </label>
                <label className="field-label">CUPS 队列名
                  <input className="field-inline-input" maxLength={64} onChange={(event) => updateField("printer_name", event.target.value)} placeholder="例如 hp518" value={form.printer_name} />
                </label>
              </div>
              <label className="field-label">CUPS 参数（空格分隔，留空表示用队列默认值）
                <textarea className="field-inline-input" onChange={(event) => updateField("lp_options", event.target.value)} placeholder="-o media=A4 -o MediaType=Plain -o print-scaling=none" rows={2} value={form.lp_options} />
              </label>
            </section>

            <section className="print-config-section">
              <h4>色彩</h4>
              <p className="storage-note">色彩与额外锐化在服务端下发图片前完成，保存后下一张打印即生效，无需升级设备；盒子自身的锐化仍保留。</p>
              <div className="print-config-grid">
                {COLOR_FIELDS.map((field) => <label className="field-label" key={field.key}>{field.label}
                  <input className="field-inline-input" onChange={(event) => updateField(field.key, event.target.value)} step={field.step} type="number" value={form[field.key]} />
                </label>)}
                <button className="secondary-button" onClick={applyCanonPreset} type="button">套用佳能风格预设</button>
              </div>
            </section>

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
          </div>
          <LayoutPreview form={form} />
        </div>
        <div className="merchant-modal-actions">
          <button className="maintenance-button" disabled={saving} onClick={submit} type="button">{saving ? "保存中" : "保存并下发"}</button>
        </div>
      </> : null}
    </div>
  </div>;
}
