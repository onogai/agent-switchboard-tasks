#!/usr/bin/env python3
"""Replace only this add-on's previous PreToolUse hook with the universal group."""
import json
import os
from pathlib import Path
import sys
import tempfile

if len(sys.argv) != 2:
    raise SystemExit("Usage: python3 install-file-hook-config.py CODEX_HOME/hooks.json")

target = Path(sys.argv[1])
if target.is_symlink():
    raise SystemExit("Refusing symlink hooks.json")
template = json.loads(Path(__file__).with_name("file-hook-config.json").read_text())
wanted = template["hooks"]["PreToolUse"][0]
command = wanted["hooks"][0]
original = json.loads(target.read_text()) if target.exists() else {}
config = json.loads(json.dumps(original))
groups = config.setdefault("hooks", {}).setdefault("PreToolUse", [])
if not isinstance(groups, list):
    raise SystemExit("Unexpected PreToolUse configuration")
updated = []
inserted = False
for group in groups:
    handlers = group["hooks"]
    kept = [h for h in handlers if not (
        h.get("type") == command["type"] and h.get("command") == command["command"]
    )]
    if len(kept) == len(handlers):
        updated.append(group)
        continue
    if not inserted:
        updated.append(wanted)
        inserted = True
    if kept:
        updated.append({**group, "hooks": kept})
if not inserted:
    updated.append(wanted)
config["hooks"]["PreToolUse"] = updated
if config == original:
    print("Universal hook already configured; no changes")
else:
    with tempfile.NamedTemporaryFile(mode="w", dir=target.parent, prefix=".hooks-", delete=False) as f:
        tmp = Path(f.name)
        try:
            json.dump(config, f, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
            os.replace(tmp, target)
        finally:
            tmp.unlink(missing_ok=True)
    print("Universal hook configured; review and approve it in Codex /hooks")
