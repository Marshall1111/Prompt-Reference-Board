import { randomInt } from 'node:crypto';

export const POOL_WEIGHT_THRESHOLD = 100;
const DEFAULT_DRAW_CARD_WEIGHT = 100;

function switchedOff(value) {
  return ['false', '0', 'no', 'off'].includes(String(value ?? '').trim().toLowerCase());
}

export function participates(style) {
  if (!style?.id || !style.title?.trim() || !style.prompt?.trim() || switchedOff(style.enabled) || switchedOff(style.drawCardEnabled)) return false;
  return normalizedWeight(style.drawCardWeight) > 0;
}

function normalizedWeight(value) {
  const weight = Math.round(Number(value));
  return Number.isFinite(weight) ? Math.min(999999, Math.max(0, weight)) : DEFAULT_DRAW_CARD_WEIGHT;
}

export function inRandomPool(style) {
  return participates(style) && normalizedWeight(style.drawCardWeight) > POOL_WEIGHT_THRESHOLD;
}

export function randomStyle(pool, session, choose = randomInt) {
  // Exhaust the unseen styles before starting a new shuffled round; even
  // across the round boundary the currently displayed style is excluded.
  const different = pool.filter(({ id }) => id !== session.lastStyle);
  const unseen = different.filter(({ id }) => !session.usedStyles.has(id));
  const candidates = unseen.length ? unseen : different;
  return candidates.length ? { style: candidates[choose(candidates.length)], newCycle: !unseen.length } : null;
}

export function recordPainting(session, styleId, newCycle = false) {
  if (newCycle) session.usedStyles.clear();
  session.lastStyle = styleId;
  session.usedStyles.add(styleId);
}
