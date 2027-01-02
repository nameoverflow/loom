// Minimal Canvas 2D host bridge & HiDPI playback driver for `zoetrope` (`--target js`).
// All animation, timeline, spring physics, scene graph evaluation, word wrapping,
// transforms, and verified frame clamping execute in the compiled pure-Sidra ES module.
// This file ONLY bridges browser Canvas 2D APIs, font measurement, and rAF lifecycle.

const FONT_STACKS = [
  '"Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "Helvetica Neue", Arial, sans-serif',
  '"JetBrains Mono", "SF Mono", SFMono-Regular, ui-monospace, Menlo, Consolas, monospace',
  '"Inter", -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", "Helvetica Neue", Arial, sans-serif',
];

function rgbaStr(r, g, b, a) {
  return a >= 255
    ? `rgb(${r},${g},${b})`
    : `rgba(${r},${g},${b},${(a / 255).toFixed(4)})`;
}

function buildFontString(family, size, weight) {
  const stack = FONT_STACKS[family] || FONT_STACKS[0];
  return `${weight} ${size}px ${stack}`;
}

function traceRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (r <= 0.05) {
    ctx.rect(x, y, w, h);
    return;
  }
  const cr = Math.min(r, w * 0.5, h * 0.5);
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, cr);
    return;
  }
  ctx.moveTo(x + cr, y);
  ctx.arcTo(x + w, y, x + w, y + h, cr);
  ctx.arcTo(x + w, y + h, x, y + h, cr);
  ctx.arcTo(x, y + h, x, y, cr);
  ctx.arcTo(x, y, x + w, y, cr);
  ctx.closePath();
}

