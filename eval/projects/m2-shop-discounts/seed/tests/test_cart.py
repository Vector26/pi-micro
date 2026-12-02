from decimal import Decimal

import pytest

from shop import Cart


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
