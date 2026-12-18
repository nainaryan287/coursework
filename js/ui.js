/* UI helpers: safe re-rendering, dialogs, confirmation, toasts. */
(function (root) {
  "use strict";
  const esc = root.Util.esc;

  /*
   * Replace a container's HTML. Elements marked data-keep="key" keep their value and
   * focus across re-renders (so a live update never wipes what someone is typing).
   * Pass {preserve:false} on navigation to start fresh.
   */
  function render(container, html, opts) {
    const preserve = !opts || opts.preserve !== false;
    const kept = {};
    let focusKey = null, selStart = null, selEnd = null;
    if (preserve) {
      container.querySelectorAll("[data-keep]").forEach(function (el) {
        kept[el.dataset.keep] = el.type === "checkbox" ? { checked: el.checked } : { value: el.value };
      });
      const a = document.activeElement;
      if (a && container.contains(a) && a.dataset && a.dataset.keep) {
        focusKey = a.dataset.keep;
        try { selStart = a.selectionStart; selEnd = a.selectionEnd; } catch (e) { /* not a text field */ }
      }
    }
    const y = window.scrollY;
    container.innerHTML = html;
    if (preserve) {
      container.querySelectorAll("[data-keep]").forEach(function (el) {
        const k = kept[el.dataset.keep];
        if (!k) return;
        if (el.type === "checkbox") el.checked = k.checked; else el.value = k.value;
      });
      if (focusKey) {
        const el = container.querySelector('[data-keep="' + focusKey + '"]');
        if (el) {
          el.focus();
          try { if (selStart != null) el.setSelectionRange(selStart, selEnd); } catch (e) { /* ignore */ }
        }
      }
      window.scrollTo(0, y);
    }
  }

  function clearFieldErrors(form) {
    form.querySelectorAll("[data-error-for]").forEach(function (p) { p.textContent = ""; });
    form.querySelectorAll("[aria-invalid]").forEach(function (i) { i.removeAttribute("aria-invalid"); });
  }

  function setFieldError(form, name, message) {
    const p = form.querySelector('[data-error-for="' + name + '"]');
    const input = form.querySelector('[name="' + name + '"]');
    if (p) p.textContent = message;
    if (input) input.setAttribute("aria-invalid", "true");
    return input;
  }

  /*
   * formDialog({title, body, submitLabel, cancelLabel, hideCancel, wide, onOpen, onSubmit})
   * onSubmit(values, {form, setFieldError}) may return a value (closes, resolves with it),
   * return false (stay open, after setting field errors) or throw Error(message) (stay open, show message).
   * Resolves with the value, or null when cancelled.
   */
  function formDialog(opts) {
    return new Promise(function (resolve) {
      const dlg = document.createElement("dialog");
      dlg.className = "dlg" + (opts.wide ? " wide" : "");
      const titleId = "dlg-title-" + Math.random().toString(36).slice(2);
      dlg.setAttribute("aria-labelledby", titleId);
      dlg.innerHTML =
        '<form class="dlg-form" novalidate>' +
        '<h2 id="' + titleId + '">' + esc(opts.title) + "</h2>" +
        '<div class="dlg-body">' + (opts.body || "") + "</div>" +
        '<p class="form-error" role="alert" hidden></p>' +
        '<div class="dlg-actions">' +
        (opts.hideCancel ? "" : '<button type="button" class="btn" data-dlg-cancel>' + esc(opts.cancelLabel || "Cancel") + "</button>") +
        '<button type="submit" class="btn primary">' + esc(opts.submitLabel || "Save") + "</button>" +
        "</div></form>";
      document.getElementById("modal-root").appendChild(dlg);

      const form = dlg.querySelector("form");
      const errEl = dlg.querySelector(".form-error");
      let result = null, busy = false;

      function close(val) { result = val; if (dlg.open) dlg.close(); else finish(); }
      let finished = false;
      function finish() { if (finished) return; finished = true; dlg.remove(); resolve(result); }
      dlg.addEventListener("close", finish);
      dlg.addEventListener("cancel", function (e) { if (busy) e.preventDefault(); });
      const cancelBtn = dlg.querySelector("[data-dlg-cancel]");
      if (cancelBtn) cancelBtn.addEventListener("click", function () { if (!busy) close(null); });
      dlg.addEventListener("mousedown", function (e) { if (e.target === dlg && !busy) close(null); });

      form.addEventListener("submit", function (e) {
        e.preventDefault();
        if (busy) return;
        errEl.hidden = true;
        clearFieldErrors(form);
        busy = true;
        const btn = form.querySelector('[type="submit"]');
        const label = btn.textContent;
        btn.disabled = true;
        btn.textContent = "Working\u2026";
        const values = {};
        new FormData(form).forEach(function (v, k) { values[k] = v; });
        Promise.resolve()
          .then(function () {
            return opts.onSubmit ? opts.onSubmit(values, { form: form, setFieldError: function (n, m) { return setFieldError(form, n, m); } }) : true;
          })
          .then(function (out) {
            if (out === false) {
              const bad = form.querySelector('[aria-invalid="true"]');
              if (bad) bad.focus();
              return;
            }
            busy = false;
            close(out === undefined ? true : out);
          })
          .catch(function (err) {
            errEl.textContent = (err && err.message) || "Something went wrong.";
            errEl.hidden = false;
          })
          .then(function () {
            if (!finished) { busy = false; btn.disabled = false; btn.textContent = label; }
          });
      });

      if (typeof dlg.showModal === "function") dlg.showModal(); else dlg.setAttribute("open", "");
      if (opts.onOpen) opts.onOpen(form, dlg);
      const first = form.querySelector("[autofocus]") || form.querySelector("input:not([type=hidden]), select, textarea");
      if (first) first.focus();
      else (form.querySelector("[data-dlg-cancel]") || form.querySelector('[type="submit"]')).focus();
    });
  }

  function confirmDialog(opts) {
    return formDialog({
      title: opts.title,
      body: "<p>" + esc(opts.message) + "</p>",
      submitLabel: opts.confirmLabel || "Confirm",
      onSubmit: function () { return true; }
    }).then(function (r) { return r === true; });
  }

  function toast(message, opts) {
    opts = opts || {};
    const rootEl = document.getElementById("toast-root");
    if (!rootEl) return;
    while (rootEl.children.length >= 3) rootEl.removeChild(rootEl.firstChild);
    const el = document.createElement("div");
    el.className = "toast" + (opts.error ? " error" : "");
    el.setAttribute("role", opts.error ? "alert" : "status");
    el.innerHTML =
      "<span>" + esc(message) + "</span>" +
      (opts.action ? '<button type="button" class="toast-btn">' + esc(opts.action.label) + "</button>" : "") +
      '<button type="button" class="toast-x" aria-label="Dismiss">\u00d7</button>';
    let timer;
    function remove() { clearTimeout(timer); if (el.parentNode) el.parentNode.removeChild(el); }
    el.querySelector(".toast-x").addEventListener("click", remove);
    if (opts.action) {
      el.querySelector(".toast-btn").addEventListener("click", function () { remove(); opts.action.onClick(); });
    }
    rootEl.appendChild(el);
    timer = setTimeout(remove, opts.timeout || (opts.action ? 9000 : opts.error ? 7000 : 4000));
  }

  root.UI = {
    render: render, formDialog: formDialog, confirmDialog: confirmDialog, toast: toast,
    clearFieldErrors: clearFieldErrors, setFieldError: setFieldError
  };
})(window);
