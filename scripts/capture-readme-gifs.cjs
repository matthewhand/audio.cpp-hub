#!/usr/bin/env node
/*
 * Capture read-only screenshots of a live running audio.cpp-hub instance and
 * stitch them into animated GIFs under docs/assets/ for README.md / README_EN.md.
 *
 * Usage:
 *   HUB_URL=http://127.0.0.1:18080 node scripts/capture-readme-gifs.cjs
 */
"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { chromium } = require("@playwright/test");

const root = path.resolve(__dirname, "..");
const outDir = path.join(root, "docs", "assets");
const hubUrl = process.env.HUB_URL || "http://127.0.0.1:18080";
const FRAME_SECONDS = 2.0;

async function ensureReachable() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(`${hubUrl}/api/models`, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } finally {
    clearTimeout(timer);
  }
}

async function settle(page, ms = 650) {
  await page.waitForTimeout(ms);
}

async function openReadyPage(browser) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    serviceWorkers: "block"
  });
  await context.addInitScript(() => {
    try {
      localStorage.setItem("hub-lang", "zh");
      localStorage.setItem("hub-theme", "light");
      localStorage.setItem("hub-privacy", "1");
      localStorage.setItem("hub-model", "sanotts");
    } catch {
      // ignore opaque origins such as about:blank
    }
  });
  const page = await context.newPage();
  await page.goto(hubUrl, { waitUntil: "domcontentloaded", timeout: 20000 });
  await page
    .locator("#model-list .card-title")
    .first()
    .waitFor({ state: "attached", timeout: 20000 });
  await settle(page, 1000);
  return { context, page };
}

async function snap(page, dir, frames, label) {
  const idx = String(frames.length + 1).padStart(2, "0");
  const file = path.join(dir, `frame-${idx}-${label}.png`);
  await page.screenshot({ path: file });
  frames.push(file);
}

function stitchGif(dir, outName) {
  const outPath = path.join(outDir, outName);
  execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-framerate",
      String(1 / FRAME_SECONDS),
      "-pattern_type",
      "glob",
      "-i",
      path.join(dir, "frame-*.png"),
      "-vf",
      "fps=1,scale=960:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=192:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3",
      outPath
    ],
    { stdio: "inherit" }
  );
  const stat = fs.statSync(outPath);
  console.log(`  -> ${path.relative(root, outPath)} (${(stat.size / 1024).toFixed(1)} KiB)`);
}

async function captureOverview(browser) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acpp-gif-overview-"));
  const frames = [];
  const { context, page } = await openReadyPage(browser);
  try {
    await snap(page, dir, frames, "zh-home");

    const kokoroCard = page.locator("#model-list .card", { hasText: "Kokoro" }).first();
    if (await kokoroCard.count()) {
      await kokoroCard.scrollIntoViewIfNeeded().catch(() => {});
      if (await kokoroCard.isVisible()) {
        await kokoroCard.click();
        await settle(page, 600);
      }
    }
    const adv = page.locator("#tts-advanced summary");
    if (await adv.count()) {
      await adv.click().catch(() => {});
      await settle(page, 500);
    }
    await snap(page, dir, frames, "kokoro-advanced");

    await page.keyboard.press("Control+k");
    await settle(page, 600);
    await snap(page, dir, frames, "command-palette");
    await page.keyboard.press("Escape");
    await settle(page, 400);

    await page.click("#lang-toggle");
    await settle(page, 700);
    const sanoCard = page.locator("#model-list .card", { hasText: "SanoTTS" }).first();
    if (await sanoCard.count()) {
      await sanoCard.scrollIntoViewIfNeeded().catch(() => {});
      if (await sanoCard.isVisible()) {
        await sanoCard.click();
        await settle(page, 600);
      }
    }
    await snap(page, dir, frames, "en-ready");

    stitchGif(dir, "hub-overview.gif");
  } finally {
    await context.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function capturePanels(browser) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acpp-gif-panels-"));
  const frames = [];
  const { context, page } = await openReadyPage(browser);
  try {
    await page.click("#activity-queue-open");
    await settle(page, 1200);
    await snap(page, dir, frames, "activity-queue");
    await page.click("#activity-queue-close").catch(() => {});
    await settle(page, 400);

    await page.click("#history-btn");
    await page.locator("#history-panel:not(.hidden)").waitFor({ timeout: 10000 });
    await settle(page, 2200);
    await snap(page, dir, frames, "history");
    await page.click("#history-close");
    await page.locator("#history-panel.hidden").waitFor({ state: "attached", timeout: 10000 });
    await settle(page, 300);

    await page.click("#requests-btn");
    await page.locator("#requests-panel:not(.hidden)").waitFor({ timeout: 10000 });
    await settle(page, 1200);
    await snap(page, dir, frames, "requests");
    await page.click("#requests-close");
    await page.locator("#requests-panel.hidden").waitFor({ state: "attached", timeout: 10000 });
    await settle(page, 300);

    await page.click("#stats-btn");
    await page.locator("#stats-panel:not(.hidden)").waitFor({ timeout: 10000 });
    await settle(page, 1200);
    await snap(page, dir, frames, "stats");
    await page.click("#stats-close");
    await page.locator("#stats-panel.hidden").waitFor({ state: "attached", timeout: 10000 });
    await settle(page, 300);

    await page.click("#downloads-btn");
    await page.locator("#downloads-modal:not(.hidden)").waitFor({ timeout: 10000 });
    await settle(page, 1000);
    await snap(page, dir, frames, "downloads");

    stitchGif(dir, "hub-panels.gif");
  } finally {
    await context.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function captureThemesAndModes(browser) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acpp-gif-modes-"));
  const frames = [];
  const { context, page } = await openReadyPage(browser);
  try {
    await page.click("#lang-toggle");
    await settle(page, 600);
    await snap(page, dir, frames, "classic-light");

    await page.click("#theme-toggle");
    await settle(page, 700);
    if ((await page.getAttribute("html", "data-theme")) !== "dark") {
      await page.click("#theme-toggle");
      await settle(page, 700);
    }
    await snap(page, dir, frames, "classic-dark");

    await page.click("#studio-flow");
    await settle(page, 700);
    await snap(page, dir, frames, "flow-dark");

    await page.click("#studio-operate");
    await settle(page, 900);
    await snap(page, dir, frames, "cockpit-dark");

    await page.click("#studio-create");
    await settle(page, 600);
    await page.click("#launch-open-btn");
    await settle(page, 1800);
    await snap(page, dir, frames, "launch-modal");

    stitchGif(dir, "hub-themes-modes.gif");
  } finally {
    await context.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  await ensureReachable();
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch();
  try {
    console.log(`Capturing live hub at ${hubUrl} -> ${path.relative(root, outDir)}/`);
    await captureOverview(browser);
    await capturePanels(browser);
    await captureThemesAndModes(browser);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
