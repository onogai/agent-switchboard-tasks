"""Real installer E2E. Requires a local authorized Core checkout and an empty
disposable non-root Docker daemon. Reuse the pinned Core's real deployment
harness, not its MCP fixture; install this exact Tasks checkout via real CLI.
"""
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import shutil
import sys
import tarfile
import unittest

PIN = "ef7bd6514dc4d945c46f1d9864fb88ec929ba641"
OLD_CORE = "08cec00c332e8b838a17df11d6bef12e4be4f71d"
OLD_TASKS = "66f748fd7df1733ff7f4cde2959380a55747a9c2"
ROOT = Path(__file__).resolve().parents[1]
CORE = Path(os.environ["TASKS_CORE_CHECKOUT"]).resolve()
if os.environ.get("TASKS_DISPOSABLE_DOCKER") != "1" or os.getuid() == 0:
    raise SystemExit("Requires an explicitly authorized disposable non-root Docker daemon")
def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], text=True).strip()
if git(CORE, "rev-parse", "HEAD") != PIN or git(CORE, "status", "--porcelain"):
    raise SystemExit("Core must be a clean checkout at the pinned SHA")
if git(ROOT, "status", "--porcelain"):
    raise SystemExit("Tasks checkout must be clean")
print("Core:", PIN, "Tasks:", git(ROOT, "rev-parse", "HEAD"), flush=True)
os.environ["SWITCHBOARD_TEST_POSTGRES_DOCKER"] = "1"
sys.path.insert(0, str(CORE))
sys.path.insert(0, str(CORE / "tests"))
import test_postgres_registry_docker as harness

