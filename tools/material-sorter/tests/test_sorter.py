import csv
import json
import math
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from sorter.api import create_app
from sorter.dataset import load_dataset
from sorter.model import Classifier
from sorter.schema import Response

ROOT = Path(__file__).resolve().parents[1]
DIRECTORY = ROOT / "examples" / "directory.json"
CSV = ROOT / "examples" / "catalog.csv"
REQUEST = json.loads((ROOT / "examples" / "request.json").read_text(encoding="utf-8"))


def cli(module: str, *options: str | Path) -> str:
    result = subprocess.run(
        [sys.executable, "-m", f"sorter.{module}", "--csv", str(CSV), "--directory", str(DIRECTORY), *map(str, options)],
        cwd=ROOT, check=True, capture_output=True, text=True, encoding="utf-8",
    )
    return result.stdout


class SorterTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.work = Path(tmp.name)
        cls.model_path = cls.work / "model.joblib"
        cls.training = json.loads(cli("train", "--threshold", "0.4", "--output", cls.model_path))

    def test_contract_and_determinism(self):
        with TestClient(create_app(self.model_path)) as client:
            self.assertEqual(client.get("/healthz").json(), {"status": "ok"})
            readiness = client.get("/readyz").json()
            self.assertEqual(readiness["missingActiveSubclasses"], ["FIX-ANCHOR"])
            first = client.post("/v1/classify", json=REQUEST)
            self.assertEqual(first.status_code, 200)
            self.assertEqual(first.content, client.post("/v1/classify", json=REQUEST).content)
            response = Response.model_validate_json(first.content)
            self.assertEqual(response.requestId, REQUEST["requestId"])
            self.assertEqual(response.directoryVersion, REQUEST["directoryVersion"])
            self.assertEqual(response.model.model_dump(), self.training["model"])
            self.assertEqual([item.rowKey for item in response.items], [row["rowKey"] for row in REQUEST["rows"]])

        expected = [("ELEC-CABLE", "ELECTRIC"), ("VENT-FIT", "VENT"), ("FIX-SCREW", "FIXINGS")]
        trained = set(load_dataset(CSV, DIRECTORY, 42).codes)
        for item, (subclass, group) in zip(response.items[:3], expected, strict=True):
            self.assertEqual((item.status, item.subclassCode, item.classCode), ("classified", subclass, group))
            self.assertIsNone(item.reason)
            self.assertEqual({option.subclassCode for option in item.alternatives}, trained - {subclass})
            self.assertTrue(math.isclose(item.confidence + sum(option.confidence for option in item.alternatives), 1))
        guarded = [("low_confidence", "below_threshold"), ("unclassified", "not_a_material"),
                   ("unclassified", "empty_input"), ("low_confidence", "below_threshold")]
        for item, (status, reason) in zip(response.items[3:], guarded, strict=True):
            self.assertEqual((item.status, item.reason, item.confidence), (status, reason, None))
            self.assertIsNone(item.subclassCode)
            self.assertIsNone(item.classCode)
            self.assertEqual(item.alternatives, [])

    def test_version_mismatch_duplicate_and_model_failure(self):
        with TestClient(create_app(self.model_path)) as client:
            response = client.post("/v1/classify", json={**REQUEST, "directoryVersion": "demo-2"})
            self.assertEqual(response.status_code, 409)
            body = Response.model_validate_json(response.content)
            self.assertEqual(body.directoryVersion, "demo-2")
            self.assertEqual([item.rowKey for item in body.items], [row["rowKey"] for row in REQUEST["rows"]])
            self.assertTrue(all(item.reason == "model_error" and item.confidence is None for item in body.items))
            response = client.post("/v1/classify", json={**REQUEST, "rows": [REQUEST["rows"][0]] * 2})
            self.assertEqual(response.status_code, 422)
            self.assertEqual(response.json(), {"detail": "invalid_request"})
            with patch.object(Classifier, "logits", side_effect=RuntimeError("fixture")):
                with self.assertLogs("sorter.model", level="ERROR") as logs:
                    response = client.post("/v1/classify", json=REQUEST)
                self.assertNotIn("fixture", "".join(logs.output))
                self.assertEqual(response.json()["items"][0]["status"], "error")
                self.assertEqual(response.json()["items"][5]["reason"], "empty_input")

    def test_refusal_retains_distribution(self):
        model = self.work / "manual-review.joblib"
        training = json.loads(cli("train", "--output", model))
        self.assertEqual(training["calibration"]["source"], "disabled")
        with TestClient(create_app(model)) as client:
            response = client.post("/v1/classify", json=REQUEST)
        item = Response.model_validate_json(response.content).items[0]
        self.assertEqual((item.status, item.reason), ("low_confidence", "below_threshold"))
        self.assertIsNone(item.subclassCode)
        self.assertIsNone(item.classCode)
        self.assertEqual(item.confidence, item.alternatives[0].confidence)
        self.assertTrue(math.isclose(sum(option.confidence for option in item.alternatives), 1))

    def test_repeat_training(self):
        model = self.work / "repeat.joblib"
        training = json.loads(cli("train", "--threshold", "0.4", "--output", model))
        self.assertEqual(self.training["model"], training["model"])
        self.assertEqual(self.model_path.read_bytes(), model.read_bytes())

    def test_benchmark_and_candidate_export(self):
        baseline = json.loads(cli("benchmark", "--threshold", "0.4", "--repeats", "2"))
        self.assertEqual(baseline["split"], {"train": 42, "calibration": 6, "selection": 6, "test": 6})
        self.assertEqual(baseline["inactiveRowsSkipped"], 1)
        self.assertIsNotNone(baseline["test"]["macroF1"])
        self.assertIsNotNone(baseline["performance"]["latency"]["byBatchSize"]["6"]["p95Ms"])
        split_path = self.work / "split"
        cli("benchmark", "--export-split", split_path)
        manifest = json.loads((split_path / "manifest.json").read_text(encoding="utf-8"))
        with (split_path / "score.csv").open(encoding="utf-8", newline="") as source:
            rows = list(csv.DictReader(source))
        codes = manifest["subclassCodes"]
        scores = {row["rowKey"]: dict.fromkeys(codes, 1 / len(codes)) for row in rows}
        predictions = self.work / "predictions.json"
        predictions.write_text(json.dumps({"model": "uniform-fixture", "splitHash": manifest["splitHash"],
                                           "probabilities": scores}), encoding="utf-8")
        candidate = json.loads(cli("benchmark", "--predictions", predictions))
        self.assertEqual(candidate["splitHash"], baseline["splitHash"])
        self.assertEqual(candidate["test"]["calibrationAfter"]["scoredRows"], 6)
        self.assertEqual(candidate["test"]["atThreshold"]["coverage"], 0)
        self.assertIsNone(candidate["performance"]["costPer1000"])


if __name__ == "__main__":
    unittest.main()
