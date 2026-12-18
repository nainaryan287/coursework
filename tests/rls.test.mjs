import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import fs from "node:fs";

const schema = fs.readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8");
const db = new PGlite({ extensions: { pgcrypto } });

// ---- minimal Supabase stand-in ----
await db.exec(`
  create schema if not exists extensions;
  create extension if not exists pgcrypto with schema extensions;
  create role anon nologin;
  create role authenticated nologin;
  create schema auth;
  create table auth.users (
    id uuid primary key default gen_random_uuid(),
    email text,
    raw_user_meta_data jsonb not null default '{}'::jsonb
  );
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema public, auth, extensions to anon, authenticated;
  create publication supabase_realtime;
`);

await db.exec(schema);
// run twice: the script must be re-runnable
await db.exec(schema);
console.log("schema applied twice OK");

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log("  ok   " + name); }
  else { fail++; console.log("  FAIL " + name + (extra ? "  -> " + extra : "")); }
}

async function as(userId, sql, params) {
  await db.exec("reset role");
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId || ""]);
  await db.exec(userId ? "set role authenticated" : "set role anon");
  try { return { rows: (await db.query(sql, params)).rows }; }
  catch (e) { return { error: e.message }; }
  finally { await db.exec("reset role"); }
}
const su = async (sql, p) => (await db.query(sql, p)).rows;

// ---- users (inserted as the auth system would) ----
const mk = async (email, name, role) => (await su(
  "insert into auth.users (email, raw_user_meta_data) values ($1, $2::jsonb) returning id",
  [email, JSON.stringify({ full_name: name, role })]))[0].id;
const A = await mk("a@x.com", "Alice", "student");
const B = await mk("b@x.com", "Bob", "student");
const T = await mk("t@x.com", "Tess", "teacher");
const T2 = await mk("t2@x.com", "Tom", "teacher");
const WEIRD = await mk("w@x.com", "Weird", "admin"); // invalid role must be coerced

console.log("\n[signup trigger]");
ok((await su("select count(*)::int n from profiles"))[0].n === 5, "profiles created for all users");
ok((await su("select role from profiles where id=$1", [WEIRD]))[0].role === "student", "unknown role coerced to student");
ok((await su("select count(*)::int n from workspaces"))[0].n === 3, "workspaces only for students (A, B, WEIRD)");
const wsA = (await su("select id from workspaces where owner_id=$1", [A]))[0].id;
const wsB = (await su("select id from workspaces where owner_id=$1", [B]))[0].id;

console.log("\n[student writes]");
let r = await as(A, "select create_group_with_range($1,'Ancient History Lecture','Notes','2027-01-20',1,13) as id", [wsA]);
ok(r.rows && r.rows[0].id, "A creates group with range", r.error);
const gA = r.rows[0].id;
r = await as(A, "select count(*)::int n, min(number) mn, max(number) mx, min(title) t from tasks where group_id=$1", [gA]);
ok(r.rows[0].n === 13 && r.rows[0].mn === 1 && r.rows[0].mx === 13, "13 tasks numbered 1..13", JSON.stringify(r));
r = await as(A, "select title from tasks where group_id=$1 and number=7", [gA]);
ok(r.rows[0].title === "Ancient History Lecture 7", "task name is 'Title N'");
r = await as(A, "select create_group_with_range($1,'Empty',null,null,null,null) as id", [wsA]);
ok(r.rows && r.rows[0].id, "group without range works", r.error);
r = await as(A, "select create_group_with_range($1,'Too big','',null,1,501)", [wsA]);
ok(r.error && /at most 500/.test(r.error), "range over 500 rejected", r.error);
r = await as(A, "select create_group_with_range($1,'   ','',null,1,2)", [wsA]);
ok(!!r.error, "blank title rejected");

r = await as(A, "update tasks set completed=true where group_id=$1 and number<=5 returning completed_at", [gA]);
ok(r.rows.length === 5 && r.rows.every(x => x.completed_at), "completing sets completed_at");
r = await as(A, "update tasks set completed=false where group_id=$1 and number=1 returning completed_at", [gA]);
ok(r.rows[0].completed_at === null, "un-completing clears completed_at");

r = await as(A, "insert into tasks (group_id, number, title) values ($1, 14, 'Manual') returning workspace_id", [gA]);
ok(r.rows && r.rows[0].workspace_id === wsA, "manual task gets workspace_id from group", r.error);
r = await as(A, "update tasks set group_id=$1 where group_id=$2 and number=2 returning group_id", [gA, gA]);
r = await as(A, "select add_task_range($1,'Ancient History Lecture',10,16) as n", [gA]);
ok(r.rows && r.rows[0].n === 2, "add_task_range skips existing numbers (10-14 exist; adds 15 and 16)", JSON.stringify(r));

