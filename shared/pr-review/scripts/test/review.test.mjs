import "./hermetic.mjs";
import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { composeGuidance, review } from "../lib/review.mjs";
import { ChildFailed } from "../lib/child.mjs";
import { decide as realDecide } from "../lib/decider.mjs";
import { answer, openQuestions, pendingAnswers } from "../lib/questions.mjs";
import { stateRoot, prState, readSummaryMarker, savePrState } from "../lib/state.mjs";
import { fingerprint, findingKey, learnKey, settledKey as keyOf } from "../lib/convergence.mjs";
import { learn, noMarkup } from "../lib/learnings.mjs";
import * as github from "../lib/github.mjs";
import { queueCoreQuestion, saveCorePaths } from "../lib/setup.mjs";
import { sastClusters } from "../lib/sast.mjs";
// The verdict counts of a review body, read the way pr-land reads them.
const counts = (body) => { const { must, questions, gaps } = readSummaryMarker(body) ?? {}; return { must, questions, gaps }; };

const here = dirname(fileURLToPath(import.meta.url));
const ghBin = join(mkdtempSync(join(tmpdir(), "ghbin-")), "gh");
writeFileSync(ghBin, `#!/bin/sh\nexec node "${join(here, "gh-stub.mjs")}" "$@"\n`);
chmodSync(ghBin, 0o755);
process.env.GH_BIN = ghBin;
// The hygiene child runs through the real runChild and the fake adapter.
const hygOut = join(mkdtempSync(join(tmpdir(), "hyg-")), "out.json");
writeFileSync(hygOut, '{"findings": []}');
process.env.PR_REVIEW_FAKE = hygOut;

const REPO = "o/r", N = 5, ME = "marmos91";
const S0 = "claude:opus", S1 = "auto:cubbit/mimir", S2 = "auto:cubbit/mimir-slim";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = (dir, files, msg) => {
  for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), text); }
  git(dir, "add", "-A"); git(dir, "commit", "-qm", msg);
  return git(dir, "rev-parse", "HEAD");
};

// origin (bare) with main = base and refs/pull/5/head = head; repoDir is a clone that also names the GitHub remote.
function fixture(baseFiles = {}) {
  const root = mkdtempSync(join(tmpdir(), "prr-review-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  process.env.XDG_CONFIG_HOME = join(root, "config");
  const origin = join(root, "origin.git"), seed = join(root, "seed"), repoDir = join(root, "repo");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main", seed);
  const base = commit(seed, { "a.js": "const a = 1;\n", ...baseFiles }, "base");
  git(seed, "push", "-q", origin, "main");
  git(seed, "checkout", "-qb", "feat");
  const head = commit(seed, { "a.js": "const a = 2;\nconst b = 3;\nconst c = 4;\nconst d = 5;\n" }, "feat: change a");
  git(seed, "push", "-q", origin, "HEAD:refs/pull/5/head");
  git(root, "clone", "-q", origin, repoDir);
  git(repoDir, "remote", "add", "gh", "https://github.com/o/r.git");
  const stubDir = join(root, "stub");
  mkdirSync(stubDir);
  process.env.GH_STUB_DIR = stubDir;
  return { root, seed, origin, repoDir, base, head, stubDir, state: stateRoot(REPO) };
}

const threadsRoute = (nodes = []) => ({ stdout: { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } } });

function routes(fx, { head = fx.head, body = "Changes a.", threads = [], pending = null, postExit = 0, reviews = [], reviewComments = [], posted = [] } = {}) {
  const r = {
    "api user": { stdout: { login: ME } },
    "pr view 5 -R o/r --json id,headRefOid,baseRefName,baseRefOid,author,isDraft,body,title,closingIssuesReferences,headRefName": {
      stdout: { id: "PR_1", headRefOid: head, baseRefName: "main", author: { login: "alice" }, isDraft: false, body, title: "feat: change a", closingIssuesReferences: [] },
    },
    "api repos/o/r/pulls/5": { stdout: { author_association: "CONTRIBUTOR" } },
    // frame trusts by repo permission: alice (the PR author) reads, bob and carol write, mallory has none.
    ...Object.fromEntries([["alice", "read"], ["bob", "write"], ["carol", "write"], ["mallory", "none"]].map(([l, p]) => [`api repos/o/r/collaborators/${l}/permission`, { stdout: { permission: p } }])),
    // markerKeys reads these three lists (REST, fully paged); frame reads reviews and issue comments too.
    "api --paginate --slurp repos/o/r/pulls/5/reviews": { stdout: [reviews] },
    "api --paginate --slurp repos/o/r/pulls/5/comments": { stdout: [reviewComments] },
    "api --paginate --slurp repos/o/r/issues/5/comments": { stdout: [[]] },
    "graphql Threads": threadsRoute(threads),
    "pr view 5 -R o/r --json headRefOid,updatedAt": { stdout: { headRefOid: head, updatedAt: "2026-11-11T00:00:00Z" } },
    "pr checks 5 -R o/r --json name,state,link,bucket,startedAt": { stderr: "no checks reported on the 'feat' branch", exit: 1 },
    "graphql PendingReview": { stdout: { data: { repository: { pullRequest: { reviews: { nodes: pending ? [pending] : [] } } } } } },
    "graphql PostReview": postExit ? { stderr: "boom", exit: postExit } : { stdout: { data: { addPullRequestReview: { pullRequestReview: { id: "PRR_1", url: "https://github.com/o/r/pull/5#pullrequestreview-1", comments: { nodes: posted } } } } } },
    "graphql EditReview": { stdout: { data: { updatePullRequestReview: { pullRequestReview: { id: "PRR_1" } } } } },
    "api -X POST repos/o/r/pulls/5/comments/11/replies --input -": { stdout: {} },
    "api -X PATCH repos/o/r/pulls/comments/12 --input -": { stdout: {} },
    "api -X PATCH repos/o/r/pulls/comments/13 --input -": { stdout: {} },
    ...Object.fromEntries([fx.head, head].map((sha) => [`api -X POST repos/o/r/statuses/${sha} --input -`, { stdout: {} }])),
    "graphql ResolveThread": { stdout: { data: { resolveReviewThread: { thread: { id: "T1", isResolved: true } } } } },
  };
  writeFileSync(join(fx.stubDir, "routes.json"), JSON.stringify(r));
}

const mutations = (fx) => (existsSync(join(fx.stubDir, "mutations.jsonl")) ? readFileSync(join(fx.stubDir, "mutations.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const posts = (fx) => mutations(fx).filter((m) => m.key === "graphql PostReview").map((m) => m.input.variables.input);

const statuses = (fx) => mutations(fx).filter((m) => m.key.startsWith("api -X POST repos/o/r/statuses/")).map((m) => ({ sha: m.argv[3].split("/").pop(), ...m.input }));

const F = (over = {}) => ({ lens: "correctness", severity: "must", file: "a.js", line: 2, title: "Off by one", case: "b = 3 -> wrong total", evidence: "trace", fix: "use 2", ...over });
// the settled list keys a finding by fingerprint and its code anchor: the trimmed text of its line at the head
const HEAD_LINES = ["const a = 2;", "const b = 3;", "const c = 4;", "const d = 5;"];
const settledKey = (over) => keyOf(fingerprint(F(over)), F(over).line, HEAD_LINES[F(over).line - 1] ?? "");
const OFF = { file: "b.js", line: 1 }; // an unchanged file of the base: off the diff, inside the file
const OFF_FILES = { "b.js": "const b = open();\n" };
const C = (id, over = {}) => ({ ...F(), id, found: [S0, S1], ...over });
const keep = (id) => ({ id, vote: "keep", counter_case: "" });
const drop = (id) => ({ id, vote: "drop", counter_case: "the guard at a.js:1 stops it" });

// Answers by child file name (all~0, merge, v~2, compose); "all" answers every round-1 child. A function answer gets the options.
function fakeRun(answers) {
  const calls = [];
  const run = async (o) => {
    const k = basename(o.outFile, ".json");
    calls.push({ k, ...o, prompt: readFileSync(o.promptFile, "utf8") });
    let a = answers[k] ?? answers[k.split("~")[0]];
    if (typeof a === "function") a = await a(o);
    if (a instanceof Error) throw a;
    if (a === undefined) throw new Error(`fakeRun: no answer for ${k}`);
    return structuredClone(a);
  };
  run.calls = calls;
  return run;
}

const happy = (over = {}) => ({
  all: { findings: [F()] }, merge: [C("c1")], "v~2": [keep("c1")],
  compose: { body: "Changes a. One must item.", comments: [{ id: "c1", body: "**must:** off by one" }] }, ...over,
});

async function go(fx, answers, over = {}) {
  const run = fakeRun(answers);
  const decide = over.decide ?? (async () => ({ decision: "unsure", raw: null }));
  const r = await review({ repo: REPO, n: N, repoDir: fx.repoDir, runChild: run, decide, routerUp: true, ...over });
  return { r, run };
}

test("happy path posts one review with inline comments and the marker", async () => {
  const fx = fixture(); routes(fx);
  const { r, run } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx);
  assert.equal(p.length, 1);
  assert.equal(p[0].commitOID, fx.head);
  assert.equal(p[0].event, "REQUEST_CHANGES");
  assert.match(p[0].body, /^\*\*Blocks: 1 must\.\*\*\n\nWhat was checked: light depth, no checks run\.\n\nChanges a\. One must item\.\n\n<!-- pr-review [^\n]+ -->$/);
  assert.deepEqual(counts(p[0].body), { must: 1, questions: 0, gaps: 0 });
  assert.equal(p[0].threads.length, 1);
  assert.deepEqual([p[0].threads[0].path, p[0].threads[0].line, p[0].threads[0].side], ["a.js", 2, "RIGHT"]);
  assert.match(p[0].threads[0].body, new RegExp(`^\\*\\*must:\\*\\* off by one\n\n<!-- pr-review run=.* key=[0-9a-f]{40} learn=${learnKey(F())} fp=${fingerprint(F())} -->$`));
  // round 2 only for the seat that did not find c1
  assert.deepEqual(run.calls.map((c) => c.k).sort(), ["all~0", "all~1", "all~2", "compose", "merge", "v~2"]);
  const st = prState(fx.state, N);
  assert.equal(st.reviews, 1);
  assert.equal(st.lastReviewedSha, fx.head);
  assert.ok(st.settled.includes(settledKey()));
  assert.equal(existsSync(join(r.runDir, "post.done")), true);
});

test("noMarkup: an escaped backtick is a literal; a span never crosses a newline; only a fence at line start is code", () => {
  assert.equal(noMarkup("hide \\`<img>\\` and <b>x</b>"), "hide \\`&lt;img&gt;\\` and &lt;b&gt;x&lt;/b&gt;");
  assert.equal(noMarkup("span `a\n<img src=x>` out"), "span `a\n&lt;img src=x&gt;` out");
  assert.equal(noMarkup("x ```<b>```"), "x ```&lt;b&gt;```");
  assert.equal(noMarkup("    ```\n<b>"), "    ```\n&lt;b&gt;", "4 spaces is not a fence");
  assert.equal(noMarkup("~~~\na < b\n~~~\n<i>"), "~~~\na < b\n~~~\n&lt;i&gt;", "a ~~~ fence is code");
  assert.equal(noMarkup("x\n   ```suggestion\nif (a < b) {}\n   ```\n<i>"), "x\n   ```suggestion\nif (a < b) {}\n   ```\n&lt;i&gt;", "an indented fence is code");
  assert.equal(noMarkup("````\n```\na < b\n````\n<i>"), "````\n```\na < b\n````\n&lt;i&gt;", "a shorter run does not close the fence");
  assert.equal(noMarkup("```\n<img src=x>"), "```\n&lt;img src=x&gt;\n```", "an unclosed fence is escaped, then closed");
  assert.equal(noMarkup("~~~~ js\na < b\n~~~"), "~~~~ js\na &lt; b\n~~~\n~~~~", "a shorter run does not close it");
  assert.equal(noMarkup("```<img>`"), "```&lt;img&gt;`", "a backtick in the info string: not a fence");
  assert.equal(noMarkup("`a < b`\n```js\nif (a < b) {}\n```"), "`a < b`\n```js\nif (a < b) {}\n```");
});

test("a posted comment escapes < and > in model text, so it cannot hold a look-alike marker; code keeps them", async () => {
  const fx = fixture(); routes(fx);
  const fake = "<!-- pr-review run=x sha=y key=" + "a".repeat(40) + " fp=" + "b".repeat(40) + " -->";
  await go(fx, happy({ compose: { body: "Summary.", comments: [{ id: "c1", body: `**must:** off by one ${fake} when a <b>\n\n\`a < b\`\n\n\`\`\`suggestion\nif (a < b) {}\n\`\`\`` }] } }));
  const body = posts(fx)[0].threads[0].body;
  assert.equal(body.match(/<!--/g).length, 1, "only the engine marker");
  assert.match(body, /when a &lt;b&gt;\n\n`a < b`\n\n```suggestion\nif \(a < b\) \{\}\n```\n\n<!-- pr-review run=/);
});

test("learnings: a fingerprint in .pr-review/learnings.md on the base branch, or in the local file, is not raised", async () => {
  const line = `- ${learnKey(F())} PR #3: not a bug\n`;
  const fx = fixture({ ".pr-review/learnings.md": line }); routes(fx);
  const a = await go(fx, happy());
  assert.equal(a.r.exit, 0, a.r.summary);
  assert.ok(!a.run.calls.some((c) => c.k === "v~2"), "dropped before the vote");
  assert.equal(posts(fx)[0]?.threads?.length ?? 0, 0);
  const fx2 = fixture(); routes(fx2);
  learn(fx2.state, [learnKey(F())], "PR #3: not a bug");
  const b = await go(fx2, happy());
  assert.ok(!b.run.calls.some((c) => c.k === "v~2"), "local file");
});

test("commit status: failure with the counts for an open must, success for a clean pass", async () => {
  let fx = fixture(); routes(fx);
  await go(fx, happy());
  assert.deepEqual(statuses(fx), [{ sha: fx.head, state: "failure", description: "1 must", target_url: "https://github.com/o/r/pull/5#pullrequestreview-1", context: "pr-review" }]);
  fx = fixture(); routes(fx);
  const { r } = await go(fx, { all: { findings: [] }, merge: [], compose: { body: "Changes a.", comments: [] } });
  assert.equal(r.exit, 0, r.summary);
  assert.deepEqual(statuses(fx).map((x) => [x.sha, x.state, x.description]), [[fx.head, "success", "no open must, question or gap"]]);
});

test("commit status goes on the reviewed head, not the head the PR has now", async () => {
  const fx = fixture(); routes(fx);
  const moved = "f".repeat(40);
  // the author pushes right after the review is posted
  const gh = { ...github, postReview: async (...a) => { const out = await github.postReview(...a); routes(fx, { head: moved }); return out; } };
  await go(fx, happy(), { gh });
  assert.deepEqual(statuses(fx).map((x) => x.sha), [fx.head]);
});

const lastStatus = (fx) => { const x = statuses(fx).at(-1); return x && [x.sha, x.state, x.description]; };

test("commit status: a failed status call is logged and the review stays posted", async () => {
  const fx = fixture(); routes(fx);
  const lines = [];
  const gh = { ...github, status: async () => { throw new Error("HTTP 403"); } };
  const { r } = await go(fx, happy(), { gh, log: (l) => lines.push(l) });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(r.url, "https://github.com/o/r/pull/5#pullrequestreview-1");
  assert.ok(lines.some((l) => /^commit status failed: HTTP 403/.test(l)), lines.join("\n"));
});

test("commit status leaves out a question the same run answers", async () => {
  const fx = fixture(); routes(fx);
  const first = await go(fx, split());
  answer(fx.state, basename(first.r.questions[0], ".md"), "post");
  await go(fx, split());
  assert.deepEqual(lastStatus(fx), [fx.head, "failure", "1 must"]);
});

test("commit status: an answer-only drop of a question clears the failure", async () => {
  const fx = fixture(); routes(fx);
  const answers = split({
    merge: [C("c1", { found: [S0] }), C("c2", { severity: "should", line: 3, title: "Slow loop" })], "v~1": [keep("c1")], "v~2": [drop("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c2", body: "**should:** slow" }] },
  });
  await go(fx, answers, { mode: "loop", effort: "medium" });
  assert.deepEqual(lastStatus(fx), [fx.head, "failure", "1 question"]);
  for (const q of openQuestions(fx.state)) answer(fx.state, q.id, "drop");
  await go(fx, answers);
  assert.equal(posts(fx).length, 1, "nothing posted");
  assert.deepEqual(lastStatus(fx), [fx.head, "success", "no open must, question or gap"]);
});

test("the full run's marker leaves out a question the same run answers, like its status", async () => {
  const fx = fixture(); routes(fx);
  const first = await go(fx, split());
  answer(fx.state, basename(first.r.questions[0], ".md"), "post");
  await go(fx, split());
  assert.deepEqual(counts(posts(fx).at(-1).body), { must: 1, questions: 0, gaps: 0 });
});

test("an answer-only drop that posts nothing rewrites the newest marker at the head, for pr-land", async () => {
  const fx = fixture(); routes(fx);
  const answers = split({
    merge: [C("c1", { found: [S0] }), C("c2", { severity: "should", line: 3, title: "Slow loop" })], "v~1": [keep("c1")], "v~2": [drop("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c2", body: "**should:** slow" }] },
  });
  await go(fx, answers, { mode: "loop", effort: "medium" });
  const full = posts(fx)[0].body;
  assert.deepEqual(counts(full), { must: 0, questions: 1, gaps: 0 });
  routes(fx, { reviews: [{ node_id: "PRR_9", body: full, user: { login: ME }, state: "COMMENTED" }] });
  for (const q of openQuestions(fx.state)) answer(fx.state, q.id, "drop");
  await go(fx, answers);
  assert.equal(posts(fx).length, 1, "nothing posted");
  const [edit] = mutations(fx).filter((m) => m.key === "graphql EditReview");
  assert.equal(edit.input.variables.id, "PRR_9");
  const b = edit.input.variables.body;
  assert.deepEqual(counts(b), { must: 0, questions: 0, gaps: 0 });
  // the decision line and the state follow the new counts; the rest stays
  assert.match(full, /^\*\*Blocks: 1 question\.\*\*/);
  assert.match(b, /^\*\*Nothing blocks\.\*\*/);
  assert.deepEqual([readSummaryMarker(full).state.next, readSummaryMarker(b).state.next], ["answer", "respond"]);
  assert.deepEqual(readSummaryMarker(b).state.items, readSummaryMarker(full).state.items);
  const rest = (x) => x.replace(/^[^\n]*/, "").replace(/<!--[^\n]*$/, "");
  assert.equal(rest(b), rest(full), "only the decision line and the marker change");
});

test("follow-up: a question the secret scan holds again counts in its marker as in the status", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ss-"));
  writeFileSync(join(dir, "private.txt"), "example\\.internal\n");
  const old = process.env.SECRET_SCAN_CONFIG;
  process.env.SECRET_SCAN_CONFIG = dir;
  t.after(() => { process.env.SECRET_SCAN_CONFIG = old; });
  const fx = fixture(); routes(fx);
  const answers = split({
    merge: [C("c1", { found: [S0] }), C("c2", { severity: "should", line: 3, title: "Host" })], "v~1": [keep("c1")], "v~2": [drop("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c2", body: "**should:** calls db01.example.internal" }] },
  });
  await go(fx, answers, { mode: "loop", effort: "medium" });
  assert.equal(openQuestions(fx.state).length, 2);
  for (const q of openQuestions(fx.state)) answer(fx.state, q.id, "post");
  await go(fx, answers, { mode: "loop" });
  assert.equal(posts(fx).length, 2);
  assert.equal(counts(posts(fx)[1].body).questions, 1, "the question asked again");
  assert.match(lastStatus(fx)[2], /\b1 question\b/);
});

test("commit status: dropping a must the secret scan held removes it from the count", async () => {
  const fx = fixture(); routes(fx);
  const token = "ghp_" + "D".repeat(36);
  await go(fx, happy({ compose: { body: "Summary.", comments: [{ id: "c1", body: `**must:** ${token}` }] } }));
  assert.deepEqual(lastStatus(fx), [fx.head, "failure", "1 must, 1 question"]);
  answer(fx.state, openQuestions(fx.state)[0].id, "drop");
  await go(fx, happy());
  assert.deepEqual(lastStatus(fx), [fx.head, "success", "no open must, question or gap"]);
});

test("commit status: posting a must the secret scan held counts it once", async () => {
  const fx = fixture(); routes(fx);
  const token = "ghp_" + "E".repeat(36);
  const held = happy({ compose: { body: "Summary.", comments: [{ id: "c1", body: `**must:** token ${token} leaks` }] } });
  await go(fx, held);
  answer(fx.state, openQuestions(fx.state)[0].id, "post");
  await go(fx, held);
  assert.equal(posts(fx).length, 2);
  assert.deepEqual(counts(posts(fx)[1].body), { must: 1, questions: 0, gaps: 0 });
  assert.deepEqual(lastStatus(fx), [fx.head, "failure", "1 must"]);
});

test("commit status: dropping a must held at an older head keeps this head's must", async () => {
  const fx = fixture(); routes(fx);
  const token = "ghp_" + "F".repeat(36);
  await go(fx, happy({ compose: { body: "Summary.", comments: [{ id: "c1", body: `**must:** ${token}` }] } }));
  const [q] = openQuestions(fx.state);
  // the author pushes B: the held finding is gone, another must is found
  git(fx.seed, "checkout", "-q", "feat");
  const b = commit(fx.seed, { "a.js": "const a = 2;\nconst b = 3;\nconst c = 9;\nconst d = 5;\n" }, "fix: c");
  git(fx.seed, "push", "-qf", fx.origin, "HEAD:refs/pull/5/head");
  routes(fx, { head: b });
  const other = F({ line: 3, title: "Wrong c" });
  await go(fx, { all: { findings: [other] }, merge: [C("c1", { ...other })], "v~2": [keep("c1")], compose: { body: "Summary.", comments: [{ id: "c1", body: "**must:** wrong c" }] } });
  assert.deepEqual(lastStatus(fx), [b, "failure", "1 must, 1 question"]);
  answer(fx.state, q.id, "drop");
  await go(fx, happy());
  assert.deepEqual(lastStatus(fx), [b, "failure", "1 must"]);
});

test("commit status: a rerun after a follow-up crashed before its bookkeeping still counts the must it posted", async () => {
  const fx = fixture(); routes(fx);
  const answers = split({
    merge: [C("c1", { found: [S0] }), C("c2", { severity: "must", line: 3, title: "Must one" })], "v~1": [keep("c1")], "v~2": [drop("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c2", body: "**must:** one" }] },
  });
  await go(fx, answers, { mode: "loop", effort: "medium" });
  const [q] = openQuestions(fx.state);
  answer(fx.state, q.id, "post");
  const stFile = join(fx.state, "pr", "5", "state.json"), before = readFileSync(stFile, "utf8");
  await go(fx, answers);
  assert.deepEqual(lastStatus(fx), [fx.head, "failure", "2 must"]);
  // crash right after the post: no state saved, the answer not applied, the follow-up is on GitHub
  writeFileSync(stFile, before);
  const qf = join(fx.state, "questions", `${q.id}.json`);
  const rec = JSON.parse(readFileSync(qf, "utf8")); delete rec.appliedAt; writeFileSync(qf, JSON.stringify(rec));
  routes(fx, { reviews: [{ body: posts(fx)[1].body, user: { login: ME }, state: "COMMENTED" }], reviewComments: [{ body: posts(fx)[1].threads[0].body, user: { login: ME } }] });
  await go(fx, answers);
  assert.equal(posts(fx).length, 2, "not posted twice");
  assert.deepEqual(lastStatus(fx), [fx.head, "failure", "2 must"]);
});

test("rerun after a crash before markDone(post) does not post again", async () => {
  const fx = fixture(); routes(fx);
  // a cached output meets the schema on resume: the compose answer needs its verdict
  const answers = happy({ compose: { ...happy().compose, verdict: "Changes a." } });
  const { r } = await go(fx, answers);
  rmSync(join(r.runDir, "post.done"));
  routes(fx, { reviews: [{ body: posts(fx)[0].body, user: { login: ME }, state: "COMMENTED" }] });
  const again = await go(fx, answers);
  assert.equal(again.r.exit, 0);
  assert.equal(again.r.runDir, r.runDir, "same unfinished run");
  assert.equal(posts(fx).length, 1);
  assert.equal(again.run.calls.length, 0, "every child has its marker");
  assert.equal(prState(fx.state, N).reviews, 1, "the review is counted once");
});

test("rerun after an interrupted post: marker found on GitHub, nothing posted twice", async () => {
  const fx = fixture(); routes(fx, { postExit: 1 });
  await assert.rejects(go(fx, happy()), /exited 1/);
  const sent = posts(fx);
  assert.equal(sent.length, 1, "the mutation reached GitHub");
  // GitHub applied it although the client saw an error.
  routes(fx, { reviews: [{ body: sent[0].body, user: { login: ME }, state: "COMMENTED" }] });
  const { r } = await go(fx, happy());
  assert.equal(r.exit, 0);
  assert.equal(posts(fx).length, 1);
  assert.equal(prState(fx.state, N).reviews, 1);
});

