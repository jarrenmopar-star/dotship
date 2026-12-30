#!/usr/bin/env python3
"""FrancoBuilder sealed-brief checker (public test copy, stdlib only).

Mirrors the brief-validation rules of FrancoBuilder v3: a brief must have
# Objective, ## Deliverables (backtick paths, the ONLY writable files) and
## Acceptance with a `test command: ...`. Placeholders, secret-looking
values, and escaping/absolute deliverable paths are rejected.

Usage: python3 brief_check.py brief.md   -> JSON verdict, exit 0 if ok.
"""
import hashlib
import json
import re
import sys

PLACEHOLDER = re.compile(r"\b(TODO|TBD|FIXME|XXX|lorem ipsum)\b|\[insert[^\]]*\]", re.I)
SECRET = re.compile(r"(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)")


def check(text):
    errors = []
    if not re.search(r"^#\s+Objective\b", text, re.M):
        errors.append("missing '# Objective' heading")
    deliverables = []
    m = re.search(r"^##\s+Deliverables\b(.*?)(?=^##\s|\Z)", text, re.M | re.S)
    if not m:
        errors.append("missing '## Deliverables' section")
    else:
        deliverables = re.findall(r"`([^`]+)`", m.group(1))
        # keep only path-like tokens (contain a dot or slash, no spaces)
        deliverables = [d for d in deliverables if " " not in d and ("." in d or "/" in d)]
        if not deliverables:
            errors.append("no backtick deliverable paths listed")
        for d in deliverables:
            if d.startswith("/") or d.startswith("~") or ".." in d.split("/"):
                errors.append(f"deliverable path escapes repo: {d}")
    test_command = None
    m = re.search(r"^##\s+Acceptance\b(.*?)(?=^##\s|\Z)", text, re.M | re.S)
    if not m:
        errors.append("missing '## Acceptance' section")
    else:
        tm = re.search(r"test command:\s*`([^`]+)`", m.group(1), re.I)
        if not tm:
            errors.append("acceptance missing 'test command: `...`'")
        else:
            test_command = tm.group(1)
            if re.search(r"\b(rm\s+-rf|mkfs|dd\s+if=|:\(\)\s*\{)", test_command):
                errors.append("destructive test command rejected")
    if PLACEHOLDER.search(text):
        errors.append("placeholder text present")
    if SECRET.search(text):
        errors.append("secret-looking value present")
    return {
        "ok": not errors,
        "deliverables": deliverables,
        "test_command": test_command,
        "errors": errors,
        "sha256": hashlib.sha256(text.encode()).hexdigest(),
    }


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print(json.dumps({"ok": False, "errors": ["usage: brief_check.py brief.md"]}))
        sys.exit(2)
    with open(sys.argv[1], encoding="utf-8") as fh:
        verdict = check(fh.read())
    print(json.dumps(verdict, indent=2))
    sys.exit(0 if verdict["ok"] else 1)
