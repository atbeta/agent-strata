// The offscreen document: a DOM for the service worker, which has none.

import { errorMessage, isObject } from "../../src/protocol";
import { cleanHtml } from "./clean-html";

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!isObject(message)) return false;
  if (message.type === "clean-html") {
    try {
      sendResponse({ ok: true, ...cleanHtml(String(message.html ?? ""), String(message.baseUrl ?? "")) });
    } catch (error) {
      sendResponse({ ok: false, error: errorMessage(error) });
    }
    return false;
  }
  if (message.type === "read-clipboard") {
    void navigator.clipboard.readText().then(
      (text) => sendResponse({ ok: true, text }),
      (error) => sendResponse({ ok: false, error: errorMessage(error) }),
    );
    return true;
  }
  return false;
});