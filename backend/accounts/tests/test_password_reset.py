import json

import pytest
from django.core import mail
from django.core.cache import cache
from django.utils import timezone
from rest_framework.test import APIClient

from accounts.models import PasswordReset

pytestmark = pytest.mark.django_db


@pytest.fixture(autouse=True)
def clear_cache():
    cache.clear()
    yield
    cache.clear()


def _request_code(client, email):
    return client.post("/api/auth/password-reset/request/", {"email": email})


def _latest_code(test_user):
    return PasswordReset.objects.filter(user=test_user).latest("created_at")


class TestPasswordResetRequest:
    def test_sends_email_with_six_digit_code(self, test_user, settings):
        settings.EMAIL_BACKEND = "django.core.mail.backends.locmem.EmailBackend"
        settings.BREVO_API_KEY = ""  # si el .env local tiene una api key real,
        # el view iría por Brevo y no a mail.outbox -- queremos forzar el SMTP local
        client = APIClient()

        response = _request_code(client, test_user.email)
        assert response.status_code == 200

        reset = _latest_code(test_user)
        assert len(reset.code) == 6
        assert reset.code.isdigit()

        assert len(mail.outbox) == 1
        assert reset.code in mail.outbox[0].body

    def test_unregistered_email_returns_same_message(self):
        client = APIClient()
        response = client.post("/api/auth/password-reset/request/", {"email": "nadie@test.com"})
        assert response.status_code == 200
        assert "Si el email existe" in response.data["detail"]
        # no se crea ningún reset ni se manda mail
        assert PasswordReset.objects.count() == 0
        assert len(mail.outbox) == 0

    def test_new_request_invalidates_old_unused_code(self, test_user):
        client = APIClient()
        _request_code(client, test_user.email)
        first = _latest_code(test_user)

        _request_code(client, test_user.email)
        second = _latest_code(test_user)

        first.refresh_from_db()
        assert first.is_used is True
        assert second.is_used is False
        assert second.id != first.id

    def test_smtp_failure_does_not_crash_endpoint(self, test_user, monkeypatch):
        client = APIClient()

        def broken_send_mail(*args, **kwargs):
            raise Exception("connection refused (smtp mal configurado)")

        # el envío vive en core.mail (el view ya no elige transporte)
        monkeypatch.setattr("core.mail.send_mail", broken_send_mail)

        response = _request_code(client, test_user.email)
        assert response.status_code == 200
        assert "Si el email existe" in response.data["detail"]

        reset = _latest_code(test_user)
        reset.refresh_from_db()
        assert reset.is_used is False
        assert len(reset.code) == 6

    def test_request_uses_brevo_api_when_configured(self, test_user, settings, monkeypatch):
        settings.BREVO_API_KEY = "xkeysib-test"
        sent = {}
        status = {"value": 201}

        def fake_urlopen(request, timeout):
            sent["payload"] = json.loads(request.data)
            sent["api_key"] = {k.lower(): v for k, v in request.headers.items()}.get("api-key")
            sent["url"] = request.full_url
            return type(
                "FakeResp",
                (),
                {"status": 201, "__enter__": lambda s: s, "__exit__": lambda *a: None},
            )()

        monkeypatch.setattr("core.mail.urllib.request.urlopen", fake_urlopen)

        client = APIClient()
        response = _request_code(client, test_user.email)
        assert response.status_code == 200

        assert sent["api_key"] == "xkeysib-test"
        assert sent["url"] == "https://api.brevo.com/v3/smtp/email"
        assert sent["payload"]["to"][0]["email"] == test_user.email
        _latest_code(test_user).refresh_from_db()
        assert str(_latest_code(test_user).code) in sent["payload"]["textContent"]


