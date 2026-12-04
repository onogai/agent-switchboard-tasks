#!/usr/bin/env python3
"""One-time Tasks service contraction. Run from the installed Core checkout.

Dry run by default. Uses the real Core lifecycle lock, validation, metadata
and Registry refresh. Removes only the retired tasksworker container.
No state directories, credentials, database rows or volumes are deleted.
"""
import argparse
import inspect
from pathlib import Path
import sys


def contract_update(source):
    replacements = (
        (
            '        # Additions only. Core dependency is immutable once introduced.\n'
            '        contract = lambda data: {k: v for k, v in data.items()\n'
            '                                 if k not in {"name", "state_dirs", "secret_files", "core_mcp_profile", "icon"}',
            '        # Exact one-time Tasks contraction. All other validation is unchanged.\n'
            '        if (old.get("id") != "tasks" or fresh.get("id") != "tasks"\n'
            '                or old.get("services") not in {"tasks,tasksworker,tasksstepworker", "tasks,tasksstepworker"}\n'
            '                or fresh.get("services") != "tasks,tasksstepworker"):\n'
            '            raise AddonError("Expected Tasks service contraction only")\n'
            '        contract = lambda data: {k: v for k, v in data.items()\n'
            '                                 if k not in {"name", "state_dirs", "secret_files", "core_mcp_profile", "icon", "services"}',
        ),
        (
            '        candidate_info = dict(info, secret_files=_ordinary_secret_names(fresh))',
            '        candidate_info = dict(info, secret_files=_ordinary_secret_names(fresh),\n'
            '                              services=fresh["services"].split(","))',
        ),
        (
            '        # Fetch the exact validated candidate object into the stable checkout.',
            '        if "tasksworker" in info["services"]:\n'
            '            _owned_containers(root, info)\n'
            '            command(*addon_compose(root, info, "stop", "tasksworker"))\n'
            '            command(*addon_compose(root, info, "rm", "-f", "tasksworker"))\n'
            '        # Fetch the exact validated candidate object into the stable checkout.',
        ),
    )
    for before, after in replacements:
        if source.count(before) != 1:
            raise RuntimeError("Core update differs; review this one-off migration before use")
        source = source.replace(before, after, 1)
    return source


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("instance", nargs="?", default="tasks")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--snapshot", action="store_true")
    args = parser.parse_args()
    root = Path.cwd().resolve()
    module_path = root / "addon_cli.py"
    if not module_path.is_file() or not (root / "switchboard").is_file():
        parser.error("Run from the installed Core checkout")
    sys.path.insert(0, str(root))
    sys.dont_write_bytecode = True
    import addon_cli
    if Path(addon_cli.__file__).resolve() != module_path:
        parser.error("Unexpected Core module")
    try:
        code = contract_update(inspect.getsource(addon_cli.update))
        exec(compile(code, "<Tasks service contraction>", "exec"), vars(addon_cli))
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
