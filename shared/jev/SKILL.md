---
name: jev
description: "Ask Mimir SystemOne (Jev) typed yes/no questions and get calibrated probabilities and clean exit codes from any workflow — usable identically from bash in pi.dev and Claude Code. Use for verifying claims against text, gating CI or agent workflows on a judgment, deciding between branches of a playbook, or any fast classification where prose would be noise. Triggers on 'jev', 'ask jev', 'ask systemone', 'is this true', 'verify this claim', 'gate on'."
metadata:
  version: "0.9.0" # x-release-please-version
---

# jev — typed yes/no questions with calibrated probabilities

`jev` asks Mimir's SystemOne endpoint a yes/no question about some text and
returns a probability and a confidence, not prose. The exit code is the
decision, so scripts and playbooks branch without parsing output.

`npx @marmos91/skills install` links `jev` into `~/.local/bin`. In a dev
clone, `install.sh` links `bin/jev` to the working tree, so a fix is live at
once. A nix-managed install is pinned to a release tag and changes only after
`nix flake update` and a rebuild. Credentials come from the
sops-provisioned `~/.config/mimir/api-key` and `~/.config/mimir/base-url`
(ends in `/v1`).

## Usage

```sh
# Ask about text from -t or stdin. Phrase the question so yes is what you act on.
jev ask "The sky is blue." -t "A clear summer day at noon."
# yes  (p_yes=89.3%, confidence=89.3%)                         exit 0
git diff --name-only main | jev ask "Every changed path is under docs/."
# no  (p_yes=1.7%, confidence=98.3%)                           exit 1

# Is a claim doubtful? The claim is judged on its own, without context.
jev doubt "The Earth is flat."
# doubted  (p_yes=92.2%, confidence=92.2%)                     exit 0

# Gate on confidence: below MIN the verdict is "unsure" and the exit is 2.
jev ask "The service ran out of memory." -t "$LOGS" --confidence 0.99
# unsure  (p_yes=93.4%, confidence=93.4%)                      exit 2

# One JSON object for scripts that want the numbers.
jev doubt "Water boils at 100 degrees Celsius at sea level." --json
# {"verdict": "trusted", "probabilities": {"yes": 0.113, "no": 0.887}, "confidence": 0.887}  (shortened)
```

## Semantics

- The answer is `P(yes)` plus `confidence`, the probability of the chosen
  side. Both are in `[0, 1]`. The verdict is yes (`ask`) or doubted (`doubt`)
  when `P(yes) >= 0.5`; `doubt` asks "Is this claim doubtful or likely
  false?" about the claim. `ask` takes a statement and asks whether it is
  true of the text.
- Exit codes are the same for both subcommands:
  `0` = yes / doubted, `1` = no / trusted, `2` = no answer. No answer means
  missing credentials, API down or timed out (30 s), a malformed response,
  a usage error, empty text, or confidence below `--confidence MIN`
  (default `0`, no gate). Gate on 0/1 only and treat 2 as "jev has no
  answer", never as "no".
- `--json` prints `{"verdict", "probabilities": {"yes", "no"}, "confidence"}`.
  `verdict` is `yes`/`no`, `doubted`/`trusted`, or `unsure` under the gate.
  Nothing goes to stdout on a failure; the reason goes to stderr.

## When to use jev

- A fast, calibrated yes/no about text you have (verify a claim, classify a
  log, gate a playbook step): use `jev ask` instead of asking a model and
  parsing its prose.
- `confidence` is the probability of the chosen side, so a `--confidence`
  bar drops answers that are close to 50/50. Wording the question well
  matters more. Benchmark: `bench/jev/RESULTS.md` in the skills repo.
- Not for open-ended questions, code generation, or anything that needs prose.
- Never send secrets (tokens, keys, credentials, `.env` contents): the text
  leaves the machine and goes to an external model API.

Tests: `python3 -m unittest discover shared/jev` (stub server, no network).
`JEV_LIVE=1` adds a smoke test against the real endpoint.
