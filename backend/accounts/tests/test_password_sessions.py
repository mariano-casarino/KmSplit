"""Qué pasa con las sesiones abiertas cuando cambia la contraseña."""

from unittest import mock

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.hashers import PBKDF2PasswordHasher
from django.core.cache import cache
from django.test import override_settings
from rest_framework.test import APIClient

import accounts.views as accounts_views

User = get_user_model()

pytestmark = pytest.mark.django_db

OLD_PASSWORD = "testpass123"
NEW_PASSWORD = "NewPass99!x"
COOKIE = "kmsplit_refresh"
WEEK = 7 * 24 * 60 * 60


@pytest.fixture(autouse=True)
def clear_cache():
    """El throttling y los contadores de intentos viven en el cache."""
    cache.clear()
    yield
    cache.clear()


class Device:
    """Un navegador con su sesión: el access en memoria y la cookie en el client."""

    def __init__(self, response, client):
        assert response.status_code == 200, response.data
        self.client = client
        self.access = response.data["access"]
        self.refresh = response.data["refresh"]

    @classmethod
    def login(cls, user, remember=True):
        client = APIClient()
        response = client.post(
            "/api/auth/login/",
            {"email": user.email, "password": OLD_PASSWORD, "remember": remember},
            format="json",
        )
        return cls(response, client)

    def me(self, access=None):
        """Un pedido común, autenticado con el access."""
        return APIClient().get(
            "/api/auth/me/", HTTP_AUTHORIZATION=f"Bearer {access or self.access}"
        )

    def renew_with_cookie(self):
        return self.client.post("/api/auth/refresh/")

    def renew_with_body(self, refresh=None):
        """Como la app instalada en iPhone, donde la cookie puede faltar."""
        return APIClient().post("/api/auth/refresh/", {"refresh": refresh or self.refresh})

    def change_password(self, current=OLD_PASSWORD, **extra):
        return self.client.post(
            "/api/auth/change-password/",
            {
                "current_password": current,
                "new_password": NEW_PASSWORD,
                "confirm_password": NEW_PASSWORD,
                **extra,
            },
            format="json",
            HTTP_AUTHORIZATION=f"Bearer {self.access}",
        )


def reset_password(client, user):
    client.post("/api/auth/password-reset/request/", {"email": user.email})
    code = user.password_resets.filter(is_used=False).latest("created_at").code
    response = client.post(
        "/api/auth/password-reset/confirm/",
        {
            "email": user.email,
            "code": code,
            "new_password": NEW_PASSWORD,
            "confirm_password": NEW_PASSWORD,
        },
    )
    assert response.status_code == 200, response.data
    return response


class TestCambioDeContrasenaConDosDispositivos:
    def test_el_que_la_cambia_sigue_adentro(self, test_user):
        phone = Device.login(test_user)
        Device.login(test_user)

        response = phone.change_password()

        assert response.status_code == 200
        assert response.data["detail"] == "Contraseña actualizada."
        assert phone.me(response.data["access"]).status_code == 200
        assert phone.renew_with_cookie().status_code == 200

    def test_el_que_la_cambia_tambien_renueva_sin_cookie(self, test_user):
        phone = Device.login(test_user)

        response = phone.change_password()

        assert phone.renew_with_body(response.data["refresh"]).status_code == 200

    def test_el_otro_queda_afuera_con_el_access(self, test_user):
        phone, laptop = Device.login(test_user), Device.login(test_user)
        assert laptop.me().status_code == 200

        phone.change_password()

        assert laptop.me().status_code == 401

    @pytest.mark.parametrize("renew", ["renew_with_cookie", "renew_with_body"])
    def test_el_otro_queda_afuera_con_el_refresh(self, test_user, renew):
        phone, laptop = Device.login(test_user), Device.login(test_user)

        phone.change_password()

        response = getattr(laptop, renew)()
        assert response.status_code == 401
        assert "access" not in response.data

    def test_los_tokens_anteriores_del_que_la_cambia_tampoco_sirven(self, test_user):
        phone = Device.login(test_user)

        phone.change_password()

        assert phone.me().status_code == 401
        assert phone.renew_with_body().status_code == 401

    def test_si_el_cambio_se_rechaza_las_sesiones_siguen(self, test_user):
        phone, laptop = Device.login(test_user), Device.login(test_user)

        assert phone.change_password(current="otra-cosa").status_code == 400

        for device in (phone, laptop):
            assert device.me().status_code == 200
            assert device.renew_with_cookie().status_code == 200