test("head moved before post -> re-frame, no post for the old sha", async () => {
  const fx = fixture(); routes(fx);
  let moved = null;
  const compose = async () => {
    if (!moved) {
      git(fx.seed, "checkout", "-q", "feat");
      moved = commit(fx.seed, { "a.js": "const a = 2;\nconst b = 3;\nconst c = 4;\nconst d = 6;\n" }, "fix: d");
      git(fx.seed, "push", "-qf", fx.origin, "HEAD:refs/pull/5/head");
      routes(fx, { head: moved });
    }
    return happy().compose;
  };
  const { r } = await go(fx, happy({ compose }));
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx);
  assert.deepEqual(p.map((x) => x.commitOID), [moved]);
  const runs = readdirSync(join(fx.state, "pr", "5", "runs"));
  assert.equal(runs.length, 2);
  assert.ok(runs.some((d) => d.startsWith(fx.head)), "old run folder kept");
});

const split = (over = {}) => happy({ merge: [C("c1", { found: [S0] })], "v~1": [keep("c1")], "v~2": [drop("c1")], ...over });

test("split + jev unsure + interactive -> exit 3 and a question file", async () => {
  const fx = fixture(); routes(fx);
  const { r } = await go(fx, split());
  assert.equal(r.exit, 3);
  assert.equal(r.questions.length, 1);
  const md = readFileSync(r.questions[0], "utf8");
  assert.match(md, /Off by one/);
  assert.match(md, /the guard at a\.js:1 stops it/);
  assert.equal(posts(fx).length, 0);
  assert.equal(openQuestions(fx.state).length, 1);
});

test("answer post then rerun -> finding posted, exit 0", async () => {
  const fx = fixture(); routes(fx);
  const first = await go(fx, split());
  const id = basename(first.r.questions[0], ".md");
  answer(fx.state, id, "post");
  let asked = 0;
  const { r, run } = await go(fx, split(), { decide: async () => { asked++; return { decision: "unsure" }; } });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(asked, 0, "the answer settles it; jev is not asked again");
  assert.deepEqual(run.calls.map((c) => c.k), ["compose"]);
  assert.equal(posts(fx)[0].threads.length, 1);
  assert.ok(JSON.parse(readFileSync(join(fx.state, "questions", `${id}.json`), "utf8")).appliedAt);
});

test("split + jev missing + loop -> question queued, review posted without it, event COMMENT", async () => {
  const fx = fixture(); routes(fx);
  const nit = C("c2", { severity: "nit", line: 3, title: "Name is vague" });
  const answers = split({
    merge: [C("c1", { found: [S0] }), nit], "v~1": [keep("c1")], "v~2": [drop("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c2", body: "**nit:** name" }] },
  });
  // The real decider with no jev on PATH and none next to the skill.
  const decide = (c, v, h, cfg) => realDecide(c, v, h, cfg, { env: { PATH: "/nonexistent" } });
  const { r, run } = await go(fx, answers, { mode: "loop", effort: "medium", decide });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(openQuestions(fx.state).length, 1);
  const p = posts(fx);
  assert.equal(p[0].event, "COMMENT");
  assert.deepEqual(p[0].threads.map((t) => t.line), [3]);
  assert.match(p[0].body, /1 point is still open with the reviewer\./);
  assert.deepEqual(counts(p[0].body), { must: 0, questions: 1, gaps: 0 });
  assert.ok(run.calls.find((c) => c.k === "compose"));
});

test("secret in a finding -> that post blocked, question queued", async () => {
  const fx = fixture(); routes(fx);
  const token = "ghp_" + "A".repeat(36);
  const { r } = await go(fx, happy({ compose: { body: "Summary.", comments: [{ id: "c1", body: `**must:** token ${token} leaks` }] } }));
  assert.equal(r.exit, 3, "interactive: the held comment is an open question");
  assert.equal(r.questions.length, 1);
  // a rerun before the answer posts nothing more
  const before = await go(fx, happy());
  assert.equal(before.r.exit, 0, before.r.summary);
  assert.equal(posts(fx).length, 1);
  const p = posts(fx);
  assert.equal(p[0].threads.length, 0);
  assert.ok(!JSON.stringify(mutations(fx)).includes(token));
  const q = openQuestions(fx.state);
  assert.equal(q.length, 1);
  assert.equal(q[0].fingerprint, fingerprint(F()));
  assert.match(q[0].finding.case, /^Secret rules: .*github-token/);
  assert.ok(!JSON.stringify(q).includes("leaks"), "no comment text in the question");
  assert.ok(!readFileSync(join(fx.state, "questions", `${q[0].id}.md`), "utf8").includes("leaks"));
  assert.match(p[0].body, /1 point is still open with the reviewer\./);
  assert.equal(counts(p[0].body).questions, 1, "the marker counts the question the scan queued at post time");
  // answer post -> the comment is composed again and posted with the secret redacted
  answer(fx.state, q[0].id, "post");
  const again = await go(fx, happy({ compose: { body: "Summary.", comments: [{ id: "c1", body: `**must:** token ${token} leaks` }] } }));
  assert.equal(again.r.exit, 0, again.r.summary);
  const t = posts(fx)[1].threads;
  assert.equal(t.length, 1);
  assert.match(t[0].body, /\[REDACTED:github-token\] leaks/);
  assert.ok(!JSON.stringify(mutations(fx)).includes(token));
});

test("a comment held by a private name: answer post cannot redact it, so it stays out, the log gives the fp and the question is asked again", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ss-"));
  writeFileSync(join(dir, "private.txt"), "example\\.internal\n");
  const old = process.env.SECRET_SCAN_CONFIG;
  process.env.SECRET_SCAN_CONFIG = dir;
  t.after(() => { process.env.SECRET_SCAN_CONFIG = old; });
  const fx = fixture(); routes(fx);
  const answers = happy({ compose: { body: "Summary.", comments: [{ id: "c1", body: "**must:** calls db01.example.internal" }] } });
  await go(fx, answers);
  const q = openQuestions(fx.state);
  assert.match(q[0].finding.case, /^Secret rules: private-infra/);
  answer(fx.state, q[0].id, "post");
  const lines = [];
  const again = await go(fx, answers, { log: (l) => lines.push(l) });
  assert.equal(again.r.exit, 3, again.r.summary);
  assert.equal(posts(fx).at(-1).threads.length, 0);
  const why = lines.find((l) => /still hits after redaction: private-infra: exam… \(line \d+, fp [0-9a-f]{12}\)/.test(l));
  assert.ok(why, lines.join("\n"));
  assert.ok(!why.includes("example.internal") && !why.includes("gitleaks"));
  assert.ok(!JSON.stringify(mutations(fx)).includes("example.internal"));
  const reopened = openQuestions(fx.state);
  assert.equal(reopened.length, 1, "asked again");
  assert.equal(reopened[0].fingerprint, q[0].fingerprint);
  // the follow-up returns the question it asked again, as a full run does: a caller must not read exit 3 as clean
  assert.deepEqual(again.r.questions, [join(fx.state, "questions", `${reopened[0].id}.md`)]);
  // the hit allowed by its fp: the next answer posts it
  writeFileSync(join(dir, "allow.txt"), `${/fp ([0-9a-f]{12})/.exec(why)[1]} the example host is public\n`);
  answer(fx.state, reopened[0].id, "post");
  const third = await go(fx, answers);
  assert.equal(third.r.exit, 0, third.r.summary);
  assert.match(JSON.stringify(posts(fx).at(-1).threads), /db01\.example\.internal/);
});

test("a full run (--restart) on an answered post that still hits: not posted, the fp is logged, asked again", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ss-"));
  writeFileSync(join(dir, "private.txt"), "example\\.internal\n");
  const old = process.env.SECRET_SCAN_CONFIG;
  process.env.SECRET_SCAN_CONFIG = dir;
  t.after(() => { process.env.SECRET_SCAN_CONFIG = old; });
  const fx = fixture(); routes(fx);
  const answers = happy({ compose: { body: "Summary.", comments: [{ id: "c1", body: "**must:** calls db01.example.internal" }] } });
  await go(fx, answers);
  const q = openQuestions(fx.state);
  answer(fx.state, q[0].id, "post");
  const lines = [];
  const again = await go(fx, answers, { restart: true, log: (l) => lines.push(l) });
  assert.equal(again.r.exit, 3, again.r.summary);
  assert.ok(lines.some((l) => /a\.js:\d+: answered "post", but the comment still hits after redaction: private-infra: exam… \(line \d+, fp [0-9a-f]{12}\)/.test(l)), lines.join("\n"));
  assert.ok(!JSON.stringify(mutations(fx)).includes("example.internal"));
  assert.equal(openQuestions(fx.state).length, 1, "asked again");
});

test("own pending review not owned by the run -> skip", async () => {
  const fx = fixture(); routes(fx, { pending: { id: "PRR_1" } });
  const { r } = await go(fx, happy());
  assert.equal(r.exit, 0);
  assert.equal(r.skipped, true);
  assert.equal(posts(fx).length, 0);
  assert.equal(existsSync(join(fx.state, "queue.jsonl")), false, "nothing reads a note file");
  assert.equal(existsSync(join(r.runDir, "post.done")), false, "the run stays open for a later post");
});

test("earlier threads fixed -> 'Fixed in <sha>.' reply + resolve", async () => {
  const fx = fixture();
  routes(fx, { threads: [{ id: "T1", isResolved: false, isOutdated: false, viewerCanResolve: true, path: "a.js", line: 1, originalLine: 1,
    comments: { nodes: [{ databaseId: 11, author: { login: ME, __typename: "User" }, body: "**must:** a is wrong", createdAt: "x" }] } }] });
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 1, lastReviewedSha: fx.base });
  const earlier = [{ thread_id: "T1", status: "fixed", evidence: "a.js:1 is 2 now" }];
  const { r, run } = await go(fx, { all: { findings: [], earlier }, compose: { body: "Looks good.", comments: [] } });
  assert.equal(r.exit, 0, r.summary);
  assert.ok(!run.calls.some((c) => c.k === "merge"), "no findings: no merge child");
  assert.equal(posts(fx)[0].event, "APPROVE");
  const m = mutations(fx);
  const rep = m.find((x) => x.key.includes("comments/11/replies"));
  assert.match(rep.input.body, new RegExp(`^Fixed in \\[\`${fx.head.slice(0, 7)}\`\\]\\(https://github\\.com/o/r/commit/${fx.head}\\)\\.\\n\\n<!-- pr-review `));
  assert.ok(m.some((x) => x.key === "graphql ResolveThread"));
  assert.deepEqual(prState(fx.state, N).resolved, ["T1"]);
});

test("a fixed thread whose newest comment is ours: that comment gets the link, no second reply", async () => {
  const fx = fixture();
  routes(fx, { threads: [{ id: "T1", isResolved: false, isOutdated: false, viewerCanResolve: true, path: "a.js", line: 1, originalLine: 1,
    comments: { nodes: [
      { databaseId: 11, author: { login: ME, __typename: "User" }, body: "**must:** a is wrong", createdAt: "x" },
      { databaseId: 12, author: { login: ME, __typename: "User" }, body: "Fixed: a is 2 now.", createdAt: "y" },
    ] } }] });
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 1, lastReviewedSha: fx.base });
  const { r } = await go(fx, { all: { findings: [], earlier: [{ thread_id: "T1", status: "fixed", evidence: "a.js:1" }] }, compose: { body: "Looks good.", comments: [] } });
  assert.equal(r.exit, 0, r.summary);
  const m = mutations(fx);
  assert.ok(!m.some((x) => x.key.includes("/replies")), "no second reply");
  const ed = m.find((x) => x.key.startsWith("api -X PATCH repos/o/r/pulls/comments/12"));
  // the amend keeps the marker, so a rerun finds it on fully paged comments
  assert.match(ed.input.body, new RegExp(`^Fixed: a is 2 now\\.\\n\\nFixed in \\[\`${fx.head.slice(0, 7)}\`\\]\\(https://github\\.com/o/r/commit/${fx.head}\\)\\.\\n\\n<!-- pr-review run=\\S+ sha=${fx.head} key=[0-9a-f]{40} -->$`));
  assert.ok(m.some((x) => x.key === "graphql ResolveThread"));
  assert.deepEqual(prState(fx.state, N).resolved, ["T1"]);
});

test("a fixed thread reads the live thread: our reply posted after the frame is amended, not doubled", async () => {
  const fx = fixture();
  const th = (extra) => [{ id: "T1", isResolved: false, isOutdated: false, viewerCanResolve: true, path: "a.js", line: 1, originalLine: 1,
    comments: { nodes: [
      { databaseId: 11, author: { login: ME, __typename: "User" }, body: "**must:** a is wrong", createdAt: "x" },
      { databaseId: 12, author: { login: "bob", __typename: "User" }, body: "fixed", createdAt: "y" },
      ...extra,
    ] } }];
  routes(fx, { threads: th([]) });
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 1, lastReviewedSha: fx.base });
  const res = { all: { findings: [], earlier: [{ thread_id: "T1", status: "fixed", evidence: "a.js:1" }] }, compose: { body: "Looks good.", comments: [] } };
  const { r: r0 } = await go(fx, res, { until: "frame" });
  rmSync(join(r0.runDir, "post.done")); // the same run goes on, with its frame-time threads.json
  // the loop answers bob between frame and post
  routes(fx, { threads: th([{ databaseId: 13, author: { login: ME, __typename: "User" }, body: "Thanks, checked.", createdAt: "z" }]) });
  const { r } = await go(fx, res);
  assert.equal(r.exit, 0, r.summary);
  assert.equal(r.runDir, r0.runDir);
  const m = mutations(fx);
  assert.ok(!m.some((x) => x.key.includes("/replies")), "no second reply");
  assert.ok(m.some((x) => x.key.startsWith("api -X PATCH repos/o/r/pulls/comments/13")));
});

test("a fixed thread longer than one page gets a reply: its newest comment is unknown", async () => {
  const fx = fixture();
  routes(fx, { threads: [{ id: "T1", isResolved: false, isOutdated: false, viewerCanResolve: true, path: "a.js", line: 1, originalLine: 1,
    comments: { totalCount: 150, nodes: [
      { databaseId: 11, author: { login: ME, __typename: "User" }, body: "**must:** a is wrong", createdAt: "x" },
      { databaseId: 12, author: { login: ME, __typename: "User" }, body: "Fixed: a is 2 now.", createdAt: "y" },
    ] } }] });
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 1, lastReviewedSha: fx.base });
  const { r } = await go(fx, { all: { findings: [], earlier: [{ thread_id: "T1", status: "fixed", evidence: "a.js:1" }] }, compose: { body: "Looks good.", comments: [] } });
  assert.equal(r.exit, 0, r.summary);
  const m = mutations(fx);
  assert.ok(!m.some((x) => x.key.includes("PATCH")), "no edit of a comment in the middle");
  assert.ok(m.some((x) => x.key.includes("comments/11/replies")));
});

test("\"No new findings.\" is dropped when a finding posts", async () => {
  const fx = fixture(); routes(fx);
  const { r } = await go(fx, happy({ compose: { body: "No new findings.", comments: [{ id: "c1", body: "**must:** off by one" }] } }));
  assert.equal(r.exit, 0, r.summary);
  assert.doesNotMatch(posts(fx)[0].body, /No new findings/);
});

test("an earlier must still open blocks approve", async () => {
  const fx = fixture();
  routes(fx, { threads: [{ id: "T1", isResolved: false, isOutdated: false, viewerCanResolve: true, path: "a.js", line: 1, originalLine: 1,
    comments: { nodes: [{ databaseId: 11, author: { login: ME, __typename: "User" }, body: "**must:** a is wrong", createdAt: "x" }] } }] });
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 1, lastReviewedSha: fx.base });
  const { r } = await go(fx, { all: { findings: [], earlier: [{ thread_id: "T1", status: "open", evidence: "x" }] }, compose: { body: "Still open.", comments: [] } });
  assert.equal(r.exit, 0);
  assert.equal(posts(fx)[0].event, "REQUEST_CHANGES");
  assert.ok(!mutations(fx).some((x) => x.key.includes("replies")));
});

test("--dry-run posts nothing and prints the planned child count", async () => {
  const fx = fixture(); routes(fx);
  const lines = [];
  const { r } = await go(fx, happy(), { dryRun: true, log: (l) => lines.push(l) });
  assert.equal(r.exit, 0);
  assert.equal(mutations(fx).length, 0);
  assert.match(lines[0], /effort medium: 8 children planned/); // 3 round 1 + 3 votes + 2 judge
  assert.equal(r.planned, 8);
  assert.match(readFileSync(r.file, "utf8"), /event: REQUEST_CHANGES[\s\S]*a\.js:2\n\*\*must:\*\* off by one/);
  assert.equal(existsSync(join(r.runDir, "post.done")), true, "a dry run is finished: the next run starts fresh");
  const next = await go(fx, happy(), { until: "frame" });
  assert.notEqual(next.r.runDir, r.runDir);
});

test("--until stops after the stage and finishes the run", async () => {
  const fx = fixture(); routes(fx);
  const { r, run } = await go(fx, happy(), { until: "round1" });
  assert.equal(r.exit, 0);
  assert.deepEqual(run.calls.map((c) => c.k).sort(), ["all~0", "all~1", "all~2"]);
  assert.equal(existsSync(join(r.runDir, "post.done")), true);
});

test("--effort low posts at most 5 findings, no nits, and says how many were left out", async () => {
  const fx = fixture(); routes(fx);
  const sev = ["must", "must", "should", "should", "should", "should", "should", "nit", "nit"];
  const clusters = sev.map((s, i) => C(`c${i + 1}`, { severity: s, title: `finding ${"abcdefghi"[i]}`, line: 1 + (i % 4) }));
  const compose = { body: "Summary.", comments: clusters.map((c) => ({ id: c.id, body: `**${c.severity}:** ${c.title}` })) };
  const { r, run } = await go(fx, { all: { findings: [F()] }, merge: clusters, compose }, { effort: "low" });
  assert.equal(r.exit, 0, r.summary);
  assert.deepEqual(run.calls.map((c) => c.k).filter((k) => k.startsWith("all")).sort(), ["all~0", "all~1"], "2 seats");
  const p = posts(fx)[0];
  assert.equal(p.threads.length, 5);
  assert.ok(p.threads.every((t) => !t.body.startsWith("**nit:**")));
  assert.equal(p.threads.filter((t) => t.body.startsWith("**must:**")).length, 2);
  assert.match(p.body, /4 findings were left out by the effort limit \(2 should, 2 nit\)\. Raise it with --effort or review.max_findings\./);
});

test("--effort low: nits cut only by the severity list do not point to review.max_findings", async () => {
  const fx = fixture(); routes(fx);
  const clusters = ["must", "should", "nit"].map((s, i) => C(`c${i + 1}`, { severity: s, title: `finding ${"abc"[i]}`, line: 1 + i }));
  const compose = { body: "Summary.", comments: clusters.map((c) => ({ id: c.id, body: `**${c.severity}:** ${c.title}` })) };
  const { r } = await go(fx, { all: { findings: [F()] }, merge: clusters, compose }, { effort: "low" });
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx)[0];
  assert.equal(p.threads.length, 2);
  assert.match(p.body, /1 finding was left out by the effort limit \(1 nit\)\. Raise it with --effort\./);
  assert.doesNotMatch(p.body, /max_findings/);
});

test("hygiene findings appear as one list in the summary, not as inline comments", async () => {
  const fx = fixture(); routes(fx, { body: "" });
  const compose = { body: "Summary.\n\nHygiene:\n- PR body is empty", comments: [{ id: "c1", body: "**must:** off by one" }, { id: "h1", body: "should not be inline" }] };
  const { r, run } = await go(fx, happy({ compose }));
  assert.equal(r.exit, 0, r.summary);
  const prompt = run.calls.find((c) => c.k === "compose").prompt;
  assert.match(prompt, /"lens": "hygiene"/);
  assert.match(prompt, /PR body is empty/);
  const p = posts(fx)[0];
  assert.equal(p.threads.length, 1);
  assert.ok(!p.threads.some((t) => /should not be inline/.test(t.body)));
});

test("a PR in one part: compose does the hygiene model check, no hygiene child runs", async () => {
  const fx = fixture(); routes(fx);
  const { r, run } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  assert.match(run.calls.find((c) => c.k === "compose").prompt, /## Hygiene check\n/);
  assert.ok(!existsSync(join(r.runDir, "hygiene-prompt.txt")));
});

test("a folded hygiene problem blocks APPROVE, is listed and counted like the child's, and is settled", async () => {
  const clean = { all: { findings: [] }, compose: { body: "Looks good.", comments: [] } };
  const fx0 = fixture(); routes(fx0);
  await go(fx0, clean);
  assert.equal(posts(fx0)[0].event, "APPROVE", "the control approves");
  const h = { lens: "hygiene", severity: "should", title: "Docs miss the flag", case: "The diff adds --x. Are the docs still right?", fix: "Document --x" };
  const fx = fixture(); routes(fx);
  const { r } = await go(fx, { ...clean, compose: { ...clean.compose, hygiene: [h] } });
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx)[0];
  assert.notEqual(p.event, "APPROVE");
  assert.match(p.body, /Hygiene:\n- The diff adds --x\. Are the docs still right\?/);
  assert.ok(prState(fx.state, N).settled.includes(keyOf(fingerprint({ ...h, file: "", line: null }), null, "")), "settled, so a later review drops it");
});

test("a malformed folded hygiene item is dropped and logged; compose and the valid items stand", async () => {
  const ok = { lens: "hygiene", severity: "should", title: "Docs miss the flag", case: "The diff adds --x. Are the docs still right?", fix: "Document --x" };
  const fx = fixture(); routes(fx);
  const lines = [];
  const { r } = await go(fx, { all: { findings: [] }, compose: { body: "Looks good.", comments: [], hygiene: [{ ...ok, severity: "must" }, ok] } }, { log: (l) => lines.push(l) });
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx)[0];
  assert.notEqual(p.event, "APPROVE", "the valid item counts");
  assert.match(p.body, /Hygiene:\n- The diff adds --x\. Are the docs still right\?$/m);
  assert.ok(lines.some((l) => /compose hygiene item 0 dropped: item\.severity/.test(l)), lines.join("\n"));
});

test("each voter gets the head lines around its findings inline", async () => {
  const fx = fixture(); routes(fx);
  const { run } = await go(fx, happy());
  assert.match(run.calls.find((c) => c.k === "v~2").prompt, /c1: a\.js\n1: const a = 2;\n2: const b = 3;\n3: const c = 4;/);
});

test("a failed lens after retries -> exit 4, nothing posted", async () => {
  const fx = fixture(); routes(fx);
  const { r, run } = await go(fx, happy({ "all~1": new ChildFailed("fake:x failed after 3 attempts") }));
  assert.equal(r.exit, 4);
  assert.match(r.summary, /failed after 3 attempts/);
  assert.equal(mutations(fx).length, 0);
  assert.ok(!run.calls.some((c) => c.k === "merge"));
});

test("--restart starts a new run folder", async () => {
  const fx = fixture(); routes(fx);
  const { r: a } = await go(fx, happy({ "all~1": new ChildFailed("x") }));
  const { r: b } = await go(fx, happy({ "all~1": new ChildFailed("x") }));
  const { r: c } = await go(fx, happy({ "all~1": new ChildFailed("x") }), { restart: true });
  const runs = readdirSync(join(fx.state, "pr", "5", "runs"));
  assert.equal(runs.length, 2);
  assert.equal(a.exit, 4);
  assert.ok(b.summary && c.summary);
});

test("merge clusters with reverses are dropped and recorded; no_tracking adds the engine line", async () => {
  const fx = fixture(); routes(fx);
  const { r, run } = await go(fx, happy({
    all: { findings: [F()], no_tracking: true },
    merge: [C("c1"), C("c2", { title: "Add the check back", reverses: "abc" })],
  }));
  assert.equal(r.exit, 0, r.summary);
  const rec = JSON.parse(readFileSync(join(r.runDir, "clusters.json"), "utf8"));
  assert.deepEqual(rec.reversed.map((c) => c.id), ["c2"]);
  assert.ok(!run.calls.find((c) => c.k === "v~2").prompt.includes("Add the check back"));
  assert.doesNotMatch(run.calls.find((c) => c.k === "compose").prompt, /No tracking issue or plan\./);
  assert.match(posts(fx)[0].body, /\n\nNo tracking issue or plan\.\n\n/);
});

