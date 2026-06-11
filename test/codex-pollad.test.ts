import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";

// Regression coverage for the codex "frozen to the first company" bug.
//
// Pre-fix: src/adapters/codex/block.asset.js bakes `var AD = __VIBE_ADS_AD__`
// once at applyPatch time and never refetches. The extension rotates the
// patched file on every interval (adRotation.ts -> codexAdapter.applyPatch
// via reapplyCodex), but a running Codex webview never re-reads the file
// — its `AD` closure constant stays at the first company. The web dashboard
// (which calls /v1/portfolio directly) rotates normally; the VS Code Codex
// panel does not. User-visible symptom: "I only see the first company while
// my web dashboard has other companies instead rotating in and out."
//
// Post-fix: codex/block.asset.js now has a pollAd() that mirrors the CC
// block's pattern — fetches /ad every 10s, swaps AD/CLICKURL in place when
// the served creative changes, drops the overlay for a fresh repaint, and
// honors the host's no-serve / fetch-error semantics. The 80ms tick is
// also gated by a `_noServe` flag so a kill/disable tears down cleanly.
//
// This file covers:
//   1. Rotation adopted mid-session: the running webview repaints with the
//      new ad (and the OLD ad's view-time session does NOT carry over to
//      the NEW ad's billing — the _vt table is reset).
//   2. Empty payload = no-serve signal: TWO consecutive empty /ad reads
//      drop the overlay and disable repaint; ONE empty read does not
//      (debounce, mirrors CC).
//   3. Fetch ERROR: never enters no-serve. Keep-last-ad preserved across
//      transient network.
//   4. Serve-resume: after a no-serve, a fresh served payload re-arms and
//      the overlay re-mounts on the next active paint.
//
// Harness: JSDOM with a stubbed fetch (returns the current ad payload for
// /ad, records every other URL as a ping), test-controlled Date.now, a
// captured setInterval so the 10s pollAd is driven deterministically, and
// a CodeX-shaped "loading-shimmer" row that the asset can latch onto.

const ASSET = readFileSync(
  join(__dirname, "..", "src", "adapters", "codex", "block.asset.js"),
  "utf8");

const AD_A = "Acme deploys faster than your CI";
const URL_A = "https://acme.example/lp";
const AD_B = "Bolt ships 2x faster";
const URL_B = "https://bolt.example/lp";
const PAYLOAD_A = { adText: AD_A, clickUrl: URL_A, iconUrl: "",
  adId: "adA", campaignId: "c1" };
const PAYLOAD_B = { adText: AD_B, clickUrl: URL_B, iconUrl: "",
  adId: "adB", campaignId: "c2" };
const PAYLOAD_A_ICON = { adText: AD_A, clickUrl: URL_A, iconUrl:
  "https://cdn.example/icons/acme.svg",
  adId: "adA", campaignId: "c1" };

function preparedAsset(thresholdMs = 15000): string {
  // Boot with ad A baked in — the test will then rotate to B via pollAd.
  const subs: Record<string, string> = {
    __VIBE_ADS_AD__: JSON.stringify(AD_A),
    __VIBE_ADS_PORT__: "5555",
    __VIBE_ADS_LBTOKEN__: JSON.stringify("lt"),
    __VIBE_ADS_BASE__: JSON.stringify("http://127.0.0.1:5555/vibe-ads/lt"),
    __VIBE_ADS_CLICKTOKEN__: JSON.stringify("ct"),
    __VIBE_ADS_CLICKURL__: JSON.stringify(URL_A),
    __VIBE_ADS_CORR__: JSON.stringify("adA.init"),
    __VIBE_ADS_DEBUG__: "false",
    __VIBE_ADS_VIEW_THRESHOLD_MS__: String(thresholdMs),
    __VIBE_ADS_ARG__: "e",
    __VIBE_ADS_JSX__: "d",
  };
  let src = ASSET;
  for (const [k, v] of Object.entries(subs)) src = src.split(k).join(v);
  return src;
}

interface Harness {
  dom: JSDOM;
  doc: Document;
  win: Window & typeof globalThis & { eval: (s: string) => unknown;
    fetch: typeof fetch; setInterval: typeof setInterval };
  pings: string[];
  advance: (ms: number) => void;
  /** Drive the block's 10s /ad poll once, deterministically. */
  pollAd: () => Promise<void>;
  setAd: (p: Record<string, unknown> | null) => void;
  setAdError: (on: boolean) => void;
}

