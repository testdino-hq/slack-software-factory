"""Reads from and writes into a run-controlled folder, opening each part relative to the last with O_NOFOLLOW.

Usage:
  python3 -I safe_files.py copy  <anchor> <relative path> <destination>   a folder or file, copied out
  python3 -I safe_files.py write <anchor> <relative folder> <name> <source> a new file, created in place
  python3 -I safe_files.py put   <anchor> <relative folder> <name> <source folder> a new folder, filled
    (the relative folder's parts are made where missing; a name already there is refused as "taken")
Exit 0 on success; 2 and a reason on stderr when refused.
"""
import os
import stat
import sys

MAX_FILES = 20000
MAX_BYTES = 200 * 1024 * 1024


def refuse(reason):
    sys.stderr.write(reason + "\n")
    sys.exit(2)


def parts_of(relative):
    parts = [part for part in relative.split("/") if part]
    if not parts or any(part in (".", "..") or "\0" in part for part in parts):
        refuse(f"'{relative}' is not a plain path inside the run's folder")
    return parts


def open_folder(anchor, parts):
    """Each part opened relative to the one before, never through a link."""
    fd = os.open(anchor, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    for part in parts:
        try:
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        except OSError:
            os.close(fd)
            refuse(f"'{part}' is not a folder there (a link is not taken)")
        os.close(fd)
        fd = nxt
    return fd


def copy_out(anchor, relative, destination):
    parts = parts_of(relative)
    parent = open_folder(anchor, parts[:-1])
    name = parts[-1]
    try:
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except OSError:
        refuse(f"'{relative}' is not there")
    totals = {"files": 0, "bytes": 0}

    def copy_file(dir_fd, entry, target):
        # Never blocks: a pipe put there is refused below instead of waited on.
        fd = os.open(entry, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                refuse(f"'{entry}' is not a plain file")
            totals["files"] += 1
            with open(target, "xb") as out:
                while True:
                    chunk = os.read(fd, 1 << 20)
                    if not chunk:
                        break
                    totals["bytes"] += len(chunk)
                    if totals["bytes"] > MAX_BYTES or totals["files"] > MAX_FILES:
                        refuse("what is there is too large to take")
                    out.write(chunk)
        finally:
            os.close(fd)

    def copy_folder(dir_fd, target):
        os.mkdir(target, 0o700)
        for entry in sorted(os.listdir(dir_fd)):
            found = os.stat(entry, dir_fd=dir_fd, follow_symlinks=False)
            if stat.S_ISLNK(found.st_mode):
                refuse(f"'{entry}' is a link, which is not taken")
            if stat.S_ISDIR(found.st_mode):
                sub = os.open(entry, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dir_fd)
                try:
                    copy_folder(sub, os.path.join(target, entry))
                finally:
                    os.close(sub)
            elif stat.S_ISREG(found.st_mode):
                copy_file(dir_fd, entry, os.path.join(target, entry))
            else:
                refuse(f"'{entry}' is not a plain file or folder")

    if stat.S_ISDIR(info.st_mode):
        sub = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            copy_folder(sub, destination)
        finally:
            os.close(sub)
    elif stat.S_ISREG(info.st_mode):
        copy_file(parent, name, destination)
    else:
        refuse(f"'{relative}' is not a plain file or folder (a link is not taken)")
    os.close(parent)


def write_in(anchor, relative, name, source):
    if not name or "/" in name or name in (".", ".."):
        refuse("not a plain file name")
    parent = open_folder(anchor, parts_of(relative)) if relative not in ("", ".") else os.open(anchor, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    except FileExistsError:
        refuse("taken")
    try:
        with open(source, "rb") as given:
            while True:
                chunk = given.read(1 << 20)
                if not chunk:
                    break
                os.write(fd, chunk)
    finally:
        os.close(fd)
        os.close(parent)


def open_or_make(anchor, parts):
    """Like open_folder, making each missing part (never through a link)."""
    fd = os.open(anchor, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    for part in parts:
        try:
            os.mkdir(part, 0o755, dir_fd=fd)
        except FileExistsError:
            pass
        try:
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        except OSError:
            os.close(fd)
            refuse(f"'{part}' is not a folder there (a link is not taken)")
        os.close(fd)
        fd = nxt
    return fd


def put_in(anchor, relative, name, source):
    """Each entry is created relative to the one made before it, so nothing the run put there is written through."""
    if not name or "/" in name or name in (".", ".."):
        refuse("not a plain folder name")
    parent = open_or_make(anchor, parts_of(relative))
    try:
        os.stat(name, dir_fd=parent, follow_symlinks=False)
        os.close(parent)
        refuse("taken")
    except FileNotFoundError:
        pass
    # Built under a hidden name and moved into place only once whole, so a cut-short copy never looks finished.
    building = f".{name}.building-{os.getpid()}-{os.urandom(4).hex()}"
    os.mkdir(building, 0o755, dir_fd=parent)
    top = os.open(building, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    totals = {"files": 0, "bytes": 0}

    def fill(fd, path):
        for entry in sorted(os.listdir(path)):
            if entry == ".git":
                continue
            here = os.path.join(path, entry)
            found = os.lstat(here)
            if stat.S_ISLNK(found.st_mode):
                continue  # links are never copied: they could point anywhere
            totals["files"] += 1
            totals["bytes"] += found.st_size
            if totals["files"] > MAX_FILES or totals["bytes"] > MAX_BYTES:
                refuse("the branch is too large to copy")
            if stat.S_ISDIR(found.st_mode):
                os.mkdir(entry, 0o755, dir_fd=fd)
                sub = os.open(entry, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                try:
                    fill(sub, here)
                finally:
                    os.close(sub)
            elif stat.S_ISREG(found.st_mode):
                out = os.open(entry, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o755 if found.st_mode & 0o111 else 0o644, dir_fd=fd)
                try:
                    with open(here, "rb") as given:
                        while True:
                            chunk = given.read(1 << 20)
                            if not chunk:
                                break
                            os.write(out, chunk)
                finally:
                    os.close(out)

    try:
        fill(top, source)
    finally:
        os.close(top)
    try:
        os.rename(building, name, src_dir_fd=parent, dst_dir_fd=parent)
    except OSError:
        refuse("taken")
    finally:
        os.close(parent)


if __name__ == "__main__":
    if len(sys.argv) == 5 and sys.argv[1] == "copy":
        copy_out(sys.argv[2], sys.argv[3], sys.argv[4])
    elif len(sys.argv) == 6 and sys.argv[1] == "write":
        write_in(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5])
    elif len(sys.argv) == 6 and sys.argv[1] == "put":
        put_in(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5])
    else:
        refuse(__doc__)
