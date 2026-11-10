"""Typed journal admission keeps unrelated readers at their old cap."""
import json
from pathlib import Path
import tempfile
import unittest
from scripts import maw_history as history

class RuntimeCapacityTests(unittest.TestCase):
    def test_legal_operation_above_two_mb_and_unrelated_reader_refusal(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp).resolve()
            path=root/history.projection.RUNTIME_REL/'fixture/context/operations/op-000001-large.json'
            path.parent.mkdir(parents=True)
            raw=json.dumps({'padding':'x'*2_100_000}).encode();path.write_bytes(raw)
            value,issue,digest=history._read_history_input(path)
            self.assertIsNone(issue);self.assertEqual(2_100_000,len(value['padding']));self.assertIsNotNone(digest)
            other=root/'ordinary.json';other.write_bytes(raw)
            with self.assertRaises(history.BridgeError):history._read_history_input(other)
            path.unlink();path.symlink_to(other)
            with self.assertRaises(history.BridgeError):history._read_history_input(path)
    def test_hot_listener_uses_one_mib_in_standalone_reader(self):
        from scripts import maw_projection as projection
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp).resolve()/projection.RUNTIME_REL/'fixture/manager-1/context/listener-state.json'
            path.parent.mkdir(parents=True);path.write_bytes(b'x'*1_180_000)
            value,reason=projection.read_json_capped(path)
            self.assertIsNone(value);self.assertEqual('input-too-large',reason)