function installCanvasBridge() {
  if (globalThis.__zoeBridgeInstalled) return globalThis.__zoeBridgeState;

  const state = {
    ctx: null,
    measureCtx: null,
    metricCache: new Map(),
    backingW: 1920,
    backingH: 1080,
    sceneW: 1920,
    sceneH: 1080,
    supportsLetterSpacing: false,
  };

  function getMeasureCtx() {
    if (!state.measureCtx) {
      const c = document.createElement('canvas');
      c.width = 1;
      c.height = 1;
      state.measureCtx = c.getContext('2d');
      state.supportsLetterSpacing = state.measureCtx && ('letterSpacing' in state.measureCtx);
    }
    return state.measureCtx;
  }

  function applyTracking(ctx, tracking) {
    if (state.supportsLetterSpacing) {
      ctx.letterSpacing = Math.abs(tracking) > 0.001 ? `${tracking}px` : '0px';
    }
  }

  function currentScale(ctx) {
    const m = ctx.getTransform();
    return Math.hypot(m.a, m.b) || 1;
  }

  function drawShadowOnly(ctx, traceFn, ox, oy, blur, r, g, b, a) {
    const m = ctx.getTransform();
    const s = Math.hypot(m.a, m.b) || 1;
    const shift = 30000;
    ctx.save();
    ctx.shadowColor = rgbaStr(r, g, b, a);
    ctx.shadowBlur = Math.max(0.5, blur * 0.92 * s);
    ctx.shadowOffsetX = ox * s + shift * m.a;
    ctx.shadowOffsetY = oy * s + shift * m.b;
    ctx.fillStyle = '#000';
    traceFn(-shift);
    ctx.fill();
    ctx.restore();
  }

  // Register `zoe_font_measure` so shared pure-Sidra `zoetrope.render.font`
  // (`measureTextLine` & `wrapTextLines`) uses real browser font metrics unmodified.
  globalThis.zoe_font_measure = function zoe_font_measure(text, family, size, weight, tracking, outPtr) {
    const dv = new DataView(outPtr.buf.buffer, outPtr.buf.byteOffset, outPtr.buf.byteLength);
    if (!text) {
      dv.setFloat64(outPtr.off, 0.0, true);
      dv.setFloat64(outPtr.off + 8, size * 0.95, true);
      dv.setFloat64(outPtr.off + 16, size * 0.22, true);
      return 0;
    }
    const key = `${family}|${size.toFixed(2)}|${weight}|${tracking.toFixed(2)}|${text}`;
    let cached = state.metricCache.get(key);
    if (!cached) {
      const mctx = getMeasureCtx();
      mctx.font = buildFontString(family, size, weight);
      applyTracking(mctx, tracking);
      const tm = mctx.measureText(text);
      let w = tm.width;
      if (!state.supportsLetterSpacing && Math.abs(tracking) > 0.001 && text.length > 1) {
        w = Math.max(0, w + tracking * (text.length - 1));
      }
      // Match CoreText typographic ascent (~0.95*size) so vertical positioning stays pixel-aligned.
      const rawAsc = (typeof tm.fontBoundingBoxAscent === 'number' && tm.fontBoundingBoxAscent > 0)
        ? tm.fontBoundingBoxAscent
        : size * 0.95;
      const rawDesc = (typeof tm.fontBoundingBoxDescent === 'number' && tm.fontBoundingBoxDescent > 0)
        ? tm.fontBoundingBoxDescent
        : size * 0.22;
      const asc = Math.max(rawAsc, size * 0.78);
      const desc = Math.max(rawDesc, size * 0.18);
      cached = [w, asc, desc];
      if (state.metricCache.size > 4096) state.metricCache.clear();
      state.metricCache.set(key, cached);
    }
    dv.setFloat64(outPtr.off, cached[0], true);
    dv.setFloat64(outPtr.off + 8, cached[1], true);
    dv.setFloat64(outPtr.off + 16, cached[2], true);
    return 0;
  };

  globalThis.__zoe = {
    beginFrame(w, h, bgR, bgG, bgB, bgA) {
      const ctx = state.ctx;
      if (!ctx) return;
      state.sceneW = w;
      state.sceneH = h;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.fillStyle = rgbaStr(bgR, bgG, bgB, bgA);
      ctx.fillRect(0, 0, state.backingW, state.backingH);
      const scale = Math.min(state.backingW / w, state.backingH / h);
      const offX = (state.backingW - w * scale) * 0.5;
      const offY = (state.backingH - h * scale) * 0.5;
      ctx.setTransform(scale, 0, 0, scale, offX, offY);
    },

    save() {
      state.ctx.save();
    },

    restore() {
      state.ctx.restore();
    },

    transform(a, b, c, d, e, f) {
      state.ctx.transform(a, b, c, d, e, f);
    },

    setAlpha(alpha) {
      state.ctx.globalAlpha = alpha;
    },

    clipRect(x, y, w, h) {
      const ctx = state.ctx;
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.clip();
    },

    roundRect(
      x, y, w, h, r,
      fillR, fillG, fillB, fillA,
      hasStroke, stR, stG, stB, stA, stW,
      hasShadow, shOx, shOy, shBlur, shSpread, shR, shG, shB, shA
    ) {
      const ctx = state.ctx;
      if (hasShadow && shA > 0) {
        const sp = shSpread;
        const sx = x - sp;
        const sy = y - sp;
        const sw = w + sp * 2;
        const sh = h + sp * 2;
        const sr = Math.max(0, r + sp);
        if (fillA > 0 && sp === 0) {
          const s = currentScale(ctx);
          ctx.save();
          ctx.shadowColor = rgbaStr(shR, shG, shB, shA);
          ctx.shadowBlur = Math.max(0.5, shBlur * 0.92 * s);
          ctx.shadowOffsetX = shOx * s;
          ctx.shadowOffsetY = shOy * s;
          ctx.fillStyle = rgbaStr(fillR, fillG, fillB, fillA);
          traceRoundedRect(ctx, x, y, w, h, r);
          ctx.fill();
          ctx.restore();
        } else {
          drawShadowOnly(
            ctx,
            (dx) => traceRoundedRect(ctx, sx + dx, sy, sw, sh, sr),
            shOx, shOy, shBlur, shR, shG, shB, shA
          );
          if (fillA > 0) {
            ctx.fillStyle = rgbaStr(fillR, fillG, fillB, fillA);
            traceRoundedRect(ctx, x, y, w, h, r);
            ctx.fill();
          }
        }
      } else if (fillA > 0) {
        ctx.fillStyle = rgbaStr(fillR, fillG, fillB, fillA);
        traceRoundedRect(ctx, x, y, w, h, r);
        ctx.fill();
      }

      if (hasStroke && stA > 0 && stW > 0) {
        // Inner-aligned stroke matching `zoetrope.render.raster` SDF border semantics.
        const inset = stW * 0.5;
        const iw = Math.max(0.5, w - stW);
        const ih = Math.max(0.5, h - stW);
        const ir = Math.max(0, r - inset);
        ctx.strokeStyle = rgbaStr(stR, stG, stB, stA);
        ctx.lineWidth = stW;
        traceRoundedRect(ctx, x + inset, y + inset, iw, ih, ir);
        ctx.stroke();
      }
    },

    circle(
      cx, cy, r,
      fillR, fillG, fillB, fillA,
      hasStroke, stR, stG, stB, stA, stW,
      hasShadow, shOx, shOy, shBlur, shSpread, shR, shG, shB, shA
    ) {
      const ctx = state.ctx;
      if (hasShadow && shA > 0) {
        const sr = Math.max(0.1, r + shSpread);
        if (fillA > 0 && shSpread === 0) {
          const s = currentScale(ctx);
          ctx.save();
          ctx.shadowColor = rgbaStr(shR, shG, shB, shA);
          ctx.shadowBlur = Math.max(0.5, shBlur * 0.92 * s);
          ctx.shadowOffsetX = shOx * s;
          ctx.shadowOffsetY = shOy * s;
          ctx.fillStyle = rgbaStr(fillR, fillG, fillB, fillA);
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        } else {
          drawShadowOnly(
            ctx,
            (dx) => {
              ctx.beginPath();
              ctx.arc(cx + dx, cy, sr, 0, Math.PI * 2);
            },
            shOx, shOy, shBlur, shR, shG, shB, shA
          );
          if (fillA > 0) {
            ctx.fillStyle = rgbaStr(fillR, fillG, fillB, fillA);
            ctx.beginPath();
            ctx.arc(cx, cy, r, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      } else if (fillA > 0) {
        ctx.fillStyle = rgbaStr(fillR, fillG, fillB, fillA);
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.fill();
      }

      if (hasStroke && stA > 0 && stW > 0) {
        ctx.strokeStyle = rgbaStr(stR, stG, stB, stA);
        ctx.lineWidth = stW;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.stroke();
      }
    },

    line(x1, y1, x2, y2, r, g, b, a, width, dashed) {
      const ctx = state.ctx;
      ctx.save();
      ctx.strokeStyle = rgbaStr(r, g, b, a);
      ctx.lineWidth = width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (dashed) ctx.setLineDash([5, 5]);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.restore();
    },

    pathBegin() {
      state.ctx.beginPath();
    },

    pathMoveTo(x, y) {
      state.ctx.moveTo(x, y);
    },

    pathLineTo(x, y) {
      state.ctx.lineTo(x, y);
    },

    pathEnd(closed, hasFill, fR, fG, fB, fA, hasStroke, sR, sG, sB, sA, sW) {
      const ctx = state.ctx;
      if (closed) ctx.closePath();
      if (hasFill && fA > 0) {
        ctx.fillStyle = rgbaStr(fR, fG, fB, fA);
        ctx.fill();
      }
      if (hasStroke && sA > 0 && sW > 0) {
        ctx.strokeStyle = rgbaStr(sR, sG, sB, sA);
        ctx.lineWidth = sW;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
    },

    drawText(text, x, y, family, size, weight, tracking, r, g, b, a, align) {
      const ctx = state.ctx;
      ctx.font = buildFontString(family, size, weight);
      applyTracking(ctx, tracking);
      ctx.fillStyle = rgbaStr(r, g, b, a);
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = align === 1 ? 'center' : align === 2 ? 'right' : 'left';
      ctx.fillText(text, x, y);
      if (state.supportsLetterSpacing && Math.abs(tracking) > 0.001) {
        ctx.letterSpacing = '0px';
      }
    },
  };

  globalThis.__zoeBridgeInstalled = true;
  globalThis.__zoeBridgeState = state;
  return state;
}

/**
 * Mount a pure-Sidra compiled Zoetrope ES module onto a `<canvas>` element.
 * Supports HiDPI scaling, adaptive aspect ratio, 60/120Hz rAF playback,
 * play/pause/replay/seek, `prefers-reduced-motion`, and live light/dark themes.
 */
export function mountZoetropeCanvas(canvas, mod, options = {}) {
  const bridge = installCanvasBridge();
  if (typeof mod.__sidra_init === 'function') mod.__sidra_init();

  const ctx = canvas.getContext('2d', { alpha: false });
  const fps = typeof mod.compositionFps === 'function' ? mod.compositionFps() : 60;
  const totalFrames = typeof mod.compositionDurationFrames === 'function' ? mod.compositionDurationFrames() : 2700;
  const durationSec = totalFrames / fps;
  const loop = options.loop !== false;
  const reducedMotion = !!(
    options.reducedMotion ??
    (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  );

  let playing = options.autoplay !== undefined ? !!options.autoplay : !reducedMotion;
  let theme = options.theme === 'dark' ? 1 : 0;
  let timeMs = Math.max(0, Math.round((options.initialTimeSec ?? (reducedMotion ? 10.5 : 0)) * 1000));
  let lastRenderedKey = '';
  let rafId = 0;
  let lastTick = 0;
  let inViewport = true;
  let destroyed = false;
  const onUpdate = typeof options.onUpdate === 'function' ? options.onUpdate : null;

  function syncCanvasSize() {
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(rect.width || canvas.clientWidth || 960));
    const cssH = Math.max(1, Math.round(rect.height || canvas.clientHeight || 540));
    const dprMilli = Math.min(4000, Math.max(1000, Math.round((window.devicePixelRatio || 1) * 1000)));
    const bw = typeof mod.backingDim === 'function'
      ? mod.backingDim(cssW, dprMilli, 3840)
      : Math.min(3840, Math.max(1, Math.round((cssW * dprMilli) / 1000)));
    const bh = typeof mod.backingDim === 'function'
      ? mod.backingDim(cssH, dprMilli, 2160)
      : Math.min(2160, Math.max(1, Math.round((cssH * dprMilli) / 1000)));
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
      lastRenderedKey = '';
    }
    bridge.backingW = bw;
    bridge.backingH = bh;
  }

  function currentFrame() {
    const clampedMs = Math.max(0, Math.round(timeMs));
    return typeof mod.frameFromTimeMs === 'function'
      ? mod.frameFromTimeMs(clampedMs, loop ? 1 : 0)
      : Math.min(totalFrames - 1, Math.floor((clampedMs * fps) / 1000) % totalFrames);
  }

  function render(force = false) {
    if (destroyed) return;
    syncCanvasSize();
    const frame = currentFrame();
    const key = `${frame}:${theme}:${bridge.backingW}x${bridge.backingH}`;
    if (!force && key === lastRenderedKey) return;
    bridge.ctx = ctx;
    mod.renderFrame(frame, theme);
    lastRenderedKey = key;
    if (onUpdate) {
      onUpdate({
        timeSec: (frame / fps),
        durationSec,
        frame,
        totalFrames,
        playing,
        theme: theme === 1 ? 'dark' : 'light',
      });
    }
  }

  function tick(now) {
    if (destroyed) return;
    if (lastTick === 0) lastTick = now;
    const dt = Math.min(100, Math.max(0, now - lastTick));
    lastTick = now;

    if (playing && !document.hidden && inViewport) {
      timeMs += dt;
      const totalMs = Math.round(durationSec * 1000);
      if (loop && totalMs > 0) {
        timeMs = timeMs % totalMs;
      } else if (timeMs >= totalMs) {
        timeMs = Math.max(0, totalMs - 1);
        playing = false;
      }
      render(false);
    }

    if (playing) {
      rafId = requestAnimationFrame(tick);
    } else {
      rafId = 0;
    }
  }

  function ensureLoop() {
    if (playing && !rafId && !destroyed) {
      lastTick = 0;
      rafId = requestAnimationFrame(tick);
    }
  }

  let ro = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => render(true));
    ro.observe(canvas);
  }

  let io = null;
  if (typeof IntersectionObserver !== 'undefined') {
    io = new IntersectionObserver((entries) => {
      inViewport = entries.some((e) => e.isIntersecting);
      if (inViewport) {
        lastTick = 0;
        render(false);
      }
    }, { threshold: 0.01 });
    io.observe(canvas);
  }

  // Re-measure & redraw crisply once self-hosted Inter & JetBrains Mono finish loading.
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      if (destroyed) return;
      bridge.metricCache.clear();
      render(true);
    });
  }

  const onVisChange = () => {
    if (!document.hidden) lastTick = 0;
  };
  document.addEventListener('visibilitychange', onVisChange);

  render(true);
  ensureLoop();

  return {
    play() {
      if (destroyed) return;
      if (!loop && currentFrame() >= totalFrames - 1) timeMs = 0;
      playing = true;
      render(true);
      ensureLoop();
    },
    pause() {
      playing = false;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      render(true);
    },
    toggle() {
      if (playing) this.pause(); else this.play();
    },
    replay() {
      timeMs = 0;
      playing = true;
      render(true);
      ensureLoop();
    },
    seek(sec) {
      const clamped = Math.max(0, Math.min(durationSec - 0.001, Number(sec) || 0));
      timeMs = Math.round(clamped * 1000);
      render(true);
    },
    seekFrame(frame) {
      const f = Math.max(0, Math.min(totalFrames - 1, Math.round(Number(frame) || 0)));
      timeMs = Math.round((f / fps) * 1000);
      render(true);
    },
    setTheme(t) {
      const next = t === 'dark' ? 1 : 0;
      if (next !== theme) {
        theme = next;
        render(true);
      }
    },
    getState() {
      const frame = currentFrame();
      return {
        timeSec: frame / fps,
        durationSec,
        frame,
        totalFrames,
        playing,
        theme: theme === 1 ? 'dark' : 'light',
      };
    },
    destroy() {
      destroyed = true;
      playing = false;
      if (rafId) cancelAnimationFrame(rafId);
      if (ro) ro.disconnect();
      if (io) io.disconnect();
      document.removeEventListener('visibilitychange', onVisChange);
    },
  };
}
