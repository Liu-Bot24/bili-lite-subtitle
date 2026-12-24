(() => {
  "use strict";

  const LOCALE_KEY = "bdsp.uiLocale.v1";
  const form = document.getElementById("settings-form");
  const fields = document.getElementById("settings-fields");
  const provider = document.getElementById("provider");
  const indexModel = document.getElementById("index-model");
  const Translation = globalThis.BiliSubtitleTranslationCore;
  const { SERVICE_KEY, CUSTOM_CONFIG_KEY, INDEX_MODELS } = Translation;
  let previousConfig;
  let service;
  for (const name of INDEX_MODELS) indexModel.add(new Option(name, name));

  function updateProvider() {
    for (const [id, active] of [["index-fields", "bilibili"], ["custom-fields", "custom"]]) {
      const group = document.getElementById(id);
      group.hidden = group.disabled = provider.value !== active;
    }
    showStatus("");
  }
  const baseUrl = document.getElementById("base-url");
  const model = document.getElementById("model");
  const apiKey = document.getElementById("api-key");
  const uiLocale = document.getElementById("ui-locale");
  const status = document.getElementById("status");
  const I18n = globalThis.BiliSubtitleI18n;

  function locale() {
    return ["zh", "en"].includes(uiLocale.value) ? uiLocale.value : I18n.pickLocale();
  }

  function t(key) {
    return I18n.translate(key, {}, locale());
  }

  function localize() {
    document.documentElement.lang = locale();
    document.title = `Bili Lite Subtitle — ${t("settings.title")}`;
    document.querySelectorAll("[data-i18n]").forEach((element) => {
      element.textContent = t(element.dataset.i18n);
    });
    model.placeholder = t("settings.modelPlaceholder");
    document.getElementById("api-key-link").href = locale() === "zh"
      ? "https://cloud.siliconflow.cn/i/My0p5Jgs"
      : "https://openrouter.ai/keys";
  }

  function showStatus(message, error = false) {
    status.textContent = message;
    status.classList.toggle("error", error);
  }

  async function load() {
    localize();
    try {
      const stored = await chrome.storage.local.get([CUSTOM_CONFIG_KEY, LOCALE_KEY, SERVICE_KEY]);
      service = Translation.serviceSelection(stored);
      provider.value = service.provider;
      indexModel.value = service.indexModel;
      updateProvider();
      const config = stored[CUSTOM_CONFIG_KEY] || {};
      previousConfig = config;
      baseUrl.value = String(config.baseUrl || "");
      model.value = String(config.model || "");
      apiKey.value = String(config.apiKey || "");
      uiLocale.value = ["zh", "en"].includes(stored[LOCALE_KEY]) ? stored[LOCALE_KEY] : "auto";
      localize();
      fields.disabled = false;
    } catch {
      showStatus(t("error.storageUnavailable"), true);
    }
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (fields.disabled) return;
    const config = { baseUrl: baseUrl.value.trim(), model: model.value.trim(), apiKey: apiKey.value.trim() };
    const customChanged = config.baseUrl !== (previousConfig.baseUrl || "") || config.model !== (previousConfig.model || "");
    const selection = { provider: provider.value, indexModel: indexModel.value,
      customRevision: customChanged ? crypto.randomUUID() : service.customRevision };
    const values = {
      [SERVICE_KEY]: selection,
      [CUSTOM_CONFIG_KEY]: config,
      [LOCALE_KEY]: uiLocale.value,
    };
    fields.disabled = true;
    try {
      await chrome.storage.local.set(values);
      previousConfig = config;
      service = selection;
      showStatus(t("status.settingsSaved"));
    } catch {
      showStatus(t("error.storageUnavailable"), true);
    } finally {
      fields.disabled = false;
    }
  });

  document.getElementById("clear-cache").addEventListener("click", async () => {
    fields.disabled = true;
    try {
      await globalThis.BiliSubtitleTranslationCache.clearTranslationCache();
      showStatus(t("settings.cacheCleared"));
    } catch {
      showStatus(t("error.storageUnavailable"), true);
    } finally {
      fields.disabled = false;
    }
  });
  provider.required = true;
  provider.addEventListener("change", updateProvider);
  form.addEventListener("input", () => showStatus(""));
  uiLocale.addEventListener("change", () => { localize(); showStatus(""); });
  window.addEventListener("languagechange", localize);
  load();
})();
