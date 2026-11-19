#!/usr/bin/env python3
"""ACF publication scan for private material.

Scans every commit in a Git revision range: the commit message, the author and committer, the names of the paths the
commit adds or changes, and the lines it adds. For a merge, a line counts as added only when none of the merge's
parents has it, so content that a merge brings in from upstream is not scanned again. --tag adds an annotated tag's
tagger and message. Matches are reported by class, commit and location; the matched text is never printed, so
private terms stay out of public logs. A path whose own name matches is reported by number, and other paths are
printed with control characters escaped.

Patterns: the generic ones below, plus one regular expression per line in the ACF_PRIVATE_PATTERNS environment
variable when it is set. Patterns match within one line. Without ACF_PRIVATE_PATTERNS the scan covers the generic
patterns only and says so; such a run is advisory, not the private screen a publication needs.

Author, committer and tagger identities listed one per line, as "Name <email>", in ACF_APPROVED_IDENTITIES are
accepted, and so are their addresses wherever they appear; any other identity is scanned like text. --no-metadata
skips identities, for pull requests whose authors publish their own.

Binary files and submodule pointers are not read; the summary counts them so a reviewer can check them separately.
A changed file that cannot be read fails the scan.

Usage: scan-private.py --range <rev-range> [--tag <name>]... [--no-metadata] [--label <text>]
Exit status: 0 when nothing matched, 1 when something matched, 2 on a usage or Git error or an unreadable file.
"""

import argparse
import json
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


def lines_of(name):
    return [line.strip() for line in os.environ.get(name, "").splitlines() if line.strip() and not line.startswith("#")]


def private_patterns():
    return {f"private-{index}": re.compile(line) for index, line in enumerate(lines_of("ACF_PRIVATE_PATTERNS"), 1)}


def safe(path):
    """A path for a public log: control characters and backslashes escaped, as JSON does."""
    return json.dumps(path, ensure_ascii=False)[1:-1]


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
        size = int(header[2])
        data = self.process.stdout.read(size)
        self.process.stdout.read(1)
        return data if len(data) == size else None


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
    fields = git("diff-tree", "-r", "-z", "--no-commit-id", "-M", "--root", commit).split(b"\0")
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
    parser.add_argument("--tag", action="append", default=[], help="Annotated tag whose tagger and message to scan")
    parser.add_argument("--no-metadata", action="store_true", help="Do not scan author, committer or tagger")
    parser.add_argument("--label", default="", help="Scope description printed in the summary")
    args = parser.parse_args()

    patterns = dict(GENERIC)
    private = private_patterns()
    patterns.update(private)
    approved = set(lines_of("ACF_APPROVED_IDENTITIES"))
    # An approved identity is public, so its address is accepted wherever it appears.
    addresses = {m.group(1).lower() for m in (re.search(r"<([^<>\s]+)>$", line) for line in approved) if m}

    def matches(text):
        for label, pattern in patterns.items():
            for match in pattern.finditer(text):
                if allowed(label, match) or (label == "email" and match.group(0).lower() in addresses):
                    continue
                yield label

    def identity(text, where):
        if args.no_metadata or text in approved:
            return []
        return [f"{label} {where}" for label in sorted(set(matches(text)))]

    commits = git("rev-list", "--reverse", args.range).decode().split()
    blobs = Blobs()
    found = []
    unreadable = []
    stats = {"commits": len(commits), "paths": 0, "binary": 0, "submodule": 0}
    for commit in commits:
        short = commit[:10]
        parents = git("rev-list", "--parents", "-n", "1", commit).decode().split()[1:]
        message = git("log", "-1", "--format=%B", commit).decode(errors="replace")
        found += [f"{label} {short} message" for label in sorted(set(matches(message)))]
        author, committer = git("log", "-1", "--format=%an <%ae>%x00%cn <%ce>", commit).decode(errors="replace").strip().split("\0")
        found += identity(author, f"{short} author") + identity(committer, f"{short} committer")
        for number, (path, new, olds, mode) in enumerate(changes(commit, parents), 1):
            if new == ZERO:
                continue
            stats["paths"] += 1
            path_hits = sorted(set(matches(path)))
            where = f"path #{number}" if path_hits else safe(path)
            found += [f"{label} {short} path #{number} (name)" for label in path_hits]
            if mode == "160000":
                stats["submodule"] += 1
                continue
            data = blobs.read(new)
            if data is None:
                unreadable.append(f"{short} {where}")
                continue
            if b"\0" in data[:8000]:
                stats["binary"] += 1
                continue
            before = set()
            for old in olds:
                if old == ZERO:
                    continue
                previous = blobs.read(old)
                if previous is None:
                    unreadable.append(f"{short} {where} (parent)")
                    continue
                before.update(previous.decode(errors="replace").splitlines())
            for line_number, line in enumerate(data.decode(errors="replace").splitlines(), 1):
                if line in before:
                    continue
                found += [f"{label} {short} {where}:{line_number}" for label in sorted(set(matches(line)))]

    for tag in args.tag:
        if git("cat-file", "-t", tag).decode().strip() != "tag":
            sys.stderr.write(f"--tag {safe(tag)} is not an annotated tag\n")
            sys.exit(2)
        header, _, body = git("cat-file", "tag", tag).decode(errors="replace").partition("\n\n")
        tagger = next((line[7:] for line in header.splitlines() if line.startswith("tagger ")), "")
        tagger = re.sub(r"\s+\d+\s+[+-]\d{4}$", "", tagger)
        found += identity(tagger, f"tag {safe(tag)} tagger")
        found += [f"{label} tag {safe(tag)} message" for label in sorted(set(matches(body)))]

    scope = "generic and private patterns" if private else "generic patterns only, advisory (ACF_PRIVATE_PATTERNS not set)"
    identities = "identities not scanned" if args.no_metadata else f"identities scanned ({len(approved)} approved)"
    summary = (
        f"Scanned {stats['commits']} commits in {args.range} {args.label}".rstrip()
        + (f" and {len(args.tag)} tags" if args.tag else "")
        + f"; {stats['paths']} changed paths; {scope}; {identities}; {len(found)} matches."
        + f" Not read: {stats['binary']} binary files, {stats['submodule']} submodule pointers."
        + (f" UNREADABLE: {len(unreadable)}." if unreadable else "")
    )
    for line in found:
        print(line)
    for line in unreadable:
        print(f"unreadable {line}")
    print(summary)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as handle:
            handle.write(summary + "\n")
    sys.exit(2 if unreadable else 1 if found else 0)


if __name__ == "__main__":
    main()
