"""Write the fixed worker fixture's start record and task-specific output."""

import json
from pathlib import Path
import sys


if __name__ == "__main__":
    task, = sys.argv[1:]
    with Path("starts").open("a", encoding="utf-8") as starts:
        print(task, file=starts)
    with Path(f"{task}.json").open("x", encoding="utf-8") as report:
        json.dump({"task": task, "capability": "project.test"}, report)
