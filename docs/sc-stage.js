// The welcome stage behind the glass emblem: a wireframe spectrogram that waves like a ribbon.
// SCStage.mount(canvas, host) draws into the canvas; host's --lx/--ly (the glass tilt, set
// by connect.js) shift the scene a little the other way, for depth.
// It stops when the canvas leaves the page, scrolls out of view or the tab is hidden, and
// draws one still frame under reduced motion.
(function () {
  'use strict';

  function mount(canvas, host) {
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var mm = window.matchMedia('(prefers-reduced-motion: reduce)');
    var W = 0, H = 0, dpr = 1, raf = 0, visible = true, t0 = performance.now();

    function size() {
      var b = canvas.getBoundingClientRect();
      dpr = Math.min(2, window.devicePixelRatio || 1);
      W = Math.max(1, b.width); H = Math.max(1, b.height);
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    }

    function frame(now) {
      raf = 0;
      if (!canvas.isConnected) return;
      var t = (now - t0) / 1000;
      var cs = host.style;
      var tx = parseFloat(cs.getPropertyValue('--ly')) || 0;  // degrees
      var ty = parseFloat(cs.getPropertyValue('--lx')) || 0;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);

      // camera
      var cx = W / 2 - tx * 1.6, horizon = H * .5 + ty * 1.2, f = W * .9, camY = 1.0;
      function proj(x, y, z) { // world: x across, y up, z into the screen (z > 0)
        var s = f / z;
        return [cx + x * s, horizon + (camY - y) * s * .55, s];
      }

      // ---- wireframe spectrogram ribbon -----------------------------------------------------
      var COLS = 46, ROWS = 22, x0 = -3.2, x1 = 3.2, z0 = 1.4, z1 = 7.5;
      var hgt = function (x, z) {
        var ribbon = .62 * Math.sin(x * 1.05 - t * .75 + z * .6) * Math.exp(-Math.pow((z - 4.6) / 2.1, 2)) + .12 * Math.sin(x * 2.3 + t * .5 - z);
        var spec = .2 * Math.pow(Math.abs(Math.sin(x * 4.7 + z * 1.9 - t * 1.6)), 3) * Math.exp(-Math.pow((z - 5.6) / 1.1, 2));
        return ribbon + spec * (.6 + .4 * Math.sin(t * .9 + x));
      };
      ctx.lineWidth = 1;
      for (var r = 0; r <= ROWS; r++) {           // lines across, front to back
        var z = z0 + (z1 - z0) * r / ROWS, fade = 1 - r / ROWS;
        ctx.strokeStyle = 'rgba(132,104,255,' + (.08 + .42 * fade * fade).toFixed(3) + ')';
        ctx.beginPath();
        for (var c = 0; c <= COLS; c++) {
          var x = x0 + (x1 - x0) * c / COLS, p = proj(x, hgt(x, z), z);
          c ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]);
        }
        ctx.stroke();
      }
      for (var c2 = 0; c2 <= COLS; c2 += 2) {      // lines running into the distance
        var xx = x0 + (x1 - x0) * c2 / COLS;
        ctx.strokeStyle = 'rgba(110,84,235,.22)';
        ctx.beginPath();
        for (var r2 = 0; r2 <= ROWS; r2++) {
          var zz = z0 + (z1 - z0) * r2 / ROWS, q = proj(xx, hgt(xx, zz), zz);
          r2 ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]);
        }
        ctx.stroke();
      }

      if (!mm.matches && visible && !document.hidden) raf = requestAnimationFrame(frame);
    }

    function kick() { if (!raf && canvas.isConnected) raf = requestAnimationFrame(frame); }
    size(); kick();
    new ResizeObserver(function () { size(); kick(); }).observe(canvas);
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(function (e) { visible = e[0].isIntersecting; if (visible) kick(); }).observe(canvas);
    }
    document.addEventListener('visibilitychange', function () { if (!document.hidden) kick(); });
    host.addEventListener('pointermove', function () { if (mm.matches) kick(); });
  }

  window.SCStage = { mount: mount };
})();
