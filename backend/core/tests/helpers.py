from decimal import Decimal

from core.models import SettlementDetail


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
