"""ACF publication pattern scan.

Checks text that ACF adds against patterns for private material: lines added relative to the upstream base, and
the messages of the commits being pushed. The patterns kept here are generic. Project-specific terms (names, paths,
internal identifiers) are never written in this public file: put one regular expression per line in the repository
secret ACF_PRIVATE_PATTERNS, which reaches this script as an environment variable of the same name.

usage: scan-private.py --base <upstream base commit> [--messages <rev range>]
Exit 1 when anything matches; each match is printed with where it was found.
"""
import argparse
import os
import re
import subprocess
import sys

GENERIC = [
    ("session or message ID", r"\b(?:ses|msg)_[0-9a-f]{12}[0-9A-Za-z]{14}\b"),
    ("Windows user folder", r"[A-Za-z]:[\\/]+Users[\\/]+(?!(?:x|me|user|username|runneradmin|Public|Default)\b)[A-Za-z][\w.-]*"),
    ("email address", r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"),
]
# Shapes that are deliberately fake in tests and docs.
ALLOWED = re.compile(
    r"Example|Fixture|0{6}"
    r"|@(?:[\w-]+\.)*(?:example\.(?:com|org|net)|test|invalid|localhost)\b"
    r"|@users\.noreply\.github\.com|^(?:noreply|no-reply)@|@aur\.archlinux\.org",
    re.I,
)


def patterns():
    out = [(label, re.compile(rx)) for label, rx in GENERIC]
    for i, line in enumerate(os.environ.get("ACF_PRIVATE_PATTERNS", "").splitlines(), 1):
        line = line.strip()
        if line and not line.startswith("#"):
            out.append((f"private pattern {i}", re.compile(line)))
    return out


def git(*args):
    return subprocess.run(["git", *args], capture_output=True, text=True, encoding="utf-8", errors="replace", check=True).stdout


def added_lines(base):
    file = None
    number = 0
    hunk = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)")
    for line in git("diff", "-U0", "--no-color", "--no-ext-diff", base, "HEAD", "--", ".", ":(exclude).github/acf/scan-private.py").splitlines():
        if line.startswith("+++ "):
            file = line[6:] if line.startswith("+++ b/") else None
        elif line.startswith("@@"):
            m = hunk.match(line)
            number = int(m.group(1)) if m else 0
        elif line.startswith("+") and file:
            yield f"{file}:{number}", line[1:]
            number += 1


def messages(rev_range):
    out = git("log", "--format=%H%x00%B%x01", rev_range)
    for record in out.split("\x01"):
        if "\x00" in record:
            sha, body = record.strip("\n").split("\x00", 1)
            for line in body.splitlines():
                yield f"commit {sha[:10]} message", line


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True)
    parser.add_argument("--messages")
    args = parser.parse_args()
    rules = patterns()
    hits = 0
    sources = [added_lines(args.base)]
    if args.messages:
        sources.append(messages(args.messages))
    for source in sources:
        for where, text in source:
            for label, rx in rules:
                for m in rx.finditer(text):
                    if label.startswith("private") or not ALLOWED.search(m.group(0)):
                        hits += 1
                        # Print the label and location only, so a private match is not echoed into public CI logs.
                        print(f"{label}: {where}")
    count = sum(1 for label, _ in rules if label.startswith("private"))
    print(f"checked with {len(GENERIC)} generic and {count} private patterns: {hits} match(es)")
    sys.exit(1 if hits else 0)


main()
