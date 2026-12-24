const endpoint = "https://index-translate.bilibili.com/v1/chat/completions";
const activeRules = new Set();

function fatal(message) {
  return Object.assign(new Error(message), { fatal: true });
}

// Limit header changes to one background POST, even when a custom service
// happens to use the same host. Reclaim abandoned rule slots on reuse.
async function withIndexRoute(send) {
  const network = chrome.declarativeNetRequest;
  if (!network?.updateSessionRules) throw fatal("Index-Translate requires the extension's network permission.");
  let id = 860001;
  while (activeRules.has(id)) id++;
  const url = endpoint + "?bdsp=" + crypto.randomUUID();
  activeRules.add(id);
  try {
    try {
      await network.updateSessionRules({
        removeRuleIds: [id],
        addRules: [{
          id, priority: 1,
          condition: {
            initiatorDomains: [chrome.runtime.id], tabIds: [chrome.tabs.TAB_ID_NONE],
            requestMethods: ["post"], resourceTypes: ["xmlhttprequest"],
            urlFilter: "|" + url + "|", isUrlFilterCaseSensitive: true,
          },
          action: {
            type: "modifyHeaders", requestHeaders: [
              { header: "User-Agent", operation: "set", value: "Index-Translate-Client/1.0" },
              ...["Origin", "Referer", "Cookie"].map(header => ({ header, operation: "remove" })),
            ],
          },
        }],
      });
    } catch (error) {
      throw fatal(error.message);
    }
    try {
      return await send(url);
    } finally {
      // Retrying cleanup must never repeat the translation.
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await network.updateSessionRules({ removeRuleIds: [id] });
          break;
        } catch (error) {
          if (attempt) console.warn("Index-Translate rule cleanup failed", error.message);
        }
      }
    }
  } finally {
    activeRules.delete(id);
  }
}

// Accept only complete, unambiguous string arrays. Never replace punctuation
// inside translated text or infer where an unescaped quote should end.
function punctuatedStrings(text, sources) {
  if (!(text.startsWith("[") && text.endsWith("]") || text.startsWith("［") && text.endsWith("］"))) return null;
  const token = /"(?:[^"\\]|\\.)*"|“[^“”"＂\\]*”|＂[^"＂\\]*＂/y;
  const spaces = /[ \t\r\n]*/y;
  const values = [];
  spaces.lastIndex = 1;
  for (const source of sources) {
    spaces.exec(text);
    token.lastIndex = spaces.lastIndex;
    const literal = token.exec(text)?.[0];
    if (!literal) return null;
    if (literal.startsWith('"')) {
      values.push(JSON.parse(literal));
    } else {
      if (/["'“”＂«»„‟「」『』‘’‹›]/.test(source) || /[\u0000-\u001f]/.test(literal)) return null;
      values.push(literal.slice(1, -1));
    }
    spaces.lastIndex = token.lastIndex;
    spaces.exec(text);
    if (values.length < sources.length && ![",", "，"].includes(text[spaces.lastIndex++])) return null;
  }
  return spaces.lastIndex === text.length - 1 ? values : null;
}

export function parseIndexReply(reply, sources) {
  const text = String(reply ?? "").trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, "");
  let values;
  try {
    values = JSON.parse(text);
  } catch {
    values = punctuatedStrings(text, sources);
  }
  if (!Array.isArray(values) || values.length !== sources.length ||
      values.some(value => typeof value !== "string" || !value.trim())) {
    throw new Error("Index-Translate returned an invalid subtitle array.");
  }
  return values.map((text, i) => ({ i, text }));
}

export function readIndexContent(text) {
  if (!text.trimStart().startsWith("data:")) return JSON.parse(text).choices?.[0]?.message?.content;
  let content = "";
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") return content;
    const choice = JSON.parse(data).choices?.[0];
    if (choice?.finish_reason === "length") throw new Error("Index-Translate truncated a response.");
    content += choice?.delta?.content ?? "";
  }
  throw new Error("Incomplete Index-Translate stream.");
}

function escapeXml(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function parseTaggedReply(content, count) {
  const text = content.trim();
  const tag = /\s*<s(\d+)>([^<>]*)<\/s\1>/gy;
  const items = [];
  while (tag.lastIndex < text.length) {
    const match = tag.exec(text);
    if (!match || match[1] !== String(items.length) || !match[2].trim()) {
      throw new Error("Invalid subtitle boundary.");
    }
    items.push({ i: items.length, text: match[2].replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&") });
  }
  if (items.length !== count) throw new Error("Missing subtitle.");
  return items;
}

export async function requestIndexItems(segments, language, model, { attempt, repair }) {
  const sources = segments.map(segment => segment.content);
  const target = globalThis.BiliSubtitleTranslationCore.targetLanguageName(language, "en");
  const script = language === "zh-CN" ? "Use only simplified Chinese characters. " :
    language === "zh-TW" ? "Use only traditional Chinese characters. " : "";
  const tagged = attempt === 1 && !repair;
  const instructions = "You are a professional translator into " + target + " (" + language + "). " + script +
    "Translate all subtitle fragments. Keep numbers, URLs and code unchanged. " +
    (tagged ? "Translate each text inside XML tags. Preserve every numbered tag exactly once, in order. Output only the translated XML."
      : "Return ONLY a JSON array of translated strings. Same order, one per input, no merging. Use ASCII JSON delimiters.");
  const input = tagged ? sources.map((value, i) => "<s" + i + ">" + escapeXml(value) + "</s" + i + ">").join("\n")
    : JSON.stringify(sources);
  const body = JSON.stringify({
    model, temperature: 0, stream: true, max_tokens: 3072, chat_template_kwargs: { enable_thinking: false },
    messages: [
      { role: "system", content: instructions },
      { role: "user", content: input },
    ],
  });
  const content = await withIndexRoute(async url => {
    const response = await fetch(url, {
      method: "POST", credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", cache: "no-store",
      signal: AbortSignal.timeout(90000), headers: { "Content-Type": "application/json" }, body,
    });
    if (!response.ok) throw fatal("Index-Translate HTTP " + response.status);
    return response.text();
  }).catch(error => {
    // A timeout or transport error is not a malformed subtitle. Splitting the
    // remaining subtitles would multiply requests to an unavailable service.
    throw fatal(error.message);
  });
  const reply = readIndexContent(content);
  const items = tagged ? parseTaggedReply(reply, sources.length) : parseIndexReply(reply, sources);
  if (items.some(({ i, text }) => /[\p{L}\p{N}]/u.test(sources[i]) && !/[\p{L}\p{N}]/u.test(text))) {
    throw new Error("Index-Translate returned only punctuation for a subtitle.");
  }
  // A model can move a fragment into the preceding line and leave a lone
  // sentence particle behind. Retry the boundary, not just the empty slot.
  if (language.startsWith("zh") && items.some(({ i, text }) =>
    /(?:\b[a-z]{2,}\s+[a-z]|\b[a-z]{6,}\b)/.test(sources[i]) &&
    !/https?:\/\/|\w+\.\w+\.\w+/.test(sources[i]) &&
    ((!/\p{Script=Han}/u.test(text) && text.trim() === sources[i].trim()) ||
      /^[了吧呢啊的哦嘛吗呀][。，？.]*$/u.test(text.trim())))) {
    throw new Error("Untranslated subtitle fragment.");
  }
  return items;
}
