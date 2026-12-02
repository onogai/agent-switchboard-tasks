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
import stat
import sys
import tarfile
import unittest
import time

PIN = "90c7fa297ee459ba936a2a1c84194841b3cc43db"
PRE_RESUME = "e4dd2de1f9eca64d8b51191f2c7b4d8df1c5c423"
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
        # Build the helper from this exact revision, then install the actual
        # previous release to exercise the managed update of existing data.
        self.fixture_revision("HEAD")
        # Production images exclude test code. Build an isolated helper image
        # from the same immutable source; no production service uses this tag.
        self.helper_image="tasks-e2e-helper:"+self.base.name.lower()
        self.addCleanup(self.docker,"image","rm",self.helper_image)
        self.docker("build","--target","test","-t",self.helper_image,str(self.fixture))
        self.fixture_revision(PRE_RESUME)
        # Test-only trace exposes the static snapshot rejection reason without
        # modifying the accepted Core sources or printing frame locals.
        trace_dir=self.base/"snapshot-diagnostics"
        trace_dir.mkdir(mode=0o700)
        (trace_dir/"sitecustomize.py").write_text("""
import sys,os,subprocess
from pathlib import Path
def trace(frame,event,arg):
    if event == "call":
        if (os.environ.get("TASKS_TEST_CANDIDATE") and frame.f_code.co_name == "probe_mcp_endpoint"
                and Path(frame.f_code.co_filename).name == "mcp_installer.py"):
            name=os.environ["TASKS_TEST_CANDIDATE"]
            container="switchboard-addon-"+name+"-tasks-1"
            code='''import {readFileSync} from "node:fs"; import {Client} from "@modelcontextprotocol/sdk/client/index.js"; import {StreamableHTTPClientTransport} from "@modelcontextprotocol/sdk/client/streamableHttp.js"; const token=readFileSync(process.env.MCP_TOKEN_FILE,"utf8").trim(); const c=new Client({name:"candidate-check",version:"1"}); await c.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:8776/mcp"),{requestInit:{headers:{Authorization:"Bearer "+token}}})); try { const r=await c.callTool({name:"claim_job",arguments:{}}); if(!r.isError||!r.content.some(x=>x.type==="text"&&x.text.includes("Core maintenance/recovery fence")))throw Error("Candidate allowed external claim"); const w=readFileSync(process.env.WORKER_TOKEN_FILE,"utf8").trim(); const reply=await fetch("http://127.0.0.1:8776/worker/claim",{method:"POST",headers:{Authorization:"Bearer "+w,"Content-Type":"application/json"},body:"{}"}); if(reply.status!==409||!(await reply.text()).includes("Core maintenance/recovery fence"))throw Error("Candidate allowed local claim"); }finally{await c.close();}'''
            subprocess.run(["docker","exec",container,"node","--input-type=module","-e",code],check=True,timeout=30)
            print("PASS candidate MCP and Worker REST claims fenced",flush=True)
        return trace if Path(frame.f_code.co_filename).name in {"addon_state_snapshot.py","addon_cli.py","postgres_backup.py"} else None
    if (event == "return" and os.environ.get("TASKS_TEST_INTERRUPT_AFTER_RESTORE") == "1"
            and Path(frame.f_code.co_filename).name == "postgres_backup.py"
            and frame.f_code.co_name == "finish_restore"
            and frame.f_locals["j"].get("stage") == "ready"):
        print("Restore diagnostic: interrupted after database and local state mutation",file=sys.stderr,flush=True)
        os._exit(79)
    if event == "exception":
        kind,error,_ = arg
        if kind.__name__ == "StateSnapshotError":
            print("Snapshot diagnostic: line", frame.f_lineno, str(error), file=sys.stderr, flush=True)
        if kind.__name__ == "AddonError" and str(error) == "Updated add-on removed active/granted tools: get_job":
            print("Candidate diagnostic: missing required get_job",file=sys.stderr,flush=True)
    return trace
sys.settrace(trace)
""")
        self.snapshot_trace_dir=trace_dir

    def fixture_revision(self, ref):
        self.run_command("git", "-C", str(self.fixture), "rm", "-r", ".")
        archive = subprocess.check_output(["git", "-C", str(ROOT), "archive", ref])
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            tar.extractall(self.fixture, filter="data")
        self.fixture_commit("Actual Tasks "+git(ROOT,"rev-parse",ref))

    def cli(self, *args, expected_error=None, expected_status=None, interrupt_after_restore=False, candidate_check=None):
        # The parent harness intentionally suppresses all stderr on failure.
        # Capture local fixture diagnostics before its automatic teardown.
        print("Core CLI:", " ".join(args[:2]), flush=True)
        env=self.env.copy()
        if args[:2] in {("addon","update"),("addon","restore-state")}:
            env["PYTHONPATH"]=str(self.snapshot_trace_dir)+os.pathsep+env.get("PYTHONPATH","")
        if candidate_check:
            env["TASKS_TEST_CANDIDATE"]=candidate_check
        if interrupt_after_restore:
            assert args[:2] == ("addon","restore-state")
            env["TASKS_TEST_INTERRUPT_AFTER_RESTORE"]="1"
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
            for line in diagnostic.splitlines():
                if line.startswith(("Snapshot diagnostic:","Candidate diagnostic:")):
                    print(line,flush=True)
            if expected_error is not None:
                if expected_status is not None: self.assertEqual(result.returncode,expected_status)
                self.assertIn(expected_error,diagnostic)
                return diagnostic
            self.fail("Core CLI failed (exit %s)" % result.returncode)
        if expected_error is not None:
            self.fail("Expected CLI rejection: "+expected_error)
        if candidate_check:
            self.assertIn("PASS candidate MCP and Worker REST claims fenced",result.stdout)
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

    def install_tasks(self,target,name,*,automatic=False):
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
        if automatic:
            self.assertIsNone(self.call(target,records["claim_job"])["job"])
        else:
            self.assertTrue(self.raw(target,records["claim_job"])["error"])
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
            self.svc(name,"tasks","node","queue-control.js","enable")
            marker="private-fixture-"+target
            self.call(target,records["upsert_task"],{"key":marker,"cron":"0 0 1 1 *","data":{"marker":marker}})
            job=self.call(target,records["create_job"],{"data":{"marker":marker}})["id"]
            claim=self.call(target,records["claim_job"])["job"]
            self.assertEqual(claim["id"],job)
            self.call(target,records["complete_job"],{"id":job,"retry_count":claim["retry_count"]})
            ident=self.identity(name)
            self.cli("addon","restart",name)
            self.assertTrue(self.raw(target,records["claim_job"])["error"])
            self.assertEqual(self.call(target,records["get_task"],{"key":marker})["task"]["key"],marker)
            self.assertEqual(ident,self.identity(name))
            records_by_target[target]=(name,records,ident,marker)
            self.assertIn("Local executor: disabled",self.svc(name,"tasksworker","node","executor-control.js","status"))
            print("PASS installation, restart, preserved identity and Worker gate:",target,name,flush=True)
        self.assertNotEqual(records_by_target["portable"][2][0],records_by_target["production"][2][0])
        # Second instance on the same shared network; no cross-instance alias routing.
        target="portable"
        peer="pgfixturepeer"
        try:
            # Use the new package for the fresh peer, retaining the original
            # installations for update and deployment-layout checks.
            self.fixture_revision("HEAD")
            peer_records=self.install_tasks(target,peer,automatic=True)
            self.svc(peer,"tasks","node","queue-control.js","disable")
            self.cli("addon","restart",peer)
            self.assertTrue(self.raw(target,peer_records["claim_job"])["error"])
            self.svc(peer,"tasks","node","queue-control.js","enable")
            self.assertIsNone(self.call(target,peer_records["claim_job"])["job"])
            print("PASS fresh managed automatic startup and persistent pause",flush=True)
            # The new runtime does not recreate a Tasks-local journal. A
            # reconciled legacy file is inert, even across a managed restart.
            peer_root=self.checkout/"addons"/peer
            legacy=peer_root/"state/runtime/inflight.json"
            self.assertFalse(legacy.exists())
            self.assertFalse((peer_root/"source/recover.sh").exists())
            self.cli("addon","stop",peer)
            legacy.write_text(json.dumps({"phase":"recovery","reason":"reconciled test fixture"}))
            before=legacy.read_bytes()
            self.cli("addon","start",peer)
            self.assertIsNone(self.call(target,peer_records["claim_job"])["job"])
            self.assertEqual(legacy.read_bytes(),before)
            self.cli("addon","stop",peer)
            legacy.unlink()
            self.cli("addon","start",peer)
            self.assertFalse(legacy.exists())
            print("PASS reconciled legacy journal inert and never recreated",flush=True)
            self.svc(peer,"tasks","sh","-ec","test -d /codex-sessions; test -d /codex-archived-sessions; test ! -e /codex")
            print("PASS fresh managed artifact installation without manual mkdir",flush=True)
            name,records,ident,marker=records_by_target[target]
            self.assertNotEqual(self.identity(peer)[0],ident[0])
            self.assertNotEqual(self.identity(peer)[-1],ident[-1])
            self.assertIsNone(self.call(target,peer_records["get_task"],{"key":marker})["task"])
            self.assertEqual(self.call(target,records["get_task"],{"key":marker})["task"]["key"],marker)
            self.svc(peer,"tasks","node","--input-type=module","-e",
                     'import {createRequire} from "node:module"; import {databaseConfig} from "./db-config.js"; import assert from "node:assert/strict"; const {Client}=createRequire(import.meta.resolve("pg-boss"))("pg"); const c=new Client({...databaseConfig(),database:process.argv[1]}); await assert.rejects(()=>c.connect()); await c.end();',
                     ident[0]["database"])
            print("PASS independent allocations, Registry routing and denied cross-DB access",flush=True)
            # Reuse representative pre-update artifacts and native history.
            root=self.checkout/"addons"/name
            old_job=self.call(target,records["list_jobs"])["jobs"][0]["id"]
            session="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
            attempt=root/"state"/"artifacts"/old_job/"0"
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
            # First exercise the existing additive runtime-directory upgrade,
            # then the actual immediate predecessor -> new revision transition.
            self.fixture_revision("b8e6c4e7d7f256fa8677b8f508aa681d32490f1d")
            self.cli("addon","update",name,"--safe-state","--dry-run")
            self.assertFalse((root/"state/runtime").exists())
            candidate_job=self.call(target,records["create_job"],{"data":{"marker":"candidate-block"}})["id"]
            self.cli("addon","update",name,"--safe-state",candidate_check=name)
            self.assertTrue((root/"state/runtime").is_dir())
            self.assertEqual(self.identity(name),ident)
            self.assertEqual(self.call(target,records["get_job"],{"id":candidate_job})["job"]["state"],"created")
            claimed=self.call(target,records["claim_job"])["job"]
            self.assertEqual(claimed["id"],candidate_job)
            self.call(target,records["complete_job"],{"id":candidate_job,"retry_count":claimed["retry_count"]})
            print("PASS candidate fenced and automatic claims after managed update",flush=True)
            # Reconcile a representative legacy marker using only the old
            # installed procedure; upgrade retains deliberate operator pauses.
            self.svc(name,"tasks","node","queue-control.js","disable")
            self.svc(name,"tasksworker","node","executor-control.js","disable")
            worker=self.docker("ps","-q","--filter","label=com.docker.compose.project=switchboard-addon-"+name,
                               "--filter","label=com.docker.compose.service=tasksworker")
            self.docker("stop",worker)
            legacy=root/"state/runtime/inflight.json"
            legacy.write_text(json.dumps({"phase":"recovery","reason":"reconciled test fixture"}))
            self.assertEqual(self.svc(name,"tasks","node","queue-control.js","recovery-status"),"required")
            self.svc(name,"tasks","node","queue-control.js","recover","--yes")
            self.assertFalse(legacy.exists())
            self.docker("start",worker)
            self.fixture_revision("HEAD")
            self.cli("addon","update",name,"--safe-state",candidate_check=name)
            self.assertFalse(legacy.exists())
            self.assertIn("Queue execution: disabled",self.svc(name,"tasks","node","queue-control.js","status"))
            self.assertIn("Local executor: disabled",self.svc(name,"tasksworker","node","executor-control.js","status"))
            self.assertTrue(self.raw(target,records["claim_job"])["error"])
            self.assertEqual(self.identity(name),ident)
            self.assertEqual(self.call(target,records["get_task"],{"key":marker})["task"]["key"],marker)
            self.assertEqual(self.call(target,records["get_job"],{"id":candidate_job})["job"]["state"],"completed")
            self.svc(name,"tasks","node","queue-control.js","enable")
            self.svc(name,"tasksworker","node","executor-control.js","enable")
            print("PASS managed legacy recovery removal upgrade preserves data and operator pauses",flush=True)
            after={t["upstream_name"]:t for t in self.tools(target,name)}
            for upstream,record in records.items():
                self.assertEqual(after[upstream]["id"],record["id"])
                self.assertEqual(after[upstream]["public_name"],record["public_name"])
                self.assertEqual(after[upstream]["grants"],["interactive"])
            added=after["get_job_artifact"]
            self.assertEqual(set(after),set(records))
            args={"job_id":old_job,"artifact":"events"}
            self.assertTrue(self.raw(target,added,args,profile="unattended")["denied"])
            self.assertEqual(self.call(target,added,args)["text"],events)
            self.assertEqual(self.call(target,added,{**args,"artifact":"session"})["text"],native)
            self.svc(name,"tasks","sh","-ec","test ! -e /codex; test ! -e /codex-sessions/auth.json; ! touch /artifacts/probe 2>/dev/null; ! touch /codex-sessions/probe 2>/dev/null")
            records=after
            print("PASS managed artifact update, existing files, isolated mounts and interactive grant",flush=True)
            self.assertTrue(self.raw(target,peer_records["get_job_artifact"],args)["error"])
            print("PASS safe-state update, stable identity and Registry grants",flush=True)
            # Snapshot with enabled runtime, a claimed job and a queued job.
            # No model execution or real credentials; independent synthetic worker.
            self.svc(name,"tasks","node","queue-control.js","enable")
            # No real authentication is present in this disposable installation.
            # Claim the synthetic active attempt before enabling the Worker gate.
            active=self.call(target,records["create_job"],{"data":{"marker":"active"},"priority":100,"retry_limit":1,"heartbeat_seconds":60,"expire_in_seconds":120})["id"]
            root=self.checkout/"addons"/name
            effects=self.base/"external-effects"
            effects.mkdir(mode=0o700)
            queue_id=self.docker("ps","-q","--filter","label=com.docker.compose.project=switchboard-addon-"+name,"--filter","label=com.docker.compose.service=tasks")
            image=self.helper_image
            network=self.docker("inspect","-f","{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}",queue_id)
            worker="tasks-external-"+name
            self.docker("run","-d","--name",worker,"--network",network,"--user",str(os.getuid())+":"+str(os.getgid()),
                        "--read-only","--tmpfs","/tmp","--cap-drop","ALL","--security-opt","no-new-privileges:true",
                        "--mount",f"type=bind,src={root/'state/secrets/mcptoken'},dst=/run/secrets/mcptoken,readonly",
                        "--mount",f"type=bind,src={effects},dst=/effects",
                        "-e","MCP_TOKEN_FILE=/run/secrets/mcptoken","-e",f"MCP_URL=http://addon-{name}:8776/mcp",
                        "-e","TEST_JOB_ID="+active,image,"node","tests/external-worker.js")
            try:
                for _ in range(30):
                    if (effects/"attempt.json").is_file(): break
                    time.sleep(1)
                old_attempt=json.loads((effects/"attempt.json").read_text())
                self.assertEqual(old_attempt,{"id":active,"retry_count":0})
                self.assertEqual((effects/"counter").read_text(),"effect\n")
                self.assertEqual(self.call(target,records["get_job"],{"id":active})["job"]["state"],"active")
                self.svc(name,"tasks","node","queue-control.js","disable")
                self.docker("stop","-t","2",worker)
                self.assertEqual(self.docker("inspect","-f","{{.State.Running}}",worker),"false")
            finally:
                self.docker("rm","-fv",worker)
            print("PASS independent external worker quiesced with persisted effect and abandoned attempt",flush=True)
            queued=self.call(target,records["create_job"],{"data":{"marker":"queued"}})["id"]
            self.svc(name,"tasksworker","touch","/codex/enable-executor")
            self.svc(name,"tasksworker","node","executor-control.js","enable")
            # Real production Worker has no Codex login; confirm no work ran.
            self.assertEqual(self.svc(name,"tasksworker","sh","-c","find /artifacts -name metadata.json | wc -l"),"0")
            # The pinned CLI creates transient helper symlinks, including on
            # login status. Prove that a leftover helper cannot break snapshot.
            self.svc(name,"tasksworker","sh","-ec","test -w /codex/tmp; ln -s /app/worker.js /codex/tmp/snapshot-helper")
            self.assertFalse((root/"state/codexhome/tmp/snapshot-helper").is_symlink())
            print("PASS ephemeral Codex helper outside persistent state",flush=True)
            # Deliberately remove an active MCP tool from a candidate. Core must
            # preserve the matching pre-update snapshot and stop writers.
            app=self.fixture/"server.ts"
            original=app.read_text()
            candidate=original.replace("tool('get_job',","tool('get_job_removed_fixture',",1)
            self.assertNotEqual(candidate,original)
            app.write_text(candidate)
            self.fixture_commit("Intentional failed candidate for restore")
            root=self.checkout/"addons"/name
            previous=set((root/".state-snapshots").iterdir())
            try:
                diagnostic=self.cli("addon","update",name,"--safe-state",expected_error="Candidate failed and is stopped.")
                self.assertIn("Candidate diagnostic: missing required get_job",diagnostic)
            finally:
                fresh=set((root/".state-snapshots").iterdir())-previous
                if len(fresh)!=1:
                    # Only types and relative names from disposable fixture.
                    for parent, dirs, files in os.walk(root/"state",followlinks=False):
                        for entry in sorted(dirs+files):
                            item=Path(parent)/entry
                            mode=item.lstat().st_mode
                            kind="directory" if stat.S_ISDIR(mode) else "file" if stat.S_ISREG(mode) else "symlink" if stat.S_ISLNK(mode) else "special"
                            print("State entry:",kind,item.relative_to(root/"state"),flush=True)
            self.assertEqual(len(fresh),1,"Expected one completed snapshot before intentional candidate failure")
            snapshot=fresh.pop().name
            # The failure must leave the matching source and all owned services stopped.
            owned=self.docker("ps","-aq","--filter","label=com.docker.compose.project=switchboard-addon-"+name).splitlines()
            self.assertEqual(len(owned),2)
            self.assertEqual(self.docker("ps","-q","--filter","label=com.docker.compose.project=switchboard-addon-"+name),"")
            self.cli("addon","recover-update",name,"--prepare-only")
            # A corrupt snapshot is rejected without starting any service.
            # Restore original metadata bytes before the actual restore.
            meta=root/".state-snapshots"/snapshot/"snapshot.json"
            original_meta=meta.read_bytes()
            try:
                meta.write_bytes(b"{}")
                diagnostic=self.cli("addon","restore-state",name,snapshot,"--no-start","--yes",expected_error="Snapshot verification failed (StateSnapshotError)")
                self.assertIn("Snapshot belongs to another add-on",diagnostic)
                self.assertEqual(self.docker("ps","-q","--filter","label=com.docker.compose.project=switchboard-addon-"+name),"")
            finally:
                meta.write_bytes(original_meta)
            self.cli("addon","restore-state",name,snapshot,"--no-start","--yes","--dry-run")
            self.cli("addon","restore-state",name,snapshot,"--no-start","--yes")
            self.assertEqual(self.docker("ps","-aq","--filter","label=com.docker.compose.project=switchboard-addon-"+name),"")
            self.assertEqual(json.loads((root/"lifecycle/postgres-recovery.json").read_text())["phase"],"offline-ready")
            self.assertEqual((effects/"counter").read_text(),"effect\n")
            self.cli("addon","resume-restore",name,"--yes")
            self.assertFalse((root/"lifecycle/postgres-recovery.json").exists())
            print("PASS offline restore and explicit resume",flush=True)
            # Repeat the external claim to prove the restored gate is not transient.
            for _ in range(3):
                self.assertTrue(self.raw(target,records["claim_job"])["error"])
                time.sleep(1)
            self.assertIn("Local executor: disabled",self.svc(name,"tasksworker","node","executor-control.js","status"))
            self.assertEqual(self.call(target,records["get_job"],{"id":queued})["job"]["state"],"created")
            self.assertIsNotNone(self.call(target,records["get_job"],{"id":active})["job"])
            self.assertEqual((effects/"counter").read_text(),"effect\n")
            self.assertIn("Local executor: disabled",self.svc(name,"tasksworker","node","executor-control.js","status"))
            self.assertEqual(self.svc(name,"tasksworker","sh","-c","find /artifacts -name metadata.json | wc -l"),"0")
            self.svc(name,"tasksworker","test","-f","/codex/enable-executor")
            print("PASS failed update, real snapshot restore, ignored historical opt-in and external claim fence",flush=True)
            # Exercise abrupt CLI death after real DB and local-state mutation
            # and before Compose recreation, retaining the real Core fence.
            # Retain the existing interruption regression for default restore;
            # the offline restore contract was tested above.
            self.cli("addon","stop",name)
            marker_file=root/"state"/"artifacts"/"post-snapshot-fixture"
            marker_file.write_text("post snapshot state")
            old_recovery=set(root.glob(".postgres-recovery-*"))
            old_local=set(root.glob(".failed-state-*"))
            self.cli("addon","restore-state",name,snapshot,"--yes",
                     expected_error="Restore diagnostic: interrupted after database and local state mutation",
                     expected_status=79,interrupt_after_restore=True)
            self.assertFalse(marker_file.exists())
            retained_local=set(root.glob(".failed-state-*"))-old_local
            retained_db=set(root.glob(".postgres-recovery-*"))-old_recovery
            self.assertEqual(len(retained_local),1)
            self.assertEqual(len(retained_db),1)
            self.assertEqual((retained_local.pop()/"artifacts"/marker_file.name).read_text(),"post snapshot state")
            recovery=retained_db.pop()
            self.assertTrue((recovery/"postgres.dump").is_file())
            self.assertTrue((recovery/"postgres.json").is_file())
            self.assertEqual(json.loads((root/"postgres-allocation.json").read_text())["stage"],"ready")
            self.assertTrue((root/"lifecycle/postgres-recovery.json").is_file())
            for action in ("start","restart"):
                self.cli("addon",action,name,expected_error="PostgreSQL recovery required")
                self.assertEqual(self.docker("ps","-q","--filter","label=com.docker.compose.project=switchboard-addon-"+name),"")
            self.cli("addon","recover-update",name,"--prepare-only")
            self.assertTrue((root/"lifecycle/postgres-recovery.json").is_file())
            self.assertEqual(self.docker("ps","-q","--filter","label=com.docker.compose.project=switchboard-addon-"+name),"")
            self.assertEqual((effects/"counter").read_text(),"effect\n")
            # Only the explicit operator recovery call can start the services.
            self.cli("addon","recover-update",name,"--yes")
            self.assertFalse((root/"lifecycle/postgres-recovery.json").exists())
            self.assertTrue(self.raw(target,records["claim_job"])["error"])
            self.assertIn("Local executor: disabled",self.svc(name,"tasksworker","node","executor-control.js","status"))
            self.assertIn("Local executor: disabled",self.svc(name,"tasksworker","node","executor-control.js","status"))
            print("PASS interrupted restore after mutation, retained material and recovery fence",flush=True)
            # Native expiry/retry while claims are disabled. Only then approve
            # an operator reconciliation claim, never replay the external effect.
            for _ in range(240):
                restored=self.call(target,records["get_job"],{"id":active})["job"]
                if restored["state"]=="retry": break
                time.sleep(1)
            self.assertEqual(restored["state"],"retry","Old attempt must be invalidated before reapproval")
            # Wait for the native retry delay before allowing a claim; otherwise
            # the unrelated queued job could be selected first.
            time.sleep(5)
            self.svc(name,"tasks","node","queue-control.js","enable")
            new_attempt=self.call(target,records["claim_job"])["job"]
            self.assertEqual(new_attempt["id"],active)
            self.assertEqual(new_attempt["retry_count"],1)
            for tool in ("heartbeat_job","complete_job","fail_job"):
                args=dict(old_attempt)
                if tool=="fail_job": args["error"]="stale external attempt"
                self.assertTrue(self.raw(target,records[tool],args)["error"],tool)
            self.call(target,records["complete_job"],{"id":active,"retry_count":1,"result":{"reconciled":True}})
            self.assertEqual((effects/"counter").read_text(),"effect\n")
            print("PASS old external attempt rejected after native expiry/reclaim; reconciliation did not repeat persisted effect",flush=True)
            self.assertEqual(self.call(target,records["claim_job"])["job"]["id"],queued)
            self.svc(name,"tasks","node","queue-control.js","disable")
            print("PASS explicit post-restore approval",flush=True)
        finally:
            root=self.checkout/"addons"/peer
            if (root/"installation.json").is_file():
                self.cli("addon","uninstall",peer,"--yes","--purge-data","--confirm-purge",peer)

if __name__=="__main__":
    # Explicit suite: an accidental skip or empty suite is a failure.
    suite=unittest.defaultTestLoader.loadTestsFromTestCase(TasksE2E)
    result=unittest.TextTestRunner(verbosity=2).run(suite)
    sys.exit(0 if result.wasSuccessful() and result.testsRun==1 and not result.skipped else 1)
