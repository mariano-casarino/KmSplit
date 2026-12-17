from decimal import Decimal

from django.test import TestCase
from rest_framework.test import APIClient

from core.models import SettlementDetail


class CommittingAPIClient(APIClient):
    """Como en producción, cada request termina con su commit y corre lo que
    quedó para después (cache, avisos, Sheets: M-07). En los tests todo pasa
    dentro de una transacción que nunca hace commit, así que se ejecuta a mano.
    Si la request falla y se deshace, eso no corre, igual que en producción."""

    def request(self, **kwargs):
        with TestCase.captureOnCommitCallbacks(execute=True):
            return super().request(**kwargs)


def assert_parts_sum_total(settlement):
    """Invariante de toda liquidación: la suma de las partes es exactamente el
    total de la carga, al centavo."""
    settlement.refresh_from_db()
    parts = SettlementDetail.objects.filter(settlement=settlement)
    total = sum((d.amount_owed for d in parts), Decimal("0"))
    assert total == settlement.total_amount, (
        f"liquidación {settlement.pk}: las partes suman {total} "
        f"y el total es {settlement.total_amount}"
    )
