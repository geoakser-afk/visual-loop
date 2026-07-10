#!/usr/bin/env node
// visual-loop — render local HTML pages in a real browser, screenshot every
// breakpoint, and run automated visual-bug heuristics. Built so a workflow
// agent can SEE the render (and read a machine summary of likely defects)
// instead of blindly reading CSS.
//
// Usage:
//   node shoot.mjs <siteDir> [--out <shotsDir>] [--pages a.html,b.html] [--full] [--chrome <path>]
//
// Defaults: shoots every *.html in <siteDir>, three breakpoints, full-page,
// writes PNGs + a report.json + report.md into <siteDir>/../visual-loop/shots
// (or --out). Exit code is 0 even with findings; the report carries severity.

import { chromium } from 'playwright-core';
import { readdirSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join, basename, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
if (!args.length || args[0].startsWith('--')) {
  console.error('usage: node shoot.mjs <siteDir> [--out dir] [--pages a.html,b.html] [--full] [--chrome path]');
  process.exit(2);
}

const siteDir = resolve(args[0]);
const opt = (flag, def = null) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const has = (flag) => args.includes(flag);

const outDir = resolve(opt('--out', join(scriptDir, 'shots')));
const fullPage = has('--full') || true; // full-page by default; the whole point is to see below the fold
const pagesArg = opt('--pages');

// Find Chrome — prefer an explicit --chrome, then known Windows install paths.
const CHROME_CANDIDATES = [
  opt('--chrome'),
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);
const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chromePath) {
  console.error('No Chrome/Edge found. Pass --chrome <path-to-chrome.exe>.');
  process.exit(2);
}

const BREAKPOINTS = [
  { name: 'desktop', width: 1440, height: 900, dsf: 1 },
  { name: 'tablet', width: 820, height: 1180, dsf: 2 },
  { name: 'mobile', width: 390, height: 844, dsf: 3 },
];

const htmlPages = (() => {
  if (pagesArg) return pagesArg.split(',').map((s) => s.trim()).filter(Boolean);
  return readdirSync(siteDir).filter((f) => f.toLowerCase().endsWith('.html')).sort();
})();

if (!htmlPages.length) {
  console.error(`No .html files found in ${siteDir}`);
  process.exit(2);
}

mkdirSync(outDir, { recursive: true });

