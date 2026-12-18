/* Views: pure functions that turn app state into HTML strings. No side effects. */
(function (root) {
  "use strict";
  const U = root.Util, esc = U.esc;

  const STATUS_OPTS = [["all", "All"], ["pending", "Pending"], ["completed", "Completed"], ["overdue", "Overdue"]];
  const SORT_OPTS = [["deadline", "Sort: Deadline"], ["created", "Sort: Date created"], ["title", "Sort: Name"], ["manual", "Sort: Manual order"]];
  const TASK_FILTERS = [["all", "All tasks"], ["pending", "Pending"], ["completed", "Completed"]];

  function options(list, cur) {
    return list.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (o[0] === cur ? " selected" : "") + ">" + esc(o[1]) + "</option>"; }).join("");
  }
  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

  /* ---------- derived data ---------- */
  function byPosition(a, b) {
    return (a.position - b.position) || String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id));
  }

  function derive(S) {
    const byGroup = {}, deletedTasks = [];
    S.tasks.forEach(function (t) {
      if (t.deletedAt) { deletedTasks.push(t); return; }
      (byGroup[t.groupId] = byGroup[t.groupId] || []).push(t);
    });
    Object.keys(byGroup).forEach(function (k) { byGroup[k] = U.sortTasks(byGroup[k]); });
    const groups = S.groups.filter(function (g) { return !g.deletedAt; });
    const trashGroups = S.groups.filter(function (g) { return g.deletedAt; })
      .sort(function (a, b) { return String(b.deletedAt).localeCompare(String(a.deletedAt)); });
    const live = {};
    groups.forEach(function (g) { live[g.id] = g; });
    const trashTasks = deletedTasks.filter(function (t) { return live[t.groupId]; })
      .sort(function (a, b) { return String(b.deletedAt).localeCompare(String(a.deletedAt)); });
    const all = [];
    let overdue = 0, soon = 0;
    groups.forEach(function (g) {
      const ts = byGroup[g.id] || [];
      ts.forEach(function (t) { all.push(t); });
      const st = U.groupStatus(g, ts).key;
      if (st === "overdue") overdue++;
      if (st === "due-soon") soon++;
    });
    return {
      byGroup: byGroup, groups: groups, trashGroups: trashGroups, trashTasks: trashTasks,
      overall: U.progress(all), overdue: overdue, soon: soon,
      manual: groups.slice().sort(byPosition)
    };
  }

  function visibleGroups(S, D) {
    const q = S.q.trim().toLowerCase();
    const list = D.groups.filter(function (g) {
      const ts = D.byGroup[g.id] || [];
      const p = U.progress(ts), st = U.groupStatus(g, ts).key;
      const complete = p.total > 0 && p.done === p.total;
      if (S.status === "pending" && complete) return false;
      if (S.status === "completed" && !complete) return false;
      if (S.status === "overdue" && st !== "overdue") return false;
      if (q) {
        const hay = (g.title + " " + g.description + " " + ts.map(function (t) { return t.title + " " + t.note; }).join(" ")).toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
    const byTitle = function (a, b) { return a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: "base" }); };
    if (S.sort === "manual") list.sort(byPosition);
    else if (S.sort === "created") list.sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
    else if (S.sort === "title") list.sort(byTitle);
    else list.sort(function (a, b) {
      if (a.deadline && b.deadline) return a.deadline < b.deadline ? -1 : a.deadline > b.deadline ? 1 : byTitle(a, b);
      if (a.deadline) return -1;
      if (b.deadline) return 1;
      return byTitle(a, b);
    });
    return list;
  }

  /* ---------- small pieces ---------- */
  function progressBlock(p, big) {
    const text = p.total ? p.done + "/" + p.total + " completed \u00b7 " + p.pct + "%" : "No tasks yet";
    return '<div class="progress' + (big ? " big" : "") + '"><div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + p.pct +
      '" aria-label="Progress"><span style="width:' + p.pct + '%"></span></div><p class="meta">' + text + "</p></div>";
  }

  function deadlineLine(g, st) {
    if (!g.deadline) return '<span class="muted">No deadline</span>';
    let out = "Due " + esc(U.formatDate(g.deadline));
    if (st.key === "overdue") out += ' <span class="tag overdue">' + esc(st.label) + "</span>";
    else if (st.key === "due-soon") out += ' <span class="tag">' + esc(st.label) + "</span>";
    else if (st.key === "complete") out += ' <span class="tag">Complete</span>';
    else if (st.label) out += ' <span class="muted">(' + esc(st.label.toLowerCase()) + ")</span>";
    return out;
  }

  function emptyState(title, text, buttonHtml) {
    return '<div class="empty"><h2>' + esc(title) + "</h2><p>" + esc(text) + "</p>" + (buttonHtml || "") + "</div>";
  }

  /* ---------- shell ---------- */
  function navItems(S) {
    if (S.user.role === "teacher") {
      return [["home", "#/", "Work"], ["students", "#/students", "Students"], ["account", "#/account", "Account"]];
    }
    return [["home", "#/", "Work"], ["share", "#/share", "Sharing"], ["trash", "#/trash", "Trash"], ["account", "#/account", "Account"]];
  }

  function syncLabel(S) {
    if (S.mode === "local") return "Demo \u00b7 this browser only";
    if (!S.online) return "Offline";
    if (S.sync === "live") return "Live";
    if (S.sync === "connecting") return "Connecting\u2026";
    return "Not live \u00b7 retrying";
  }

  function banners(S) {
    let h = "";
    if (S.mode === "local") {
      h += '<div class="banner">Demo mode: Supabase is not connected. Data is saved only in this browser and is <strong>not</strong> synced to other devices.</div>';
    }
    if (S.mode !== "local" && !S.online) {
      h += '<div class="banner strong" role="status">You are offline. You can read what is already loaded, but changes cannot be saved until you reconnect.</div>';
    }
    return h;
  }

  function shell(S, inner) {
    const items = navItems(S);
    const cur = S.route.name === "group" ? "home" : S.route.name;
    const links = items.map(function (n) {
      return '<a href="' + n[1] + '"' + (n[0] === cur ? ' aria-current="page"' : "") + ">" + n[2] + "</a>";
    }).join("");
    return '<a class="skip" href="#main">Skip to content</a>' +
      '<header class="top"><div class="top-in"><a class="brand" href="#/">Coursework</a>' +
      '<nav class="nav" aria-label="Main">' + links + "</nav>" +
      '<div class="top-right"><span class="sync">' + esc(syncLabel(S)) + '</span><span class="who">' + esc(S.user.name) + " \u00b7 " + (S.user.role === "teacher" ? "Teacher" : "Student") + "</span></div></div></header>" +
      banners(S) +
      '<main id="main" class="wrap" tabindex="-1">' + inner + "</main>" +
      '<nav class="bottom-nav" aria-label="Main">' + links + "</nav>";
  }

  /* ---------- auth ---------- */
  function authShell(S, inner) {
    return banners(S) + '<main id="main" class="auth" tabindex="-1">' + inner + "</main>";
  }

  function authView(S) {
    const kind = S.route.name;
    const notice = S.notice ? '<p class="note" role="status">' + esc(S.notice) + "</p>" : "";
    if (kind === "signup") {
      return authShell(S,
        "<h1>Create account</h1><p class=\"sub\">Students keep their own work. Teachers join a student's work with a code.</p>" + notice +
        '<form data-form="signup" novalidate>' +
        '<div class="field"><span class="lab">I am a</span><div class="radios">' +
        '<label><input type="radio" name="role" value="student" checked> Student</label>' +
        '<label><input type="radio" name="role" value="teacher"> Teacher</label></div></div>' +
        '<div class="field"><label for="su-name">Name</label><input id="su-name" name="name" type="text" autocomplete="name" data-keep="su-name" maxlength="80"><p class="field-error" data-error-for="name"></p></div>' +
        '<div class="field"><label for="su-email">Email</label><input id="su-email" name="email" type="email" autocomplete="email" data-keep="su-email"><p class="field-error" data-error-for="email"></p></div>' +
        '<div class="field"><label for="su-pw">Password</label><input id="su-pw" name="password" type="password" autocomplete="new-password" data-keep="su-pw"><p class="hint muted">At least 8 characters.</p><p class="field-error" data-error-for="password"></p></div>' +
        '<p class="form-error" role="alert" hidden></p>' +
        '<button class="btn primary" type="submit">Create account</button></form>' +
        '<p class="switch">Already have an account? <a href="#/login">Sign in</a></p>');
    }
    if (kind === "reset") {
      return authShell(S,
        "<h1>Reset password</h1><p class=\"sub\">We will email you a link to choose a new password.</p>" + notice +
        '<form data-form="reset" novalidate>' +
        '<div class="field"><label for="rs-email">Email</label><input id="rs-email" name="email" type="email" autocomplete="email" data-keep="rs-email"><p class="field-error" data-error-for="email"></p></div>' +
        '<p class="form-error" role="alert" hidden></p>' +
        '<button class="btn primary" type="submit">Send reset link</button></form>' +
        '<p class="switch"><a href="#/login">Back to sign in</a></p>');
    }
    return authShell(S,
      "<h1>Coursework</h1><p class=\"sub\">Sign in to track your work.</p>" + notice +
      '<form data-form="login" novalidate>' +
      '<div class="field"><label for="li-email">Email</label><input id="li-email" name="email" type="email" autocomplete="email" data-keep="li-email"><p class="field-error" data-error-for="email"></p></div>' +
      '<div class="field"><label for="li-pw">Password</label><input id="li-pw" name="password" type="password" autocomplete="current-password" data-keep="li-pw"><p class="field-error" data-error-for="password"></p></div>' +
      '<p class="form-error" role="alert" hidden></p>' +
      '<button class="btn primary" type="submit">Sign in</button></form>' +
      '<p class="switch">New here? <a href="#/signup">Create an account</a>' +
      (S.caps.passwordReset ? ' \u00b7 <a href="#/reset">Forgot password?</a>' : "") + "</p>");
  }

  /* ---------- home (groups) ---------- */
  function viewOnlyNote(S) {
    if (S.owner || !S.ws) return "";
    return '<p class="note">View only. You are looking at ' + esc(S.ws.ownerName) + "'s work. It updates automatically when they make changes.</p>";
  }

  function wsPicker(S) {
    if (S.user.role !== "teacher" || S.workspaces.length < 2) return "";
    return '<div class="field" style="max-width:320px"><label for="ws-pick">Student</label><select id="ws-pick" data-select="ws" data-keep="ws">' +
      S.workspaces.map(function (w) { return '<option value="' + esc(w.id) + '"' + (w.id === S.wsId ? " selected" : "") + ">" + esc(w.ownerName) + "</option>"; }).join("") +
      "</select></div>";
  }

  function groupCard(S, D, g, idx, total) {
    const ts = D.byGroup[g.id] || [];
    const p = U.progress(ts), st = U.groupStatus(g, ts);
    const moveable = S.owner && S.sort === "manual";
    return '<li class="card"><a class="card-link" href="#/group/' + esc(g.id) + '">' +
      '<div class="card-top"><h3>' + esc(g.title) + "</h3></div>" +
      '<p class="meta">' + deadlineLine(g, st) + "</p>" + progressBlock(p) + "</a>" +
      (moveable ? '<div class="card-foot"><button type="button" class="btn small" data-action="move-group" data-id="' + esc(g.id) + '" data-dir="-1"' + (idx === 0 ? " disabled" : "") + ">Move up</button>" +
        '<button type="button" class="btn small" data-action="move-group" data-id="' + esc(g.id) + '" data-dir="1"' + (idx === total - 1 ? " disabled" : "") + ">Move down</button></div>" : "") +
      "</li>";
  }

  function homeView(S, D) {
    if (S.user.role === "teacher" && !S.workspaces.length) {
      return '<div class="page-head"><h1>Work</h1></div>' +
        emptyState("No student connected yet", "Ask your student for their invitation code, then enter it on the Students page.", '<a class="btn primary" href="#/students">Enter a code</a>');
    }
    const title = S.owner ? "Your work" : esc(S.ws.ownerName) + "'s work";
    const vis = visibleGroups(S, D);
    const o = D.overall;
    let h = '<div class="page-head"><div><h1>' + title + "</h1></div>" +
      (S.owner ? '<div class="actions"><button type="button" class="btn primary" data-action="new-group">New group</button></div>' : "") + "</div>" +
      viewOnlyNote(S) + wsPicker(S);

    if (!D.groups.length) {
      h += S.owner
        ? emptyState("No groups yet", 'Create a group such as "Chapter" with numbers 1 to 12, and a checklist is made for you.', '<button type="button" class="btn primary" data-action="new-group">Create your first group</button>')
        : emptyState("Nothing here yet", "This student has not created any groups yet. They will appear here as soon as they do.");
      return h;
    }

    h += '<div class="summary"><div><div class="n">' + (o.total ? o.pct + "%" : "\u2013") + '</div><div class="l">Overall progress' + (o.total ? " (" + o.done + "/" + o.total + " tasks)" : "") + '</div>' +
      '<div class="bar"><span style="width:' + o.pct + '%"></span></div></div>' +
      '<div><div class="n">' + D.groups.length + '</div><div class="l">Groups</div></div>' +
      '<div><div class="n">' + D.overdue + '</div><div class="l">Overdue</div></div>' +
      '<div><div class="n">' + D.soon + '</div><div class="l">Due within 3 days</div></div></div>';

    h += '<div class="toolbar"><input type="search" placeholder="Search groups and tasks" aria-label="Search groups and tasks" data-input="q" data-keep="q" value="' + esc(S.q) + '">' +
      '<select aria-label="Filter groups" data-select="status" data-keep="status">' + options(STATUS_OPTS, S.status) + "</select>" +
      '<select aria-label="Sort groups" data-select="sort" data-keep="sort">' + options(SORT_OPTS, S.sort) + "</select></div>";

    if (!vis.length) {
      h += emptyState("No matching groups", "Try a different search or filter.", '<button type="button" class="btn" data-action="clear-filters">Clear search and filters</button>');
    } else {
      h += '<ul class="grid">' + vis.map(function (g, i) { return groupCard(S, D, g, i, vis.length); }).join("") + "</ul>";
    }
    return h;
  }

  /* ---------- group detail ---------- */
  function taskRow(S, t) {
    const dis = S.owner ? "" : ' disabled aria-label="' + esc(t.title) + ' (view only)"';
    return '<li class="task' + (t.completed ? " done" : "") + '">' +
      '<label class="chk"><input type="checkbox" data-action="toggle-task" data-id="' + esc(t.id) + '"' + (t.completed ? " checked" : "") + dis + ">" +
      '<span class="task-text"><span class="task-title">' + esc(t.title) + "</span>" + (t.note ? '<span class="task-note">' + esc(t.note) + "</span>" : "") + "</span></label>" +
      (S.owner ? '<span class="task-actions"><button type="button" class="btn small" data-action="edit-task" data-id="' + esc(t.id) + '">Edit</button>' +
        '<button type="button" class="btn small" data-action="delete-task" data-id="' + esc(t.id) + '">Delete</button></span>' : "") +
      "</li>";
  }

  function groupView(S, D) {
    const g = S.groups.find(function (x) { return x.id === S.route.id; });
    const back = '<a class="back" href="#/">\u2190 All groups</a>';
    if (!g) return back + emptyState("Group not found", "It may have been deleted.", '<a class="btn" href="#/">Back to all groups</a>');
    if (g.deletedAt) {
      return back + emptyState("This group is in the trash", "Restore it to see its tasks again.",
        S.owner ? '<button type="button" class="btn primary" data-action="restore-group" data-id="' + esc(g.id) + '">Restore group</button>' : "");
    }
    const all = D.byGroup[g.id] || [];
    const p = U.progress(all), st = U.groupStatus(g, all);
    const q = S.tq.trim().toLowerCase();
    const vis = all.filter(function (t) {
      if (S.tf === "pending" && t.completed) return false;
      if (S.tf === "completed" && !t.completed) return false;
      if (q && (t.title + " " + t.note).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    const allDone = p.total > 0 && p.done === p.total;

    let h = back + '<div class="page-head detail-head"><div><h1>' + esc(g.title) + "</h1>" +
      '<div class="detail-meta"><span>' + deadlineLine(g, st) + "</span></div>" +
      (g.description ? '<p class="desc">' + esc(g.description) + "</p>" : "") + "</div>" +
      (S.owner ? '<div class="actions"><button type="button" class="btn" data-action="edit-group" data-id="' + esc(g.id) + '">Edit group</button>' +
        '<button type="button" class="btn" data-action="delete-group" data-id="' + esc(g.id) + '">Delete group</button></div>' : "") + "</div>" +
      viewOnlyNote(S) +
      '<div class="panel">' + progressBlock(p, true) + "</div>";

    h += '<div class="page-head" style="margin-bottom:12px"><h2>Tasks</h2>' +
      (S.owner ? '<div class="actions">' +
        '<button type="button" class="btn small" data-action="add-task" data-id="' + esc(g.id) + '">Add task</button>' +
        '<button type="button" class="btn small" data-action="add-range" data-id="' + esc(g.id) + '">Add numbered range</button>' +
        (p.total ? '<button type="button" class="btn small" data-action="' + (allDone ? "uncomplete-all" : "complete-all") + '" data-id="' + esc(g.id) + '">' + (allDone ? "Mark all incomplete" : "Mark all complete") + "</button>" : "") +
        "</div>" : "") + "</div>";

    if (!all.length) {
      h += S.owner
        ? emptyState("No tasks in this group", "Add one task, or generate a numbered range such as 1 to 10.", '<button type="button" class="btn primary" data-action="add-range" data-id="' + esc(g.id) + '">Add numbered range</button>')
        : emptyState("No tasks yet", "The student has not added tasks to this group.");
      return h;
    }

    h += '<div class="toolbar"><input type="search" placeholder="Search tasks" aria-label="Search tasks" data-input="tq" data-keep="tq" value="' + esc(S.tq) + '">' +
      '<select aria-label="Filter tasks" data-select="tf" data-keep="tf">' + options(TASK_FILTERS, S.tf) + "</select></div>";
    if (!vis.length) {
      h += emptyState("No matching tasks", "Try a different search or filter.", '<button type="button" class="btn" data-action="clear-task-filters">Clear</button>');
    } else {
      h += '<p class="count-line">Showing ' + vis.length + " of " + all.length + "</p>" +
        '<ul class="tasks">' + vis.map(function (t) { return taskRow(S, t); }).join("") + "</ul>";
    }
    return h;
  }

  /* ---------- trash ---------- */
  function trashView(S, D) {
    const empty = !D.trashGroups.length && !D.trashTasks.length;
    let h = '<div class="page-head"><div><h1>Trash</h1><p class="meta sub">Deleted groups and tasks can be restored until you empty the trash.</p></div>' +
      (empty ? "" : '<div class="actions"><button type="button" class="btn" data-action="empty-trash">Empty trash</button></div>') + "</div>";
    if (empty) return h + emptyState("Trash is empty", "Deleted groups and tasks show up here.");
    if (D.trashGroups.length) {
      h += '<div class="section" style="margin-top:0"><h2>Groups</h2><ul class="list">' + D.trashGroups.map(function (g) {
        const n = S.tasks.filter(function (t) { return t.groupId === g.id && !t.deletedAt; }).length;
        return '<li><span class="grow"><strong>' + esc(g.title) + '</strong><br><span class="meta">' + plural(n, "task", "tasks") + "</span></span>" +
          '<span class="actions"><button type="button" class="btn small" data-action="restore-group" data-id="' + esc(g.id) + '">Restore</button>' +
          '<button type="button" class="btn small" data-action="purge-group" data-id="' + esc(g.id) + '">Delete forever</button></span></li>';
      }).join("") + "</ul></div>";
    }
    if (D.trashTasks.length) {
      h += '<div class="section"><h2>Tasks</h2><ul class="list">' + D.trashTasks.map(function (t) {
        const g = S.groups.find(function (x) { return x.id === t.groupId; });
        return '<li><span class="grow"><strong>' + esc(t.title) + '</strong><br><span class="meta">in ' + esc(g ? g.title : "a group") + "</span></span>" +
          '<span class="actions"><button type="button" class="btn small" data-action="restore-task" data-id="' + esc(t.id) + '">Restore</button>' +
          '<button type="button" class="btn small" data-action="purge-task" data-id="' + esc(t.id) + '">Delete forever</button></span></li>';
      }).join("") + "</ul></div>";
    }
    return h;
  }

  /* ---------- sharing ---------- */
  function shareView(S) {
    let h = '<div class="page-head"><div><h1>Sharing</h1><p class="meta sub">Let a teacher follow your progress.</p></div></div>';
    if (!S.shareLoaded) return h + '<p class="loading">Loading&hellip;</p>';
    h += "<p>Give the code below to your teacher. They create a <strong>Teacher</strong> account, open <strong>Students</strong> and enter it. " +
      "They can then see all your groups, tasks, deadlines and progress, but cannot change anything. You can remove their access at any time.</p>";
    const inv = S.invite;
    h += '<div class="panel">';
    if (inv) {
      h += '<p class="meta">Invitation code</p><div class="code" aria-label="Invitation code">' + esc(inv.code) + "</div>" +
        '<p class="meta">' + (inv.expiresAt ? "Expires " + esc(new Date(inv.expiresAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })) + ". " : "") + "Anyone with this code can join as a teacher, so only share it with your teacher.</p>" +
        '<div class="actions" style="margin-top:12px"><button type="button" class="btn primary" data-action="copy-invite">Copy code</button>' +
        '<button type="button" class="btn" data-action="new-invite">Make a new code</button>' +
        '<button type="button" class="btn" data-action="revoke-invite">Turn code off</button></div>';
    } else {
      h += '<p>There is no active code.</p><button type="button" class="btn primary" data-action="new-invite">Create invitation code</button>';
    }
    h += "</div>";
    if (S.mode === "local") {
      h += '<p class="note">Demo tip: open this page in a second browser tab, create a Teacher account there and enter this code. The tabs update each other. Real devices need Supabase.</p>';
    }
    h += '<div class="section"><h2>Teachers with access</h2>';
    h += S.members.length
      ? '<ul class="list">' + S.members.map(function (m) {
        return '<li><span class="grow"><strong>' + esc(m.name) + '</strong><br><span class="meta">' + esc(m.email) + "</span></span>" +
          '<button type="button" class="btn small" data-action="remove-member" data-id="' + esc(m.userId) + '" data-name="' + esc(m.name) + '">Remove access</button></li>';
      }).join("") + "</ul>"
      : '<p class="muted">No teacher has joined yet.</p>';
    return h + "</div>";
  }

  function studentsView(S) {
    let h = '<div class="page-head"><div><h1>Students</h1><p class="meta sub">Students whose work you can follow.</p></div></div>';
    h += '<div class="panel"><h2 style="margin-bottom:8px">Join with a code</h2><form data-form="join" novalidate>' +
      '<div class="field" style="max-width:320px"><label for="join-code">Invitation code</label><input id="join-code" name="code" type="text" placeholder="ABCD-EFGH" autocomplete="off" autocapitalize="characters" spellcheck="false" data-keep="join-code"><p class="field-error" data-error-for="code"></p></div>' +
      '<p class="form-error" role="alert" hidden></p><button class="btn primary" type="submit">Join</button></form></div>';
    h += '<div class="section"><h2>Connected students</h2>';
    h += S.workspaces.length
      ? '<ul class="list">' + S.workspaces.map(function (w) {
        return '<li><span class="grow"><strong>' + esc(w.ownerName) + '</strong><br><span class="meta">' + esc(w.ownerEmail) + "</span></span>" +
          '<span class="actions"><button type="button" class="btn small" data-action="open-ws" data-id="' + esc(w.id) + '">View work</button>' +
          '<button type="button" class="btn small" data-action="leave-ws" data-id="' + esc(w.id) + '" data-name="' + esc(w.ownerName) + '">Leave</button></span></li>';
      }).join("") + "</ul>"
      : '<p class="muted">You have not joined any student yet.</p>';
    return h + "</div>";
  }

  /* ---------- account ---------- */
  function accountView(S) {
    let h = '<div class="page-head"><h1>Account</h1></div><div class="panel"><dl class="kv">' +
      "<dt>Name</dt><dd>" + esc(S.user.name) + "</dd><dt>Email</dt><dd>" + esc(S.user.email) + "</dd>" +
      "<dt>Role</dt><dd>" + (S.user.role === "teacher" ? "Teacher" : "Student") + "</dd>" +
      "<dt>Storage</dt><dd>" + (S.mode === "local" ? "This browser only (demo mode, not synced)" : "Supabase (synced across devices)") + "</dd></dl></div>" +
      '<div class="actions"><button type="button" class="btn" data-action="edit-name">Change name</button>' +
      (S.caps.changePassword ? '<button type="button" class="btn" data-action="change-password">Change password</button>' : "") +
      '<button type="button" class="btn primary" data-action="sign-out">Sign out</button></div>';
    if (S.mode === "local") {
      h += '<div class="section"><h2>Demo data</h2><p class="muted">Demo accounts and work live only in this browser. Clearing them cannot be undone.</p>' +
        '<button type="button" class="btn" data-action="reset-demo">Erase all demo data</button></div>';
    }
    return h;
  }

  /* ---------- page router ---------- */
  function fatalView(msg) {
    return '<main id="main" class="auth"><h1>Coursework can\u2019t start</h1><p class="sub"></p><p class="form-error" role="alert">' + esc(msg) + "</p>" +
      '<button type="button" class="btn" onclick="location.reload()">Try again</button></main>';
  }

  function page(S) {
    if (S.fatal) return fatalView(S.fatal);
    if (!S.ready) return '<p class="loading">Loading\u2026</p>';
    if (!S.user) return authView(S);
    if (S.loading) return shell(S, '<p class="loading">Loading your work\u2026</p>');
    if (S.loadError) {
      return shell(S, '<div class="empty"><h2>Couldn\u2019t load your work</h2><p>' + esc(S.loadError) + '</p><button type="button" class="btn primary" data-action="retry">Try again</button></div>');
    }
    const D = derive(S);
    let inner;
    switch (S.route.name) {
      case "group": inner = groupView(S, D); break;
      case "trash": inner = trashView(S, D); break;
      case "share": inner = shareView(S); break;
      case "students": inner = studentsView(S); break;
      case "account": inner = accountView(S); break;
      default: inner = homeView(S, D);
    }
    return shell(S, inner);
  }

  function title(S) {
    if (!S.user) return "Coursework";
    const names = { home: "Work", group: "Group", trash: "Trash", share: "Sharing", students: "Students", account: "Account" };
    return (names[S.route.name] || "Work") + " \u00b7 Coursework";
  }

  root.Views = { page: page, title: title, derive: derive, visibleGroups: visibleGroups };
})(window);
