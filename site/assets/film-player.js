// Lightweight playback & theme controller for the live Zoetrope Canvas 2D stage (`#film`).
// Mounts the compiled pure-Sidra ES module (`./loom-shuttle-weave.js`) via `./zoetrope-canvas.js`.

import * as loomShuttle from './loom-shuttle-weave.js';
import { mountZoetropeCanvas } from './zoetrope-canvas.js';

const canvas = document.getElementById('hero-canvas');
if (canvas) {
  const root = document.documentElement;
  const playBtn = document.getElementById('film-play-btn');
  const replayBtn = document.getElementById('film-replay-btn');
  const progressEl = document.getElementById('film-progress');
  const progressFill = document.getElementById('film-progress-fill');
  const timeLabel = document.getElementById('film-time');
  const chapters = Array.from(document.querySelectorAll('.film-ch'));
  const chapterStarts = [0, 11.5, 21.5, 30.0, 38.5];

  function fmt(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? '0' + r : r}`;
  }

  function syncUI(st) {
    const dur = st.durationSec || 45;
    const cur = st.timeSec || 0;
    const pct = Math.max(0, Math.min(100, (cur / dur) * 100));
    if (progressFill) progressFill.style.width = `${pct.toFixed(2)}%`;
    if (progressEl) {
      progressEl.setAttribute('aria-valuenow', String(Math.round(cur)));
      progressEl.setAttribute('aria-valuemax', String(Math.round(dur)));
      progressEl.setAttribute('aria-valuetext', `${fmt(cur)} of ${fmt(dur)}`);
    }
    if (timeLabel) timeLabel.textContent = `${fmt(cur)} / ${fmt(dur)}`;
    if (playBtn) {
      const paused = !st.playing;
      playBtn.classList.toggle('is-paused', paused);
      playBtn.setAttribute('aria-label', paused ? 'Play animation' : 'Pause animation');
    }
    let activeIdx = 0;
    for (let i = chapterStarts.length - 1; i >= 0; i--) {
      if (cur >= chapterStarts[i] - 0.1) {
        activeIdx = i;
        break;
      }
    }
    chapters.forEach((btn, idx) => {
      btn.classList.toggle('is-active', idx === activeIdx);
    });
  }

  const player = mountZoetropeCanvas(canvas, loomShuttle, {
    theme: root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light',
    loop: true,
    onUpdate: syncUI,
  });

  // Expose player handle for keyboard shortcuts & automated verification.
  window.__loomFilmPlayer = player;

  // Keep Canvas 2D stage in sync with site light/dark studio-paper theme.
  const themeObserver = new MutationObserver(() => {
    player.setTheme(root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light');
  });
  themeObserver.observe(root, { attributes: true, attributeFilter: ['data-theme'] });

  if (playBtn) {
    playBtn.addEventListener('click', () => player.toggle());
  }

  if (replayBtn) {
    replayBtn.addEventListener('click', () => player.replay());
  }

  canvas.addEventListener('click', () => player.toggle());

  // Click & pointer-drag scrubbing on the progress bar.
  if (progressEl) {
    let dragging = false;
    let wasPlaying = false;

    function seekFromPointer(e) {
      const rect = progressEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      player.seek(ratio * player.getState().durationSec);
    }

    progressEl.addEventListener('pointerdown', (e) => {
      dragging = true;
      wasPlaying = player.getState().playing;
      player.pause();
      if (progressEl.setPointerCapture) progressEl.setPointerCapture(e.pointerId);
      seekFromPointer(e);
    });

    progressEl.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      seekFromPointer(e);
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      if (progressEl.releasePointerCapture && e.pointerId !== undefined) {
        try { progressEl.releasePointerCapture(e.pointerId); } catch (_) {}
      }
      if (wasPlaying) player.play();
    };
    progressEl.addEventListener('pointerup', endDrag);
    progressEl.addEventListener('pointercancel', endDrag);

    progressEl.addEventListener('keydown', (e) => {
      const st = player.getState();
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        player.seek(Math.min(st.durationSec - 0.05, st.timeSec + 1));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        player.seek(Math.max(0, st.timeSec - 1));
      } else if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        player.toggle();
      }
    });
  }

  chapters.forEach((btn) => {
    btn.addEventListener('click', () => {
      const seek = parseFloat(btn.getAttribute('data-seek')) || 0;
      player.seek(seek);
      player.play();
    });
  });

  syncUI(player.getState());
}
