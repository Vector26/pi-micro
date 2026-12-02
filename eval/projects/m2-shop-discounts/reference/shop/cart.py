from decimal import ROUND_HALF_UP, Decimal

from .catalog import price_of

CODES = ("SAVE10", "BULK", "FREESHIP")
MAX_CODES = 2


class Cart:
    def __init__(self):
        self._items = {}
        self._codes = []

    def add(self, sku, qty=1):
        if qty <= 0:
            raise ValueError("qty must be positive")
        price_of(sku)  # unknown sku -> KeyError
        self._items[sku] = self._items.get(sku, 0) + qty

    def remove(self, sku, qty=None):
        if sku not in self._items:
            raise KeyError(f"not in cart: {sku}")
        if qty is None or qty >= self._items[sku]:
            del self._items[sku]
        else:
            self._items[sku] -= qty

    def lines(self):
        """[(sku, qty, line_total)] sorted by sku."""
        return [(sku, qty, price_of(sku) * qty) for sku, qty in sorted(self._items.items())]

    def subtotal(self):
        return sum((total for _, _, total in self.lines()), Decimal("0"))

    def apply_code(self, code):
        normalized = str(code).upper()
        if normalized not in CODES:
            raise ValueError(f"unknown code: {code}")
        if normalized in self._codes:
            return
        if len(self._codes) >= MAX_CODES:
            raise ValueError("too many codes")
        self._codes.append(normalized)

    def discount(self):
        bulk = Decimal("0")
        if "BULK" in self._codes:
            bulk = sum((total * Decimal("0.15") for _, qty, total in self.lines() if qty >= 10), Decimal("0"))
        save = (self.subtotal() - bulk) * Decimal("0.10") if "SAVE10" in self._codes else Decimal("0")
        return bulk + save

    def shipping(self):
        if not self._items or "FREESHIP" in self._codes:
            return Decimal("0")
        return Decimal("4.99") if self.subtotal() - self.discount() < Decimal("50") else Decimal("0")

    def checkout_total(self):
        total = self.subtotal() - self.discount() + self.shipping()
        return total.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