class TestCambioDeContrasenaRespetaMantenerSesion:
    @pytest.mark.parametrize(("remember", "max_age"), [(True, WEEK), (False, "")])
    def test_con_la_cookie(self, test_user, remember, max_age):
        phone = Device.login(test_user, remember=remember)

        response = phone.change_password()

        assert response.cookies[COOKIE]["max-age"] == max_age
        # y la elección sigue en las renovaciones que vienen
        assert phone.renew_with_cookie().cookies[COOKIE]["max-age"] == max_age

    @pytest.mark.parametrize(("remember", "max_age"), [(True, WEEK), (False, "")])
    def test_sin_cookie_usa_el_refresh_del_body(self, test_user, remember, max_age):
        phone = Device.login(test_user, remember=remember)
        saved = phone.client.cookies[COOKIE].value
        phone.client.cookies.clear()

        response = phone.change_password(refresh=saved)

        assert response.cookies[COOKIE]["max-age"] == max_age

    def test_el_refresh_del_body_puede_estar_ya_renovado(self, test_user):
        """Si el access venció, el frontend renueva y repite el mismo pedido,
        con el refresh de antes en el body."""
        phone = Device.login(test_user, remember=True)
        saved = phone.client.cookies[COOKIE].value
        phone.access = phone.renew_with_cookie().data["access"]
        phone.client.cookies.clear()

        response = phone.change_password(refresh=saved)

        assert response.cookies[COOKIE]["max-age"] == WEEK

    @pytest.mark.parametrize("extra", [{}, {"refresh": ""}, {"refresh": "ilegible"}])
    def test_sin_un_refresh_legible_se_toma_como_destildado(self, test_user, extra):
        phone = Device.login(test_user, remember=True)
        phone.client.cookies.clear()

        response = phone.change_password(**extra)

        assert response.status_code == 200
        assert response.cookies[COOKIE].value
        assert response.cookies[COOKIE]["max-age"] == ""


class TestResetConDosDispositivos:
    def test_quedan_afuera_los_dos(self, test_user):
        phone, laptop = Device.login(test_user), Device.login(test_user)

        reset_password(APIClient(), test_user)

        for device in (phone, laptop):
            assert device.me().status_code == 401
            assert device.renew_with_body().status_code == 401
            assert device.renew_with_cookie().status_code == 401

    def test_borra_la_cookie_del_navegador_donde_se_hizo(self, test_user):
        phone = Device.login(test_user)

        response = reset_password(phone.client, test_user)

        assert response.cookies[COOKIE].value == ""
        assert response.cookies[COOKIE]["max-age"] == 0


class TestSesionesQueNoCambianLaContrasena:
    @pytest.fixture
    def google_login(self):
        claims = {"email": "sofia@test.com", "email_verified": True, "name": "Sofía"}
        with (
            override_settings(GOOGLE_CLIENT_ID="test-client-id"),
            mock.patch.object(accounts_views.id_token, "verify_oauth2_token", return_value=claims),
        ):

            def login():
                client = APIClient()
                response = client.post(
                    "/api/auth/google/", {"credential": "un-id-token"}, format="json"
                )
                return Device(response, client)

            yield login

    def test_cuenta_de_google_sin_contrasena_entra_y_renueva(self, google_login):
        phone = google_login()
        laptop = google_login()  # la cuenta ya existe: entrar otra vez no cierra la anterior
        assert not User.objects.get(email="sofia@test.com").has_usable_password()

        for device in (phone, laptop):
            assert device.me().status_code == 200
            for _ in range(2):
                renewed = device.renew_with_cookie()
                assert renewed.status_code == 200
                assert device.me(renewed.data["access"]).status_code == 200
            assert device.renew_with_body(renewed.data["refresh"]).status_code == 200

    def test_entrar_con_un_hash_viejo_da_una_sesion_que_sirve(self, test_user):
        """Django actualiza el hash guardado al entrar, si es de una versión anterior."""
        old_hash = PBKDF2PasswordHasher().encode(OLD_PASSWORD, "sal", iterations=1000)
        User.objects.filter(pk=test_user.pk).update(password=old_hash)

        phone = Device.login(test_user)

        test_user.refresh_from_db()
        assert test_user.password != old_hash
        assert phone.me().status_code == 200
        assert phone.renew_with_cookie().status_code == 200