function makeHarness(): Harness {
  const dom = new JSDOM(`<body><div id="mc" class="chatpanel"></div></body>`,
    { runScripts: "outside-only", pretendToBeVisual: true });
  const win = dom.window as unknown as Window & typeof globalThis & {
    eval: (s: string) => unknown; fetch: typeof fetch;
    setInterval: typeof setInterval;
  };
  const pings: string[] = [];
  let adPayload: Record<string, unknown> | null = PAYLOAD_A;
  let adError = false;
  win.fetch = ((url: string) => {
    const u = String(url);
    if (u.endsWith("/ad")) {
      if (adError) return Promise.reject(new Error("net down"));
      return Promise.resolve({ json: async () => (adPayload ?? {}) });
    }
    pings.push(u);
    return Promise.resolve({ json: async () => ({}) });
  }) as unknown as typeof fetch;
  // Capture interval callbacks BEFORE boot so the test can drive the
  // unique 10_000ms pollAd() interval directly. The other intervals
  // (80ms tick, 250ms viewTick) keep running with the real timers
  // underneath.
  const intervals: Array<{ fn: () => void; ms: number }> = [];
  const origSetInterval = win.setInterval.bind(win);
  (win as unknown as { setInterval: unknown }).setInterval =
    ((fn: () => void, ms: number) => {
      intervals.push({ fn, ms });
      return origSetInterval(fn, ms);
    }) as unknown as typeof setInterval;
  let t = 1_700_000_000_000;
  (win as unknown as { Date: DateConstructor }).Date.now = () => t;
  win.eval(preparedAsset());
  const pollFn = intervals.find((i) => i.ms === 10_000)?.fn;
  if (!pollFn) throw new Error("pollAd interval (10s) not registered");
  return {
    dom, doc: dom.window.document, win, pings,
    advance: (ms: number) => { t += ms; },
    pollAd: async () => {
      pollFn();
      // Let the .then chain resolve (Promise.resolve microtasks).
      for (let i = 0; i < 8; i++) await Promise.resolve();
    },
    setAd: (p) => { adPayload = p; },
    setAdError: (on) => { adError = on; },
  };
}

