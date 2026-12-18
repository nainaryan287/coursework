/* Controller: state, routing, event handling and all user actions. */
(function () {
  "use strict";
  const U = window.Util, UI = window.UI, V = window.Views;
  const esc = U.esc;
  const $app = document.getElementById("app");
  const PREF_KEY = "coursework.prefs";

  let data = null;
  let unsub = null;
  let enterToken = 0;
  let refreshTimer = null;
  let refreshWarned = false;
  let pollTimer = null;

  const S = {
    mode: "local", caps: {}, ready: false, fatal: null,
    user: null, workspaces: [], wsId: null, ws: null, owner: false,
    groups: [], tasks: [], members: [], invite: null, shareLoaded: false,
    loading: false, loadError: null, online: navigator.onLine !== false, sync: "local",
    route: { name: "home", id: null },
    q: "", status: "all", sort: "deadline", tq: "", tf: "all",
    notice: null, prefWs: null
  };

  /* ---------- per-viewer preferences (best effort) ---------- */
  function loadPrefs() {
    try {
      const p = JSON.parse(localStorage.getItem(PREF_KEY) || "{}");
      if (["all", "pending", "completed", "overdue"].indexOf(p.status) >= 0) S.status = p.status;
      if (["deadline", "created", "title", "manual"].indexOf(p.sort) >= 0) S.sort = p.sort;
      S.prefWs = typeof p.ws === "string" ? p.ws : null;
    } catch (e) { /* storage unavailable */ }
  }
  function savePrefs() {
    try { localStorage.setItem(PREF_KEY, JSON.stringify({ status: S.status, sort: S.sort, ws: S.wsId })); } catch (e) { /* ignore */ }
  }

  /* ---------- helpers ---------- */
  function fail(err) { UI.toast((err && err.message) || "Something went wrong.", { error: true }); }
  function currentWs() { return S.workspaces.find(function (w) { return w.id === S.wsId; }) || null; }
  function findGroup(id) { return S.groups.find(function (g) { return g.id === id; }); }
  function findTask(id) { return S.tasks.find(function (t) { return t.id === id; }); }

  function render(opts) {
    S.ws = currentWs();
    S.owner = !!S.ws && S.ws.access === "owner";
    UI.render($app, V.page(S), opts);
    document.title = V.title(S);
  }

  /* ---------- routing ---------- */
  function parseRoute() {
    const h = location.hash.replace(/^#\/?/, "");
    const parts = h.split("/");
    return { name: parts[0] || "home", id: parts[1] ? decodeURIComponent(parts[1]) : null };
  }

  function applyRoute() {
    let r = parseRoute();
    const known = ["home", "group", "trash", "share", "students", "account", "login", "signup", "reset"];
    if (known.indexOf(r.name) < 0) r = { name: "home", id: null };
    let redirect = null;
    if (!S.user) {
      if (["login", "signup", "reset"].indexOf(r.name) < 0) redirect = "#/login";
    } else {
      const teacher = S.user.role === "teacher";
      if (["login", "signup", "reset"].indexOf(r.name) >= 0) redirect = "#/";
      else if (teacher && (r.name === "share" || r.name === "trash")) redirect = r.name === "share" ? "#/students" : "#/";
      else if (!teacher && r.name === "students") redirect = "#/share";
      else if (r.name === "group" && !r.id) redirect = "#/";
    }
    if (redirect) {
      if (location.hash !== redirect) { location.replace(redirect); return false; }
      r = parseRoute();
    }
    const changed = r.name !== S.route.name || r.id !== S.route.id;
    S.route = r;
    if (changed) { S.tq = ""; S.tf = "all"; S.notice = S.notice && (r.name === "login" || r.name === "signup" || r.name === "reset") ? S.notice : null; }
    return changed;
  }

  function onHashChange() {
    const changed = applyRoute();
    if (changed === false && location.hash && S.route) { /* redirect pending */ }
    render({ preserve: false });
    window.scrollTo(0, 0);
    const main = document.getElementById("main");
    if (main && S.user) main.focus({ preventScroll: true });
    if (S.user && S.route.name === "share") loadShare();
  }

  /* ---------- data loading ---------- */
  async function loadData() {
    if (!S.wsId) { S.groups = []; S.tasks = []; return; }
    const d = await data.loadWorkspaceData(S.wsId);
    S.groups = d.groups;
    S.tasks = d.tasks;
  }

  async function loadShare() {
    const w = currentWs();
    if (!w || w.access !== "owner") return;
    try {
      const out = await Promise.all([data.getInvite(w.id), data.listMembers(w.id)]);
      S.invite = out[0];
      S.members = out[1];
      S.shareLoaded = true;
      render();
    } catch (e) { S.shareLoaded = true; render(); fail(e); }
  }

  async function refresh(kind) {
    if (!S.user || S.loading) return;
    try {
      if (kind === "members") {
        const prevCount = S.workspaces.length;
        S.workspaces = await data.listWorkspaces();
        if (S.wsId && !S.workspaces.some(function (w) { return w.id === S.wsId; })) {
          S.wsId = S.workspaces.length ? S.workspaces[0].id : null;
        }
        if (!S.wsId && S.workspaces.length) S.wsId = S.workspaces[0].id;
        if (prevCount !== S.workspaces.length) savePrefs();
        if (S.route.name === "share") await loadShare();
      }
      await loadData();
      refreshWarned = false;
      render();
    } catch (e) {
      if (!refreshWarned) { refreshWarned = true; fail(e); }
    }
  }

  function scheduleRefresh(kind) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(function () { refresh(kind); }, 150);
  }

  function startSubscription() {
    stopSubscription();
    unsub = data.subscribe(function (kind) { scheduleRefresh(kind === "members" ? "members" : "data"); }, function (status) {
      S.sync = status;
      render();
    });
    clearInterval(pollTimer);
    if (S.mode !== "local") {
      // Safety net: if realtime is not connected, poll gently while the page is visible.
      pollTimer = setInterval(function () {
        if (document.visibilityState === "visible" && S.online && S.sync !== "live") refresh("members");
      }, 30000);
    }
  }
  function stopSubscription() {
    if (unsub) { try { unsub(); } catch (e) { /* ignore */ } unsub = null; }
    clearInterval(pollTimer);
  }

  async function enterApp() {
    const token = ++enterToken;
    S.loading = true; S.loadError = null; S.shareLoaded = false; S.invite = null; S.members = [];
    S.q = ""; S.tq = ""; S.tf = "all";
    applyRoute();
    render({ preserve: false });
    try {
      const list = await data.listWorkspaces();
      if (token !== enterToken) return;
      S.workspaces = list;
      const pick = list.find(function (w) { return w.id === S.prefWs; }) || list[0] || null;
      S.wsId = pick ? pick.id : null;
      if (S.user.role === "student" && !S.wsId) throw new Error("Your workspace could not be found. Sign out and back in, or check that the database schema was installed.");
      await loadData();
      if (token !== enterToken) return;
      startSubscription();
    } catch (e) {
      if (token !== enterToken) return;
      S.loadError = (e && e.message) || "Unknown error.";
    }
    S.loading = false;
    savePrefs();
    applyRoute();
    render({ preserve: false });
    if (S.route.name === "share") loadShare();
  }

  function leaveApp() {
    enterToken++;
    stopSubscription();
    clearTimeout(refreshTimer);
    S.workspaces = []; S.wsId = null; S.groups = []; S.tasks = []; S.members = []; S.invite = null;
    S.shareLoaded = false; S.loading = false; S.loadError = null; S.q = ""; S.tq = "";
  }

  async function onAuth(user, event) {
    S.user = user;
    if (!user) {
      leaveApp();
      applyRoute();
      render({ preserve: false });
      return;
    }
    if (event === "PASSWORD_RECOVERY") promptNewPassword();
    await enterApp();
  }

  /* ---------- page forms (login, signup, reset, join) ---------- */
  async function submitPageForm(form) {
    const kind = form.dataset.form;
    const btn = form.querySelector('[type="submit"]');
    const errEl = form.querySelector(".form-error");
    UI.clearFieldErrors(form);
    errEl.hidden = true;
    const v = {};
    new FormData(form).forEach(function (val, k) { v[k] = val; });
    let bad = false;
    function need(name, msg) { if (!String(v[name] || "").trim()) { UI.setFieldError(form, name, msg); bad = true; } }
    if (kind === "login") { need("email", "Enter your email."); need("password", "Enter your password."); }
    if (kind === "signup") {
      need("name", "Enter your name.");
      need("email", "Enter your email.");
      if (!bad || String(v.password || "").length) {
        if (String(v.password || "").length < 8) { UI.setFieldError(form, "password", "Use at least 8 characters."); bad = true; }
      }
    }
    if (kind === "reset") need("email", "Enter your email.");
    if (kind === "join") need("code", "Enter the invitation code.");
    if (bad) { const f = form.querySelector('[aria-invalid="true"]'); if (f) f.focus(); return; }

    const label = btn.textContent;
    btn.disabled = true; btn.textContent = "Working\u2026";
    try {
      if (kind === "login") {
        await data.signIn({ email: v.email, password: v.password });
      } else if (kind === "signup") {
        const out = await data.signUp({ name: v.name, email: v.email, password: v.password, role: v.role });
        if (out.needsConfirmation) {
          S.notice = "Account created. Check your email and open the confirmation link, then sign in.";
          location.hash = "#/login";
          return;
        }
      } else if (kind === "reset") {
        await data.sendPasswordReset(v.email);
        S.notice = "If an account exists for that email, a reset link is on its way.";
        location.hash = "#/login";
        return;
      } else if (kind === "join") {
        const ws = await data.joinWorkspace(v.code);
        S.workspaces = await data.listWorkspaces();
        S.wsId = ws.id;
        savePrefs();
        await loadData();
        UI.toast("Joined " + ws.ownerName + "'s work.");
        location.hash = "#/";
        render({ preserve: false });
      }
    } catch (err) {
      errEl.textContent = (err && err.message) || "Something went wrong.";
      errEl.hidden = false;
    } finally {
      if (document.body.contains(btn)) { btn.disabled = false; btn.textContent = label; }
    }
  }

  /* ---------- dialogs ---------- */
  function groupFields(g, creating) {
    return '<div class="field"><label for="f-title">Title</label><input id="f-title" name="title" type="text" maxlength="120" value="' + esc(g ? g.title : "") + '" placeholder="e.g. Ancient History Lecture"><p class="field-error" data-error-for="title"></p></div>' +
      '<div class="field"><label for="f-desc">Description <span class="muted">(optional)</span></label><textarea id="f-desc" name="description" maxlength="2000">' + esc(g ? g.description : "") + "</textarea></div>" +
      '<div class="field"><label for="f-dead">Deadline <span class="muted">(optional)</span></label><input id="f-dead" name="deadline" type="date" value="' + esc(g && g.deadline ? g.deadline : "") + '"><p class="field-error" data-error-for="deadline"></p></div>' +
      (creating
        ? '<label class="check"><input type="checkbox" name="makeRange" checked><span>Generate numbered tasks</span></label>' +
          '<div class="row"><div class="field"><label for="f-start">Start number</label><input id="f-start" name="start" type="number" inputmode="numeric" step="1" min="0" value="1"><p class="field-error" data-error-for="start"></p></div>' +
          '<div class="field"><label for="f-end">End number</label><input id="f-end" name="end" type="number" inputmode="numeric" step="1" min="0" placeholder="e.g. 13"><p class="field-error" data-error-for="end"></p></div></div>' +
          '<p class="preview" id="f-preview" aria-live="polite"></p>'
        : '<label class="check"><input type="checkbox" name="renameTasks" checked><span>If the title changes, also rename tasks that start with the old title</span></label>');
  }

  function wireRangePreview(form) {
    const prev = form.querySelector("#f-preview");
    function update() {
      const on = form.elements.makeRange.checked;
      ["start", "end"].forEach(function (n) { form.elements[n].disabled = !on; });
      if (!on) { prev.textContent = "No tasks will be generated. You can add tasks later."; return; }
      const title = form.elements.title.value.trim();
      const errs = U.validateRange(title || "x", form.elements.start.value, form.elements.end.value);
      if (errs.start || errs.end) { prev.textContent = "Enter a start and end number to preview the tasks."; return; }
      const list = U.generateRange(title || "Title", Number(form.elements.start.value), Number(form.elements.end.value));
      prev.textContent = "Will create " + list.length + (list.length === 1 ? " task" : " tasks") + ": \u201c" + list[0].title + "\u201d" + (list.length > 1 ? " to \u201c" + list[list.length - 1].title + "\u201d" : "") + ".";
    }
    form.addEventListener("input", update);
    form.addEventListener("change", update);
    update();
  }

  function checkGroupValues(v, setErr) {
    let bad = false;
    if (!String(v.title || "").trim()) { setErr("title", "Enter a title."); bad = true; }
    else if (String(v.title).trim().length > 120) { setErr("title", "Keep the title under 120 characters."); bad = true; }
    if (v.deadline && !U.isValidDateStr(v.deadline)) { setErr("deadline", "Enter a valid date."); bad = true; }
    return !bad;
  }

  async function openGroupForm(g) {
    const editing = !!g;
    const out = await UI.formDialog({
      title: editing ? "Edit group" : "New group",
      body: groupFields(g, !editing),
      submitLabel: editing ? "Save changes" : "Create group",
      wide: true,
      onOpen: editing ? null : wireRangePreview,
      onSubmit: async function (v, ctx) {
        let ok = checkGroupValues(v, ctx.setFieldError);
        let range = null;
        if (!editing && v.makeRange) {
          const errs = U.validateRange(v.title, v.start, v.end);
          if (errs.start) { ctx.setFieldError("start", errs.start); ok = false; }
          if (errs.end) { ctx.setFieldError("end", errs.end); ok = false; }
          range = { start: v.start, end: v.end };
        }
        if (!ok) return false;
        const fields = { title: v.title, description: v.description, deadline: v.deadline || null };
        if (editing) {
          await data.updateGroup(g.id, fields, { renameTasks: !!v.renameTasks });
          return { id: g.id };
        }
        if (range) fields.range = range;
        const created = await data.createGroup(S.wsId, fields);
        return { id: created.id, created: true };
      }
    });
    if (!out) return;
    await refresh();
    if (out.created) { UI.toast("Group created."); location.hash = "#/group/" + out.id; }
    else UI.toast("Changes saved.");
  }

  async function openTaskForm(groupId, t) {
    const g = findGroup(groupId || (t && t.groupId));
    const editing = !!t;
    const out = await UI.formDialog({
      title: editing ? "Edit task" : "Add task",
      body: '<div class="field"><label for="t-title">Name</label><input id="t-title" name="title" type="text" maxlength="200" value="' + esc(t ? t.title : "") + '"' + (editing ? "" : ' placeholder="Leave blank to use the group title and number"') + '><p class="field-error" data-error-for="title"></p></div>' +
        '<div class="field"><label for="t-num">Number <span class="muted">(optional)</span></label><input id="t-num" name="number" type="number" inputmode="numeric" step="1" min="0" value="' + (t && t.number != null ? t.number : "") + '"><p class="hint">Tasks are listed in number order.</p><p class="field-error" data-error-for="number"></p></div>' +
        '<div class="field"><label for="t-note">Note <span class="muted">(optional)</span></label><textarea id="t-note" name="note" maxlength="2000">' + esc(t ? t.note : "") + "</textarea></div>",
      submitLabel: editing ? "Save changes" : "Add task",
      onSubmit: async function (v, ctx) {
        let title = String(v.title || "").trim();
        const num = String(v.number || "").trim();
        if (num !== "" && (!/^\d+$/.test(num) || Number(num) > 1000000)) { ctx.setFieldError("number", "Use a whole number, zero or higher."); return false; }
        if (!title && !editing && num !== "") title = g.title + " " + num;
        if (!title) { ctx.setFieldError("title", "Enter a task name."); return false; }
        if (title.length > 200) { ctx.setFieldError("title", "Keep the name under 200 characters."); return false; }
        const fields = { title: title, number: num === "" ? null : Number(num), note: v.note };
        if (editing) await data.updateTask(t.id, fields);
        else await data.addTask(g.id, fields);
        return true;
      }
    });
    if (!out) return;
    await refresh();
    UI.toast(editing ? "Task updated." : "Task added.");
  }

  async function openRangeForm(groupId) {
    const g = findGroup(groupId);
    const nums = (V.derive(S).byGroup[g.id] || []).map(function (t) { return t.number; }).filter(function (n) { return n != null; });
    const next = nums.length ? Math.max.apply(null, nums) + 1 : 1;
    const out = await UI.formDialog({
      title: "Add numbered range",
      body: '<div class="field"><label for="r-prefix">Name prefix</label><input id="r-prefix" name="prefix" type="text" maxlength="190" value="' + esc(g.title) + '"><p class="hint">Tasks are named like \u201cprefix 1\u201d, \u201cprefix 2\u201d. Numbers that already exist in this group are skipped.</p><p class="field-error" data-error-for="prefix"></p></div>' +
        '<div class="row"><div class="field"><label for="r-start">Start number</label><input id="r-start" name="start" type="number" inputmode="numeric" step="1" min="0" value="' + next + '"><p class="field-error" data-error-for="start"></p></div>' +
        '<div class="field"><label for="r-end">End number</label><input id="r-end" name="end" type="number" inputmode="numeric" step="1" min="0"><p class="field-error" data-error-for="end"></p></div></div>',
      submitLabel: "Add tasks",
      onSubmit: async function (v, ctx) {
        const prefix = String(v.prefix || "").trim();
        if (!prefix) { ctx.setFieldError("prefix", "Enter a prefix."); return false; }
        const errs = U.validateRange(prefix, v.start, v.end);
        if (errs.start || errs.end) {
          if (errs.start) ctx.setFieldError("start", errs.start);
          if (errs.end) ctx.setFieldError("end", errs.end);
          return false;
        }
        const added = await data.addTasksRange(g.id, { prefix: prefix, start: v.start, end: v.end });
        return { added: added };
      }
    });
    if (!out) return;
    await refresh();
    UI.toast(out.added ? "Added " + (out.added === 1 ? "1 task." : out.added + " tasks.") : "Nothing added: those numbers already exist.");
  }

  function promptNewPassword() {
    UI.formDialog({
      title: "Choose a new password",
      body: '<div class="field"><label for="np">New password</label><input id="np" name="password" type="password" autocomplete="new-password"><p class="hint">At least 8 characters.</p><p class="field-error" data-error-for="password"></p></div>',
      submitLabel: "Save password",
      hideCancel: false,
      onSubmit: async function (v, ctx) {
        if (String(v.password || "").length < 8) { ctx.setFieldError("password", "Use at least 8 characters."); return false; }
        await data.changePassword(v.password);
        return true;
      }
    }).then(function (ok) { if (ok) UI.toast("Password updated."); });
  }

  /* ---------- actions ---------- */
  async function toggleTask(id, checked) {
    const t = findTask(id);
    if (!t) return;
    const prev = { c: t.completed, at: t.completedAt };
    t.completed = checked;
    t.completedAt = checked ? new Date().toISOString() : null;
    render();
    try { await data.setTaskCompleted(id, checked); }
    catch (err) { t.completed = prev.c; t.completedAt = prev.at; render(); fail(err); }
  }

  async function setAll(groupId, completed) {
    await data.setGroupCompleted(groupId, completed);
    await refresh();
  }

  async function moveGroup(id, dir) {
    const D = V.derive(S);
    const vis = V.visibleGroups(S, D).map(function (g) { return g.id; });
    const i = vis.indexOf(id), j = i + dir;
    if (i < 0 || j < 0 || j >= vis.length) return;
    const full = D.manual.map(function (g) { return g.id; });
    const a = full.indexOf(vis[i]), b = full.indexOf(vis[j]);
    const tmp = full[a]; full[a] = full[b]; full[b] = tmp;
    full.forEach(function (gid, k) { const g = findGroup(gid); if (g) g.position = k + 1; });
    render();
    try { await data.reorderGroups(S.wsId, full); }
    catch (err) { fail(err); await refresh(); }
  }

  async function deleteGroup(id) {
    const g = findGroup(id);
    if (!g) return;
    const n = (V.derive(S).byGroup[id] || []).length;
    const ok = await UI.confirmDialog({
      title: "Delete this group?",
      message: "\u201c" + g.title + "\u201d and its " + (n === 1 ? "1 task" : n + " tasks") + " will move to the trash. You can restore them from Trash.",
      confirmLabel: "Delete group"
    });
    if (!ok) return;
    await data.deleteGroup(id);
    await refresh();
    location.hash = "#/";
    UI.toast("Group deleted.", { action: { label: "Undo", onClick: function () { run(async function () { await data.restoreGroup(id); await refresh(); }); } } });
  }

  async function deleteTask(id) {
    const t = findTask(id);
    if (!t) return;
    const ok = await UI.confirmDialog({ title: "Delete this task?", message: "\u201c" + t.title + "\u201d will move to the trash. You can restore it from Trash.", confirmLabel: "Delete task" });
    if (!ok) return;
    await data.deleteTask(id);
    await refresh();
    UI.toast("Task deleted.", { action: { label: "Undo", onClick: function () { run(async function () { await data.restoreTask(id); await refresh(); }); } } });
  }

  async function confirmThen(opts, fn) {
    if (await UI.confirmDialog(opts)) { await fn(); await refresh(); }
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); UI.toast("Copied."); return; } catch (e) { /* fall through */ }
    const code = document.querySelector(".code");
    if (code) {
      const r = document.createRange(); r.selectNodeContents(code);
      const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
    }
    UI.toast("Press Ctrl+C (or long-press) to copy the selected code.");
  }

  const actions = {
    "new-group": function () { return openGroupForm(null); },
    "edit-group": function (el) { return openGroupForm(findGroup(el.dataset.id)); },
    "delete-group": function (el) { return deleteGroup(el.dataset.id); },
    "move-group": function (el) { return moveGroup(el.dataset.id, Number(el.dataset.dir)); },
    "add-task": function (el) { return openTaskForm(el.dataset.id, null); },
    "add-range": function (el) { return openRangeForm(el.dataset.id); },
    "edit-task": function (el) { return openTaskForm(null, findTask(el.dataset.id)); },
    "delete-task": function (el) { return deleteTask(el.dataset.id); },
    "complete-all": function (el) { return setAll(el.dataset.id, true); },
    "uncomplete-all": function (el) { return setAll(el.dataset.id, false); },
    "clear-filters": function () { S.q = ""; S.status = "all"; savePrefs(); render(); },
    "clear-task-filters": function () { S.tq = ""; S.tf = "all"; render(); },
    "retry": function () { return enterApp(); },
    "restore-group": function (el) { return data.restoreGroup(el.dataset.id).then(function () { return refresh(); }).then(function () { UI.toast("Group restored."); }); },
    "restore-task": function (el) { return data.restoreTask(el.dataset.id).then(function () { return refresh(); }).then(function () { UI.toast("Task restored."); }); },
    "purge-group": function (el) {
      const g = findGroup(el.dataset.id);
      return confirmThen({ title: "Delete forever?", message: "\u201c" + (g ? g.title : "This group") + "\u201d and all its tasks will be permanently deleted. This cannot be undone.", confirmLabel: "Delete forever" },
        function () { return data.purgeGroup(el.dataset.id); });
    },
    "purge-task": function (el) {
      const t = findTask(el.dataset.id);
      return confirmThen({ title: "Delete forever?", message: "\u201c" + (t ? t.title : "This task") + "\u201d will be permanently deleted. This cannot be undone.", confirmLabel: "Delete forever" },
        function () { return data.purgeTask(el.dataset.id); });
    },
    "empty-trash": function () {
      return confirmThen({ title: "Empty the trash?", message: "Everything in the trash will be permanently deleted. This cannot be undone.", confirmLabel: "Empty trash" },
        function () { return data.emptyTrash(S.wsId); });
    },
    "new-invite": async function () {
      if (S.invite && !(await UI.confirmDialog({ title: "Make a new code?", message: "The current code will stop working. Teachers who already joined keep their access.", confirmLabel: "Make new code" }))) return;
      S.invite = await data.rotateInvite(S.wsId);
      render();
    },
    "revoke-invite": async function () {
      if (!(await UI.confirmDialog({ title: "Turn the code off?", message: "No one will be able to join with the current code. Teachers who already joined keep their access.", confirmLabel: "Turn off" }))) return;
      await data.revokeInvite(S.wsId);
      S.invite = null;
      render();
    },
    "copy-invite": function () { return S.invite ? copyText(S.invite.code) : null; },
    "remove-member": async function (el) {
      if (!(await UI.confirmDialog({ title: "Remove access?", message: el.dataset.name + " will no longer be able to see your work.", confirmLabel: "Remove access" }))) return;
      await data.removeMember(S.wsId, el.dataset.id);
      S.members = await data.listMembers(S.wsId);
      render();
    },
    "open-ws": function (el) { S.wsId = el.dataset.id; savePrefs(); return loadData().then(function () { location.hash = "#/"; render({ preserve: false }); }); },
    "leave-ws": async function (el) {
      if (!(await UI.confirmDialog({ title: "Leave this student's work?", message: "You will lose access to " + el.dataset.name + "'s work until they give you a new code.", confirmLabel: "Leave" }))) return;
      await data.leaveWorkspace(el.dataset.id);
      await refresh("members");
    },
    "edit-name": async function () {
      const ok = await UI.formDialog({
        title: "Change name",
        body: '<div class="field"><label for="n-name">Name</label><input id="n-name" name="name" type="text" maxlength="80" value="' + esc(S.user.name) + '"><p class="field-error" data-error-for="name"></p></div>',
        submitLabel: "Save",
        onSubmit: async function (v, ctx) {
          if (!String(v.name || "").trim()) { ctx.setFieldError("name", "Enter your name."); return false; }
          S.user = await data.updateProfile({ name: v.name });
          return true;
        }
      });
      if (ok) { render(); UI.toast("Name updated."); }
    },
    "change-password": async function () {
      const ok = await UI.formDialog({
        title: "Change password",
        body: '<div class="field"><label for="c-pw">New password</label><input id="c-pw" name="password" type="password" autocomplete="new-password"><p class="hint">At least 8 characters.</p><p class="field-error" data-error-for="password"></p></div>',
        submitLabel: "Save password",
        onSubmit: async function (v, ctx) {
          if (String(v.password || "").length < 8) { ctx.setFieldError("password", "Use at least 8 characters."); return false; }
          await data.changePassword(v.password);
          return true;
        }
      });
      if (ok) UI.toast("Password updated.");
    },
    "sign-out": async function () { await data.signOut(); location.hash = "#/login"; },
    "reset-demo": async function () {
      if (!(await UI.confirmDialog({ title: "Erase all demo data?", message: "All demo accounts and work stored in this browser will be deleted. This cannot be undone.", confirmLabel: "Erase everything" }))) return;
      await data.resetAll();
      location.hash = "#/login";
    }
  };

  function run(fn) {
    return Promise.resolve().then(fn).catch(fail);
  }

  /* ---------- events ---------- */
  $app.addEventListener("click", function (e) {
    const el = e.target.closest("[data-action]");
    if (!el || el.matches("input, select, textarea") || el.disabled) return;
    const fn = actions[el.dataset.action];
    if (fn) run(function () { return fn(el, e); });
  });

  $app.addEventListener("change", function (e) {
    const el = e.target;
    if (el.matches('input[data-action="toggle-task"]')) {
      if (!S.owner) { el.checked = !el.checked; return; }
      run(function () { return toggleTask(el.dataset.id, el.checked); });
      return;
    }
    const sel = el.dataset && el.dataset.select;
    if (!sel) return;
    if (sel === "status") { S.status = el.value; savePrefs(); render(); }
    else if (sel === "sort") { S.sort = el.value; savePrefs(); render(); }
    else if (sel === "tf") { S.tf = el.value; render(); }
    else if (sel === "ws") { S.wsId = el.value; savePrefs(); run(function () { return loadData().then(function () { render({ preserve: false }); }); }); }
  });

  $app.addEventListener("input", function (e) {
    const k = e.target.dataset && e.target.dataset.input;
    if (k === "q") { S.q = e.target.value; render(); }
    else if (k === "tq") { S.tq = e.target.value; render(); }
  });

  $app.addEventListener("submit", function (e) {
    const form = e.target.closest("form[data-form]");
    if (!form) return;
    e.preventDefault();
    submitPageForm(form);
  });

  window.addEventListener("hashchange", onHashChange);
  window.addEventListener("online", function () { S.online = true; render(); if (S.user) refresh("members"); });
  window.addEventListener("offline", function () { S.online = false; render(); });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible" && S.user && S.mode !== "local" && S.online) scheduleRefresh("members");
  });

  /* ---------- boot ---------- */
  async function boot() {
    loadPrefs();
    try {
      data = await window.initData();
    } catch (err) {
      S.fatal = (err && err.message) || "Unknown error.";
      render();
      return;
    }
    S.mode = data.mode;
    S.caps = data.caps || {};
    S.sync = data.mode === "local" ? "local" : "connecting";
    data.onAuthChange(onAuth);
    try { S.user = await data.getUser(); } catch (e) { S.user = null; }
    S.ready = true;
    if (S.user) { await enterApp(); }
    else { applyRoute(); render({ preserve: false }); }
    registerServiceWorker();
  }

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    const ok = location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1";
    if (!ok) return;
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).catch(function () { /* app still works without it */ });
    });
    if (document.readyState === "complete") navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).catch(function () { /* ignore */ });
  }

  boot();
})();
