"""Record public rate coverage or availability without changing production."""
import argparse
from datetime import UTC, datetime
import json
from pathlib import Path
import time
from urllib.request import Request, urlopen

BASE = "https://nerkhbaan.ir"
PATHS = {
    "ready": "/api/health/ready",
    "prices": "/api/prices",
    "references": "/api/prices/references?timeframe=24h",
}


def get_body(path: str, limit: int, timeout: int = 20) -> bytes:
    request = Request(BASE + path, headers={"Cache-Control": "no-cache"})
    with urlopen(request, timeout=timeout) as response:
        if response.status != 200:
            raise ValueError("Expected HTTP 200")
        body = response.read(limit + 1)
    if len(body) > limit:
        raise ValueError("Public response exceeds probe limit")
    return body


def get_json(path: str, timeout: int = 20) -> dict:
    body = get_body(path, 2_000_000, timeout)
    result = json.loads(body)
    if not isinstance(result, dict):
        raise ValueError("Expected a response object")
    return result


def sample_availability() -> dict:
    record = {"checked_at": datetime.now(UTC).isoformat(), "errors": {}}
    try:
        page = get_body("/", 200_000, timeout=8)
        if b'id="root"' not in page or b"Nerkhbaan" not in page:
            raise ValueError("Expected Nerkhbaan page shell")
    except (OSError, ValueError) as exc:
        record["errors"]["page"] = type(exc).__name__
    try:
        ready = get_json(PATHS["ready"], timeout=8)
        if ready.get("ready") is not True:
            raise ValueError("API is not ready")
    except (OSError, ValueError) as exc:
        record["errors"]["ready"] = type(exc).__name__
    record["available"] = not record["errors"]
    return record


def sample() -> dict:
    record = {"checked_at": datetime.now(UTC).isoformat(), "errors": {}}
    for label, path in PATHS.items():
        try:
            data = get_json(path)
            if label == "ready":
                record[label] = {key: data.get(key) for key in
                                 ("ready", "release_version", "pricing_refresh", "migration_version")}
            elif label == "prices":
                record[label] = {
                    "refreshed_at": data["refreshed_at"],
                    "rights_revision": data["rights_revision"],
                    "assets": [
                        {key: asset.get(key) for key in
                         ("asset", "price_usd", "price_toman", "usd_status", "toman_status",
                          "usd_observed_at", "toman_observed_at", "source_usd", "source_toman")}
                        for asset in data["assets"]
                    ],
                }
            else:
                record[label] = [
                    {"instrument": item["current"]["instrument_id"], "status": item["status"],
                     "price": item["current"].get("price"), "as_of": item["current"].get("observed_at"),
                     "age_seconds": item["current"].get("age_seconds"), "history": item["history_status"]}
                    for item in data["references"]
                ]
        except (OSError, AttributeError, TypeError, ValueError, KeyError) as exc:
            record["errors"][label] = type(exc).__name__
    return record


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--availability-only", action="store_true")
    parser.add_argument("--samples", type=int)
    parser.add_argument("--interval-seconds", type=int)
    args = parser.parse_args()
    default_samples, minimum_interval, maximum_samples = (43_201, 60, 43_201) if args.availability_only else (97, 300, 289)
    samples = args.samples if args.samples is not None else default_samples
    interval = args.interval_seconds if args.interval_seconds is not None else (60 if args.availability_only else 900)
    if not 1 <= samples <= maximum_samples or not minimum_interval <= interval <= 3600:
        parser.error(f"Use 1–{maximum_samples} samples at intervals of {minimum_interval}–3600 seconds")

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("x", encoding="utf-8") as stream:
        next_at = time.monotonic()
        for index in range(samples):
            if index:
                time.sleep(max(0, next_at - time.monotonic()))
            row = sample_availability() if args.availability_only else sample()
            row.update(sample=index + 1, planned_samples=samples)
            stream.write(json.dumps(row, ensure_ascii=False) + "\n")
            stream.flush()
            next_at = max(next_at + interval, time.monotonic())


if __name__ == "__main__":
    main()
