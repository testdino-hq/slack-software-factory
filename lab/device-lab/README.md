# device-lab

Trex's device lab: runs a repository's build and tests on an Android emulator or an iOS simulator on
GitHub's own machines, and keeps what they produce for Trex to report in Slack.

Created and maintained by Trex from `lab/device-lab/` in Trex's repository. Private: it builds copies
of the team's private repositories.

A run is a branch `run/<id>` that Trex pushes and deletes afterwards. It holds this template, the
code under test in `code/` at the commit Trex read, and the recipe Trex wrote for it:

- `recipe/build.sh`: install and build, run from `code/` before any device starts.
- `recipe/test.sh`: run the tests, from `code/`, with the emulator or simulator ready.

Both get `PLATFORM` (`android` or `ios`) and `RESULTS`, a folder whose contents are kept for three
days: reports, screenshots, videos, logs, and each script's whole output (`build-output.txt`,
`test-output.txt`). `test.sh` runs with the device booted. Android: an x86_64 emulator
(`ANDROID_ABI`) at the API level asked for (`android_api`, 29 to 35, default 34). iOS: the
simulator model asked for (`ios_device`, default iPhone 16) with the Xcode asked for (`xcode`, one
this machine has, default 16.4; iPhone 17 needs Xcode 26), its id in `SIMULATOR_UDID`. The lab checks
each against what its machine has and says what it has when it has not. Build has 20 minutes on
Android and 25 on iOS, test 20 and 25.

The lab keeps one secret of its own, `LAB_KEY`, and no product's. A run that needs a key (an
API key) brings it with it, encrypted with `LAB_KEY`, as the `secrets` input. The lab opens
it first, straight after the checkout and before any of the run's code (`.github/open-secrets.mjs`),
so the key is only ever held by a step nothing of the run's has touched; hides each value from the
logs; gives it to the steps after as the environment variable it was named for; and, before the
results are kept, takes it out of any text that holds it and removes any other file that does.