console.log("\n[isolation between students]");
r = await as(B, "select count(*)::int n from groups");
ok(r.rows[0].n === 0, "B sees no groups of A");
r = await as(B, "select count(*)::int n from tasks");
ok(r.rows[0].n === 0, "B sees no tasks of A");
r = await as(B, "select count(*)::int n from workspaces where id=$1", [wsA]);
ok(r.rows[0].n === 0, "B cannot see A's workspace");
r = await as(B, "insert into groups (workspace_id,title) values ($1,'hack')", [wsA]);
ok(!!r.error, "B cannot insert group into A's workspace", r.error);
r = await as(B, "select create_group_with_range($1,'hack','',null,1,3)", [wsA]);
ok(!!r.error, "B cannot create via RPC in A's workspace", r.error);
r = await as(B, "update groups set title='hacked' where id=$1 returning id", [gA]);
ok(r.rows && r.rows.length === 0, "B update of A's group affects 0 rows");
r = await as(B, "delete from tasks where group_id=$1 returning id", [gA]);
ok(r.rows && r.rows.length === 0, "B delete of A's tasks affects 0 rows");
r = await as(B, "select update_group($1,'x','',null,false)", [gA]);
ok(!!r.error, "B cannot update_group on A's group", r.error);
r = await as(B, "select rotate_invite($1)", [wsA]);
ok(!!r.error, "B cannot rotate A's invite", r.error);
r = await as(B, "select count(*)::int n from profiles");
ok(r.rows[0].n === 1, "B sees only own profile", JSON.stringify(r));

console.log("\n[anon]");
r = await as(null, "select * from groups");
ok(!!r.error, "anon cannot read groups", r.error);
r = await as(null, "select * from profiles");
ok(!!r.error, "anon cannot read profiles", r.error);
r = await as(null, "select join_workspace('AAAA-BBBB')");
ok(!!r.error, "anon cannot call join_workspace", r.error);

console.log("\n[profiles]");
r = await as(A, "update profiles set role='teacher' where id=$1", [A]);
ok(!!r.error, "user cannot change own role", r.error);
r = await as(A, "update profiles set full_name='Alice Z' where id=$1 returning full_name", [A]);
ok(r.rows && r.rows[0].full_name === "Alice Z", "user can change own name", r.error);
r = await as(A, "update profiles set full_name='Hacked' where id=$1 returning id", [B]);
ok(r.rows && r.rows.length === 0, "user cannot change another's name");
r = await as(A, "insert into profiles (id,email,full_name,role) values (gen_random_uuid(),'z','z','teacher')");
ok(!!r.error, "client cannot insert profiles", r.error);
r = await as(A, "insert into workspaces (owner_id,name) values ($1,'extra')", [A]);
ok(!!r.error, "client cannot insert workspaces", r.error);

console.log("\n[invites and joining]");
r = await as(T, "select count(*)::int n from groups");
ok(r.rows[0].n === 0, "teacher sees nothing before joining");
r = await as(T, "select join_workspace('WRONG-CODE') as j");
ok(r.rows[0].j.ok === false, "wrong code rejected");
r = await as(B, "select join_workspace('ABCD-EFGH') as j");
ok(r.rows[0].j.ok === false && /teacher/i.test(r.rows[0].j.error), "student cannot join");
r = await as(B, "select count(*)::int n from workspace_members");
ok(r.rows[0].n === 0, "no membership row for student");

r = await as(A, "select rotate_invite($1) as code", [wsA]);
ok(r.rows && /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(r.rows[0].code), "rotate_invite returns a well-formed code", JSON.stringify(r));
const code1 = r.rows[0].code;
r = await as(A, "select rotate_invite($1) as code", [wsA]);
const code2 = r.rows[0].code;
ok(code1 !== code2, "rotating yields a new code");
r = await as(T, "select join_workspace($1) as j", [code1]);
ok(r.rows[0].j.ok === false, "old code no longer works");
r = await as(T, "select count(*)::int n from workspace_invites");
ok(r.rows[0].n === 0, "teacher cannot read invites table");
r = await as(B, "select count(*)::int n from workspace_invites");
ok(r.rows[0].n === 0, "other student cannot read invites table");
r = await as(A, "select count(*)::int n from workspace_invites");
ok(r.rows[0].n === 1, "owner can read own invite");

