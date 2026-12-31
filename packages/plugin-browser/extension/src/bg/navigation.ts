import { isHttpUrl } from "../../../src/protocol";
import { attachDebugger, detachTab } from "./connection";
import { waitForNav, waitForTabComplete } from "./input-helpers";
import {
  ABORTED_LOAD,
  CLOSE_WAIT_MS,
  PageError,
  bg,
  cdp,
  chromeError,
  isLocallyStopped,
  needGrant,
  sleep,
} from "./state";

export async function pageNavigate(tabId: number, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  needGrant(tabId, true, true);
  const action = params.action === "back" || params.action === "forward" || params.action === "reload" ? params.action : "goto";
  const url = typeof params.url === "string" ? params.url : "";
  if (action === "goto" && !isHttpUrl(url)) throw new PageError("BAD_URL", "url must be http(s)");
  let runtime = bg.runtimes.get(tabId);
  if (!runtime?.attached) {
    if (action === "goto") await chrome.tabs.update(tabId, { url });
    else if (action === "back") await chrome.tabs.goBack(tabId);
    else if (action === "forward") await chrome.tabs.goForward(tabId);
    else await chrome.tabs.reload(tabId, { bypassCache: params.ignore_cache === true });
    await sleep(150);
    await waitForTabComplete(tabId, 15_000, signal);
    await attachDebugger(tabId, () => bg.grants.has(tabId));
    runtime = bg.runtimes.get(tabId);
    let current = url;
    let errorPage = false;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.url) {
        if (tab.url.startsWith("chrome-error://")) {
          errorPage = true;
          current = bg.errorPageUrls.get(tabId) ?? current;
        } else {
          current = tab.url;
          bg.errorPageUrls.delete(tabId);
        }
      }
    } catch {
      // Tab may have closed while reading back its final URL.
    }
    return {
      url: current,
      arrived: true,
      reattached: !!runtime?.attached,
      ...(errorPage ? { errorPage: true } : {}),
    };
  }
  runtime.lastDocument = undefined;
  const gate = waitForNav(tabId, 10_000, signal);
  let errorText: string | undefined;
  let unloadBlocked = false;
  let arrived = false;
  let onBlocked = () => {};
  const blocked = new Promise<boolean>((resolve) => {
    onBlocked = () => {
      unloadBlocked = true;
      resolve(false);
    };
  });
  const leaving = { discardUnsaved: params.discard_unsaved === true, onBlocked };
  runtime.leaving = leaving;
  try {
    if (action === "goto") {
      const result = await cdp(tabId, "Page.navigate", { url });
      if (typeof result.errorText === "string" && result.errorText) errorText = result.errorText;
    } else if (action === "reload") {
      await cdp(tabId, "Page.reload", { ignoreCache: params.ignore_cache === true });
    } else {
      const history = await cdp(tabId, "Page.getNavigationHistory");
      const entries = Array.isArray(history.entries) ? (history.entries as { id?: number }[]) : [];
      const index = (typeof history.currentIndex === "number" ? history.currentIndex : 0) + (action === "back" ? -1 : 1);
      const entry = entries[index];
      if (!entry || typeof entry.id !== "number") {
        throw new PageError("NO_HISTORY", action === "back" ? "there is no earlier page in this tab" : "there is no later page in this tab");
      }
      await cdp(tabId, "Page.navigateToHistoryEntry", { entryId: entry.id });
    }
    const outcomes = [gate, blocked];
    if (errorText === ABORTED_LOAD) outcomes.push(sleep(1500).then(() => false));
    arrived = await Promise.race(outcomes);
  } finally {
    if (runtime.leaving === leaving) runtime.leaving = undefined;
  }
  if (arrived) await waitForTabComplete(tabId, 8000, signal);
  let current = url;
  let errorPage = bg.errorPageUrls.has(tabId);
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.url) {
      if (tab.url.startsWith("chrome-error://")) {
        errorPage = true;
        current = bg.errorPageUrls.get(tabId) ?? current;
      } else {
        current = tab.url;
      }
    }
  } catch {
    // Tab may have closed while reading back its final URL.
  }
  const document = bg.runtimes.get(tabId)?.lastDocument;
  const aborted = !arrived && !unloadBlocked && errorText === ABORTED_LOAD;
  return {
    url: current,
    arrived,
    ...(document && !unloadBlocked && !aborted ? { status: document.status } : {}),
    ...(errorText && !unloadBlocked ? { errorText } : {}),
    ...(unloadBlocked ? { unloadBlocked: true } : {}),
    ...(errorPage ? { errorPage: true } : {}),
  };
}