// ── In-page audit. Runs in the rendered DOM, after fonts/images settle. ──
// Catches exactly the classes George hit: broken images, stretched/distorted
// images (rendered box aspect vs natural aspect with no object-fit), low
// contrast text, horizontal overflow, and invisible gradient-clipped text.
const AUDIT_FN = () => {
  const findings = [];
  const vw = window.innerWidth;

  // 1. Images: broken, zero-size, or distorted (aspect mismatch w/o object-fit)
  for (const img of Array.from(document.images)) {
    const r = img.getBoundingClientRect();
    const cs = getComputedStyle(img);
    const sel = img.id ? `#${img.id}` : (img.className ? `img.${String(img.className).split(' ')[0]}` : 'img');
    const src = (img.currentSrc || img.src || '').split('/').slice(-1)[0];
    if (!img.complete || img.naturalWidth === 0) {
      findings.push({ type: 'broken-image', severity: 'high', sel, src, msg: `Image failed to load (${src || 'no src'})` });
      continue;
    }
    if (r.width < 2 || r.height < 2) {
      findings.push({ type: 'collapsed-image', severity: 'medium', sel, src, msg: `Image renders at ${Math.round(r.width)}x${Math.round(r.height)}px` });
      continue;
    }
    const natAspect = img.naturalWidth / img.naturalHeight;
    const boxAspect = r.width / r.height;
    const objFit = cs.objectFit;
    const distortion = Math.abs(natAspect - boxAspect) / natAspect;
    // Only flag distortion when object-fit won't rescue it (fill / none / unset-stretch).
    if ((objFit === 'fill' || objFit === 'none' || objFit === '') && distortion > 0.12) {
      findings.push({
        type: 'stretched-image', severity: 'high', sel, src,
        msg: `Likely stretched: natural ${img.naturalWidth}x${img.naturalHeight} (ar ${natAspect.toFixed(2)}) rendered ${Math.round(r.width)}x${Math.round(r.height)} (ar ${boxAspect.toFixed(2)}), object-fit:${objFit || 'unset'}`,
      });
    }
  }

  // 2. Horizontal overflow (page wider than viewport → mobile scroll bug)
  const docW = document.documentElement.scrollWidth;
  if (docW > vw + 2) {
    // Find the widest offending element to name it
    let worst = null, worstRight = vw;
    for (const el of Array.from(document.body.querySelectorAll('*'))) {
      const rr = el.getBoundingClientRect();
      if (rr.right > worstRight + 1 && rr.width > 0) { worstRight = rr.right; worst = el; }
    }
    const wsel = worst ? (worst.id ? `#${worst.id}` : `${worst.tagName.toLowerCase()}.${String(worst.className).split(' ')[0] || ''}`) : '?';
    findings.push({ type: 'horizontal-overflow', severity: 'high', sel: wsel, msg: `Page scrolls horizontally: content ${docW}px > viewport ${vw}px (widest: ${wsel})` });
  }

  // 3. Gradient-clipped text that rendered invisible (transparent fill + no bg paint)
  for (const el of Array.from(document.querySelectorAll('h1,h2,h3,.wordmark,[class*="accent"],[class*="gradient"]'))) {
    const cs = getComputedStyle(el);
    const clipped = cs.webkitBackgroundClip === 'text' || cs.backgroundClip === 'text';
    const fill = cs.webkitTextFillColor;
    if (clipped && (fill === 'transparent' || fill === 'rgba(0, 0, 0, 0)')) {
      const bg = cs.backgroundImage;
      if (!bg || bg === 'none') {
        const txt = (el.textContent || '').trim().slice(0, 40);
        findings.push({ type: 'invisible-clipped-text', severity: 'high', sel: el.tagName.toLowerCase(), msg: `Gradient-clipped text has transparent fill but no background-image → invisible: "${txt}"` });
      }
    }
  }

  // 4. Low-contrast text over image/dark scrim (sample: text elements whose
  //    parent has a background-image — the classic "muddy glare" unreadable label)
  const parseRgb = (s) => { const m = s.match(/[\d.]+/g); return m ? m.slice(0, 3).map(Number) : [0, 0, 0]; };
  const lum = ([r, g, b]) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  for (const el of Array.from(document.querySelectorAll('h1,h2,h3,p,a,span,li')).slice(0, 400)) {
    const txt = (el.textContent || '').trim();
    if (txt.length < 2 || el.children.length > 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > 4000) continue;
    let p = el.parentElement, overImg = false, depth = 0;
    while (p && depth < 4) { const pcs = getComputedStyle(p); if (pcs.backgroundImage && pcs.backgroundImage !== 'none' && !pcs.backgroundImage.includes('gradient')) { overImg = true; break; } p = p.parentElement; depth++; }
    if (!overImg) continue;
    const fg = parseRgb(getComputedStyle(el).color);
    // Without a reliable backdrop sample we flag text-over-photo for human/vision check
    findings.push({ type: 'text-over-image', severity: 'low', sel: el.tagName.toLowerCase(), msg: `Text sits over a photo background — verify contrast/scrim: "${txt.slice(0, 40)}" (color rgb(${fg.join(',')}))` });
    if (findings.filter((f) => f.type === 'text-over-image').length >= 8) break;
  }

  return { vw, docW, imgCount: document.images.length, findings };
};

const report = { generatedAt: new Date().toISOString(), siteDir, chromePath, pages: [] };

const browser = await chromium.launch({ executablePath: chromePath, headless: true, args: ['--hide-scrollbars', '--force-color-profile=srgb'] });

