#!/usr/bin/env python3
"""ACF publication scan for private material.

Scans every commit in a Git revision range: the commit message, the names of the paths the commit adds or changes,
and the lines it adds. For a merge, a line counts as added only when none of the merge's parents has it, so content
that a merge brings in from upstream is not scanned again. Matches are reported by class, commit and location; the
matched text is never printed, so private terms stay out of public logs. A path whose own name matches is reported
by number, not by name.

Patterns: the generic ones below, plus one regular expression per line in the ACF_PRIVATE_PATTERNS environment
variable when it is set. Without it, the scan covers the generic patterns only and says so.

Binary files and submodule pointers are not read; the summary counts them so a reviewer can check them separately.

Usage: scan-private.py --range <rev-range> [--label <text>]
Exit status: 0 when nothing matched, 1 when something matched, 2 on a usage or Git error.
"""

import argparse
import os
import re
import subprocess
import sys

GENERIC = {
    "session-id": re.compile(r"\bses_[0-9a-f]{12}[0-9A-Za-z]{14}\b"),
    "message-id": re.compile(r"\bmsg_[0-9a-f]{12}[0-9A-Za-z]{14}\b"),
    "user-folder": re.compile(r"(?i)\b[a-z]:[\\/]+users[\\/]+([^\\/\s\"'`<>]+)"),
    "email": re.compile(r"\b[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b"),
}

# Allowances apply only to their own class.
SYNTHETIC_ID = re.compile(r"Example|Fixture|_0{6}")
PLACEHOLDER_USERS = {"user", "username", "me", "you", "x", "name", "example", "runneradmin", "public", "default"}
ALLOWED_DOMAIN = re.compile(
    r"(?i)(^|\.)(example\.(com|org|net)|example|test|invalid|localhost|users\.noreply\.github\.com|aur\.archlinux\.org)$"
)


def allowed(label, match):
    if label in ("session-id", "message-id"):
        return bool(SYNTHETIC_ID.search(match.group(0)))
    if label == "user-folder":
        user = match.group(1)
        return user.lower() in PLACEHOLDER_USERS or user[:1] in "<$%{"
    if label == "email":
        return bool(ALLOWED_DOMAIN.search(match.group(1)))
    return False


def private_patterns():
    lines = [line.strip() for line in os.environ.get("ACF_PRIVATE_PATTERNS", "").splitlines()]
    return {f"private-{index}": re.compile(line) for index, line in enumerate(lines, 1) if line and not line.startswith("#")}


def git(*args):
    result = subprocess.run(["git", *args], capture_output=True)
    if result.returncode != 0:
        sys.stderr.write(f"git {' '.join(args[:2])} failed: {result.stderr.decode(errors='replace').strip()}\n")
        sys.exit(2)
    return result.stdout


class Blobs:
    """Reads blobs through one `git cat-file --batch` process."""

    def __init__(self):
        self.process = subprocess.Popen(["git", "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def read(self, sha):
        self.process.stdin.write(sha.encode() + b"\n")
        self.process.stdin.flush()
        header = self.process.stdout.readline().split()
        if len(header) < 3 or header[1] != b"blob":
            return None
        data = self.process.stdout.read(int(header[2]))
        self.process.stdout.read(1)
        return data


ZERO = "0" * 40


def changes(commit, parents):
    """Yields (path, new sha, [parent shas], mode) for each path the commit adds or changes."""
    if len(parents) > 1:
        fields = git("diff-tree", "-r", "-z", "--no-commit-id", "-c", commit).split(b"\0")
        index = 0
        while index < len(fields) - 1:
            meta = fields[index].decode()
            path = fields[index + 1].decode(errors="replace")
            index += 2
            count = len(meta) - len(meta.lstrip(":"))
            parts = meta.lstrip(":").split()
            modes, shas = parts[: count + 1], parts[count + 1 : 2 * count + 2]
            yield path, shas[-1], shas[:-1], modes[-1]
        return
    args = ["diff-tree", "-r", "-z", "--no-commit-id", "-M", "--root", commit]
    fields = git(*args).split(b"\0")
    index = 0
    while index < len(fields) - 1:
        meta = fields[index].decode().lstrip(":").split()
        status = meta[4]
        paths = 2 if status[:1] in ("R", "C") else 1
        path = fields[index + paths].decode(errors="replace")
        index += 1 + paths
        yield path, meta[3], [meta[2]], meta[1]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--range", required=True, help="Git revision range, for example <base>..HEAD")
    parser.add_argument("--label", default="", help="Scope description printed in the summary")
    args = parser.parse_args()

    patterns = dict(GENERIC)
    private = private_patterns()
    patterns.update(private)

    def matches(text):
        for label, pattern in patterns.items():
            for match in pattern.finditer(text):
                if not allowed(label, match):
                    yield label

    commits = git("rev-list", "--reverse", args.range).decode().split()
    blobs = Blobs()
    found = []
    stats = {"commits": len(commits), "paths": 0, "binary": 0, "submodule": 0}
    for commit in commits:
        short = commit[:10]
        parents = git("rev-list", "--parents", "-n", "1", commit).decode().split()[1:]
        message = git("log", "-1", "--format=%B", commit).decode(errors="replace")
        found += [f"{label} {short} message" for label in sorted(set(matches(message)))]
        for number, (path, new, olds, mode) in enumerate(changes(commit, parents), 1):
            if new == ZERO:
                continue
            stats["paths"] += 1
            path_hits = sorted(set(matches(path)))
            where = f"path #{number}" if path_hits else path
            found += [f"{label} {short} path #{number} (name)" for label in path_hits]
            if mode == "160000":
                stats["submodule"] += 1
                continue
            data = blobs.read(new)
            if data is None:
                continue
            if b"\0" in data[:8000]:
                stats["binary"] += 1
                continue
            before = set()
            for old in olds:
                if old != ZERO:
                    previous = blobs.read(old)
                    if previous is not None:
                        before.update(previous.decode(errors="replace").splitlines())
            for line_number, line in enumerate(data.decode(errors="replace").splitlines(), 1):
                if line in before:
                    continue
                found += [f"{label} {short} {where}:{line_number}" for label in sorted(set(matches(line)))]

    scope = "generic and private patterns" if private else "generic patterns only (ACF_PRIVATE_PATTERNS not set)"
    summary = (
        f"Scanned {stats['commits']} commits in {args.range} {args.label}".rstrip()
        + f"; {stats['paths']} changed paths; {scope}; {len(found)} matches."
        + f" Not read: {stats['binary']} binary files, {stats['submodule']} submodule pointers."
    )
    for line in found:
        print(line)
    print(summary)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as handle:
            handle.write(summary + "\n")
    sys.exit(1 if found else 0)


if __name__ == "__main__":
    main()
