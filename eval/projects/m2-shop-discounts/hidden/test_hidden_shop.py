"""Hidden grader: the original tests (copied, so edits to tests/ do not count) plus the new behaviour."""
import sys
from decimal import Decimal
from pathlib import Path

import pytest

WS = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(WS))

from shop import Cart  # noqa: E402

# ---- original tests, unchanged
def test_empty_cart():
    cart = Cart()
    assert cart.lines() == []
    assert cart.subtotal() == Decimal("0")


def test_add_and_subtotal():
    cart = Cart()
    cart.add("apple", 4)
    cart.add("bread")
    assert cart.subtotal() == Decimal("4.25")


def test_add_accumulates():
    cart = Cart()
    cart.add("milk")
    cart.add("milk", 2)
    assert cart.lines() == [("milk", 3, Decimal("3.45"))]


def test_remove_partial_and_all():
    cart = Cart()
    cart.add("cheese", 3)
    cart.remove("cheese", 1)
    assert cart.lines() == [("cheese", 2, Decimal("15.60"))]
    cart.remove("cheese")
    assert cart.lines() == []


def test_remove_missing():
    with pytest.raises(KeyError):
        Cart().remove("apple")


def test_unknown_sku():
    with pytest.raises(KeyError):
        Cart().add("caviar")


def test_bad_quantity():
    with pytest.raises(ValueError):
        Cart().add("apple", 0)


# ---- new behaviour
def cart(**items):
    c = Cart()
    for sku, qty in items.items():
        c.add(sku, qty)
    return c


def test_unknown_code_message():
    with pytest.raises(ValueError, match=r"^unknown code: nope$"):
        Cart().apply_code("nope")


def test_codes_case_insensitive():
    c = cart(bread=2, cheese=1)
    c.apply_code("save10")
    assert c.discount() == Decimal("1.23")


def test_duplicate_code_is_ignored_and_limit_is_two():
    c = cart(apple=1)
    c.apply_code("SAVE10")
    c.apply_code("Save10")
    c.apply_code("BULK")
    c.apply_code("bulk")
    with pytest.raises(ValueError, match=r"^too many codes$"):
        c.apply_code("FREESHIP")


def test_no_codes_no_discount():
    assert cart(coffee=3).discount() == Decimal("0")


def test_bulk_only_big_lines():
    c = cart(apple=10, bread=1)
    c.apply_code("BULK")
    assert c.discount() == Decimal("0.75")


def test_bulk_threshold_is_ten():
    c = cart(apple=9)
    c.apply_code("BULK")
    assert c.discount() == Decimal("0")


def test_bulk_then_save10():
    c = cart(apple=10, coffee=1)
    c.apply_code("SAVE10")
    c.apply_code("BULK")
    assert c.discount() == Decimal("2.375")
    assert c.checkout_total() == Decimal("19.62")


def test_shipping_rules():
    assert Cart().shipping() == Decimal("0")
    assert cart(coffee=4).shipping() == Decimal("4.99")
    assert cart(coffee=5).shipping() == Decimal("0")
    assert cart(cheese=5, apple=22).shipping() == Decimal("0"), "exactly 50 is not under 50"


def test_shipping_uses_discounted_total():
    c = cart(coffee=4, bread=2)  # 52.50
    assert c.shipping() == Decimal("0")
    c.apply_code("SAVE10")  # 47.25 after discount
    assert c.shipping() == Decimal("4.99")


def test_freeship():
    c = cart(milk=1)
    c.apply_code("FREESHIP")
    assert c.shipping() == Decimal("0")
    assert c.checkout_total() == Decimal("1.15")


def test_checkout_rounds_half_up():
    c = cart(milk=1)
    c.apply_code("SAVE10")
    assert c.checkout_total() == Decimal("6.03")


def test_checkout_plain():
    assert cart(bread=2).checkout_total() == Decimal("9.49")
    assert Cart().checkout_total() == Decimal("0.00")
