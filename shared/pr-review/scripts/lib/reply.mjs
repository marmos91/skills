// Reply flow for one review thread (spec 7.2, 7.3, 7.5 rule 6).
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as github from "./github.mjs";
import { runChild as realRunChild, ChildFailed, stopping } from "./child.mjs";
import { askJev } from "./decider.mjs";
import { budgetLeft } from "./convergence.mjs";
import { withLimits } from "./config.mjs";
import { prData, replyPrompt, seatData } from "./prompts.mjs";
import { ownKeys, scanOutbound } from "./secrets.mjs";
import { noMarkup } from "./learnings.mjs";
import { canDrive } from "./trust.mjs";
import { prState, savePrState, stateRoot } from "./state.mjs";

const CORRECT = "The last comment in this thread, by the other party, is correct about this code.";
const NEW_ARG = "This reply adds a new argument or new evidence.";
const family = (s) => `${s.harness}|${s.model.split("/")[0]}`;
// A thread's comments for a model or jev. Our own markers carry only ids, and gitleaks reads their key= hash as a secret,
// which would hold every jev call on the thread: they are left out.
export const commentsData = (t, label) => prData(JSON.stringify(t.comments.map((c) => ({ author: c.author, body: String(c.body ?? "").replace(/\n*<!-- pr-review [^\n<>]*-->/g, "") })), null, 2), label);
const threadData = (t) => commentsData(t, "the PR and its commenters");
const isSkip = (b) => b.replace(/[`\p{P}\s]/gu, "").toUpperCase() === "SKIP";

/**
 * Answer the newest human comment of one review thread.
 * Extra inputs: frame (from frame()), config, runDir; injectable gh, runChild, jev, queue, stopping; routerUp.
 * queue(item) gets { kind: "reply", reason, pr, sha, threadId, commentId, path, line, mode, positions?, hits? }.
 * -> { action: "replied"|"queued"|"skipped", resolved, queued: [items] }
 */
export async function reply({ repo, n, threadId, mode, frame, config, runDir, gh = github, runChild = realRunChild, jev, queue = () => {}, routerUp, stopping: isStopping = () => stopping }) {
  const ask = jev ?? (async (q, text) => (await askJev(q, text, config, { own: ownKeys(frame.ctxDir) })).answer);
  // A signal killed jev: its "unsure" is not an answer, so nothing is queued; the next run asks again.
  jev = async (q, text) => {
    const a = await ask(q, text);
    if (isStopping()) throw new ChildFailed("engine is stopping on a signal");
    return a;
  };
  const queued = [];
  const t = (await gh.threads(repo, n)).find((x) => x.id === threadId);
  if (!t) throw new Error(`thread ${threadId} not found on ${repo}#${n}`);
  const me = await gh.viewer();
  // Bots and ignored authors do not count: answer the newest comment by a person.
  const last = t.comments.findLast((c) => c.authorType !== "Bot" && !config.loop.authors_ignore.includes(c.author));
  const result = (action, resolved = false) => ({ action, resolved, queued });
  const enqueue = (reason, extra = {}) => {
    const item = { kind: "reply", reason, pr: n, sha: frame.headSha, threadId, commentId: last.id, path: t.path, line: t.line ?? t.originalLine, mode, ...extra };
    queued.push(item);
    queue(item);
    return result("queued");
  };
  const repoState = stateRoot(repo);

  // Crash after the post, before the bookkeeping: GitHub has the reply, so only finish the state.
  const pending = prState(repoState, n).pending?.[threadId];
  if (pending) {
    if (await gh.findMarker(repo, n, pending.key)) {
      const resolved = await finish(pending);
      // our posted reply is still the newest comment: done; a newer human comment falls through to an answer
      if (!last || last.author === me) return result("replied", resolved);
    } else {
      const s = prState(repoState, n);
      delete s.pending[threadId];
      savePrState(repoState, n, s);
    }
  }

  // Rule 7.3: only a new human comment gets an answer; our own last comment means it was answered.
  if (!last || last.author === me) return result("skipped");
  // A resolved thread reopens for us only when someone answers our reply.
  const mine = t.comments.findLast((x) => x.author === me);
  if (t.isResolved && !mine) return result("skipped");
  if (!(await canDrive(gh, repo, me)(last.author))) return enqueue("not-collaborator");
  if (!budgetLeft(prState(repoState, n), config).replies(threadId)) {
    return enqueue("budget", { positions: [
      { side: "ours", commentId: mine?.id ?? null, body: mine?.body ?? null },
      { side: "theirs", author: last.author, commentId: last.id, body: last.body },
    ] });
  }

  const dir = join(runDir, "reply", encodeURIComponent(threadId), String(last.id));
  mkdirSync(dir, { recursive: true });
  const seat = async (role, s, draft) => {
    const promptFile = join(dir, `${role}.prompt`);
    writeFileSync(promptFile, replyPrompt(frame, t, role, draft));
    return runChild({ trusted: frame.shellOk, seat: withLimits(config, s), promptFile, outFile: join(dir, `${role}.json`), worktree: frame.worktree, ctxDir: frame.ctxDir, schema: "reply", routerUp });
  };

  const drafter = config.seats[0];
  const challenger = config.seats.find((s) => family(s) !== family(drafter));
  if (!challenger) return enqueue("no-challenger");
  const d = await seat("draft", drafter);
  const c = await seat("challenge", challenger, { position: d.position, body: d.body });
  let position = d.position;
  if (c.position !== d.position) {
    // The question is about the other party's comment, so yes = accept for our side on any PR.
    const role = frame.ownPr ? "the reviewer" : "the PR author";
    const v = await jev(CORRECT, [
      `The other party is ${last.author}, ${role}. We are ${me}. The newest comment by a person in the thread below is by the other party.`,
      threadData(t), seatData(JSON.stringify([d, c], null, 2)),
    ].join("\n"));
    position = v === "yes" ? "accept" : v === "no" ? "push_back" : null;
    // Own PR: a split never concedes by default; jev must pick a side a seat argued, else Marco decides.
    if (!position || ![d, c].some((x) => x.position === position)) return enqueue("unsure", { positions: [d, c] });
  }
  const agreed = [d, c].find((x) => x.position === position);
  const body = (await seat("compose", config.judge, { position, body: agreed.body })).body.trim();
  // The judge (SKIP) or jev finds a repeat: it goes to Marco, not to the thread (7.5 rule 7).
  if (isSkip(body) || (mine && (await jev(NEW_ARG, `${threadData(t)}\n${seatData(body)}`)) === "no")) {
    enqueue("repeat", { positions: [d, c] });
    return result("skipped");
  }

  const hex = createHash("sha1").update(`reply\0${threadId}\0${last.id}`).digest("hex"), key = `key=${hex}`;
  const full = `${noMarkup(body)}\n\n<!-- pr-review run=${basename(runDir)} sha=${frame.headSha} ${key} -->`;
  const scan = scanOutbound(full, { repo, own: [hex, ...ownKeys(frame.ctxDir)] });
  if (!scan.ok) return enqueue("secret", { hits: scan.hits });

  const rec = {
    key, position,
    // Engine text only: no model or reviewer words in todo.md.
    todo: position === "accept" && frame.ownPr ? `- [ ] PR #${n} ${t.path}:${t.line ?? t.originalLine}: accepted review point, change pending. https://github.com/${repo}/pull/${n}#discussion_r${last.id}\n` : null,
    // Resolve only threads Marco started; an accept on his own PR waits for the fix in the head.
    resolve: position === "accept" && !frame.ownPr && t.comments[0].author === me && !t.isResolved,
  };
  const s = prState(repoState, n);
  s.pending = { ...s.pending, [threadId]: rec };
  savePrState(repoState, n, s);
  // GitHub has no replies to replies: answer on the first comment.
  if (!(await gh.findMarker(repo, n, key))) await gh.reply(repo, n, t.comments[0].id, full);
  return result("replied", await finish(rec));

  async function finish(p) {
    const st = prState(repoState, n);
    st.replies = { ...st.replies, [threadId]: (st.replies[threadId] ?? 0) + 1 };
    if (p.todo) {
      mkdirSync(repoState, { recursive: true });
      const file = join(repoState, "todo.md");
      // a crash after the append re-runs finish(); the line is unique by its URL
      if (!(existsSync(file) && readFileSync(file, "utf8").includes(p.todo))) appendFileSync(file, p.todo);
    }
    let resolved = false;
    // A thread in st.resolved that is open again was reopened by a human: leave it.
    if (p.resolve && t.viewerCanResolve && !(st.resolved ?? []).includes(threadId)) {
      await gh.resolve(threadId);
      st.resolved = [...(st.resolved ?? []), threadId];
      resolved = true;
    }
    delete st.pending[threadId];
    savePrState(repoState, n, st);
    return resolved;
  }
}

/**
 * "Fixed in <commit link>." on a review thread. When our reply is the newest comment, it gets the link
 * (no second reply); else the link is a reply on the first comment, unless `posted`. t may be null.
 * -> false when the secret scan holds the text, else true.
 */
export async function linkFix(gh, repo, n, { t, commentId, sha, me, tail = "", own = [], posted = false }) {
  const link = `Fixed in [\`${sha.slice(0, 7)}\`](https://github.com/${repo}/commit/${sha}).`;
  const msg = tail ? `${link}\n\n${tail}` : link;
  if (!scanOutbound(msg, { repo, own }).ok) return false;
  // a thread longer than the fetched page: its newest comment is unknown, so reply
  const whole = t && t.comments.length === (t.commentCount ?? t.comments.length);
  const last = whole && t.comments.length > 1 && t.comments.at(-1).author === me ? t.comments.at(-1) : null;
  // the amend keeps the marker (tail), so a later call finds it even when the thread grows past one page
  if (last) {
    const body = String(last.body).trimEnd();
    const add = [body.includes(`/commit/${sha}`) ? null : link, tail && !body.includes(tail) ? tail : null].filter(Boolean);
    if (add.length) await gh.editComment(repo, last.id, [body, ...add].join("\n\n"));
  }
  else if (!posted) await gh.reply(repo, n, commentId, msg);
  return true;
}
