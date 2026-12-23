import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import deploy


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name)
        self.secrets = self.state / "secrets"
        self.secrets.mkdir(mode=0o700)
        deploy.shared.create_token(self.secrets / "coretoken")

    def initialize(self):
        deploy.prepare_state(self.state)
        pg = self.state / "postgres"
        data = pg / "pgdata"
        data.mkdir(mode=0o700)
        for path in (pg / ".initialized", data / "PG_VERSION"):
            path.write_text("17\n")
            path.chmod(0o600)

    def test_fresh_coretoken_and_retained_state(self):
        self.initialize()
        identities = {p.name: p.read_bytes() for p in self.secrets.iterdir()}
        self.assertEqual(len(identities), 5)
        deploy.prepare_state(self.state)
        self.assertEqual(identities, {p.name: p.read_bytes() for p in self.secrets.iterdir()})

    def test_connections_root_is_additive_on_retained_install(self):
        self.initialize()
        root = self.state / "connections"
        self.assertEqual(root.stat().st_mode & 0o777, 0o700)
        root.rmdir()
        legacy = self.state / "stepcodexhome/auth.json"
        legacy.write_text("fixture only")
        legacy.chmod(0o600)
        identities = {p.name: p.read_bytes() for p in self.secrets.iterdir()}
        deploy.prepare_state(self.state)
        self.assertTrue(root.is_dir())
        self.assertEqual(root.stat().st_mode & 0o777, 0o700)
        deploy.prepare_state(self.state)
        self.assertEqual(legacy.read_text(), "fixture only")
        self.assertEqual(identities, {p.name: p.read_bytes() for p in self.secrets.iterdir()})

    def test_connections_root_does_not_make_partial_state_fresh(self):
        (self.state / "connections").mkdir(mode=0o700)
        with self.assertRaises((OSError, deploy.shared.DeploymentError)):
            deploy.prepare_state(self.state)
        self.assertFalse((self.state / "postgres").exists())
        self.assertFalse((self.secrets / "pgpassword").exists())

    def test_connections_root_rejected_when_unsafe(self):
        self.initialize()
        root = self.state / "connections"
        root.chmod(0o755)
        with self.assertRaises((OSError, deploy.shared.DeploymentError)):
            deploy.prepare_state(self.state)
        self.assertEqual(root.stat().st_mode & 0o777, 0o755)
        root.chmod(0o700)
        root.rmdir()
        root.symlink_to(self.state / "stepcodexhome", target_is_directory=True)
        with self.assertRaises((OSError, deploy.shared.DeploymentError)):
            deploy.prepare_state(self.state)
        self.assertTrue(root.is_symlink())

    def test_connections_root_not_created_before_retained_validation(self):
        self.initialize()
        root = self.state / "connections"
        root.rmdir()
        (self.state / "postgres/.initialized").unlink()
        with self.assertRaises(deploy.shared.DeploymentError):
            deploy.prepare_state(self.state)
        self.assertFalse(root.exists())

    def test_partial_bootstrap_is_not_reinitialized(self):
        deploy.prepare_state(self.state)
        with self.assertRaises(deploy.shared.DeploymentError):
            deploy.prepare_state(self.state)

    def test_missing_credential_not_regenerated(self):
        self.initialize()
        path = self.secrets / "pgpassword"
        path.unlink()
        with self.assertRaises(OSError):
            deploy.prepare_state(self.state)
        self.assertFalse(path.exists())

    def test_missing_or_incompatible_data(self):
        self.initialize()
        version = self.state / "postgres/pgdata/PG_VERSION"
        version.write_text("16\n")
        with self.assertRaises(deploy.shared.DeploymentError):
            deploy.prepare_state(self.state)
        version.unlink()
        with self.assertRaises(OSError):
            deploy.prepare_state(self.state)
        self.assertFalse(version.exists())

    def test_rendered_names_and_standalone_port(self):
        for name in ("tasks", "tasksstepworker", "a" * 30):
            values = {"SWITCHBOARD_ADDON_INSTANCE_NAME": name}
            integrated = deploy.render(values, False)
            self.assertIn(f"  {name}:\n", integrated)
            self.assertIn(f"  {name}worker:\n", integrated)
            self.assertIn(f"      {name}:\n        condition: service_healthy", integrated)
            self.assertNotIn("    ports:", integrated)
            standalone = deploy.render(values, True)
            self.assertIn('127.0.0.1:8776:8776', standalone)
            for rendered in (integrated, standalone):
                self.assertEqual(rendered.count("CORE_MCP_TOKEN_FILE: /run/secrets/coretoken"), 2)
                self.assertEqual(rendered.count("target: /run/secrets/coretoken\n        read_only: true"), 2)
                self.assertEqual(rendered.count("      CORE_MCP_URL:"), 2)

    def test_core_endpoint_required(self):
        for value in ("", "file:///mcp", "http://user:pass@host/mcp", "http://host/mcp?token=bad"):
            with patch.dict(os.environ, {"CORE_MCP_URL": value}):
                with self.assertRaises(deploy.shared.DeploymentError):
                    deploy.core_endpoint()
        with patch.dict(os.environ, {"CORE_MCP_URL": "http://fixture:8769/mcp"}):
            self.assertEqual(deploy.core_endpoint(), "http://fixture:8769/mcp")

    def test_host_preflight_rejects_unconfined(self):
        values = {"HOST_UID": "1000", "HOST_GID": "1000"}
        with patch.object(deploy.shared, "command", return_value="unconfined"):
            with self.assertRaisesRegex(deploy.shared.DeploymentError, "prepare_host"):
                deploy.verify_profile(values)
        with patch.object(deploy.shared, "command", return_value="codex-security-container (enforce)"):
            deploy.verify_profile(values)