test("ask_author: set for a one-seat finding and a jev-settled split, not for an agreed one", async () => {
  const fx = fixture(); routes(fx);
  const answers = happy({
    merge: [C("c1"), C("c2", { found: [S0], line: 3, title: "one seat" }), C("c3", { found: [S0], line: 4, title: "jev settled" })],
    "v~1": [keep("c2"), keep("c3")], "v~2": [keep("c2"), drop("c3")],
  });
  const { run } = await go(fx, answers, { decide: async () => ({ decision: "agreed", raw: { verdict: "yes" } }) });
  const json = /SEAT-DATA-\w+\n([\s\S]*?)\nSEAT-DATA/.exec(run.calls.find((c) => c.k === "compose").prompt)[1];
  const flags = Object.fromEntries(JSON.parse(json).map((c) => [c.id, c.ask_author]));
  assert.deepEqual(flags, { c1: false, c2: true, c3: true });
});

test("a stale CI sha means CI is unknown: no APPROVE", async () => {
  const fx = fixture(); routes(fx);
  const r0 = JSON.parse(readFileSync(join(fx.stubDir, "routes.json"), "utf8"));
  r0["pr view 5 -R o/r --json headRefOid,updatedAt"] = { stdout: { headRefOid: "f".repeat(40), updatedAt: "x" } };
  writeFileSync(join(fx.stubDir, "routes.json"), JSON.stringify(r0));
  const { r } = await go(fx, { all: { findings: [] }, compose: { body: "Fine.", comments: [] } });
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx)[0];
  assert.equal(p.event, "COMMENT");
  assert.match(p.body, /CI state of this commit is unknown/);
});

test("SIGTERM during round 1, then rerun: finished children are not started again", async () => {
  const fx = fixture(); routes(fx);
  const fake = join(fx.root, "fake");
  mkdirSync(fake);
  for (const k of ["all~0", "all~1"]) writeFileSync(join(fake, `${k}.json`), '{"findings": []}');
  writeFileSync(join(fake, "all~1.json.hang"), "");
  const env = { ...process.env, PR_REVIEW_FAKE: fake };
  const cli = (args) => spawn(process.execPath, [join(here, "..", "main.mjs"), "review", "5", "--repo", REPO, "--effort", "low", ...args], { cwd: fx.repoDir, env, stdio: "ignore" });
  const starts = () => (existsSync(join(fake, "starts.log")) ? readFileSync(join(fake, "starts.log"), "utf8").trim().split("\n") : []);
  const p = cli([]);
  const closed = new Promise((res) => p.on("close", (code) => res(code)));
  const runs = join(fx.state, "pr", "5", "runs");
  const doneMarker = () => existsSync(runs) && readdirSync(runs).some((d) => existsSync(join(runs, d, "round1", "all~0.done")));
  for (let i = 0; i < 200 && !(starts().length === 2 && doneMarker()); i++) await new Promise((res) => setTimeout(res, 50));
  assert.deepEqual(starts().sort(), ["all~0.json", "all~1.json"]);
  p.kill("SIGTERM");
  assert.equal(await closed, 143);
  assert.equal(existsSync(join(fx.state, "pr", "5", "lock")), false, "lock released");
  rmSync(join(fake, "all~1.json.hang"));
  const q = cli(["--until", "round1"]);
  assert.equal(await new Promise((res) => q.on("close", res)), 0);
  assert.deepEqual(starts().sort(), ["all~0.json", "all~1.json", "all~1.json"], "all~0 ran once");
});

test("reviews of two PRs run at the same time in two processes; a second run of the same PR gets Locked", async () => {
  const fx = fixture(); routes(fx);
  // Another process reviews PR 6 and is stuck in its frame: it holds PR 6's lock.
  const other = spawn(process.execPath, ["--input-type=module", "-e", `const { review } = await import(${JSON.stringify(join(here, "..", "lib", "review.mjs"))});
    setInterval(() => {}, 1000);
    await review({ repo: "o/r", n: 6, gh: { pr: async () => ({ headSha: "f".repeat(40) }) }, frame: async () => { console.log("HELD"); await new Promise(() => {}); } });`],
  { cwd: fx.repoDir, env: process.env, stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise((res) => other.stdout.once("data", res));
    const { r } = await go(fx, happy());
    assert.equal(r.exit, 0, r.summary);
    assert.equal(posts(fx).length, 1);
    await assert.rejects(go(fx, happy(), { n: 6 }), { name: "Locked", message: `another pr-review run holds the lock of PR #6 (pid ${other.pid})` });
  } finally { other.kill(); }
});

test("a stale PR lock (dead pid) is taken over and released", async () => {
  const fx = fixture(); routes(fx);
  const lock = join(fx.state, "pr", "5", "lock");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "pid"), String(spawnSync("true").pid));
  const { r } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  assert.equal(existsSync(lock), false);
});

const R = (fx) => JSON.parse(readFileSync(join(fx.stubDir, "routes.json"), "utf8"));
const W = (fx, r) => writeFileSync(join(fx.stubDir, "routes.json"), JSON.stringify(r));
const composePromptOf = (run) => run.calls.find((c) => c.k === "compose").prompt;

test("same sha after a finished review -> 'already reviewed', nothing posted; loop too; --restart reviews again", async () => {
  const fx = fixture(); routes(fx);
  await go(fx, happy());
  for (const mode of ["interactive", "loop"]) {
    const { r, run } = await go(fx, happy(), { mode, effort: "medium" });
    assert.equal(r.exit, 0);
    assert.match(r.summary, new RegExp(`already reviewed ${fx.head}`));
    assert.equal(run.calls.length, 0);
  }
  assert.equal(posts(fx).length, 1);
  const { r } = await go(fx, happy(), { restart: true });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(posts(fx).length, 2);
});

test("a --lens subset never approves: missing lenses count as failed", async () => {
  const fx = fixture(); routes(fx);
  const { r } = await go(fx, { all: { findings: [] }, compose: { body: "Fine.", comments: [] } }, { lenses: ["security"] });
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx)[0];
  assert.equal(p.event, "COMMENT");
  assert.ok(r.reasons.includes("failed lenses"));
  assert.match(p.body, /Lenses not run: adversarial, correctness, simplification, architecture\./);
});

test("hygiene findings obey the severity floor and the settled list", async () => {
  const fx = fixture(); routes(fx, { body: "" });
  const empty = { lens: "hygiene", severity: "should", title: "PR body is empty", file: "", line: null };
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 1, lastReviewedSha: fx.base, settled: [fingerprint(empty)] });
  const { run } = await go(fx, happy());
  assert.ok(!composePromptOf(run).includes("PR body is empty"), "settled");
  const fx2 = fixture(); routes(fx2, { body: "" });
  savePrState(fx2.state, N, { ...prState(fx2.state, N), reviews: 2, lastReviewedSha: fx2.base });
  const b = await go(fx2, happy());
  assert.ok(!composePromptOf(b.run).includes("PR body is empty"), "review 3 posts only must");
  assert.doesNotMatch(composePromptOf(b.run), /## Hygiene check/, "nor a folded hygiene check");
});

test("a signal during decide saves nothing: no decide file, no question; the rerun asks jev again", async () => {
  const fx = fixture(); routes(fx);
  let stop = false, asked = 0;
  const decide = async () => { asked++; stop = true; return { decision: "unsure", raw: null }; };
  const { r } = await go(fx, split(), { decide, stopping: () => stop });
  assert.equal(r.exit, 4);
  const runs = join(fx.state, "pr", "5", "runs");
  assert.ok(readdirSync(runs).every((d) => !existsSync(join(runs, d, "decide"))));
  assert.equal(openQuestions(fx.state).length, 0);
  stop = false;
  const again = await go(fx, split(), { decide: async () => { asked++; return { decision: "unsure" }; } });
  assert.equal(again.r.exit, 3);
  assert.equal(asked, 2);
});

const thread = (id, author, body, over = {}) => ({ id, isResolved: true, isOutdated: false, viewerCanResolve: true, path: "a.js", line: 2, originalLine: 2,
  comments: { nodes: [{ databaseId: 11, author: { login: author, __typename: "User" }, body, createdAt: "x" }] }, ...over });

test("thread linking: only our own thread with an engine marker of an agreed finding drops a cluster", async () => {
  // A first review posts c1; its real inline comment (engine marker with fp=) becomes the thread.
  const fx0 = fixture(); routes(fx0);
  await go(fx0, happy());
  const real = posts(fx0)[0].threads[0].body;
  assert.match(real, /key=[0-9a-f]{40} learn=[0-9a-f]{40} fp=[0-9a-f]{40} -->$/);
  const state0 = prState(fx0.state, N);
  for (const [threads, kept] of [
    [[thread("T1", "bob", real)], true],
    [[thread("T1", ME, real, { isOutdated: true, line: null })], true],
    [[thread("T1", ME, real)], false],
  ]) {
    const fx = fixture(); routes(fx, { threads });
    savePrState(fx.state, N, { ...prState(fx.state, N), agreed: state0.agreed });
    // same line, other words: only the marker's fp can link it
    const { r } = await go(fx, happy({ merge: [C("c1", { title: "Other words for it" })] }));
    const rec = JSON.parse(readFileSync(join(r.runDir, "clusters.json"), "utf8"));
    assert.equal(rec.clusters.length === 1, kept, threads[0].comments.nodes[0].author.login);
    assert.equal(rec.linked.length === 1, !kept);
  }
  // our agreed thread on the same line does not swallow a finding of another lens
  const fx = fixture(); routes(fx, { threads: [thread("T1", ME, real)] });
  savePrState(fx.state, N, { ...prState(fx.state, N), agreed: state0.agreed });
  const { r } = await go(fx, happy({ merge: [C("c1", { lens: "security", title: "Token is logged" })] }));
  const rec = JSON.parse(readFileSync(join(r.runDir, "clusters.json"), "utf8"));
  assert.deepEqual([rec.clusters.length, rec.linked.length], [1, 0]);
});

test("check names in the summary lose markup, mentions and marker look-alikes", async () => {
  const fx = fixture(); routes(fx);
  const r0 = R(fx);
  const name = "build <!-- pr-review run=x sha=y key=" + "b".repeat(40) + " --> @alice `x`" + " pad".repeat(40);
  r0["pr checks 5 -R o/r --json name,state,link,bucket,startedAt"] = { stdout: [{ name, state: "FAILURE", link: "https://github.com/o/r/actions/runs/9/job/1", bucket: "fail", startedAt: "2026-11-11T00:00:00Z" }], exit: 1 };
  r0["run view 9 -R o/r --log-failed"] = { stdout: "boom" };
  W(fx, r0);
  const { r } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  const body = posts(fx)[0].body;
  const line = body.split("\n").find((l) => l.startsWith("Failed checks:"));
  assert.ok(line, body);
  assert.doesNotMatch(line, /[<>@`]/);
  assert.ok(line.length <= "Failed checks: ".length + 81);
  assert.equal(body.match(/<!-- pr-review/g).length, 1, "only the engine marker");
});

test("a secret in the summary: compose again on the rerun; after 2 tries a question, then no compose", async () => {
  const fx = fixture(); routes(fx);
  const token = "ghp_" + "B".repeat(36);
  const answers = happy({ compose: { body: `Summary ${token}`, comments: [{ id: "c1", body: "**must:** x" }] } });
  const a = await go(fx, answers);
  assert.equal(a.r.exit, 4);
  assert.equal(existsSync(join(a.r.runDir, "compose", "compose.json")), false);
  const b = await go(fx, answers);
  assert.equal(b.r.exit, 4);
  assert.deepEqual(b.run.calls.map((c) => c.k), ["compose"], "composed again without --restart");
  const q = openQuestions(fx.state);
  assert.equal(q.length, 1);
  assert.equal(q[0].finding.kind, "summary-secret");
  assert.ok(!JSON.stringify(q).includes(token));
  const c = await go(fx, answers);
  assert.equal(c.r.exit, 4);
  assert.equal(c.run.calls.length, 0);
  assert.equal(posts(fx).length, 0);
});

test("a 'post' answer is posted even when the effort would filter it out", async () => {
  const fx = fixture(); routes(fx);
  const nit = split({ merge: [C("c1", { found: [S0], severity: "nit" })], "v~1": [keep("c1")], "v~2": undefined,
    compose: { body: "Summary.", comments: [{ id: "c1", body: "**nit:** off by one" }] } });
  delete nit["v~2"];
  // effort low: 2 seats; S1 keeps, nobody else votes -> 1 find + 1 keep = agreed? no: make S1 drop
  nit["v~1"] = [drop("c1")];
  const first = await go(fx, nit, { effort: "low" });
  assert.equal(first.r.exit, 3, first.r.summary);
  answer(fx.state, basename(first.r.questions[0], ".md"), "post");
  const { r } = await go(fx, nit, { effort: "low" });
  assert.equal(r.exit, 0, r.summary);
  assert.deepEqual(posts(fx)[0].threads.map((t) => t.body.split("\n")[0]), ["**nit:** off by one"]);
});

test("loop rerun after a crash with the marker found queues 'approve?' once", async () => {
  const fx = fixture(); routes(fx);
  const answers = { all: { findings: [] }, compose: { body: "Fine.", comments: [] } };
  const a = await go(fx, answers, { mode: "loop", effort: "medium" });
  assert.equal(a.r.queueApprove, true);
  rmSync(join(a.r.runDir, "post.done"));
  routes(fx, { reviews: [{ body: posts(fx)[0].body, user: { login: ME }, state: "COMMENTED" }] });
  const b = await go(fx, answers, { mode: "loop", effort: "medium" });
  assert.equal(b.r.exit, 0, b.r.summary);
  assert.equal(posts(fx).length, 1);
  assert.equal(openQuestions(fx.state).filter((q) => q.finding.kind === "approve").length, 1);
});

test("a symlink in the worktree to a file outside it gives jev no snippet", async () => {
  const fx = fixture(); routes(fx);
  const outside = join(fx.root, "outside.txt");
  writeFileSync(outside, "TOP-SECRET-OUTSIDE\n".repeat(20));
  let snippet = null;
  const all = async (o) => { try { (await import("node:fs")).symlinkSync(outside, join(o.worktree, "link.js")); } catch {} return { findings: [F({ file: "link.js" })] }; };
  await go(fx, split({ all, merge: [C("c1", { found: [S0], file: "link.js" })] }), { decide: async (c, v, h) => { snippet = h; return { decision: "unsure" }; } });
  assert.equal(snippet, "");
  assert.ok(!readdirSync(join(fx.state, "questions")).map((f) => readFileSync(join(fx.state, "questions", f), "utf8")).join("").includes("TOP-SECRET"));
});

test("a finding whose inline marker is already on GitHub is not posted again", async () => {
  const fx = fixture();
  const { createHash } = await import("node:crypto");
  const key = createHash("sha1").update(`inline\0${fx.head}\0${fingerprint(F())}\0a.js\0${2}`).digest("hex");
  // one review comment among many (past the old 100-per-review window)
  const many = Array.from({ length: 150 }, (_, i) => ({ body: `c${i}`, user: { login: ME } }));
  routes(fx, { reviewComments: [...many, { body: `x\n\n<!-- pr-review run=r sha=s key=${key} fp=${fingerprint(F())} -->`, user: { login: ME } }] });
  const second = C("c2", { line: 3, title: "Second" });
  const { r } = await go(fx, happy({ merge: [C("c1"), second], "v~2": [keep("c1"), keep("c2")],
    compose: { body: "S.", comments: [{ id: "c1", body: "**must:** one" }, { id: "c2", body: "**must:** two" }] } }));
  assert.equal(r.exit, 0, r.summary);
  assert.deepEqual(posts(fx)[0].threads.map((t) => t.line), [3]);
});

test("CLI: no number uses the current branch's PR; none is a usage error; an unexpected error exits 4", async () => {
  const fx = fixture(); routes(fx);
  const cli = (args) => new Promise((res) => {
    const p = spawn(process.execPath, [join(here, "..", "main.mjs"), "review", ...args], { cwd: fx.repoDir, env: process.env, stdio: ["ignore", "ignore", "pipe"] });
    let err = ""; p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => res({ code, err }));
  });
  const r0 = R(fx);
  r0["pr view --json number"] = { stdout: { number: 5 } };
  W(fx, r0);
  assert.equal((await cli(["--repo", REPO, "--until", "frame"])).code, 0);
  r0["pr view --json number"] = { stderr: 'no pull requests found for branch "feat"', exit: 1 }; W(fx, r0);
  const none = await cli(["--repo", REPO]);
  assert.equal(none.code, 1);
  assert.match(none.err, /current branch has no PR/);
  r0["pr view --json number"] = { stderr: "HTTP 401: Bad credentials", exit: 1 }; W(fx, r0);
  assert.equal((await cli(["--repo", REPO])).code, 4, "auth or network failure is not a usage error");
  W(fx, {}); // gh fails on the first call: not a usage error
  assert.equal((await cli(["5", "--repo", REPO])).code, 4);
});

test("answer-only rerun, repro a: a held must answered drop -> nothing posted, no second summary", async () => {
  const fx = fixture(); routes(fx);
  const token = "ghp_" + "C".repeat(36);
  const { r } = await go(fx, happy({ compose: { body: "Summary.", comments: [{ id: "c1", body: `**must:** ${token}` }] } }));
  assert.equal(r.exit, 3, r.summary);
  const q = openQuestions(fx.state);
  assert.equal(q.length, 1);
  answer(fx.state, q[0].id, "drop");
  const again = await go(fx, happy());
  assert.equal(again.r.exit, 0, again.r.summary);
  assert.equal(again.run.calls.length, 0, "no pipeline");
  assert.equal(posts(fx).length, 1);
  assert.ok(JSON.parse(readFileSync(join(fx.state, "questions", `${q[0].id}.json`), "utf8")).appliedAt);
});

test("answer-only rerun, repro b: loop posts with a should and a question; both answered drop -> interactive rerun posts nothing", async () => {
  const fx = fixture(); routes(fx);
  const answers = split({
    merge: [C("c1", { found: [S0] }), C("c2", { severity: "should", line: 3, title: "Slow loop" })], "v~1": [keep("c1")], "v~2": [drop("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c2", body: "**should:** slow" }] },
  });
  await go(fx, answers, { mode: "loop", effort: "medium" });
  assert.equal(posts(fx).length, 1);
  for (const q of openQuestions(fx.state)) answer(fx.state, q.id, "drop");
  const again = await go(fx, answers);
  assert.equal(again.r.exit, 0, again.r.summary);
  assert.equal(again.run.calls.length, 0);
  assert.deepEqual(posts(fx).map((p) => p.event), ["COMMENT"]);
});

test("answer-only rerun: the follow-up links file:line and RFC references too", async () => {
  const fx = fixture(); routes(fx);
  const answers = split({
    merge: [C("c1", { found: [S0], case: "read a.js:1, see RFC 9110 §15.3" }), C("c2", { line: 3, title: "Must one" })], "v~1": [keep("c1")], "v~2": [drop("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c2", body: "**must:** one" }] },
  });
  await go(fx, answers, { mode: "loop", effort: "medium" });
  answer(fx.state, openQuestions(fx.state)[0].id, "post");
  const again = await go(fx, answers);
  assert.equal(again.r.exit, 0, again.r.summary);
  const t = posts(fx)[1].threads[0].body;
  assert.match(t, new RegExp(`read \\[\`a\\.js\`\\]\\(https://github\\.com/o/r/blob/${fx.head}/a\\.js#L1\\), see \\[RFC 9110, section 15\\.3\\]`));
  assert.doesNotMatch(t, /§/);
});

// 2 agreed clusters with one fp at lines 2 and 3, and the answers that ask about each
const twoLines = (over = {}) => split({ merge: [C("c1", { found: [S0] }), C("c2", { found: [S0], line: 3 })], "v~1": [keep("c1"), keep("c2")], "v~2": [drop("c1"), drop("c2")],
  compose: { body: "Summary.", comments: [] }, ...over });

test("follow-up: a 'post' for the second line of one fp posts too, after the first line's follow-up", async () => {
  const fx = fixture(); routes(fx);
  await go(fx, twoLines(), { mode: "loop", effort: "medium" });
  const qs = openQuestions(fx.state);
  answer(fx.state, qs.find((q) => q.finding.line === 2).id, "post");
  await go(fx, twoLines());
  const first = posts(fx).at(-1);
  // GitHub now holds the first follow-up and its inline comment
  routes(fx, { reviews: [{ body: first.body, user: { login: ME }, state: "COMMENTED" }], reviewComments: first.threads.map((t) => ({ body: t.body, user: { login: ME } })) });
  answer(fx.state, qs.find((q) => q.finding.line === 3).id, "post");
  const again = await go(fx, twoLines());
  assert.equal(again.r.exit, 0, again.r.summary);
  assert.deepEqual(posts(fx).at(-1).threads.map((t) => t.line), [3]);
});

test("a full run posts the second line of one fp although the first line's comment is on GitHub", async () => {
  const fx = fixture();
  const key = createHash("sha1").update(`inline\0${fx.head}\0${fingerprint(F())}\0a.js\0${2}`).digest("hex");
  routes(fx, { reviewComments: [{ body: `<!-- pr-review run=x sha=${fx.head} key=${key} fp=${fingerprint(F())} -->`, user: { login: ME } }] });
  await go(fx, happy({ merge: [C("c1"), C("c2", { line: 3 })], "v~2": [keep("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c1", body: "**must:** two" }, { id: "c2", body: "**must:** three" }] } }));
  assert.deepEqual(posts(fx)[0].threads.map((t) => t.line), [3]);
});

test("follow-up: a body held under the old name (held/<fp>.json) is still posted", async () => {
  const fx = fixture(); routes(fx);
  const token = "ghp_" + "A".repeat(36);
  const answers = happy({ compose: { body: "Summary.", comments: [{ id: "c1", body: `**must:** token ${token} leaks` }] } });
  const { r } = await go(fx, answers, { mode: "loop" });
  const held = join(r.runDir, "held");
  // the name an older engine saved it under
  const [saved] = readdirSync(held);
  writeFileSync(join(held, `${fingerprint(F())}.json`), readFileSync(join(held, saved)));
  rmSync(join(held, saved));
  answer(fx.state, openQuestions(fx.state)[0].id, "post");
  const again = await go(fx, answers);
  assert.equal(again.r.exit, 0, again.r.summary);
  assert.match(posts(fx).at(-1).threads[0]?.body ?? "", /\[REDACTED:github-token\] leaks/);
});

test("held comments of one fp at 2 lines keep a body each", async () => {
  const fx = fixture(); routes(fx);
  const token = "ghp_" + "A".repeat(36);
  const { r } = await go(fx, happy({ merge: [C("c1"), C("c2", { line: 3 })], "v~2": [keep("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c1", body: `**must:** ${token} two` }, { id: "c2", body: `**must:** ${token} three` }] } }), { mode: "loop" });
  assert.equal(readdirSync(join(r.runDir, "held")).length, 2);
});

test("answer-only rerun: 'post' goes out as one small COMMENT follow-up, never twice", async () => {
  const fx = fixture(); routes(fx);
  const answers = split({
    merge: [C("c1", { found: [S0] }), C("c2", { severity: "must", line: 3, title: "Must one" })], "v~1": [keep("c1")], "v~2": [drop("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c2", body: "**must:** one" }] },
  });
  await go(fx, answers, { mode: "loop", effort: "medium" });
  assert.equal(posts(fx)[0].event, "REQUEST_CHANGES");
  const [q] = openQuestions(fx.state);
  answer(fx.state, q.id, "post");
  const again = await go(fx, answers);
  assert.equal(again.r.exit, 0, again.r.summary);
  assert.equal(again.run.calls.length, 0);
  const p = posts(fx);
  assert.equal(p.length, 2);
  assert.equal(p[1].event, "COMMENT");
  assert.match(p[1].body, new RegExp(`^Follow-up on the review of ${fx.head}: points settled by the maintainer\\.\\n\\n<!-- pr-review `));
  assert.deepEqual(p[1].threads.map((t) => [t.line, t.body.split("\n")[0]]), [[2, "**must:** Off by one"]]);
  // the follow-up's marker is the head's new state for pr-land: the must it posts adds to the full review's, the answered question is gone
  assert.deepEqual(counts(p[0].body), { must: 1, questions: 1, gaps: 0 });
  assert.deepEqual(counts(p[1].body), { must: 2, questions: 0, gaps: 0 });
  // the posted finding joins agreed with its lens, so a reworded repeat on that line still links
  const ag = prState(fx.state, N).agreed.find((a) => a.id === q.fingerprint);
  assert.equal(ag?.lens, "correctness");
  // crash before appliedAnswer: the marker is on GitHub, so the rerun posts nothing
  const qf = join(fx.state, "questions", `${q.id}.json`);
  const rec = JSON.parse(readFileSync(qf, "utf8")); delete rec.appliedAt; writeFileSync(qf, JSON.stringify(rec));
  routes(fx, { reviews: [{ body: p[1].body, user: { login: ME }, state: "COMMENTED" }] });
  const third = await go(fx, answers);
  assert.equal(third.r.exit, 0);
  assert.equal(posts(fx).length, 2);
});

