#!/usr/bin/env python3
"""Fails (exit 1) on invisible characters, ticket ids or leftover markers in shipped files."""
import os, pathlib, re, sys, unicodedata

os.chdir(pathlib.Path(__file__).resolve().parent.parent)
ROOTS = ["src", "tests", "scripts", "config", "docs", "images", "infra", "README.md", "AGENTS.md", "CONTRIBUTING.md", "SECURITY.md", "package.json"]
SKIP = ("tests/.tmp/", "node_modules/")
# Your tracker's project keys (HYGIENE_TICKET_KEYS=ABC,WEB): a real ticket id must not ship in code or tests.
KEYS = [key.strip() for key in os.environ.get("HYGIENE_TICKET_KEYS", "").split(",") if re.fullmatch(r"[A-Z][A-Z0-9_]+", key.strip())]
TICKETS = rf"\b(?:{'|'.join(KEYS)})-\d+\b|" if KEYS else ""
MARKERS = re.compile(TICKETS + r"\bTODO\b|\bFIXME\b|^\s*debugger\b", re.M)
CODE = (".mts", ".ts", ".js", ".mjs", ".py", ".json", ".md")
HERE = pathlib.Path(__file__).name

# The same characters the project refuses in text it keeps (UNSEEN in src/knowledge/screen.mts).
NEVER_DISPLAYED = [(0x00AD, 0x00AD), (0x034F, 0x034F), (0x115F, 0x1160), (0x17B4, 0x17B5), (0x180B, 0x180F), (0x200B, 0x200F), (0x202A, 0x202E), (0x2060, 0x206F), (0x2800, 0x2800), (0x3164, 0x3164), (0xFE00, 0xFE0F), (0xFEFF, 0xFEFF), (0xFFA0, 0xFFA0), (0xFFF0, 0xFFF8), (0x1BCA0, 0x1BCA3), (0x1D173, 0x1D17A), (0xE0000, 0xE0FFF)]

def unseen(c):
    code = ord(c)
    return c != "\t" and (unicodedata.category(c) in ("Cc", "Cf", "Co", "Cs", "Zl", "Zp") or code == 0xFFFD or any(low <= code <= high for low, high in NEVER_DISPLAYED))

def files():
    for root in ROOTS:
        path = pathlib.Path(root)
        for file in ([path] if path.is_file() else sorted(path.rglob("*"))):
            if file.is_file() and not any(part in file.as_posix() for part in SKIP):
                yield file

problems = []
read = 0
for file in files():
    try:
        text = file.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        continue  # not text
    read += 1
    for number, line in enumerate(text.split("\n"), 1):
        found = sorted({f"U+{ord(c):04X}" for c in line if unseen(c)})
        if found:
            problems.append(f"{file}:{number}: a character that cannot be seen ({', '.join(found)}); write it as an escape")
    # Docs name tickets as examples of what a person types; code and tests must not carry real ones.
    if file.suffix in CODE and file.name != HERE and file.as_posix() != "config/trex.json":
        for match in MARKERS.finditer(text):
            problems.append(f"{file}:{text.count(chr(10), 0, match.start()) + 1}: {match.group(0).strip()}")

missing = [root for root in ROOTS if not pathlib.Path(root).exists()]
if missing or read == 0:
    problems.append(f"nothing could be vouched for: {'missing ' + ', '.join(missing) if missing else 'no file was read'}")
print("\n".join(problems) if problems else f"clean ({read} files)")
sys.exit(1 if problems else 0)