export async function pageOpen(
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ tabId: number; url: string; title: string; status?: number; errorText?: string; errorPage?: boolean }> {
  const url = typeof params.url === "string" ? params.url : "";
  if (!isHttpUrl(url)) throw new PageError("BAD_URL", "url must be http(s)");
  const created = await chrome.tabs.create({ url: "about:blank", active: false });
  const tabId = created.id;
  if (typeof tabId !== "number") throw new PageError("OPEN_FAILED", "Chrome did not create a tab");
  bg.opening.add(tabId);
  setTimeout(() => {
    bg.opening.delete(tabId);
    if (!bg.grants.has(tabId)) void detachTab(tabId);
  }, 20_000);
  await attachDebugger(tabId, () => bg.opening.has(tabId) || bg.grants.has(tabId));
  const runtime = bg.runtimes.get(tabId);
  let errorText: string | undefined;
  if (runtime?.attached) {
    const gate = waitForNav(tabId, 12_000, signal);
    const nav = await cdp(tabId, "Page.navigate", { url }).catch(() => undefined);
    if (typeof nav?.errorText === "string" && nav.errorText) errorText = nav.errorText;
    await gate;
  } else {
    await chrome.tabs.update(tabId, { url });
    await sleep(150);
  }
  await waitForTabComplete(tabId, 12_000, signal);
  if (signal.aborted) return { tabId, url, title: "" };
  let final = created;
  try {
    final = await chrome.tabs.get(tabId);
  } catch {
    // Keep the initial tab snapshot if chrome.tabs.get races with tab closure.
  }
  const errorPage = Boolean(final.url?.startsWith("chrome-error://")) || bg.errorPageUrls.has(tabId);
  const finalUrl = final.url && isHttpUrl(final.url) ? final.url : (bg.errorPageUrls.get(tabId) ?? url);
  if (errorPage && isHttpUrl(finalUrl)) bg.errorPageUrls.set(tabId, finalUrl);
  const document = bg.runtimes.get(tabId)?.lastDocument;
  return {
    tabId,
    url: finalUrl,
    title: final.title ?? "",
    ...(document ? { status: document.status } : {}),
    ...(errorText ? { errorText } : {}),
    ...(errorPage ? { errorPage: true } : {}),
  };
}

export async function pageAdopt(
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ tabId: number; url: string; title: string; errorPage?: boolean }> {
  const tabId = typeof params.tabId === "number" ? params.tabId : -1;
  if (!bg.openedByAction.has(tabId)) throw new PageError("NOT_OPENED", "no agent action opened this tab");
  const read = async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab) throw new PageError("CLOSED", "the new tab was closed");
    if (tab.incognito) throw new PageError("INCOGNITO", "the new tab is in an incognito window");
    return tab;
  };
  let tab = await read();
  const deadline = Date.now() + 5000;
  while (!isHttpUrl(tab.url ?? "") && !tab.url?.startsWith("chrome-error://") && Date.now() < deadline && !signal.aborted) {
    await sleep(100);
    tab = await read();
  }
  const errorPage = tab.url?.startsWith("chrome-error://") === true;
  if (!errorPage && !isHttpUrl(tab.url ?? "")) {
    throw new PageError("NOT_HTTP", `the new tab is on ${tab.url || "an empty page"}, not an http(s) page`);
  }
  bg.opening.add(tabId);
  setTimeout(() => {
    bg.opening.delete(tabId);
    if (!bg.grants.has(tabId)) void detachTab(tabId);
  }, 20_000);
  await attachDebugger(tabId, () => bg.opening.has(tabId) || bg.grants.has(tabId));
  if (!bg.runtimes.get(tabId)?.attached) {
    throw new PageError("ATTACH_FAILED", "Chrome did not let Agent attach to the new tab; close DevTools on it and try again");
  }
  await waitForTabComplete(tabId, 8000, signal);
  tab = await read();
  const url = errorPage ? (bg.errorPageUrls.get(tabId) ?? tab.pendingUrl ?? "") : (tab.url ?? "");
  return { tabId, url, title: tab.title ?? "", ...(errorPage ? { errorPage: true } : {}) };
}

export async function pageClose(params: Record<string, unknown>): Promise<{ ok: boolean; unloadBlocked?: boolean }> {
  const tabId = typeof params.tabId === "number" ? params.tabId : -1;
  if (tabId <= 0) throw new PageError("BAD_REQUEST", "tabId is required");
  const grant = bg.grants.get(tabId);
  if (!grant) throw new PageError("NO_GRANT", "Agent has no grant for this page.");
  if (isLocallyStopped(grant)) throw new PageError("STOPPED", "The reader stopped automation for this page.");
  if (!bg.runtimes.get(tabId)?.attached) await attachDebugger(tabId, () => bg.grants.has(tabId)).catch(() => {});
  const runtime = bg.runtimes.get(tabId);
  let onBlocked = () => {};
  const blocked = new Promise<"blocked">((resolve) => {
    onBlocked = () => resolve("blocked");
  });
  const leaving = { discardUnsaved: params.discard_unsaved === true, onBlocked };
  if (runtime) runtime.leaving = leaving;
  try {
    const outcome = await Promise.race([
      chrome.tabs.remove(tabId).then(() => "closed" as const),
      blocked,
      sleep(CLOSE_WAIT_MS).then(() => "pending" as const),
    ]);
    if (outcome === "blocked") return { ok: false, unloadBlocked: true };
    if (outcome === "pending") {
      throw new PageError("CLOSE_FAILED", "the tab did not close; Chrome may be asking the reader whether to leave the page");
    }
  } catch (error) {
    if (error instanceof PageError) throw error;
    throw new PageError("CLOSE_FAILED", chromeError(error));
  } finally {
    if (runtime?.leaving === leaving) runtime.leaving = undefined;
  }
  return { ok: true };
}