class TestPasswordResetVerify:
    def test_valid_code_passes(self, test_user):
        client = APIClient()
        _request_code(client, test_user.email)
        code = _latest_code(test_user).code

        response = client.post(
            "/api/auth/password-reset/verify/",
            {"email": test_user.email, "code": code},
        )
        assert response.status_code == 200
        assert response.data["valid"] is True

    def test_wrong_code_rejected(self, test_user):
        client = APIClient()
        _request_code(client, test_user.email)

        response = client.post(
            "/api/auth/password-reset/verify/",
            {"email": test_user.email, "code": "000000"},
        )
        assert response.status_code == 400

    def test_expired_code_rejected(self, test_user):
        client = APIClient()
        _request_code(client, test_user.email)
        reset = _latest_code(test_user)
        reset.expires_at = timezone.now() - timezone.timedelta(minutes=1)
        reset.save(update_fields=["expires_at"])

        response = client.post(
            "/api/auth/password-reset/verify/",
            {"email": test_user.email, "code": reset.code},
        )
        assert response.status_code == 400

    def test_too_many_attempts_locks(self, test_user, settings):
        settings.PASSWORD_RESET_MAX_ATTEMPTS = 2
        client = APIClient()
        _request_code(client, test_user.email)

        for _ in range(2):
            client.post(
                "/api/auth/password-reset/verify/",
                {"email": test_user.email, "code": "000000"},
            )

        response = client.post(
            "/api/auth/password-reset/verify/",
            {"email": test_user.email, "code": "000000"},
        )
        assert response.status_code == 429


class TestPasswordResetConfirm:
    def test_sets_new_password_and_consumes_code(self, test_user):
        client = APIClient()
        _request_code(client, test_user.email)
        code = _latest_code(test_user).code

        response = client.post(
            "/api/auth/password-reset/confirm/",
            {
                "email": test_user.email,
                "code": code,
                "new_password": "NuevaClave$123",
                "confirm_password": "NuevaClave$123",
            },
        )
        assert response.status_code == 200

        test_user.refresh_from_db()
        assert test_user.check_password("NuevaClave$123") is True

        reset = _latest_code(test_user)
        reset.refresh_from_db()
        assert reset.is_used is True

    def test_mismatched_passwords_rejected(self, test_user):
        client = APIClient()
        _request_code(client, test_user.email)
        code = _latest_code(test_user).code

        response = client.post(
            "/api/auth/password-reset/confirm/",
            {
                "email": test_user.email,
                "code": code,
                "new_password": "P@ssword1",
                "confirm_password": "P@ssword2",
            },
        )
        assert response.status_code == 400

    def test_weak_password_rejected(self, test_user):
        client = APIClient()
        _request_code(client, test_user.email)
        code = _latest_code(test_user).code

        response = client.post(
            "/api/auth/password-reset/confirm/",
            {
                "email": test_user.email,
                "code": code,
                "new_password": "12345678",
                "confirm_password": "12345678",
            },
        )
        assert response.status_code == 400

    def test_code_cannot_be_reused(self, test_user):
        client = APIClient()
        _request_code(client, test_user.email)
        code = _latest_code(test_user).code

        payload = {
            "email": test_user.email,
            "code": code,
            "new_password": "Primera$1",
            "confirm_password": "Primera$1",
        }
        assert client.post("/api/auth/password-reset/confirm/", payload).status_code == 200
        # segunda vez, el código ya está consumido
        response = client.post(
            "/api/auth/password-reset/confirm/",
            {**payload, "new_password": "Segunda$2", "confirm_password": "Segunda$2"},
        )
        assert response.status_code == 400


VERIFY_URL = "/api/auth/password-reset/verify/"
CONFIRM_URL = "/api/auth/password-reset/confirm/"
NEW_PASSWORD = "NuevaClave$123"


def _wrong(code):
    """Un código de 6 dígitos que seguro no es el real."""
    return "000000" if code != "000000" else "111111"


def _verify(client, email, code):
    return client.post(VERIFY_URL, {"email": email, "code": code})


def _confirm(client, email, code):
    return client.post(
        CONFIRM_URL,
        {
            "email": email,
            "code": code,
            "new_password": NEW_PASSWORD,
            "confirm_password": NEW_PASSWORD,
        },
    )