for (const page of htmlPages) {
  const filePath = join(siteDir, page);
  if (!existsSync(filePath)) { console.error(`skip (missing): ${page}`); continue; }
  const url = pathToFileURL(filePath).href;
  const pageEntry = { page, url, breakpoints: [] };

  for (const bp of BREAKPOINTS) {
    const consoleErrors = [];
    // Load + fully settle a page at a given device-scale-factor. Returns the
    // page object so the caller can measure/screenshot it.
    const loadSettled = async (dsf) => {
      const ctx = await browser.newContext({ viewport: { width: bp.width, height: bp.height }, deviceScaleFactor: dsf });
      const pg = await ctx.newPage();
      pg.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200)); });
      pg.on('pageerror', (e) => consoleErrors.push('pageerror: ' + String(e).slice(0, 200)));
      await pg.goto(url, { waitUntil: 'load', timeout: 30000 });
      await pg.evaluate(() => (document.fonts ? document.fonts.ready : Promise.resolve()));
      // Step-scroll the whole page to trigger lazy images / entrance animations.
      await pg.evaluate(async () => {
        const h = document.body.scrollHeight, step = window.innerHeight * 0.8;
        for (let y = 0; y < h; y += step) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 120)); }
        window.scrollTo(0, 0); await new Promise((r) => setTimeout(r, 200));
      });
      try { await pg.waitForLoadState('networkidle', { timeout: 15000 }); } catch { /* keep going */ }
      // Poll until every image truly loaded (naturalWidth>0), or 25s — kills the
      // false-positive "broken-image" flags that slow remote images caused.
      await pg.waitForFunction(
        () => Array.from(document.images).every((i) => i.complete && i.naturalWidth > 0),
        null, { timeout: 25000 }
      ).catch(() => {});
      await pg.evaluate(async () => {
        const t = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
        await Promise.all(Array.from(document.images).map((i) => t(i.decode().catch(() => {}), 4000)));
      });
      return { ctx, pg };
    };

    let audit = { findings: [] };
    let { ctx, pg } = { ctx: null, pg: null };
    try {
      ({ ctx, pg } = await loadSettled(bp.dsf));
      // Chromium tiles (and visibly DUPLICATES strips of) any screenshot whose
      // pixel height exceeds ~16,384. Full-page height × dsf can blow past that
      // on tall mobile pages. If so, recreate the context at a clamped dsf so
      // the captured image stays under the limit — no tiling, no fake "page
      // renders twice" bug. (This was a real false positive we hit.)
      const MAX_PX = 16000;
      const docH = await pg.evaluate(() => document.documentElement.scrollHeight);
      if (docH * bp.dsf > MAX_PX) {
        const safeDsf = Math.max(1, Math.floor(MAX_PX / docH));
        if (safeDsf < bp.dsf) {
          await ctx.close();
          ({ ctx, pg } = await loadSettled(safeDsf));
          console.error(`  ${bp.name}: ${page} is ${docH}px tall — clamped dsf ${bp.dsf}→${safeDsf} to avoid capture tiling`);
        }
      }
      audit = await pg.evaluate(AUDIT_FN);
    } catch (e) {
      audit = { findings: [{ type: 'render-error', severity: 'high', sel: '-', msg: String(e).slice(0, 200) }] };
    }

    const shotName = `${basename(page, '.html')}__${bp.name}.png`;
    const shotPath = join(outDir, shotName);
    try { if (pg) await pg.screenshot({ path: shotPath, fullPage }); } catch (e) { /* keep audit even if shot fails */ }

    if (consoleErrors.length) audit.findings.push({ type: 'console-error', severity: 'medium', sel: '-', msg: consoleErrors.slice(0, 5).join(' | ') });

    pageEntry.breakpoints.push({ breakpoint: bp.name, viewport: `${bp.width}x${bp.height}`, screenshot: shotName, findings: audit.findings || [], stats: { imgCount: audit.imgCount, docW: audit.docW } });
    if (ctx) await ctx.close();
  }
  report.pages.push(pageEntry);
  const n = pageEntry.breakpoints.reduce((s, b) => s + b.findings.length, 0);
  console.error(`shot ${page} (${pageEntry.breakpoints.length} bp, ${n} findings)`);
}

await browser.close();

// ── Write reports ──
writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));

const sevRank = { high: 0, medium: 1, low: 2 };
let md = `# Visual QA report\n\n- Generated: ${report.generatedAt}\n- Site: \`${siteDir}\`\n- Pages: ${report.pages.length} · Breakpoints: ${BREAKPOINTS.map((b) => b.name).join(', ')}\n- Screenshots: \`${outDir}\`\n\n`;
let totalHigh = 0, totalMed = 0, totalLow = 0;
for (const p of report.pages) {
  const all = p.breakpoints.flatMap((b) => b.findings.map((f) => ({ ...f, bp: b.breakpoint })));
  md += `## ${p.page}\n\n`;
  if (!all.length) { md += `No automated findings. (Eyeball the screenshots to confirm.)\n\n`; continue; }
  all.sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);
  for (const f of all) {
    if (f.severity === 'high') totalHigh++; else if (f.severity === 'medium') totalMed++; else totalLow++;
    md += `- **[${f.severity.toUpperCase()}]** \`${f.type}\` @ \`${f.sel}\` (${f.bp})${f.src ? ` [${f.src}]` : ''} — ${f.msg}\n`;
  }
  md += `\n`;
}
md = md.replace('## ' + (report.pages[0]?.page || ''), `**Totals:** ${totalHigh} high · ${totalMed} medium · ${totalLow} low\n\n---\n\n## ${report.pages[0]?.page || ''}`);
writeFileSync(join(outDir, 'report.md'), md);

console.error(`\nDONE → ${join(outDir, 'report.md')}  (${totalHigh} high / ${totalMed} med / ${totalLow} low)`);
