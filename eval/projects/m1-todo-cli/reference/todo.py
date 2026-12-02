"""A tiny todo list stored as JSON (path from $TODO_FILE, default todo.json)."""
import argparse
import json
import os
import sys

PRIORITIES = ["high", "medium", "low"]


class CorruptFile(Exception):
    pass


def store_path():
    return os.environ.get("TODO_FILE", "todo.json")


def load():
    path = store_path()
    if not os.path.exists(path):
        return {"next_id": 1, "tasks": []}
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (ValueError, OSError):
        raise CorruptFile from None
    if not isinstance(data, dict) or not isinstance(data.get("tasks"), list) or not isinstance(data.get("next_id"), int):
        raise CorruptFile
    return data


def save(data):
    with open(store_path(), "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)


def main(argv=None):
    parser = argparse.ArgumentParser(prog="todo")
    sub = parser.add_subparsers(dest="cmd", required=True)
    add = sub.add_parser("add")
    add.add_argument("text")
    add.add_argument("--priority", choices=PRIORITIES, default="medium")
    lst = sub.add_parser("list")
    lst.add_argument("--all", action="store_true")
    for name in ("done", "remove"):
        sub.add_parser(name).add_argument("id", type=int)
    args = parser.parse_args(argv)

    try:
        data = load()
    except CorruptFile:
        print("error: corrupt todo file", file=sys.stderr)
        return 3

    if args.cmd == "add":
        n = data["next_id"]
        data["next_id"] += 1
        data["tasks"].append({"id": n, "text": args.text, "priority": args.priority, "done": False})
        save(data)
        print(f"added {n}")
        return 0

    if args.cmd == "list":
        tasks = [t for t in data["tasks"] if args.all or not t["done"]]
        if not tasks:
            print("no tasks")
            return 0
        for t in sorted(tasks, key=lambda t: (PRIORITIES.index(t["priority"]), t["id"])):
            print(f"{t['id']} [{'x' if t['done'] else ' '}] {t['text']} ({t['priority']})")
        return 0

    task = next((t for t in data["tasks"] if t["id"] == args.id), None)
    if task is None:
        print(f"error: no task {args.id}", file=sys.stderr)
        return 2
    if args.cmd == "done":
        task["done"] = True
        print(f"done {args.id}")
    else:
        data["tasks"].remove(task)
        print(f"removed {args.id}")
    save(data)
    return 0


if __name__ == "__main__":
    sys.exit(main())