class TestPasswordResetBruteForce:
    """M-03: el límite de intentos es por email, lo comparten verify y confirm
    y pedir un código nuevo no lo reinicia."""

    def test_confirm_counts_wrong_codes(self, test_user, settings):
        client = APIClient()
        _request_code(client, test_user.email)
        code = _latest_code(test_user).code

        for _ in range(settings.PASSWORD_RESET_MAX_ATTEMPTS):
            _confirm(client, test_user.email, _wrong(code))

        response = _confirm(client, test_user.email, code)
        assert response.status_code == 429
        test_user.refresh_from_db()
        assert not test_user.check_password(NEW_PASSWORD)

    def test_verify_and_confirm_share_the_counter(self, test_user, settings):
        settings.PASSWORD_RESET_MAX_ATTEMPTS = 5
        client = APIClient()
        _request_code(client, test_user.email)
        code = _latest_code(test_user).code

        for _ in range(3):
            _verify(client, test_user.email, _wrong(code))
        for _ in range(2):
            _confirm(client, test_user.email, _wrong(code))

        assert _verify(client, test_user.email, code).status_code == 429

    def test_correct_code_is_rejected_after_verify_is_exhausted(self, test_user, settings):
        client = APIClient()
        _request_code(client, test_user.email)
        code = _latest_code(test_user).code

        for _ in range(settings.PASSWORD_RESET_MAX_ATTEMPTS):
            _verify(client, test_user.email, _wrong(code))

        assert _confirm(client, test_user.email, code).status_code == 429
        test_user.refresh_from_db()
        assert not test_user.check_password(NEW_PASSWORD)

    def test_reaching_the_limit_invalidates_the_code(self, test_user, settings):
        client = APIClient()
        _request_code(client, test_user.email)
        reset = _latest_code(test_user)

        for _ in range(settings.PASSWORD_RESET_MAX_ATTEMPTS):
            _verify(client, test_user.email, _wrong(reset.code))

        reset.refresh_from_db()
        assert reset.is_used is True

    def test_new_code_request_does_not_reset_the_counter(self, test_user, settings):
        settings.PASSWORD_RESET_MAX_ATTEMPTS = 5
        client = APIClient()
        _request_code(client, test_user.email)
        code = _latest_code(test_user).code
        for _ in range(3):
            _verify(client, test_user.email, _wrong(code))

        # pide otro código: el contador sigue en 3, no vuelve a 0
        _request_code(client, test_user.email)
        new_code = _latest_code(test_user).code
        for _ in range(2):
            _verify(client, test_user.email, _wrong(new_code))

        assert _verify(client, test_user.email, new_code).status_code == 429

    def test_locked_email_does_not_get_a_new_code(self, test_user, settings):
        client = APIClient()
        _request_code(client, test_user.email)
        code = _latest_code(test_user).code
        for _ in range(settings.PASSWORD_RESET_MAX_ATTEMPTS):
            _verify(client, test_user.email, _wrong(code))
        codes_before = PasswordReset.objects.filter(user=test_user).count()
        mails_before = len(mail.outbox)

        response = _request_code(client, test_user.email)

        # misma respuesta genérica de siempre, pero no se emite ni se manda nada
        assert response.status_code == 200
        assert response.data["detail"] == "Si el email existe, te enviamos un código."
        assert PasswordReset.objects.filter(user=test_user).count() == codes_before
        assert len(mail.outbox) == mails_before

    def test_some_failures_still_allow_a_legit_reset(self, test_user, settings):
        """Con menos fallos que el máximo, el flujo normal sigue andando y el
        confirm exitoso limpia el contador."""
        client = APIClient()
        _request_code(client, test_user.email)
        code = _latest_code(test_user).code
        for _ in range(settings.PASSWORD_RESET_MAX_ATTEMPTS - 1):
            _verify(client, test_user.email, _wrong(code))

        assert _verify(client, test_user.email, code).status_code == 200
        assert _confirm(client, test_user.email, code).status_code == 200
        test_user.refresh_from_db()
        assert test_user.check_password(NEW_PASSWORD)
        assert cache.get(f"password_reset_attempts:{test_user.email}") is None

    def test_ip_throttle_on_verify_and_confirm(self, settings):
        """Además del límite por email, un tope por IP: si no, se pueden probar
        muchos emails distintos desde el mismo lugar."""
        rates = settings.REST_FRAMEWORK["DEFAULT_THROTTLE_RATES"]
        limit = int(rates.get("password_reset_check", "30/hour").split("/")[0])
        client = APIClient()

        for i in range(limit):
            url = VERIFY_URL if i % 2 == 0 else CONFIRM_URL
            response = client.post(url, {"email": f"nadie{i}@test.com", "code": "123456"})
            assert response.status_code == 400, (i, response.data)

        response = _verify(client, "otro@test.com", "123456")
        assert response.status_code == 429
