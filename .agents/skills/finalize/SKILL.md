---
name: finalize
description: Review and verify a Harbor change against its acceptance at an exact head, update docs and the Linear ledger, open a PR that stands on its own and stop for the maintainer's decision. Never authorizes its own merge.
---

# Finalize

Rules: [the workflow](../../../docs/agent-workflow.md). This is the gate between a builder's claim and the maintainer's decision. It never consents to a merge.

1. **Freeze the scope.** Record the base and head, and `git diff <base>...HEAD`. Record dirty work separately. Review the whole change against the current HBR acceptance. Any later push reopens the claims it touches.
2. **Review at the workflow's tier.** At standard tier, run one fresh finder with **correctness** first, and copy, docs, coverage and cross-file effects second. Add more finders only for distinct risk surfaces. Permissions, messaging, the page-facing API and secrets are deep at minimum. Report serial self-review as such. Record the tier, the rationale and what actually ran.
3. **Triage and repair.** Each finding needs a file, line, failure scenario and evidence. Classify it as required, regression, adjacent flaw, or disproved. Verify it in the checkout before fixing. Adjacent flaws are fixed here under the workflow's [leave-it-better rule](../../../docs/agent-workflow.md#leave-it-better-than-you-found-it); ticket only what that rule excludes. Material fixes get re-reviewed within their scope.
4. **Review coverage.** Map each required outcome and each changed behavior to a test at the right boundary. Add missing edge, failure and regression cases. Cite the recorded red for each regression test. Record the mapping and the gaps. A material gap blocks readiness unless the maintainer accepts it.
5. **Run the final gates** listed in the workflow for this change class, at the exact head. Record the commands and results, plus the type-error counts at base and head. Skips, timeouts and unrelated red are named gaps, not passes.
6. **Exercise the surface** where the change is visible. Use Firefox in a temporary profile with Harbor and the bridge, a real model, the real interaction, and the console. Use the demo pages for page-facing behavior, and check both chat POC copies when either changes. If you re-registered the bridge, restore the previous registration afterward.
7. **Update docs and lessons.** The docs ship with the change, not after it.
   - Put new and changed behavior into the area docs.
   - Search the whole repo, not just the routed docs, for every name, command, path and behavior the change removes, renames or replaces: `git grep -n -I '<old name>' -- ':!CHANGELOG.md'`. That reaches the README, QUICKSTARTs, `docs/` (including `LLMS.txt`), `spec/` (including the third-party test harness), `whitepaper/`, and the demo and mcp-servers READMEs. Fix each hit, or keep it only as a deliberate removal note. Record each search and its count in the ledger.
   - A new page-facing surface goes everywhere the surfaces are listed: the README, `docs/WEB_AGENTS_API.md`, `docs/LLMS.txt`, `spec/explainer.md` and the site.
   - Don't add hand-written "Updated" dates; git keeps them.
   - Check `docs/POSITIONING.md` before changing any external framing. Put process lessons into the relevant skill. Say when nothing needs updating.
8. **Package.** If publishing is authorized: commit through normal hooks, push, and open one PR. The PR follows [CONTRIBUTING](../../../CONTRIBUTING.md#writing-the-description):
   - The title has no ticket ID. The body has `Fixes HBR-<n>`.
   - The body covers the problem, the change, the testing (including what wasn't tested), and what's left.
   - Every flaw fixed along the way is listed under **Also fixed**, and every notable one has its own `CHANGELOG.md` entry, as the [leave-it-better rule](../../../docs/agent-workflow.md#leave-it-better-than-you-found-it) requires.
   - Other tickets are mentioned with a few words of description.
   - No security detail from internal tickets.

   Without authorization, preserve the branch and ask.
9. **Present.** Update the ledger with the PR, head and evidence. Attach the PR link to the ticket, and move the issue to **In Review**. Give a verdict: **READY FOR REVIEW** or **BLOCKED: <reason>**. Stop.
