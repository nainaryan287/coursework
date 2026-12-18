/*
 * LOCAL DEMO DATA LAYER
 * ---------------------
 * Used automatically when no Supabase credentials are set in js/config.js.
 * Everything is stored in this browser's localStorage. It exists so the whole app
 * (including the student/teacher flow) can be tested without a backend.
 *
 * It is NOT cloud sync and NOT secure: demo passwords are stored only as a salted
 * hash in this browser, and anyone with access to the browser can read the data.
 * Its public API matches js/data/supabase.js exactly.
 */
(function (root) {
  "use strict";
  const U = (typeof module !== "undefined" && module.exports) ? require("../util.js") : root.Util;

  function createLocalData(env) {
    env = env || {};
    const storage = env.storage || root.localStorage;
    const cryptoObj = env.crypto || root.crypto;
    const KEY = "coursework.local.v1";
    const SKEY = "coursework.local.session";
    const INVITE_DAYS = 7;

    // The signed-in user is remembered per browser tab (sessionStorage), so a student and a
    // teacher can be signed in side by side in two tabs. A new tab adopts the last sign-in.
    function memStore() {
      const m = {};
      return {
        getItem: function (k) { return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null; },
        setItem: function (k, v) { m[k] = String(v); },
        removeItem: function (k) { delete m[k]; }
      };
    }
    let sess = env.session;
    if (!sess) {
      try { sess = root.sessionStorage || memStore(); } catch (e) { sess = memStore(); }
    }
    let mayAdopt = true; // only the first lookup (page load) may adopt the last sign-in
    function getSessionId(db) {
      let id = null;
      try { id = sess.getItem(SKEY); } catch (e) { /* ignore */ }
      if (!id && mayAdopt && db.lastSession) {
        id = db.lastSession;
        try { sess.setItem(SKEY, id); } catch (e) { /* ignore */ }
      }
      mayAdopt = false;
      return id;
    }
    function sessionUser(db) {
      const id = getSessionId(db);
      return db.users.find(function (x) { return x.id === id; }) || null;
    }

    const subs = new Set();
    const authSubs = new Set();
    let lastUserId = null;

    let channel = null;
    if (env.channel !== undefined) channel = env.channel;
    else if (typeof BroadcastChannel !== "undefined") channel = new BroadcastChannel("coursework-local");

    /* ---------- storage ---------- */
    function emptyDb() {
      return { v: 1, users: [], lastSession: null, workspaces: [], members: [], invites: [], groups: [], tasks: [], attempts: [] };
    }
    function load() {
      try {
        const raw = storage.getItem(KEY);
        if (!raw) return emptyDb();
        return Object.assign(emptyDb(), JSON.parse(raw));
      } catch (e) { return emptyDb(); }
    }
    function save(db) {
      try { storage.setItem(KEY, JSON.stringify(db)); }
      catch (e) { throw new Error("Couldn't save: this browser's storage is full or blocked."); }
    }
    function now() { return new Date().toISOString(); }
    function clone(o) { return JSON.parse(JSON.stringify(o)); }

    function notify(kind) {
      subs.forEach(function (cb) { try { cb(kind); } catch (e) { /* ignore subscriber errors */ } });
      if (channel) channel.postMessage({ type: kind });
    }
    function currentUserFrom(db) {
      const u = sessionUser(db);
      return u ? publicUser(u) : null;
    }
    function emitAuth() {
      const u = currentUserFrom(load());
      const id = u ? u.id : null;
      if (id === lastUserId) return;
      lastUserId = id;
      authSubs.forEach(function (cb) { try { cb(u, id ? "SIGNED_IN" : "SIGNED_OUT"); } catch (e) { /* ignore */ } });
    }
    if (channel) {
      channel.onmessage = function (e) {
        const t = e.data && e.data.type;
        if (t === "auth") emitAuth();
        else if (t) subs.forEach(function (cb) { try { cb(t); } catch (err) { /* ignore */ } });
      };
    } else if (typeof window !== "undefined" && window.addEventListener) {
      window.addEventListener("storage", function (e) {
        if (e.key === KEY) { emitAuth(); subs.forEach(function (cb) { cb("data"); }); }
      });
    }

    function publicUser(u) { return { id: u.id, email: u.email, name: u.name, role: u.role }; }
    function requireUser(db) {
      const u = sessionUser(db);
      if (!u) throw new Error("Please sign in.");
      return u;
    }
    function isOwner(db, user, wsId) {
      return db.workspaces.some(function (w) { return w.id === wsId && w.ownerId === user.id; });
    }
    function canView(db, user, wsId) {
      return isOwner(db, user, wsId) ||
        db.members.some(function (m) { return m.workspaceId === wsId && m.userId === user.id; });
    }
    function requireOwner(db, user, wsId) {
      if (!isOwner(db, user, wsId)) throw new Error("Only the student who owns this work can do that.");
    }
    function findGroup(db, user, id, requireWrite) {
      const g = db.groups.find(function (x) { return x.id === id; });
      if (!g || !canView(db, user, g.workspaceId)) throw new Error("That group no longer exists.");
      if (requireWrite) requireOwner(db, user, g.workspaceId);
      return g;
    }
    function findTask(db, user, id) {
      const t = db.tasks.find(function (x) { return x.id === id; });
      if (!t || !canView(db, user, t.workspaceId)) throw new Error("That task no longer exists.");
      requireOwner(db, user, t.workspaceId);
      return t;
    }

    async function mutate(fn, kind) {
      const db = load();
      const user = requireUser(db);
      const out = fn(db, user);
      save(db);
      notify(kind || "data");
      return out;
    }

    async function hashPw(pw, salt) {
      const data = new TextEncoder().encode(salt + ":" + pw);
      if (cryptoObj && cryptoObj.subtle) {
        const buf = await cryptoObj.subtle.digest("SHA-256", data);
        return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
      }
      let h = 5381; // demo-only fallback where WebCrypto is unavailable
      data.forEach(function (b) { h = ((h << 5) + h) ^ b; });
      return "x" + (h >>> 0).toString(16);
    }

    function mapWorkspace(db, user, w) {
      const owner = db.users.find(function (u) { return u.id === w.ownerId; });
      return {
        id: w.id, name: w.name, ownerId: w.ownerId,
        ownerName: owner ? owner.name : "Student", ownerEmail: owner ? owner.email : "",
        access: w.ownerId === user.id ? "owner" : "teacher", createdAt: w.createdAt
      };
    }

    function rangeFrom(title, range) {
      const errs = U.validateRange(title, range.start, range.end);
      const first = Object.keys(errs)[0];
      if (first) throw new Error(errs[first]);
      return U.generateRange(title, Number(range.start), Number(range.end));
    }

    const api = {
      mode: "local",
      caps: { realtime: false, passwordReset: false, changePassword: false, localOnly: true },

      async init() {
        try { storage.setItem(KEY + ".probe", "1"); storage.removeItem(KEY + ".probe"); }
        catch (e) { throw new Error("This browser is blocking local storage, so demo mode can't run."); }
        lastUserId = (currentUserFrom(load()) || {}).id || null;
        return { mode: "local" };
      },

      /* ----- auth ----- */
      async getUser() { return currentUserFrom(load()); },
      onAuthChange(cb) { authSubs.add(cb); return function () { authSubs.delete(cb); }; },

      async signUp(f) {
        const name = String(f.name || "").trim();
        const email = String(f.email || "").trim().toLowerCase();
        if (!name) throw new Error("Enter your name.");
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Enter a valid email address.");
        if (String(f.password || "").length < 8) throw new Error("Use a password of at least 8 characters.");
        if (f.role !== "student" && f.role !== "teacher") throw new Error("Choose Student or Teacher.");
        const salt = U.uid();
        const pwHash = await hashPw(f.password, salt);
        const db = load();
        if (db.users.some(function (u) { return u.email === email; })) throw new Error("An account with this email already exists in this demo.");
        const user = { id: U.uid(), email: email, name: name, role: f.role, salt: salt, pwHash: pwHash, createdAt: now() };
        db.users.push(user);
        if (user.role === "student") {
          db.workspaces.push({ id: U.uid(), ownerId: user.id, name: name + "'s work", createdAt: now() });
        }
        db.lastSession = user.id;
        save(db);
        sess.setItem(SKEY, user.id);
        channel && channel.postMessage({ type: "auth" });
        emitAuth();
        return { user: publicUser(user), needsConfirmation: false };
      },

      async signIn(f) {
        const email = String(f.email || "").trim().toLowerCase();
        const db = load();
        const u = db.users.find(function (x) { return x.email === email; });
        const bad = new Error("Incorrect email or password.");
        if (!u) throw bad;
        const h = await hashPw(String(f.password || ""), u.salt);
        if (h !== u.pwHash) throw bad;
        const db2 = load();
        db2.lastSession = u.id;
        save(db2);
        sess.setItem(SKEY, u.id);
        channel && channel.postMessage({ type: "auth" });
        emitAuth();
        return publicUser(u);
      },

      async signOut() {
        const db = load();
        const id = getSessionId(db);
        if (db.lastSession === id) db.lastSession = null;
        save(db);
        try { sess.removeItem(SKEY); } catch (e) { /* ignore */ }
        channel && channel.postMessage({ type: "auth" });
        emitAuth();
      },

      async updateProfile(f) {
        const name = String(f.name || "").trim();
        if (!name) throw new Error("Enter your name.");
        if (name.length > 80) throw new Error("Keep your name under 80 characters.");
        return mutate(function (db, user) { user.name = name; return publicUser(user); }, "members");
      },
      async changePassword() { throw new Error("Password changes are only available with Supabase."); },
      async sendPasswordReset() { throw new Error("Password reset is only available with Supabase."); },

      /* ----- workspaces & sharing ----- */
      async listWorkspaces() {
        const db = load();
        const user = requireUser(db);
        const ids = {};
        const out = [];
        db.workspaces.forEach(function (w) { if (w.ownerId === user.id && !ids[w.id]) { ids[w.id] = 1; out.push(mapWorkspace(db, user, w)); } });
        db.members.forEach(function (m) {
          if (m.userId !== user.id || ids[m.workspaceId]) return;
          const w = db.workspaces.find(function (x) { return x.id === m.workspaceId; });
          if (w) { ids[w.id] = 1; out.push(mapWorkspace(db, user, w)); }
        });
        return out;
      },

      async getInvite(wsId) {
        const db = load();
        const user = requireUser(db);
        requireOwner(db, user, wsId);
        const inv = db.invites.find(function (i) { return i.workspaceId === wsId; });
        return inv ? { code: inv.code, expiresAt: inv.expiresAt } : null;
      },
      async rotateInvite(wsId) {
        return mutate(function (db, user) {
          requireOwner(db, user, wsId);
          let code;
          do { code = U.generateCode(); } while (db.invites.some(function (i) { return i.code === code; }));
          const expiresAt = new Date(Date.now() + INVITE_DAYS * 86400000).toISOString();
          db.invites = db.invites.filter(function (i) { return i.workspaceId !== wsId; });
          db.invites.push({ workspaceId: wsId, code: code, createdAt: now(), expiresAt: expiresAt });
          return { code: code, expiresAt: expiresAt };
        }, "members");
      },
      async revokeInvite(wsId) {
        return mutate(function (db, user) {
          requireOwner(db, user, wsId);
          db.invites = db.invites.filter(function (i) { return i.workspaceId !== wsId; });
        }, "members");
      },

      async joinWorkspace(code) {
        const db = load();
        const user = requireUser(db);
        if (user.role !== "teacher") throw new Error("Only teacher accounts can join a student's work with a code.");
        const cutoff = Date.now() - 10 * 60000;
        db.attempts = (db.attempts || []).filter(function (a) { return a.at > cutoff; });
        const mine = db.attempts.filter(function (a) { return a.userId === user.id; }).length;
        if (mine >= 10) { save(db); throw new Error("Too many attempts. Try again in a few minutes."); }
        const norm = U.normalizeCode(code);
        const inv = db.invites.find(function (i) { return i.code === norm && (!i.expiresAt || new Date(i.expiresAt).getTime() > Date.now()); });
        if (!inv) {
          db.attempts.push({ userId: user.id, at: Date.now() });
          save(db);
          throw new Error("That code is invalid or has expired.");
        }
        if (!db.members.some(function (m) { return m.workspaceId === inv.workspaceId && m.userId === user.id; })) {
          db.members.push({ workspaceId: inv.workspaceId, userId: user.id, role: "teacher", joinedAt: now() });
        }
        save(db);
        notify("members");
        return mapWorkspace(db, user, db.workspaces.find(function (w) { return w.id === inv.workspaceId; }));
      },

      async listMembers(wsId) {
        const db = load();
        const user = requireUser(db);
        requireOwner(db, user, wsId);
        return db.members.filter(function (m) { return m.workspaceId === wsId; }).map(function (m) {
          const u = db.users.find(function (x) { return x.id === m.userId; }) || {};
          return { userId: m.userId, name: u.name || "Teacher", email: u.email || "", role: m.role, joinedAt: m.joinedAt };
        });
      },
      async removeMember(wsId, userId) {
        return mutate(function (db, user) {
          if (!isOwner(db, user, wsId) && userId !== user.id) throw new Error("Not allowed.");
          db.members = db.members.filter(function (m) { return !(m.workspaceId === wsId && m.userId === userId); });
        }, "members");
      },
      async leaveWorkspace(wsId) {
        const db = load();
        const user = requireUser(db);
        return api.removeMember(wsId, user.id);
      },

      /* ----- data ----- */
      async loadWorkspaceData(wsId) {
        const db = load();
        const user = requireUser(db);
        if (!canView(db, user, wsId)) throw new Error("You don't have access to this work.");
        return {
          groups: clone(db.groups.filter(function (g) { return g.workspaceId === wsId; })),
          tasks: clone(db.tasks.filter(function (t) { return t.workspaceId === wsId; }))
        };
      },

      async createGroup(wsId, f) {
        const clean = U.cleanGroup(f);
        return mutate(function (db, user) {
          requireOwner(db, user, wsId);
          const names = f.range ? rangeFrom(clean.title, f.range) : [];
          const pos = db.groups.filter(function (g) { return g.workspaceId === wsId; })
            .reduce(function (m, g) { return Math.max(m, g.position || 0); }, 0) + 1;
          const ts = now();
          const g = { id: U.uid(), workspaceId: wsId, title: clean.title, description: clean.description, deadline: clean.deadline, position: pos, createdAt: ts, updatedAt: ts, deletedAt: null };
          db.groups.push(g);
          names.forEach(function (n) {
            db.tasks.push({ id: U.uid(), groupId: g.id, workspaceId: wsId, number: n.number, title: n.title, note: "", completed: false, completedAt: null, createdAt: ts, deletedAt: null });
          });
          return clone(g);
        });
      },

      async updateGroup(id, patch, opts) {
        opts = opts || {};
        return mutate(function (db, user) {
          const g = findGroup(db, user, id, true);
          const clean = U.cleanGroup({
            title: patch.title !== undefined ? patch.title : g.title,
            description: patch.description !== undefined ? patch.description : g.description,
            deadline: patch.deadline !== undefined ? patch.deadline : g.deadline
          });
          const oldTitle = g.title;
          if (opts.renameTasks && clean.title !== oldTitle) {
            db.tasks.forEach(function (t) {
              if (t.groupId === g.id && t.title.indexOf(oldTitle + " ") === 0) {
                t.title = clean.title + t.title.slice(oldTitle.length);
              }
            });
          }
          g.title = clean.title; g.description = clean.description; g.deadline = clean.deadline; g.updatedAt = now();
          return clone(g);
        });
      },

      async reorderGroups(wsId, ids) {
        return mutate(function (db, user) {
          requireOwner(db, user, wsId);
          ids.forEach(function (id, i) {
            const g = db.groups.find(function (x) { return x.id === id && x.workspaceId === wsId; });
            if (g) g.position = i + 1;
          });
        });
      },

      async deleteGroup(id) { return mutate(function (db, user) { const g = findGroup(db, user, id, true); g.deletedAt = now(); }); },
      async restoreGroup(id) { return mutate(function (db, user) { const g = findGroup(db, user, id, true); g.deletedAt = null; }); },
      async purgeGroup(id) {
        return mutate(function (db, user) {
          const g = findGroup(db, user, id, true);
          db.groups = db.groups.filter(function (x) { return x.id !== g.id; });
          db.tasks = db.tasks.filter(function (t) { return t.groupId !== g.id; });
        });
      },

      async addTask(groupId, f) {
        const clean = U.cleanTask(f);
        return mutate(function (db, user) {
          const g = findGroup(db, user, groupId, true);
          const t = { id: U.uid(), groupId: g.id, workspaceId: g.workspaceId, number: clean.number, title: clean.title, note: clean.note, completed: false, completedAt: null, createdAt: now(), deletedAt: null };
          db.tasks.push(t);
          return clone(t);
        });
      },

      async addTasksRange(groupId, f) {
        return mutate(function (db, user) {
          const g = findGroup(db, user, groupId, true);
          const prefix = String(f.prefix || g.title).trim() || g.title;
          const names = rangeFrom(prefix, f);
          const have = {};
          db.tasks.forEach(function (t) { if (t.groupId === g.id && !t.deletedAt && t.number != null) have[t.number] = true; });
          const ts = now();
          let added = 0;
          names.forEach(function (n) {
            if (have[n.number]) return;
            db.tasks.push({ id: U.uid(), groupId: g.id, workspaceId: g.workspaceId, number: n.number, title: n.title, note: "", completed: false, completedAt: null, createdAt: ts, deletedAt: null });
            added++;
          });
          return added;
        });
      },

      async updateTask(id, patch) {
        return mutate(function (db, user) {
          const t = findTask(db, user, id);
          const clean = U.cleanTask({
            title: patch.title !== undefined ? patch.title : t.title,
            number: patch.number !== undefined ? patch.number : t.number,
            note: patch.note !== undefined ? patch.note : t.note
          });
          t.title = clean.title; t.number = clean.number; t.note = clean.note;
          return clone(t);
        });
      },
      async setTaskCompleted(id, completed) {
        return mutate(function (db, user) {
          const t = findTask(db, user, id);
          t.completed = !!completed;
          t.completedAt = t.completed ? now() : null;
        });
      },
      async setGroupCompleted(groupId, completed) {
        return mutate(function (db, user) {
          const g = findGroup(db, user, groupId, true);
          db.tasks.forEach(function (t) {
            if (t.groupId === g.id && !t.deletedAt && t.completed !== !!completed) {
              t.completed = !!completed;
              t.completedAt = t.completed ? now() : null;
            }
          });
        });
      },
      async deleteTask(id) { return mutate(function (db, user) { findTask(db, user, id).deletedAt = now(); }); },
      async restoreTask(id) { return mutate(function (db, user) { findTask(db, user, id).deletedAt = null; }); },
      async purgeTask(id) {
        return mutate(function (db, user) {
          const t = findTask(db, user, id);
          db.tasks = db.tasks.filter(function (x) { return x.id !== t.id; });
        });
      },
      async emptyTrash(wsId) {
        return mutate(function (db, user) {
          requireOwner(db, user, wsId);
          const gone = {};
          db.groups.forEach(function (g) { if (g.workspaceId === wsId && g.deletedAt) gone[g.id] = true; });
          db.groups = db.groups.filter(function (g) { return !gone[g.id]; });
          db.tasks = db.tasks.filter(function (t) { return !(t.workspaceId === wsId && (t.deletedAt || gone[t.groupId])); });
        });
      },

      /* ----- change notifications (same browser only; this is not cloud sync) ----- */
      subscribe(cb, onStatus) {
        subs.add(cb);
        if (onStatus) onStatus("local");
        return function () { subs.delete(cb); };
      },

      async resetAll() {
        storage.removeItem(KEY);
        try { sess.removeItem(SKEY); } catch (e) { /* ignore */ }
        channel && channel.postMessage({ type: "auth" });
        emitAuth();
        notify("data");
      }
    };
    return api;
  }

  if (typeof module !== "undefined" && module.exports) module.exports = { createLocalData: createLocalData };
  root.createLocalData = createLocalData;
})(typeof window !== "undefined" ? window : globalThis);
