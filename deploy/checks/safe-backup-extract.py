"""Extract a downloaded restic repository or file bundle into a NEW private tree."""
import os
import pathlib
import shutil
import sys
import tarfile


def extract(archive, destination, kind):
    destination = pathlib.Path(destination)
    if kind not in ("repository", "files") or destination.exists():
        raise ValueError("NEW_DESTINATION_REQUIRED")
    allowed = {"config", "keys", "snapshots", "index", "data", "locks"} if kind == "repository" else {"images", "xml", "uploads", "media"}
    entries = []
    seen = set()
    total = 0
    with tarfile.open(archive, "r:*") as source:
        for member in source:
            name = member.name
            while name.startswith("./"):
                name = name[2:]
            name = name.rstrip("/")
            if not name or name == ".":
                if not member.isdir():
                    raise ValueError("UNSAFE_MEMBER")
                continue
            parts = name.split("/")
            if (name.startswith("/") or "\\" in name or len(name) > 4096
                    or len(parts) > 64 or any(part in ("", ".", "..") for part in parts)
                    or any(ord(char) < 32 for char in name) or parts[0] not in allowed
                    or not (member.isdir() or member.isreg()) or member.sparse
                    or name in seen or member.size < 0):
                raise ValueError("UNSAFE_MEMBER")
            seen.add(name)
            total += member.size
            if len(seen) > 100000 or total > 4 * 1024 ** 3:
                raise ValueError("ARCHIVE_LIMIT")
            entries.append((name, member))
        if shutil.disk_usage(destination.parent).free < total + 512 * 1024 ** 2:
            raise ValueError("DISK_RESERVE")
        destination.mkdir(mode=0o700)
        for name, member in entries:
            target = destination.joinpath(*name.split("/"))
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            if member.isdir():
                target.mkdir(exist_ok=True, mode=0o700)
            else:
                with source.extractfile(member) as content, target.open("xb") as output:
                    os.chmod(target, 0o600)
                    shutil.copyfileobj(content, output)
    if kind == "repository" and not (destination / "config").is_file():
        raise ValueError("RESTIC_CONFIG_REQUIRED")
    if kind == "files" and not all((destination / name).is_dir() for name in ("images", "xml")):
        raise ValueError("IMAGES_XML_REQUIRED")


if __name__ == "__main__":
    try:
        if len(sys.argv) != 4:
            raise ValueError("INVALID_ARGUMENTS")
        extract(sys.argv[2], sys.argv[3], sys.argv[1])
        print("Private archive extraction verified")
    except Exception:
        print("Archive extraction failed; inspect privately", file=sys.stderr)
        sys.exit(1)