r = await as(T, "select join_workspace($1) as j", [code2.toLowerCase().replace("-", " ")]);
ok(r.rows[0].j.ok === true && r.rows[0].j.workspace_id === wsA, "teacher joins with lower-case, no dash", JSON.stringify(r));
r = await as(T, "select join_workspace($1) as j", [code2]);
ok(r.rows[0].j.ok === true, "joining twice is harmless");
ok((await su("select count(*)::int n from workspace_members where user_id=$1", [T]))[0].n === 1, "one membership row");

console.log("\n[teacher read-only access]");
r = await as(T, "select count(*)::int n from groups where workspace_id=$1", [wsA]);
ok(r.rows[0].n === 2, "teacher sees A's groups", JSON.stringify(r));
r = await as(T, "select count(*)::int n from tasks where workspace_id=$1", [wsA]);
ok(r.rows[0].n === 16, "teacher sees A's tasks (13 + manual + 2 added)", JSON.stringify(r));
r = await as(T, "select count(*)::int n from groups where workspace_id=$1", [wsB]);
ok(r.rows[0].n === 0, "teacher cannot see B's work");
r = await as(T, "update tasks set completed=true where group_id=$1 returning id", [gA]);
ok(r.rows && r.rows.length === 0, "teacher cannot tick tasks (0 rows)");
r = await as(T, "update groups set title='x' where id=$1 returning id", [gA]);
ok(r.rows && r.rows.length === 0, "teacher cannot edit groups (0 rows)");
r = await as(T, "delete from groups where id=$1 returning id", [gA]);
ok(r.rows && r.rows.length === 0, "teacher cannot delete groups (0 rows)");
r = await as(T, "insert into tasks (group_id, title) values ($1,'x')", [gA]);
ok(!!r.error, "teacher cannot add tasks", r.error);
r = await as(T, "insert into groups (workspace_id, title) values ($1,'x')", [wsA]);
ok(!!r.error, "teacher cannot add groups", r.error);
r = await as(T, "select create_group_with_range($1,'x','',null,1,2)", [wsA]);
ok(!!r.error, "teacher cannot create via RPC", r.error);
r = await as(T, "select add_task_range($1,'x',1,2)", [gA]);
ok(!!r.error, "teacher cannot add_task_range", r.error);
r = await as(T, "select reorder_groups($1, array[$2]::uuid[])", [wsA, gA]);
ok(!!r.error, "teacher cannot reorder", r.error);
r = await as(T, "select empty_trash($1)", [wsA]);
ok(!!r.error, "teacher cannot empty trash", r.error);
r = await as(T, "select rotate_invite($1)", [wsA]);
ok(!!r.error, "teacher cannot rotate invite", r.error);
r = await as(T, "insert into workspace_members (workspace_id,user_id) values ($1,$2)", [wsB, T]);
ok(!!r.error, "teacher cannot add themselves to another workspace", r.error);
r = await as(T, "select full_name from profiles order by full_name");
ok(r.rows.map(x => x.full_name).join() === "Alice Z,Tess", "teacher sees own + joined student's profile only", JSON.stringify(r));
r = await as(A, "select full_name from profiles order by full_name");
ok(r.rows.map(x => x.full_name).join() === "Alice Z,Tess", "student sees own + joined teacher's profile only", JSON.stringify(r));
r = await as(T2, "select count(*)::int n from groups");
ok(r.rows[0].n === 0, "a different teacher sees nothing");
r = await as(T2, "select count(*)::int n from profiles");
ok(r.rows[0].n === 1, "a different teacher sees only own profile");

console.log("\n[expiry and rate limiting]");
await su("update workspace_invites set expires_at = now() - interval '1 minute' where workspace_id=$1", [wsA]);
r = await as(T2, "select join_workspace($1) as j", [code2]);
ok(r.rows[0].j.ok === false, "expired code rejected");
await su("delete from invite_attempts");
let lastErr = "";
for (let i = 0; i < 12; i++) {
  r = await as(T2, "select join_workspace($1) as j", ["BAD" + i + "-ZZZZ"]);
  lastErr = r.rows[0].j.error;
}
ok(/Too many attempts/.test(lastErr), "11th+ failure is throttled", lastErr);
r = await as(A, "select rotate_invite($1) as code", [wsA]);
r = await as(T2, "select join_workspace($1) as j", [r.rows[0].code]);
ok(r.rows[0].j.ok === false && /Too many/.test(r.rows[0].j.error), "throttled teacher cannot join even with a valid code");
ok((await su("select count(*)::int n from invite_attempts where user_id=$1", [T2]))[0].n >= 10, "failed attempts were persisted (not rolled back)");
await su("delete from invite_attempts");

