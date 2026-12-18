#!/usr/bin/env python3
"""Usage: python3 -u scripts/mutation_check.py mutations.json ([{"file", "old", "new", "label"}], each old unique)."""
import json, shutil, sys
from suite import LIMIT_SEC, run

mutations = json.load(open(sys.argv[1]))
missed = 0
for m in mutations:
    source = open(m["file"]).read()
    if source.count(m["old"]) != 1:
        print(f"SKIP    {m['label']} (pattern found {source.count(m['old'])} times)"); missed += 1; continue
    backup = m["file"] + ".mutation-backup"
    shutil.copy(m["file"], backup)
    try:
        open(m["file"], "w").write(source.replace(m["old"], m["new"]))
        failed, _, names, _ = run(int(m.get("timeout", LIMIT_SEC)))
    finally:
        shutil.move(backup, m["file"])
    if failed is None:
        # A timeout is not a test noticing: counted as not caught.
        print(f"UNKNOWN {m['label']} (the suite did not finish in time, so nothing was learnt)"); missed += 1
    elif failed > 0:
        print(f"CAUGHT  {m['label']} ({failed} failing)")
    else:
        print(f"MISSED  {m['label']}"); missed += 1
sys.exit(1 if missed else 0)
