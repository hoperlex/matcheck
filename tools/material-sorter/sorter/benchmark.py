import argparse
import csv
import json
import sys
from dataclasses import asdict
from pathlib import Path
from time import perf_counter
from typing import Annotated

import numpy as np
from pydantic import Field
from threadpoolctl import threadpool_limits

from .dataset import Dataset, load_dataset
from .input_text import resolve_row
from .metrics import evaluate
from .model import MODEL_ID, Artifact, calibrate, classify_rows
from .probabilities import Scores
from .schema import Identifier, Probability, Row, StrictModel
from .train import data_arguments, train_artifact, validate_policy


class Cost(StrictModel):
    amount: Annotated[float, Field(ge=0, allow_inf_nan=False)]
    currency: Annotated[str, Field(pattern=r"^[A-Z]{3}$")]
    basis: str


class BatchTiming(StrictModel):
    rows: Annotated[int, Field(ge=1, le=500)]
    ms: Annotated[float, Field(gt=0, allow_inf_nan=False)]


class Candidate(StrictModel):
    model: Identifier
    splitHash: str
    probabilities: dict[str, dict[str, Probability] | None]
    batchTimings: list[BatchTiming] = Field(default_factory=list)
    costPer1000: Cost | None = None
    trainingSeconds: Annotated[float, Field(ge=0, allow_inf_nan=False)] | None = None
    peakRssMiB: Annotated[float, Field(ge=0, allow_inf_nan=False)] | None = None


def dump_json(path: Path, data: object) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")


def export_split(dataset: Dataset, output: Path) -> None:
    output.mkdir(parents=True, exist_ok=True)
    with (output / "train.csv").open("w", encoding="utf-8", newline="") as destination:
        writer = csv.writer(destination)
        writer.writerow(["name", "subclassCode"])
        writer.writerows((example.name, example.code) for example in dataset.train)
    with (output / "score.csv").open("w", encoding="utf-8", newline="") as destination:
        writer = csv.writer(destination)
        writer.writerow(["rowKey", "name"])
        writer.writerows((example.key, example.name) for example in dataset.holdout)
    dump_json(output / "manifest.json", {"splitHash": dataset.split_hash,
                                         "directoryVersion": dataset.directory.version, "subclassCodes": dataset.codes})


def candidate_logits(dataset: Dataset, candidate: Candidate) -> dict[str, Scores]:
    if candidate.splitHash != dataset.split_hash:
        raise ValueError("splitHash кандидата отличается от текущего разбиения")
    if candidate.probabilities.keys() != {example.key for example in dataset.holdout}:
        raise ValueError("Нужны результаты ровно по всем rowKey из score.csv")
    codes = dataset.codes
    result = {}
    for part, examples in dataset.holdouts.items():
        logits = np.full((len(examples), len(codes)), np.nan)
        for index, example in enumerate(examples):
            distribution = candidate.probabilities[example.key]
            if distribution is None:
                continue
            if distribution.keys() != set(codes):
                raise ValueError("Распределение должно содержать все и только коды из manifest.json")
            values = np.array([distribution[code] for code in codes])
            if not np.isclose(values.sum(), 1.0, atol=1e-6, rtol=0):
                raise ValueError("Сумма вероятностей должна быть равна 1")
            if resolve_row(Row(rowKey=example.key, name=example.name))[0] is not None:
                logits[index] = np.log(np.maximum(values, np.finfo(float).tiny))
        result[part] = logits
    return result


def measure(dataset: Dataset, artifact: Artifact, batch_size: int, repeats: int) -> list[BatchTiming]:
    rows = [Row(rowKey=example.key, name=example.name) for example in dataset.holdouts["test"]]
    if not rows:
        return []
    batches = [rows[offset:offset + batch_size] for offset in range(0, len(rows), batch_size)]
    timings = []
    with threadpool_limits(limits=1):
        classify_rows(artifact, batches[0])
        for _ in range(repeats):
            for batch in batches:
                started = perf_counter()
                classify_rows(artifact, batch)
                timings.append(BatchTiming(rows=len(batch), ms=(perf_counter() - started) * 1000))
    return timings


def latency(timings: list[BatchTiming]) -> dict | None:
    if not timings:
        return None
    groups = {}
    for batch_size in sorted({sample.rows for sample in timings}):
        values = [sample.ms for sample in timings if sample.rows == batch_size]
        groups[str(batch_size)] = {"samples": len(values), "p50Ms": float(np.percentile(values, 50)),
                                   "p95Ms": float(np.percentile(values, 95)), "p99Ms": float(np.percentile(values, 99))}
    return {"byBatchSize": groups, "meanMsPerRow": sum(sample.ms for sample in timings) / sum(s.rows for s in timings)}


def peak_rss() -> float | None:
    try:
        import resource
    except ImportError:
        return None
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return peak / (1024 ** 2 if sys.platform == "darwin" else 1024)


def main() -> None:
    parser = argparse.ArgumentParser(description="Сравнение классификаторов на неизменных выборках")
    data_arguments(parser)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--export-split", type=Path)
    mode.add_argument("--predictions", type=Path)
    parser.add_argument("--report", type=Path)
    parser.add_argument("--batch-size", type=int, default=50)
    parser.add_argument("--repeats", type=int, default=10)
    args = parser.parse_args()
    validate_policy(parser, args)
    if not 1 <= args.batch_size <= 500 or args.repeats < 1:
        parser.error("Размер пакета должен быть в [1, 500], число повторов ≥ 1")
    try:
        dataset = load_dataset(args.csv, args.directory, args.seed)
        if args.export_split:
            export_split(dataset, args.export_split)
            return
        if args.predictions:
            candidate = Candidate.model_validate_json(args.predictions.read_bytes())
            logits = candidate_logits(dataset, candidate)
            policy = calibrate(dataset, logits, args.target_accuracy, args.min_accepted, args.threshold)
            cost = candidate.costPer1000.model_dump() if candidate.costPer1000 else None
            performance = {"trainingSeconds": candidate.trainingSeconds, "peakRssMiB": candidate.peakRssMiB,
                           "latency": latency(candidate.batchTimings), "costPer1000": cost,
                           "measurementScope": "candidate_supplied"}
            model_id = candidate.model
        else:
            started = perf_counter()
            artifact, logits = train_artifact(dataset, args.target_accuracy, args.min_accepted, args.threshold,
                                             include_test=True)
            elapsed = perf_counter() - started
            policy = artifact.calibration
            timings = measure(dataset, artifact, args.batch_size, args.repeats)
            performance = {"trainingSeconds": elapsed, "peakRssMiB": peak_rss(), "latency": latency(timings),
                           "costPer1000": {"amount": 0, "currency": "KZT", "basis": "Только плата за API на своём CPU"},
                           "measurementScope": "warm_in_process_one_thread"}
            model_id = MODEL_ID
        report = {"model": model_id, "directoryVersion": dataset.directory.version, "splitHash": dataset.split_hash,
                  "seed": args.seed, "calibration": asdict(policy), "performance": performance,
                  **evaluate(dataset, logits["test"], policy)}
        if args.report:
            args.report.parent.mkdir(parents=True, exist_ok=True)
            dump_json(args.report, report)
        else:
            print(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False))
    except (ValueError, OSError, csv.Error) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
