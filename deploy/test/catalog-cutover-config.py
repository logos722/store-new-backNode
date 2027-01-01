import importlib.util
import json
import pathlib
import tempfile
import unittest

HELPER = pathlib.Path(__file__).resolve().parents[1] / "checks/catalog-cutover-config.py"
spec = importlib.util.spec_from_file_location("cutover_config", HELPER)
config = importlib.util.module_from_spec(spec)
spec.loader.exec_module(config)


class CutoverConfiguration(unittest.TestCase):
    def test_render_preserves_secrets_and_replaces_duplicate_target_keys(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target = [pathlib.Path(directory) / name for name in ("old.env", "new.env")]
            source.write_text('# comment\nJWT_SECRET="private$literal"\nIMPORT_WORKER_ENABLED=true\nexport IMPORT_WORKER_ENABLED=true\n')
            config.render(source, target)
            text = target.read_text()
            self.assertIn('JWT_SECRET="private$literal"', text)
            self.assertEqual(text.count("IMPORT_WORKER_ENABLED="), 1)
            self.assertIn("IMPORT_WORKER_ENABLED=false", text)
            with self.assertRaises(FileExistsError):
                config.render(source, target)

    def test_verify_rejects_unrelated_environment_or_network_changes(self):
        with tempfile.TemporaryDirectory() as directory:
            old_path, new_path = [pathlib.Path(directory) / name for name in ("old.json", "new.json")]
            old = {"services": {"backend": {"environment": {"JWT_SECRET": "private"}, "ports": ["127.0.0.1:5000:5000"]}}}
            new = json.loads(json.dumps(old))
            new["services"]["backend"]["environment"].update(config.VALUES)
            old_path.write_text(json.dumps(old)); new_path.write_text(json.dumps(new))
            config.verify(old_path, new_path)
            for change in ("secret", "port", "worker"):
                changed = json.loads(json.dumps(new))
                if change == "secret":
                    changed["services"]["backend"]["environment"]["JWT_SECRET"] = "different"
                elif change == "port":
                    changed["services"]["backend"]["ports"] = ["5000:5000"]
                else:
                    changed["services"]["backend"]["environment"]["IMPORT_WORKER_ENABLED"] = "true"
                new_path.write_text(json.dumps(changed))
                with self.assertRaises(AssertionError):
                    config.verify(old_path, new_path)

    def test_program_keeps_plan_as_data_and_refuses_evidence_overwrite(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            (root / "attempt").mkdir()
            (root / "plan.json").write_text(json.dumps({"name": 'PRIVATE_PLAN\";process.exit(99);//'}))
            (root / "catalog-cutover-runner.cjs").write_text("// reviewed code\n")
            target = root / "attempt/apply.cjs"
            config.program(root, target)
            self.assertNotIn("PRIVATE_PLAN", target.read_text())
            self.assertIn("Buffer.from", target.read_text())
            with self.assertRaises(FileExistsError):
                config.program(root, target)


if __name__ == "__main__":
    unittest.main()