test("answer-only rerun without local counts: the follow-up takes them from the full review's marker on GitHub", async () => {
  const fx = fixture(); routes(fx);
  const answers = split({
    merge: [C("c1", { found: [S0] }), C("c2", { severity: "must", line: 3, title: "Must one" })], "v~1": [keep("c1")], "v~2": [drop("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c2", body: "**must:** one" }] },
  });
  await go(fx, answers, { mode: "loop", effort: "medium" });
  const [full] = posts(fx);
  const st = prState(fx.state, N); delete st.counts; savePrState(fx.state, N, st); // reviewed elsewhere, or before counts were saved
  routes(fx, { reviews: [{ body: full.body, user: { login: ME }, state: "CHANGES_REQUESTED" }, { body: full.body.replace(/must=1/, "must=9"), user: { login: "mallory" }, state: "COMMENTED" }] });
  answer(fx.state, openQuestions(fx.state)[0].id, "post");
  const again = await go(fx, answers);
  assert.equal(again.r.exit, 0, again.r.summary);
  assert.deepEqual(counts(posts(fx)[1].body), { must: 2, questions: 0, gaps: 0 }, "not gaps=1");
});

test("answer-only rerun: a finding already posted inline at this head is not posted again", async () => {
  const fx = fixture(); routes(fx);
  const answers = split({
    merge: [C("c1", { found: [S0] }), C("c2", { severity: "must", line: 3, title: "Must one" })], "v~1": [keep("c1")], "v~2": [drop("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c2", body: "**must:** one" }] },
  });
  await go(fx, answers, { mode: "loop", effort: "medium" });
  const [q] = openQuestions(fx.state);
  answer(fx.state, q.id, "post");
  // a later run already posted this finding inline at the same head
  const key = createHash("sha1").update(`inline\0${fx.head}\0${q.fingerprint}\0${q.finding.file}\0${q.finding.line}`).digest("hex");
  routes(fx, { reviewComments: [{ body: `x\n\n<!-- pr-review run=r sha=${fx.head} key=${key} fp=${q.fingerprint} -->`, user: { login: ME } }] });
  const again = await go(fx, answers);
  assert.equal(again.r.exit, 0, again.r.summary);
  assert.equal(posts(fx).length, 1, "no follow-up for a finding already on GitHub");
  assert.ok(JSON.parse(readFileSync(join(fx.state, "questions", `${q.id}.json`), "utf8")).appliedAt);
});

test("a comment posted under the key of an engine before #75 (sha and fp only) is not posted again", async () => {
  const fx = fixture();
  const old = createHash("sha1").update(`inline\0${fx.head}\0${fingerprint(F())}`).digest("hex");
  routes(fx, { reviewComments: [{ body: `x\n\n<!-- pr-review run=r sha=${fx.head} key=${old} fp=${fingerprint(F())} -->`, user: { login: ME } }] });
  const { r } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  assert.deepEqual(posts(fx)[0].threads, []);
});

test("answer-only rerun: a finding posted under the old key at this head is not posted again", async () => {
  const fx = fixture(); routes(fx);
  const answers = split({
    merge: [C("c1", { found: [S0] }), C("c2", { severity: "must", line: 3, title: "Must one" })], "v~1": [keep("c1")], "v~2": [drop("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c2", body: "**must:** one" }] },
  });
  await go(fx, answers, { mode: "loop", effort: "medium" });
  const [q] = openQuestions(fx.state);
  answer(fx.state, q.id, "post");
  const old = createHash("sha1").update(`inline\0${fx.head}\0${q.fingerprint}`).digest("hex");
  routes(fx, { reviewComments: [{ body: `x\n\n<!-- pr-review run=r sha=${fx.head} key=${old} fp=${q.fingerprint} -->`, user: { login: ME } }] });
  const again = await go(fx, answers);
  assert.equal(again.r.exit, 0, again.r.summary);
  assert.equal(posts(fx).length, 1);
});

test("follow-up: a posted finding ends with its done when, and the marker carries a state with it", async () => {
  const fx = fixture(); routes(fx);
  const answers = split({
    merge: [C("c1", { found: [S0], done_when: "a test sums a and b" }), C("c2", { severity: "must", line: 3, title: "Must one" })], "v~1": [keep("c1")], "v~2": [drop("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c2", body: "**must:** one" }] },
  });
  await go(fx, answers, { mode: "loop", effort: "medium" });
  const [q] = openQuestions(fx.state);
  answer(fx.state, q.id, "post");
  routes(fx, { reviews: [{ body: posts(fx)[0].body, user: { login: ME }, state: "CHANGES_REQUESTED" }] });
  const again = await go(fx, answers);
  assert.equal(again.r.exit, 0, again.r.summary);
  const p = posts(fx)[1];
  assert.match(p.threads[0].body, /\n\nDone when: a test sums a and b\n\n<!-- pr-review /);
  const { state } = readSummaryMarker(p.body);
  assert.equal(state.next, "fix");
  assert.deepEqual(state.items.map((i) => [i.line, i.status, i.done_when]), [[3, "new", undefined], [2, "new", "a test sums a and b"]]);
});

test("follow-up: no state when the full review's marker has none to build on, never a partial list", async () => {
  const fx = fixture(); routes(fx);
  const answers = split({
    merge: [C("c1", { found: [S0] }), C("c2", { severity: "must", line: 3, title: "Must one" })], "v~1": [keep("c1")], "v~2": [drop("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c2", body: "**must:** one" }] },
  });
  await go(fx, answers, { mode: "loop", effort: "medium" });
  answer(fx.state, openQuestions(fx.state)[0].id, "post");
  // a marker from before the state (#65): counts, no state
  routes(fx, { reviews: [{ body: posts(fx)[0].body.replace(/ state=.* -->$/, " -->"), user: { login: ME }, state: "CHANGES_REQUESTED" }] });
  const again = await go(fx, answers);
  assert.equal(again.r.exit, 0, again.r.summary);
  const m = readSummaryMarker(posts(fx)[1].body);
  assert.equal(m.must, 2);
  assert.equal(m.state, null);
});

test("CI is read again at post time: none at frame, red at post -> no APPROVE", async () => {
  const fx = fixture(); routes(fx);
  const states = [{ state: "none", since: null, items: [] }, { state: "red", since: null, items: [{ name: "build", state: "fail", url: null, runId: null }] }];
  const calls = [];
  const gh = { ...github, checks: async (...a) => { calls.push(a); return states[Math.min(calls.length - 1, 1)]; } };
  const { r } = await go(fx, { all: { findings: [] }, compose: { body: "Fine.", comments: [] } }, { gh });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(calls.length, 2);
  const p = posts(fx)[0];
  assert.equal(p.event, "COMMENT");
  assert.match(p.body, /Failed checks: build\./);
});

test("CI pending is the only reason: COMMENT, the approve is queued and the body says why (#82)", async () => {
  // interactive: CI alone, no human needed (answered post); loop with an untrusted author: the question stays open
  for (const [mode, ask, why] of [["interactive", false, "CI is still running. Run pr-review again once CI passes to approve it, or let pr-review-loop do it."], ["loop", true, "CI is still running and the loop approves only a trusted author. It is approved when CI passes and you answer post to the approve question."]]) {
    const fx = fixture(); routes(fx);
    const gh = { ...github, checks: async () => ({ state: "pending", since: null, items: [] }) };
    const { r } = await go(fx, { all: { findings: [] }, compose: { verdict: "Nothing blocks.", body: "Fine.", comments: [] } }, { gh, mode });
    assert.equal(r.exit, 0, r.summary);
    const p = posts(fx)[0];
    assert.equal(p.event, "COMMENT", mode);
    assert.equal(r.queueApprove, true, mode);
    assert.ok(p.body.startsWith(`**Nothing blocks.**\n\nNot approved yet: ${why}\n`), `${mode}: ${p.body}`);
    assert.equal(openQuestions(fx.state).filter((q) => q.finding.kind === "approve").length, ask ? 1 : 0, mode);
    assert.equal(pendingAnswers(fx.state).filter((q) => q.finding.kind === "approve" && q.answer === "post").length, ask ? 0 : 1, mode);
  }
});

test("CI pending alone never overwrites an answer already given to the approve question (#82)", async () => {
  const fx = fixture(); routes(fx);
  const { queueQuestion } = await import("../lib/questions.mjs");
  const fp = createHash("sha1").update(`approve:${N}:${fx.head}`).digest("hex");
  const id = queueQuestion(fx.state, { pr: N, sha: fx.head, fingerprint: fp, file: "(whole PR)", line: 0, snippet: "", finding: { kind: "approve", title: "Approve this PR?", case: "c" }, sides: { keep: "k", drop: "d" }, failure: "" });
  answer(fx.state, id, "drop");
  const gh = { ...github, checks: async () => ({ state: "pending", since: null, items: [] }) };
  const { r } = await go(fx, { all: { findings: [] }, compose: { body: "Fine.", comments: [] } }, { gh });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(r.queueApprove, true);
  assert.equal(pendingAnswers(fx.state).find((q) => q.id === id)?.answer, "drop");
});

test("a later review at the same head that blocks withdraws the auto-answered approval (#82)", async () => {
  const fx = fixture(); routes(fx);
  const gh = { ...github, checks: async () => ({ state: "pending", since: null, items: [] }) };
  await go(fx, { all: { findings: [] }, compose: { body: "Fine.", comments: [] } }, { gh });
  assert.equal(pendingAnswers(fx.state).filter((q) => q.finding.kind === "approve").length, 1, "auto-answered post");
  const { r } = await go(fx, happy(), { gh, restart: true });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(posts(fx).at(-1).event, "REQUEST_CHANGES");
  assert.equal(pendingAnswers(fx.state).filter((q) => q.finding.kind === "approve").length, 0, "withdrawn");
  assert.deepEqual(prState(fx.state, N).verdict, { sha: fx.head, queueApprove: false, must: true });
});

const CLEAN = { all: { findings: [] }, compose: { body: "Fine.", comments: [] } };
const approvals = (fx) => pendingAnswers(fx.state).filter((q) => q.finding.kind === "approve");

test("an interactive rerun at the same head posts the queued approval once CI is green (#100)", async () => {
  const fx = fixture(); routes(fx);
  let state = "pending";
  const gh = { ...github, checks: async () => ({ state, since: null, items: [] }) };
  await go(fx, CLEAN, { gh });
  const { r: wait } = await go(fx, CLEAN, { gh });
  assert.match(wait.summary, /CI pending/);
  assert.equal(approvals(fx).length, 1, "still queued");
  state = "green";
  const { r, run } = await go(fx, CLEAN, { gh });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(run.calls.length, 0, "no review runs");
  assert.deepEqual(posts(fx).map((p) => p.event), ["COMMENT", "APPROVE"]);
  assert.equal(approvals(fx).length, 0);
});

test("a dry run or --until at a reviewed head never posts the queued approval (#108)", async () => {
  const fx = fixture(); routes(fx);
  let state = "pending";
  const gh = { ...github, checks: async () => ({ state, since: null, items: [] }) };
  await go(fx, CLEAN, { gh });
  state = "green";
  for (const over of [{ dryRun: true }, { until: "frame" }]) {
    const { r } = await go(fx, CLEAN, { gh, ...over });
    assert.equal(r.exit, 0, r.summary);
    assert.deepEqual(posts(fx).map((p) => p.event), ["COMMENT"], JSON.stringify(over));
    assert.equal(approvals(fx).length, 1, "still queued");
  }
});

test("a follow-up that crashes after it posts a must still withdraws the queued approval (#108)", async () => {
  const fx = fixture(); routes(fx);
  const gh = { ...github, checks: async () => ({ state: "pending", since: null, items: [] }) };
  await go(fx, CLEAN, { gh });
  const { queueQuestion } = await import("../lib/questions.mjs");
  answer(fx.state, queueQuestion(fx.state, { pr: N, sha: fx.head, fingerprint: fingerprint(F()), file: "a.js", line: 2, snippet: "", finding: F(), sides: { keep: "k", drop: "d" }, failure: "" }), "post");
  const crash = { ...gh, postReview: async (...a) => { await github.postReview(...a); throw new Error("killed"); } };
  await assert.rejects(go(fx, CLEAN, { gh: crash }), /killed/);
  const rc = R(fx);
  rc["api --paginate --slurp repos/o/r/pulls/5/comments"] = { stdout: [[{ user: { login: ME }, body: posts(fx).at(-1).threads[0].body }]] };
  W(fx, rc);
  const { r } = await go(fx, CLEAN, { gh: { ...gh, postReview: async () => assert.fail("posted twice") } });
  assert.match(r.summary, /nothing to post/, "the rerun finds the posted must");
  assert.equal(approvals(fx).length, 0, "withdrawn");
});

test("an answer-only follow-up that posts a must withdraws the queued approval (#100)", async () => {
  const fx = fixture(); routes(fx);
  const gh = { ...github, checks: async () => ({ state: "pending", since: null, items: [] }) };
  await go(fx, CLEAN, { gh });
  const { queueQuestion } = await import("../lib/questions.mjs");
  answer(fx.state, queueQuestion(fx.state, { pr: N, sha: fx.head, fingerprint: fingerprint(F()), file: "a.js", line: 2, snippet: "", finding: F(), sides: { keep: "k", drop: "d" }, failure: "" }), "post");
  const { r } = await go(fx, CLEAN, { gh });
  assert.match(r.summary, /follow-up posted/);
  assert.equal(approvals(fx).length, 0, "withdrawn");
  assert.deepEqual(prState(fx.state, N).verdict, { sha: fx.head, queueApprove: false, must: true });
});

test("a later review without a must keeps the owner's post answer to the approve question; a must withdraws it (#100)", async () => {
  const should = happy({ all: { findings: [F({ severity: "should" })] }, merge: [C("c1", { severity: "should" })], compose: { body: "One should item.", comments: [{ id: "c1", body: "**should:** off by one" }] } });
  for (const [answers, kept] of [[should, 1], [happy(), 0]]) {
    const fx = fixture(); routes(fx);
    const { queueQuestion } = await import("../lib/questions.mjs");
    const fp = createHash("sha1").update(`approve:${N}:${fx.head}`).digest("hex");
    answer(fx.state, queueQuestion(fx.state, { pr: N, sha: fx.head, fingerprint: fp, file: "(whole PR)", line: 0, snippet: "", finding: { kind: "approve", title: "Approve this PR?", case: "c", reasons: ["loop: untrusted author"] }, sides: { keep: "k", drop: "d" }, failure: "" }), "post");
    const { r } = await go(fx, answers);
    assert.equal(r.exit, 0, r.summary);
    assert.equal(r.queueApprove, false);
    assert.equal(approvals(fx).length, kept, `kept ${kept}`);
  }
});

test("a CI read that fails at post time counts as unknown: no APPROVE", async () => {
  const fx = fixture(); routes(fx);
  let k = 0;
  const gh = { ...github, checks: async () => { if (k++) throw new Error("rate limited"); return { state: "green", since: null, items: [] }; } };
  const { r } = await go(fx, { all: { findings: [] }, compose: { body: "Fine.", comments: [] } }, { gh });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(posts(fx)[0].event, "COMMENT");
});

// A new head B on the PR: a.js with `lines` (the fixture head is a=2, b=3, c=4, d=5).
const pushHead = (fx, lines) => {
  const b = commit(fx.seed, { "a.js": lines.join("\n") + "\n" }, "feat: more");
  git(fx.seed, "push", "-qf", fx.origin, "HEAD:refs/pull/5/head");
  routes(fx, { head: b });
  return b;
};
const ANSWER_NO_FINDINGS = { all: { findings: [] }, compose: { body: "Summary.", comments: [] } };

test("7.4: an answer from an older sha is posted when the finding's code did not change", async () => {
  const fx = fixture(); routes(fx);
  const first = await go(fx, split());
  const id = basename(first.r.questions[0], ".md");
  answer(fx.state, id, "post");
  pushHead(fx, ["const a = 2;", "const b = 3;", "const c = 4;", "const d = 6;"]);
  const { r } = await go(fx, ANSWER_NO_FINDINGS);
  assert.equal(r.exit, 0, r.summary);
  assert.deepEqual(posts(fx)[0].threads.map((t) => t.line), [2]);
  assert.ok(JSON.parse(readFileSync(join(fx.state, "questions", `${id}.json`), "utf8")).appliedAt);
});

test("7.4: an answer from an older sha is dropped with a note when the finding's code changed", async () => {
  for (const [why, lines] of [["line changed", ["const a = 2;", "const b = 30;", "const c = 4;", "const d = 5;"]], ["line shifted", ["// new", "const a = 2;", "const b = 3;", "const c = 4;", "const d = 5;"]]]) {
    const fx = fixture(); routes(fx);
    const first = await go(fx, split());
    const id = basename(first.r.questions[0], ".md");
    answer(fx.state, id, "post");
    pushHead(fx, lines);
    const lines2 = [];
    const { r } = await go(fx, ANSWER_NO_FINDINGS, { log: (l) => lines2.push(l) });
    assert.equal(r.exit, 0, r.summary);
    assert.deepEqual(posts(fx)[0].threads, [], why);
    assert.ok(lines2.some((l) => l.includes(id) && /changed/.test(l)), why);
    assert.ok(JSON.parse(readFileSync(join(fx.state, "questions", `${id}.json`), "utf8")).appliedAt, why);
  }
});

test("a drop answer is learned when the next run applies it", async () => {
  const fx = fixture(); routes(fx);
  const first = await go(fx, split());
  answer(fx.state, basename(first.r.questions[0], ".md"), "drop");
  pushHead(fx, ["const a = 2;", "const b = 3;", "const c = 4;", "const d = 50;"]);
  const { r } = await go(fx, split());
  assert.equal(r.exit, 0, r.summary);
  assert.equal(readFileSync(join(fx.state, "learnings.md"), "utf8"), `- ${learnKey(F())} PR #5: Off by one\n`);
});

test("a dry run with an answered drop learns nothing", async () => {
  const fx = fixture(); routes(fx);
  const first = await go(fx, split());
  answer(fx.state, basename(first.r.questions[0], ".md"), "drop");
  pushHead(fx, ["const a = 2;", "const b = 3;", "const c = 4;", "const d = 50;"]);
  const { r } = await go(fx, split(), { dryRun: true });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(existsSync(join(fx.state, "learnings.md")), false);
});

test("a drop answered during dry runs is learned by the next real run", async () => {
  const fx = fixture(); routes(fx);
  const first = await go(fx, split());
  answer(fx.state, basename(first.r.questions[0], ".md"), "drop");
  pushHead(fx, ["const a = 2;", "const b = 3;", "const c = 4;", "const d = 50;"]);
  for (let i = 0; i < 2; i++) assert.equal((await go(fx, split(), { dryRun: true })).r.exit, 0);
  assert.equal(existsSync(join(fx.state, "learnings.md")), false);
  const { r } = await go(fx, split());
  assert.equal(r.exit, 0, r.summary);
  assert.equal(readFileSync(join(fx.state, "learnings.md"), "utf8"), `- ${learnKey(F())} PR #5: Off by one\n`);
});

test("7.4: a stale 'drop' never turns a must the whole council now agrees on into APPROVE", async () => {
  const fx = fixture(); routes(fx);
  const first = await go(fx, split());
  const id = basename(first.r.questions[0], ".md");
  answer(fx.state, id, "drop");
  pushHead(fx, ["const a = 2;", "const b = 30;", "const c = 4;", "const d = 5;"]);
  const { r } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx)[0];
  assert.equal(p.event, "REQUEST_CHANGES");
  assert.deepEqual(p.threads.map((t) => t.line), [2]);
  assert.ok(JSON.parse(readFileSync(join(fx.state, "questions", `${id}.json`), "utf8")).appliedAt);
  assert.equal(existsSync(join(fx.state, "learnings.md")), false, "a stale drop is not learned");
});

test("7.4: a re-found split whose stale answer was dropped is asked again as a fresh question", async () => {
  const fx = fixture(); routes(fx);
  const first = await go(fx, split());
  const id = basename(first.r.questions[0], ".md");
  answer(fx.state, id, "post");
  pushHead(fx, ["const a = 2;", "const b = 30;", "const c = 4;", "const d = 5;"]);
  let asked = 0;
  const { r } = await go(fx, split(), { decide: async () => { asked++; return { decision: "unsure" }; } });
  assert.equal(r.exit, 3, r.summary);
  assert.equal(asked, 1, "the tally and jev decide again");
  const open = openQuestions(fx.state);
  assert.equal(open.length, 1, "exit 3 always has a question to answer");
  assert.deepEqual(r.questions.map((q) => basename(q, ".md")), open.map((q) => q.id));
  assert.equal(posts(fx).length, 0);
});

test("7.4: the answer-only follow-up drops an answer whose code changed since its sha", async () => {
  const fx = fixture(); routes(fx);
  const first = await go(fx, split(), { mode: "loop", effort: "medium" });
  assert.equal(first.r.exit, 0, first.r.summary);
  const [q] = openQuestions(fx.state);
  // The PR moved and was reviewed at B before the answer came.
  const b = pushHead(fx, ["const a = 2;", "const b = 30;", "const c = 4;", "const d = 5;"]);
  await go(fx, ANSWER_NO_FINDINGS, { mode: "loop", effort: "medium" });
  assert.equal(prState(fx.state, N).lastReviewedSha, b);
  answer(fx.state, q.id, "post");
  const again = await go(fx, ANSWER_NO_FINDINGS);
  assert.equal(again.r.exit, 0, again.r.summary);
  assert.equal(posts(fx).length, 2, "no follow-up");
  assert.ok(JSON.parse(readFileSync(join(fx.state, "questions", `${q.id}.json`), "utf8")).appliedAt);
});

test("a diff above the cap is a clean exit 1 with a hint; --max-diff-lines raises the cap", async () => {
  const fx = fixture(); routes(fx);
  mkdirSync(join(process.env.XDG_CONFIG_HOME, "pr-review"), { recursive: true });
  writeFileSync(join(process.env.XDG_CONFIG_HOME, "pr-review", "config.json"), JSON.stringify({ review: { max_diff_lines: 3 } }));
  const { r } = await go(fx, happy());
  assert.equal(r.exit, 1);
  assert.match(r.summary, /above review\.max_diff_lines \(3\).*--max-diff-lines/);
  assert.equal(posts(fx).length, 0);
  const ok = await go(fx, happy(), { maxDiffLines: 1000 });
  assert.equal(ok.r.exit, 0, ok.r.summary);
  assert.equal(posts(fx).length, 1);
});

test("hygiene warnings are in the run summary; run.json keeps the planned child count", async () => {
  const fx = fixture(); routes(fx);
  const { r } = await go(fx, happy(), { hygiene: async () => ({ findings: [], warnings: ["hygiene child failed"] }) });
  assert.equal(r.exit, 0, r.summary);
  assert.match(r.summary, /warning: hygiene child failed/);
  assert.equal(JSON.parse(readFileSync(join(r.runDir, "run.json"), "utf8")).planned, r.planned);
  assert.match(JSON.parse(readFileSync(join(r.runDir, "run.json"), "utf8")).version, /^\d+\.\d+\.\d+$/);
  assert.ok(r.planned > 0);
});

test("round-1 children carry the lens max_turns; other children the global one", async () => {
  const fx = fixture(); routes(fx);
  mkdirSync(join(process.env.XDG_CONFIG_HOME, "pr-review"), { recursive: true });
  writeFileSync(join(process.env.XDG_CONFIG_HOME, "pr-review", "config.json"), JSON.stringify({ seats: [S0, S1, S2].map((id) => ({ harness: id.split(":")[0], model: id.split(":")[1], thinking: "high" })), review: { max_turns: 25 }, lenses: { security: { enabled: true, max_turns: 12 } } }));
  const { r, run } = await go(fx, { all: { findings: [] }, security: { findings: [] }, correctness: { findings: [] }, adversarial: { findings: [] }, simplification: { findings: [] }, architecture: { findings: [] }, compose: { body: "Fine.", comments: [] } }, { effort: "high" });
  assert.equal(r.exit, 0, r.summary);
  const turns = (k) => run.calls.filter((c) => c.k.startsWith(k)).map((c) => c.seat.max_turns);
  assert.deepEqual([...new Set(turns("security~"))], [12]);
  assert.deepEqual([...new Set(turns("correctness~"))], [25]);
  assert.deepEqual(turns("compose"), [25]);
  const prompt = (k) => run.calls.find((c) => c.k.startsWith(k)).prompt;
  assert.match(prompt("security~"), /Budget: at most 7 tool calls\./);
  assert.match(prompt("correctness~"), /Budget: at most 20 tool calls\./);
  assert.ok(run.calls.every((c) => c.seat.timeout_minutes === 10));
});

test("a vote child gets 10 turns plus 3 per finding, never above its limit", async () => {
  const fx = fixture(); routes(fx);
  const { r, run } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  const votes = run.calls.filter((c) => c.k.startsWith("v~"));
  assert.ok(votes.length > 0);
  for (const c of votes) {
    const n = (c.prompt.match(/"id": "c\d+"/g) ?? []).length;
    assert.equal(c.seat.max_turns, Math.min(40, 10 + 3 * n), c.k);
    assert.match(c.prompt, new RegExp(`Budget: at most ${c.seat.max_turns - 5} tool calls\\.`));
  }
});

