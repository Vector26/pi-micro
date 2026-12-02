"""Count word frequencies in a text file."""
import argparse
import re
import sys
from collections import Counter


def count_words(text, min_len=1):
    words = (w.lower() for w in re.findall(r"[A-Za-z]+", text))
    return dict(Counter(w for w in words if len(w) >= min_len))


def main(argv=None):
    parser = argparse.ArgumentParser(prog="wordfreq")
    parser.add_argument("file")
    parser.add_argument("--top", type=int)
    parser.add_argument("--min-len", type=int, default=1)
    args = parser.parse_args(argv)
    try:
        with open(args.file, encoding="utf-8") as f:
            text = f.read()
    except FileNotFoundError:
        print(f"error: file not found: {args.file}", file=sys.stderr)
        return 1
    items = sorted(count_words(text, args.min_len).items(), key=lambda kv: (-kv[1], kv[0]))
    if args.top is not None:
        items = items[: args.top]
    for word, count in items:
        print(f"{word} {count}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
