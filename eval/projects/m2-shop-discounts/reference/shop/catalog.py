from decimal import Decimal

CATALOG = {
    "apple": ("Apple", Decimal("0.50")),
    "bread": ("Bread", Decimal("2.25")),
    "cheese": ("Cheese", Decimal("7.80")),
    "coffee": ("Coffee beans", Decimal("12.00")),
    "milk": ("Milk", Decimal("1.15")),
}


def price_of(sku):
    try:
        return CATALOG[sku][1]
    except KeyError:
        raise KeyError(f"unknown sku: {sku}") from None