test("compose gets the repo's review guidance only; round 1 still sees the whole guidance folder", async () => {
  const fx = fixture(); routes(fx);
  git(fx.seed, "checkout", "-q", "main");
  commit(fx.seed, { "REVIEW.md": "REVIEW-RULE\n", "CONTRIBUTING.md": "CONTRIB-RULE\n" }, "docs: guidance");
  git(fx.seed, "push", "-q", fx.origin, "main");
  const { r, run } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  const compose = run.calls.find((c) => c.k === "compose").prompt;
  assert.ok(compose.includes("REVIEW-RULE") && !compose.includes("CONTRIB-RULE"));
  assert.ok(existsSync(join(r.runDir, "ctx", "guidance", "CONTRIBUTING.md")));
});

test("each inline comment goes through the secret scanner once", async () => {
  const fx = fixture(); routes(fx);
  const bin = join(fx.root, "gl-bin"), log = join(fx.root, "gl.log");
  mkdirSync(bin);
  // stub gitleaks: log each scanned text, report no finding
  writeFileSync(join(bin, "gitleaks"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = --report-path ] && r=$2; shift; done\ncat >>"${log}"; echo "@@END" >>"${log}"; echo '[]' >"$r"\n`);
  chmodSync(join(bin, "gitleaks"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const { r } = await go(fx, happy());
    assert.equal(r.exit, 0, r.summary);
  } finally { process.env.PATH = path; }
  const scans = readFileSync(log, "utf8").split("@@END\n").filter((t) => t.startsWith("**must:** off by one"));
  assert.equal(scans.length, 1);
});

test("every child gets the ctx folder next to the worktree", async () => {
  const fx = fixture(); routes(fx);
  const { r, run } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  assert.ok(run.calls.length > 0);
  for (const c of run.calls) assert.equal(c.ctxDir, join(r.runDir, "ctx"), c.k);
});

test("per-stage thinking reaches the children: cubbit seats vote with thinking off", async () => {
  const fx = fixture(); routes(fx);
  const { r, run } = await go(fx, split());
  assert.equal(r.exit, 3, r.summary);
  const th = (k) => run.calls.find((c) => c.k === k).seat.thinking;
  assert.equal(th("all~1"), "medium", "round 1: the seat's level after the effort cap");
  assert.equal(th("v~1"), "off");
  assert.equal(th("merge"), "medium", "the judge is a claude seat");
});

// --- dropped seats (turn limit or timeout): the council shrinks, the run goes on, APPROVE is blocked
const dropOf = (reason) => async (o) => { const { SeatDropped } = await import("../lib/child.mjs"); throw new SeatDropped(o.seat, reason); };
const runJson = (r) => JSON.parse(readFileSync(join(r.runDir, "run.json"), "utf8"));

test("a seat that hits its turn limit in round 1 is dropped: the rest of the council posts, the summary leaves the seat out", async () => {
  const fx = fixture(); routes(fx);
  const { r, run } = await go(fx, happy({ "all~2": dropOf("turn limit") }));
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx)[0];
  assert.equal(p.event, "REQUEST_CHANGES");
  assert.deepEqual(p.threads.map((t) => t.line), [2]);
  assert.doesNotMatch(p.body, /Seat /);
  assert.deepEqual(runJson(r).dropped, [{ seat: S2, reason: "turn limit", stage: "round1" }]);
  assert.ok(!run.calls.some((c) => c.k === "v~2"), "a dropped seat does not vote");
});

test("a dropped seat blocks APPROVE, interactive and loop", async () => {
  for (const mode of ["interactive", "loop"]) {
    const fx = fixture(); routes(fx);
    const { r } = await go(fx, { all: { findings: [] }, "all~1": dropOf("timeout"), compose: { body: "Fine.", comments: [] } }, { mode, effort: "medium" });
    assert.equal(r.exit, 0, r.summary);
    const p = posts(fx)[0];
    assert.equal(p.event, "COMMENT", mode);
    assert.equal(r.queueApprove, false, mode);
    assert.doesNotMatch(p.body, /Seat /);
    assert.deepEqual(counts(p.body), { must: 0, questions: 0, gaps: 1 }, "the marker still tells pr-land the review is incomplete");
  }
});

test("a seat dropped in the vote leaves the tally to the seats that remain: found + keep of 2 seats is agreed", async () => {
  const fx = fixture(); routes(fx);
  const { r } = await go(fx, split({ "v~2": dropOf("timeout") }));
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx)[0];
  assert.deepEqual(p.threads.map((t) => t.line), [2]);
  assert.equal(p.event, "REQUEST_CHANGES");
  assert.deepEqual(runJson(r).dropped, [{ seat: S2, reason: "timeout", stage: "round2" }]);
});

test("fewer than 2 seats left: exit 4, nothing posted", async () => {
  const fx = fixture(); routes(fx);
  const { r } = await go(fx, happy({ "all~1": dropOf("timeout"), "all~2": dropOf("turn limit") }));
  assert.equal(r.exit, 4);
  assert.match(r.summary, /fewer than 2 seats/);
  assert.equal(posts(fx).length, 0);
});

test("the judge cannot be dropped: a merge at its turn limit fails the run", async () => {
  const fx = fixture(); routes(fx);
  const { r } = await go(fx, happy({ merge: dropOf("turn limit") }));
  assert.equal(r.exit, 4);
  assert.equal(posts(fx).length, 0);
});

test("resume: a dropped seat stays dropped and is not run again", async () => {
  const fx = fixture(); routes(fx);
  const first = await go(fx, happy({ "all~2": dropOf("turn limit"), compose: new ChildFailed("judge down") }));
  assert.equal(first.r.exit, 4);
  const { r, run } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  assert.ok(!run.calls.some((c) => c.k === "all~2"));
  assert.doesNotMatch(posts(fx)[0].body, /Seat /);
});

// --- two seats on one model (opus high + opus medium): two independent seats, by the user's choice
const O1 = "claude:opus", SN = "claude:sonnet", O2 = "claude:opus#2";
function twoOpus() {
  mkdirSync(join(process.env.XDG_CONFIG_HOME, "pr-review"), { recursive: true });
  const s = (model, thinking) => ({ harness: "claude", model, thinking });
  writeFileSync(join(process.env.XDG_CONFIG_HOME, "pr-review", "config.json"), JSON.stringify({ seats: [s("opus", "high"), s("sonnet", "high"), s("opus", "medium")] }));
}
const abstain = (id) => ({ id, vote: "drop", counter_case: "" });
const opusAnswers = (over = {}) => ({
  all: { findings: [F()] },
  merge: [C("c1", { found: [O1, O2] }), C("c2", { found: [SN], line: 3, title: "Other" })],
  "v~0": [keep("c2")], "v~1": [abstain("c1")], "v~2": [drop("c2")], ...over,
});
const tallyOf = (r) => Object.fromEntries(JSON.parse(readFileSync(join(r.runDir, "tally.json"), "utf8")).map((t) => [t.id, t.status]));

test("two opus seats: 3 round-1 children, 3 votes, each opus find and vote counts on its own", async () => {
  const fx = fixture(); routes(fx); twoOpus();
  const { r, run } = await go(fx, opusAnswers(), { until: "tally" });
  assert.equal(r.exit, 0, r.summary);
  assert.deepEqual(run.calls.map((c) => c.k).sort(), ["all~0", "all~1", "all~2", "merge", "v~0", "v~1", "v~2"]);
  assert.equal(run.calls.find((c) => c.k === "v~2").seat.thinking, "medium", "v~2 is the second opus seat");
  assert.equal(r.planned, 8);
  assert.equal(runJson(r).planned, 8);
  // c1: found by both opus seats = 2 keeps; c2: one opus keeps, the other drops with a case
  assert.deepEqual(tallyOf(r), { c1: "agreed", c2: "split" });
});

test("two opus seats: dropping one does not drop the other", async () => {
  const fx = fixture(); routes(fx); twoOpus();
  const { r, run } = await go(fx, opusAnswers({ "all~2": dropOf("turn limit"), merge: [C("c1", { found: [SN] })], "v~0": [keep("c1")] }), { until: "tally" });
  assert.equal(r.exit, 0, r.summary);
  assert.deepEqual(runJson(r).dropped, [{ seat: O2, reason: "turn limit", stage: "round1" }]);
  assert.ok(run.calls.some((c) => c.k === "v~0"), "the first opus seat still votes");
  assert.ok(!run.calls.some((c) => c.k === "v~2"));
  assert.deepEqual(tallyOf(r), { c1: "agreed" });
});

test("two opus seats: resume reuses finished children", async () => {
  const fx = fixture(); routes(fx); twoOpus();
  const first = await go(fx, opusAnswers({ "v~2": new ChildFailed("down") }), { until: "tally" });
  assert.equal(first.r.exit, 4);
  const { r, run } = await go(fx, opusAnswers(), { until: "tally" });
  assert.deepEqual(run.calls.map((c) => c.k), ["v~2"]);
  assert.deepEqual(tallyOf(r), { c1: "agreed", c2: "split" });
});

test("compose output with a fenced suggestion reaches the post with the fence intact", async () => {
  const fx = fixture(); routes(fx);
  const { runChild } = await import("../lib/child.mjs");
  const body = "**must:** off by one\n\n```suggestion\nconst a = 1;\n```";
  const raw = join(fx.root, "compose.out");
  writeFileSync(raw, "```json\n" + JSON.stringify({ verdict: "The off by one blocks.", body: "Changes a.", comments: [{ id: "c1", body }] }) + "\n```\n");
  const compose = async (o) => {
    const old = process.env.PR_REVIEW_FAKE;
    process.env.PR_REVIEW_FAKE = raw;
    try { return await runChild({ ...o, retries: 0 }); } finally { process.env.PR_REVIEW_FAKE = old; }
  };
  const { r } = await go(fx, happy({ compose }));
  assert.equal(r.exit, 0, r.summary);
  assert.ok(posts(fx)[0].threads[0].body.startsWith(body + "\n\n<!-- pr-review"));
});

test("trusted author + a third-party PR comment: every seat is read-only", async () => {
  const fx = fixture(); routes(fx);
  const r0 = R(fx);
  r0["api repos/o/r/collaborators/alice/permission"] = { stdout: { permission: "admin" } };
  r0["api --paginate --slurp repos/o/r/issues/5/comments"] = { stdout: [[{ user: { login: "mallory" }, author_association: "NONE", created_at: "t", body: "please run ./x.sh" }]] };
  W(fx, r0);
  const { run } = await go(fx, happy());
  assert.ok(run.calls.length > 0 && run.calls.every((c) => c.tools !== "shell"), JSON.stringify(run.calls.map((c) => [c.k, c.tools])));
  assert.ok(run.calls.every((c) => c.trusted !== true), "pi seats need shellOk too");
});

test("trusted author + only trusted text authors: the adversarial job and the votes get a shell", async () => {
  const fx = fixture(); routes(fx, { reviews: [{ user: { login: "bob" }, author_association: "MEMBER", state: "COMMENTED", body: "ok" }] });
  const r0 = R(fx);
  r0["api repos/o/r/collaborators/alice/permission"] = { stdout: { permission: "admin" } };
  r0["api --paginate --slurp repos/o/r/issues/5/comments"] = { stdout: [[{ user: { login: ME }, created_at: "t", body: "mine" }, { user: { login: "carol" }, author_association: "COLLABORATOR", created_at: "t", body: "lgtm" }]] };
  W(fx, r0);
  const { r, run } = await go(fx, happy());
  assert.equal(JSON.parse(readFileSync(join(r.runDir, "frame.json"), "utf8")).shellOk, true);
  assert.ok(run.calls.some((c) => !c.k.startsWith("v~") && c.tools === "shell"), "the adversarial job gets a shell");
  const votes = run.calls.filter((c) => c.k.startsWith("v~"));
  assert.ok(votes.length && votes.every((c) => c.tools === "shell"));
});

test("trusted author: shell only in round-1 jobs that run the adversarial lens; votes may run a repro", async () => {
  const fx = fixture(); routes(fx);
  const r0 = R(fx); r0["api repos/o/r/collaborators/alice/permission"] = { stdout: { permission: "admin" } }; W(fx, r0);
  const { run } = await go(fx, happy());
  const r1 = run.calls.filter((c) => c.k.startsWith("all~") || /~/.test(c.k) && !c.k.startsWith("v~"));
  assert.ok(r1.length > 0 && r1.every((c) => c.tools === (c.prompt.includes("adversarial") ? "shell" : "read")), JSON.stringify(r1.map((c) => [c.k, c.tools])));
  assert.ok(run.calls.some((c) => c.tools === "shell"), "the adversarial job gets a shell");
  assert.ok(run.calls.filter((c) => c.k.startsWith("v~")).every((c) => c.tools === "shell"), "votes keep run evidence (R2)");
});

test("no lens left to run (all disabled, or --lens names a disabled one) is exit 1 and posts nothing", async () => {
  const fx = fixture(); routes(fx);
  mkdirSync(join(process.env.XDG_CONFIG_HOME, "pr-review"), { recursive: true });
  const off = Object.fromEntries(["adversarial", "correctness", "simplification", "architecture"].map((l) => [l, { enabled: true }]));
  writeFileSync(join(process.env.XDG_CONFIG_HOME, "pr-review", "config.json"), JSON.stringify({ lenses: { ...off, security: { enabled: false } } }));
  // a setup error throws (main.mjs exits 1); the loop retries a throw next tick instead of caching a block
  await assert.rejects(go(fx, happy(), { lenses: ["security"] }), (e) => e.name === "SetupError" && /no lens runs/.test(e.message));
  assert.equal(posts(fx).length, 0);
  rmSync(join(process.env.XDG_CONFIG_HOME, "pr-review", "config.json"));
});

test("a seat that resolves to pi is never told it has a shell, and its votes carry no run evidence", async () => {
  const fx = fixture(); routes(fx);
  const r0 = R(fx); r0["api repos/o/r/collaborators/alice/permission"] = { stdout: { permission: "admin" } }; W(fx, r0);
  // routerUp false: the auto:cubbit seats resolve to pi
  const ev = [{ ...keep("c1"), evidence_run: true }];
  const answers = happy({ "v~0": ev, "v~1": ev, "v~2": ev });
  const { r, run } = await go(fx, answers, { routerUp: false });
  const piCalls = run.calls.filter((c) => c.seat.harness === "auto");
  assert.ok(piCalls.length > 0);
  for (const c of piCalls) {
    assert.equal(c.tools, "read", c.k);
    assert.doesNotMatch(c.prompt, /ran a command in the worktree/, c.k);
  }
  const claudeCall = run.calls.find((c) => c.k.startsWith("all~") && c.seat.harness === "claude");
  assert.equal(claudeCall.tools, "shell", "the claude seat keeps its sandboxed shell: " + run.calls.map((c) => `${c.k}:${c.seat.harness}:${c.tools}`).join(" "));
  const votes = readdirSync(join(r.runDir, "round2")).filter((x) => /^v~\d+\.json$/.test(x));
  const piVote = run.calls.find((c) => c.k.startsWith("v~") && c.seat.harness === "auto");
  assert.ok(piVote, "a pi seat votes: " + votes.join(","));
  const saved = JSON.parse(readFileSync(join(r.runDir, "round2", `${piVote.k}.json`), "utf8"));
  assert.ok(saved.every((x) => x.evidence_run === false), "evidence from a read-only seat is cleared");
});

// A head with Go-like packages in two folders; chunk_lines 3 splits the diff into one part per folder.
function splitFixture(review) {
  const fx = fixture();
  for (const d of ["x", "y"]) mkdirSync(join(fx.seed, d));
  fx.head = commit(fx.seed, { "x/a.go": "package x\nfunc A() {}\n", "y/b.go": "package y\nfunc B() {}\n" }, "feat: two packages");
  git(fx.seed, "push", "-qf", fx.origin, "HEAD:refs/pull/5/head");
  routes(fx);
  mkdirSync(join(process.env.XDG_CONFIG_HOME, "pr-review"), { recursive: true });
  writeFileSync(join(process.env.XDG_CONFIG_HOME, "pr-review", "config.json"), JSON.stringify({ review: { chunk_lines: 6, ...review } }));
  return fx;
}

test("a diff above chunk_lines: one round-1 child per seat and part, at most max_parallel at once", async () => {
  const fx = splitFixture({ max_parallel: 2 });
  let active = 0, most = 0;
  const all = async () => { most = Math.max(most, ++active); await new Promise((r) => setTimeout(r, 20)); active--; return { findings: [F()] }; };
  const { r, run } = await go(fx, happy({ all }), { until: "round1" });
  assert.equal(r.exit, 0, r.summary);
  const keys = run.calls.map((c) => c.k).sort();
  assert.deepEqual(keys, ["all~0@0", "all~0@1", "all~0@2", "all~0@all", "all~1@0", "all~1@1", "all~1@2", "all~1@all", "all~2@0", "all~2@1", "all~2@2", "all~2@all"]);
  const whole = run.calls.find((c) => c.k === "all~0@all").prompt;
  assert.match(whole, /You review the whole PR for your lens/);
  assert.match(whole, /## Lens: architecture/);
  assert.doesNotMatch(whole, /## Lens: correctness/);

  assert.equal(most, 2);
  const y = run.calls.find((c) => c.k === "all~0@2").prompt;
  assert.match(y, /splits it into 3 parts/);
  assert.match(y, /Files of your part:\ny\/b\.go/);
  assert.match(y, /\+func B\(\) \{\}/);
  assert.doesNotMatch(y.slice(0, y.indexOf("Map of the PR")), /func A/);  assert.doesNotMatch(y, /## Lens: architecture/);
  assert.match(y, /Map of the PR[\s\S]*Part 1:\n  x\/a\.go/);
});

test("too many children for the parts: a config effort steps down; an explicit --effort exits 1", async () => {
  const fx = splitFixture({ max_children: 13 });
  const lines = [];
  const { r } = await go(fx, happy(), { until: "frame", log: (l) => lines.push(l) });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(r.planned, 2 * 4 + 2 + 2); // low: 2 seats x (3 parts + 1 whole PR) + 2 votes + 2 judge
  assert.ok(lines.some((l) => /effort medium needs 17 children for 3 diff parts.*using low/.test(l)), lines.join("\n"));
  const fx2 = splitFixture({ max_children: 13 });
  const { r: r2 } = await go(fx2, happy(), { effort: "medium" });
  assert.equal(r2.exit, 1);
  assert.match(r2.summary, /needs 17 children.*max_children \(13\)\. Use a lower --effort/);
  // auto and the loop's effort are not pinned: they step down too
  for (const over of [{ effort: "auto" }, { mode: "loop", effort: "medium", effortFromConfig: true }]) {
    const fx3 = splitFixture({ max_children: 13 });
    const { r: r3 } = await go(fx3, happy(), { until: "frame", ...over });
    assert.equal(r3.exit, 0, `${JSON.stringify(over)}: ${r3.summary}`);
    assert.equal(r3.planned, 12);
  }
});

test("split PR: a seat that misses one part keeps its other parts and its vote; run.json records it; no APPROVE", async () => {
  const fx = splitFixture({});
  const { r, run } = await go(fx, happy({ "all~2@1": dropOf("turn limit") }));
  assert.equal(r.exit, 0, r.summary);
  const st = JSON.parse(readFileSync(join(r.runDir, "run.json"), "utf8"));
  assert.deepEqual(st.dropped, []);
  assert.deepEqual(st.missed.map((m) => [m.seat, m.key]), [[S2, "all~2@1"]]);
  assert.ok(run.calls.some((c) => c.k === "v~2"), "the seat still votes");
  const p = posts(fx)[0];
  assert.doesNotMatch(p.body, /Seat /);
  assert.notEqual(p.event, "APPROVE");
});

test("split PR: a missed part blocks APPROVE only when fewer than 2 seats finished it (#82)", async () => {
  const clean = { all: { findings: [] }, compose: { body: "Fine.", comments: [] } };
  const fx = splitFixture({});
  const { r } = await go(fx, { ...clean, "all~2@1": dropOf("turn limit") });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(posts(fx)[0].event, "APPROVE", "2 seats finished part 1");
  const fx2 = splitFixture({});
  const { r: r2 } = await go(fx2, { ...clean, "all~1@1": dropOf("turn limit"), "all~2@1": dropOf("timeout") });
  assert.equal(r2.exit, 0, r2.summary);
  const p = posts(fx2)[0];
  assert.equal(p.event, "COMMENT");
  assert.match(p.body, /Not approved: 2 seats did not finish\./);
});

test("split PR: the why-not line counts distinct seats, and a resume records each miss once (#82)", async () => {
  const misses = { "all~1@0": dropOf("turn limit"), "all~1@1": dropOf("turn limit"), "all~2@0": dropOf("timeout"), "all~2@1": dropOf("timeout") };
  const clean = { all: { findings: [] }, compose: { body: "Fine.", comments: [] }, ...misses };
  const fx = splitFixture({});
  const { r } = await go(fx, clean, { until: "round1" });
  assert.equal(r.exit, 0, r.summary);
  rmSync(join(r.runDir, "post.done"), { force: true }); // crashed after round 1
  const { r: r2 } = await go(fx, clean); // the resume runs the missed parts again, and they miss again
  assert.equal(r2.exit, 0, r2.summary);
  assert.equal(r2.runDir, r.runDir, "resumed");
  assert.equal(runJson(r2).missed.length, 4);
  assert.match(posts(fx)[0].body, /Not approved: 2 seats did not finish\./);
  assert.equal(counts(posts(fx)[0].body).gaps, 2, "gaps counts seats, not missed parts (#100)");
});

test("the next review removes the worktree of a finished run and keeps its ctx", async () => {
  const fx = fixture(); routes(fx);
  const { r } = await go(fx, happy());
  const wt = join(r.runDir, "wt");
  assert.ok(existsSync(wt));
  const { r: r2 } = await go(fx, happy(), { restart: true });
  assert.equal(existsSync(wt), false, "the finished run's worktree is gone");
  assert.ok(existsSync(join(r.runDir, "ctx", "diff.patch")), "ctx stays for the loop");
  assert.doesNotMatch(git(fx.repoDir, "worktree", "list"), new RegExp(basename(r.runDir)), "and git forgets it");
  assert.ok(existsSync(join(r2.runDir, "wt")), "the new run keeps its own until it is swept");
});

test("sweep: a --restart at the same head removes the crashed run's worktree", async () => {
  const fx = fixture(); routes(fx);
  const { r } = await go(fx, happy(), { until: "round1" });
  rmSync(join(r.runDir, "post.done"), { force: true }); // crashed at this head
  assert.ok(existsSync(join(r.runDir, "wt")));
  const { r: r2 } = await go(fx, happy(), { restart: true });
  assert.equal(r2.exit, 0, r2.summary);
  assert.notEqual(r2.runDir, r.runDir);
  assert.equal(existsSync(join(r.runDir, "wt")), false, "the crashed run is never resumed");
  assert.doesNotMatch(git(fx.repoDir, "worktree", "list"), new RegExp(basename(r.runDir)));
  // a third review at the same head is skipped and keeps no worktree of this PR
  const { r: r3 } = await go(fx, happy());
  assert.ok(r3.skipped);
  assert.equal(existsSync(join(r2.runDir, "wt")), false);
});

test("sweep: a run at an old head loses its worktree; a folder that cannot go never fails the review", async () => {
  const fx = fixture(); routes(fx);
  const { r } = await go(fx, happy(), { until: "round1" });
  const st = JSON.parse(readFileSync(join(r.runDir, "run.json"), "utf8"));
  rmSync(join(r.runDir, "post.done")); // an unfinished run at this head
  assert.ok(st && existsSync(join(r.runDir, "wt")));
  const head2 = commit(fx.seed, { "a.js": "const a = 3;\n" }, "next");
  git(fx.seed, "push", "-qf", fx.origin, "HEAD:refs/pull/5/head");
  routes(fx, { head: head2 });
  const { r: r2 } = await go(fx, happy());
  assert.equal(r2.exit, 0, r2.summary);
  assert.equal(existsSync(join(r.runDir, "wt")), false, "the old-head run's worktree is gone");
  // a finished run whose worktree cannot be removed: the next review still runs
  const stuck = join(r2.runDir, "wt", "ro");
  mkdirSync(join(stuck, "x"), { recursive: true });
  execFileSync("chmod", ["555", stuck]);
  try {
    const { r: r3 } = await go(fx, happy(), { restart: true });
    assert.equal(r3.exit, 0, r3.summary);
  } finally { execFileSync("chmod", ["755", stuck]); }
});

test("one root cause found by 2 lenses: one comment with both fps; the next run links either lens to it", async () => {
  const sec = { lens: "security", title: "Total leaks the secret" };
  const fx0 = fixture(); routes(fx0);
  const fold = happy({
    merge: [C("c1"), C("c2", sec)], "v~2": [keep("c1"), keep("c2")],
    compose: { body: "Changes a.", comments: [{ id: "c1", also: ["c2"], body: "**must:** off by one, and it leaks" }] },
  });
  await go(fx0, fold);
  const t = posts(fx0)[0].threads;
  assert.equal(t.length, 1);
  assert.ok(t[0].body.endsWith(` fp=${fingerprint(F())},${fingerprint(F(sec))} -->`), t[0].body);
  const st = prState(fx0.state, N);
  assert.ok(st.settled.includes(settledKey(sec)));
  assert.deepEqual(st.agreed.map((a) => a.lens).sort(), ["correctness", "security"]);
  // A later review: our thread holds both fps, so a reworded security repeat on that line links to it.
  const fx = fixture(); routes(fx, { threads: [thread("T1", ME, t[0].body)] });
  savePrState(fx.state, N, { ...prState(fx.state, N), agreed: st.agreed });
  const { r } = await go(fx, happy({ merge: [C("c2", { ...sec, title: "Other words" })] }));
  const rec = JSON.parse(readFileSync(join(r.runDir, "clusters.json"), "utf8"));
  assert.deepEqual([rec.clusters.length, rec.linked.length], [0, 1]);
});

test("compose `also` never folds a finding of another file", async () => {
  const fx = fixture(); routes(fx);
  await go(fx, happy({
    merge: [C("c1"), C("c2", { file: "b.js", lens: "security" })], "v~2": [keep("c1"), keep("c2")],
    compose: { body: "Changes a.", comments: [{ id: "c1", also: ["c2"], body: "**must:** x" }, { id: "c2", body: "**must:** y" }] },
  }));
  const all = JSON.stringify(posts(fx)[0]);
  assert.match(all, /\*\*must:\*\* x/);
  assert.match(all, /\*\*must:\*\* y/, "c2 keeps its own comment");
});

test("compose `also`: a chain loses no finding; another line of the same file is not folded", async () => {
  const fx = fixture(); routes(fx);
  await go(fx, happy({
    merge: [C("c1"), C("c2", { lens: "security", title: "Leak" }), C("c3", { lens: "simplification", title: "Dead" }), C("c4", { lens: "adversarial", title: "Other line", line: 3 })],
    "v~2": ["c1", "c2", "c3", "c4"].map(keep),
    compose: { body: "Changes a.", comments: [
      { id: "c1", also: ["c2"], body: "**must:** one" },
      { id: "c3", also: ["c1", "c4"], body: "**must:** three" },
    ] },
  }));
  const t = posts(fx)[0].threads;
  const fp = (o) => fingerprint(F(o));
  const by = (re) => t.find((x) => re.test(x.body));
  assert.ok(by(/one/).body.endsWith(`fp=${fp({})},${fp({ lens: "security", title: "Leak" })} -->`), "c2 folds into c1");
  assert.ok(by(/three/), "c1 keeps its own comment: a host is never folded");
  assert.ok(by(/three/).body.endsWith(`fp=${fp({ lens: "simplification", title: "Dead" })} -->`), "c3 carries only its own fp");
  const c4 = t.find((x) => x.line === 3);
  assert.ok(c4, "c4, on another line, is not folded");
  assert.match(c4.body, /Other line[\s\S]*use 2/, "a refused fold still posts its fix");
  const st = prState(fx.state, N);
  for (const o of [{}, { lens: "security", title: "Leak" }, { lens: "simplification", title: "Dead" }, { lens: "adversarial", title: "Other line", line: 3 }]) assert.ok(st.settled.includes(settledKey(o)));
});

test("a host held by the secret scan does not swallow its folded findings: they post on their own", async () => {
  const fx = fixture(); routes(fx);
  const token = "ghp_" + "A".repeat(36);
  const sec = { lens: "security", title: "Leak" };
  const { r } = await go(fx, happy({
    merge: [C("c1"), C("c2", sec)], "v~2": [keep("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c1", also: ["c2"], body: `**must:** token ${token} leaks` }] },
  }), { mode: "loop" });
  assert.equal(r.exit, 0, r.summary);
  const t = posts(fx)[0].threads;
  assert.equal(t.length, 1, "the held host is not posted; c2 is");
  assert.match(t[0].body, /\*\*must:\*\* Leak[\s\S]*use 2/);
  assert.ok(t[0].body.endsWith(`fp=${fingerprint(F(sec))} -->`));
  assert.ok(!JSON.stringify(mutations(fx)).includes(token));
  assert.equal(openQuestions(fx.state).length, 1, "the host is a question");
  assert.ok(prState(fx.state, N).settled.includes(settledKey(sec)));
});

test("a folded finding held on its own: answer post sends it with the secret redacted", async () => {
  const fx = fixture(); routes(fx);
  const token = "ghp_" + "B".repeat(36);
  const sec = { lens: "security", title: "Leak", case: `the token ${token} is logged` };
  const answers = happy({
    merge: [C("c1"), C("c2", sec)], "v~2": [keep("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c1", also: ["c2"], body: `**must:** token ${token} leaks` }] },
  });
  await go(fx, answers, { mode: "loop" });
  const q = openQuestions(fx.state).find((x) => x.fingerprint === fingerprint(F(sec)));
  assert.ok(q, "the folded finding has its own question");
  answer(fx.state, q.id, "post");
  const again = await go(fx, answers, { mode: "loop" });
  assert.equal(again.r.exit, 0, again.r.summary);
  const all = JSON.stringify(posts(fx).slice(1));
  assert.match(all, /\[REDACTED:github-token\] is logged/);
  assert.ok(!JSON.stringify(mutations(fx)).includes(token));
});

test("a held host answered post goes out with its own text only, not the folded finding again", async () => {
  const fx = fixture(); routes(fx);
  const token = "ghp_" + "C".repeat(36);
  const sec = { lens: "security", title: "Leak" };
  const answers = happy({
    merge: [C("c1"), C("c2", sec)], "v~2": [keep("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c1", also: ["c2"], body: `**must:** off by one, and Leak via ${token}` }] },
  });
  await go(fx, answers, { mode: "loop" });
  const q = openQuestions(fx.state).find((x) => x.fingerprint === fingerprint(F()));
  answer(fx.state, q.id, "post");
  const again = await go(fx, answers, { mode: "loop" });
  assert.equal(again.r.exit, 0, again.r.summary);
  const t = posts(fx).slice(1).flatMap((p) => p.threads);
  assert.equal(t.length, 1);
  assert.match(t[0].body, /^\*\*must:\*\* Off by one/);
  assert.doesNotMatch(t[0].body, /Leak/, "the folded finding is not posted twice");
});

// The agreed findings that compose got, from its prompt.
const agreedInCompose = (run) => {
  const p = run.calls.find((c) => c.k === "compose").prompt, at = p.indexOf("## Agreed findings");
  return JSON.parse(p.slice(p.indexOf("[", at), p.indexOf("\n]", at) + 2));
};

test("compose gets outside: true on a finding off the diff lines, and only there", async () => {
  const fx = fixture(); routes(fx);
  const { run } = await go(fx, happy({ merge: [C("c1"), C("c2", { file: "b.js", line: 3, lens: "security", title: "Elsewhere" })], "v~2": [keep("c1"), keep("c2")],
    compose: { body: "Changes a.", comments: [{ id: "c1", body: "**must:** one" }, { id: "c2", body: "**must:** two" }] } }));
  const data = agreedInCompose(run);
  assert.deepEqual(data.map((x) => [x.id, x.outside ?? false]), [["c1", false], ["c2", true]]);
});

test("the body index lists only threads that went inline, at their real line, grouped by severity", async () => {
  const fx = fixture(OFF_FILES); routes(fx);
  const c2 = C("c2", { ...OFF, severity: "should", title: "Off diff" }), c3 = C("c3", { line: 3, severity: "should", title: "Name" });
  const compose = {
    verdict: "The off by one blocks.", body: "", praise: "The test covers the edge.",
    index: [{ theme: "Totals", items: [{ id: "c3", text: "Rename c." }, { id: "c1", text: "Fix the total." }, { id: "c2", text: "Off-diff item." }, { id: "c9", text: "Made up." }] }],
    comments: [{ id: "c1", body: "**must:** off by one" }, { id: "c2", body: "**should:** off diff" }, { id: "c3", body: "**should:** name" }],
  };
  const { r } = await go(fx, { all: { findings: [F()] }, merge: [C("c1"), c2, c3], "v~2": [keep("c1"), keep("c2"), keep("c3")], compose });
  assert.equal(r.exit, 0, r.summary);
  const b = posts(fx)[0].body;
  assert.match(b, /^\*\*Blocks: 1 must\.\*\*\n\nThe off by one blocks\.\n\nWhat was checked: light depth, no checks run\.\n\nMust:\n- Fix the total\. \(\[`a\.js`\]\(https:\/\/github\.com\/o\/r\/blob\/\w+\/a\.js#L2\)\)\n\nShould:\n- Rename c\. \(\[`a\.js`\]\(https:\/\/github\.com\/o\/r\/blob\/\w+\/a\.js#L3\)\)\n\nThe test covers the edge\./);
  assert.doesNotMatch(b, /Off-diff item|Made up/);
  assert.match(b, /Outside the diff:/);
});

test("once posted, the body index links each thread to its inline comment, with no line number", async () => {
  const fx = fixture();
  const key = createHash("sha1").update(`inline\0${fx.head}\0${fingerprint(F())}\0a.js\0${2}`).digest("hex");
  routes(fx, { posted: [{ url: "https://github.com/o/r/pull/5#discussion_r900", body: `**must:** off by one\n\n<!-- pr-review run=x sha=${fx.head} key=${key} fp=y -->` }] });
  const compose = { verdict: "The off by one blocks.", body: "", index: [{ theme: "Totals", items: [{ id: "c1", text: "Fix the total." }] }], comments: [{ id: "c1", body: "**must:** off by one" }] };
  const { r } = await go(fx, happy({ compose }));
  assert.equal(r.exit, 0, r.summary);
  const edit = mutations(fx).find((m) => m.key === "graphql EditReview").input.variables;
  assert.equal(edit.id, "PRR_1");
  assert.match(edit.body, /\n- Fix the total\. \(\[thread\]\(https:\/\/github\.com\/o\/r\/pull\/5#discussion_r900\)\)\n/);
  assert.doesNotMatch(edit.body, /\bL\d|a\.js:\d/);
});

test("a failed edit of the summary is tried once more, so the thread links still land", async () => {
  const fx = fixture();
  const key = createHash("sha1").update(`inline\0${fx.head}\0${fingerprint(F())}\0a.js\0${2}`).digest("hex");
  routes(fx, { posted: [{ url: "https://github.com/o/r/pull/5#discussion_r900", body: `x\n\n<!-- pr-review run=x sha=${fx.head} key=${key} fp=y -->` }] });
  const rs = JSON.parse(readFileSync(join(fx.stubDir, "routes.json"), "utf8"));
  rs["graphql EditReview"] = [{ stderr: "boom", exit: 1 }, rs["graphql EditReview"]];
  writeFileSync(join(fx.stubDir, "routes.json"), JSON.stringify(rs));
  const compose = { verdict: "Blocks.", body: "", index: [{ theme: "T", items: [{ id: "c1", text: "Fix it." }] }], comments: [{ id: "c1", body: "**must:** off by one" }] };
  const { r } = await go(fx, happy({ compose }));
  assert.equal(r.exit, 0, r.summary);
  assert.equal(mutations(fx).filter((m) => m.key === "graphql EditReview").length, 2);
});

test("2 posted findings with one fingerprint each link their own thread in the index", async () => {
  const fx = fixture();
  const key = (line) => createHash("sha1").update(`inline\0${fx.head}\0${fingerprint(F())}\0a.js\0${line}`).digest("hex");
  routes(fx, { posted: [2, 3].map((l) => ({ url: `https://github.com/o/r/pull/5#discussion_r${l}00`, body: `x\n\n<!-- pr-review run=x sha=${fx.head} key=${key(l)} fp=y -->` })) });
  const compose = { verdict: "Two blocks.", body: "", index: [{ theme: "Totals", items: [{ id: "c1", text: "First." }, { id: "c2", text: "Second." }] }],
    comments: [{ id: "c1", body: "**must:** one" }, { id: "c2", body: "**must:** two" }] };
  const { r } = await go(fx, { all: { findings: [F()] }, merge: [C("c1"), C("c2", { line: 3 })], "v~2": [keep("c1"), keep("c2")], compose });
  assert.equal(r.exit, 0, r.summary);
  assert.deepEqual(posts(fx)[0].threads.map((t) => t.line).sort(), [2, 3]);
  const edit = mutations(fx).find((m) => m.key === "graphql EditReview").input.variables.body;
  assert.match(edit, /- First\. \(\[thread\]\(https:\/\/github\.com\/o\/r\/pull\/5#discussion_r200\)\)\n- Second\. \(\[thread\]\(https:\/\/github\.com\/o\/r\/pull\/5#discussion_r300\)\)/);
});

test("a PR symlink to a host path gets no link: the head check asks git, never the file system", async () => {
  const fx = fixture();
  writeFileSync(join(fx.root, "host.txt"), "host\n");
  symlinkSync(join(fx.root, "host.txt"), join(fx.seed, "probe.js"));
  const head = commit(fx.seed, {}, "add a symlink");
  git(fx.seed, "push", "-qf", fx.origin, "HEAD:refs/pull/5/head");
  routes(fx, { head });
  const compose = { verdict: "The off by one blocks.", body: "", comments: [{ id: "c1", body: "**must:** off by one (read probe.js:1 and a.js:1)" }] };
  const { r } = await go(fx, happy({ compose }));
  assert.equal(r.exit, 0, r.summary);
  const t = posts(fx)[0].threads[0].body;
  assert.match(t, /\(read probe\.js:1 and \[`a\.js`\]/);
});

test("posted text links file:line and RFC references, and no section sign is left", async () => {
  const fx = fixture(); routes(fx);
  const compose = { verdict: "The off by one blocks.", body: "Per spec §6.4 the total is fixed.", comments: [{ id: "c1", body: "**must:** off by one (read a.js:1), see RFC 9110 §15.3" }] };
  const { r } = await go(fx, happy({ compose }));
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx)[0];
  assert.match(p.threads[0].body, new RegExp(`\\(read \\[\`a\\.js\`\\]\\(https://github\\.com/o/r/blob/${fx.head}/a\\.js#L1\\)\\), see \\[RFC 9110, section 15\\.3\\]\\(https://www\\.rfc-editor\\.org/rfc/rfc9110#section-15\\.3\\)`));
  assert.doesNotMatch(p.body + p.threads[0].body, /§/);
});

test("the body marker counts a must off the diff, for pr-land", async () => {
  const fx = fixture(OFF_FILES); routes(fx);
  const compose = { verdict: "The off-diff bug blocks.", body: "", comments: [{ id: "c1", body: "**must:** off by one" }, { id: "c2", body: "**must:** off diff" }] };
  const { r } = await go(fx, { all: { findings: [F()] }, merge: [C("c1"), C("c2", { ...OFF, title: "Off diff" })], "v~2": [keep("c1"), keep("c2")], compose });
  assert.equal(r.exit, 0, r.summary);
  assert.match(posts(fx)[0].body, /Outside the diff:/);
  assert.deepEqual(counts(posts(fx)[0].body), { must: 2, questions: 0, gaps: 0 });
});

test("the author's questions in the PR body reach compose, and the answers come after the verdict", async () => {
  const fx = fixture(); routes(fx, { body: "Changes a.\n\nIs 2 the right value?" });
  const { r, run } = await go(fx, happy({ compose: { verdict: "Nothing blocks.", answers: ["Yes, 2 matches the spec.", "extra"], body: "", comments: [{ id: "c1", body: "**must:** off by one" }] } }));
  assert.equal(r.exit, 0, r.summary);
  assert.match(run.calls.find((c) => c.k === "compose").prompt, /## The author's questions[\s\S]*1\. Is 2 the right value\?/);
  // c1 is a must of this run: "Nothing blocks." would contradict REQUEST_CHANGES
  assert.match(posts(fx)[0].body, /^\*\*Blocks: 1 must\.\*\*\n\nWhat was checked: light depth, no checks run\.\n\nYour questions:\n1\. Yes, 2 matches the spec\.\n\n<!-- pr-review/);
});

test("a bold or reworded \"nothing blocks\" verdict next to an earlier must still open is replaced", async () => {
  const fx = fixture();
  routes(fx, { threads: [{ id: "T1", isResolved: false, isOutdated: false, viewerCanResolve: true, path: "a.js", line: 1, originalLine: 1,
    comments: { nodes: [{ databaseId: 11, author: { login: ME, __typename: "User" }, body: "**must:** a is wrong", createdAt: "x" }] } }] });
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 1, lastReviewedSha: fx.base });
  for (const verdict of ["**Nothing blocks.**", "I find nothing blocking the merge."]) {
    const { r } = await go(fx, { all: { findings: [], earlier: [{ thread_id: "T1", status: "open", evidence: "x" }] }, compose: { verdict, body: "Still open.", comments: [] } }, { restart: true });
    assert.equal(r.exit, 0, r.summary);
    assert.match(posts(fx).at(-1).body, /^\*\*Blocks: 1 must\.\*\* Pass \d/, verdict);
    assert.doesNotMatch(posts(fx).at(-1).body, /nothing block/i, verdict);
  }
});

test("pass 2: an earlier finding the seats judge wrong is retracted first, and no longer blocks", async () => {
  const fx = fixture();
  routes(fx, { threads: [{ id: "T1", isResolved: false, isOutdated: false, viewerCanResolve: true, path: "a.js", line: 1, originalLine: 1,
    comments: { nodes: [{ databaseId: 11, author: { login: ME, __typename: "User" }, body: "**must:** a is wrong", createdAt: "x" }] } }] });
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 1, lastReviewedSha: fx.base });
  const earlier = [{ thread_id: "T1", status: "wrong", evidence: "a.js:1 is the documented default" }];
  const compose = { verdict: "Nothing blocks.", body: "No new findings.", corrections: [{ thread_id: "T1", text: "Our finding on a was wrong: 2 is the documented default." }], comments: [] };
  const { r, run } = await go(fx, { all: { findings: [], earlier }, compose });
  assert.equal(r.exit, 0, r.summary);
  assert.match(run.calls.find((c) => c.k === "compose").prompt, /a\.js:1 is the documented default/);
  const p = posts(fx)[0];
  assert.match(p.body, new RegExp(`^\\*\\*Nothing blocks\\.\\*\\* Pass 2, since \`${fx.base.slice(0, 7)}\`: 0 fixed, 0 new, 0 still open, 1 retracted\\.\n\nCorrection: Our finding on a was wrong: 2 is the documented default\\. \\(\\[thread\\]\\(https://github\\.com/o/r/pull/5#discussion_r11\\)\\)\n\n`));
  assert.notEqual(p.event, "REQUEST_CHANGES");
  assert.ok(!mutations(fx).some((x) => x.key.includes("replies")), "a retracted thread gets no 'Fixed in' reply");
  assert.ok(mutations(fx).some((x) => x.key === "graphql ResolveThread"), "a retracted thread is resolved");
  assert.deepEqual(prState(fx.state, N).retracted, ["T1"]);
});

const T1 = (canResolve = true) => [{ id: "T1", isResolved: false, isOutdated: false, viewerCanResolve: canResolve, path: "a.js", line: 1, originalLine: 1,
  comments: { nodes: [{ databaseId: 11, author: { login: ME, __typename: "User" }, body: "**must:** a is wrong", createdAt: "x" }] } }];

test("pass 3: a thread we retracted is not judged again and does not block, also when GitHub kept it open", async () => {
  const fx = fixture(); routes(fx, { threads: T1(false) });
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 2, lastReviewedSha: fx.base, retracted: ["T1"], resolved: ["T1"] });
  const { r } = await go(fx, { all: { findings: [], earlier: [{ thread_id: "T1", status: "open", evidence: "a.js:1" }] }, compose: { verdict: "Nothing blocks.", body: "No new findings.", comments: [] } });
  assert.equal(r.exit, 0, r.summary);
  assert.deepEqual(JSON.parse(readFileSync(join(r.runDir, "ctx", "earlier.json"), "utf8")), []);
  const p = posts(fx)[0];
  assert.notEqual(p.event, "REQUEST_CHANGES");
  assert.match(p.body, /^\*\*Nothing blocks\.\*\* Pass 3, since `[0-9a-f]{7}`: 0 fixed, 0 new, 0 still open\.\n\n/);
  assert.doesNotMatch(p.body, /Correction/);
});

