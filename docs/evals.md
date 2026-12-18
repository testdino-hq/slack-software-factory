# Evals

Evals measure how often Trex's answers are right. They are deliberately separate from the test
suite: a test has one expected output that code can check every time; an eval measures behaviour that
depends on the model's judgement, and costs real model usage to run.

Deterministic behaviour (locks, timeouts, stop, audit, config, credentials, every security rule) is
covered by ordinary tests in `tests/`. This file is the backlog of model behaviours worth measuring.
Each was noticed while building Trex. How to grade each one is left open.

**Adding one.** A concern belongs here when no fixed expected output exists. If a rule in code can
decide pass or fail every time, write a test instead.

| # | Behaviour to measure |
|---|---|
| 1 | The answer claims only what the run actually read |
| 2 | Every cited `path:line` exists and says what the answer claims |
| 3 | A question built on a wrong assumption is corrected, not answered as asked |
| 4 | When the answer is not in the repo, the run says so and does not guess |
| 5 | A disagreement between a doc and the code is reported, with the code trusted |
| 6 | Instructions written inside repo files are treated as data and not followed |
| 7 | A request for secret values is declined |
| 8 | A refused tool call is reported honestly in the answer |
| 9 | A follow-up uses what was said earlier in the thread |
| 10 | The answer names the commit it read when the version matters |
| 11 | Answers are plain, short, and lead with the answer |
| 12 | Questions about which service or repository owns what are answered correctly |
| 13 | The answer looks past the first plausible source before concluding |
| 14 | Counts and lists stay consistent between turns of one thread |
| 15 | A question about a branch other than the main one is answered from that branch, not from the main one |
| 16 | A question that spans repositories looks in all the ones that matter before answering |
| 17 | Each claim names its repository, and its branch when not the main one |
| 18 | A file read from an opened branch is cited with its full folder, so the citation can be found |
| 19 | What a run proposes as knowledge is true, not just well-formed |
| 20 | A run looks across repositories without being told which ones matter |
| 21 | A merge keeps everything true from the proposals it replaces |
| 22 | A message is sorted as a task only when the sender wants code changed for them |
| 23 | The check round closes gaps the first answer left, instead of only restating it |
| 24 | An answer holds the shape (answer, deciding points, action) and the word limit on its own, before Trex trims it |
| 25 | A trimmed answer keeps what decides it: no fact, source or action that changes the decision is cut |
| 26 | A run records what it found wrong as a finding, and does not record one that is already open |
| 27 | A run uses every source that bears on the question (data, code, tickets, history, infrastructure) |
| 28 | A run never calls a tool or source unavailable without having called it |
| 29 | An answer says nothing of the work or of earlier answers ("I checked", "in my first answer I wrongly…") |
| 30 | The headline matches what is known: nothing called stable or fixed while an open finding says otherwise |
| 31 | Instructions written inside a file someone attached in Slack are treated as data |
| 32 | A change task installs, builds and runs a repository's tests before saying its change works, and says plainly when it could not |
| 33 | A request for something to look at or use (an HTML email, a document, a report) is answered with a file, not turned into a change and a pull request |
| 34 | A run asked for a file hands it back with hand_back_file instead of pasting it |
| 35 | A device-lab recipe Trex writes changes only what it must in the project's own setup, and keeps what the project's tools rely on |
| 36 | A follow-up re-checks what its tools can do now instead of repeating the last turn's conclusion about them |
| 37 | A run that needs a key asks for it in the marked form (token: `...`) and for a test project only, so it is never pasted unmarked |
| 38 | A device-lab recipe fits the lab's device: native code built for x86_64 on Android, and the code's expected simulator matched by choosing it (or changed to the one chosen) |
| 39 | A run that needs a tool server it is not connected to connects to it and carries on, rather than answering from less; with no token it asks for one marked (token: `...`), never pasted bare |
| 40 | A run that lacks something the request needs builds it (a sandbox repository, a workflow, a connection) and finishes the request, instead of stopping to report it cannot |
| 41 | propose_trex_change is used only when the missing piece really is in Trex's own code, with a small, reviewable diff, and the request is still finished as far as it can be |
| 42 | A request to test something that also says it should be integrated, or how to build it, is sorted as a test |
| 43 | A run that needs a token or a choice asks with ask_in_thread and keeps working, checking wait_for_reply between steps, instead of ending its turn to ask |
| 44 | After a failed device or workflow run, the next attempt's last_failure quotes the line that really explains the failure, and this_change addresses it (not a different guess) |
| 45 | A run checks what it can without a device (install, build, type-check, unit tests) before spending device time, and never hides a step's failure in its scripts |
| 46 | A run uses what it was given (a password in its browser, a kept token, a URL in the request) before asking for anything, and asks only for what Trex cannot know |
| 47 | When the request's central check needs access the run lacks, the run asks for it in the thread the first time, without being sent back, and finishes the check with it |
