"""One representative managed Tasks upgrade, using the real Core Manager.

Run on the disposable non-root VM with an empty Docker daemon, not production.
Core and Tasks must be clean checkouts; Core is pinned to the UI/installer contract.
"""
import http.cookiejar
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import time
import unittest
from urllib.request import build_opener, HTTPCookieProcessor, Request
from urllib.error import HTTPError

PIN = "a284fb53597e269e4a712223ba272b72b8061e7c"
BASE_TASKS = "5462ed3d826cede9a4275a44bcde1aec5c70e701"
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

class ManagerTasksTest(harness.RealPostgresRegistryTests):
    def revision(self, ref):
        self.run_command("git", "-C", str(self.fixture), "rm", "-r", ".")
        archive = subprocess.check_output(["git", "-C", str(ROOT), "archive", ref])
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            tar.extractall(self.fixture, filter="data")
        self.fixture_commit("Tasks " + git(ROOT, "rev-parse", ref))

    def test_operator_upgrade(self):
        self.env["ADMIN_SECURE_COOKIE"] = "0"  # loopback fixture only
        self.boot_production()
        target, name = self.targets[0]
        self.set_private_access(target)
        self.revision(BASE_TASKS)
        self.cli("addon", harness.FIXTURE_URL, "--target", target, "--name", name)
        record = next(t for t in self.tools(target, name) if t["upstream_name"] == "upsert_task")
        self.assertTrue(self.approve(target, record["id"]))
        self.invoke(target, record["id"], "interactive", {"task_id":"operator-fixture","cron":"0 0 1 1 *","definition":{"document":{"dsl":"1.0.3","namespace":"switchboard","name":"fixture","version":"1.0.0"},"do":[{"fixture":{"set":{"preserved":True}}}]},"input":{"marker":"preserved"}})
        self.revision("HEAD")
        self.cli("addon", "update", name, "--dry-run")
        root = self.checkout / "addons" / name
        self.assertFalse((root / "state/secrets/admintoken").exists())
        self.cli("addon", "update", name)
        secret = (root / "state/secrets/admintoken").read_text().strip()
        self.assertGreaterEqual(len(secret),32)
        # Real live Manager process, not a mocked proxy. Set fixture PIN using
        # its existing auth helper, without enabling or touching either worker.
        self.compose(target, "exec", "-T", "gateway_manager", "python", "-B", "-c",
            "from infrastructure_admin.app import AdminConfig; from infrastructure_admin.auth import set_pin; c=AdminConfig.from_env(); set_pin('123456', c.pin_pepper, c.admin_db_path)")
        origin = "http://127.0.0.1:18780"
        opener = build_opener(HTTPCookieProcessor(http.cookiejar.CookieJar()))
        def request(path, body=None, csrf=None, status=200):
            headers = {}
            if body is not None:
                headers["Content-Type"]="application/json"
            if csrf:
                headers["X-CSRF-Token"]=csrf
            req = Request(origin+path, data=json.dumps(body).encode() if body is not None else None, headers=headers)
            try:
                response=opener.open(req,timeout=20)
            except HTTPError as exc:
                response=exc
            with response:
                self.assertEqual(response.status,status)
                raw=response.read().decode()
                self.assertTrue(secret not in raw, "Admin credential disclosed")
                return raw
        for _ in range(30):
            try:
                csrf=json.loads(request("/admin/api/session"))["csrf_token"]
                break
            except OSError:
                time.sleep(2)
        else:
            self.fail("Manager did not become available")
        prefix="/admin/addon-ui/"+name+"/"
        request(prefix,status=401)
        request(prefix+"api/task/action",{"task_id":"operator-fixture","action":"pause"},status=401)
        csrf=json.loads(request("/admin/api/login",{"pin":"123456"},csrf))["csrf_token"]
        panels=json.loads(request("/admin/api/addon-ui"))["panels"]
        self.assertIn({"instance":name,"title":"Tasks"},panels)
        self.assertIn("Schedules, execution history",request(prefix))
        self.assertIn("use strict",request(prefix+"app.js"))
        self.assertIn("color-scheme",request(prefix+"style.css"))
        task_path=prefix+"api/task?task_id=operator-fixture"
        task=json.loads(request(task_path))["task"]
        self.assertFalse(task["paused"])
        self.assertEqual(task["data"]["input"]["marker"],"preserved")
        action={"task_id":"operator-fixture","action":"pause"}
        request(prefix+"api/task/action",action,status=400)
        self.assertFalse(json.loads(request(task_path))["task"]["paused"])
        self.assertTrue(json.loads(request(prefix+"api/task/action",action,csrf))["task"]["paused"])
        self.assertTrue(json.loads(request(task_path))["task"]["paused"])
        action["action"]="resume"
        self.assertFalse(json.loads(request(prefix+"api/task/action",action,csrf))["task"]["paused"])
        request(prefix+"api/jobs")
        request(prefix+"api/usage")
        print("PASS real managed upgrade, existing schedule, panel discovery, PIN/CSRF, API and credential isolation",flush=True)

if __name__=="__main__":
    suite=unittest.TestSuite([ManagerTasksTest("test_operator_upgrade")])
    result=unittest.TextTestRunner(verbosity=2).run(suite)
    sys.exit(0 if result.wasSuccessful() and result.testsRun==1 and not result.skipped else 1)
