#!/usr/bin/env python3
"""One-off Tasks service expansion. Run from the installed Core checkout.

Dry run by default; --apply performs the ordinary managed update.
Remove this script after the existing installation has been expanded.
"""
import argparse
import inspect
from pathlib import Path
import sys


def expand_update(source):
    # Adapt only these two exact locations in Core's update function.
    # Fail closed if its implementation has changed. No Core file is edited.
    replacements = (
        (
            '        # Additions only. Core dependency is immutable once introduced.\n'
            '        contract = lambda data: {k: v for k, v in data.items()\n'
            '                                 if k not in {"name", "state_dirs", "secret_files", "core_mcp_profile", "icon"}',
            '        # One-time Tasks service addition, not a general manifest migration.\n'
            '        if (old.get("id") != "tasks" or fresh.get("id") != "tasks"\n'
            '                or old.get("services") not in {"tasks,tasksworker", "tasks,tasksworker,tasksstepworker"}\n'
            '                or fresh.get("services") != "tasks,tasksworker,tasksstepworker"):\n'
            '            raise AddonError("Expected Tasks service expansion only")\n'
            '        contract = lambda data: {k: v for k, v in data.items()\n'
            '                                 if k not in {"name", "state_dirs", "secret_files", "core_mcp_profile", "icon", "services"}',
        ),
        (
            '        candidate_info = dict(info, secret_files=_ordinary_secret_names(fresh))',
            '        candidate_info = dict(info, secret_files=_ordinary_secret_names(fresh),\n'
            '                              services=fresh["services"].split(","))',
        ),
    )
    for before, after in replacements:
        if source.count(before) != 1:
            raise RuntimeError("Core update implementation differs; review this one-off script before use")
        source = source.replace(before, after, 1)
    return source


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("instance", nargs="?", default="tasks")
    parser.add_argument("--apply", action="store_true", help="Perform the update (default: dry run)")
    parser.add_argument("--snapshot", action="store_true", help="Use Core's optional cold snapshot")
    args = parser.parse_args()
    root = Path.cwd().resolve()
    module_path = root / "addon_cli.py"
    if not module_path.is_file() or not (root / "switchboard").is_file():
        parser.error("Run from the installed Switchboard Core checkout")
    sys.path.insert(0, str(root))
    sys.dont_write_bytecode = True
    import addon_cli
    if Path(addon_cli.__file__).resolve() != module_path:
        parser.error("Unexpected Core module location")
    try:
        # Keep the normal Core lifecycle lock, ownership checks, secret/state
        # provisioning, Compose validation, checkout, metadata and refresh.
        # Only the in-memory update function permits the exact service addition.
        code = expand_update(inspect.getsource(addon_cli.update))
        exec(compile(code, "<tasks service expansion>", "exec"), vars(addon_cli))
    except RuntimeError as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 1
    argv = ["update", args.instance]
    if not args.apply:
        argv.append("--dry-run")
    if args.snapshot:
        argv.append("--snapshot")
    return addon_cli.main(argv)


if __name__ == "__main__":
    raise SystemExit(main())
