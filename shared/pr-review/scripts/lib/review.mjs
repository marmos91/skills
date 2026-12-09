// Review pipeline (spec 6): frame -> round1 -> merge -> round2 -> tally -> decide -> compose -> post.
// Every child output and stage gets a marker (spec 8), so a rerun continues where the last run stopped.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import * as github from "./github.mjs";
import { runChild as realRunChild, ChildFailed, SeatDropped, stopping, harnessFor } from "./child.mjs";
import { WHOLE_PR_LENSES, applyEffort, loadUserConfig, lowerEffort, pickEffort, plannedChildren, seatId, seatsForLens, withLimits } from "./config.mjs";
import { frame as realFrame, git, readTree, cleanupWorktree, HeadMoved, DiffTooLarge } from "./frame.mjs";
import { composePrompt, mergePrompt, round1Prompt, votePrompt } from "./prompts.mjs";
import { tally } from "./tally.mjs";
import { validate } from "./schema.mjs";
import { allowedSeverities, filterNew, findingKey, fingerprint, learnKey, settledKey } from "./convergence.mjs";
import { learn, learnedKeys, noMarkup, parseMarker, suggestion } from "./learnings.mjs";
import { codeLink, diffLine, linkRefs, parseHunks, place } from "./hunks.mjs";
import { verdict, whyNotApproved, withdraws } from "./verdict.mjs";
import { postApproval } from "./tick.mjs";
import { redact, scanOutbound } from "./secrets.mjs";
import { hygiene as realHygiene } from "./hygiene.mjs";
import { limiter } from "./limit.mjs";
import { decide as realDecide } from "./decider.mjs";
import { linkFix } from "./reply.mjs";
import { answer, appliedAnswer, openQuestions, pendingAnswers, queueQuestion, waitingQuestions } from "./questions.mjs";
import { runSast, sastClusters, sastLine } from "./sast.mjs";
import { applyProof, checkFix, directionOnly, isProven, markUnproven, mutantFindings, proofLine, runMutants, scopePatch, suggestionOf, uncheckedNote } from "./proof.mjs";
import { cherryPicked, coreCandidates, depthLine, pickDepth, queueCoreQuestion, readCorePaths, runSetup, settleCoreQuestions } from "./setup.mjs";
import { FINAL_STAGE, VERSION, acquireLock, done, markDone, prState, runDir as pickRunDir, savePrState, stateRoot, commitStatus, decision, nextStep, summaryMarker, prUsage, usageByStage, usageText, writeAtomic } from "./state.mjs";

