"""El email no distingue mayúsculas al entrar, registrarse ni recuperar la clave.

Las cuentas nuevas se guardan en minúsculas. Las que ya existan con mayúsculas no
se tocan, y si hubiera dos que difieren solo en eso, gana la coincidencia exacta.
"""

from unittest import mock

import pytest
from django.contrib.auth import get_user_model
from django.core import mail
from django.core.cache import cache
from rest_framework.test import APIClient

import accounts.views as accounts_views
from accounts.models import PasswordReset

User = get_user_model()

pytestmark = pytest.mark.django_db

PASSWORD = "testpass123"
NEW_PASSWORD = "NewPass99!x"
PICTURE = "https://lh3.googleusercontent.com/a/foto=s96-c"


@pytest.fixture(autouse=True)
def clear_cache():
    cache.clear()
    yield
    cache.clear()


def make_user(email, name="Sofía"):
    """Una cuenta con el email guardado tal cual, como las anteriores."""
    user = User.objects.create_user(email="temporal@test.com", name=name, password=PASSWORD)
    User.objects.filter(pk=user.pk).update(email=email)
    user.refresh_from_db()
    return user


@pytest.fixture
def sofia():
    return make_user("sofia@test.com")


@pytest.fixture
def twins():
    """Dos cuentas cuyo email difiere solo en mayúsculas."""
    return {email: make_user(email) for email in ("Sofia@test.com", "sofia@test.com")}


def login(email, password=PASSWORD):
    return APIClient().post(
        "/api/auth/login/", {"email": email, "password": password}, format="json"
    )


def account_of(response):
    """La cuenta que quedó con la sesión abierta."""
    assert response.status_code == 200, response.data
    me = APIClient().get("/api/auth/me/", HTTP_AUTHORIZATION=f"Bearer {response.data['access']}")
    return User.objects.get(pk=me.data["id"])


def register(email):
    return APIClient().post(
        "/api/auth/register/",
        {"first_name": "Sofía", "email": email, "password": "Xk9$mQ2vRp8Lw"},
        format="json",
    )


def reset_step(step, email, **data):
    return APIClient().post(
        f"/api/auth/password-reset/{step}/", {"email": email, **data}, format="json"
    )


def confirm(email, code):
    return reset_step(
        "confirm", email, code=code, new_password=NEW_PASSWORD, confirm_password=NEW_PASSWORD
    )


@pytest.fixture
def google(settings):
    """Entra con Google con el email que se le pase."""
    settings.GOOGLE_CLIENT_ID = "test-client-id.apps.googleusercontent.com"
    with mock.patch.object(accounts_views.id_token, "verify_oauth2_token") as token:

        def enter(email):
            token.return_value = {
                "email": email,
                "email_verified": True,
                "name": "Sofía García",
                "given_name": "Sofía",
                "family_name": "García",
                "picture": PICTURE,
            }
            return APIClient().post("/api/auth/google/", {"credential": "x"}, format="json")

        yield enter


class TestLogin:
    @pytest.mark.parametrize("typed", ["sofia@test.com", "Sofia@test.com", "SOFIA@TEST.COM"])
    @pytest.mark.parametrize("stored", ["sofia@test.com", "Sofia@Test.com"])
    def test_entra_sin_importar_las_mayusculas(self, stored, typed):
        user = make_user(stored)

        assert account_of(login(typed)) == user
        user.refresh_from_db()
        assert user.email == stored  # la cuenta queda como estaba

    def test_con_dos_cuentas_gana_la_coincidencia_exacta(self, twins):
        for email, user in twins.items():
            assert account_of(login(email)) == user

    def test_con_dos_cuentas_y_ninguna_exacta_da_el_error_de_siempre(self, twins):
        response = login("SOFIA@test.com")

        assert response.status_code == 401
        assert response.data == login("nadie@test.com").data

    def test_otra_letra_no_es_la_misma_cuenta(self, sofia):
        """La "ı" sin punto en mayúscula es "I", pero es otro email."""
        assert login("sofıa@test.com").status_code == 401

    def test_cambiar_las_mayusculas_no_suma_intentos(self, sofia):
        for typed in ("sofia@", "Sofia@", "SOFIA@", "sOfia@", "soFia@"):
            assert login(f"{typed}test.com", "incorrecta").status_code == 401

        assert login("sofiA@test.com").status_code == 429


