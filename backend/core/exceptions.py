"""Manejo de errores de la API.

Si una restricción de la base rechaza una escritura (IntegrityError), la API
responde 409 con un mensaje claro en vez de 500 (M-07). El cuerpo usa las
mismas claves que los errores de validación, así los formularios del front lo
muestran sin cambios: el de viajes lee `non_field_errors` y el de cargas,
`odometer_km`.
"""

import logging

from django.db import IntegrityError
from rest_framework import status
from rest_framework.response import Response
from rest_framework.views import exception_handler, set_rollback

logger = logging.getLogger(__name__)

CONSTRAINT_ERRORS = {
    "trip_km_no_overlap": {
        "non_field_errors": [
            "Los km se superponen con otro viaje de este vehículo. "
            "Actualizá el historial y probá de nuevo."
        ],
    },
    "settlement_km_no_overlap": {
        "odometer_km": [
            "Se registró otra carga al mismo tiempo. Actualizá la pantalla y probá de nuevo."
        ],
    },
}

GENERIC_CONFLICT = {
    "detail": "No se pudo guardar porque choca con otros datos. "
    "Actualizá la pantalla y probá de nuevo.",
}


def api_exception_handler(exc, context):
    if isinstance(exc, IntegrityError):
        constraint = getattr(getattr(exc.__cause__, "diag", None), "constraint_name", None)
        view = context.get("view")
        logger.warning(
            "IntegrityError en %s (restricción %s)",
            type(view).__name__ if view is not None else "?",
            constraint or "desconocida",
        )
        set_rollback()
        return Response(
            CONSTRAINT_ERRORS.get(constraint, GENERIC_CONFLICT),
            status=status.HTTP_409_CONFLICT,
        )
    return exception_handler(exc, context)
