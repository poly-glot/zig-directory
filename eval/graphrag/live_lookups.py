import json
import os
import sys
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).parent
QUESTIONS = HERE / "lookup_questions.jsonl"
JUDGEMENTS = HERE / "relevance_judgements.jsonl"
RESULTS = HERE / "out" / "live_lookups.jsonl"
BASE = os.environ.get("BASE", "https://directory.junaid.guru") + "/api/v1/search"
K = 10
WORKERS = 4

if urllib.parse.urlsplit(BASE).scheme not in {"http", "https"}:
    sys.exit(f"BASE must be an http or https URL, not {BASE}")


def normalised(url: str) -> str:
    return url.lower().replace("https://", "http://").rstrip("/")


def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.open() if line.strip()]


def top_results(question: dict) -> dict:
    url = f"{BASE}?q={urllib.parse.quote(question['query'])}&limit={K}"
    with urllib.request.urlopen(url, timeout=30) as response:
        links = json.load(response)["links"][:K]

    results = [
        {
            "url": link["url"],
            "title": link["title"],
            "description": link["description"],
            "category": link["categoryPath"],
        }
        for link in links
    ]
    return {**question, "results": results}


def fetch() -> None:
    questions = read_jsonl(QUESTIONS)
    with ThreadPoolExecutor(WORKERS) as pool:
        answered = list(pool.map(top_results, questions))

    RESULTS.parent.mkdir(exist_ok=True)
    with RESULTS.open("w") as out:
        for row in answered:
            out.write(json.dumps(row, ensure_ascii=False) + "\n")
    print(f"wrote {len(answered)} questions to {RESULTS}")


def score() -> None:
    rows = read_jsonl(RESULTS)
    judgements = read_jsonl(JUDGEMENTS)
    verdicts = {(j["qid"], normalised(j["url"])): j["relevant"] for j in judgements}

    found = answered = relevant_total = judged_total = unjudged = 0
    for row in rows:
        gold = normalised(row["gold_url"])
        urls = [normalised(r["url"]) for r in row["results"]]
        labels = [
            True if url == gold else verdicts.get((row["qid"], url)) for url in urls
        ]

        found += gold in urls
        answered += any(label is True for label in labels)
        relevant_total += sum(label is True for label in labels)
        judged_total += sum(label is not None for label in labels)
        unjudged += sum(label is None for label in labels)

    n = len(rows)
    print(f"questions {n}, results judged {judged_total}, unjudged {unjudged}")
    print(f"expected link in top {K}:      {found / n:.3f}")
    print(f"answered in top {K}:           {answered / n:.3f}")
    print(f"relevant results per top {K}:  {relevant_total / n:.2f}")


COMMANDS = {"fetch": fetch, "score": score}

if __name__ == "__main__":
    COMMANDS[sys.argv[1] if len(sys.argv) > 1 else "score"]()
