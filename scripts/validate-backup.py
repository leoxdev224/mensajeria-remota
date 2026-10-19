#!/usr/bin/env python3
"""Validate a complete encrypted-backup bundle before restoring any state."""
import gzip
import pathlib
import sys
import tarfile

root = pathlib.Path(sys.argv[1])
required = {"format", "config.env", "database.sql", "chromium-profile.tar.gz",
            "chromium-whatsapp-2-profile.tar.gz", "media-data.tar.gz"}
allowed = required | {"caddy-data.tar.gz"}


def verify_gzip(filename):
    with gzip.open(filename, "rb") as stream:
        while stream.read(1024 * 1024):
            pass  # Check the full gzip stream, not just its tar header.


try:
    verify_gzip(root / "bundle.tar.gz")
    with tarfile.open(root / "bundle.tar.gz", "r:gz") as bundle:
        members = bundle.getmembers()
        names = [member.name for member in members]
        if not required.issubset(names) or len(set(names)) != len(names):
            raise ValueError("Missing or duplicate bundle members")
        if any(m.name not in allowed or not m.isfile() for m in members):
            raise ValueError("Unexpected bundle member or file type")
        for member in members:
            with bundle.extractfile(member) as source, (root / member.name).open("xb") as target:
                while chunk := source.read(1024 * 1024):
                    target.write(chunk)
    if (root / "format").read_text().strip() != "shared-messenger-bundle-v1":
        raise ValueError("Unsupported backup format")
    if b"PostgreSQL database dump complete" not in (root / "database.sql").read_bytes():
        raise ValueError("Incomplete database dump")
    for filename in names:
        if not filename.endswith(".tar.gz"):
            continue
        verify_gzip(root / filename)
        with tarfile.open(root / filename, "r:gz") as volume:
            for member in volume:
                name = pathlib.PurePosixPath(member.name)
                if name.is_absolute() or ".." in name.parts:
                    raise ValueError("Unsafe volume member path")
                if not (member.isfile() or member.isdir() or member.issym() or member.islnk()):
                    raise ValueError("Unsupported special volume file")
                if member.issym() or member.islnk():
                    link = pathlib.PurePosixPath(member.linkname)
                    if link.is_absolute() or ".." in link.parts:
                        raise ValueError("Unsafe volume link")
    print("Complete backup bundle validated.")
except (OSError, ValueError, tarfile.TarError, EOFError) as error:
    sys.exit(f"Backup validation failed: {error}")
