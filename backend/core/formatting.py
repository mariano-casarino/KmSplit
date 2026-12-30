from decimal import Decimal


def format_money(amount: Decimal) -> str:
    """Monto en formato argentino: 60000.00 -> "60.000", 12500.50 -> "12.500,50".

    Los centavos en cero no se muestran, igual que `formatMoney` en el frontend.
    """
    text = f"{amount:,.2f}".translate(str.maketrans(",.", ".,"))
    return text.removesuffix(",00")
