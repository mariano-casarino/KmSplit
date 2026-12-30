"""La respuesta que abre o renueva una sesión, y cuándo /refresh/ la da por cerrada."""

import logging
from datetime import timedelta
from unittest import mock

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.db import IntegrityError, OperationalError
from django.test import override_settings
from rest_framework.test import APIClient
from rest_framework_simplejwt.authentication import JWTAuthentication
from rest_framework_simplejwt.tokens import RefreshToken

import accounts.views as accounts_views

from .device import COOKIE, WEEK, Device

User = get_user_model()

pytestmark = pytest.mark.django_db


@pytest.fixture(autouse=True)
def clear_cache():
    """El throttling vive en el cache."""
    cache.clear()
    yield
    cache.clear()


def by_login(user, remember):
    client = APIClient()
    return client, client.post(
        "/api/auth/login/",
        {"email": user.email, "password": "testpass123", "remember": remember},
        format="json",
    )


def by_google(user, remember):
    claims = {"email": user.email, "email_verified": True, "name": user.name}
    client = APIClient()
    with (
        override_settings(GOOGLE_CLIENT_ID="test-client-id"),
        mock.patch.object(accounts_views.id_token, "verify_oauth2_token", return_value=claims),
    ):
        return client, client.post(
            "/api/auth/google/",
            {"credential": "un-id-token", "remember": remember},
            format="json",
        )


def by_refresh(user, remember):
    device = Device.login(user, remember=remember)
    return device.client, device.renew_with_cookie()


def by_change_password(user, remember):
    device = Device.login(user, remember=remember)
    return device.client, device.change_password()


@pytest.mark.parametrize("open_session", [by_login, by_google, by_refresh, by_change_password])
class TestLaMismaRespuestaParaTodos:
    def test_mantener_sesion_tildado(self, test_user, open_session):
        client, response = open_session(test_user, True)

        # el body lleva el mismo refresh que la cookie: es su respaldo
        assert response.data["refresh"] == response.cookies[COOKIE].value
        assert response.cookies[COOKIE]["max-age"] == WEEK

        # sin la cookie (PWA de iOS) la sesión sigue, y sigue tildada
        renewed = Device(response, client).renew_with_body()
        assert renewed.status_code == 200
        assert renewed.cookies[COOKIE]["max-age"] == WEEK
        assert renewed.data["refresh"]

    def test_mantener_sesion_destildado(self, test_user, open_session):
        client, response = open_session(test_user, False)

        # el refresh solo está en una cookie que se va al cerrar el navegador
        assert "refresh" not in response.data
        assert response.cookies[COOKIE].value
        assert response.cookies[COOKIE]["max-age"] == ""

        device = Device(response, client)
        assert device.me().status_code == 200
        renewed = device.renew_with_cookie()
        assert renewed.status_code == 200
        assert "refresh" not in renewed.data
        assert renewed.cookies[COOKIE]["max-age"] == ""


def expired(user, device):
    token = RefreshToken(device.cookie)
    token.set_exp(lifetime=-timedelta(minutes=1))
    return str(token)


def access_token(user, device):
    return device.access


def rotated(user, device):
    old = device.cookie
    assert device.renew_with_cookie().status_code == 200
    return old


def logged_out(user, device):
    old = device.cookie
    device.client.post("/api/auth/logout/")
    return old


def password_changed(user, device):
    old = device.cookie
    user.set_password("otra-Clave-77")
    user.save()
    return old


def inactive_user(user, device):
    User.objects.filter(pk=user.pk).update(is_active=False)
    return device.cookie


def deleted_user(user, device):
    old = device.cookie
    user.delete()
    return old


def malformed(value):
    def token(user, device):
        return value

    token.__name__ = f"mal_formado_{value[:12]!a}"
    return token


class TestSesionInvalida:
    def assert_closed(self, response):
        assert response.status_code == 401
        assert response.cookies[COOKIE].value == ""
        assert response.cookies[COOKIE]["max-age"] == 0
        assert "access" not in response.data

    @pytest.mark.parametrize(
        "token_of",
        [
            expired,
            access_token,
            rotated,
            logged_out,
            password_changed,
            inactive_user,
            deleted_user,
            malformed("cualquier-cosa"),
            malformed("a.b.c"),
            malformed("eyJhbGciOiJub25lIn0.eyJ1c2VyX2lkIjoiMSJ9."),
            malformed("ñandú.ñandú.ñandú"),
            malformed("con\x00nulo"),
        ],
        ids=lambda f: f.__name__,
    )
    def test_da_401_y_borra_la_cookie(self, test_user, token_of):
        token = token_of(test_user, Device.login(test_user))

        self.assert_closed(
            APIClient().post("/api/auth/refresh/", {"refresh": token}, format="json")
        )

    def test_usuario_borrado_justo_durante_la_renovacion(self, test_user):
        """simplejwt vuelve a buscar al usuario, y si no está lanza DoesNotExist."""
        device = Device.login(test_user)
        get_user = JWTAuthentication.get_user

        def then_delete(self, token):
            user = get_user(self, token)
            User.objects.filter(pk=user.pk).delete()
            return user

        with mock.patch.object(JWTAuthentication, "get_user", then_delete):
            self.assert_closed(device.renew_with_cookie())


FAILURES = [
    # antes de invalidar el refresh viejo, justo después, y ya con el nuevo listo
    (RefreshToken, "check_blacklist"),
    (RefreshToken, "outstand"),
    (accounts_views, "_set_refresh_cookie"),
]


class TestFallaQueNoDiceNadaDeLaSesion:
    @pytest.mark.parametrize(("where", "what"), FAILURES, ids=lambda x: str(x).split(".")[-1])
    def test_da_503_y_el_reintento_funciona(self, test_user, where, what):
        device = Device.login(test_user)
        cookie = device.cookie

        with mock.patch.object(where, what, side_effect=OperationalError("sin conexión")):
            response = device.renew_with_cookie()

        assert response.status_code == 503
        assert COOKIE not in response.cookies
        assert device.cookie == cookie
        # el refresh viejo no quedó invalidado a medias
        assert device.renew_with_cookie().status_code == 200

    def test_se_registra_en_el_log_sin_el_token(self, test_user, caplog):
        device = Device.login(test_user)
        token = device.cookie
        # así informa PostgreSQL una fila rechazada: con sus valores en DETAIL
        error = IntegrityError(f"viola una restricción\nDETAIL:  La fila contiene ({token[:60]}...")

        with (
            caplog.at_level(logging.DEBUG),
            mock.patch.object(RefreshToken, "outstand", side_effect=error),
        ):
            assert device.renew_with_cookie().status_code == 503

        records = [r for r in caplog.records if r.name == "accounts.views"]
        assert len(records) == 1
        assert records[0].levelno == logging.ERROR
        assert "IntegrityError: viola una restricción" in caplog.text
        assert "in validate" in caplog.text  # y dónde falló
        assert token[:40] not in caplog.text