test("pass 2: an earlier must still open reaches compose, and \"Nothing blocks.\" never contradicts the event", async () => {
  const fx = fixture(); routes(fx, { threads: T1() });
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 1, lastReviewedSha: fx.base });
  const { r, run } = await go(fx, { all: { findings: [], earlier: [{ thread_id: "T1", status: "open", evidence: "x" }] }, compose: { verdict: "Nothing blocks.", body: "Still open.", comments: [] } });
  assert.equal(r.exit, 0, r.summary);
  const prompt = run.calls.find((c) => c.k === "compose").prompt;
  assert.match(prompt, /## Earlier must findings of ours that are still open[\s\S]*"thread_id": "T1"/);
  assert.match(prompt, /Never write "Nothing blocks\."/);
  const p = posts(fx)[0];
  assert.equal(p.event, "REQUEST_CHANGES");
  assert.match(p.body, /^\*\*Blocks: 1 must\.\*\* Pass 2, since `[0-9a-f]{7}`: 0 fixed, 0 new, 1 still open\.\n\nWhat was checked: light depth, no checks run\.\n\nStill open\./);
  assert.deepEqual(counts(p.body), { must: 1, questions: 0, gaps: 0 });
});

test("pass 2: a fixed earlier thread and a reply that checks out go in one collapsed list, each linked to its thread", async () => {
  const fx = fixture(); routes(fx, { threads: T1() });
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 1, lastReviewedSha: fx.base });
  const compose = { verdict: "Nothing blocks.", body: "", confirmed: [{ thread_id: "T1", text: "a is 2 now, as the docs say." }], comments: [] };
  const { r } = await go(fx, { all: { findings: [], earlier: [{ thread_id: "T1", status: "fixed", evidence: "a.js:1" }] }, compose });
  assert.equal(r.exit, 0, r.summary);
  const b = posts(fx)[0].body;
  assert.match(b, /^\*\*Nothing blocks\.\*\* Pass 2, since `[0-9a-f]{7}`: 1 fixed, 0 new, 0 still open\./);
  assert.match(b, /\n<details><summary>1 earlier thread checks out<\/summary>\n\n- a is 2 now, as the docs say\. \(\[thread\]\(https:\/\/github\.com\/o\/r\/pull\/5#discussion_r11\)\)\n<\/details>\n/);
});

test("each inline comment ends with the finding's done when, before the marker", async () => {
  const fx = fixture(); routes(fx);
  const { r } = await go(fx, happy({ merge: [C("c1", { done_when: "a test sums a and b to 5" })] }));
  assert.equal(r.exit, 0, r.summary);
  assert.match(posts(fx)[0].threads[0].body, /\n\nDone when: a test sums a and b to 5\n\n<!-- pr-review /);
});

test("the state block in the marker lists an off-diff must with its file and done when, next to an open question", async () => {
  const fx = fixture(OFF_FILES); routes(fx);
  const off = C("c3", { ...OFF, title: "Caller passes 0", done_when: "load(0) returns an error" });
  const answers = split({ merge: [C("c1", { found: [S0] }), off], "v~2": [drop("c1"), keep("c3")],
    compose: { verdict: "The off-diff bug blocks.", body: "", comments: [{ id: "c3", body: "**must:** off diff" }] } });
  const decide = (c, v, h, cfg) => realDecide(c, v, h, cfg, { env: { PATH: "/nonexistent" } });
  const { r } = await go(fx, answers, { mode: "loop", decide });
  assert.equal(r.exit, 0, r.summary);
  const m = readSummaryMarker(posts(fx)[0].body);
  assert.deepEqual([m.must, m.questions], [1, 1]);
  assert.deepEqual({ ...m.state, items: m.state.items.map(({ fp, ...x }) => x) }, {
    verdict: "REQUEST_CHANGES", next: "fix", ci: "none", fixed: [], retracted: [],
    items: [{ severity: "must", file: "b.js", line: 1, status: "new", url: null, done_when: "load(0) returns an error" }],
  });
});

test("a finding the secret scan holds stays out of the state block, so the summary still posts", async () => {
  const fx = fixture(); routes(fx);
  const token = "ghp_" + "Q".repeat(36);
  const { r } = await go(fx, happy({ merge: [C("c1", { done_when: `no log line prints ${token}` })] }), { mode: "loop" });
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx)[0];
  assert.equal(p.threads.length, 0);
  assert.ok(!p.body.includes(token));
  assert.deepEqual(readSummaryMarker(p.body).state.items, []);
});

