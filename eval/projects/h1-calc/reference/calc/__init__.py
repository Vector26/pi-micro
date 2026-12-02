"""calc: a tiny expression language (tokenizer, recursive-descent parser, tree-walking evaluator)."""
import math
import sys

__all__ = ["CalcError", "run"]

MAX_DEPTH = 200
KEYWORDS = {"let", "def", "if", "then", "else"}
TWO_CHAR = {"**", "//", "==", "!=", "<=", ">="}
ONE_CHAR = set("+-*/%<>()=,")
COMPARISONS = {"==", "!=", "<", "<=", ">", ">="}


class CalcError(Exception):
    pass


def tokenize(src):
    toks, i, n = [], 0, len(src)
    while i < n:
        c = src[i]
        if c == "#":
            while i < n and src[i] != "\n":
                i += 1
        elif c in "\n;":
            toks.append(("sep", c))
            i += 1
        elif c in " \t\r":
            i += 1
        elif c.isdigit() or (c == "." and i + 1 < n and src[i + 1].isdigit()):
            j = i
            while j < n and src[j].isdigit():
                j += 1
            if j < n and src[j] == ".":
                j += 1
                while j < n and src[j].isdigit():
                    j += 1
                toks.append(("num", float(src[i:j])))
            else:
                toks.append(("num", int(src[i:j])))
            i = j
        elif c.isalpha() or c == "_":
            j = i
            while j < n and (src[j].isalnum() or src[j] == "_"):
                j += 1
            word = src[i:j]
            toks.append(("kw" if word in KEYWORDS else "name", word))
            i = j
        elif src[i : i + 2] in TWO_CHAR:
            toks.append(("op", src[i : i + 2]))
            i += 2
        elif c in ONE_CHAR:
            toks.append(("op", c))
            i += 1
        else:
            raise CalcError(f"syntax error: unexpected character {c!r}")
    toks.append(("eof", None))
    return toks


class Parser:
    def __init__(self, toks):
        self.toks = toks
        self.i = 0

    def peek(self):
        return self.toks[self.i]

    def take(self):
        tok = self.toks[self.i]
        self.i += 1
        return tok

    def accept(self, kind, value=None):
        k, v = self.peek()
        if k == kind and (value is None or v == value):
            self.i += 1
            return True
        return False

    def expect(self, kind, value=None):
        k, v = self.peek()
        if k == kind and (value is None or v == value):
            self.i += 1
            return v
        got = "end of input" if k == "eof" else repr(v)
        raise CalcError(f"syntax error: expected {value or kind}, got {got}")

    def program(self):
        stmts = []
        while True:
            while self.accept("sep"):
                pass
            if self.peek()[0] == "eof":
                return stmts
            stmts.append(self.statement())
            if self.peek()[0] not in ("sep", "eof"):
                raise CalcError(f"syntax error: unexpected {self.peek()[1]!r}")

    def statement(self):
        if self.accept("kw", "let"):
            name = self.expect("name")
            self.expect("op", "=")
            return ("let", name, self.expr())
        if self.accept("kw", "def"):
            name = self.expect("name")
            self.expect("op", "(")
            params = []
            if not self.accept("op", ")"):
                params.append(self.expect("name"))
                while self.accept("op", ","):
                    params.append(self.expect("name"))
                self.expect("op", ")")
            if len(set(params)) != len(params):
                raise CalcError("syntax error: duplicate parameter")
            self.expect("op", "=")
            return ("def", name, params, self.expr())
        return ("expr", self.expr())

    def expr(self):
        if self.accept("kw", "if"):
            cond = self.expr()
            self.expect("kw", "then")
            yes = self.expr()
            self.expect("kw", "else")
            return ("if", cond, yes, self.expr())
        return self.comparison()

    def comparison(self):
        left = self.additive()
        k, v = self.peek()
        if k == "op" and v in COMPARISONS:
            self.i += 1
            left = ("bin", v, left, self.additive())
            k, v = self.peek()
            if k == "op" and v in COMPARISONS:
                raise CalcError("syntax error: comparisons do not chain")
        return left

    def additive(self):
        left = self.term()
        while self.peek()[0] == "op" and self.peek()[1] in ("+", "-"):
            op = self.take()[1]
            left = ("bin", op, left, self.term())
        return left

    def term(self):
        left = self.unary()
        while self.peek()[0] == "op" and self.peek()[1] in ("*", "/", "//", "%"):
            op = self.take()[1]
            left = ("bin", op, left, self.unary())
        return left

    def unary(self):
        if self.accept("op", "-"):
            return ("neg", self.unary())
        if self.accept("op", "+"):
            return ("pos", self.unary())
        return self.power()

    def power(self):
        base = self.primary()
        if self.accept("op", "**"):
            return ("bin", "**", base, self.unary())
        return base

    def primary(self):
        k, v = self.take()
        if k == "num":
            return ("num", v)
        if k == "name":
            if self.accept("op", "("):
                args = []
                if not self.accept("op", ")"):
                    args.append(self.expr())
                    while self.accept("op", ","):
                        args.append(self.expr())
                    self.expect("op", ")")
                return ("call", v, args)
            return ("var", v)
        if k == "op" and v == "(":
            inner = self.expr()
            self.expect("op", ")")
            return inner
        got = "end of input" if k == "eof" else repr(v)
        raise CalcError(f"syntax error: unexpected {got}")


