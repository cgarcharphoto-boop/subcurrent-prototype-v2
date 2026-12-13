// The welcome stage behind the glass emblem: a wireframe spectrogram that waves like a
// ribbon, and a dot-particle orb resting on its plane, ringed by faint orbits.
// SCStage.mount(canvas, host) draws into the canvas; host's --lx/--ly (the glass tilt, set
// by connect.js) shift the scene a little the other way, for depth.
// It stops when the canvas leaves the page, scrolls out of view or the tab is hidden, and
// draws one still frame under reduced motion.
(function () {
  'use strict';
  var TAU = Math.PI * 2;

  function mount(canvas, host) {
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var mm = window.matchMedia('(prefers-reduced-motion: reduce)');
    var W = 0, H = 0, dpr = 1, raf = 0, visible = true, t0 = performance.now();

    // the orb: a Fibonacci sphere of dots
    var N = (navigator.hardwareConcurrency || 4) <= 4 ? 1500 : 2400;
    var pts = new Float32Array(N * 3);
    for (var i = 0; i < N; i++) {
      var y = 1 - (i + .5) / N * 2, r = Math.sqrt(1 - y * y), th = i * 2.39996323;
      pts[i * 3] = Math.cos(th) * r; pts[i * 3 + 1] = y; pts[i * 3 + 2] = Math.sin(th) * r;
    }
    var BUCKETS = 7, paths = [];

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

      // ---- the orb, resting on the plane ---------------------------------------------------
      var R = Math.min(W * .34, H * .3), ox = cx, oy = horizon - R * .62 + Math.sin(t * .6) * 3;
      // glow under it
      var glow = ctx.createRadialGradient(ox, oy, R * .2, ox, oy, R * 1.6);
      glow.addColorStop(0, 'rgba(60,40,160,.28)'); glow.addColorStop(1, 'rgba(60,40,160,0)');
      ctx.fillStyle = glow; ctx.fillRect(ox - R * 2, oy - R * 2, R * 4, R * 4);
      // orbit rings
      ctx.lineWidth = 1;
      for (var k = 0; k < 3; k++) {
        ctx.save();
        ctx.translate(ox, oy);
        ctx.rotate(.5 + k * 1.15 + t * .04 * (k % 2 ? -1 : 1));
        ctx.scale(1, .3 + .12 * k);
        ctx.beginPath(); ctx.arc(0, 0, R * (1.35 + k * .22), 0, TAU);
        ctx.restore();
        ctx.strokeStyle = 'rgba(140,230,220,' + (.1 - k * .02) + ')';
        ctx.stroke();
      }
      // dots, wobbling like a soft body, turning slowly
      var ry = t * .18 + tx * .02, rx = -.35 + ty * .02;
      var cy_ = Math.cos(ry), sy_ = Math.sin(ry), cx_ = Math.cos(rx), sx_ = Math.sin(rx);
      for (var b = 0; b < BUCKETS; b++) paths[b] = new Path2D();
      for (var i2 = 0; i2 < N; i2++) {
        var px = pts[i2 * 3], py = pts[i2 * 3 + 1], pz = pts[i2 * 3 + 2];
        var w = 1 + .07 * Math.sin(px * 3 + t * 1.1) + .06 * Math.sin(py * 4 - t * .8) + .05 * Math.sin(pz * 5 + t * 1.4);
        px *= w; py *= w; pz *= w;
        var X = px * cy_ + pz * sy_, Z = -px * sy_ + pz * cy_;
        var Y = py * cx_ - Z * sx_; Z = py * sx_ + Z * cx_;
        var depth = (Z + 1.2) / 2.4;               // 0 back .. 1 front
        var bi = Math.min(BUCKETS - 1, Math.max(0, (depth * BUCKETS) | 0));
        var sz = .9 + depth * 1.1;
        paths[bi].rect(ox + X * R - sz / 2, oy - Y * R - sz / 2, sz, sz);
      }
      for (var b2 = 0; b2 < BUCKETS; b2++) {
        var a = .2 + .8 * (b2 / (BUCKETS - 1));
        var tint = b2 / (BUCKETS - 1);
        ctx.fillStyle = 'rgba(' + Math.round(150 + 30 * tint) + ',' + Math.round(170 + 60 * tint) + ',' + Math.round(235 - 10 * tint) + ',' + a.toFixed(3) + ')';
        ctx.fill(paths[b2]);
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
