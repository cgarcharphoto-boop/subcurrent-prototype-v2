/* Subcurrent waveform logo in 3D, for the welcome screen.
   window.SC3D.mount(el) draws into el (which needs a size) and returns a stop function.

   Kept cheap on purpose:
   - spike data is computed once; each frame is trig plus three path fills
   - colour follows screen x, so a few shared gradients colour every facet (about 8 draw calls a frame)
   - the glow is a copy of the frame blurred by CSS on the GPU, not canvas shadowBlur
   - device pixel ratio is capped at 2
   - drawing stops when the element leaves the page, scrolls out of view or the tab is hidden
   - with reduced motion, one still frame is drawn
   Reduced motion is read with the real matchMedia: index.html reports reduced motion to the
   generated app script, so that shim keeps the original under __scMatchMedia. */
(function () {
  'use strict';
  var mm = window.__scMatchMedia || window.matchMedia.bind(window);

  function mount(host) {
    if (!host || host.__sc3d) return host && host.__sc3d;
    var reduce = mm('(prefers-reduced-motion: reduce)').matches;
    host.classList.add('sc3d');
    host.innerHTML = '<div class="sc3d-floor"></div>' +
      '<canvas class="sc3d-glow" aria-hidden="true"></canvas>' +
      '<canvas class="sc3d-main" role="img" aria-label="The Subcurrent waveform logo in dark crystal, turning slowly in 3D. Drag to turn it."></canvas>' +
      '<div class="sc3d-mark" aria-hidden="true">SC</div>';
    var main = host.querySelector('.sc3d-main'), glow = host.querySelector('.sc3d-glow');
    var ctx = main.getContext('2d'), gctx = glow.getContext('2d');

    var N = 72, LAYERS = [-0.55, 0, 0.55];
    var spikes = new Float32Array(N * 4); // x (-1..1), base height, phase, dash flag
    var seed = 11;
    function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
    for (var i = 0; i < N; i++) {
      var x = -1 + 2 * i / (N - 1), env = Math.pow(1 - Math.abs(x), 1.35);
      spikes[i * 4] = x;
      spikes[i * 4 + 1] = env * (0.55 + 0.45 * rnd()) * (i % 2 ? 0.62 : 1);
      spikes[i * 4 + 2] = rnd() * 6.283;
      spikes[i * 4 + 3] = env > 0.18 && rnd() > 0.55 ? 1 : 0;
    }

    var W = 0, H = 0, dpr = 1, faceA, faceB, ridge, visible = true, raf = 0, stopped = false;
    var drag = null, spin = 0, spinV = 0; // drag to turn, with a little inertia
    function size() {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      W = host.clientWidth; H = host.clientHeight;
      main.width = glow.width = Math.max(1, W * dpr);
      main.height = glow.height = Math.max(1, H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // dark crystal: a shadowed face, a lit face and a bright ridge, tinted cyan to violet to magenta across x
      faceA = ctx.createLinearGradient(0, 0, W, 0);
      faceA.addColorStop(0, 'rgba(8,30,44,0)'); faceA.addColorStop(.18, '#0A2233');
      faceA.addColorStop(.5, '#130D38'); faceA.addColorStop(.82, '#1E0A2C'); faceA.addColorStop(1, 'rgba(30,10,44,0)');
      faceB = ctx.createLinearGradient(0, 0, W, 0);
      faceB.addColorStop(0, 'rgba(40,120,150,0)'); faceB.addColorStop(.18, '#1D5F78');
      faceB.addColorStop(.5, '#3A2A96'); faceB.addColorStop(.82, '#5E2380'); faceB.addColorStop(1, 'rgba(94,35,128,0)');
      ridge = ctx.createLinearGradient(0, 0, W, 0);
      ridge.addColorStop(0, 'rgba(91,225,255,0)'); ridge.addColorStop(.18, 'rgba(140,235,255,.95)');
      ridge.addColorStop(.5, 'rgba(235,232,255,.95)'); ridge.addColorStop(.82, 'rgba(230,140,255,.95)'); ridge.addColorStop(1, 'rgba(230,140,255,0)');
    }

    var pts = new Float32Array(N * 4); // per spike: screen x, half height, half width, perspective scale
    function frame(ms) {
      if (stopped) return;
      if (!host.isConnected) { stop(); return; }
      var t = ms / 1000;
      if (!drag) { spin += spinV; spinV *= 0.94; }
      var yaw = (reduce ? 0.35 : Math.sin(t * 0.32) * 0.5 + 0.15) + spin;
      var beat = reduce ? 0 : Math.exp(-((t % 0.5) / 0.5) * 5); // 120 BPM pulse
      var cy = H * 0.5, half = W * 0.47, maxH = H * 0.42, cos = Math.cos(yaw), sin = Math.sin(yaw);
      ctx.clearRect(0, 0, W, H);
      for (var l = 0; l < LAYERS.length; l++) {
        var z0 = LAYERS[l], front = l === 1;
        for (var i = 0; i < N; i++) {
          var x = spikes[i * 4], bh = spikes[i * 4 + 1], ph = spikes[i * 4 + 2];
          var rx = x * cos - z0 * sin, rz = x * sin + z0 * cos; // turn about the vertical axis
          var s = 2.6 / (2.6 + rz);                             // perspective
          var live = reduce ? 1 : 0.86 + 0.14 * Math.sin(t * 2.1 + ph) + 0.1 * beat * (1 - Math.abs(x));
          pts[i * 4] = W / 2 + rx * half * s;
          pts[i * 4 + 1] = bh * maxH * live * s * (front ? 1 : 0.8);
          pts[i * 4 + 2] = (3.6 + 4.2 * bh) * s;
          pts[i * 4 + 3] = s;
        }
        ctx.globalAlpha = front ? 1 : 0.45;
        // shadowed faces (left of each ridge)
        ctx.fillStyle = faceA; ctx.beginPath();
        for (i = 0; i < N; i++) { var sx = pts[i * 4], h = pts[i * 4 + 1], w = pts[i * 4 + 2];
          ctx.moveTo(sx - w, cy); ctx.lineTo(sx, cy - h); ctx.lineTo(sx, cy + h); ctx.closePath(); }
        ctx.fill();
        // lit faces (right of each ridge)
        ctx.fillStyle = faceB; ctx.beginPath();
        for (i = 0; i < N; i++) { sx = pts[i * 4]; h = pts[i * 4 + 1]; w = pts[i * 4 + 2];
          ctx.moveTo(sx + w, cy); ctx.lineTo(sx, cy - h); ctx.lineTo(sx, cy + h); ctx.closePath(); }
        ctx.fill();
        if (front) {
          // bright ridges and the logo's dashes: the defined edges of the crystal
          ctx.strokeStyle = ridge; ctx.lineWidth = 1; ctx.beginPath();
          for (i = 0; i < N; i++) { sx = pts[i * 4]; h = pts[i * 4 + 1];
            ctx.moveTo(sx, cy - h); ctx.lineTo(sx, cy + h);
            if (spikes[i * 4 + 3]) { var sc = pts[i * 4 + 3], d = h + 9 * sc, len = 7 * sc;
              ctx.moveTo(sx, cy - d - len); ctx.lineTo(sx, cy - d); ctx.moveTo(sx, cy + d); ctx.lineTo(sx, cy + d + len); } }
          ctx.stroke();
          // faint outline on the facets
          ctx.strokeStyle = 'rgba(255,255,255,.14)'; ctx.lineWidth = .6; ctx.beginPath();
          for (i = 0; i < N; i++) { sx = pts[i * 4]; h = pts[i * 4 + 1]; w = pts[i * 4 + 2];
            ctx.moveTo(sx - w, cy); ctx.lineTo(sx, cy - h); ctx.lineTo(sx + w, cy); ctx.lineTo(sx, cy + h); ctx.closePath(); }
          ctx.stroke();
        }
      }
      ctx.globalAlpha = .55; ctx.fillStyle = ridge; ctx.fillRect(W * 0.04, cy - 0.5, W * 0.92, 1); ctx.globalAlpha = 1; // centre line
      // the lens the SC sits in, as on the logo
      ctx.globalCompositeOperation = 'destination-out';
      ctx.save(); ctx.translate(W / 2, cy); ctx.scale(1, 0.26);
      var lens = ctx.createRadialGradient(0, 0, 0, 0, 0, W * 0.2);
      lens.addColorStop(0, '#000'); lens.addColorStop(0.72, '#000'); lens.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = lens; ctx.beginPath(); ctx.arc(0, 0, W * 0.2, 0, 6.283); ctx.fill(); ctx.restore();
      ctx.globalCompositeOperation = 'source-over';
      gctx.setTransform(1, 0, 0, 1, 0, 0);
      gctx.clearRect(0, 0, glow.width, glow.height);
      gctx.drawImage(main, 0, 0);
      var moving = !reduce || drag || Math.abs(spinV) > 0.0005;
      if (moving && visible && !document.hidden) raf = requestAnimationFrame(frame);
    }

    host.addEventListener('pointerdown', function (e) {
      drag = e.clientX; spinV = 0;
      try { host.setPointerCapture(e.pointerId); } catch (err) {}
      start();
    });
    host.addEventListener('pointermove', function (e) {
      if (drag === null) return;
      var dx = (e.clientX - drag) * 0.01; drag = e.clientX;
      spin += dx; spinV = dx;
    });
    function endDrag() { drag = null; start(); }
    host.addEventListener('pointerup', endDrag);
    host.addEventListener('pointercancel', endDrag);

    function start() { if (stopped) return; cancelAnimationFrame(raf); raf = requestAnimationFrame(frame); }
    function onResize() { size(); start(); }
    function onVis() { if (!document.hidden) start(); }
    var io = 'IntersectionObserver' in window ? new IntersectionObserver(function (e) {
      visible = e[0].isIntersecting; if (visible) start();
    }) : null;
    function stop() {
      stopped = true; cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVis);
      if (io) io.disconnect();
      host.__sc3d = null;
    }

    size(); start();
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onVis);
    if (io) io.observe(host);
    host.__sc3d = stop;
    return stop;
  }

  window.SC3D = { mount: mount };
})();
