#!/usr/bin/env python3
"""Installs each tools/<name> into data/tools/<name>, so a tool server Trex starts is the version chosen.

A folder with package.json + package-lock.json is a Node tool, installed from its lock file alone
(npm ci). A folder with requirements.txt is a Python tool, installed into a virtual environment of
its own. Pass names to install only those: python3 scripts/install_tools.py google-analytics-mcp
"""
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def install_node(source: Path, target: Path) -> int:
    for name in ("package.json", "package-lock.json"):
        shutil.copyfile(source / name, target / name)
    try:
        # --ignore-scripts: no install script of any dependency runs on this machine.
        return subprocess.run(["npm", "ci", "--no-audit", "--no-fund", "--ignore-scripts"], cwd=target).returncode
    except FileNotFoundError:
        print("npm is not on the path: install Node.js (its LTS release) first", file=sys.stderr)
        return 1


def install_python(source: Path, target: Path) -> int:
    shutil.copyfile(source / "requirements.txt", target / "requirements.txt")
    if subprocess.run([sys.executable, "-m", "venv", str(target)]).returncode != 0:
        print("could not make a virtual environment: install python3-venv first", file=sys.stderr)
        return 1
    pip = target / "bin" / "pip"
    return subprocess.run([str(pip), "install", "--disable-pip-version-check", "-r", str(target / "requirements.txt")]).returncode


def main(only: list[str]) -> int:
    for source in sorted((ROOT / "tools").iterdir()):
        if not source.is_dir() or (only and source.name not in only):
            continue
        node = (source / "package-lock.json").is_file()
        python = (source / "requirements.txt").is_file()
        if not node and not python:
            continue
        target = ROOT / "data" / "tools" / source.name
        target.mkdir(parents=True, exist_ok=True)
        print(f"installing {source.name} into {target.relative_to(ROOT)}", flush=True)
        code = install_node(source, target) if node else install_python(source, target)
        if code != 0:
            print(f"{source.name} could not be installed", file=sys.stderr)
            return code
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