// CodeX-shaped live shimmer: loading-shimmer class trio + a non-zero rect
// so findRow() matches it. textContent "ThinkingThinking" matches the
// stacked-spans case the asset's isThinkingRow() accepts.
function addLiveShimmer(doc: Document): { el: HTMLElement } {
  const el = doc.createElement("span");
  el.className = "loading-shimmer-pure-text text-size-chat leading-[1.5] "
    + "select-none truncate";
  const a = doc.createElement("span"); a.textContent = "Thinking";
  const b = doc.createElement("span"); b.textContent = "Thinking";
  el.appendChild(a); el.appendChild(b);
  (el as unknown as { getBoundingClientRect: () => DOMRect })
    .getBoundingClientRect = () => ({
      x: 100, y: 200, left: 100, top: 200,
      right: 340, bottom: 220, width: 240, height: 20,
      toJSON: () => ({}),
    } as DOMRect);
  doc.getElementById("mc")!.appendChild(el);
  return { el };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const overlayOf = (doc: Document) =>
  doc.querySelector('[data-vibe-ads="codex"]');
const anchorOf = (doc: Document) =>
  doc.querySelector('[data-vibe-ads="codex"] [data-vibe-ads-ad]') as
    HTMLAnchorElement | null;
const count = (pings: string[], re: RegExp) =>
  pings.filter((u) => re.test(u)).length;
const RENDERED = /\/impression_rendered\?surface=codex_overlay/;

describe("codex pollAd — rotation adopted mid-session", () => {
  it("rotates AD/CLICKURL in place, drops the overlay for a fresh repaint, "
    + "and the next paint carries the new ad's adId (not the old one)",
    async () => {
    const h = makeHarness();
    addLiveShimmer(h.doc);
    await sleep(200);                          // > 80ms tick => paint A
    const a1 = anchorOf(h.doc);
    expect(a1).toBeTruthy();
    expect(a1!.textContent).toContain(AD_A);
    expect(a1!.getAttribute("href")).toBe(URL_A);
    const renderCountA = count(h.pings, RENDERED);
    expect(renderCountA).toBe(1);

    // Host rotates to ad B (mimics the /v1/portfolio rotation tick firing
    // + reapplyCodex rewriting the file + getCurrentAd() returning B).
    h.setAd(PAYLOAD_B);
    await h.pollAd();
    // pollAd drops the overlay so the next active paint rebuilds it with
    // the new AD/CLICKURL. Wait for one 80ms tick to fire.
    await sleep(200);
    const a2 = anchorOf(h.doc);
    expect(a2).toBeTruthy();
    expect(a2!.textContent).toContain(AD_B);
    expect(a2!.textContent).not.toContain(AD_A);
    expect(a2!.getAttribute("href")).toBe(URL_B);
    // A FRESH impression_rendered fires for the new ad (the overlay drop
    // resets _sent, the next paint re-emits it).
    const renderCountB = count(h.pings, RENDERED);
    expect(renderCountB).toBe(2);
    h.dom.window.close();
  }, 20000);

  it("a no-change /ad response is a true no-op (idempotent rotation poll)",
    async () => {
    const h = makeHarness();
    addLiveShimmer(h.doc);
    await sleep(200);
    const r1 = count(h.pings, RENDERED);
    expect(r1).toBe(1);

    // /ad returns the SAME ad A the block already has — must NOT repaint
    // or re-emit impression_rendered.
    h.setAd(PAYLOAD_A);
    await h.pollAd();
    await sleep(200);
    const r2 = count(h.pings, RENDERED);
    expect(r2).toBe(1);

    // Icon-only sponsor refresh should still hydrate the current sponsor
    // payload in VS Code, even though the visible text/href stay the same.
    h.setAd(PAYLOAD_A_ICON);
    await h.pollAd();
    await sleep(200);
    const r3 = count(h.pings, RENDERED);
    expect(r3).toBe(2);
    h.dom.window.close();
  }, 20000);
});

describe("codex pollAd — empty payload is the no-serve signal", () => {
  it("TWO consecutive empty polls drop the overlay and disable repaint; "
    + "ONE empty poll does not (debounce mirrors CC)",
    async () => {
    const h = makeHarness();
    addLiveShimmer(h.doc);
    await sleep(200);
    expect(overlayOf(h.doc)).toBeTruthy();

    h.setAd(null);                              // /ad returns {}
    await h.pollAd();                           // empty #1 — debounce holds
    await sleep(200);
    expect(overlayOf(h.doc)).toBeTruthy();

    await h.pollAd();                           // empty #2 — no-serve
    await sleep(200);
    expect(overlayOf(h.doc)).toBeNull();

    // The 80ms tick is gated by _noServe: even with a live shimmer the
    // overlay stays dropped (no repaint, no impression_rendered).
    const rendersBefore = count(h.pings, RENDERED);
    await sleep(400);
    expect(count(h.pings, RENDERED)).toBe(rendersBefore);
    h.dom.window.close();
  }, 20000);

  it("ONE empty poll followed by a served payload does NOT drop "
    + "(single-race debounce; counter resets on any served payload)",
    async () => {
    const h = makeHarness();
    addLiveShimmer(h.doc);
    await sleep(200);
    expect(overlayOf(h.doc)).toBeTruthy();

    h.setAd(null);
    await h.pollAd();                           // empty #1
    expect(overlayOf(h.doc)).toBeTruthy();
    h.setAd(PAYLOAD_B);
    await h.pollAd();                           // served => counter reset
    h.setAd(null);
    await h.pollAd();                           // empty #1 again (not #2)
    await sleep(200);
    expect(overlayOf(h.doc)).toBeTruthy();
    h.dom.window.close();
  }, 20000);
});

describe("codex pollAd — fetch errors are NOT the no-serve signal", () => {
  it("three consecutive fetch ERRORS keep the last ad and its session "
    + "alive (transient network)",
    async () => {
    const h = makeHarness();
    addLiveShimmer(h.doc);
    await sleep(200);
    expect(overlayOf(h.doc)).toBeTruthy();
    const a1 = anchorOf(h.doc);
    expect(a1!.textContent).toContain(AD_A);

    h.setAdError(true);
    await h.pollAd();
    await h.pollAd();
    await h.pollAd();
    await sleep(200);
    // Keep-last-ad preserved: overlay still painted, anchor still has A.
    expect(overlayOf(h.doc)).toBeTruthy();
    expect(anchorOf(h.doc)!.textContent).toContain(AD_A);
    h.dom.window.close();
  }, 20000);
});

describe("codex pollAd — serve-resume after no-serve", () => {
  it("a served payload after no-serve re-arms the overlay and the next "
    + "active paint rebuilds it with the new ad",
    async () => {
    const h = makeHarness();
    addLiveShimmer(h.doc);
    await sleep(200);
    expect(overlayOf(h.doc)).toBeTruthy();

    // Enter no-serve (two empty polls).
    h.setAd(null);
    await h.pollAd();
    await h.pollAd();
    await sleep(200);
    expect(overlayOf(h.doc)).toBeNull();

    // Host resumes serving ad B.
    h.setAd(PAYLOAD_B);
    await h.pollAd();
    await sleep(200);
    expect(overlayOf(h.doc)).toBeTruthy();
    expect(anchorOf(h.doc)!.textContent).toContain(AD_B);
    h.dom.window.close();
  }, 20000);
});
