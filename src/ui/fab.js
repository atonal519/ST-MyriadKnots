import { KNOT_ICON_SVG } from './brand.js';
import { sharedUiCss } from './shared-ui-style.js';

const DESKTOP_KEY = 'qqj-fab-pos';
const MOBILE_KEY = 'qqj-fab-pos-mobile';
const SIZE = 36;
const clamp = (value, start, length) => Math.max(start, Math.min(start + length - SIZE, value));

export function createFab({ onClick, documentRef = globalThis.document, windowRef = globalThis, storage = windowRef.localStorage } = {}) {
  let uiScale = 1;
  const mobile = () => Number(windowRef.innerWidth) <= 640 || windowRef.matchMedia?.('(max-width: 640px)').matches;
  const visual = windowRef.visualViewport;
  const host = documentRef.createElement('div'); host.id = 'qqj-fab-host'; host.attachShadow({ mode: 'open' });
  const root = host.shadowRoot;
  root.innerHTML = `<style>${sharedUiCss}:host{--qqj-fab-primary:#a8322f;--qqj-fab-ink:#22282b;--qqj-fab-surface:#f6f8f8;--qqj-fab-glow:color-mix(in srgb,var(--qqj-fab-primary) 45%,var(--qqj-fab-surface));position:fixed;right:60px;top:calc(100dvh - 80px - 44px);z-index:2000000;touch-action:none}:host([data-theme-mode="day"]){--qqj-fab-primary:#a8322f;--qqj-fab-ink:#22282b;--qqj-fab-surface:#f6f8f8}:host([data-theme-mode="night"]){--qqj-fab-primary:#d9707a;--qqj-fab-ink:#e7ecee;--qqj-fab-surface:#1c2327}:host([data-theme-mode="auto"][data-effective-theme="night"]){--qqj-fab-primary:#d9707a;--qqj-fab-ink:#e7ecee;--qqj-fab-surface:#1c2327}button{width:36px;height:36px;box-sizing:border-box;border:1.5px solid color-mix(in srgb,var(--qqj-fab-primary) 45%,var(--qqj-fab-surface));border-radius:50%;background:transparent;color:var(--qqj-fab-ink);cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.4);touch-action:none;display:grid;place-items:center;padding:0;opacity:.45;transition:transform var(--qqj-motion-fast),box-shadow var(--qqj-motion-fast),color var(--qqj-motion-fast),background var(--qqj-motion-fast),opacity var(--qqj-motion-fast)}button:hover{transform:scale(1.1);box-shadow:0 6px 20px rgba(0,0,0,.5);opacity:1}button:active{transform:scale(.95)}button.busy{color:var(--qqj-fab-primary);animation:qqj-fab-breathe 1.4s ease-in-out infinite;opacity:1}button:focus-visible{outline:var(--qqj-focus-ring) solid var(--qqj-fab-ink);outline-offset:3px;opacity:1}svg{width:24px;height:24px;display:block}@keyframes qqj-fab-breathe{0%,100%{box-shadow:0 0 4px var(--qqj-fab-glow),0 0 12px var(--qqj-fab-glow)}50%{box-shadow:0 0 10px var(--qqj-fab-glow),0 0 28px var(--qqj-fab-glow),0 0 50px var(--qqj-fab-glow)}}@media(max-width:640px){:host{right:58px;top:calc(100dvh - 100px - 44px)}}@media(prefers-reduced-motion:reduce){button{transition:none!important}button.busy{animation:none!important}button:hover,button:active{transform:none}}</style><button type="button" aria-label="打开千千结" aria-busy="false">${KNOT_ICON_SVG}</button>`;
  const button = root.querySelector('button'); let gesture = null; let suppressClick = false;
  const positionKey = () => mobile() ? MOBILE_KEY : DESKTOP_KEY;
  const readPosition = key => {
    try {
      const value = JSON.parse(storage?.getItem(key) || 'null');
      return Number.isFinite(value?.x) && Number.isFinite(value?.y) ? value : null;
    } catch { return null; }
  };
  const positions = { [DESKTOP_KEY]: readPosition(DESKTOP_KEY), [MOBILE_KEY]: readPosition(MOBILE_KEY) };
  const applyPosition = position => {
    const width = visual?.width || windowRef.innerWidth;
    const height = visual?.height || windowRef.innerHeight;
    if (!width || !height) return;
    const x = clamp(position.x, visual?.offsetLeft || 0, width);
    const y = clamp(position.y, visual?.offsetTop || 0, height);
    host.style.left = `${x}px`;
    host.style.top = `${y}px`;
    host.style.right = 'auto';
    return { x, y };
  };
  const restore = () => {
    const position = positions[positionKey()];
    if (position) return applyPosition(position);
    host.style.left = '';
    host.style.top = mobile() ? 'calc(100dvh - 100px - 44px)' : 'calc(100dvh - 80px - 44px)';
    host.style.right = mobile() ? '58px' : '60px';
  };
  const pointerDown = event => {
    const rect = host.getBoundingClientRect();
    gesture = { startX: event.clientX, startY: event.clientY, origX: rect.left, origY: rect.top, key: positionKey(), dragging: false };
    suppressClick = false;
    button.setPointerCapture?.(event.pointerId);
  };
  const pointerMove = event => {
    if (!gesture || gesture.key !== positionKey()) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (!gesture.dragging && Math.hypot(dx, dy) <= 5) return;
    gesture.dragging = true;
    event.preventDefault?.();
    gesture.position = applyPosition({ x: gesture.origX + dx, y: gesture.origY + dy });
  };
  const clearGesture = event => {
    if (!gesture) return;
    suppressClick = gesture.dragging;
    const { key, position } = gesture;
    gesture = null;
    button.releasePointerCapture?.(event.pointerId);
    if (!suppressClick) return;
    if (event.type === 'pointerup' && position && key === positionKey()) {
      positions[key] = { x: Math.round(position.x), y: Math.round(position.y) };
      try { storage?.setItem(key, JSON.stringify(positions[key])); } catch { /* disposable UI position */ }
    }
    restore();
  };
  const setBusy = value => { const busy = value === true; button.classList.toggle('busy', busy); button.setAttribute('aria-busy', String(busy)); return busy; };
  setBusy(false);
  button.addEventListener('pointerdown', pointerDown); button.addEventListener('pointermove', pointerMove); button.addEventListener('pointerup', clearGesture); button.addEventListener('pointercancel', clearGesture);
  button.addEventListener('click', event => { if (suppressClick) { event.preventDefault(); suppressClick = false; return; } onClick?.(event); });
  windowRef.addEventListener?.('resize', restore);
  visual?.addEventListener?.('resize', restore);
  visual?.addEventListener?.('scroll', restore);
  restore();
  const setAppearance = ({ mode = 'auto', effectiveTheme = 'day', palette = {}, scale = 1 } = {}) => { uiScale = Number.isFinite(Number(scale)) ? Math.min(1.5, Math.max(.75, Number(scale))) : 1; host.style?.setProperty?.('--qqj-ui-scale', String(uiScale)); host.setAttribute?.('data-theme-mode', mode); host.setAttribute?.('data-effective-theme', effectiveTheme); if (palette.knot) host.style?.setProperty?.('--qqj-fab-primary', palette.knot); if (palette.ink) host.style?.setProperty?.('--qqj-fab-ink', palette.ink); if (palette.panel) host.style?.setProperty?.('--qqj-fab-surface', palette.panel); restore(); };
  const destroy = () => {
    windowRef.removeEventListener?.('resize', restore);
    visual?.removeEventListener?.('resize', restore);
    visual?.removeEventListener?.('scroll', restore);
  };
  return { host, root, button, restore, onResize: restore, setBusy, setAppearance, destroy };
}
