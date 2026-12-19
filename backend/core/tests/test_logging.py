"""Logging en producción (M-14).

Con DEBUG=False, Django descartaba las trazas de los errores 500: el
handler de consola por defecto solo escribe con DEBUG=True y ADMINS está
vacío. Estos tests fijan que un 500 llegue a la consola y que los logs no
expongan el código de recuperación de contraseña.
"""

import io
import logging

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from accounts.models import PasswordReset
from core import mail
from core.views import NotificationViewSet

User = get_user_model()


def _console_handlers(logger_name):
    """Handlers de consola por los que pasa un registro de `logger_name`,
    sin contar los que agrega pytest para capturar logs."""
    handlers = []
    logger = logging.getLogger(logger_name)
    while logger:
        for handler in logger.handlers:
            if isinstance(handler, logging.StreamHandler) and not type(
                handler
            ).__module__.startswith("_pytest"):
                handlers.append(handler)
        if not logger.propagate:
            break
        logger = logger.parent
    return handlers


@pytest.mark.django_db
def test_un_error_500_queda_escrito_en_la_consola(monkeypatch, settings):
    settings.DEBUG = False
    user = User.objects.create_user(email="log@test.com", name="Log", password="testpass123")

    def boom(self, request, *args, **kwargs):
        raise RuntimeError("falla simulada para el log")

    monkeypatch.setattr(NotificationViewSet, "list", boom)

    buffer = io.StringIO()
    handlers = _console_handlers("django.request")
    previous = [handler.setStream(buffer) for handler in handlers]
    try:
        client = APIClient(raise_request_exception=False)
        client.force_authenticate(user)
        response = client.get("/api/notifications/")
    finally:
        for handler, stream in zip(handlers, previous, strict=False):
            handler.setStream(stream)

    assert response.status_code == 500
    output = buffer.getvalue()
    assert "Internal Server Error: /api/notifications/" in output
    assert "falla simulada para el log" in output


@pytest.mark.django_db
@pytest.mark.parametrize("transport", ["brevo", "smtp"])
def test_si_falla_el_mail_de_reset_el_codigo_no_queda_en_el_log(
    transport, monkeypatch, settings, caplog
):
    user = User.objects.create_user(
        email="reset-log@test.com", name="Reset", password="testpass123"
    )

    def falla(*args, **kwargs):
        raise RuntimeError("proveedor caído")

    if transport == "brevo":
        settings.BREVO_API_KEY = "clave-de-prueba"
        monkeypatch.setattr(mail, "send_brevo_email", falla)
    else:
        settings.BREVO_API_KEY = ""
        monkeypatch.setattr(mail, "send_mail", falla)

    with caplog.at_level(logging.WARNING):
        response = APIClient().post(
            "/api/auth/password-reset/request/", {"email": user.email}, format="json"
        )

    assert response.status_code == 200
    code = PasswordReset.objects.get(user=user, is_used=False).code
    # el fallo se registra (sirve para diagnosticar)...
    assert any(record.name == "core.mail" for record in caplog.records)
    # ...pero sin el código de recuperación
    assert code not in caplog.text
