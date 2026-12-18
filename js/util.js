/* Small pure helpers shared by the app. No DOM access here except esc(). */
(function (root) {
  "use strict";

  function uid() {
    if (root.crypto && root.crypto.randomUUID) return root.crypto.randomUUID();
    return "id-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  // Deadlines are stored as plain dates (YYYY-MM-DD) so time zones never shift them.
  function todayStr() {
    const d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }

  function parseDate(str) {
    if (!str) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(str);
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3]);
  }

  function formatDate(str) {
    const d = parseDate(str);
    if (!d) return "";
    return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  }

  function daysUntil(str) {
    const d = parseDate(str);
    if (!d) return null;
    const t = parseDate(todayStr());
    return Math.round((d - t) / 86400000);
  }

  function progress(tasks) {
    const total = tasks.length;
    const done = tasks.filter(function (t) { return t.completed; }).length;
    return { done: done, total: total, pct: total ? Math.round((done / total) * 100) : 0 };
  }

  /* Status of a group: complete | overdue | due-soon | pending (+ label) */
  function groupStatus(group, tasks) {
    const p = progress(tasks);
    if (p.total > 0 && p.done === p.total) return { key: "complete", label: "Complete" };
    const left = daysUntil(group.deadline);
    if (left === null) return { key: "pending", label: "" };
    if (left < 0) return { key: "overdue", label: "Overdue by " + Math.abs(left) + (Math.abs(left) === 1 ? " day" : " days") };
    if (left === 0) return { key: "due-soon", label: "Due today" };
    if (left <= 3) return { key: "due-soon", label: "Due in " + left + (left === 1 ? " day" : " days") };
    return { key: "pending", label: "Due in " + left + " days" };
  }

  /* Generate task names for a numbered range. Handles reversed input. */
  function generateRange(title, start, end) {
    const a = Math.min(start, end), b = Math.max(start, end);
    const out = [];
    for (let n = a; n <= b; n++) out.push({ number: n, title: title + " " + n });
    return out;
  }

  const MAX_RANGE = 500;

  function validateRange(title, startRaw, endRaw) {
    const errors = {};
    if (!String(title || "").trim()) errors.title = "Enter a title.";
    else if (String(title).trim().length > 120) errors.title = "Keep the title under 120 characters.";
    const s = Number(startRaw), e = Number(endRaw);
    if (startRaw === "" || startRaw == null || !Number.isInteger(s)) errors.start = "Enter a whole number.";
    if (endRaw === "" || endRaw == null || !Number.isInteger(e)) errors.end = "Enter a whole number.";
    if (!errors.start && !errors.end) {
      if (s < 0 || e < 0) errors.start = "Use zero or higher.";
      else if (Math.abs(e - s) + 1 > MAX_RANGE) errors.end = "A range can have at most " + MAX_RANGE + " tasks.";
    }
    return errors;
  }

  function generateCode() {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
    const bytes = new Uint8Array(8);
    (root.crypto || {}).getRandomValues ? root.crypto.getRandomValues(bytes) : bytes.forEach(function (_, i) { bytes[i] = Math.floor(Math.random() * 256); });
    let s = "";
    for (let i = 0; i < 8; i++) s += alphabet[bytes[i] % alphabet.length];
    return s.slice(0, 4) + "-" + s.slice(4);
  }

  function normalizeCode(c) {
    return String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^(.{4})(.+)$/, "$1-$2");
  }

  /* ---- Field validation shared by both data layers (the database enforces the same limits) ---- */
  const LIMITS = { groupTitle: 120, taskTitle: 200, text: 2000 };

  function isValidDateStr(s) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const d = parseDate(s);
    return !!d && d.getFullYear() === +s.slice(0, 4) && d.getMonth() + 1 === +s.slice(5, 7) && d.getDate() === +s.slice(8, 10);
  }

  function cleanGroup(f) {
    const title = String(f.title == null ? "" : f.title).trim();
    if (!title) throw new Error("Enter a title.");
    if (title.length > LIMITS.groupTitle) throw new Error("Keep the title under " + LIMITS.groupTitle + " characters.");
    const description = String(f.description == null ? "" : f.description).trim();
    if (description.length > LIMITS.text) throw new Error("Keep the description under " + LIMITS.text + " characters.");
    let deadline = f.deadline ? String(f.deadline).trim() : null;
    if (deadline && !isValidDateStr(deadline)) throw new Error("Enter a valid deadline date.");
    if (!deadline) deadline = null;
    return { title: title, description: description, deadline: deadline };
  }

  function cleanTask(f) {
    const title = String(f.title == null ? "" : f.title).trim();
    if (!title) throw new Error("Enter a task name.");
    if (title.length > LIMITS.taskTitle) throw new Error("Keep the task name under " + LIMITS.taskTitle + " characters.");
    const note = String(f.note == null ? "" : f.note).trim();
    if (note.length > LIMITS.text) throw new Error("Keep the note under " + LIMITS.text + " characters.");
    let number = null;
    if (f.number !== "" && f.number != null) {
      number = Number(f.number);
      if (!Number.isInteger(number) || number < 0 || number > 1000000) throw new Error("The task number must be a whole number, zero or higher.");
    }
    return { title: title, number: number, note: note };
  }

  /* Tasks inside a group are ordered by number (blank numbers last), then by creation time. */
  function sortTasks(tasks) {
    return tasks.slice().sort(function (a, b) {
      const an = a.number == null ? Infinity : a.number, bn = b.number == null ? Infinity : b.number;
      if (an !== bn) return an < bn ? -1 : 1;
      return String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id));
    });
  }

  function debounce(fn, ms) {
    let t;
    return function () {
      const args = arguments, ctx = this;
      clearTimeout(t);
      t = setTimeout(function () { fn.apply(ctx, args); }, ms);
    };
  }

  const api = {
    uid: uid, esc: esc, todayStr: todayStr, parseDate: parseDate, formatDate: formatDate,
    daysUntil: daysUntil, progress: progress, groupStatus: groupStatus,
    generateRange: generateRange, validateRange: validateRange, MAX_RANGE: MAX_RANGE,
    generateCode: generateCode, normalizeCode: normalizeCode, debounce: debounce,
    LIMITS: LIMITS, isValidDateStr: isValidDateStr, cleanGroup: cleanGroup, cleanTask: cleanTask, sortTasks: sortTasks
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.Util = api;
})(typeof window !== "undefined" ? window : globalThis);