class TasksE2E(harness.RealPostgresRegistryTests):
    def setUp(self):
        super().setUp()
        # Start from the deployed pre-simplification contracts, not two fresh candidates.
        shutil.rmtree(self.checkout)
        self.checkout.mkdir(mode=0o700)
        self.core_revision(OLD_CORE)
        self.fixture_revision(OLD_TASKS)

    def core_revision(self, ref):
        archive = subprocess.check_output(["git", "-C", str(CORE), "archive", ref])
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            tar.extractall(self.checkout, filter="data")

    def fixture_revision(self, ref):
        self.run_command("git", "-C", str(self.fixture), "rm", "-r", ".")
        archive = subprocess.check_output(["git", "-C", str(ROOT), "archive", ref])
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            tar.extractall(self.fixture, filter="data")
        self.fixture_commit("Actual Tasks "+git(ROOT,"rev-parse",ref))

    def cli(self, *args):
        # The parent harness intentionally suppresses all stderr on failure.
        # Capture local fixture diagnostics before its automatic teardown.
        print("Core CLI:", " ".join(args[:2]), flush=True)
        env=self.env.copy()
        result = subprocess.run(("./switchboard", *args), cwd=self.checkout,
                                env=env, text=True, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=900)
        if result.returncode:
            # Only synthetic test credentials exist in the fixture. Redact
            # known secret file contents and sensitive env values nonetheless.
            diagnostic = result.stdout + "\n" + result.stderr
            secrets = set()
            for path in self.checkout.rglob("*"):
                if not path.is_file() or path.is_symlink():
                    continue
                if path.parent.name == "secrets" or path.name in {".env", "secrets.env", ".env.production", ".env.core.fixture", ".env.manager.fixture"}:
                    try:
                        value = path.read_text()
                    except (OSError, UnicodeError):
                        continue
                    if path.parent.name == "secrets":
                        if len(value.strip()) >= 8:
                            secrets.add(value.strip())
                    else:
                        for line in value.splitlines():
                            key, sep, val = line.partition("=")
                            if sep and any(word in key.upper() for word in ("SECRET", "TOKEN", "PASSWORD", "KEY")):
                                val=val.strip().strip("\"'")
                                if len(val)>=8:
                                    secrets.add(val)
            for value in sorted(secrets, key=len, reverse=True):
                diagnostic=diagnostic.replace(value,"[REDACTED]")
            print("Core CLI failed (exit %s); fixture diagnostic:" % result.returncode, flush=True)
            print("\n".join(diagnostic.splitlines()[-60:]), flush=True)
            self.fail("Core CLI failed (exit %s)" % result.returncode)
        return result.stdout.strip()

    def identity(self, name):
        # Keep raw generated credentials out of unittest assertion diffs.
        allocation, cluster, system, oid, password = super().identity(name)
        return allocation, cluster, system, oid, hashlib.sha256(password).hexdigest()

    def svc(self, name, service, *args):
        ids = self.docker("ps", "-q", "--filter", "label=com.docker.compose.project=switchboard-addon-" + name,
                          "--filter", "label=com.docker.compose.service=" + service).splitlines()
        self.assertEqual(len(ids), 1)
        return self.docker("exec", ids[0], *args)

    def raw(self, target, record, args=None, profile="interactive"):
        return self.registry(target, """
import asyncio,json,sys
from gateway.registry import Registry, RegistryAccessDenied
async def run():
    try: r=await Registry().call(sys.argv[1],sys.argv[2],json.loads(sys.argv[3]))
    except RegistryAccessDenied: return {'denied':True}
    return {'denied':False,'error':r.is_error,'text':[x.text for x in r.content if hasattr(x,'text')]}
print('RESULT='+json.dumps(asyncio.run(run())))
""", record["id"], profile, json.dumps(args or {}))

    def call(self,target,record,args=None):
        result=self.raw(target,record,args)
        self.assertFalse(result["denied"]);self.assertFalse(result["error"])
        return json.loads(result["text"][0])

    def install_tasks(self,target,name):
        self.cli("addon",harness.FIXTURE_URL,"--target",target,"--name",name)
        records={t["upstream_name"]:t for t in self.tools(target,name)}
        expected={"create_job","upsert_task","get_task","delete_task","list_tasks","preview_task","claim_job","heartbeat_job","complete_job","fail_job","get_job","list_jobs"}
        expected.add("get_job_artifact")
        self.assertEqual(set(records),expected)
        for record in records.values():
            self.assertEqual(record["status"],"review")
            self.assertEqual(record["grants"],[])
            self.assertTrue(self.raw(target,record)["denied"])
            self.assertTrue(self.approve(target,record["id"]))
        self.assertIsNone(self.call(target,records["claim_job"])["job"])
        self.assertTrue(self.raw(target,records["list_tasks"],profile="unattended")["denied"])
        self.assertTrue(self.raw(target,records["list_jobs"],profile="unattended")["denied"])
        self.assertTrue(self.raw(target,records["get_job_artifact"],profile="unattended")["denied"])
        print("PASS Registry discovery, review, grant and denied unattended:", target, name, flush=True)
        return records

    def test_real_registry_install_grant_call_update_both_deployments(self):
        self.boot_portable()
        self.boot_production()
        records_by_target={}
        for target,name in self.targets:
            records=self.install_tasks(target,name)
            owned=self.docker("ps","-q","--filter","label=com.docker.compose.project=switchboard-addon-"+name).splitlines()
            self.assertEqual(len(owned),2)
            self.svc(name,"tasksworker","sh","-ec","test ! -e /run/secrets/pgpassword; test ! -e /run/secrets/mcptoken; test -r /run/secrets/workertoken")
            self.svc(name,"tasks","test","-r","/run/secrets/pgpassword")
            marker="private-fixture-"+target
            self.call(target,records["upsert_task"],{"key":marker,"cron":"0 0 1 1 *","data":{"marker":marker}})
            job=self.call(target,records["create_job"],{"data":{"marker":marker}})["id"]
            claim=self.call(target,records["claim_job"])["job"]
            self.assertEqual(claim["id"],job)
            self.call(target,records["complete_job"],{"id":job,"retry_count":claim["retry_count"]})
            ident=self.identity(name)
            self.svc(name,"tasks","node","queue-control.js","disable")
            self.svc(name,"tasksworker","node","executor-control.js","disable")
            self.cli("addon","restart",name)
            self.assertTrue(self.raw(target,records["claim_job"])["error"])
            self.assertEqual(self.call(target,records["get_task"],{"key":marker})["task"]["key"],marker)
            self.assertEqual(ident,self.identity(name))
            records_by_target[target]=(name,records,ident,marker,job)
            self.assertIn("Local executor: disabled",self.svc(name,"tasksworker","node","executor-control.js","status"))
            print("PASS installation, restart, preserved identity and Worker gate:",target,name,flush=True)
        self.assertNotEqual(records_by_target["portable"][2][0],records_by_target["production"][2][0])
        # Supported cutover order: remove Tasks lifecycle mount using the old
        # installer first, then replace Core. Keep both execution gates paused.
        self.fixture_revision("HEAD")
        for target,(name,records,ident,marker,job) in records_by_target.items():
            self.cli("addon","update",name)
            self.assertEqual(self.identity(name),ident)
            self.svc(name,"tasks","test","!","-e","/lifecycle")
            self.svc(name,"tasksworker","test","!","-e","/lifecycle")
        for path in git(CORE,"diff","--name-only","--diff-filter=D",OLD_CORE,PIN).splitlines():
            (self.checkout/path).unlink(missing_ok=True)
        self.core_revision(PIN)
        for target,(name,records,ident,marker,job) in records_by_target.items():
            self.compose(target,"up","-d","--build")
            self.wait_registry(target)
            self.assertEqual(self.identity(name),ident)
            self.assertEqual(self.call(target,records["get_task"],{"key":marker})["task"]["key"],marker)
            self.assertEqual(self.call(target,records["get_job"],{"id":job})["job"]["state"],"completed")
            self.assertTrue(self.raw(target,records["claim_job"])["error"])
            self.assertIn("Local executor: disabled",self.svc(name,"tasksworker","node","executor-control.js","status"))
            after={t["upstream_name"]:t for t in self.tools(target,name)}
            self.assertEqual({k:(v["id"],v["grants"]) for k,v in after.items()},
                             {k:(v["id"],["interactive"]) for k,v in records.items()})
            print("PASS coordinated old Core/Tasks to new Tasks then Core:",target,flush=True)
        # A second instance on the same network must not access the first DB.
        target="portable"
        peer="pgfixturepeer"
        try:
            peer_records=self.install_tasks(target,peer)
            self.svc(peer,"tasks","node","queue-control.js","disable")
            self.cli("addon","restart",peer)
            self.assertTrue(self.raw(target,peer_records["claim_job"])["error"])
            self.svc(peer,"tasks","node","queue-control.js","enable")
            self.assertIsNone(self.call(target,peer_records["claim_job"])["job"])
            print("PASS fresh managed automatic startup and persistent pause",flush=True)
            name,records,ident,marker,job=records_by_target[target]
            self.assertNotEqual(self.identity(peer)[0],ident[0])
            self.assertNotEqual(self.identity(peer)[-1],ident[-1])
            self.assertIsNone(self.call(target,peer_records["get_task"],{"key":marker})["task"])
            self.assertEqual(self.call(target,records["get_task"],{"key":marker})["task"]["key"],marker)
            self.svc(peer,"tasks","node","--input-type=module","-e",
                     'import {createRequire} from "node:module"; import {databaseConfig} from "./db-config.js"; import assert from "node:assert/strict"; const {Client}=createRequire(import.meta.resolve("pg-boss"))("pg"); const c=new Client({...databaseConfig(),database:process.argv[1]}); await assert.rejects(()=>c.connect()); await c.end();',
                     ident[0]["database"])
            print("PASS independent allocations, Registry routing and denied cross-DB access",flush=True)

            # A normal source revision change preserves data, grants, existing
            # artifacts and deliberate pauses. No Core recovery machinery.
            manifest=self.fixture/"switchboard-addon.yaml"
            manifest.write_text(manifest.read_text().replace("name: Tasks","name: Tasks updated"))
            self.fixture_commit("Compatible Tasks update")
            for target,(name,records,ident,marker,job) in records_by_target.items():
                root=self.checkout/"addons"/name
                session="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
                attempt=root/"state"/"artifacts"/job/"0"
                attempt.mkdir(mode=0o700,parents=True)
                events=json.dumps({"type":"thread.started","thread_id":session})+"\n"
                (attempt/"events.jsonl").write_text(events)
                home=root/"state"/"codexhome"
                day=home/"sessions"/"2026"/"11"/"30"
                day.mkdir(mode=0o700,parents=True)
                self.assertTrue((home/"archived_sessions").is_dir())
                native=json.dumps({"type":"session_meta","payload":{"id":session}})+"\n"
                (day/("rollout-2026-11-30T12-30-00-"+session+".jsonl")).write_text(native)
                (home/"auth.json").write_text("fixture-only-private")
                self.cli("addon","update",name,"--dry-run")
                self.cli("addon","stop",name)
                self.cli("addon","update",name)
                self.assertEqual(self.identity(name),ident)
                self.assertIn("Queue execution: disabled",self.svc(name,"tasks","node","queue-control.js","status"))
                self.assertIn("Local executor: disabled",self.svc(name,"tasksworker","node","executor-control.js","status"))
                self.assertTrue(self.raw(target,records["claim_job"])["error"])
                self.assertEqual(self.call(target,records["get_task"],{"key":marker})["task"]["key"],marker)
                self.assertEqual(self.call(target,records["get_job"],{"id":job})["job"]["state"],"completed")
                after={t["upstream_name"]:t for t in self.tools(target,name)}
                self.assertEqual(set(after),set(records))
                for upstream,record in records.items():
                    self.assertEqual(after[upstream]["id"],record["id"])
                    self.assertEqual(after[upstream]["public_name"],record["public_name"])
                    self.assertEqual(after[upstream]["grants"],["interactive"])
                args={"job_id":job,"artifact":"events"}
                artifact=after["get_job_artifact"]
                self.assertTrue(self.raw(target,artifact,args,profile="unattended")["denied"])
                self.assertEqual(self.call(target,artifact,args)["text"],events)
                self.assertEqual(self.call(target,artifact,{**args,"artifact":"session"})["text"],native)
                self.svc(name,"tasks","sh","-ec","test ! -e /lifecycle; test ! -e /codex; test ! -e /codex-sessions/auth.json; ! touch /artifacts/probe 2>/dev/null; ! touch /codex-sessions/probe 2>/dev/null")
                self.svc(name,"tasksworker","test","!","-e","/lifecycle")
                self.svc(name,"tasks","node","queue-control.js","enable")
                self.assertIsNone(self.call(target,records["claim_job"])["job"])
                self.svc(name,"tasks","node","queue-control.js","disable")
                print("PASS managed artifact update, existing files, isolated mounts and interactive grant",flush=True)
                print("PASS ordinary managed update preserves operator pauses and data",target,flush=True)
                if target=="portable":
                    self.assertTrue(self.raw(target,peer_records["get_job_artifact"],args)["error"])
            # One genuine whole-installation round-trip, not a recovery matrix.
            self.cli("snapshot")
            name,records,ident,marker,job=records_by_target["production"]
            added="after-snapshot-fixture"
            self.call("production",records["upsert_task"],{"key":added,"cron":"0 0 1 1 *","data":{"marker":added}})
            self.assertIsNotNone(self.call("production",records["get_task"],{"key":added})["task"])
            self.cli("restore","--yes")
            for target,(name,records,ident,marker,job) in records_by_target.items():
                self.wait_registry(target)
                self.assertEqual(self.identity(name),ident)
                self.assertEqual(self.call(target,records["get_task"],{"key":marker})["task"]["key"],marker)
                self.assertEqual(self.call(target,records["get_job"],{"id":job})["job"]["state"],"completed")
                self.assertTrue(self.raw(target,records["claim_job"])["error"])
                self.assertIn("Local executor: disabled",self.svc(name,"tasksworker","node","executor-control.js","status"))
                self.assertTrue(self.raw(target,records["list_tasks"],profile="unattended")["denied"])
                self.assertTrue(self.call(target,records["get_job_artifact"],{"job_id":job,"artifact":"events"})["text"])
                self.assertEqual({k:(v["id"],v["grants"]) for k,v in {t["upstream_name"]:t for t in self.tools(target,name)}.items()},
                                 {k:(v["id"],["interactive"]) for k,v in records.items()})
            self.assertIsNone(self.call("production",records_by_target["production"][1]["get_task"],{"key":added})["task"])
            print("PASS whole-installation cold snapshot/restore round-trip",flush=True)
        finally:
            root=self.checkout/"addons"/peer
            if (root/"installation.json").is_file():
                self.cli("addon","uninstall",peer,"--yes","--purge-data","--confirm-purge",peer)

if __name__=="__main__":
    # Explicit suite: an accidental skip or empty suite is a failure.
    suite=unittest.defaultTestLoader.loadTestsFromTestCase(TasksE2E)
    result=unittest.TextTestRunner(verbosity=2).run(suite)
    sys.exit(0 if result.wasSuccessful() and result.testsRun==1 and not result.skipped else 1)
