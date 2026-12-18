/*
 * SUPABASE DATA LAYER
 * -------------------
 * Activated automatically when SUPABASE_URL and SUPABASE_ANON_KEY are set in js/config.js.
 * Public API is identical to js/data/local.js. All authorisation is enforced by Row Level
 * Security in supabase/schema.sql; the checks here only give friendlier error messages.
 */
(function (root) {
  "use strict";
  const U = root.Util;

  function createSupabaseData(cfg, lib) {
    let sb = null;
    let currentUser = null;
    const authSubs = new Set();
    const PAGE = 1000;

    /* ---------- helpers ---------- */
    function offlineError() { return new Error("You're offline. Reconnect to save changes."); }
    function ensureOnline() { if (typeof navigator !== "undefined" && navigator.onLine === false) throw offlineError(); }

    function friendly(error) {
      if (!error) return new Error("Something went wrong.");
      const msg = String(error.message || error);
      if (/failed to fetch|networkerror|load failed|network request failed/i.test(msg)) {
        return new Error("Can't reach the server. Check your connection and try again.");
      }
      if (/row-level security|permission denied/i.test(msg)) return new Error("You don't have permission to do that.");
      return new Error(msg.replace(/^error:\s*/i, ""));
    }
    function unwrap(res) {
      if (res && res.error) throw friendly(res.error);
      return res ? res.data : null;
    }
    // Run a write; RLS makes forbidden/missing updates affect 0 rows without an error, so verify.
    async function write(query, opts) {
      ensureOnline();
      const res = await query;
      if (res.error) throw friendly(res.error);
      if (!(opts && opts.allowEmpty) && Array.isArray(res.data) && res.data.length === 0) {
        throw new Error("That change wasn't saved. You may not have permission, or the item no longer exists.");
      }
      return res.data;
    }
    async function rpc(name, args) {
      ensureOnline();
      const res = await sb.rpc(name, args);
      if (res.error) throw friendly(res.error);
      return res.data;
    }
    async function fetchAll(makeQuery) {
      let all = [];
      for (let from = 0; ; from += PAGE) {
        const res = await makeQuery(from, from + PAGE - 1);
        const rows = unwrap(res) || [];
        all = all.concat(rows);
        if (rows.length < PAGE) break;
      }
      return all;
    }

    const mapGroup = function (r) {
      return { id: r.id, workspaceId: r.workspace_id, title: r.title, description: r.description || "", deadline: r.deadline || null, position: r.position || 0, createdAt: r.created_at, updatedAt: r.updated_at, deletedAt: r.deleted_at };
    };
    const mapTask = function (r) {
      return { id: r.id, groupId: r.group_id, workspaceId: r.workspace_id, number: r.number, title: r.title, note: r.note || "", completed: !!r.completed, completedAt: r.completed_at, createdAt: r.created_at, deletedAt: r.deleted_at };
    };

    /* ---------- auth / profile ---------- */
    function userFrom(profile, authUser) {
      const meta = (authUser && authUser.user_metadata) || {};
      const role = profile ? profile.role : (meta.role === "teacher" ? "teacher" : "student");
      return {
        id: authUser ? authUser.id : profile.id,
        email: (profile && profile.email) || (authUser && authUser.email) || "",
        name: (profile && profile.full_name) || meta.full_name || "",
        role: role
      };
    }
    async function loadUser(session) {
      if (!session || !session.user) return null;
      const res = await sb.from("profiles").select("id,email,full_name,role").eq("id", session.user.id).maybeSingle();
      return userFrom(res.data || null, session.user);
    }
    function setUser(u, event) {
      const prev = currentUser ? currentUser.id : null;
      const next = u ? u.id : null;
      currentUser = u;
      if (prev !== next || event === "PASSWORD_RECOVERY") {
        authSubs.forEach(function (cb) { try { cb(u, event); } catch (e) { /* ignore */ } });
      }
    }
    function requireUserId() {
      if (!currentUser) throw new Error("Please sign in.");
      return currentUser.id;
    }

    const api = {
      mode: "supabase",
      caps: { realtime: true, passwordReset: true, changePassword: true, localOnly: false },

      async init() {
        sb = lib.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
          auth: { flowType: "pkce", persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
        });
        // Never call other Supabase methods synchronously inside this callback; defer instead.
        sb.auth.onAuthStateChange(function (event, session) {
          setTimeout(async function () {
            try {
              if (event === "SIGNED_OUT") { setUser(null, event); return; }
              if (event === "TOKEN_REFRESHED" || event === "INITIAL_SESSION") return;
              if (session && (event === "PASSWORD_RECOVERY" || !currentUser || currentUser.id !== session.user.id)) {
                setUser(await loadUser(session), event);
              }
            } catch (e) { /* surfaced on next action */ }
          }, 0);
        });
        const res = await sb.auth.getSession();
        if (res.error && !/session/i.test(res.error.message || "")) throw friendly(res.error);
        currentUser = await loadUser(res.data && res.data.session);
        return { mode: "supabase" };
      },

      async getUser() { return currentUser; },
      onAuthChange(cb) { authSubs.add(cb); return function () { authSubs.delete(cb); }; },

      async signUp(f) {
        ensureOnline();
        const name = String(f.name || "").trim();
        const email = String(f.email || "").trim();
        if (!name) throw new Error("Enter your name.");
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Enter a valid email address.");
        if (String(f.password || "").length < 8) throw new Error("Use a password of at least 8 characters.");
        if (f.role !== "student" && f.role !== "teacher") throw new Error("Choose Student or Teacher.");
        const res = await sb.auth.signUp({
          email: email,
          password: f.password,
          options: {
            data: { full_name: name, role: f.role },
            emailRedirectTo: location.origin + location.pathname
          }
        });
        if (res.error) throw friendly(res.error);
        const user = res.data && res.data.user;
        // With email confirmation on, an existing address returns a user with no identities and no error.
        if (user && Array.isArray(user.identities) && user.identities.length === 0) {
          throw new Error("An account with this email may already exist. Try signing in instead.");
        }
        const session = res.data && res.data.session;
        if (session) setUser(await loadUser(session), "SIGNED_IN");
        return { user: currentUser, needsConfirmation: !session };
      },

      async signIn(f) {
        ensureOnline();
        const res = await sb.auth.signInWithPassword({ email: String(f.email || "").trim(), password: String(f.password || "") });
        if (res.error) throw friendly(res.error);
        setUser(await loadUser(res.data.session), "SIGNED_IN");
        return currentUser;
      },

      async signOut() {
        try { await sb.auth.signOut(); } catch (e) { /* still clear locally */ }
        setUser(null, "SIGNED_OUT");
      },

      async updateProfile(f) {
        ensureOnline();
        const name = String(f.name || "").trim();
        if (!name) throw new Error("Enter your name.");
        if (name.length > 80) throw new Error("Keep your name under 80 characters.");
        const id = requireUserId();
        await write(sb.from("profiles").update({ full_name: name }).eq("id", id).select("id"));
        currentUser = Object.assign({}, currentUser, { name: name });
        return currentUser;
      },

      async changePassword(pw) {
        ensureOnline();
        if (String(pw || "").length < 8) throw new Error("Use a password of at least 8 characters.");
        const res = await sb.auth.updateUser({ password: pw });
        if (res.error) throw friendly(res.error);
      },

      async sendPasswordReset(email) {
        ensureOnline();
        const e = String(email || "").trim();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new Error("Enter a valid email address.");
        const res = await sb.auth.resetPasswordForEmail(e, { redirectTo: location.origin + location.pathname });
        if (res.error) throw friendly(res.error);
      },

      /* ---------- workspaces & sharing ---------- */
      async listWorkspaces() {
        const uid = requireUserId();
        const res = await sb.from("workspaces")
          .select("id,name,owner_id,created_at,owner:profiles!owner_id(full_name,email)")
          .order("created_at");
        const rows = unwrap(res) || [];
        return rows.map(function (r) {
          return {
            id: r.id, name: r.name, ownerId: r.owner_id,
            ownerName: (r.owner && r.owner.full_name) || "Student",
            ownerEmail: (r.owner && r.owner.email) || "",
            access: r.owner_id === uid ? "owner" : "teacher", createdAt: r.created_at
          };
        });
      },

      async getInvite(wsId) {
        const res = await sb.from("workspace_invites").select("code,expires_at").eq("workspace_id", wsId).maybeSingle();
        const row = unwrap(res);
        return row ? { code: row.code, expiresAt: row.expires_at } : null;
      },
      async rotateInvite(wsId) {
        await rpc("rotate_invite", { ws: wsId });
        const inv = await api.getInvite(wsId);
        if (!inv) throw new Error("Couldn't create a code. Try again.");
        return inv;
      },
      async revokeInvite(wsId) {
        await write(sb.from("workspace_invites").delete().eq("workspace_id", wsId).select("workspace_id"), { allowEmpty: true });
      },

      async joinWorkspace(code) {
        const norm = U.normalizeCode(code);
        if (norm.length < 9) throw new Error("Enter the full invitation code.");
        const out = await rpc("join_workspace", { invite_code: norm });
        if (!out || !out.ok) throw new Error((out && out.error) || "That code is invalid or has expired.");
        const list = await api.listWorkspaces();
        const ws = list.find(function (w) { return w.id === out.workspace_id; });
        if (!ws) throw new Error("Joined, but couldn't load the workspace. Refresh and try again.");
        return ws;
      },

      async listMembers(wsId) {
        const res = await sb.from("workspace_members")
          .select("user_id,role,joined_at,profile:profiles!user_id(full_name,email)")
          .eq("workspace_id", wsId).order("joined_at");
        return (unwrap(res) || []).map(function (r) {
          return { userId: r.user_id, name: (r.profile && r.profile.full_name) || "Teacher", email: (r.profile && r.profile.email) || "", role: r.role, joinedAt: r.joined_at };
        });
      },
      async removeMember(wsId, userId) {
        await write(sb.from("workspace_members").delete().eq("workspace_id", wsId).eq("user_id", userId).select("user_id"));
      },
      async leaveWorkspace(wsId) { return api.removeMember(wsId, requireUserId()); },

      /* ---------- data ---------- */
      async loadWorkspaceData(wsId) {
        const groups = await fetchAll(function (a, b) {
          return sb.from("groups").select("*").eq("workspace_id", wsId).order("id").range(a, b);
        });
        const tasks = await fetchAll(function (a, b) {
          return sb.from("tasks").select("*").eq("workspace_id", wsId).order("id").range(a, b);
        });
        return { groups: groups.map(mapGroup), tasks: tasks.map(mapTask) };
      },

      async createGroup(wsId, f) {
        const clean = U.cleanGroup(f);
        let start = null, end = null;
        if (f.range) {
          const errs = U.validateRange(clean.title, f.range.start, f.range.end);
          const first = Object.keys(errs)[0];
          if (first) throw new Error(errs[first]);
          start = Math.min(Number(f.range.start), Number(f.range.end));
          end = Math.max(Number(f.range.start), Number(f.range.end));
        }
        const id = await rpc("create_group_with_range", {
          p_workspace: wsId, p_title: clean.title, p_description: clean.description,
          p_deadline: clean.deadline, p_start: start, p_end: end
        });
        return { id: id };
      },

      async updateGroup(id, patch, opts) {
        const clean = U.cleanGroup(patch);
        await rpc("update_group", {
          p_group: id, p_title: clean.title, p_description: clean.description,
          p_deadline: clean.deadline, p_rename_tasks: !!(opts && opts.renameTasks)
        });
      },

      async reorderGroups(wsId, ids) { await rpc("reorder_groups", { p_workspace: wsId, p_ids: ids }); },

      async deleteGroup(id) { await write(sb.from("groups").update({ deleted_at: new Date().toISOString() }).eq("id", id).select("id")); },
      async restoreGroup(id) { await write(sb.from("groups").update({ deleted_at: null }).eq("id", id).select("id")); },
      async purgeGroup(id) { await write(sb.from("groups").delete().eq("id", id).select("id")); },

      async addTask(groupId, f) {
        const clean = U.cleanTask(f);
        const rows = await write(sb.from("tasks").insert({ group_id: groupId, number: clean.number, title: clean.title, note: clean.note }).select("*"));
        return mapTask(rows[0]);
      },

      async addTasksRange(groupId, f) {
        const prefix = String(f.prefix || "").trim();
        if (!prefix) throw new Error("Enter a name prefix.");
        const errs = U.validateRange(prefix, f.start, f.end);
        const first = Object.keys(errs)[0];
        if (first) throw new Error(errs[first]);
        const a = Math.min(Number(f.start), Number(f.end)), b = Math.max(Number(f.start), Number(f.end));
        return rpc("add_task_range", { p_group: groupId, p_prefix: prefix, p_start: a, p_end: b });
      },

      async updateTask(id, patch) {
        const clean = U.cleanTask(patch);
        await write(sb.from("tasks").update({ title: clean.title, number: clean.number, note: clean.note }).eq("id", id).select("id"));
      },
      async setTaskCompleted(id, completed) {
        await write(sb.from("tasks").update({ completed: !!completed }).eq("id", id).select("id"));
      },
      async setGroupCompleted(groupId, completed) {
        await write(sb.from("tasks").update({ completed: !!completed }).eq("group_id", groupId).is("deleted_at", null).select("id"), { allowEmpty: true });
      },
      async deleteTask(id) { await write(sb.from("tasks").update({ deleted_at: new Date().toISOString() }).eq("id", id).select("id")); },
      async restoreTask(id) { await write(sb.from("tasks").update({ deleted_at: null }).eq("id", id).select("id")); },
      async purgeTask(id) { await write(sb.from("tasks").delete().eq("id", id).select("id")); },
      async emptyTrash(wsId) { await rpc("empty_trash", { p_workspace: wsId }); },

      /* ---------- realtime ---------- */
      subscribe(cb, onStatus) {
        const ch = sb.channel("coursework-" + U.uid());
        ["groups", "tasks"].forEach(function (table) {
          ch.on("postgres_changes", { event: "*", schema: "public", table: table }, function () { cb("data"); });
        });
        ch.on("postgres_changes", { event: "*", schema: "public", table: "workspace_members" }, function () { cb("members"); });
        ch.subscribe(function (status) {
          if (!onStatus) return;
          if (status === "SUBSCRIBED") onStatus("live");
          else if (status === "CLOSED" || status === "CHANNEL_ERROR" || status === "TIMED_OUT") onStatus("offline");
          else onStatus("connecting");
        });
        return function () { try { sb.removeChannel(ch); } catch (e) { /* ignore */ } };
      }
    };
    return api;
  }

  root.createSupabaseData = createSupabaseData;
})(window);
