// Serve site/ or cf-site/build/ locally, then run node tests/site_layout.mjs <url>.
import assert from "node:assert/strict";
import { chromium, webkit, devices } from "playwright";

const url = process.argv[2];
assert(url, "Pass the homepage URL");
for (const engine of [webkit, chromium]) {
  const browser = await engine.launch(engine === chromium ? { channel: process.env.CHROME_CHANNEL } : {});
  try {
    for (const width of [390, 1440, 320, 641, 861]) {
      const mobile = width <= 640;
      const page = await browser.newPage({
        ...(mobile ? devices["iPhone 13"] : {}),
        viewport: { width, height: mobile ? 844 : 900 },
        reducedMotion: width === 320 ? "reduce" : "no-preference",
      });
      const errors = [];
      page.on("pageerror", e => errors.push(e.message));
      page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
      page.on("response", r => { if (r.status() >= 400) errors.push(r.url()); });
      assert.equal((await page.goto(url)).status(), 200);
      for (const theme of ["dark", "light"]) {
        if (theme === "light") await page.click("#theme-toggle");
        const result = await page.evaluate(async () => {
          await document.fonts.ready;
          await Promise.all([...document.images].map(img => {
            img.loading = "eager";
            return img.decode();
          }));
          const root = document.documentElement;
          const issues = [];
          for (const el of document.querySelectorAll("body *")) {
            const rect = el.getBoundingClientRect();
            if (rect.left < -0.5 || rect.right > root.clientWidth + 0.5)
              issues.push(el.outerHTML.slice(0, 80));
            for (const pseudo of [null, "::before", "::after"]) {
              const s = getComputedStyle(el, pseudo);
              if (s.boxShadow !== "none" || s.textShadow !== "none" || /gradient|drop-shadow/.test(s.backgroundImage + s.filter))
                issues.push([el.className, pseudo]);
            }
          }
          for (const img of document.images) {
            const frame = img.parentElement;
            if (!img.naturalWidth || img.width !== frame.clientWidth ||
                Math.abs(img.width * img.naturalHeight / img.naturalWidth - img.height) > 1.5 ||
                frame.href !== img.src || !img.src.includes("-" + root.dataset.theme + ".png"))
              issues.push(img.src);
          }
          return { scroll: root.scrollWidth, inner: innerWidth, scale: visualViewport.scale,
            theme: root.dataset.theme, issues };
        });
        console.log(engine.name(), width, theme, result.scroll, result.inner, result.scale);
        assert.equal(result.inner, width);
        assert(result.scroll <= result.inner);
        assert.equal(result.scale, 1);
        assert.equal(result.theme, theme);
        assert.deepEqual(result.issues, []);
      }
      if (width === 320) {
        // A full-page capture can temporarily collapse the canvas during resize.
        const canvas = page.locator("canvas");
        await canvas.evaluate(el => {
          el.style.width = "0";
          window.dispatchEvent(new Event("resize"));
          el.style.width = "";
          window.dispatchEvent(new Event("resize"));
        });
        const { width, height } = await canvas.boundingBox();
        await canvas.click({ position: { x: width / 2, y: height * 0.32 } });
        assert.equal(await page.evaluate(() => window.__loomCanvasState().gatesReleased), 1);
      }
      if (width === 390) {
        // Earlier stylesheets targeted .shot-panel, leaving .shot completely unstyled.
        const scroll = await page.evaluate(() => {
          document.querySelector('link[rel="stylesheet"]').disabled = true;
          return document.documentElement.scrollWidth;
        });
        assert(scroll <= width, 'Intrinsic image width escaped without the external CSS: ' + scroll);
      }
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