export const STAGES = ["frame", "setup", "round1", "merge", "round2", "tally", "decide", "compose", "post"];
const RANK = { must: 0, should: 1, nit: 2, "pre-existing": 3 };
const sha1 = (s) => createHash("sha1").update(s).digest("hex");
const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));
const save = (f, v) => writeAtomic(f, JSON.stringify(v, null, 2) + "\n");
// fp= on inline comments lets a later run link a thread to its findings (spec 6.4), one fp per finding the comment covers; key= is the dedupe key.
// A regular file of the head tree, asked of git: a PR symlink never makes the review touch a host path.
const headFile = (dir, sha, p) => { try { return /^100\d{3} blob /.test(git(dir, ["ls-tree", sha, "--", p])); } catch { return false; } };
// The dedupe key of an inline comment: a fingerprint can post at 2 lines (split clusters), each its own thread.
const inlineKeyOf = (sha, fp, file, line) => sha1(`inline\0${sha}\0${fp}\0${file}\0${line}`);
// An engine before #75 keyed a comment by sha and fp only: a rerun at that head finds it under either key.
const seenInline = (seen, sha, fp, file, line) => seen.has(inlineKeyOf(sha, fp, file, line)) || seen.has(sha1(`inline\0${sha}\0${fp}`));
// learn= carries the learn key of each finding, which a decline learns (learnings.mjs).
const marker = (runId, sha, key, fp, learn) => `<!-- pr-review run=${runId} sha=${sha} key=${key}${learn ? ` learn=${learn}` : ""}${fp ? ` fp=${fp}` : ""} -->`;
const oneLine = (t) => String(t).replace(/\s+/g, " ").trim();
// Fields the seats and the judge see; engine bookkeeping stays out of prompts.
const view = ({ seats, fp, answered, ...c }) => c;
// A drop answer is learned when a run applies it, not when it is given: a stale answer is never learned.
const learnDrop = (o, q) => {
  if (q.answer !== "drop" || q.finding?.secret) return;
  const lines = learn(o.repoState, [learnKey(q.finding)], `PR #${q.pr}: ${q.finding.title ?? ""}`, o.repo);
  if (lines.length) o.log(suggestion(lines));
};
// GitHub text that the engine puts into a posted body: no markup, no mentions, no marker look-alikes.
export const safeText = (s) => String(s ?? "").replace(/[<>@`]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
// The masked hits (fp included, never the value) of an answered "post" that still hits after redaction.
const stillHeld = (where, hits) => `${where}: answered "post", but the comment still hits after redaction: ${hits.join("; ")}. Not posted; asked again. Remove the value, or allow a hit by its fp in secret-scan's allow.txt${hits.some((h) => !/fp [0-9a-f]{12}/.test(h)) ? " (a hit with no fp is from gitleaks: use a gitleaks:allow comment or a GITLEAKS_CONFIG allowlist)" : ""}`;
const ruleIds = (hits) => [...new Set(hits.map((h) => h.split(":")[0]))].join(", ");

/** Config, flag or state problems: exit 1, not a failed stage. */
export class SetupError extends Error { constructor(m) { super(m); this.name = "SetupError"; } }
// maxDiffLines (--max-diff-lines) wins over review.max_diff_lines at every level.
const config0 = (o, maxDiffLines) => {
  let c;
  try { c = loadUserConfig(o); } catch (e) { throw new SetupError(e.message); }
  if (maxDiffLines) c.review.max_diff_lines = maxDiffLines;
  return c;
};

/**
 * Review one PR. -> { exit: 0|3|4, summary, runDir?, url?, event?, questions?, planned? }
 * Options: repo, n, mode ("interactive"|"loop"), effort, depth, dryRun, until, restart, lenses, maxDiffLines, configPath, repoDir;
 * injectable gh, runChild, decide, frame, hygiene, log(line); lock=false when the caller holds it.
 */
export async function review(opts) {
  const { repo, n, mode = "interactive", lock = true } = opts;
  if (!["interactive", "loop"].includes(mode)) throw new SetupError(`mode must be interactive or loop, got ${mode}`);
  if (opts.until && !STAGES.includes(opts.until)) throw new SetupError(`--until must be one of ${STAGES.join("|")}`);
  const repoState = stateRoot(repo);
  const o = {
    gh: github, runChild: realRunChild, decide: realDecide, stopping: () => stopping, frame: realFrame, hygiene: realHygiene, log: () => {},
    ...opts, mode, repoState,
  };
  // One run per PR: reviews of other PRs run in parallel. Reentrant: the loop calls review() while it holds this PR's lock.
  const prDir = join(repoState, "pr", String(n));
  const mine = () => { try { return Number(readFileSync(join(prDir, "lock", "pid"), "utf8")) === process.pid; } catch { return false; } };
  const release = lock && !mine() ? acquireLock(prDir, ` of PR #${n}`) : () => {};
  try {
    for (let attempt = 0; ; attempt++) {
      try { return await once(o, o.restart && attempt === 0); } catch (e) {
        if (!(e instanceof HeadMoved) || attempt >= 2) throw e;
        o.log(`${e.message}`); // spec 6.10 step 2: drop the run, frame again
      }
    }
  } catch (e) {
    // Too large is the user's call, not a failed stage: nothing ran, so exit 1 with the way out.
    if (e instanceof DiffTooLarge) return { exit: 1, summary: `${e.message}. ${e.hint}` };
    if (e instanceof ChildFailed || e instanceof HeadMoved) return { exit: 4, summary: e.message };
    throw e;
  } finally { release(); }
}

/**
 * Removes the worktree of every finished run of the repo, and of every run of PR `n` except `keep`, the run
 * this review resumes or starts (no other run of PR `n` is ever resumed). ctx stays (the loop reads it later); a resume makes the worktree again. Best effort: a folder
 * that cannot go is tried again on the next sweep, and never fails a review.
 */
export function sweepWorktrees(repoState, n, keep) {
  const root = join(repoState, "pr");
  let ls = [];
  try { ls = readdirSync(root); } catch { return; }
  for (const p of ls) {
    let runs = [];
    try { runs = readdirSync(join(root, p, "runs")); } catch { continue; }
    for (const r of runs) {
      const dir = join(root, p, "runs", r);
      if (dir !== keep && (done(dir, FINAL_STAGE) || String(n) === p)) {
        try { cleanupWorktree(dir); } catch {}
      }
    }
  }
}

// One child: a marker means its output is reused, never paid for twice (spec 8).
// lens: the one lens of a round-1 child, for a lens-level max_turns.
// A council seat (round 1, vote) that drops is recorded in run.json and gives null; the judge cannot drop.
// onePart: a round-1 child of a split PR; a drop loses that part only, and the seat stays for the rest.
async function child(ctx, stage, key, { seat, prompt, schema, tools = "read", lens, onePart = false }) {
  const council = stage === "round1" || stage === "round2";
  if (council && ctx.dropped(seat)) return null;
  const dir = join(ctx.runDir, stage), outFile = join(dir, `${key}.json`);
  if (done(ctx.runDir, stage, key)) {
    const v = readJson(outFile);
    // an output cached by an older engine meets today's schema, or runs again
    if (!validate(schema, v).length) return v;
  }
  mkdirSync(dir, { recursive: true });
  const promptFile = join(dir, `${key}.prompt`);
  const limited = withLimits(ctx.config, seat, lens, stage);
  // pi has no sandboxed shell: decide before the prompt, so a pi seat is never told it can run a repro.
  // The prompt follows the tools the child gets: a read-only child is never told to run anything.
  const pi = (await harnessFor(limited, ctx.routerUp)) === "pi";
  if (pi) tools = "read";
  writeFileSync(promptFile, prompt(limited, tools !== "shell" ? { ...ctx.frame, shellOk: false } : ctx.frame));
  let v;
  try { v = await ctx.runChild({ trusted: ctx.frame.shellOk, seat: limited, tools, promptFile, outFile, worktree: ctx.frame.worktree, ctxDir: ctx.frame.ctxDir, schema, routerUp: ctx.routerUp, droppable: council }); } catch (e) {
    if (!(e instanceof SeatDropped) || !council) throw e;
    if (onePart) { ctx.miss(seat, key, e.reason); return null; }
    ctx.drop(seat, e.reason, stage);
    return null;
  }
  // a vote or a finding run without a shell carries no run evidence, whatever it claims (tally: evidence beats drops)
  if (stage === "round2" && tools !== "shell" && Array.isArray(v)) v = v.map((x) => ({ ...x, evidence_run: false }));
  if (stage === "round1" && tools !== "shell" && Array.isArray(v?.findings)) v = { ...v, findings: v.findings.map((x) => ({ ...x, evidence_run: false })) };
  save(outFile, v);
  markDone(ctx.runDir, stage, key);
  return v;
}

// Waits for every child, so finished ones keep their markers when another fails.
async function settled(promises) {
  const r = await Promise.allSettled(promises);
  const bad = r.find((x) => x.status === "rejected");
  if (bad) throw bad.reason;
  return r.map((x) => x.value);
}

function round1Jobs(config, lenses) {
  const shared = lenses.filter((l) => config.round1 === "per-seat" && !config.lenses[l].seats);
  const jobs = shared.length ? config.seats.map((seat, i) => ({ key: `all~${i}`, seat, lenses: shared })) : [];
  for (const l of lenses.filter((x) => !shared.includes(x))) seatsForLens(config, l).forEach((seat, i) => jobs.push({ key: `${l}~${i}`, seat, lenses: [l] }));
  return jobs;
}

// Code around a finding, for jev and questions. The path comes from a model: it must stay in the worktree.
function hunk(f, c, n = 5) {
  let file;
  try {
    const wt = realpathSync(f.worktree);
    file = realpathSync(resolve(wt, String(c.file))); // a symlink in the PR must not lead outside
    if (!file.startsWith(wt + sep)) return "";
  } catch { return ""; }
  try { return readFileSync(file, "utf8").split("\n").slice(Math.max(0, c.line - 1 - n), c.line + n).join("\n"); } catch { return ""; }
}

// Compose writes text: it gets the repo's review guidance, not the whole tree (CONTRIBUTING.md, CLAUDE.md, ...).
// REVIEW.md stays whole; only the review.guidance files after it are capped.
const GUIDANCE_CHARS = 8000;
export function composeGuidance(ctxDir, config) {
  const dir = join(ctxDir, "guidance");
  const extra = readTree(dir, (p) => p !== "REVIEW.md" && config.review.guidance.includes(p)).trim();
  return [readTree(dir, (p) => p === "REVIEW.md").trim(), extra.length > GUIDANCE_CHARS ? `${extra.slice(0, GUIDANCE_CHARS)}\n[cut]` : extra].filter(Boolean).join("\n\n");
}

// Spec 7.4: an answer given at an older sha holds only while the finding's line is the same code at the same place.
// A failed diff (the old sha is gone) counts as changed.
export function codeMoved(repoDir, q, head) {
  if (q.sha === head) return false;
  const { file, line } = q.finding ?? {};
  if (!file || typeof line !== "number") return true;
  let d;
  try { d = git(repoDir, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-renames", "-U0", q.sha, head, "--", file]); } catch { return true; }
  let shift = 0;
  for (const m of d.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/gm)) {
    const a = +m[1], removed = m[2] === undefined ? 1 : +m[2], added = m[3] === undefined ? 1 : +m[3];
    if (removed > 0 && a <= line && line < a + removed) return true; // the line itself changed
    if (removed > 0 ? a + removed <= line : a < line) shift += added - removed; // a hunk above it moves it
  }
  return shift !== 0;
}

// The trimmed text of file:line at sha, "" when git cannot show it, null past the end of the file: the code anchor
// of a settled entry.
function anchors(dir, sha) {
  const files = new Map();
  return (file, line) => {
    if (!file || !Number.isInteger(line)) return "";
    if (!files.has(file)) { let t = null; try { t = git(dir, ["show", `${sha}:${file}`]).replace(/\n$/, "").split("\n"); } catch { /* no anchor */ } files.set(file, t); }
    const lines = files.get(file);
    return !lines ? "" : line > lines.length ? null : lines[line - 1].trim();
  };
}

// Files where indentation changes meaning: a whitespace edit there still unsettles a finding.
const WHITESPACE_SIGNIFICANT = /(\.(py|pyi|ya?ml|mk|haml|pug|slim|coffee|nim|fsx?|sass|styl)|(^|\/)(GNU)?[Mm]akefile)$/;

// The lines changed since the review: they unsettle a settled finding. Whitespace edits are left out (delta-w.patch)
// except in whitespace-significant files.
function changedLines(f) {
  const added = (file) => new Map([...parseHunks(readFileSync(file, "utf8"))].map(([p, h]) => [p, new Set([...h.right].filter(([, k]) => k === "add").map(([l]) => l))]));
  const all = added(scopePatch(f)), w = join(f.ctxDir, "delta-w.patch");
  if (!existsSync(w)) return all;
  const blind = added(w);
  return new Map([...all.keys()].map((p) => [p, WHITESPACE_SIGNIFICANT.test(p) ? all.get(p) : blind.get(p) ?? new Set()]));
}

function ciOf(f) {
  const file = join(f.ctxDir, "ci.json");
  return existsSync(file) ? ciState(readJson(file)) : { state: f.ci, line: null };
}

function ciState(c) {
  // A stale sha means the checks belong to another commit: CI of the pinned head is unknown (blocks APPROVE).
  if (c.stale) return { state: "unknown", line: "The CI state of this commit is unknown." };
  if (c.state === "red") return { state: "red", line: `Failed checks: ${c.items.filter((i) => i.state === "fail" || i.state === "cancel").map((i) => safeText(i.name)).join(", ")}.` };
  return { state: c.state, line: null };
}

async function once(o, restart) {
  const { repo, n, mode, gh, log, repoState } = o;
  const userConfig = config0({ cliPath: o.configPath }, o.maxDiffLines);
  let config = userConfig;
  // User lenses load with the config, so --lens is checked here; a repo config cannot add a lens.
  const bad = o.lenses?.filter((l) => !Object.hasOwn(userConfig.lenses, l));
  if (bad?.length) throw new SetupError(`unknown lens ${bad.join(", ")}; lenses: ${Object.keys(userConfig.lenses).join(", ")}`);
  const head = (await gh.pr(repo, n)).headSha;
  const runDir = pickRunDir(repoState, n, head, { restart });
  const runId = basename(runDir);
  const pst0 = prState(repoState, n);
  const skip = !restart && pst0.lastReviewedSha === head && pst0.lastRunId !== runId;
  sweepWorktrees(repoState, n, skip ? null : runDir); // a skipped review keeps no worktree of this PR
  // Same sha, posted before: nothing new to say. Exceptions: --restart, answers that wait for a run, and the
  // posted run itself when it crashed before its bookkeeping ended (lastRunId).
  if (skip) {
    const answered = pendingAnswers(repoState).filter((q) => q.pr === n && !q.finding?.kind);
    if (answered.length) return followUp(o, head, pst0, answered);
    // A queued approval posts here once CI is green at this head, as the tick would (#100). A dry run or --until posts nothing.
    const q = !o.dryRun && !o.until && pendingAnswers(repoState).find((x) => x.pr === n && x.sha === head && x.finding?.kind === "approve" && x.answer === "post");
    if (q) {
      const r = await postApproval({ repo, gh, rs: repoState, q, runId: pst0.lastRunId ?? runId });
      if (r.done) appliedAnswer(repoState, q.id);
      return { exit: 0, runDir, skipped: true, summary: r.note };
    }
    return { exit: 0, runDir, skipped: true, summary: `already reviewed ${head}; use --restart to review it again` };
  }
  const f = await o.frame({ repo, n, repoDir: o.repoDir ?? process.cwd(), runDir, config, gh, prState: prState(repoState, n) });
  config = config0({ cliPath: o.configPath, repoText: f.repoConfigText ?? undefined }, o.maxDiffLines);

  // A resumed run keeps its effort and lenses: its finished children depend on them.
  const runFile = join(runDir, "run.json");
  if (!existsSync(runFile)) {
    let effort = o.effort ?? (mode === "loop" ? config.loop.effort : config.effort);
    if (effort === "auto") effort = pickEffort(f.changedPaths, config, f.diffLines);
    const lenses = Object.keys(config.lenses).filter((l) => config.lenses[l].enabled && (!o.lenses || o.lenses.includes(l)));
    if (!lenses.length) throw new SetupError("no lens runs: the requested lens is disabled in the config, or every lens is disabled");
    let depth = o.depth ?? config.review.depth;
    if (depth === "auto") {
      const facts = { paths: f.changedPaths, diff: readFileSync(join(f.ctxDir, "diff.patch"), "utf8"), cherryPick: cherryPicked(f) };
      settleCoreQuestions(repoState); // a drop answered since the last tick counts now
      // repo config first (merged with no user-level value: loadConfig rejects one), then the saved answer
      depth = pickDepth(facts, config.review.core_paths ?? readCorePaths(repoState));
      // Asked only when the answer can change this PR's depth, once per repo.
      if (depth === "needs-core") {
        const candidates = coreCandidates(f);
        if (mode === "interactive") {
          // nothing ran: close the run, so status shows no open run and the rerun frames again
          cleanupWorktree(runDir);
          markDone(runDir, FINAL_STAGE);
          return { exit: 3, runDir, corePaths: { repo, candidates }, summary: `core paths not set for ${repo}: ask which paths are core, then run: pr-review config core-paths ${repo} [glob...] (no glob = none). Candidates: ${candidates.join(" ") || "none"}` };
        }
        queueCoreQuestion(repoState, repo, candidates);
        depth = pickDepth(facts, []);
      }
      log(`depth auto: ${depth}`);
    }
    // Each diff part multiplies round 1: an effort the user did not pin (config, auto, the loop) steps down
    // until the PR fits max_children.
    const parts = f.chunks?.length ?? 1, cap = config.review.max_children;
    const count = (e) => plannedChildren(applyEffort(config, e), lenses, parts);
    const pinned = o.effort && o.effort !== "auto" && !o.effortFromConfig;
    while (!pinned && count(effort) > cap && effort !== "low") {
      const lower = lowerEffort(effort);
      log(`effort ${effort} needs ${count(effort)} children for ${parts} diff parts, above review.max_children (${cap}); using ${lower}`);
      effort = lower;
    }
    if (count(effort) > cap) {
      throw new DiffTooLarge(0, 0, `effort ${effort} needs ${count(effort)} children for ${parts} diff parts, above review.max_children (${cap})`,
        "Use a lower --effort, or raise review.max_children or review.chunk_lines in the config.");
    }
    // A lens the user runs but this run skips (--lens, or off in the repo config) counts as failed: no APPROVE.
    // planned: the count for this run's merged config, which status shows.
    save(runFile, { version: VERSION, effort, depth, lenses, missing: Object.keys(userConfig.lenses).filter((l) => userConfig.lenses[l].enabled && !lenses.includes(l)), planned: count(effort) });
  }
  const run = readJson(runFile);
  const gone = run.lenses.filter((l) => !Object.hasOwn(config.lenses, l));
  if (gone.length) throw new SetupError(`lens ${gone.join(", ")} of this run is gone (its file was removed); restore it or use --restart`);
  config = applyEffort(config, run.effort);
  const planned = run.planned ?? plannedChildren(config, run.lenses, f.chunks?.length ?? 1);
  log(`effort ${run.effort}: ${planned} children planned; seats ${config.seats.map(seatId).join(", ")}; judge ${seatId(config.judge)}`);

  const finish = (stage, extra = {}) => { markDone(runDir, FINAL_STAGE); return { exit: 0, runDir, planned, summary: `stopped after ${stage}`, ...extra }; };
  if (o.until === "frame") return finish("frame");

  // Setup (#38): checks run once, before round 1, only at full depth. A run from before depth existed is light.
  // Mutants (#37) run here too, after the checks, when a surviving one can be posted.
  const depth = run.depth ?? "light";
  let setup = null, mutants = null;
  f.depth = depth;
  if (depth === "full") {
    setup = await runSetup(f, config, runDir, log);
    const why = setup.reset_failed ? "the worktree reset failed"
      : !run.lenses.includes("correctness") ? "the correctness lens does not run"
      : !allowedSeverities(f.reviewNumber).has("should") ? `review ${f.reviewNumber} posts no should finding` : null;
    mutants = why ? { ran: false, reason: why, mutants: [] } : await runMutants(f, config, runDir, log);
    f.setup = setup; // prompts.mjs renders it for round 1 and the votes only
    f.mutants = mutants;
  } else markDone(runDir, "setup");
  // Static analysis (#70) at every depth: its hits are security candidates for the vote, never posted as they are.
  const sast = await runSast(f, config, run.lenses, changedLines(f), join(runDir, "sast.json"), log);
  f.checked = depthLine(depth, setup, safeText) + sastLine(sast); // the "What was checked" line of the summary (#46)
  if (o.until === "setup") return finish("setup");

  // Round 1 (spec 6.2) and the hygiene check (6.3.1) run side by side.
  // Dropped seats (turn limit, timeout) stay dropped for the rest of the run, also on resume.
  run.dropped ??= [];
  const isDropped = (s) => run.dropped.some((d) => d.seat === (typeof s === "string" ? s : seatId(s)));
  const drop = (s, reason, stage) => {
    if (isDropped(s)) return;
    run.dropped.push({ seat: seatId(s), reason, stage });
    save(runFile, run);
    log(`seat ${seatId(s)} dropped in ${stage} (${reason})`);
  };
  // Each lens needs 2 seats that remain, as the config loader asks of a lens.
  const enoughSeats = () => {
    for (const l of run.lenses) {
      const left = [...new Set(seatsForLens(config, l).map(seatId))].filter((id) => !isDropped(id));
      if (left.length < 2) throw new ChildFailed(`fewer than 2 seats left for lens ${l} (dropped: ${run.dropped.map((d) => `${d.seat} (${d.reason})`).join(", ")})`);
    }
  };
  // A part a seat could not finish (split PR): recorded, retried on resume, and it blocks APPROVE like a drop.
  run.missed ??= [];
  const miss = (s, key, reason) => {
    if (run.missed.some((m) => m.seat === seatId(s) && m.key === key)) return; // a resume misses the same part again
    run.missed.push({ seat: seatId(s), key, reason });
    save(runFile, run);
    log(`seat ${seatId(s)} missed part ${key} (${reason})`);
  };
  const ctx = { runDir, frame: f, runChild: o.runChild, routerUp: o.routerUp, config, dropped: isDropped, drop, miss };
  // a shell only when every text author is trusted (frame shellOk): in round 1 only in jobs that run the adversarial lens; votes may run a
  // repro, because a keep with run evidence holds against a majority of drops (tally, spec R2)
  const toolsFor = (j) => (f.shellOk && j.lenses.includes("adversarial") ? "shell" : "read");
  // A PR in one part keeps the plain key, so older runs resume. A split PR: one child per job and part for the
  // local lenses, and one per job on the whole PR for the lenses about design across parts.
  const parts = f.chunks ?? [null];
  const jobs = round1Jobs(config, run.lenses).flatMap((j) => {
    if (parts.length === 1) return [{ ...j, part: parts[0] }];
    const whole = j.lenses.filter((l) => WHOLE_PR_LENSES.includes(l)), local = j.lenses.filter((l) => !WHOLE_PR_LENSES.includes(l));
    return [
      ...(local.length ? parts.map((part, i) => ({ ...j, lenses: local, part, key: `${j.key}@${i}` })) : []),
      ...(whole.length ? [{ ...j, lenses: whole, part: { whole: true }, key: `${j.key}@all` }] : []),
    ];
  });
  const slot = limiter(config.review.max_parallel ?? jobs.length);
  const hygFile = join(runDir, "hygiene-result.json");
  const [outs, hyg] = await settled([
    settled(jobs.map((j) => slot(() => child(ctx, "round1", j.key, { seat: j.seat, tools: toolsFor(j), schema: "round1", lens: j.lenses.length === 1 ? j.lenses[0] : undefined, onePart: parts.length > 1, prompt: (s, fr = f) => round1Prompt(fr, j.lenses, s.max_turns, j.part) })).then((v) => ({ ...j, v })))).then((all) => all.filter((x) => x.v && !isDropped(x.seat))),
    existsSync(hygFile) ? readJson(hygFile) : o.hygiene(f, config, run.effort, { routerUp: o.routerUp }).then((h) => { save(hygFile, h); return h; }),
  ]);
  enoughSeats();
  markDone(runDir, "round1");
  // fid: the id the merge lists in a cluster's `members`, so proof follows the finding, not its file. It comes
  // from the seat and the finding, so a resume that leaves out a dropped seat keeps every other fid.
  const bySeat = {}, earlier = new Map(), fids = new Map();
  for (const { seat, lenses, v } of outs) {
    const id = seatId(seat);
    for (const x of v.findings.filter((y) => lenses.includes(y.lens))) {
      const fid = `f${sha1(JSON.stringify([id, x.lens, x.file, x.line, x.title, x.case])).slice(0, 8)}`;
      if (fids.has(fid)) { fids.get(fid).evidence_run ||= x.evidence_run; continue; }
      fids.set(fid, { ...x, seat: id });
      (bySeat[id] ??= []).push({ fid, ...x });
    }
    for (const e of v.earlier ?? []) {
      const r = earlier.get(e?.thread_id) ?? { fixed: new Set(), open: new Set(), wrong: new Set(), why: "" };
      (e?.status === "fixed" ? r.fixed : e?.status === "wrong" ? r.wrong : r.open).add(id);
      if (e?.status === "wrong" && !r.why) r.why = String(e.evidence ?? "");
      earlier.set(e?.thread_id, r);
    }
  }
  const noTracking = outs.some((x) => x.v.no_tracking === true);
  // pre-existing needs a line the PR did not change (#95): on a line the PR adds it takes the level the seats raised
  const hunks = parseHunks(readFileSync(join(f.ctxDir, "diff.patch"), "utf8"));
  const prChanged = (x) => diffLine(hunks, x.file, x.line) === "add";
  // a pre-existing finding never blocks (#69), so it does not break a unanimous zero
  const unanimousZero = outs.every((x) => x.v.findings.every((g) => g.severity === "pre-existing" && !prChanged(g)));
  if (o.until === "round1") return finish("round1");

  // Merge (spec 6.4, 7.5 rule 4): a cluster that reverses an earlier agreed finding is dropped and recorded.
  const pst = pst0;
  const learned = learnedKeys(repoState, f.learnings);
  const raw = Object.values(bySeat).some((x) => x.length)
    ? await child(ctx, "merge", "merge", { seat: config.judge, schema: "merge", prompt: (s) => mergePrompt(f, bySeat, pst.agreed ?? [], s.max_turns) })
    : [];
  const threads = readJson(join(f.ctxDir, "threads.json"));
  // Spec 6.4: a cluster repeats a thread of ours on the same line whose finding was agreed before (follow-up posts included).
  // An outdated thread has no current line (originalLine is the old file), so it never matches.
  // shortcut: other reviewers' threads never drop a cluster; "a reviewer gave evidence against it" needs a judge call.
  const me = await gh.viewer();
  // The judge may reword a repeat (other fingerprint), so an agreed thread on the same line also links a cluster of
  // the SAME lens; a cluster of another lens on that line is a different finding and is kept.
  const agreedLens = new Map((pst.agreed ?? []).map((a) => [a.id, a.lens]));
  const ours = threads.filter((t) => t.comments[0]?.author === me && t.line != null).map((t) => ({ t, keys: parseMarker(t.comments[0].body).fps }));
  const anchor = anchors(o.repoDir ?? process.cwd(), f.headSha);
  const resolvedThread = (c) => ours.some(({ t, keys }) => t.path === c.file && t.line === c.line &&
    keys.some((key) => key === c.fp || (agreedLens.has(key) && agreedLens.get(key) === c.lens)));
  const all = [...raw, ...sastClusters(sast, raw)].filter((c) => run.lenses.includes(c.lens)).map((c) => {
    const seats = [...new Set(seatsForLens(config, c.lens).map(seatId))].filter((id) => !isDropped(id));
    // proof comes from engine data only: a `proven` the judge copied into a cluster is dropped
    // pre-existing never blocks (#69), so it holds only when most member findings say so; else the highest level raised
    const sevs = (c.members ?? []).map((m) => fids.get(m)?.severity).filter(Boolean);
    const severity = c.severity !== "pre-existing" || (!prChanged(c) && sevs.filter((s) => s === "pre-existing").length * 2 > sevs.length) ? c.severity
      : sevs.filter((s) => s !== "pre-existing").sort((a, b) => RANK[a] - RANK[b])[0] ?? "should";
    return { ...c, severity, found: [...new Set(c.found)].filter((s) => seats.includes(s)), seats, fp: fingerprint(c), proven: undefined };
  });
  const reversed = all.filter((c) => c.reverses), linked = all.filter((c) => !c.reverses && resolvedThread(c));
  const { keep: clusters, dropped } = filterNew(all.filter((c) => !c.reverses && !resolvedThread(c)), {
    reviewNumber: f.reviewNumber, settled: new Set(pst.settled), changedLines: changedLines(f), learned, anchor,
  });
  save(join(runDir, "clusters.json"), { clusters, reversed, linked, dropped });
  markDone(runDir, "merge");
  if (o.until === "merge") return finish("merge");

  // Round 2 (spec 6.5): one vote child per seat, on the clusters of its lenses that it did not find.
  // Each voter gets the head lines around each finding inline, so it spends fewer reads (#30).
  const VOTE_LINES = 15, VOTE_CHARS = 4000;
  const around = (c) => {
    const text = Number.isInteger(c.line) && c.line > 0 ? hunk(f, c, VOTE_LINES).slice(0, VOTE_CHARS) : "";
    return text ? [{ id: c.id, file: c.file, from: Math.max(1, c.line - VOTE_LINES), text }] : [];
  };
  const voters = [...new Map(run.lenses.flatMap((l) => seatsForLens(config, l)).map((s) => [seatId(s), s])).values()];
  const ballots = await settled(voters.map((seat, i) => {
    const id = seatId(seat), mine = clusters.filter((c) => c.seats.includes(id) && !c.found.includes(id));
    if (!mine.length) return { id, votes: [] };
    // A vote checks given findings, not the whole PR: 10 turns plus 3 per finding, never above the seat's limit.
    const turns = Math.min(withLimits(config, seat, undefined, "round2").max_turns, 10 + 3 * mine.length);
    return child(ctx, "round2", `v~${i}`, { seat: { ...seat, max_turns: turns }, tools: f.shellOk ? "shell" : "read", schema: "vote", prompt: (s, fr = f) => votePrompt(fr, mine.map(view), s.max_turns, mine.flatMap(around)) }).then((votes) => ({ id, votes: votes ?? [] }));
  }));
  enoughSeats();
  markDone(runDir, "round2");
  if (o.until === "round2") return finish("round2");

  const votesOf = (c) => ballots.flatMap((b) => b.votes.filter((v) => v.id === c.id).map((v) => ({ ...v, seat: b.id })));
  // The tally runs over the seats that remain: a seat dropped in the vote no longer counts, not even its own find.
  const live = (c) => ({ ...c, seats: c.seats.filter((id) => !isDropped(id)), found: c.found.filter((id) => !isDropped(id)) });
  const tallied = clusters.map((c) => ({ c, cluster: live(c), votes: votesOf(c), status: tally({ cluster: live(c), votes: votesOf(c) }) }));
  save(join(runDir, "tally.json"), tallied.map(({ c, status }) => ({ id: c.id, fp: c.fp, status })));
  markDone(runDir, "tally");
  if (o.until === "tally") return finish("tally");

  // Decide (spec 6.7): jev settles splits; otherwise a question. A finding of one seat, or settled by jev, asks the author.
  const agreed = [], rejected = [], open = [], applied = [], drops = [];
  // Marco's answers win over the tally, from this run or an earlier one (the loop posts without the finding).
  const qkey = (q) => findingKey(q.fingerprint, q.finding?.line);
  const answers = new Map(pendingAnswers(repoState).filter((q) => q.pr === n).map((q) => [qkey(q), q]));
  const repoDir = o.repoDir ?? process.cwd();
  const moved = (q) => {
    if (!codeMoved(repoDir, q, f.headSha)) return false;
    log(`question ${q.id}: the code at ${q.finding?.file}:${q.finding?.line} changed since ${q.sha}; its answer is dropped`);
    return true;
  };
  const take = (q, c) => {
    if (!applied.includes(q.id)) applied.push(q.id);
    if (q.answer === "drop") { rejected.push(c); drops.push(q); }
    else agreed.push({ ...c, ask_author: q.answer === "ask-author", answered: q.answer });
  };
  // the question is per fingerprint and line, so its answer settles every cluster with both
  const used = new Set();
  for (const { c, votes, status } of tallied) {
    const k = findingKey(c.fp, c.line);
    if (answers.has(k)) {
      const q = answers.get(k);
      if (!moved(q)) { take(q, c); used.add(k); continue; }
      // The answer was about other code: close it now, and let the tally (and jev or a fresh question) decide again.
      answers.delete(k);
      appliedAnswer(repoState, q.id);
    }
    if (status === "agreed") { agreed.push({ ...c, ask_author: c.found.length === 1 }); continue; }
    if (status === "rejected") { rejected.push(c); continue; }
    // A split pre-existing finding (#69) is dropped: it never blocks, so it gets no jev call and no question.
    if (c.severity === "pre-existing") { rejected.push(c); continue; }
    // by id too (2 clusters can share one fp, as in applyProof); hashed, because the id is judge output and a cached
    // merge.json from an older run is never validated again
    const dfile = join(runDir, "decide", `${sha1(`${c.id}\0${c.fp}`)}.json`);
    if (!existsSync(dfile)) {
      const snippet = hunk(f, c);
      const r = await o.decide(view(c), votes, snippet, config);
      // A signal killed jev: its "unsure" is not an answer. Save nothing; the rerun asks again.
      if (o.stopping()) throw new ChildFailed("engine is stopping on a signal");
      const d = { decision: r.decision, raw: r.raw ?? null };
      if (d.decision === "unsure") {
        // full depth: the record keeps the proof status, so an answered finding posts with its Unproven line
        const finding = depth === "full" ? { ...view(c), proven: isProven(c, { cluster: live(c), votes }, fids) } : view(c);
        d.question = queueQuestion(repoState, {
          pr: n, sha: f.headSha, fingerprint: c.fp, file: c.file, line: c.line, snippet, finding,
          sides: { keep: c.evidence || c.case, drop: votes.find((v) => v.vote === "drop" && v.counter_case?.trim())?.counter_case ?? "No seat gave a counter-case." },
          failure: c.case,
        });
      }
      save(dfile, d);
    }
    const d = readJson(dfile);
    if (d.decision === "agreed") agreed.push({ ...c, ask_author: true });
    else if (d.decision === "rejected") rejected.push(c);
    else open.push(d.question);
  }
  for (const k of used) answers.delete(k);
  // An answered finding that this run did not find again is posted from the question record.
  // A held comment that was not found again has no text to post: its answer is closed.
  for (const q of [...answers.values()].filter((x) => x.finding?.secret)) { answers.delete(qkey(q)); applied.push(q.id); }
  for (const q of [...answers.values()].filter((x) => !x.finding?.kind && moved(x))) { answers.delete(qkey(q)); applied.push(q.id); }
  [...answers.values()].filter((q) => !q.finding?.kind).forEach((q, i) => take(q, { ...q.finding, id: `q${i + 1}`, found: [], seats: [], fp: q.fingerprint }));
  const questionFiles = () => open.map((id) => join(repoState, "questions", `${id}.md`));
  if (open.length && mode === "interactive") {
    return { exit: 3, runDir, planned, questions: questionFiles(), summary: `${open.length} question(s) wait for an answer: pr-review answer <id> post|drop|ask-author` };
  }
  markDone(runDir, "decide");
  if (o.until === "decide") return finish("decide");

  // Proof (#37), full depth: see applyProof. A surviving mutant is a finding of the correctness lens, under the
  // same delta and severity filters as a council finding.
  if (depth === "full") {
    applyProof(agreed, tallied, fids);
    const mf = filterNew(mutantFindings(mutants), { reviewNumber: f.reviewNumber, settled: new Set(pst.settled), changedLines: changedLines(f), learned, anchor }).keep;
    agreed.push(...mf.map((m, i) => ({ ...m, id: `m${i + 1}`, found: [], seats: [], fp: fingerprint(m) })));
  }

  // Compose (spec 6.8, 5.1): drop findings outside the effort's severities and above its limit, lowest severity first.
  // A finding Marco answered "post" or "ask-author" is posted at any effort: he decided (it is not marked applied unposted).
  const allowed = new Set(config.post.severities);
  // a must lowered for want of proof meets the severity floor again (review 3+ posts no should); it stays in
  // agreed, so the verdict and the left-out count still see it
  const floor = allowedSeverities(f.reviewNumber);
  const forced = agreed.filter((c) => c.answered);
  const ranked = agreed.filter((c) => !c.answered && allowed.has(c.severity) && floor.has(c.severity)).sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const chosen = [...forced, ...ranked.slice(0, Math.max(0, (config.post.maxFindings ?? Infinity) - forced.length))];
  // A pre-existing finding (#69) posts once, collapsed in the summary, never inline; it never counts for the verdict.
  const pre = (c) => c.severity === "pre-existing";
  const posted = chosen.filter((c) => !pre(c)), older = chosen.filter(pre);
  // below the floor here is only a must that proof lowered: a higher effort would not post it
  const belowFloor = agreed.filter((c) => !c.answered && !floor.has(c.severity)).length;
  // an answered finding is always chosen; the rest left out is cut by the effort's severities or by its count limit
  const cut = agreed.filter((c) => !chosen.includes(c) && floor.has(c.severity));
  const leftOut = cut.length;
  const bySeverity = (cs) => Object.keys(RANK).map((s) => [s, cs.filter((c) => c.severity === s).length]).filter(([, k]) => k).map(([s, k]) => `${k} ${s}`).join(", ");
  const overLimit = cut.some((c) => allowed.has(c.severity));
  // Hygiene obeys the same severity floor and settled list as council findings (spec 7.5).
  const hygOf = (fs, from = 0) => filterNew(fs.map((h) => ({ ...h, file: "", line: null })), { reviewNumber: f.reviewNumber, settled: new Set(pst.settled), changedLines: new Map(), learned }).keep
    .filter((h) => allowed.has(h.severity)).map((h, i) => ({ ...h, id: `h${from + i + 1}`, fp: fingerprint(h) }));
  const hygItems = hygOf(hyg.findings);
  if (!restart && (pst.summaryBlocked?.[f.headSha] ?? 0) >= 2) {
    return { exit: 4, runDir, planned, summary: `the review summary was blocked by the secret scan twice at ${f.headSha}; see the question, or use --restart` };
  }
  // The held line is engine text, written at post time, so it also counts comments that the secret scan holds back.
  // A finding off the diff lines goes under "Outside the diff" (engine text), so the judge must not list it too.
  const offDiff = (c) => !diffLine(hunks, c.file, c.line);
  const earlierAll = readJson(join(f.ctxDir, "earlier.json"));
  // An earlier finding of ours that 2 seats now judge wrong, and none still open, is retracted first in the body.
  const retracted = earlierAll.filter((e) => { const r = earlier.get(e.threadId); return r && r.open.size === 0 && r.wrong.size >= 2; });
  const fixed = earlierAll.filter((e) => { const r = earlier.get(e.threadId); return r && r.open.size === 0 && r.fixed.size >= 2 && !retracted.includes(e); });
  const blocking = earlierAll.filter((e) => e.severity === "must" && !fixed.includes(e) && !retracted.includes(e));
  const composed = await child(ctx, "compose", "compose", {
    seat: config.judge, schema: "compose",
    prompt: () => composePrompt(f, [...posted.map((c) => ({ ...view(c), ...(offDiff(c) && { outside: true }) })), ...hygItems.map(view)], composeGuidance(f.ctxDir, config),
      { retracted: retracted.map((e) => ({ thread_id: e.threadId, file: e.path, line: e.line ?? e.originalLine, finding: e.body, evidence: earlier.get(e.threadId).why })),
        blocking: blocking.map((e) => ({ thread_id: e.threadId, file: e.path, line: e.line ?? e.originalLine, finding: e.body })),
        // the folded hygiene check (hygiene.mjs) under the same severity floor and effort severities as its child
        hygiene: hyg.folded ? ["should", "nit"].filter((s) => allowed.has(s) && floor.has(s)) : [] }),
  });
  // Its findings join the child's hygiene items: the same settled list, verdict, counts and summary list.
  // A malformed item is dropped and logged, not the whole compose output: the check is advisory, as its child is.
  const foldedRaw = hyg.folded && Array.isArray(composed.hygiene) ? composed.hygiene : [];
  const foldedOk = foldedRaw.filter((h, i) => { const e = validate("hygiene", { findings: [h] }); if (e.length) log(`compose hygiene item ${i} dropped: ${e.join("; ").replace("findings[0]", "item")}`); return !e.length; });
  const foldedHyg = hygOf(foldedOk.map((h) => ({ ...h, ask_author: true })), hygItems.length);
  hygItems.push(...foldedHyg);
  markDone(runDir, "compose");
  if (o.until === "compose") return finish("compose");

  // Posted text links its references (#65): file:line to a permalink at the head, an RFC to its section.
  const permalink = `https://github.com/${repo}/blob/${f.headSha}`;
  const refs = (t) => linkRefs(t, permalink, (p) => headFile(f.worktree, f.headSha, p));
  const text = new Map(composed.comments.map((x) => [x.id, refs(x.body)]));
  // One comment for findings with one root cause and one fix (compose `also`) on the same line, where a later
  // repeat of either links to the thread. The host carries every fp. An id with its own comment is never folded,
  // so a host is never folded itself (no chain loses a finding).
  const byId = new Map(posted.map((c) => [c.id, c]));
  const hosts = new Set(composed.comments.map((x) => x.id).filter((id) => byId.has(id))), hostOf = new Map();
  for (const x of composed.comments) {
    if (!hosts.has(x.id)) continue;
    const h = byId.get(x.id);
    for (const id of x.also ?? []) {
      const c = byId.get(id);
      // a host carries one Unproven line: a finding of another proof status keeps its own comment
      if (c && !hosts.has(id) && !hostOf.has(id) && c.file === h.file && c.line === h.line && !!c.proven === !!h.proven) hostOf.set(id, x.id);
    }
  }
  const folded = posted.filter((c) => hostOf.has(c.id));
  // Full depth: an unproven finding says so in its body (engine text).
  // "Done when" (#65): the check that closes the finding, engine text so pr-respond and the next pass can rely on it.
  const doneLine = (c, b) => (c.done_when ? `${b}\n\nDone when: ${String(c.done_when).replace(/\s+/g, " ").trim()}` : b);
  const mark = (c, b0) => { const b = doneLine(c, b0); return depth === "full" && !c.proven ? markUnproven(b, offDiff(c)) : b; };
  const items = posted.filter((c) => !hostOf.has(c.id)).map((c) => ({
    ...c, fps: [c.fp, ...folded.filter((o) => hostOf.get(o.id) === c.id).map((o) => o.fp)], learns: [c, ...folded.filter((o) => hostOf.get(o.id) === c.id)].map(learnKey),
    body: mark(c, text.get(c.id) ?? refs(`**${c.severity}:** ${c.title}\n\n${c.case}${c.fix ? `\n\n${c.fix}` : ""}`)),
  }));
  // Checked fixes (#37), full depth: a suggestion that fails the tests, or lets a caught mutant pass, is posted
  // as text only. Best effort, capped by review.mutants.total_s; a comment unfolded at post time is checked too.
  const fixDeadline = Date.now() + config.review.mutants.total_s * 1000;
  // A comment off the diff posts only its first line: its code never shows, so it is not checked.
  const checked = async (x) => {
    if (depth !== "full" || offDiff(x)) return x;
    const r = await checkFix(f, config, runDir, x, mutants?.mutants ?? [], fixDeadline);
    return r?.ok === false ? { ...x, body: directionOnly(x.body, r.why) } : r?.unchecked ? { ...x, body: uncheckedNote(x.body, r.unchecked) } : x;
  };
  for (const [i, x] of items.entries()) items[i] = await checked(x);
  // Misses of this run's final round 1: a resume that finished the part clears it. A miss counts only when fewer
  // than 2 seats finished one of its lenses on that part, the rule of a lens.
  const part = (k) => k.slice(k.lastIndexOf("@"));
  const short = (m) => (jobs.find((j) => j.key === m.key)?.lenses ?? [null]).some((l) => new Set(jobs.filter((j) => part(j.key) === part(m.key) && j.lenses.includes(l) && !isDropped(j.seat) && done(runDir, "round1", j.key)).map((j) => seatId(j.seat))).size < 2);
  const missedNow = run.missed.filter((m) => !done(runDir, "round1", m.key) && !isDropped(m.seat) && short(m));
  let ci = ciOf(f);
  const v = () => verdict({
    agreed: [...agreed, ...hygItems].filter((c) => !pre(c)), earlierMustOpen: blocking.length,
    openQuestions: open.length, failedLenses: run.missing?.length ?? 0, droppedSeats: run.dropped.length + missedNow.length, ci: ci.state, mode, trustedAuthor: f.shellOk, unanimousZero, ownPr: f.ownPr,
  });
  // The verdict's inputs, for pr-land: open musts (earlier, inline, off-diff), questions waiting, lenses and seats missing.
  // A function, like v(): the post step still queues the questions the secret scan holds, so the marker reads the final count.
  // A question whose answer this run applies at the end is settled already: the marker and the status leave it out.
  // Seats, not parts: one seat that missed two parts is one gap.
  const seatsShort = new Set([...run.dropped, ...missedNow].map((x) => x.seat)).size;
  const counts = () => ({ must: blocking.length + [...agreed, ...hygItems].filter((x) => x.severity === "must").length, questions: waitingQuestions(repoState, n).filter((q) => !applied.includes(q.id)).length, gaps: (run.missing?.length ?? 0) + seatsShort });
  // "No new findings." over a posted finding contradicts itself: drop it whatever compose wrote
  const said = refs(composed.body.trim()), anyFinding = posted.length + older.length + hygItems.length > 0;
  // Engine layout of the body (spec 6.8): pass line, corrections, verdict, checks, answers, thread index, praise.
  // The index lists only ids whose thread went inline (inline: the posted items on diff lines), at their real line.
  const one = (t) => refs(String(t ?? "").replace(/\s+/g, " ").trim());
  const plain = (t) => one(t).replace(/[*_`]/g, "");
  // A thread is linked, never named by its line: the comment once posted, else the code at the head.
  const at = (file, line, url) => `(${url ? `[thread](${url})` : codeLink(permalink, file, line)})`;
  const indexOf = (inline, urls) => {
    const byThread = new Map(inline.map((x) => [x.id, x])), seen = new Set(), bySev = { must: [], should: [], nit: [] };
    for (const it of (composed.index ?? []).flatMap((g) => g.items ?? [])) {
      const x = byThread.get(hostOf.get(it.id) ?? it.id);
      if (!x || seen.has(x.id) || !one(it.text)) continue;
      seen.add(x.id);
      bySev[byId.get(it.id)?.severity === "must" ? "must" : x.severity]?.push(`- ${one(it.text)} ${at(x.file, x.line, urls.get(x.id))}`);
    }
    return Object.entries(bySev).map(([k, l]) => (l.length ? `${k[0].toUpperCase()}${k.slice(1)}:\n${l.join("\n")}` : ""));
  };
  // Numbered before the filter: an empty answer must not move the later ones onto the wrong question.
  const replies = (composed.answers ?? []).slice(0, f.questions?.length ?? 0).map((a, i) => [i + 1, one(a)]).filter(([, a]) => a);
  let heldIds = new Set(); // set at post time, once the secret scan ran on each comment
  const threadUrl = (e) => `https://github.com/${repo}/pull/${n}#discussion_r${e.commentId}`;
  const stillOpen = earlierAll.filter((e) => !fixed.includes(e) && !retracted.includes(e));
  // First line (#65): the decision from the marker counts (what pr-land and the commit status read), then the delta.
  const firstLine = () => {
    const since = pst.lastReviewedSha ? `, since \`${pst.lastReviewedSha.slice(0, 7)}\`` : "";
    // new: the comments that post (a folded finding rides on its host, a held one does not post)
    const delta = f.reviewNumber > 1 ? ` Pass ${f.reviewNumber}${since}: ${fixed.length} fixed, ${items.filter((x) => !heldIds.has(x.id)).length} new, ${stillOpen.length} still open${retracted.length ? `, ${retracted.length} retracted` : ""}.` : "";
    return `${decision(counts())}${delta}`;
  };
  // Earlier threads that only check out go in one collapsed list, each linked: the fixed ones, in the judge's words
  // when it confirmed the reply. A thread the seats still find open stays open, whatever compose says.
  const confirmed = new Map((composed.confirmed ?? []).map((x) => [x.thread_id, one(x.text)]));
  const checks = fixed
    .map((e) => `- ${confirmed.get(e.threadId) || `Fixed: ${plain(String(e.body ?? "").split("\n")[0])}`} ([thread](${threadUrl(e)}))`);
  // State for agents (#65), in the marker: the open items, each with its thread and its "done when".
  // A finding the secret scan holds stays out: its done_when may hold the secret, and it is an open question already.
  const stateOf = (urls) => {
    const c = counts(), items = [
      ...stillOpen.map((e) => ({ severity: e.severity, file: e.path, line: e.line ?? e.originalLine, status: "open", url: threadUrl(e) })),
      ...[...posted, ...hygItems].filter((x) => !heldIds.has(hostOf.get(x.id) ?? x.id)).map((x) => ({ fp: x.fp, severity: x.severity, file: x.file || null, line: x.line ?? null, status: "new", url: urls.get(hostOf.get(x.id) ?? x.id) ?? null, ...(x.done_when && { done_when: one(x.answered ? redact(String(x.done_when)) : x.done_when) }) })),
    ];
    // one scan of the whole state; on a hit, only the entries that hit are dropped
    const safe = scanOutbound(JSON.stringify(items), { repo }).ok ? items : items.filter((i) => scanOutbound(JSON.stringify(i), { repo }).ok);
    return { verdict: v().event, next: nextStep(c, safe, ci.state), ci: ci.state, items: safe, fixed: fixed.map(threadUrl), retracted: retracted.map(threadUrl) };
  };
  const bodyOf = (outside, key, inline, urls = new Map()) => [
    firstLine(),
    ...retracted.map((e) => `Correction: ${one(composed.corrections?.find((x) => x.thread_id === e.threadId)?.text) || "our earlier finding here was wrong."} ${at(e.path, e.line ?? e.originalLine, threadUrl(e))}`),
    // The first line holds the decision: a bare "Nothing blocks." repeats it; any "nothing ... blocks" contradicts a block.
    /^nothing blocks\.?$/i.test(plain(composed.verdict)) || (commitStatus(counts()).state !== "success" && /\bnothing\b[^.]*\bblock/i.test(plain(composed.verdict))) ? "" : one(composed.verdict),
    whyNotApproved(v(), { questions: open.length, lenses: run.missing?.length ?? 0, seats: seatsShort, mode }),
    // The setup stage (#38) sets f.checked: the depth and the checks run.
    f.checked ? `What was checked: ${one(f.checked)}` : "",
    depth === "full" ? proofLine(posted) : "",
    replies.length ? `Your questions:\n${replies.map(([i, a]) => `${i}. ${a}`).join("\n")}` : "",
    ...indexOf(inline, urls),
    one(composed.praise),
    anyFinding && /^No new findings\.?$/i.test(said) ? "" : said,
    foldedHyg.length ? `Hygiene:\n${foldedHyg.map((h) => `- ${one(h.case)}`).join("\n")}` : "",
    noTracking ? "No tracking issue or plan." : "",
    outside.length ? `Outside the diff:\n${outside.map((l) => `- ${l}`).join("\n")}` : "",
    open.length ? `${open.length} ${open.length === 1 ? "point is" : "points are"} still open with the reviewer.` : "",
    leftOut ? `${leftOut} ${leftOut === 1 ? "finding was" : "findings were"} left out by the effort limit (${bySeverity(cut)}). Raise it with --effort${overLimit ? " or review.max_findings" : ""}.` : "",
    belowFloor ? `${belowFloor} unproven ${belowFloor === 1 ? "finding was" : "findings were"} left out: review ${f.reviewNumber} posts only must findings.` : "",
    run.missing?.length ? `Lenses not run: ${run.missing.join(", ")}.` : "",
    // Dropped seats and missed parts stay out of the body: they are in run.json and the run log.
    ci.line ?? "",
    checks.length ? `<details><summary>${checks.length} earlier ${checks.length === 1 ? "thread checks" : "threads check"} out</summary>\n\n${checks.join("\n")}\n</details>` : "",
    older.length ? `<details><summary>${older.length} pre-existing ${older.length === 1 ? "finding" : "findings"}: in code this PR touches, not caused by it. Not blocking.</summary>\n\n${older.map((c) => `- ${one(c.title)} ${at(c.file, c.line)}: ${one(c.case)}`).join("\n")}\n</details>` : "",
    summaryMarker(runId, f.headSha, key, counts(), stateOf(urls)),
  ].filter(Boolean).join("\n\n");

  const warnings = (hyg.warnings ?? []).map((w) => `warning: ${w}`);
  if (o.dryRun) {
    const p = place(items.map((x) => ({ file: x.file, line: x.line, body: x.body })), hunks, permalink);
    const file = join(runDir, "review.md");
    writeFileSync(file, [`event: ${v().event}`, bodyOf(p.body, "dry-run", items.filter((x) => !offDiff(x))), ...p.inline.map((x) => `---\n${x.path}:${x.line}\n${x.body}`)].join("\n\n") + "\n");
    return finish("compose (dry run)", { dryRun: true, file, ...v(), summary: [`dry run: review written to ${file}; ${planned} children planned`, ...usageLines(runDir, config.prices), ...warnings].join("\n") });
  }

  // Post (spec 6.10). CI may have changed since frame: read it again; a failed read is unknown and blocks APPROVE.
  if (config.review.ci !== "ignore") {
    try { ci = ciState(await gh.checks(repo, n, f.headSha)); } catch (e) { log(`CI read failed: ${e.message}`); ci = ciState({ stale: true }); }
  }
  // Step 2: a moved head drops this run; review() frames again.
  const now = (await gh.pr(repo, n)).headSha;
  if (now !== f.headSha) throw new HeadMoved(f.headSha, now);
  const clean = [];
  // A host the scan holds keeps none of its folded findings: they go out on their own, through the same scan.
  const own = (c) => ({ ...c, fps: [c.fp], learns: [learnKey(c)], body: mark(c, refs(`**${c.severity}:** ${c.title}\n\n${c.case}${c.fix ? `\n\n${c.fix}` : ""}`)) });
  // One scan per item: each scan spawns gitleaks.
  const scans = new Map();
  const scan1 = (x) => { if (!scans.has(x)) scans.set(x, scanOutbound(x.answered ? redact(x.body) : x.body, { repo })); return scans.get(x); };
  const passes = (x) => scan1(x).ok;
  const heldHosts = new Set(items.filter((x) => !passes(x)).map((x) => x.id));
  for (const c of folded.filter((c) => heldHosts.has(hostOf.get(c.id)))) { hostOf.delete(c.id); items.push(await checked(own(c))); }
  for (const x of items) {
    // Marco answered "post" on a held comment: post it with the secret redacted. If it still hits, it stays out.
    const text = x.answered ? redact(x.body) : x.body;
    const s = scan1(x);
    if (s.ok) { clean.push({ ...x, body: text }); continue; }
    // redact() knows only the built-in patterns: a private name or a sops value still hits. Say so; never the value.
    // The answer is closed now and the question below is asked again, so it stays open until the hit is gone or allowed.
    if (x.answered) {
      log(stillHeld(`${x.file}:${x.line}`, s.hits));
      const id = pendingAnswers(repoState).find((q) => q.pr === n && q.fingerprint === x.fp && q.finding?.line === x.line)?.id;
      if (id) { appliedAnswer(repoState, id); if (applied.includes(id)) applied.splice(applied.indexOf(id), 1); }
    }
    // A later "post" answer posts this engine-final body (checked, marked). A held host keeps its own finding
    // only: its folded findings went out on their own.
    save(join(runDir, "held", `${x.fp}-${x.line}.json`), { body: redact(x.fps.length > 1 ? (await checked(own(x))).body : x.body) });
    // Held back. The question keeps the fingerprint and the rule ids only: never the text, which holds the secret.
    open.push(queueQuestion(repoState, {
      pr: n, sha: f.headSha, fingerprint: x.fp, file: x.file, line: x.line, snippet: "",
      finding: { lens: x.lens, severity: x.severity, file: x.file, line: x.line, title: "Comment held by the secret scan", case: `Secret rules: ${ruleIds(s.hits)}`, fix: "", secret: true, ...(depth === "full" && { proven: !!x.proven }) },
      sides: { keep: "post: post the comment with the secret redacted.", drop: "drop: do not post this finding." }, failure: `Secret rules: ${ruleIds(s.hits)}`,
    }));
  }
  heldIds = new Set(items.filter((x) => !clean.some((c) => c.id === x.id)).map((x) => x.id));
  // Step 6 per finding: a key per sha and finding, so a crash, a --restart or a re-frame never posts a finding twice.
  const inlineKey = (x) => inlineKeyOf(f.headSha, x.fp, x.file, x.line);
  const fresh = [];
  const seen = await gh.markerKeys(repo, n); // one fetch for every check of this post phase
  for (const x of clean) if (!seenInline(seen, f.headSha, x.fp, x.file, x.line)) fresh.push(x);
  const p = place(fresh.map((x) => ({ file: x.file, line: x.line, body: `${noMarkup(x.body)}\n\n${marker(runId, f.headSha, inlineKey(x), x.fps.join(","), x.learns.join(","))}` })), hunks, permalink);
  const key = sha1(`review\0${runId}`);
  const body = bodyOf(p.body, key, clean.filter((x) => !offDiff(x)));
  const scan = scanOutbound(body, { repo, own: [key, ...fresh.map(inlineKey)] });
  if (!scan.ok) {
    const st = prState(repoState, n);
    const tries = (st.summaryBlocked?.[f.headSha] ?? 0) + 1;
    savePrState(repoState, n, { ...st, summaryBlocked: { ...st.summaryBlocked, [f.headSha]: tries } });
    // Drop the cached summary so a rerun composes again; after 2 tries Marco decides.
    rmSync(join(runDir, "compose"), { recursive: true, force: true });
    rmSync(join(runDir, "compose.done"), { force: true });
    if (tries >= 2) {
      queueQuestion(repoState, {
        pr: n, sha: f.headSha, fingerprint: sha1(`summary\0${n}\0${f.headSha}`), file: "(review summary)", line: 0, snippet: "",
        finding: { kind: "summary-secret", title: "Review summary held by the secret scan", case: `Secret rules: ${ruleIds(scan.hits)}. Composed ${tries} times.` },
        sides: { keep: "post: not possible; run again with --restart after you check the PR text.", drop: "drop: skip this review." }, failure: "No review is posted at this commit.",
      });
    }
    return { exit: 4, runDir, planned, summary: `review summary blocked by the secret scan (${ruleIds(scan.hits)}), try ${tries}` };
  }
  const { event, queueApprove, reasons } = v();
  const rec = { sha: f.headSha, queueApprove, must: counts().must > 0 };
  let url = null;
  // Step 6: GitHub is the source of truth; a marker hit means an earlier, interrupted run posted.
  if (!seen.has(key)) {
    if (await gh.pendingReview(repo, n)) {
      return { exit: 0, runDir, planned, skipped: true, summary: "skipped: you have a pending review on this PR; submit or delete it, then run again" };
    }
    const res = await gh.postReview(repo, n, { commitOID: f.headSha, event, body, threads: p.inline });
    url = res.url;
    if (res.commentsError) log(`thread links past the first 100 not added: ${res.commentsError}`);
    // The index links each thread once GitHub gave it a URL: the body goes out first, so edit it after.
    const urls = new Map(fresh.flatMap((x) => { const c = res.comments?.find((c) => c.body?.includes(inlineKey(x))); return c ? [[x.id, c.url]] : []; }));
    if (urls.size) {
      const withLinks = bodyOf(p.body, key, clean.filter((x) => !offDiff(x)), urls);
      // one retry: a failed edit leaves the code links in place of the thread links
      if (withLinks !== body) await gh.editReview(res.id, withLinks).catch(() => gh.editReview(res.id, withLinks)).catch((e) => log(`review body links not added: ${e.message}`));
    }
  }
  // Same fingerprint and record as tick.mjs: a rerun (or the tick after it) finds the question and adds nothing.
  if (queueApprove) {
    const id = queueQuestion(repoState, {
      pr: n, sha: f.headSha, fingerprint: sha1(`approve:${n}:${f.headSha}`), file: "(whole PR)", line: 0, snippet: "",
      finding: { kind: "approve", title: "Approve this PR?", case: `The review at ${f.headSha} has no agreed finding. The loop approves only a trusted author with a unanimous zero-finding vote. Reasons: ${reasons.join("; ")}.`, reasons },
      sides: { keep: "post: approve the PR at this commit.", drop: "drop: keep the review as a comment." },
      failure: "The PR waits for a human approval.",
    });
    // Pending CI alone needs no human: answered here, the tick approves once CI is green at this head.
    // never over an answer already given: the owner's drop stands
    if (reasons.join() === "ci pending" && openQuestions(repoState).some((q) => q.id === id)) answer(repoState, id, "post");
  } else withdrawApprovals(repoState, n, rec, log);

  // A folded finding counts as posted when its host comment is.
  const recorded = [...clean, ...folded.filter((c) => clean.some((h) => h.id === hostOf.get(c.id)))];
  let st = prState(repoState, n);
  if (st.lastRunId !== runId) { // a rerun after a crash here must not count the review twice
    // a finding still settled by an entry an older engine wrote (fp:line) gets its anchored key, so it stays settled once it moves
    const fps = [...recorded, ...older, ...rejected, ...hygItems, ...dropped.filter((d) => d.reason === "settled").map((d) => d.finding)].map((c) => settledKey(c.fp, c.line, anchor(c.file, c.line)));
    Object.assign(st, {
      reviews: st.reviews + 1, lastReviewedSha: f.headSha, lastRunId: runId, settled: [...new Set([...st.settled, ...fps])],
      counts: { sha: f.headSha, ...counts() }, // a follow-up at this head starts from these
      verdict: rec, // the tick approves only while the latest verdict at this head allows it (withdraws)
      agreed: [...(st.agreed ?? []), ...recorded.map((c) => ({ id: c.fp, lens: c.lens, severity: c.severity, file: c.file, line: c.line, title: c.title }))],
    });
    savePrState(repoState, n, st);
  }

  // Spec 6.9: reply "Fixed in <commit link>." and resolve. prState.resolved is the list reply.mjs reads too.
  // When the newest comment of the thread is already ours (a reply that said what changed), amend it with the
  // link instead of a second reply. The threads are read again here: the frame-time copy misses a reply posted
  // since (the loop replies between frame and post).
  const liveThreads = fixed.length || retracted.length ? await gh.threads(repo, n) : [];
  for (const e of fixed) {
    st = prState(repoState, n);
    if ((st.resolved ?? []).includes(e.threadId)) continue;
    const t = liveThreads.find((x) => x.id === e.threadId);
    const k = sha1(`fixed\0${e.threadId}`);
    if (!(await linkFix(gh, repo, n, { t, commentId: e.commentId, sha: f.headSha, me, tail: marker(runId, f.headSha, k), own: [k], posted: seen.has(k) }))) continue;
    if (t?.viewerCanResolve) await gh.resolve(e.threadId);
    st.resolved = [...(st.resolved ?? []), e.threadId];
    savePrState(repoState, n, st);
  }
  // A retracted thread is closed and recorded, so a later pass never judges it again (frame skips prState.retracted).
  for (const e of retracted) {
    st = prState(repoState, n);
    if ((st.retracted ?? []).includes(e.threadId)) continue;
    if (liveThreads.find((x) => x.id === e.threadId)?.viewerCanResolve) await gh.resolve(e.threadId);
    st.resolved = [...(st.resolved ?? []), e.threadId];
    st.retracted = [...(st.retracted ?? []), e.threadId];
    savePrState(repoState, n, st);
  }
  markDone(runDir, FINAL_STAGE);
  for (const id of applied) appliedAnswer(repoState, id);
  // only now: a dry run, a question exit, a held post or a crash before this line learns nothing
  for (const q of drops.filter((x) => applied.includes(x.id))) learnDrop(o, q);
  await postStatus(gh, repo, n, f.headSha, counts(), url, log); // after the answers: a question this run settled is not open
  return {
    // Interactive: a comment held by the secret scan is an open question, so exit 3. The rerun takes the answer-only path.
    exit: open.length && mode === "interactive" ? 3 : 0, runDir, planned, url, event, queueApprove, reasons, questions: questionFiles(),
    summary: [
      `${url ? `posted ${event}: ${url}` : "already posted (marker found on GitHub)"}; ${clean.length} inline finding(s)${open.length ? `; ${open.length} question(s) queued` : ""}`,
      ...usageLines(runDir, config.prices),
      ...warnings,
    ].join("\n"),
  };
}

// A review at this head that does not queue withdraws an approval queued earlier, answered or not, except the
// owner's own "post" when no must blocks (verdict.mjs withdraws): that one is kept, and the log says so.
function withdrawApprovals(repoState, n, rec, log) {
  for (const q of [...openQuestions(repoState), ...pendingAnswers(repoState)].filter((q) => q.pr === n && q.sha === rec.sha && q.finding?.kind === "approve")) {
    if (!withdraws(rec, q)) { log(`approve (${q.id}): your post answer stands; no must blocks at ${rec.sha}`); continue; }
    if (q.answer === null) answer(repoState, q.id, "drop");
    appliedAnswer(repoState, q.id);
  }
}

// The run's tokens and cost per stage, and the PR total over all its runs (runDir is runs/<sha>-<ms>); none when nothing is recorded.
function usageLines(runDir, prices) {
  const by = usageByStage(runDir, prices), pr = prUsage(dirname(runDir), prices);
  return Object.keys(by).length ? [`tokens: ${Object.entries(by).map(([st, u]) => `${st} ${usageText(u)}`).join("; ")}`, `PR total: ${usageText(pr)}`] : [];
}

// On the reviewed sha, never the current head. A failed status (a token without the scope) does not undo the posted review.
async function postStatus(gh, repo, n, sha, counts, url, log) {
  try { await gh.status(repo, sha, { ...commitStatus(counts), target_url: url ?? `https://github.com/${repo}/pull/${n}` }); } catch (e) { log(`commit status failed: ${e.message}`); }
}

// pr-land reads the newest marker of my reviews at the head: an answer that posts nothing rewrites that marker's counts.
async function syncMarker(gh, repo, n, sha, counts, log) {
  try {
    const m = await gh.markerCounts(repo, n, sha);
    if (!m?.id || ["must", "questions", "gaps"].every((k) => m[k] === counts[k])) return;
    // the state and the decision line follow the new counts (#65); a marker from before the state stays without one
    const state = m.state && { ...m.state, next: nextStep(counts, m.state.items ?? [], m.state.ci) };
    const body = m.body.replace(/^\*\*(Nothing blocks\.|Blocks: [^*\n]*)\*\*/, () => decision(counts));
    await gh.editReview(m.id, body.replace(/<!-- pr-review run=[^\n]*-->\s*$/, () => summaryMarker(m.runId, sha, m.key, counts, state)));
  } catch (e) { log(`review marker not updated: ${e.message}`); }
}

// The engine-final body of a comment that an earlier run held back by the secret scan, redacted; null when gone.
function heldText(repoState, n, runId, fp, line) {
  const dir = join(repoState, "pr", String(n), "runs", runId ?? "", "held");
  // held/<fp>.json: saved by an older engine, before held bodies had a line
  for (const name of [`${fp}-${line}.json`, `${fp}.json`]) { try { return readJson(join(dir, name)).body; } catch { /* next */ } }
  return null;
}

/**
 * Answers at a sha that was already reviewed: no pipeline and no new summary (spec 6.7).
 * "drop" only closes the question. "post" / "ask-author" go out as inline comments in one small COMMENT review,
 * whose key comes from the answered fingerprints, so a rerun never posts it twice.
 */
async function followUp(o, head, pst, answered) {
  const { repo, n, gh, repoState } = o;
  const items = [], already = [], held = [];
  // one fetch: an answered finding already posted inline at this head (an earlier follow-up that crashed
  // before appliedAnswer, or a later full run) is not posted again
  const seen = await gh.markerKeys(repo, n);
  const anchor = anchors(o.repoDir ?? process.cwd(), head);
  const doneKey = (q) => settledKey(q.fingerprint, q.finding?.line, anchor(q.finding?.file, q.finding?.line));
  const runId = pst.lastRunId ?? "followup";
  // No local counts (reviewed on another machine): the newest marker at this head on GitHub has them.
  const was = pst.counts?.sha === head ? pst.counts : await gh.markerCounts(repo, n, head);
  const must = (q) => q.finding?.severity === "must";
  // A must the secret scan held is in the count of the full run at this head only when that run held it (its held
  // file): posting it then adds none, dropping it removes it. A must held at an older head was never in this count.
  const heldHere = (q) => q.finding.secret && heldText(repoState, n, pst.lastRunId, q.fingerprint, q.finding.line) != null;
  // A must already on GitHub but not yet settled was posted by a follow-up that crashed before it saved its counts.
  const mustNow = (posted) => Math.max(0, (was?.must ?? 0)
    + [...posted, ...already.filter((q) => !(pst.settled ?? []).includes(doneKey(q)))].filter((q) => must(q) && !heldHere(q)).length
    - answered.filter((q) => q.answer === "drop" && must(q) && heldHere(q)).length);
  const diff = join(repoState, "pr", String(n), "runs", runId, "ctx", "diff.patch");
  const hunks = parseHunks(existsSync(diff) ? readFileSync(diff, "utf8") : "");
  for (const q of answered.filter((x) => x.answer !== "drop")) {
    if (seenInline(seen, head, q.fingerprint, q.finding?.file, q.finding?.line)) { already.push(q); continue; }
    if (codeMoved(o.repoDir ?? process.cwd(), q, head)) { o.log(`question ${q.id}: the code at ${q.finding?.file}:${q.finding?.line} changed since ${q.sha}; its answer is dropped`); continue; }
    const f = q.finding;
    // full depth (proven is set): a suggestion the follow-up cannot test says so, like one the time cap cut
    const fix = f.fix && f.proven !== undefined && suggestionOf(f.fix) ? uncheckedNote(f.fix, "a follow-up runs no test") : f.fix;
    const base = `**${f.severity}:** ${f.title}\n\n${f.case}${fix ? `\n\n${fix}` : ""}${q.answer === "ask-author" ? "\n\nCan you confirm this case?" : ""}${f.done_when ? `\n\nDone when: ${oneLine(f.done_when)}` : ""}`;
    const text = f.secret ? heldText(repoState, n, pst.lastRunId, q.fingerprint, f.line) : f.proven === false ? markUnproven(base, !diffLine(hunks, f.file, f.line)) : base;
    if (!text) continue;
    const s = scanOutbound(text, { repo });
    if (s.ok) items.push({ q, text: linkRefs(text, `https://github.com/${repo}/blob/${head}`, (p) => headFile(o.repoDir ?? process.cwd(), head, p)) });
    else { o.log(stillHeld(`question ${q.id}`, s.hits)); held.push(q); }
  }
  // The new state of the head for pr-land: the full review's counts, plus the musts posted now, minus the questions
  // answered now, plus the ones the secret scan holds again. With no counts anywhere (a review before counts existed),
  // gaps=1 holds the merge until a full review. The marker and the status read this one value.
  const counts = {
    must: mustNow(items.map((x) => x.q)),
    questions: waitingQuestions(repoState, n).filter((q) => !answered.some((a) => a.id === q.id)).length + held.length,
    gaps: was ? was.gaps : 1,
  };
  // A finding to post (an agreed finding) or a held one (an open question) is a verdict at this head that queues no
  // approval. Recorded before the post: a crash after it leaves the finding in `already`, and the rerun would not withdraw.
  if (items.length || held.length) {
    const rec = { sha: head, queueApprove: false, must: counts.must > 0 };
    savePrState(repoState, n, { ...prState(repoState, n), verdict: rec });
    withdrawApprovals(repoState, n, rec, o.log);
  }
  let url = null;
  if (items.length) {
    // by line too: a later answer for another line of one fp is a new follow-up
    const fps = items.map((x) => findingKey(x.q.fingerprint, x.q.finding.line)).sort();
    const key = sha1(`followup\0${head}\0${fps.join(",")}`);
    const p = place(items.map(({ q, text }) => ({ file: q.finding.file, line: q.finding.line, body: `${noMarkup(text)}\n\n${marker(runId, head, inlineKeyOf(head, q.fingerprint, q.finding.file, q.finding.line), q.fingerprint, learnKey(q.finding))}` })), hunks, `https://github.com/${repo}/blob/${head}`);
    // state (#65) like a full review's: the open items of the full review at this head, plus the findings posted now.
    // No state on that marker (older engine) or no marker read: write none, never a partial list that looks whole.
    const prior = (was?.state !== undefined ? was : await gh.markerCounts(repo, n, head).catch(() => null))?.state;
    const all = prior && [...(prior.items ?? []), ...items.map(({ q: { fingerprint: fp, finding: x } }) => ({ fp, severity: x.severity, file: x.file || null, line: x.line ?? null, status: "new", url: null, ...(x.done_when && { done_when: oneLine(x.done_when) }) }))];
    const state = prior && { ...prior, next: nextStep(counts, all, prior.ci), items: all };
    const body = [`Follow-up on the review of ${head}: points settled by the maintainer.`, p.body.length ? p.body.map((l) => `- ${l}`).join("\n") : "", summaryMarker(runId, head, key, counts, state)].filter(Boolean).join("\n\n");
    const own = [key, ...items.map(({ q }) => inlineKeyOf(head, q.fingerprint, q.finding.file, q.finding.line))];
    if (!scanOutbound(body, { repo, own }).ok) return { exit: 4, skipped: true, summary: "follow-up blocked by the secret scan" };
    if (!seen.has(key)) {
      if (await gh.pendingReview(repo, n)) return { exit: 0, skipped: true, summary: "skipped: you have a pending review on this PR; submit or delete it, then run again" };
      url = (await gh.postReview(repo, n, { commitOID: head, event: "COMMENT", body, threads: p.inline })).url;
    }
    const st = prState(repoState, n);
    st.counts = { sha: head, ...counts };
    st.settled = [...new Set([...st.settled, ...items.map(({ q }) => settledKey(q.fingerprint, q.finding.line, anchor(q.finding.file, q.finding.line)))])];
    // posted findings join agreed too, so a reworded repeat on the same line still links (same lens)
    st.agreed = [...(st.agreed ?? []), ...items.map(({ q }) => ({ id: q.fingerprint, lens: q.finding.lens, severity: q.finding.severity, file: q.finding.file, line: q.finding.line, title: q.finding.title }))];
    savePrState(repoState, n, st);
  }
  if (!items.length) await syncMarker(gh, repo, n, head, counts, o.log); // nothing posted: the newest marker at this head takes the new counts
  if (already.length) {
    const st = prState(repoState, n);
    st.settled = [...new Set([...st.settled, ...already.map(doneKey)])];
    savePrState(repoState, n, st);
  }
  for (const q of answered) if (!codeMoved(o.repoDir ?? process.cwd(), q, head)) learnDrop(o, q);
  for (const q of answered) appliedAnswer(repoState, q.id);
  // still held: ask again (an applied question comes back fresh); returned like a full run's questions
  const asked = held.map((q) => queueQuestion(repoState, { pr: n, sha: head, fingerprint: q.fingerprint, file: q.finding.file, line: q.finding.line, snippet: "", finding: q.finding, sides: q.sides, failure: q.finding.case }));
  // Every answer changes the counts, posted or not: the status follows them once the answers are applied.
  await postStatus(gh, repo, n, head, counts, url, o.log);
  savePrState(repoState, n, { ...prState(repoState, n), counts: { sha: head, ...counts } });
  return {
    exit: held.length && o.mode === "interactive" ? 3 : 0, skipped: !items.length, questions: asked.map((id) => join(repoState, "questions", `${id}.md`)), url, event: items.length ? "COMMENT" : undefined, queueApprove: false, reasons: [],
    summary: items.length ? `follow-up posted with ${items.length} answered finding(s)${url ? `: ${url}` : " (marker found on GitHub)"}` : `answers applied at ${head}; nothing to post`,
  };
}
