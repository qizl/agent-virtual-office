"""History integration against an explicitly supplied, disposable MAW plugin.

Set MAW_HISTORY_TEST_PLUGIN_ROOT to a complete plugin snapshot whose projection
and history files equal this checkout. Run each test in a fresh Python process
with MAW_HISTORY_IMPORT_ORDER=history-first or projection-first. The foreign
execution test intentionally invalidates that process's source authority.
Finish/cancel tests use MAW_HISTORY_TEST_CASE_ROOT for one disposable runtime;
run publication, member confirmation, then close in separate bounded processes.
Synthetic native metadata proves local owner contracts, not host acceptance.
"""
from __future__ import annotations

import contextlib
import copy
import hashlib
import importlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest import mock
import urllib.error
import urllib.parse
import urllib.request


def inventory(root):
    return {path.relative_to(root).as_posix():
            (path.stat().st_mtime_ns, hashlib.sha256(path.read_bytes()).hexdigest())
            for path in root.rglob("*") if path.is_file()}


@unittest.skipUnless(os.environ.get("MAW_HISTORY_TEST_PLUGIN_ROOT"),
                     "requires an explicit disposable current MAW plugin snapshot")
class OwnerHistoryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.plugin = Path(os.environ["MAW_HISTORY_TEST_PLUGIN_ROOT"]).resolve()
        cls.scripts = cls.plugin / "skills/multi-agent-workflow/scripts"
        source = Path(__file__).resolve().parents[1]
        for name in ("maw_projection.py", "maw_history.py"):
            if (cls.scripts / name).read_bytes() != (source / name).read_bytes():
                raise AssertionError("integration snapshot differs from AVO source: " + name)
        sys.dont_write_bytecode = True
        sys.path[:0] = [str(cls.plugin / "python"), str(cls.scripts), str(cls.scripts / "tests")]
        from aiekit._source_loader import authority
        cls.authority = authority
        order = os.environ.get("MAW_HISTORY_IMPORT_ORDER", "projection-first")
        if order not in {"projection-first", "history-first"}:
            raise AssertionError("unknown import order")
        first, second = (("maw_projection", "maw_history") if order == "projection-first"
                         else ("maw_history", "maw_projection"))
        importlib.import_module(first)
        importlib.import_module(second)
        cls.history = importlib.import_module("maw_history")
        cls.projection = importlib.import_module("maw_projection")
        cls.maw = importlib.import_module("maw")
        cls.workflow = importlib.import_module("workflow")
        cls.sessions = importlib.import_module("session_state")
        cls.codex = importlib.import_module("codex_sessions")

    def fixture(self):
        from _harness import make_repo
        from test_n13_projection import current_fixture
        root, temporary = make_repo()
        self.addCleanup(temporary.cleanup)
        case_root = os.environ.get("MAW_HISTORY_TEST_CASE_ROOT")
        if case_root:
            persistent = Path(case_root).resolve()
            persistent.mkdir(parents=True, exist_ok=False)
            destination = persistent / "project"
            shutil.copytree(root, destination)
            root = destination
        directory, manifest = current_fixture(root)
        native_home = root.parent / "native-home"
        native_home.mkdir()
        self.enterContext(mock.patch.object(Path, "home", return_value=native_home))
        self.enterContext(mock.patch.dict(os.environ, CODEX_THREAD_ID="fixture-manager", CODEX_SESSION_ID=""))
        for role, member in manifest["members"].items():
            native_id = "fixture-manager" if role == "manager-1" else "fixture-" + role
            member.update(thread_id=native_id, creation_state="registered")
            path = native_home / ".codex/sessions/2026/11/13" / ("rollout-" + native_id + ".jsonl")
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps({"type": "session_meta", "payload": {"id": native_id, "cwd": str(root)}})
                            + "\n", encoding="utf-8")
            native = self.sessions.native_owner().locate_native_session("codex", native_id, str(root), home=native_home)
            value = self.sessions.initial(root, role, "codex", native_id, native=native,
                                          now="2026-11-13T00:00:00+00:00")
            if role != "manager-1":
                value = self.sessions.confirm(value, now="2026-11-13T00:00:00+00:00")
            self.maw.dump_atomic(directory / role / self.sessions.FILENAME, value)
        self.codex.validate_manifest(manifest)
        self.maw.dump_atomic(directory / "task.json", manifest)
        if case_root:
            (root.parent / "history-case.json").write_text(
                json.dumps({"schema": "avo.maw-history-test-case/1", "task": directory.name}) + "\n",
                encoding="utf-8")
        return root, directory

    def resume_fixture(self):
        case_root = os.environ.get("MAW_HISTORY_TEST_CASE_ROOT")
        if not case_root:
            self.skipTest("requires a separately prepared disposable runtime")
        persistent = Path(case_root).resolve()
        saved = json.loads((persistent / "history-case.json").read_bytes())
        self.assertEqual("avo.maw-history-test-case/1", saved["schema"])
        self.assertRegex(saved["task"], self.projection.TASK_ID_RE)
        root = persistent / "project"
        directory = root / self.maw.RUNTIME_REL / saved["task"]
        self.enterContext(mock.patch.object(Path, "home", return_value=persistent / "native-home"))
        self.enterContext(mock.patch.dict(os.environ, CODEX_THREAD_ID="fixture-manager", CODEX_SESSION_ID=""))
        self.workflow.load_workflow(root, directory)
        return root, directory

    def read(self, root, directory):
        return self.history.read_history(root, directory.name, project="disposable-fixed-project", now=12345)

    def operations(self, directory):
        return sorted((json.loads(path.read_bytes()) for path in (directory / "context/operations").glob("*.json")),
                      key=lambda value: value["expected_revision"])

    def confirm_members(self, root, directory):
        manifest = self.maw.load_manifest(root, directory.name)[1]
        for role in self.maw.team_roles(manifest):
            native_id = manifest["members"][role]["thread_id"]
            args = SimpleNamespace(task_id=directory.name, role=role, agent="codex", session=native_id,
                                   note_file=None, continue_run=False)
            with mock.patch.dict(os.environ, CODEX_THREAD_ID=native_id, CODEX_SESSION_ID=""), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.maw.cmd_confirm_terminate(root, args)
            self.assertTrue(self.sessions.confirmed_termination(directory, manifest, role,
                            self.maw.load_terminate(directory / role)[1]))
            self.assertEqual(("completed", "exited"),
                tuple(self.maw.read_json(directory / role / self.sessions.FILENAME)[key]
                      for key in ("status", "phase")))

    def publish_finish(self, root, directory):
        manifest = self.maw.load_manifest(root, directory.name)[1]
        state = self.workflow.load_workflow(root, directory)[1]
        with self.maw.workflow_transition_lock(directory, root=root):
            self.maw.publish_finish_terminations(root, directory, manifest, "codex", "fixture-manager",
                                                "Finish the disposable history contract", state=state)
        request = self.operations(directory)[-1]
        self.assertEqual("finish-request", request["action"]["action"])
        self.assertEqual("committed", request["stage"])
        self.assertIn(request["op_id"], [step["id"] for step in self.read(root, directory)["steps"]])
        return request

    def close_finish(self, root, directory):
        manifest = self.maw.load_manifest(root, directory.name)[1]
        state = self.workflow.load_workflow(root, directory)[1]
        for role in self.maw.team_roles(manifest):
            self.assertTrue(self.sessions.confirmed_termination(directory, manifest, role,
                            self.maw.load_terminate(directory / role)[1]))
        with self.maw.workflow_transition_lock(directory, root=root):
            operation, _, _, _, _ = self.maw._finish_close_operation(
                directory, state, manifest, self.workflow, "codex", "fixture-manager")
            self.workflow.record_operation(directory, operation)
            self.maw.replay_operation_postimages(directory, operation, manifest, state, self.workflow)
        # This exercises real journal producers; it does not claim delivery or
        # native acceptance for a disposable workflow with incomplete nodes.
        return operation

    def assert_history(self, root, directory, request, close, terminal):
        before = inventory(root.parent)
        reader = self.projection.read_json_capped
        result = self.read(root, directory)
        self.assertEqual(before, inventory(root.parent))
        self.assertIs(reader, self.projection.read_json_capped)
        self.assertIs(self.history.projection, self.projection)
        self.authority.require_module(self.projection)
        self.assertEqual(terminal, result["terminal"])
        self.assertEqual(terminal, result["final_snapshot"]["terminal"])
        self.assertEqual([request["op_id"], close["op_id"], "final-observation"],
                         [step["id"] for step in result["steps"]])
        self.assertNotIn("operation-record-invalid", result["warnings"])
        self.assertNotIn("operation-history-incomplete", result["warnings"])
        self.assertTrue(result["complete"], result["warnings"])
        self.assertEqual(terminal != "cancelled", result["eligible"])
        self.assertEqual("maw.manifest/10", close["action"]["manifest"]["schema"])
        self.assertEqual("maw.workflow/4", close["action"]["workflow"]["schema"])

    def test_canonical_import_read_then_freeze_and_engine_advance(self):
        root, directory = self.fixture()
        reader = self.projection.read_json_capped
        before = inventory(root.parent)
        self.read(root, directory)
        self.assertEqual(before, inventory(root.parent))
        state = self.workflow.load_workflow(root, directory)[1]
        self.assertIs(self.history.projection, self.projection)
        self.assertIs(reader, self.projection.read_json_capped)
        self.authority.require_module(self.projection)
        manifest = self.maw.load_manifest(root, directory.name)[1]
        revision = state["revision"]
        with self.maw.workflow_transition_lock(directory, root=root):
            self.maw.engine_advance(root, directory, manifest, state, self.workflow,
                                    directory / "workflow.json", "codex", "fixture-manager", max_steps=1)
        self.assertGreater(self.workflow.load_workflow(root, directory)[1]["revision"], revision)
        # A second new freeze after the history read must use the same loaded
        # source receipts rather than invalidate an otherwise valid process.
        other_root, other_directory = self.fixture()
        self.workflow.load_workflow(other_root, other_directory)

    def test_finish_publication(self):
        root, directory = self.fixture()
        self.publish_finish(root, directory)

    def test_finish_member_self_confirmations(self):
        root, directory = self.resume_fixture()
        self.confirm_members(root, directory)

    def test_finish_close_after_original_self_confirmations(self):
        root, directory = self.resume_fixture()
        request = self.operations(directory)[0]
        close = self.close_finish(root, directory)
        terminal = close["action"]["manifest"]["status"]
        self.assert_history(root, directory, request, close, terminal)

    def test_cancel_publication(self):
        root, directory = self.fixture()
        args = SimpleNamespace(await_confirmations=False)
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as stopped:
            self.maw.cancel_workflow_v3(root, directory.name, "codex", "fixture-manager",
                                        "Cancel the disposable history contract", args)
        self.assertEqual(3, stopped.exception.code)
        request = self.operations(directory)[-1]
        self.assertEqual("cancel-request", request["action"]["action"])
        self.assertEqual("committed", request["stage"])
        self.assertIn(request["op_id"], [step["id"] for step in self.read(root, directory)["steps"]])

    def test_cancel_member_self_confirmations(self):
        root, directory = self.resume_fixture()
        self.confirm_members(root, directory)

    def test_cancel_close_after_original_self_confirmations(self):
        root, directory = self.resume_fixture()
        request = self.operations(directory)[0]
        args = SimpleNamespace(await_confirmations=False)
        with contextlib.redirect_stdout(io.StringIO()):
            self.maw.cancel_workflow_v3(root, directory.name, "codex", "fixture-manager",
                                        "Cancel the disposable history contract", args)
        close = self.operations(directory)[-1]
        self.assert_history(root, directory, request, close, "cancelled")

    def test_tampered_postimages_and_wrong_stop_generation_are_rejected(self):
        root, directory = self.resume_fixture()
        request, close = self.operations(directory)
        state = self.projection.read_runtime_state(root, directory.name)
        for field in ("workflow.json", "task.json", "context/session-monitor.json"):
            damaged = copy.deepcopy(request)
            damaged["postimages"][field]["unexpected"] = True
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.history._validate_operation(damaged, damaged["op_id"] + ".json", state)
        for field, schema in (("workflow.json", "maw.workflow/5"), ("task.json", "maw.manifest/11")):
            damaged = copy.deepcopy(request)
            damaged["postimages"][field]["schema"] = schema
            damaged["writes"][field]["after"] = self.history._written_digest(damaged["postimages"][field])
            with self.subTest(schema=schema), self.assertRaises(ValueError):
                self.history._validate_operation(damaged, damaged["op_id"] + ".json", state)
        damaged = copy.deepcopy(close)
        delta = damaged["action"]["monitor_stop"]
        delta["generation"] = "sha256:" + "0" * 64
        delta["postimage"]["stop"]["generation"] = delta["generation"]
        damaged["postimages"]["context/session-monitor.json"] = copy.deepcopy(delta["postimage"])
        damaged["writes"]["context/session-monitor.json"]["after"] = self.history._written_digest(delta["postimage"])
        path = directory / "context/operations" / (damaged["op_id"] + ".json")
        self.addCleanup(path.write_bytes, path.read_bytes())
        self.maw.dump_atomic(path, damaged)
        before = inventory(root.parent)
        result = self.read(root, directory)
        self.assertEqual(before, inventory(root.parent))
        self.assertIn("operation-record-invalid", result["warnings"])
        self.assertNotIn(close["op_id"], [step["id"] for step in result["steps"]])
        self.assertIn(request["op_id"], [step["id"] for step in result["steps"]])

    def test_public_history_http_keeps_exact_binding_and_zero_runtime_writes(self):
        root, directory = self.resume_fixture()
        dashboard = importlib.import_module("dashboard")
        registry = dashboard.Registry(dashboard.registry_default_path(root))
        registry.mutate("add", str(root))
        server = dashboard.DashboardServer(("127.0.0.1", 0), dashboard.DashboardHandler, registry=registry,
            poll_seconds=5, stall_minutes=30, idle_minutes=0,
            template_path=dashboard.SCRIPTS_DIR.parent / dashboard.TEMPLATE_REL)
        worker = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        worker.start()
        self.addCleanup(worker.join, 2)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        base = "http://127.0.0.1:" + str(server.server_address[1])

        def read(task):
            url = base + "/api/visualization/history?" + urllib.parse.urlencode({"project": str(root), "task": task})
            try:
                response = urllib.request.urlopen(url, timeout=20)
            except urllib.error.HTTPError as error:
                response = error
            with response:
                return response.status, json.load(response)

        before = inventory(root.parent)
        code, response = read(directory.name)
        self.assertEqual(200, code, response)
        result = response["data"]
        self.assertEqual(directory.name, result["task"])
        self.assertEqual([op["op_id"] for op in self.operations(directory)] + ["final-observation"],
                         [step["id"] for step in result["steps"]])
        self.assertTrue(result["complete"], result["warnings"])
        self.assertEqual({}, server.visualization_channels)
        code, missing = read("different-task")
        self.assertEqual(404, code)
        self.assertEqual("task-not-found", missing["error"]["code"])
        self.assertNotIn("data", missing)
        self.assertEqual(before, inventory(root.parent))
        self.workflow.load_workflow(root, directory)

    def test_unknown_observed_contracts_are_rejected_without_writes(self):
        root, directory = self.fixture()
        for name, schema in (("task.json", "maw.manifest/11"), ("workflow.json", "maw.workflow/5")):
            path = directory / name
            original = path.read_bytes()
            value = json.loads(original)
            value["schema"] = schema
            self.maw.dump_atomic(path, value)
            before = inventory(root.parent)
            with self.subTest(schema=schema), self.assertRaises(self.history.BridgeError) as error:
                self.read(root, directory)
            self.assertEqual("invalid-input", error.exception.code)
            self.assertEqual(before, inventory(root.parent))
            path.write_bytes(original)

    def test_foreign_duplicate_projection_execution_still_invalidates_authority(self):
        root, directory = self.fixture()
        spec = importlib.util.spec_from_file_location("foreign_projection_execution", self.scripts / "maw_projection.py")
        foreign = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(foreign)
        from aiekit._source_loader import SourceLoadError
        with self.assertRaises(SourceLoadError):
            self.authority.require_module(self.projection)
        with self.assertRaises(self.maw.MawError) as error:
            self.workflow.load_workflow(root, directory)
        self.assertEqual("controlled-reentry-required-code-changed", error.exception.code)


if __name__ == "__main__":
    unittest.main()
