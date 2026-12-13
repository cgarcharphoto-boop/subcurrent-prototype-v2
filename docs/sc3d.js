/* Subcurrent waveform logo in 3D, for the welcome screen.
   window.SC3D.mount(el) draws into el (which needs a size) and returns a stop function.

   Kept cheap on purpose:
   - spike data is computed once; each frame is trig plus three path fills
   - one horizontal gradient colours every spike, because colour follows screen x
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
      '<canvas class="sc3d-main" role="img" aria-label="The Subcurrent waveform logo, turning slowly in 3D"></canvas>' +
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

    var W = 0, H = 0, dpr = 1, grad, visible = true, raf = 0, stopped = false;
    function size() {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      W = host.clientWidth; H = host.clientHeight;
      main.width = glow.width = Math.max(1, W * dpr);
      main.height = glow.height = Math.max(1, H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      grad = ctx.createLinearGradient(0, 0, W, 0);
      grad.addColorStop(0, 'rgba(91,225,255,0)');
      grad.addColorStop(0.16, '#5BE1FF');
      grad.addColorStop(0.5, '#6A45E0');
      grad.addColorStop(0.84, '#A63BD1');
      grad.addColorStop(1, 'rgba(166,59,209,0)');
    }

    function frame(ms) {
      if (stopped) return;
      if (!host.isConnected) { stop(); return; }
      var t = ms / 1000;
      var yaw = reduce ? 0.35 : Math.sin(t * 0.32) * 0.55 + 0.15;
      var beat = reduce ? 0 : Math.exp(-((t % 0.5) / 0.5) * 5); // 120 BPM pulse
      var cy = H * 0.5, half = W * 0.47, maxH = H * 0.42, cos = Math.cos(yaw), sin = Math.sin(yaw);
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = grad;
      for (var l = 0; l < LAYERS.length; l++) {
        var z0 = LAYERS[l];
        ctx.globalAlpha = l === 1 ? 1 : 0.32;
        ctx.beginPath();
        for (var i = 0; i < N; i++) {
          var x = spikes[i * 4], bh = spikes[i * 4 + 1], ph = spikes[i * 4 + 2];
          var rx = x * cos - z0 * sin, rz = x * sin + z0 * cos; // turn about the vertical axis
          var s = 2.6 / (2.6 + rz);                             // perspective
          var sx = W / 2 + rx * half * s;
          var live = reduce ? 1 : 0.84 + 0.16 * Math.sin(t * 2.1 + ph) + 0.12 * beat * (1 - Math.abs(x));
          var h = bh * maxH * live * s * (l === 1 ? 1 : 0.8), w = (2.1 + 1.4 * bh) * s;
          ctx.moveTo(sx - w, cy); ctx.lineTo(sx, cy - h); ctx.lineTo(sx + w, cy); ctx.lineTo(sx, cy + h); ctx.closePath();
          if (l === 1 && spikes[i * 4 + 3]) { // the logo's dashes above and below the peaks
            var d = h + 9 * s, len = 7 * s;
            ctx.rect(sx - 0.8, cy - d - len, 1.6, len); ctx.rect(sx - 0.8, cy + d, 1.6, len);
          }
        }
        ctx.fill();
      }
      ctx.globalAlpha = 0.5; ctx.fillRect(W * 0.04, cy - 0.5, W * 0.92, 1); ctx.globalAlpha = 1; // centre line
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
      if (!reduce && visible && !document.hidden) raf = requestAnimationFrame(frame);
    }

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