class TestRegister:
    def test_guarda_el_email_en_minusculas(self):
        response = register("Sofia@Test.COM")

        assert response.status_code == 201
        assert response.data["email"] == "sofia@test.com"
        assert User.objects.get().email == "sofia@test.com"

    @pytest.mark.parametrize("stored", ["sofia@test.com", "Sofia@Test.com"])
    def test_rechaza_un_email_que_ya_existe_con_otras_mayusculas(self, stored):
        make_user(stored)

        for typed in ("sofia@test.com", "SOFIA@test.com", stored):
            response = register(typed)
            assert response.status_code == 400
            assert response.data == {"email": ["Ya existe una cuenta con este email."]}
        assert User.objects.count() == 1
        assert mail.outbox == []

    @pytest.mark.parametrize(
        "typed", ["", "sofia", "sofia@test", "sofia@test.com\x00", f"{'a' * 250}@test.com"]
    )
    def test_sigue_rechazando_un_email_invalido(self, typed):
        response = register(typed)

        assert response.status_code == 400
        assert list(response.data) == ["email"]


class TestPasswordReset:
    @pytest.mark.parametrize("stored", ["sofia@test.com", "Sofia@Test.com"])
    def test_cada_paso_acepta_otras_mayusculas(self, stored):
        user = make_user(stored)

        reset_step("request", "SOFIA@test.com")
        code = PasswordReset.objects.get().code
        assert mail.outbox[0].to == [stored]
        assert reset_step("verify", "sofiA@test.com", code=code).status_code == 200
        assert confirm("sofia@TEST.com", code).status_code == 200

        assert account_of(login("Sofia@test.com", NEW_PASSWORD)) == user

    @pytest.mark.parametrize("typed", ["Sofia@test.com", "sofia@test.com"])
    def test_con_dos_cuentas_gana_la_coincidencia_exacta(self, twins, typed):
        chosen = twins.pop(typed)
        (other,) = twins.values()

        reset_step("request", typed)
        reset = PasswordReset.objects.get()
        assert reset.user == chosen
        assert mail.outbox[0].to == [typed]
        assert reset_step("verify", typed, code=reset.code).status_code == 200
        # el código es de una sola de las dos
        assert reset_step("verify", other.email, code=reset.code).status_code == 400
        assert confirm(typed, reset.code).status_code == 200

        chosen.refresh_from_db()
        other.refresh_from_db()
        assert chosen.check_password(NEW_PASSWORD)
        assert other.check_password(PASSWORD)

    def test_con_dos_cuentas_y_ninguna_exacta_responde_como_si_no_existiera(self, twins):
        response = reset_step("request", "SOFIA@test.com")

        assert response.status_code == 200
        assert response.data == reset_step("request", "nadie@test.com").data
        assert PasswordReset.objects.count() == 0
        assert mail.outbox == []
        assert reset_step("verify", "SOFIA@test.com", code="123456").status_code == 400
        assert confirm("SOFIA@test.com", "123456").status_code == 400

    def test_otra_letra_no_es_la_misma_cuenta(self, sofia):
        reset_step("request", "sofıa@test.com")

        assert PasswordReset.objects.count() == 0

    def test_cambiar_las_mayusculas_no_suma_intentos(self, sofia, settings):
        settings.PASSWORD_RESET_MAX_ATTEMPTS = 3
        reset_step("request", "sofia@test.com")
        code = PasswordReset.objects.get().code
        wrong = "000000" if code != "000000" else "111111"

        reset_step("verify", "sofia@test.com", code=wrong)
        reset_step("verify", "Sofia@test.com", code=wrong)
        reset_step("verify", "SOFIA@test.com", code=wrong)

        assert reset_step("verify", "sofia@test.com", code=code).status_code == 429
        assert PasswordReset.objects.get().is_used


class TestGoogle:
    @pytest.mark.parametrize("stored", ["sofia@test.com", "Sofia@Test.com"])
    def test_entra_a_la_cuenta_que_ya_existe(self, google, stored):
        user = make_user(stored)

        assert account_of(google("SOFIA@test.com")) == user
        user.refresh_from_db()
        assert user.email == stored
        assert User.objects.count() == 1

    def test_la_cuenta_nueva_se_guarda_en_minusculas(self, google):
        assert account_of(google("Sofia@Test.com")).email == "sofia@test.com"

    def test_con_dos_cuentas_gana_la_coincidencia_exacta(self, google, twins):
        for email, user in twins.items():
            assert account_of(google(email)) == user

    def test_con_dos_cuentas_y_ninguna_exacta_no_entra_ni_crea_otra(self, google, twins):
        response = google("SOFIA@test.com")

        assert response.status_code == 400
        assert User.objects.count() == 2
        assert not User.objects.exclude(avatar_url="").exists()

    def test_otra_letra_no_es_la_misma_cuenta(self, google, sofia):
        assert account_of(google("sofıa@test.com")) != sofia