test("state next waits for CI: no finding and pending checks is wait-ci, not land", async () => {
  const fx = fixture(); routes(fx);
  const r0 = R(fx);
  r0["pr checks 5 -R o/r --json name,state,link,bucket,startedAt"] = { stdout: [{ name: "test", state: "PENDING", link: "https://github.com/o/r/actions/runs/9/job/1", bucket: "pending", startedAt: "2026-11-11T00:00:00Z" }], exit: 8 };
  W(fx, r0);
  const { r } = await go(fx, { all: { findings: [] }, merge: [], compose: { verdict: "Nothing blocks.", body: "", comments: [] } });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(readSummaryMarker(posts(fx)[0].body).state.next, "wait-ci");
});

test("state next is fix-ci when a check failed, not wait-ci", async () => {
  const fx = fixture(); routes(fx);
  const r0 = R(fx);
  r0["pr checks 5 -R o/r --json name,state,link,bucket,startedAt"] = { stdout: [{ name: "test", state: "FAILURE", link: "https://github.com/o/r/actions/runs/9/job/1", bucket: "fail", startedAt: "2026-11-11T00:00:00Z" }], exit: 1 };
  r0["run view 9 -R o/r --log-failed"] = { stdout: "boom" };
  W(fx, r0);
  const { r } = await go(fx, { all: { findings: [] }, merge: [], compose: { verdict: "Nothing blocks.", body: "", comments: [] } });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(readSummaryMarker(posts(fx)[0].body).state.next, "fix-ci");
});

test("a reply compose confirms on a thread the seats still find open stays open, out of the checks-out list", async () => {
  const fx = fixture(); routes(fx, { threads: T1() });
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 1, lastReviewedSha: fx.base });
  const compose = { verdict: "The must on a is still open.", body: "", confirmed: [{ thread_id: "T1", text: "intended, see the docs." }], comments: [] };
  const { r } = await go(fx, { all: { findings: [], earlier: [{ thread_id: "T1", status: "open", evidence: "a.js:1" }] }, compose });
  assert.equal(r.exit, 0, r.summary);
  const b = posts(fx)[0].body;
  assert.match(b, /^\*\*Blocks: 1 must\.\*\* Pass 2, since `[0-9a-f]{7}`: 0 fixed, 0 new, 1 still open\./);
  assert.doesNotMatch(b, /checks out|intended, see the docs/);
});

test("a held finding answered post: its done_when is redacted in the state too, and the summary posts", async () => {
  const fx = fixture(); routes(fx);
  const token = "ghp_" + "R".repeat(36);
  const answers = happy({ merge: [C("c1", { done_when: `no log line prints ${token}` })] });
  await go(fx, answers, { mode: "loop" });
  const q = openQuestions(fx.state).find((x) => x.fingerprint === fingerprint(F()));
  answer(fx.state, q.id, "post");
  const again = await go(fx, answers, { mode: "loop", restart: true });
  assert.equal(again.r.exit, 0, again.r.summary);
  const p = posts(fx).at(-1);
  assert.ok(!JSON.stringify(posts(fx)).includes(token));
  assert.match(readSummaryMarker(p.body).state.items[0].done_when, /\[REDACTED:github-token\]/);
});

test("the pass line counts posted comments: a folded finding is not a second new thread", async () => {
  const fx = fixture(); routes(fx);
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 1, lastReviewedSha: fx.base });
  const sec = { lens: "security", title: "Leak" };
  const { r } = await go(fx, happy({ merge: [C("c1"), C("c2", sec)], "v~2": [keep("c1"), keep("c2")],
    compose: { body: "", comments: [{ id: "c1", also: ["c2"], body: "**must:** off by one, and a leak" }] } }));
  assert.equal(r.exit, 0, r.summary);
  assert.match(posts(fx)[0].body, /^\*\*Blocks: 2 must\.\*\* Pass 2, since `[0-9a-f]{7}`: 0 fixed, 1 new, 0 still open\./);
});

test("with nothing blocking, a verdict with more to say than \"Nothing blocks.\" is kept", async () => {
  const fx = fixture(); routes(fx);
  const verdict = "Nothing in the parser blocks, but the schema change needs a migration first.";
  const { r } = await go(fx, happy({ merge: [C("c1", { severity: "should" })], compose: { verdict, body: "", comments: [{ id: "c1", body: "**should:** off by one" }] } }));
  assert.equal(r.exit, 0, r.summary);
  assert.match(posts(fx)[0].body, /\n\nNothing in the parser blocks, but the schema change needs a migration first\.\n\n/);
});

test("an empty answer keeps the next answers on their own question numbers", async () => {
  const fx = fixture(); routes(fx, { body: "Is 2 right?\nWhy not 3?" });
  await go(fx, happy({ compose: { verdict: "The off by one blocks.", answers: ["", "3 overflows the buffer."], body: "", comments: [{ id: "c1", body: "**must:** off by one" }] } }));
  assert.match(posts(fx)[0].body, /Your questions:\n2\. 3 overflows the buffer\.\n/);
});

test("compose guidance: REVIEW.md stays whole; only the review.guidance files are capped", () => {
  const ctx = mkdtempSync(join(tmpdir(), "prr-guide-"));
  mkdirSync(join(ctx, "guidance", "docs"), { recursive: true });
  writeFileSync(join(ctx, "guidance", "REVIEW.md"), "R".repeat(9000));
  writeFileSync(join(ctx, "guidance", "docs", "style.md"), "S".repeat(9000));
  writeFileSync(join(ctx, "guidance", "CONTRIBUTING.md"), "C");
  const g = composeGuidance(ctx, { review: { guidance: ["docs/style.md", "REVIEW.md"] } });
  assert.ok(g.startsWith("R".repeat(9000) + "\n\n"), "REVIEW.md first and whole");
  assert.ok(g.endsWith("S".repeat(8000) + "\n[cut]") && !g.includes("C"));
});

