// Tests for the shared helpers and the local demo data layer (no browser needed).
// Run: node --test local.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const U = require("../js/util.js");
const { createLocalData } = require("../js/data/local.js");

function memStore() {
  const m = {};
  return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: (k) => { delete m[k]; } };
}
// One shared "localStorage" (the database) but one session store per "tab".
function makeTab(storage) { return createLocalData({ storage, session: memStore(), channel: null }); }
async function setup() {
  const storage = memStore();
  const student = makeTab(storage), teacher = makeTab(storage), other = makeTab(storage);
  await student.init(); await teacher.init(); await other.init();
  await student.signUp({ name: "Alice", email: "a@x.com", password: "password123", role: "student" });
  await teacher.signUp({ name: "Tess", email: "t@x.com", password: "password123", role: "teacher" });
  await other.signUp({ name: "Bob", email: "b@x.com", password: "password123", role: "student" });
  const ws = (await student.listWorkspaces())[0];
  return { student, teacher, other, ws };
}

test("range generation names tasks 'Title N' and handles reversed input", () => {
  const r = U.generateRange("Ancient History Lecture", 1, 13);
  assert.equal(r.length, 13);
  assert.equal(r[0].title, "Ancient History Lecture 1");
  assert.equal(r[12].title, "Ancient History Lecture 13");
  assert.equal(U.generateRange("X", 5, 3).map((t) => t.number).join(), "3,4,5");
});

test("range validation", () => {
  assert.ok(U.validateRange("", 1, 3).title);
  assert.ok(U.validateRange("T", "a", 3).start);
  assert.ok(U.validateRange("T", 1.5, 3).start);
  assert.ok(U.validateRange("T", 1, 600).end);
  assert.deepEqual(U.validateRange("T", 1, 13), {});
});

test("progress and status", () => {
  const p = U.progress([{ completed: true }, { completed: false }, { completed: true }]);
  assert.equal(p.done, 2); assert.equal(p.pct, 67);
  assert.equal(U.progress([]).pct, 0);
  const past = { deadline: "2000-01-01" };
  assert.equal(U.groupStatus(past, [{ completed: false }]).key, "overdue");
  assert.equal(U.groupStatus(past, [{ completed: true }]).key, "complete");
  assert.equal(U.groupStatus({ deadline: null }, [{ completed: false }]).key, "pending");
});

test("invite code normalisation", () => {
  assert.equal(U.normalizeCode("abcd efgh"), "ABCD-EFGH");
  assert.match(U.generateCode(), /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
});

test("student creates a group with a numbered range, ticks tasks, edits and deletes", async () => {
  const { student, ws } = await setup();
  const g = await student.createGroup(ws.id, { title: "Ancient History Lecture", deadline: "2099-01-01", range: { start: 1, end: 13 } });
  let d = await student.loadWorkspaceData(ws.id);
  assert.equal(d.tasks.length, 13);
  const t5 = d.tasks.find((t) => t.number === 5);
  await student.setTaskCompleted(t5.id, true);
  d = await student.loadWorkspaceData(ws.id);
  assert.equal(U.progress(d.tasks).done, 1);
  await student.updateGroup(g.id, { title: "Modern History Lecture" }, { renameTasks: true });
  d = await student.loadWorkspaceData(ws.id);
  assert.ok(d.tasks.every((t) => t.title.startsWith("Modern History Lecture ")));
  await student.addTasksRange(g.id, { prefix: "Modern History Lecture", start: 10, end: 15 });
  d = await student.loadWorkspaceData(ws.id);
  assert.equal(d.tasks.length, 15, "only 14 and 15 are new");
  await student.deleteGroup(g.id);
  d = await student.loadWorkspaceData(ws.id);
  assert.ok(d.groups[0].deletedAt);
  await student.restoreGroup(g.id);
  d = await student.loadWorkspaceData(ws.id);
  assert.equal(d.groups[0].deletedAt, null);
  await assert.rejects(student.createGroup(ws.id, { title: "  " }), /title/i);
  await assert.rejects(student.createGroup(ws.id, { title: "Big", range: { start: 1, end: 501 } }), /at most/);
});

test("teacher joins with a code and is read-only; other students are isolated", async () => {
  const { student, teacher, other, ws } = await setup();
  const g = await student.createGroup(ws.id, { title: "Essay", range: { start: 1, end: 3 } });
  await assert.rejects(teacher.joinWorkspace("AAAA-BBBB"), /invalid or has expired/);
  await assert.rejects(student.joinWorkspace("AAAA-BBBB"), /teacher/i);
  const inv = await student.rotateInvite(ws.id);
  const joined = await teacher.joinWorkspace(inv.code.toLowerCase());
  assert.equal(joined.id, ws.id);
  const d = await teacher.loadWorkspaceData(ws.id);
  assert.equal(d.tasks.length, 3);
  await assert.rejects(teacher.setTaskCompleted(d.tasks[0].id, true), /Only the student/);
  await assert.rejects(teacher.updateGroup(g.id, { title: "x" }), /Only the student/);
  await assert.rejects(teacher.deleteGroup(g.id), /Only the student/);
  await assert.rejects(teacher.createGroup(ws.id, { title: "nope" }), /Only the student/);
  await assert.rejects(teacher.rotateInvite(ws.id), /Only the student/);
  await assert.rejects(other.loadWorkspaceData(ws.id), /access/);
  await assert.rejects(other.setTaskCompleted(d.tasks[0].id, true), /no longer exists/);
  assert.equal((await student.listMembers(ws.id)).length, 1);
  await student.removeMember(ws.id, (await student.listMembers(ws.id))[0].userId);
  await assert.rejects(teacher.loadWorkspaceData(ws.id), /access/);
});

test("expired and revoked codes are rejected, repeated failures are throttled", async () => {
  const { student, teacher, ws } = await setup();
  const inv = await student.rotateInvite(ws.id);
  await student.revokeInvite(ws.id);
  await assert.rejects(teacher.joinWorkspace(inv.code), /invalid or has expired/);
  let last = "";
  for (let i = 0; i < 12; i++) { try { await teacher.joinWorkspace("ZZZZ-" + (1000 + i)); } catch (e) { last = e.message; } }
  assert.match(last, /Too many attempts/);
});

test("each tab keeps its own signed-in user", async () => {
  const storage = memStore();
  const a = makeTab(storage), b = makeTab(storage);
  await a.init(); await b.init();
  await a.signUp({ name: "A", email: "a@x.com", password: "password123", role: "student" });
  await b.signUp({ name: "B", email: "b@x.com", password: "password123", role: "teacher" });
  assert.equal((await a.getUser()).name, "A");
  assert.equal((await b.getUser()).name, "B");
  await b.signOut();
  assert.equal(await b.getUser(), null, "signing out must not adopt another tab's session");
  assert.equal((await a.getUser()).name, "A");
});
