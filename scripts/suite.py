#!/usr/bin/env python3
"""Usage: python3 -u scripts/suite.py [seconds]; a file, since pkill patterns typed in a shell would kill it."""
import os, re, signal, subprocess, sys

# Test orchestrators are found via their throwaway databases, never by name, so a real one is never hit.
STRAY = ["tests/.tmp/file-", "stub-orphan"]

def clean():
    for pattern in STRAY:
        subprocess.run(["pkill", "-9", "-f", pattern])
    subprocess.run(["chmod", "-R", "u+w", "tests/.tmp"], stderr=subprocess.DEVNULL)  # copies of the sample repo are read-only
    subprocess.run(["rm", "-rf", "tests/.tmp"])
    subprocess.run(["node", "-e", """
const {MongoClient}=require('mongodb');(async()=>{const c=new MongoClient(process.env.TREX_MONGO_URL||'mongodb://127.0.0.1:6020',{serverSelectionTimeoutMS:2000});
try{await c.connect();for(const n of (await c.db().admin().listDatabases()).databases.map(d=>d.name).filter(n=>/^trex_test_/.test(n))){for(const l of await c.db(n).collection('leases').find({}).toArray()){try{process.kill(l.pid,'SIGKILL')}catch{}}await c.db(n).dropDatabase()}}catch{}finally{await c.close()}})()"""])

# The suite takes under three minutes; past five, something is stuck or the suite must be made faster.
LIMIT_SEC = 300

def run(timeout=LIMIT_SEC):
    """Returns (failed, passed, names of failing tests); failed is None when the suite did not finish in time."""
    # Own process group: killing only npm would leave the runner's cleanup hooks killing the next run.
    suite = subprocess.Popen(["npm", "test", "--silent"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True)
    try:
        out, _ = suite.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        os.killpg(suite.pid, signal.SIGKILL)
        suite.communicate()
        return None, 0, [], ""
    finally:
        clean()
    count = lambda word: int((re.search(rf"^ℹ {word} (\d+)", out, re.M) or [0, -1])[1])
    names = sorted({line[2:] for line in out.split("\n") if line.startswith("✖ ") and "failing tests" not in line})
    return count("fail"), count("pass"), names, out

if __name__ == "__main__":
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else LIMIT_SEC
    failed, passed, names, out = run(limit)
    if failed is None:
        print(f"SUITE DID NOT FINISH within {limit} s (stuck, or the limit is too low); it was stopped"); sys.exit(2)
    print(f"pass {passed}, fail {failed}")
    for name in names:
        print("  ✖", name)
    if failed:
        at = out.find("failing tests")
        print(out[at:at + 4000])
    sys.exit(1 if failed else 0)