console.log("\n[owner management]");
r = await as(A, "select update_group($1,'Modern History Lecture','new desc','2027-02-01',true)", [gA]);
ok(!r.error, "update_group runs", r.error);
r = await as(A, "select title from tasks where group_id=$1 and number=3", [gA]);
ok(r.rows[0].title === "Modern History Lecture 3", "tasks renamed with group", JSON.stringify(r));
r = await as(A, "select title from tasks where group_id=$1 and number=14", [gA]);
ok(r.rows[0].title === "Manual", "custom-named task untouched by rename");
r = await as(A, "select title from groups where id=$1", [gA]);
ok(r.rows[0].title === "Modern History Lecture", "group title updated");
r = await as(A, "select update_group($1,'Modern History Lecture','x',null,false)", [gA]);
r = await as(A, "select deadline from groups where id=$1", [gA]);
ok(r.rows[0].deadline === null, "deadline can be cleared");

const g2 = (await as(A, "select id from groups where title='Empty'")).rows[0].id;
r = await as(A, "select reorder_groups($1, array[$2,$3]::uuid[])", [wsA, g2, gA]);
r = await as(A, "select title from groups where workspace_id=$1 order by position", [wsA]);
ok(r.rows[0].title === "Empty", "reorder_groups sets positions", JSON.stringify(r));

r = await as(A, "update groups set deleted_at=now() where id=$1 returning id", [g2]);
ok(r.rows.length === 1, "soft delete group");
r = await as(T, "select count(*)::int n from groups where deleted_at is not null");
ok(r.rows[0].n === 1, "teacher still receives soft-deleted row (client hides it; needed for live updates)");
r = await as(A, "update tasks set deleted_at=now() where group_id=$1 and number=1 returning id", [gA]);
r = await as(A, "select empty_trash($1)", [wsA]);
ok(!r.error, "empty_trash runs", r.error);
r = await as(A, "select (select count(*) from groups where deleted_at is not null)::int g, (select count(*) from tasks where deleted_at is not null)::int t, (select count(*) from groups)::int total");
ok(r.rows[0].g === 0 && r.rows[0].t === 0 && r.rows[0].total === 1, "trash emptied; others remain", JSON.stringify(r));
ok((await su("select count(*)::int n from tasks where group_id=$1", [g2]))[0].n === 0, "no orphan tasks");

r = await as(A, "delete from groups where id=$1 returning id", [gA]);
ok(r.rows.length === 1, "owner can hard delete group");
ok((await su("select count(*)::int n from tasks where group_id=$1", [gA]))[0].n === 0, "tasks cascade on group delete");

console.log("\n[removing access]");
r = await as(A, "select create_group_with_range($1,'Again','',null,1,3) as id", [wsA]);
r = await as(T, "select count(*)::int n from groups");
ok(r.rows[0].n >= 1, "teacher still has access");
r = await as(A, "delete from workspace_members where user_id=$1 returning user_id", [T]);
ok(r.rows.length === 1, "owner removes teacher");
r = await as(T, "select count(*)::int n from groups");
ok(r.rows[0].n === 0, "teacher loses access immediately");
r = await as(T, "select count(*)::int n from profiles");
ok(r.rows[0].n === 1, "teacher no longer sees student's profile");

// teacher leaves by themselves
const code3 = (await as(A, "select rotate_invite($1) as code", [wsA])).rows[0].code;
await as(T, "select join_workspace($1)", [code3]);
r = await as(T, "delete from workspace_members where user_id=$1 returning user_id", [T]);
ok(r.rows.length === 1, "teacher can leave a workspace");
r = await as(T, "insert into workspace_members (workspace_id,user_id) values ($1,$2)", [wsA, T]);
ok(!!r.error, "teacher cannot re-add self without a code", r.error);
r = await as(B, "delete from workspace_members where workspace_id=$1 returning user_id", [wsA]);
ok(r.rows.length === 0, "other student cannot remove members");

console.log("\n[constraints]");
r = await as(A, "update groups set title=repeat('x',121) where workspace_id=$1 returning id", [wsA]);
ok(!!r.error, "title >120 rejected", r.error);
r = await as(A, "insert into tasks (group_id, number, title) values ((select id from groups where workspace_id=$1 limit 1), -1, 'neg')", [wsA]);
ok(!!r.error, "negative number rejected", r.error);

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
