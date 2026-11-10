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

    def test_optional_listener_schema_compatibility_and_unknown(self):
        from scripts import maw_projection as projection
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp).resolve();relative='manager-1/context/listener-state.json'
            path=root/relative;path.parent.mkdir(parents=True)
            for schema in ('maw.listener-state/1','maw.listener-state/2','maw.listener-state/999'):
                path.write_text(json.dumps({'schema':schema,'updated_at':'2026-11-10T00:00:00Z'}))
                value,reason,token=projection.optional_listener_observation(root,relative)
                self.assertIn('sha256',token)
                if schema.endswith('/999'):
                    self.assertIsNone(value);self.assertEqual('unknown-schema',reason)
                else:self.assertIsNone(reason);self.assertEqual(schema,value['schema'])

    def test_optional_listener_link_and_corruption_are_stable_sanitized_tokens(self):
        from scripts import maw_projection as projection
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp).resolve();relative='manager-1/context/listener-state.json'
            path=root/relative;path.parent.mkdir(parents=True)
            secret=root/'private-target.json';secret.write_bytes(b'private content must never be read')
            path.symlink_to(secret)
            first=projection.optional_listener_observation(root,relative)
            self.assertEqual((None,'unsafe-file-type'),first[:2])
            self.assertEqual(first,projection.optional_listener_observation(root,relative))
            self.assertNotIn('private',json.dumps(first));self.assertNotIn(str(secret),json.dumps(first))
            path.unlink();path.write_bytes(b'{broken')
            self.assertEqual('corrupt',projection.optional_listener_observation(root,relative)[1])
            path.unlink();path.parent.rmdir();path.parent.symlink_to(root)
            self.assertEqual('unsafe-file-type',projection.optional_listener_observation(root,relative)[1])
