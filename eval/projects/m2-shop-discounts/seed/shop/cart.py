from decimal import Decimal

from .catalog import price_of


class Cart:
    def __init__(self):
        self._items = {}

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