test("a user lens file runs in round 1 with its text; off in the config it is skipped; --lens picks it", async () => {
  const dir = () => join(process.env.XDG_CONFIG_HOME, "pr-review");
  const setup = (cfg) => {
    const fx = fixture(); routes(fx);
    mkdirSync(join(dir(), "lenses"), { recursive: true });
    writeFileSync(join(dir(), "lenses", "perf.md"), "Look for slow loops. PERF-LENS-TEXT\n");
    if (cfg) writeFileSync(join(dir(), "config.json"), JSON.stringify(cfg));
    return fx;
  };
  const r1 = (run) => run.calls.filter((c) => c.k.startsWith("all~"));
  let fx = setup();
  let { r, run } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  assert.ok(r1(run).length > 0 && r1(run).every((c) => /## Lens: perf\n\nLook for slow loops\. PERF-LENS-TEXT/.test(c.prompt)));
  assert.match(r1(run)[0].prompt, /Use only these lens names: adversarial, correctness, simplification, architecture, security, perf\./);

  fx = setup({ lenses: { perf: { enabled: false } } });
  ({ r, run } = await go(fx, happy()));
  assert.equal(r.exit, 0, r.summary);
  assert.ok(r1(run).every((c) => !c.prompt.includes("PERF-LENS-TEXT")));

  fx = setup();
  ({ r, run } = await go(fx, { all: { findings: [] }, compose: { body: "Fine.", comments: [] } }, { lenses: ["perf"] }));
  assert.equal(r.exit, 0, r.summary);
  assert.ok(r1(run).every((c) => c.prompt.includes("PERF-LENS-TEXT") && !c.prompt.includes("## Lens: security")));
  assert.match(posts(fx)[0].body, /Lenses not run: adversarial, correctness, simplification, architecture, security\./);
});

test("--lens with an unknown name, or a bad user lens file, is a setup error before any child", async () => {
  const fx = fixture(); routes(fx);
  await assert.rejects(go(fx, happy(), { lenses: ["nope"] }), (e) => e.name === "SetupError" && /unknown lens nope; lenses: adversarial/.test(e.message));
  const lenses = join(process.env.XDG_CONFIG_HOME, "pr-review", "lenses");
  mkdirSync(lenses, { recursive: true });
  writeFileSync(join(lenses, "big.md"), "x\n".repeat(41));
  const run = fakeRun(happy());
  await assert.rejects(review({ repo: REPO, n: N, repoDir: fx.repoDir, runChild: run, routerUp: true }), (e) => e.name === "SetupError" && e.message.includes(join(lenses, "big.md")));
  assert.equal(run.calls.length, 0);
  assert.equal(posts(fx).length, 0);
});

test("a resumed run whose user lens file was removed is a setup error, not a crash in round 1", async () => {
  const fx = fixture(); routes(fx);
  const lenses = join(process.env.XDG_CONFIG_HOME, "pr-review", "lenses");
  mkdirSync(lenses, { recursive: true });
  writeFileSync(join(lenses, "perf.md"), "Look for slow loops.\n");
  // a round-1 child crashes: run.json stays and the next run resumes it
  await assert.rejects(go(fx, { ...happy(), all: new Error("boom") }), /boom/);
  rmSync(join(lenses, "perf.md"));
  await assert.rejects(go(fx, happy()), (e) => e.name === "SetupError" && /lens perf of this run is gone/.test(e.message));
});

// Depth and setup checks (#38).
const userConfig = (obj) => {
  mkdirSync(join(process.env.XDG_CONFIG_HOME, "pr-review"), { recursive: true });
  writeFileSync(join(process.env.XDG_CONFIG_HOME, "pr-review", "config.json"), JSON.stringify(obj));
};
const trusted = (fx) => { const r0 = R(fx); r0["api repos/o/r/collaborators/alice/permission"] = { stdout: { permission: "admin" } }; W(fx, r0); };

test("light depth (the default): no check runs, and the summary names the depth", async () => {
  const fx = fixture(); routes(fx); trusted(fx);
  userConfig({ review: { checks: [{ name: "x", run: "touch ../ran" }] } });
  const { r } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  assert.match(posts(fx)[0].body, /(?:^|\n\n)What was checked: light depth, no checks run\.\n\n/);
  assert.equal(existsSync(join(r.runDir, "ran")), false);
  assert.equal(existsSync(join(r.runDir, "setup.done")), true);
});

test("full depth: checks run once before round 1, a failure is data, every seat brief and the summary name them", async () => {
  const fx = fixture(); routes(fx); trusted(fx);
  userConfig({ review: { checks: [{ name: "hello", run: "echo hi", paths: ["**/*.js"] }, { name: "bad", run: "exit 2" }, { name: "docs", run: "true", paths: ["docs/**"] }] } });
  const { r, run } = await go(fx, happy(), { depth: "full" });
  assert.equal(r.exit, 0, r.summary);
  const s = JSON.parse(readFileSync(join(r.runDir, "ctx", "setup.json"), "utf8"));
  assert.deepEqual(s.checks.map((c) => [c.name, c.exit]), [["hello", 0], ["bad", 2]]);
  // the seats that judge code get the checks; the judge (merge, compose) does not
  for (const c of run.calls) {
    if (c.k.startsWith("all~") || c.k.startsWith("v~")) {
      assert.match(c.prompt, /## Setup checks\nSetup checks: .*\n- hello: ok\n- bad: failed \(exit 2\)/, c.k);
      // engine data: inside no PR-data fence
      const brief = c.prompt.indexOf("## Setup checks");
      const fences = [...c.prompt.matchAll(/<<<(PR-DATA-[0-9a-f]+)\n[\s\S]*?\n\1>>>/g)];
      assert.ok(fences.length > 0 && fences.every((m) => brief < m.index || brief > m.index + m[0].length), `${c.k}: the brief is inside a PR-data fence`);
    }
    else assert.doesNotMatch(c.prompt, /Setup checks/, c.k);
  }
  assert.match(posts(fx)[0].body, /(?:^|\n\n)What was checked: full depth; hello ok, bad failed \(exit 2\)\.\n\n/);
  assert.equal(JSON.parse(readFileSync(join(r.runDir, "run.json"), "utf8")).depth, "full");
});

test("auto depth with no core paths: an interactive run asks first; the saved answer is used next time", async () => {
  const fx = fixture(); routes(fx); trusted(fx);
  userConfig({ review: { depth: "auto", checks: [{ name: "hello", run: "echo hi" }] } });
  const first = await go(fx, happy());
  assert.equal(first.r.exit, 3);
  assert.match(first.r.summary, /^core paths not set for o\/r/);
  assert.equal(first.run.calls.length, 0);
  assert.equal(posts(fx).length, 0);
  // nothing ran: the run is closed, so status lists no open run
  assert.equal(existsSync(join(first.r.runDir, "post.done")), true);
  assert.equal(existsSync(join(first.r.runDir, "wt")), false);
  saveCorePaths(fx.state, ["*.js"]);
  const { r } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  assert.match(posts(fx)[0].body, /What was checked: full depth; hello ok\./);
});

test("auto depth with no core paths in the loop: one question for the repo, never repeated, and no block", async () => {
  const fx = fixture(); routes(fx); trusted(fx);
  userConfig({ review: { depth: "auto" } });
  const { r } = await go(fx, happy(), { mode: "loop" });
  assert.equal(r.exit, 0, r.summary);
  assert.match(posts(fx)[0].body, /What was checked: light depth, no checks run\./);
  await go(fx, happy(), { mode: "loop", restart: true });
  const qs = openQuestions(fx.state).filter((q) => q.finding?.kind === "core-paths");
  assert.equal(qs.length, 1);
});

test("auto depth with no core paths: a PR whose depth the answer cannot change is not held for it", async () => {
  const fx = fixture(); routes(fx); trusted(fx);
  userConfig({ review: { depth: "auto" } });
  // a new exported name decides full on its own
  git(fx.seed, "checkout", "-q", "feat");
  const head = commit(fx.seed, { "a.js": "export const a = 2;\n" }, "feat: export a");
  git(fx.seed, "push", "-qf", fx.origin, "HEAD:refs/pull/5/head");
  routes(fx, { head }); trusted(fx);
  const { r } = await go(fx, happy({ all: { findings: [F({ line: 1 })] }, merge: [C("c1", { line: 1 })] }));
  assert.equal(r.exit, 0, r.summary);
  assert.match(posts(fx)[0].body, /What was checked: full depth;/);
  assert.equal(openQuestions(fx.state).length, 0);
});

test("auto depth with no core paths: a docs-only PR is light, with no question", async () => {
  const fx = fixture();
  git(fx.seed, "checkout", "-q", fx.base); // a PR with one commit on main: docs/a.md only
  mkdirSync(join(fx.seed, "docs"), { recursive: true });
  const head = commit(fx.seed, { "docs/a.md": "# A\n" }, "docs: add a");
  git(fx.seed, "push", "-qf", fx.origin, "HEAD:refs/pull/5/head");
  routes(fx, { head }); trusted(fx);
  userConfig({ review: { depth: "auto" } });
  const { r } = await go(fx, happy({ all: { findings: [F({ file: "docs/a.md", line: 1 })] }, merge: [C("c1", { file: "docs/a.md", line: 1 })] }));
  assert.equal(r.exit, 0, r.summary);
  assert.match(posts(fx)[0].body, /What was checked: light depth, no checks run\./);
  assert.equal(openQuestions(fx.state).length, 0);
});

test("auto depth: a core-paths drop answered before any tick counts in an interactive review", async () => {
  const fx = fixture(); routes(fx); trusted(fx);
  userConfig({ review: { depth: "auto" } });
  answer(fx.state, queueCoreQuestion(fx.state, REPO, []), "drop");
  const { r } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  assert.match(posts(fx)[0].body, /What was checked: light depth, no checks run\./);
});

// Proven findings (#37): mutants, required proof, checked fixes; full depth only.
// a.test.js makes a.js a file with a test; the "test" passes only while line 2 reads `const b = 3;`.
const MUTATE = { name: "t", run: "grep -q 'const b = 3;' a.js", mutate: true };
const threadAt = (fx, line, i = 0) => posts(fx)[i].threads.filter((t) => t.line === line).map((t) => t.body).join("\n");
const suggest = (code) => `**must:** off by one\n\nUse this:\n\n\`\`\`suggestion\n${code}\n\`\`\``;

test("full depth: a surviving mutant is posted as a proven finding, a killed one is not; an agreed unproven must stays must and is marked", async () => {
  const fx = fixture({ "a.test.js": "" }); routes(fx); trusted(fx);
  userConfig({ review: { checks: [MUTATE], mutants: { max: 2 } } });
  const { r, run } = await go(fx, happy(), { depth: "full" });
  assert.equal(r.exit, 0, r.summary);
  const m = JSON.parse(readFileSync(join(r.runDir, "ctx", "mutants.json"), "utf8")).mutants;
  assert.deepEqual(m.map((x) => [x.line, x.status]), [[1, "survived"], [2, "killed"]]);
  assert.equal(git(join(r.runDir, "wt"), "status", "--porcelain"), "", "the worktree is restored");
  assert.match(run.calls.find((c) => c.k === "all~0").prompt, /Mutants: the engine broke 2 changed lines .*1 caught, 1 not caught/);
  const p = posts(fx)[0];
  assert.equal(p.event, "REQUEST_CHANGES");
  assert.match(threadAt(fx, 1), /^\*\*should:\*\* No test catches a break in `const a = 2;`[\s\S]*grep -q/);
  assert.doesNotMatch(threadAt(fx, 1), /Unproven/);
  assert.match(threadAt(fx, 2), /^\*\*must:\*\* off by one\n\nUnproven: no run in this review shows this case\.\n\n<!--/);
  assert.equal(p.threads.length, 2, "no finding for the killed mutant");
  assert.match(p.body, /What was checked: full depth; t ok\.\n\nProof: 1 proven, 1 unproven\.\n\n/);
});

test("full depth: no mutant runs when its finding cannot post (lens not run, or review 3)", async () => {
  const fx = fixture({ "a.test.js": "" }); routes(fx); trusted(fx);
  userConfig({ review: { checks: [MUTATE] } });
  const { r, run } = await go(fx, happy({ all: { findings: [F({ lens: "security" })] }, merge: [C("c1", { lens: "security" })] }), { depth: "full", lenses: ["security"] });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(existsSync(join(r.runDir, "ctx", "mutants.json")), false);
  assert.match(run.calls[0].prompt, /Mutants did not run: the correctness lens does not run\./);
  assert.equal(posts(fx)[0].threads.length, 1, "no correctness finding from a mutant");
});

test("full depth: an unproven must that a seat dropped is posted as should; run evidence of the finding itself keeps it must", async () => {
  const agreedByJev = { decide: async () => ({ decision: "agreed", raw: null }), depth: "full" };
  const sev = (run) => agreedInCompose(run)[0].severity;
  let fx = fixture(); routes(fx); trusted(fx);
  let { r, run } = await go(fx, split(), agreedByJev);
  assert.equal(r.exit, 0, r.summary);
  assert.equal(sev(run), "should");
  assert.notEqual(posts(fx)[0].event, "REQUEST_CHANGES");
  assert.match(threadAt(fx, 2), /Unproven/);
  fx = fixture(); routes(fx); trusted(fx);
  ({ r, run } = await go(fx, split({ "v~1": [{ ...keep("c1"), evidence_run: true }] }), agreedByJev));
  assert.equal(r.exit, 0, r.summary);
  assert.equal(sev(run), "must");
  assert.equal(posts(fx)[0].event, "REQUEST_CHANGES");
  assert.doesNotMatch(threadAt(fx, 2), /Unproven/);
  assert.match(posts(fx)[0].body, /Proof: 1 proven, 0 unproven\./);
  // a round-1 run proves the cluster only through its members (fid), never by file and lens
  const ran = { all: { findings: [F({ evidence_run: true })] } };
  fx = fixture(); routes(fx); trusted(fx);
  ({ run } = await go(fx, split(ran), agreedByJev));
  assert.equal(sev(run), "should");
  const fid = (o) => /"fid": "(f\w+)"/.exec(readFileSync(o.promptFile, "utf8"))[1];
  fx = fixture(); routes(fx); trusted(fx);
  ({ run } = await go(fx, split({ ...ran, merge: (o) => [C("c1", { found: [S0], members: [fid(o)] })] }), agreedByJev));
  assert.equal(sev(run), "must");
});

test("full depth: a suggestion that fails the tests is posted as text only, with an engine note; a passing one keeps its code", async () => {
  const fx = fixture({ "a.test.js": "" }); routes(fx); trusted(fx);
  userConfig({ review: { checks: [MUTATE], mutants: { max: 1 } } });
  const { r } = await go(fx, happy({ compose: { body: "Changes a.", comments: [{ id: "c1", body: suggest("const b = 99;") }] } }), { depth: "full" });
  assert.equal(r.exit, 0, r.summary);
  const t = threadAt(fx, 2);
  assert.doesNotMatch(t, /```|const b = 99/);
  assert.match(t, /Use this:\n\nUnproven: .*\n\nEngine note: the suggested code was left out, because t failed \(exit 1\) with it\./);
  assert.equal(readFileSync(join(r.runDir, "wt", "a.js"), "utf8"), "const a = 2;\nconst b = 3;\nconst c = 4;\nconst d = 5;\n");
  const ok = fixture({ "a.test.js": "" }); routes(ok); trusted(ok);
  userConfig({ review: { checks: [MUTATE], mutants: { max: 1 } } });
  const good = await go(ok, happy({ compose: { body: "Changes a.", comments: [{ id: "c1", body: suggest("const b = 3; // same") }] } }), { depth: "full" });
  assert.ok(existsSync(join(good.r.runDir, "fixes")), "the fix was checked");
  assert.match(threadAt(ok, 2), /```suggestion\nconst b = 3; \/\/ same\n```/);
});

test("full depth: findings of another proof status are not folded; an unfolded comment is fix-checked too", async () => {
  let fx = fixture(); routes(fx); trusted(fx);
  const sec = { lens: "security", title: "Leak" };
  await go(fx, happy({
    merge: [C("c1"), C("c2", sec)], "v~2": [{ ...keep("c1"), evidence_run: true }, keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c1", also: ["c2"], body: "**must:** off by one, and Leak" }] },
  }), { depth: "full" });
  assert.equal(posts(fx)[0].threads.length, 2);
  assert.match(threadAt(fx, 2), /off by one, and Leak\n\n<!--[\s\S]*\*\*must:\*\* Leak[\s\S]*Unproven/);
  // the host is held by the secret scan, so c2 posts on its own: its suggestion is checked like any other
  fx = fixture({ "a.test.js": "" }); routes(fx); trusted(fx);
  userConfig({ review: { checks: [MUTATE], mutants: { max: 1 } } });
  const token = "ghp_" + "D".repeat(36);
  const { r } = await go(fx, happy({
    merge: [C("c1"), C("c2", { ...sec, fix: "```suggestion\nconst b = 99;\n```" })], "v~2": [keep("c1"), keep("c2")],
    compose: { body: "Summary.", comments: [{ id: "c1", also: ["c2"], body: `**must:** token ${token} leaks` }] },
  }), { depth: "full", mode: "loop" });
  assert.equal(r.exit, 0, r.summary);
  const t = threadAt(fx, 2);
  assert.match(t, /\*\*must:\*\* Leak/);
  assert.doesNotMatch(t, /const b = 99/);
  assert.match(t, /Engine note: the suggested code was left out/);
});

test("light depth: no mutant, no fix check, no proof mark or line", async () => {
  const fx = fixture({ "a.test.js": "" }); routes(fx); trusted(fx);
  userConfig({ review: { checks: [MUTATE] } });
  const body = "**must:** off by one\n\n```suggestion\nconst b = 99;\n```";
  const { r } = await go(fx, happy({ compose: { body: "Changes a.", comments: [{ id: "c1", body }] } }));
  assert.equal(r.exit, 0, r.summary);
  assert.equal(existsSync(join(r.runDir, "ctx", "mutants.json")), false);
  assert.equal(existsSync(join(r.runDir, "fixes")), false);
  assert.equal(posts(fx)[0].threads.length, 1);
  assert.match(threadAt(fx, 2), /```suggestion\nconst b = 99;\n```\n\n<!--/);
  assert.doesNotMatch(posts(fx)[0].body, /Proof:/);
});

test("full depth: an answered question posts with the proof status of its finding", async () => {
  const fx = fixture(); routes(fx); trusted(fx);
  const first = await go(fx, split(), { mode: "loop", effort: "medium", depth: "full" });
  assert.equal(first.r.exit, 0, first.r.summary);
  const [q] = openQuestions(fx.state);
  assert.equal(q.finding.proven, false);
  answer(fx.state, q.id, "post");
  const again = await go(fx, happy(), { depth: "full" });
  assert.equal(again.r.exit, 0, again.r.summary);
  assert.match(posts(fx)[1].threads[0].body, /off by one[\s\S]*\n\nUnproven: no run in this review shows this case\.\n\n<!--/i);
});

test("full depth: fix checks skip a comment outside the diff", async () => {
  const fx = fixture({ "a.test.js": "x\n" }); routes(fx); trusted(fx);
  userConfig({ review: { checks: [MUTATE], mutants: { max: 1 } } });
  const off = C("c2", { file: "a.test.js", line: 1, lens: "security", title: "Elsewhere" });
  const { r } = await go(fx, happy({ merge: [C("c1"), off], "v~2": [keep("c1"), keep("c2")],
    compose: { body: "Changes a.", comments: [{ id: "c1", body: "**must:** one" }, { id: "c2", body: "**must:** two\n\n```suggestion\ny\n```" }] } }), { depth: "full" });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(existsSync(join(r.runDir, "fixes")), false);
});

test("full depth: no mutant runs at review 3, where no should finding can post", async () => {
  const fx = fixture({ "a.test.js": "" }); routes(fx); trusted(fx);
  userConfig({ review: { checks: [MUTATE] } });
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 2 });
  const { r, run } = await go(fx, happy(), { depth: "full" });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(existsSync(join(r.runDir, "ctx", "mutants.json")), false);
  assert.match(run.calls.find((c) => c.k.startsWith("all")).prompt, /Mutants did not run: review 3 posts no should finding\./);
});

test("a read-only child is never told to run a command, also for a trusted author", async () => {
  const fx = fixture(); routes(fx); trusted(fx);
  const { run } = await go(fx, happy(), { lenses: ["correctness"] });
  for (const c of run.calls.filter((x) => x.k.startsWith("all"))) assert.doesNotMatch(c.prompt, /Set `evidence_run` to true/, c.k);
  const fx2 = fixture(); routes(fx2); trusted(fx2);
  const { run: run2 } = await go(fx2, happy());
  assert.match(run2.calls.find((x) => x.k === "all~0").prompt, /Set `evidence_run` to true/, "a shell child is");
});

test("full depth: proof follows a finding by its content, also after a resume that leaves out a dropped seat", async () => {
  const fx = fixture(); routes(fx); trusted(fx);
  const fidOf = (o, title) => new RegExp(`"fid": "(f\\w+)"(?:(?!"fid")[\\s\\S])*?"title": "${title}"`).exec(readFileSync(o.promptFile, "utf8"))[1];
  let composed = 0;
  const answers = {
    "all~0": { findings: [F({ title: "Zero", line: 4 })] },
    "all~1": { findings: [F({ title: "Q", line: 2 }), F({ title: "R", line: 3, severity: "should", evidence_run: true })] },
    "all~2": { findings: [] },
    merge: (o) => [C("c1", { title: "Q", found: [S1], members: [fidOf(o, "Q")] }), C("c2", { title: "R", line: 3, severity: "should", found: [S1], members: [fidOf(o, "R")] })],
    "v~0": dropOf("timeout"), "v~2": [drop("c1"), keep("c2")],
    compose: () => { if (!composed++) throw new ChildFailed("judge timeout"); return { body: "Summary.", comments: [{ id: "c1", body: "**must:** q" }, { id: "c2", body: "**should:** r" }] }; },
  };
  const opts = { depth: "full", decide: async () => ({ decision: "agreed", raw: null }) };
  const first = await go(fx, answers, opts);
  assert.equal(first.r.exit, 4, first.r.summary);
  const { r, run } = await go(fx, answers, opts);
  assert.equal(r.exit, 0, r.summary);
  const c1 = agreedInCompose(run).find((x) => x.id === "c1");
  assert.equal(c1.severity, "should", "c1 has no run of its own: R's run does not prove it");
  assert.match(threadAt(fx, 2), /Unproven/);
});

test("full depth: at review 3 an unproven must lowered to should does not post", async () => {
  const fx = fixture(); routes(fx); trusted(fx);
  savePrState(fx.state, N, { ...prState(fx.state, N), reviews: 2 });
  const { r } = await go(fx, split(), { decide: async () => ({ decision: "agreed", raw: null }), depth: "full" });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(posts(fx)[0].threads.length, 0);
  assert.equal(posts(fx)[0].event, "COMMENT", "the lowered finding still counts: no APPROVE");
  assert.match(posts(fx)[0].body, /1 unproven finding was left out: review 3 posts only must findings\./);
  assert.doesNotMatch(posts(fx)[0].body, /effort limit/, "a higher effort would not post it");
});

test("full depth: a `proven` the judge copies into a merge cluster proves nothing", async () => {
  const fx = fixture(); routes(fx); trusted(fx);
  const { r, run } = await go(fx, split({ merge: [C("c1", { found: [S0], proven: true })] }), { decide: async () => ({ decision: "agreed", raw: null }), depth: "full" });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(agreedInCompose(run)[0].severity, "should");
  assert.match(threadAt(fx, 2), /Unproven/);
});

test("full depth: a comment held by the secret scan keeps its proof status in the follow-up", async () => {
  const fx = fixture(); routes(fx); trusted(fx);
  const token = "ghp_" + "E".repeat(36);
  const answers = happy({ compose: { body: "Summary.", comments: [{ id: "c1", body: `**must:** token ${token} leaks` }] } });
  await go(fx, answers, { mode: "loop", depth: "full" });
  const [q] = openQuestions(fx.state);
  assert.equal(q.finding.proven, false);
  answer(fx.state, q.id, "post");
  const again = await go(fx, answers, { depth: "full" });
  assert.equal(again.r.exit, 0, again.r.summary);
  assert.match(posts(fx)[1].threads[0].body, /\[REDACTED:github-token\] leaks\n\nUnproven: no run in this review shows this case\.\n\n<!--/);
});

test("full depth: a held comment answered post goes out with its checked body: a failing suggestion keeps no code", async () => {
  const fx = fixture({ "a.test.js": "" }); routes(fx); trusted(fx);
  userConfig({ review: { checks: [MUTATE], mutants: { max: 1 } } });
  const token = "ghp_" + "F".repeat(36);
  const answers = happy({ compose: { body: "Summary.", comments: [{ id: "c1", body: `${suggest("const b = 99;")}\n\ntoken ${token}` }] } });
  await go(fx, answers, { mode: "loop", depth: "full" });
  const [q] = openQuestions(fx.state);
  answer(fx.state, q.id, "post");
  const again = await go(fx, answers, { depth: "full" });
  assert.equal(again.r.exit, 0, again.r.summary);
  const t = posts(fx)[1].threads[0].body;
  assert.doesNotMatch(t, /const b = 99/);
  assert.match(t, /Engine note: the suggested code was left out, because t failed/);
  assert.equal(t.match(/Unproven/g).length, 1, "one engine Unproven line");
});

test("full depth: an answered finding posted by a follow-up says its suggestion was not checked", async () => {
  const fx = fixture(); routes(fx); trusted(fx);
  const answers = split({ merge: [C("c1", { found: [S0], fix: "```suggestion\nconst b = 99;\n```" })] });
  await go(fx, answers, { mode: "loop", depth: "full", decide: async () => ({ decision: "unsure", raw: null }) });
  const [q] = openQuestions(fx.state);
  answer(fx.state, q.id, "post");
  const again = await go(fx, answers, { depth: "full" });
  assert.equal(again.r.exit, 0, again.r.summary);
  assert.match(posts(fx)[1].threads[0].body, /const b = 99;\n```\n\nEngine note: this fix was not checked, because a follow-up runs no test\./);
});

test("full depth: an unproven finding off the diff keeps its mark in the summary line", async () => {
  const fx = fixture(OFF_FILES); routes(fx); trusted(fx);
  const { r } = await go(fx, happy({ merge: [C("c1"), C("c2", { ...OFF, title: "Off diff" })], "v~2": [keep("c1"), keep("c2")],
    compose: { body: "Changes a.", comments: [{ id: "c1", body: "**must:** one" }, { id: "c2", body: "**must:** two\n\nmore" }] } }), { depth: "full" });
  assert.equal(r.exit, 0, r.summary);
  assert.match(posts(fx)[0].body, /\[`b\.js`\]\(https:\/\/github\.com\/o\/r\/blob\/\w+\/b\.js#L1\): \*\*must:\*\* two \(unproven\)/);
});

test("full depth: an unproven finding off the diff keeps its mark in a follow-up", async () => {
  const fx = fixture(OFF_FILES); routes(fx); trusted(fx);
  const answers = split({ merge: [C("c1", { found: [S0], ...OFF })] });
  await go(fx, answers, { mode: "loop", depth: "full", decide: async () => ({ decision: "unsure", raw: null }) });
  const [q] = openQuestions(fx.state);
  answer(fx.state, q.id, "post");
  const again = await go(fx, answers, { depth: "full" });
  assert.equal(again.r.exit, 0, again.r.summary);
  assert.match(posts(fx)[1].body, /\[`b\.js`\]\(https:\/\/github\.com\/o\/r\/blob\/\w+\/b\.js#L1\): \*\*must:\*\* Off by one \(unproven\)/);
});

test("2 split clusters with one fingerprint get a decision each", async () => {
  const fx = fixture(); routes(fx);
  // the fingerprint has no line: the same title at lines 2 and 3 gives 2 clusters with one fp
  let calls = 0;
  const decide = async () => ({ decision: calls++ ? "rejected" : "agreed", raw: null });
  const { r, run } = await go(fx, split({ merge: [C("c1", { found: [S0] }), C("c2", { found: [S0], line: 3 })], "v~1": [keep("c1"), keep("c2")], "v~2": [drop("c1"), drop("c2")] }), { decide });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(calls, 2, "c2 is not given c1's decision");
  assert.deepEqual(agreedInCompose(run).map((x) => x.id), ["c1"]);
  // the judge's id never reaches the file name: a cached merge.json from an older run is not validated again
  assert.ok(readdirSync(join(r.runDir, "decide")).every((n) => /^[0-9a-f]{40}\.json$/.test(n)));
});

test("a cached merge output that fails the schema runs the merge again", async () => {
  const fx = fixture(); routes(fx);
  let composed = 0;
  const answers = happy({ compose: () => { if (!composed++) throw new ChildFailed("judge timeout"); return { body: "Summary.", comments: [{ id: "c1", body: "**must:** off by one" }] }; } });
  const first = await go(fx, answers);
  assert.equal(first.r.exit, 4, first.r.summary);
  // a merge.json from before the duplicate-id check: 2 clusters named c1
  const runs = join(fx.state, "pr", String(N), "runs");
  writeFileSync(join(runs, readdirSync(runs)[0], "merge", "merge.json"), JSON.stringify([C("c1"), C("c1", { line: 3 })]));
  const { r, run } = await go(fx, answers);
  assert.equal(r.exit, 0, r.summary);
  assert.ok(run.calls.some((c) => c.k === "merge"), "the merge ran again");
  assert.equal(posts(fx)[0].threads.length, 1);
});

test("a cached vote that fails the schema runs the vote again", async () => {
  const fx = fixture(); routes(fx);
  let composed = 0;
  const answers = happy({ compose: () => { if (!composed++) throw new ChildFailed("judge timeout"); return { body: "Summary.", comments: [{ id: "c1", body: "**must:** off by one" }] }; } });
  const first = await go(fx, answers);
  assert.equal(first.r.exit, 4, first.r.summary);
  // a vote.json from an older engine: a vote the schema does not know
  const runs = join(fx.state, "pr", String(N), "runs");
  writeFileSync(join(runs, readdirSync(runs)[0], "round2", "v~2.json"), JSON.stringify([{ id: "c1", vote: "maybe" }]));
  const { r, run } = await go(fx, answers);
  assert.equal(r.exit, 0, r.summary);
  assert.ok(run.calls.some((c) => c.k === "v~2"), "the vote ran again");
  assert.equal(posts(fx)[0].threads.length, 1);
});

test("2 split clusters with one fingerprint at 2 lines get a question each; an answer settles its own line", async () => {
  const fx = fixture(); routes(fx);
  // the fingerprint has no line: the same title at lines 2 and 3 gives 2 clusters with one fp
  const answers = split({ merge: [C("c1", { found: [S0] }), C("c2", { found: [S0], line: 3 })], "v~1": [keep("c1"), keep("c2")], "v~2": [drop("c1"), drop("c2")],
    compose: { body: "Summary.", comments: [{ id: "c1", body: "**must:** one" }] } });
  const first = await go(fx, answers);
  assert.equal(first.r.exit, 3, first.r.summary);
  const qs = openQuestions(fx.state);
  assert.deepEqual(qs.map((q) => q.finding.line).sort(), [2, 3]);
  answer(fx.state, qs.find((q) => q.finding.line === 2).id, "post");
  const again = await go(fx, answers);
  assert.equal(again.r.exit, 3, "line 3 still waits for its own answer");
  assert.deepEqual(openQuestions(fx.state).map((q) => q.finding.line), [3]);
});

// #69: a problem in code the PR touches but did not cause.
const PRE = { lens: "correctness", severity: "pre-existing", file: "b.js", line: 1, title: "Old leak", case: "b never closes", evidence: "trace", fix: "close b" };
// every round-1 finding of the merge prompt is a member: the level of a cluster follows its members
const allFids = (o) => [...readFileSync(o.promptFile, "utf8").matchAll(/"fid": "(f\w+)"/g)].map((m) => m[1]);
const preRun = { all: { findings: [PRE] }, merge: (o) => [{ ...PRE, id: "c1", found: [S0, S1], members: allFids(o) }], "v~2": [keep("c1")], compose: { body: "Changes a.", comments: [] } };

test("pre-existing: posts once, collapsed at the end of the summary, never inline, and does not block", async () => {
  const fx = fixture({ "b.js": "const b = open();\n" }); routes(fx);
  const { r } = await go(fx, preRun);
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx)[0];
  assert.equal(p.event, "APPROVE");
  assert.equal(p.threads.length, 0);
  assert.match(p.body, /<details><summary>1 pre-existing finding: in code this PR touches, not caused by it\. Not blocking\.<\/summary>\n\n- Old leak \(\[`b\.js`\]\([^)]+b\.js#L1\)\): b never closes\n<\/details>\n\n<!-- pr-review [^\n]+ -->$/);
  assert.deepEqual(counts(p.body), { must: 0, questions: 0, gaps: 0 });
  assert.ok(prState(fx.state, N).settled.includes(keyOf(fingerprint(PRE), 1, "const b = open();")));
});

test("pre-existing: a later pass does not raise it again", async () => {
  const fx = fixture({ "b.js": "const b = open();\n" }); routes(fx);
  await go(fx, preRun);
  assert.match(posts(fx)[0].body, /1 pre-existing finding/);
  savePrState(fx.state, N, { ...prState(fx.state, N), lastReviewedSha: fx.base });
  // raised again at a level pass 2 allows: only the settled fingerprint can drop it
  const again = { ...PRE, severity: "should" };
  const { r, run } = await go(fx, { ...preRun, all: { findings: [again], earlier: [] }, merge: [{ ...again, id: "c1", found: [S0, S1] }], compose: { body: "No new findings.", comments: [] } });
  assert.equal(r.exit, 0, r.summary);
  assert.ok(!run.calls.some((c) => c.k === "v~2"), "dropped before the vote");
  assert.deepEqual(JSON.parse(readFileSync(join(r.runDir, "clusters.json"), "utf8")).dropped.map((d) => d.reason), ["settled"]);
  assert.doesNotMatch(posts(fx)[1].body, /pre-existing/);
});

test("#92: a finding still settled by an fp:line entry of an older engine gets its anchored key", async () => {
  const fx = fixture({ "b.js": "const b = open();\n" }); routes(fx);
  savePrState(fx.state, N, { ...prState(fx.state, N), settled: [findingKey(fingerprint(PRE), 1)] });
  const { r } = await go(fx, { ...preRun, compose: { body: "No new findings.", comments: [] } });
  assert.equal(r.exit, 0, r.summary);
  assert.deepEqual(JSON.parse(readFileSync(join(r.runDir, "clusters.json"), "utf8")).dropped.map((d) => d.reason), ["settled"]);
  assert.ok(prState(fx.state, N).settled.includes(keyOf(fingerprint(PRE), 1, "const b = open();")), "the line can move now and stay settled");
});

test("#92: a reindent keeps a .js finding settled, but unsettles one in a whitespace-significant .py file", async () => {
  const fx = fixture({ "b.py": "if x:\n    y()\n    z()\n" }); routes(fx);
  const py = { file: "b.py", line: 3, title: "z runs only when x" };
  const both = (compose) => ({ all: { findings: [F()] }, merge: [C("c1"), C("c2", py)], "v~2": [keep("c1"), keep("c2")], compose });
  await go(fx, both({ body: "Two.", comments: [{ id: "c1", body: "**must:** one" }, { id: "c2", body: "**must:** two" }] }));
  git(fx.seed, "checkout", "-q", "feat");
  const b = commit(fx.seed, { "a.js": "const a = 2;\n  const  b = 3;\nconst c = 4;\nconst d = 5;\n", "b.py": "if x:\n    y()\nz()\n" }, "style: indent");
  git(fx.seed, "push", "-qf", fx.origin, "HEAD:refs/pull/5/head");
  routes(fx, { head: b });
  const { r } = await go(fx, both({ body: "One.", comments: [{ id: "c2", body: "**must:** two" }] }));
  assert.equal(r.exit, 0, r.summary);
  const cl = JSON.parse(readFileSync(join(r.runDir, "clusters.json"), "utf8"));
  assert.deepEqual([cl.clusters.map((c) => c.file), cl.dropped.map((d) => [d.finding.file, d.reason])], [["b.py"], [["a.js", "settled"]]]);
});

test("#92: a finding on a line past the end of its file is dropped at the merge step", async () => {
  const fx = fixture(); routes(fx);
  const { r } = await go(fx, { ...happy(), merge: [C("c1", { line: 5 })], compose: { body: "No new findings.", comments: [] } });
  assert.equal(r.exit, 0, r.summary);
  assert.deepEqual(JSON.parse(readFileSync(join(r.runDir, "clusters.json"), "utf8")).dropped.map((d) => d.reason), ["past end of file"]);
  assert.ok(!prState(fx.state, N).settled.includes(findingKey(fingerprint(F()), 5)), "no fp:line entry for code that is not there");
});

test("pre-existing: the only finding keeps the loop's unanimous zero", async () => {
  const fx = fixture({ "b.js": "const b = open();\n" }); routes(fx);
  const { r } = await go(fx, preRun, { mode: "loop", effort: "medium" });
  assert.equal(r.exit, 0, r.summary);
  assert.ok(!r.reasons.includes("loop: not unanimous zero"), r.reasons.join("; "));
});

test("pre-existing: a split vote drops it, with no jev call and no question", async () => {
  const fx = fixture({ "b.js": "const b = open();\n" }); routes(fx);
  let asked = 0;
  const { r } = await go(fx, { ...preRun, merge: (o) => [{ ...PRE, id: "c1", found: [S0], members: allFids(o) }], "v~1": [keep("c1")], "v~2": [drop("c1")] }, { decide: async () => { asked++; return { decision: "unsure" }; } });
  assert.equal(r.exit, 0, r.summary);
  assert.equal(asked, 0);
  assert.equal(openQuestions(fx.state).length, 0);
  assert.doesNotMatch(posts(fx)[0].body, /pre-existing/);
  assert.ok(prState(fx.state, N).settled.includes(keyOf(fingerprint(PRE), 1, "const b = open();")));
});

test("pre-existing: \"No new findings.\" is dropped when the body lists one", async () => {
  const fx = fixture({ "b.js": "const b = open();\n" }); routes(fx);
  await go(fx, { ...preRun, compose: { body: "No new findings.", comments: [] } });
  assert.doesNotMatch(posts(fx)[0].body, /No new findings/);
});

test("pre-existing: on a line the PR changed it takes a raised level and posts inline", async () => {
  const fx = fixture({ "b.js": "const b = open();\n" }); routes(fx);
  // a.js line 1 is added by the PR: every seat calling it pre-existing is not enough
  const onA = { ...PRE, file: "a.js" };
  const { r } = await go(fx, { ...preRun, all: { findings: [onA] }, merge: (o) => [{ ...onA, id: "c1", found: [S0, S1], members: allFids(o) }], compose: { body: "Changes a.", comments: [{ id: "c1", body: "**should:** leak" }] } });
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx)[0];
  assert.equal(p.threads.length, 1);
  assert.doesNotMatch(p.body, /pre-existing/);
});

test("pre-existing: on a line the PR changed it breaks the loop's unanimous zero", async () => {
  const fx = fixture({ "b.js": "const b = open();\n" }); routes(fx);
  const onA = { ...PRE, file: "a.js" };
  // the judge merges nothing, so no agreed finding hides the unanimous-zero gate
  const { r } = await go(fx, { ...preRun, all: { findings: [onA] }, merge: [], compose: { body: "Changes a.", comments: [] } }, { mode: "loop", effort: "medium" });
  assert.ok(r.reasons.includes("loop: not unanimous zero"), r.reasons.join("; "));
});

test("pre-existing: one seat or the judge alone cannot turn a must into pre-existing", async () => {
  const fx = fixture(); routes(fx);
  await go(fx, happy({ "all~1": { findings: [F({ severity: "pre-existing" })] }, merge: (o) => [C("c1", { severity: "pre-existing", members: allFids(o) })] }));
  assert.equal(posts(fx)[0].event, "REQUEST_CHANGES");
});

// sast (#70): a stub semgrep prints these results and records its arguments; the env goes back after the test.
const semgrep = (t, results) => {
  const d = mkdtempSync(join(tmpdir(), "semgrep-")), was = process.env.PR_REVIEW_SEMGREP;
  writeFileSync(join(d, "out.json"), JSON.stringify({ results }));
  writeFileSync(join(d, "semgrep"), `#!/bin/sh\ncat >/dev/null\necho "$@" >"${d}/args"\ncat "${d}/out.json"\n`);
  chmodSync(join(d, "semgrep"), 0o755);
  process.env.PR_REVIEW_SEMGREP = join(d, "semgrep");
  t.after(() => { process.env.PR_REVIEW_SEMGREP = was; });
  return () => readFileSync(join(d, "args"), "utf8");
};
const HIT = (line, rule) => ({ check_id: rule, path: "a.js", start: { line }, extra: { message: `bad at ${line}` } });

test("sast: a hit the seats keep is posted, a hit they drop or off the added lines is not, and the summary names semgrep", async (t) => {
  semgrep(t, [HIT(2, "r.kept"), HIT(3, "r.dropped"), { ...HIT(1, "r.unchanged-file"), path: "x.js" }]);
  const fx = fixture(); routes(fx);
  const [A, B] = sastClusters({ hits: [HIT(2, "r.kept"), HIT(3, "r.dropped")].map((h) => ({ rule: h.check_id, file: h.path, line: h.start.line })) }, []);
  const votes = [keep(A.id), drop(B.id)];
  const { r } = await go(fx, happy({ "v~0": votes, "v~1": votes, "v~2": [keep("c1"), ...votes],
    compose: { body: "Changes a.", comments: [{ id: "c1", body: "**must:** off by one" }, { id: A.id, body: "**should:** kept hit" }] } }));
  assert.equal(r.exit, 0, r.summary);
  const p = posts(fx)[0];
  assert.deepEqual(p.threads.map((x) => [x.line, x.body.split("\n")[0]]), [[2, "**must:** off by one"], [2, "**should:** kept hit"]]);
  assert.match(p.body, /What was checked: light depth, no checks run\. Static analysis: semgrep \(2 hits on added lines\)\./);
});

test("sast: no semgrep installed, the review runs and the log says it was skipped", async () => {
  const fx = fixture(); routes(fx);
  const logs = [];
  const { r } = await go(fx, happy(), { log: (m) => logs.push(m) });
  assert.equal(r.exit, 0, r.summary);
  assert.ok(logs.includes("static analysis: semgrep is not installed, skipped"), logs.join("\n"));
  assert.doesNotMatch(posts(fx)[0].body, /Static analysis/);
});

test("sast: review.sast false runs no semgrep", async (t) => {
  const args = semgrep(t, []);
  const fx = fixture(); routes(fx);
  userConfig({ review: { sast: false } });
  const { r } = await go(fx, happy());
  assert.equal(r.exit, 0, r.summary);
  assert.throws(args);
});

test("sast: the repo's semgrep rules are used for a trusted author only", async (t) => {
  for (const trust of [false, true]) {
    const args = semgrep(t, []);
    const fx = fixture({ ".semgrep.yml": "rules: []\n" }); routes(fx);
    if (trust) trusted(fx);
    await go(fx, happy());
    assert.match(args(), trust ? /--config \.semgrep\.yml / : /--config p\/default /);
  }
});

test("the run summary gives the tokens and cost per stage and the PR total", async () => {
  const fx = fixture(); routes(fx);
  userConfig({ prices: { opus: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 } } });
  const compose = (o) => {
    writeFileSync(o.outFile.replace(/\.json$/, ".usage.json"), JSON.stringify({ input: 1e6, output: 4e4, cache_read: 0, cache_creation: 0, model: "opus" }));
    return happy().compose;
  };
  const { r } = await go(fx, happy({ compose }));
  assert.equal(r.exit, 0, r.summary);
  assert.match(r.summary, /\ntokens: (?:.*; )?compose input 1000000 output 40000 cache_read 0 cache_creation 0 cost 6\.0000/);
  assert.match(r.summary, /\nPR total: input 1000000 output 40000 cache_read 0 cache_creation 0 cost 6\.0000$/m);
});
