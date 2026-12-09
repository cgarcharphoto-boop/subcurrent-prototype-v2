// Subcurrent pointer: an iPadOS-style adaptive cursor for mouse and trackpad.
//
// A translucent disc follows the pointer on a spring. Over a control (button,
// tab, chip, link) it melts into a soft highlight that hugs the control's own
// shape, and control and highlight are drawn a few pixels toward the pointer
// together (magnetism).
// Over text fields it becomes the insertion beam. Large surfaces keep the
// disc, so it never swallows a whole card.
//
// Mouse devices only (hover:hover + pointer:fine). Touch, pens without hover,
// and prefers-reduced-motion keep the system cursor untouched. The native
// cursor is hidden only after the first real mouse move, so if this script
// fails or never runs, nothing changes.
(function () {
  'use strict';
  if (window.__scCursor) return;
  window.__scCursor = true;
  var mq = window.matchMedia;
  if (!mq || !mq('(hover: hover) and (pointer: fine)').matches) return;
  if (mq('(prefers-reduced-motion: reduce)').matches) return;

  var CONTROL = 'a[href], button, [role="button"], [role="tab"], [data-act], label.btn, select, summary, .nav, input[type="checkbox"], input[type="radio"], input[type="submit"], input[type="button"]';
  var TEXT = 'textarea, [contenteditable="true"], input:not([type]), input[type="text"], input[type="search"], input[type="email"], input[type="tel"], input[type="url"], input[type="password"], input[type="number"]';
  var DOT = 18;          // resting disc size
  var PAD = 5;           // highlight padding around a control
  var MAX_W = 380;       // controls larger than this keep the disc
  var MAX_H = 84;
  var LIFT = 0.08;       // control (and its highlight) drift toward the pointer

  var el, root = document.documentElement;
  var mx = -100, my = -100, seen = false, down = false;
  // spring state: position (center), size, radius
  var s = { x: -100, y: -100, w: DOT, h: DOT, r: DOT / 2 };
  var target = null, mode = 'dot', lifted = null, liftX = 0, liftY = 0;
  var last = 0, raf = 0;

  function mount() {
    el = document.createElement('div');
    el.id = 'sc-cursor';
    el.setAttribute('aria-hidden', 'true');
    document.body.appendChild(el);
  }

  function radiusOf(node, w, h) {
    var cs = getComputedStyle(node);
    var r = parseFloat(cs.borderTopLeftRadius) || 0;
    if (/%$/.test(cs.borderTopLeftRadius)) r = Math.min(w, h) * (parseFloat(cs.borderTopLeftRadius) / 100);
    return Math.min(r + PAD, Math.min(w, h) / 2 + PAD);
  }

  function pick(node) {
    if (!node || !node.closest) return { mode: 'dot', node: null };
    var t = node.closest(TEXT);
    if (t && !t.disabled && !t.readOnly) return { mode: 'beam', node: t };
    var c = node.closest(CONTROL);
    if (c && !c.disabled && c.getAttribute('aria-disabled') !== 'true') {
      var r = c.getBoundingClientRect();
      if (r.width > 0 && r.width <= MAX_W && r.height <= MAX_H) return { mode: 'hl', node: c };
      return { mode: 'dot', node: c };
    }
    return { mode: 'dot', node: null };
  }

  function setLift(node, x, y) {
    if (lifted && lifted !== node) { lifted.style.translate = ''; liftX = liftY = 0; }
    lifted = node;
    if (node) node.style.translate = x.toFixed(2) + 'px ' + y.toFixed(2) + 'px';
  }

  function frame(t) {
    raf = requestAnimationFrame(frame);
    var dt = last ? Math.min(64, t - last) : 16.7;
    last = t;
    // frame-rate independent smoothing
    var k = function (rate) { return 1 - Math.pow(1 - rate, dt / 16.7); };

    var tx = mx, ty = my, tw = DOT, th = DOT, tr = DOT / 2;
    var lx = 0, ly = 0;
    if (mode === 'hl' && target && target.isConnected) {
      var b = target.getBoundingClientRect();
      var cx = b.left + b.width / 2, cy = b.top + b.height / 2;
      var dx = mx - cx, dy = my - cy;
      tw = b.width + PAD * 2; th = b.height + PAD * 2;
      tr = radiusOf(target, b.width, b.height);
      lx = Math.max(-4, Math.min(4, dx * LIFT)); ly = Math.max(-3, Math.min(3, dy * LIFT));
      // the highlight rides with the control, so its edges stay concentric
      tx = cx + liftX; ty = cy + liftY;
    } else if (mode === 'beam' && target && target.isConnected) {
      var fs = parseFloat(getComputedStyle(target).fontSize) || 15;
      tw = 2.5; th = Math.round(fs * 1.35); tr = 2;
    }
    if (down) { tw *= mode === 'hl' ? 0.97 : 0.78; th *= mode === 'hl' ? 0.97 : 0.78; }

    var kp = k(mode === 'hl' ? 0.22 : 0.42), ks = k(0.24);
    s.x += (tx - s.x) * kp; s.y += (ty - s.y) * kp;
    s.w += (tw - s.w) * ks; s.h += (th - s.h) * ks; s.r += (tr - s.r) * ks;

    // magnetism: spring the hovered control toward the pointer, and back
    liftX += (lx - liftX) * k(0.2); liftY += (ly - liftY) * k(0.2);
    if (lifted) {
      if (mode !== 'hl' && Math.abs(liftX) < 0.05 && Math.abs(liftY) < 0.05) setLift(null);
      else lifted.style.translate = liftX.toFixed(2) + 'px ' + liftY.toFixed(2) + 'px';
    }

    el.style.width = s.w.toFixed(2) + 'px';
    el.style.height = s.h.toFixed(2) + 'px';
    el.style.borderRadius = s.r.toFixed(2) + 'px';
    el.style.transform = 'translate3d(' + (s.x - s.w / 2).toFixed(2) + 'px,' + (s.y - s.h / 2).toFixed(2) + 'px,0)';
  }

  function retarget(node) {
    var p = pick(node);
    if (p.node === target && p.mode === mode) return;
    if (lifted && p.node !== lifted) { var old = lifted; old.style.translate = ''; lifted = null; liftX = liftY = 0; }
    target = p.node; mode = p.mode;
    if (mode === 'hl') lifted = target;
    el.classList.toggle('hl', mode === 'hl');
    el.classList.toggle('beam', mode === 'beam');
  }

  function onMove(e) {
    if (e.pointerType && e.pointerType !== 'mouse') return;
    mx = e.clientX; my = e.clientY;
    if (!seen) {
      seen = true;
      s.x = mx; s.y = my;
      root.classList.add('sc-pointer');
      el.classList.add('on');
      if (!raf) raf = requestAnimationFrame(frame);
    }
    el.classList.add('on');
    retarget(e.target);
  }

  function start() {
    mount();
    document.addEventListener('pointermove', onMove, { passive: true });
    document.addEventListener('pointerdown', function (e) { if (e.pointerType === 'mouse') down = true; }, { passive: true });
    document.addEventListener('pointerup', function () { down = false; }, { passive: true });
    // the page re-renders under a still pointer (tabs switching, sheets opening)
    document.addEventListener('click', function () {
      setTimeout(function () { retarget(document.elementFromPoint(mx, my)); }, 60);
    }, true);
    document.addEventListener('scroll', function () { retarget(document.elementFromPoint(mx, my)); }, { passive: true, capture: true });
    document.documentElement.addEventListener('mouseleave', function () { el.classList.remove('on'); });
    // a touch or pen user on a hybrid device gets the system cursor back
    document.addEventListener('pointerdown', function (e) {
      if (e.pointerType && e.pointerType !== 'mouse') { root.classList.remove('sc-pointer'); el.classList.remove('on'); seen = false; }
    }, { passive: true });
    window.addEventListener('blur', function () { down = false; });
  }

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start);
})();
