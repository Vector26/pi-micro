import sys

from . import CalcError, run


def main(argv):
    if len(argv) != 1:
        print("usage: python3 -m calc FILE", file=sys.stderr)
        return 2
    try:
        with open(argv[0], encoding="utf-8") as f:
            source = f.read()
    except OSError:
        print(f"error: file not found: {argv[0]}", file=sys.stderr)
        return 1
    try:
        values = run(source)
    except CalcError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    for value in values:
        print(value)
    return 0


sys.exit(main(sys.argv[1:]))
