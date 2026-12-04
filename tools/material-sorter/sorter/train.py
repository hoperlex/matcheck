import argparse
import csv
import json
from dataclasses import asdict
from pathlib import Path

from threadpoolctl import threadpool_limits

from .dataset import HOLDOUTS, Dataset, load_dataset
from .model import MODEL_FORMAT, Artifact, calibrate, fit_classifier, runtime_signature, save_artifact, score_examples
from .probabilities import Scores


def data_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--csv", type=Path, required=True)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--target-accuracy", type=float, default=0.95)
    parser.add_argument("--min-accepted", type=int, default=30)
    parser.add_argument("--threshold", type=float)


def validate_policy(parser: argparse.ArgumentParser, args: argparse.Namespace) -> None:
    if not 0 < args.target_accuracy <= 1 or args.min_accepted < 1:
        parser.error("Точность должна быть в (0, 1], минимальное покрытие задано числом строк ≥ 1")
    if args.threshold is not None and not 0 <= args.threshold <= 1:
        parser.error("Порог должен быть в [0, 1]")


def train_artifact(
    dataset: Dataset, target: float, minimum: int, manual: float | None, *, include_test: bool = False,
) -> tuple[Artifact, dict[str, Scores]]:
    with threadpool_limits(limits=1):
        classifier = fit_classifier(dataset)
        logits = {
            part: score_examples(dataset.holdouts[part], classifier.logits, len(classifier.codes))
            for part in HOLDOUTS if include_test or part != "test"
        }
        policy = calibrate(dataset, logits, target, minimum, manual)
    artifact = Artifact(MODEL_FORMAT, runtime_signature(), dataset.directory.version,
                        dict(sorted(dataset.directory.parents.items())), dataset.split_hash, classifier, policy)
    return artifact, logits


def main() -> None:
    parser = argparse.ArgumentParser(description="Обучение локального классификатора MatCheck")
    data_arguments(parser)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    validate_policy(parser, args)
    try:
        dataset = load_dataset(args.csv, args.directory, args.seed)
        artifact, _ = train_artifact(dataset, args.target_accuracy, args.min_accepted, args.threshold)
        model = save_artifact(artifact, args.output)
    except (ValueError, OSError, csv.Error) as exc:
        parser.error(str(exc))
    print(json.dumps({"model": model.model_dump(), "directoryVersion": artifact.directory_version,
                      "splitHash": artifact.split_hash, "trainingRows": len(dataset.train),
                      "missingActiveSubclasses": sorted(artifact.parents.keys() - set(dataset.codes)),
                      "calibration": asdict(artifact.calibration)}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