def _sqrt(x):
    if x < 0:
        raise CalcError("math error: sqrt of a negative number")
    return math.sqrt(x)


BUILTINS = {"abs": (1, abs), "sqrt": (1, _sqrt), "min": (None, min), "max": (None, max)}


def binop(op, a, b):
    if op in ("/", "//", "%") and b == 0:
        raise CalcError("division by zero")
    try:
        if op == "+":
            return a + b
        if op == "-":
            return a - b
        if op == "*":
            return a * b
        if op == "/":
            return a / b
        if op == "//":
            return a // b
        if op == "%":
            return a % b
        if op == "**":
            result = a**b
            if isinstance(result, complex):
                raise CalcError("math error: complex result")
            return result
        return int({"==": a == b, "!=": a != b, "<": a < b, "<=": a <= b, ">": a > b, ">=": a >= b}[op])
    except ZeroDivisionError:
        raise CalcError("division by zero") from None
    except OverflowError:
        raise CalcError("math error: overflow") from None


class Interpreter:
    def __init__(self):
        self.globals = {}
        self.funcs = {}
        self.depth = 0

    def eval(self, node, env):
        kind = node[0]
        if kind == "num":
            return node[1]
        if kind == "var":
            name = node[1]
            if name in env:
                return env[name]
            if name in self.globals:
                return self.globals[name]
            raise CalcError(f"undefined name: {name}")
        if kind == "neg":
            return -self.eval(node[1], env)
        if kind == "pos":
            return +self.eval(node[1], env)
        if kind == "if":
            return self.eval(node[2] if self.eval(node[1], env) != 0 else node[3], env)
        if kind == "bin":
            return binop(node[1], self.eval(node[2], env), self.eval(node[3], env))
        if kind == "call":
            return self.call(node[1], node[2], env)
        raise AssertionError(kind)

    def call(self, name, arg_nodes, env):
        if name in self.funcs:
            params, body = self.funcs[name]
            if len(arg_nodes) != len(params):
                raise CalcError(f"{name} expects {len(params)} arguments, got {len(arg_nodes)}")
            args = [self.eval(a, env) for a in arg_nodes]
            if self.depth >= MAX_DEPTH:
                raise CalcError("recursion limit exceeded")
            self.depth += 1
            try:
                return self.eval(body, dict(zip(params, args)))
            finally:
                self.depth -= 1
        if name in BUILTINS:
            arity, fn = BUILTINS[name]
            if arity is not None and len(arg_nodes) != arity:
                raise CalcError(f"{name} expects {arity} arguments, got {len(arg_nodes)}")
            if arity is None and not arg_nodes:
                raise CalcError(f"{name} expects at least 1 arguments, got 0")
            return fn(*[self.eval(a, env) for a in arg_nodes])
        raise CalcError(f"undefined name: {name}")


def run(source):
    stmts = Parser(tokenize(source)).program()
    interp = Interpreter()
    old_limit = sys.getrecursionlimit()
    sys.setrecursionlimit(max(old_limit, 20000))
    try:
        values = []
        for stmt in stmts:
            if stmt[0] == "let":
                interp.globals[stmt[1]] = interp.eval(stmt[2], {})
            elif stmt[0] == "def":
                interp.funcs[stmt[1]] = (stmt[2], stmt[3])
            else:
                values.append(interp.eval(stmt[1], {}))
        return values
    finally:
        sys.setrecursionlimit(old_limit)
