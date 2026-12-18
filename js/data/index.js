/*
 * Chooses the data layer. Supabase is used ONLY when both config values are present;
 * otherwise the local demo layer is used. If Supabase is configured but fails to load,
 * we report an error instead of silently falling back to local data, so nobody ever
 * believes local-only data is being saved to the cloud.
 */
(function (root) {
  "use strict";

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      const s = document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = function () { reject(new Error("Could not load " + src)); };
      document.head.appendChild(s);
    });
  }

  root.initData = async function initData() {
    const cfg = root.APP_CONFIG || {};
    const url = String(cfg.SUPABASE_URL || "").trim();
    const key = String(cfg.SUPABASE_ANON_KEY || "").trim();

    if (!url && !key) {
      const local = root.createLocalData();
      await local.init();
      return local;
    }
    if (!url || !key) {
      throw new Error("js/config.js has only one of SUPABASE_URL and SUPABASE_ANON_KEY. Set both, or clear both to use the local demo.");
    }
    if (!/^https?:\/\//i.test(url)) throw new Error("SUPABASE_URL must start with https://");
    if (/service_role/i.test(key)) throw new Error("Never use a service_role key in a browser app. Use the publishable (anon) key.");

    if (!root.supabase || !root.supabase.createClient) {
      await loadScript("js/vendor/supabase.js");
    }
    if (!root.supabase || !root.supabase.createClient) throw new Error("The Supabase library did not load.");
    const data = root.createSupabaseData({ SUPABASE_URL: url, SUPABASE_ANON_KEY: key }, root.supabase);
    await data.init();
    return data;
  };
})(window);
