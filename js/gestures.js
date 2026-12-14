// 统一的鼠标 / 触摸手势：拖动平移、滚轮与双指缩放、单击、双击
export function attachGestures(el, h) {
  const pts = new Map();
  let last = null;       // 单指/鼠标上一位置
  let pinch = null;      // {d, cx, cy}
  let down = null;       // 按下信息（判断点击）
  let lastTap = 0;

  const local = (e) => { const r = el.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };

  const onDown = (e) => {
    el.setPointerCapture?.(e.pointerId);
    const p = local(e);
    pts.set(e.pointerId, p);
    if (pts.size === 1) {
      last = p;
      down = { x: p[0], y: p[1], t: performance.now(), moved: false };
    } else if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), cx: (a[0] + b[0]) / 2, cy: (a[1] + b[1]) / 2 };
      down = null;
    }
    e.preventDefault();
  };
  const onMove = (e) => {
    const p = local(e);
    if (!pts.has(e.pointerId)) { if (e.pointerType === 'mouse') h.move?.(p[0], p[1]); return; }
    pts.set(e.pointerId, p);
    if (pts.size === 1 && last) {
      const dx = p[0] - last[0], dy = p[1] - last[1];
      if (down && Math.hypot(p[0] - down.x, p[1] - down.y) > 4) down.moved = true;
      if (!down || down.moved) h.pan?.(dx, dy);
      last = p;
      h.move?.(p[0], p[1]);
    } else if (pts.size === 2 && pinch) {
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2;
      h.pan?.(cx - pinch.cx, cy - pinch.cy);
      if (pinch.d > 0 && d > 0) h.zoom?.(d / pinch.d, cx, cy);
      pinch = { d, cx, cy };
    }
  };
  const onUp = (e) => {
    const p = local(e);
    pts.delete(e.pointerId);
    if (pts.size < 2) pinch = null;
    if (pts.size === 1) { last = [...pts.values()][0]; }
    if (pts.size === 0) {
      if (down && !down.moved && performance.now() - down.t < 500) {
        const now = performance.now();
        if (now - lastTap < 320 && !h.isMeasuring?.()) { h.dbl?.(); lastTap = 0; }
        else { lastTap = now; h.tap?.(p[0], p[1]); }
      }
      down = null; last = null;
    }
  };
  const onWheel = (e) => {
    e.preventDefault();
    const p = local(e);
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 33;
    else if (e.deltaMode === 2) dy *= 400;
    // 触控板双指捏合 (ctrlKey) 更灵敏
    const k = e.ctrlKey ? 0.01 : 0.0018;
    const f = Math.exp(-dy * k);
    h.zoom?.(Math.min(Math.max(f, 0.2), 5), p[0], p[1]);
  };
  const onLeave = () => h.leave?.();

  el.addEventListener('pointerdown', onDown);
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', onUp);
  el.addEventListener('pointerleave', onLeave);
  el.addEventListener('wheel', onWheel, { passive: false });
  el.style.touchAction = 'none';
  return () => {
    el.removeEventListener('pointerdown', onDown);
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', onUp);
    el.removeEventListener('pointercancel', onUp);
    el.removeEventListener('pointerleave', onLeave);
    el.removeEventListener('wheel', onWheel);
  };
}
