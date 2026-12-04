"""Representative real managed upgrade to one Task runtime on disposable Docker."""
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import time
import unittest

PIN = "a284fb53597e269e4a712223ba272b72b8061e7c"
OLD_TASKS = "92765bdd84388babecff4ff79ffc72c2fb570a75"
ROOT = Path(__file__).resolve().parents[1]
CORE = Path(os.environ["TASKS_CORE_CHECKOUT"]).resolve()
if os.environ.get("TASKS_DISPOSABLE_DOCKER") != "1" or os.getuid() == 0:
    raise SystemExit("Requires explicitly authorized disposable non-root Docker")
def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], text=True).strip()
if git(CORE, "rev-parse", "HEAD") != PIN or git(CORE, "status", "--porcelain") or git(ROOT, "status", "--porcelain"):
    raise SystemExit("Use clean Tasks checkout and clean Core at " + PIN)
os.environ["SWITCHBOARD_TEST_POSTGRES_DOCKER"] = "1"
sys.path.insert(0, str(CORE))
sys.path.insert(0, str(CORE / "tests"))
import test_postgres_registry_docker as harness

class TasksE2E(harness.RealPostgresRegistryTests):
    def revision(self, ref):
        self.run_command("git", "-C", str(self.fixture), "rm", "-r", ".")
        archive = subprocess.check_output(["git", "-C", str(ROOT), "archive", ref])
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            tar.extractall(self.fixture, filter="data")
        self.fixture_commit("Tasks " + git(ROOT, "rev-parse", ref))

    def service(self, name, service):
        ids = self.docker("ps", "-aq", "--filter", "label=com.docker.compose.project=switchboard-addon-"+name,
                          "--filter", "label=com.docker.compose.service="+service).splitlines()
        self.assertEqual(len(ids), 1)
        return ids[0]

    def test_managed_contraction(self):
        self.boot_production()
        target, name = self.targets[0]
        self.set_private_access(target)
        self.revision(OLD_TASKS)
        self.cli("addon", harness.FIXTURE_URL, "--target", target, "--name", name)
        before = self.identity(name)
        records = {t["upstream_name"]:t for t in self.tools(target, name)}
        create = records["upsert_multi_step_task"]
        self.assertTrue(self.approve(target, create["id"]))
        definition = {"document":{"dsl":"1.0.3","namespace":"switchboard","name":"fixture","version":"1.0.0"},
                      "do":[{"fixture":{"set":{"preserved":True}}}]}
        self.invoke(target, create["id"], "interactive", {"key":"preserved","cron":"0 0 1 1 *","definition":definition})
        queue = self.service(name, "tasks")
        self.docker("exec", queue, "node", "multi-step-control.js", "disable")
        root = self.checkout/"addons"/name
        marker = root/"state"/"stepcodexhome"/"fixture-marker"
        marker.write_text("preserved")
        retired = root/"state"/"secrets"/"workertoken"
        retired_value = retired.read_bytes()
        old_worker = self.service(name, "tasksworker")
        self.revision("HEAD")
        cmd = ("python3", "-B", str(ROOT/"scripts/contract-tasks-services.py"), name)
        self.run_command(*cmd, cwd=self.checkout, env=self.env)
        self.assertEqual(self.service(name, "tasksworker"), old_worker)
        self.run_command(*cmd, "--apply", cwd=self.checkout, env=self.env)
        self.assertEqual(self.identity(name), before)
        self.assertEqual(marker.read_text(), "preserved")
        self.assertEqual(retired.read_bytes(), retired_value)
        self.assertNotIn("SWITCHBOARD_ADDON_SECRET_WORKERTOKEN=", (root/"config.env").read_text())
        self.assertEqual(set(json.loads((root/"installation.json").read_text())["secret_files"]), {"mcptoken", "multisteptoken"})
        self.assertFalse(self.docker("ps", "-aq", "--filter", "label=com.docker.compose.project=switchboard-addon-"+name,
                                     "--filter", "label=com.docker.compose.service=tasksworker"))
        self.service(name, "tasksstepworker")
        queue = self.service(name, "tasks")
        self.assertIn("Operator pause", self.docker("exec", queue, "node", "executor-control.js", "status"))
        expected = {"create_job","upsert_task","delete_task","list_tasks","get_task","preview_schedule","validate_definition","list_jobs","get_job","get_job_artifact","get_usage_observations"}
        for _ in range(30):
            records = {t["upstream_name"]:t for t in self.tools(target, name)}
            if {k for k,v in records.items() if v["status"] != "missing"} == expected:
                break
            time.sleep(2)
        else:
            self.fail("Updated MCP catalog did not appear")
        read = records["get_task"]
        self.assertIn("task_id", read["observed"]["inputSchema"]["properties"])
        self.assertNotIn("key", read["observed"]["inputSchema"]["properties"])
        # get_task existed before the upgrade but its input contract changed.
        # Adopt the discovered contract explicitly, using the same preview /
        # confirmation operation as Manager; a plain approval is insufficient.
        approval = self.registry(target, """
import json, sys
from gateway.registry import Registry
r = Registry()
ids = [sys.argv[1]]
options = dict(adopt_observed=True, actor="test:tasks-upgrade")
preview = r.bulk_tools(ids, "approve_assign", ["interactive"], **options)
if preview["blocked"]:
    print("RESULT=" + json.dumps({"applied": False, "blocked": preview["blocked"]}))
else:
    result = r.bulk_tools(ids, "approve_assign", ["interactive"],
                          confirm=True, expected_snapshot=preview["snapshot"], **options)
    print("RESULT=" + json.dumps({"applied": result["applied"], "blocked": result["blocked"]}))
""", read["id"])
        self.assertTrue(approval["applied"], approval["blocked"])
        reviewed = next(t for t in self.tools(target, name) if t["id"] == read["id"])
        self.assertEqual(reviewed["status"], "active")
        self.assertEqual(reviewed["input_schema"], read["observed"]["inputSchema"])
        self.assertIn("interactive", reviewed["grants"])
        result = self.invoke(target, read["id"], "interactive", {"task_id":"preserved"})
        task = json.loads(result["text"][0])["task"]
        self.assertEqual(task["data"]["definition"], definition)
        self.assertEqual(task["task_id"], "preserved")
        self.assertEqual(task["name"], "tasks3")
        # Ordinary updates work again with the contracted service manifest.
        self.cli("addon", "update", name, "--dry-run")
        print("PASS real managed Tasks contraction, preserved definition, identity, state and pause",flush=True)

if __name__=="__main__":
    suite=unittest.TestSuite([TasksE2E("test_managed_contraction")])
    result=unittest.TextTestRunner(verbosity=2).run(suite)
    sys.exit(0 if result.wasSuccessful() and result.testsRun==1 and not result.skipped else 1)
