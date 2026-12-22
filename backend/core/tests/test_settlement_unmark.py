"""Destildar un pago deja la parte exactamente como estaba antes de tildarla.

Antes, destildar borraba lo pagado: si Lucía había pagado $5.500 y le faltaban
$1.000, tildar y destildar la dejaba debiendo $6.500. En una devolución se
perdía el "hay que devolverle $X". Ahora, al tildar se guarda cómo estaba la
parte y al destildar se restaura.
"""

from datetime import datetime
from datetime import timezone as dt_timezone
from decimal import Decimal

import pytest

from core import services
from core.models import SettlementDetail, Trip
from core.tests.helpers import assert_parts_sum_total
from core.tests.test_settlement_payments import loader_client, mark, move_trip, part, period  # noqa: F401

pytestmark = pytest.mark.django_db

FIRST_PAYMENT_AT = datetime(2026, 7, 11, 10, 0, tzinfo=dt_timezone.utc)


def state(settlement, user):
    detail = part(settlement, user)
    return {
        "paid": detail.paid,
        "paid_amount": detail.paid_amount,
        "paid_at": detail.paid_at,
        "paid_by": detail.paid_by_id,
        "amount_owed": detail.amount_owed,
    }


# `period` es la fixture importada arriba: pytest la inyecta por nombre, así que
# ruff ve el parámetro como una redefinición del import (F811).
@pytest.fixture(params=["partial", "refund"])
def unpaid_with_money(request, family, vehicle, period):  # noqa: F811
    """Lucía pagó $5.500 el 11/7 y después cambió su parte:
    - partial: pasa a deber $6.500 y le faltan $1.000;
    - refund: se borra su viaje, pasa a $0 y hay que devolverle $5.500."""
    settlement = period["settlement"]
    lucia = family["admin"]
    SettlementDetail.objects.filter(settlement=settlement, user=lucia).update(
        paid_at=FIRST_PAYMENT_AT
    )
    if request.param == "partial":
        move_trip(period["owner_trip"], 1000, 1025)
        expected_owed = Decimal("6500.00")
    else:
        services.delete_trip_and_recalculate(Trip.objects.get(vehicle=vehicle, user=lucia))
        expected_owed = Decimal("0.00")

    before = state(settlement, lucia)
    assert before == {
        "paid": False,
        "paid_amount": Decimal("5500.00"),
        "paid_at": FIRST_PAYMENT_AT,
        "paid_by": family["owner"].id,
        "amount_owed": expected_owed,
    }
    return {"settlement": settlement, "lucia": lucia, "before": before, "case": request.param}


class TestUnmarkRestoresWhatWasThere:
    def test_mark_and_unmark(self, family, unpaid_with_money):
        settlement, lucia = unpaid_with_money["settlement"], unpaid_with_money["lucia"]
        client = loader_client(family)

        mark(client, settlement, part(settlement, lucia), True)
        marked = state(settlement, lucia)
        assert marked["paid"] is True
        assert marked["paid_amount"] == marked["amount_owed"]

        mark(client, settlement, part(settlement, lucia), False)
        assert state(settlement, lucia) == unpaid_with_money["before"]
        assert_parts_sum_total(settlement)

    def test_back_and_forth(self, family, unpaid_with_money):
        settlement, lucia = unpaid_with_money["settlement"], unpaid_with_money["lucia"]
        client = loader_client(family)

        for _ in range(2):
            mark(client, settlement, part(settlement, lucia), True)
            assert state(settlement, lucia)["paid"] is True
            mark(client, settlement, part(settlement, lucia), False)
            assert state(settlement, lucia) == unpaid_with_money["before"]

        mark(client, settlement, part(settlement, lucia), True)
        assert state(settlement, lucia)["paid"] is True
        assert_parts_sum_total(settlement)

    def test_the_restored_row_survives_a_recalculation(self, family, unpaid_with_money):
        settlement, lucia = unpaid_with_money["settlement"], unpaid_with_money["lucia"]
        client = loader_client(family)
        mark(client, settlement, part(settlement, lucia), True)
        mark(client, settlement, part(settlement, lucia), False)

        services.recalculate_settlement(settlement)

        assert state(settlement, lucia) == unpaid_with_money["before"]
        assert_parts_sum_total(settlement)

    def test_unmarking_an_unpaid_part_changes_nothing(self, family, unpaid_with_money):
        settlement, lucia = unpaid_with_money["settlement"], unpaid_with_money["lucia"]

        mark(loader_client(family), settlement, part(settlement, lucia), False)

        assert state(settlement, lucia) == unpaid_with_money["before"]

    def test_marking_a_paid_part_again_keeps_the_undo(self, family, unpaid_with_money):
        settlement, lucia = unpaid_with_money["settlement"], unpaid_with_money["lucia"]
        client = loader_client(family)
        mark(client, settlement, part(settlement, lucia), True)
        marked = state(settlement, lucia)

        mark(client, settlement, part(settlement, lucia), True)
        assert state(settlement, lucia) == marked

        mark(client, settlement, part(settlement, lucia), False)
        assert state(settlement, lucia) == unpaid_with_money["before"]


def test_a_recalculation_between_mark_and_unmark(family, unpaid_with_money):
    """Un recálculo que no cambia su parte no pierde lo que hay que restaurar.
    (En una devolución tildada, el recálculo borra la fila en $0: ya está
    saldada y no queda nada para destildar.)"""
    settlement, lucia = unpaid_with_money["settlement"], unpaid_with_money["lucia"]
    if unpaid_with_money["case"] == "refund":
        pytest.skip("la devolución tildada desaparece al recalcular: no queda nada para destildar")
    client = loader_client(family)
    mark(client, settlement, part(settlement, lucia), True)
    marked = state(settlement, lucia)

    services.recalculate_settlement(settlement)
    assert state(settlement, lucia) == marked

    mark(client, settlement, part(settlement, lucia), False)
    assert state(settlement, lucia) == unpaid_with_money["before"]
    assert_parts_sum_total(settlement)


def test_a_part_marked_from_nothing_goes_back_to_nothing(family, period):  # noqa: F811
    """Sin pago previo (o tildada antes de que se guardara el estado anterior, así
    que no hay nada para restaurar), destildar la deja sin pagar y sin monto."""
    settlement, lucia = period["settlement"], family["admin"]

    mark(loader_client(family), settlement, part(settlement, lucia), False)

    after = state(settlement, lucia)
    assert (after["paid"], after["paid_amount"], after["paid_at"], after["paid_by"]) == (
        False,
        None,
        None,
        None,
    )
