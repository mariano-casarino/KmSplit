import base64
import json
import logging
import time
import traceback

from django.conf import settings
from django.contrib.auth.password_validation import validate_password
from django.core.cache import cache
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import transaction
from django.utils import timezone
from google.auth.transport import requests
from google.oauth2 import id_token
from rest_framework import generics, permissions, status
from rest_framework.exceptions import AuthenticationFailed, ValidationError
from rest_framework.response import Response
from rest_framework.throttling import ScopedRateThrottle
from rest_framework.views import APIView
from rest_framework_simplejwt.exceptions import TokenError
from rest_framework_simplejwt.tokens import RefreshToken
from rest_framework_simplejwt.views import TokenObtainPairView, TokenRefreshView

from core.emails import password_reset_email, welcome_email
from core.mail import send_templated_email

from .models import PasswordReset, User
from .serializers import (
    ChangePasswordSerializer,
    GoogleLoginSerializer,
    ProfileUpdateSerializer,
    RegisterSerializer,
    SessionRefreshSerializer,
    UserSerializer,
)

MAX_LOGIN_ATTEMPTS = 5
LOCKOUT_SECONDS = 15 * 60  # 15 minutos
REFRESH_COOKIE_NAME = "kmsplit_refresh"

# Lo que quiere decir que un refresh token ya no sirve: vencido, mal formado o en
# la blacklist, con la contraseña cambiada, o de un usuario inactivo o borrado.
INVALID_SESSION_ERRORS = (TokenError, AuthenticationFailed, ValidationError, User.DoesNotExist)

logger = logging.getLogger(__name__)


def _set_refresh_cookie(response, refresh_token: str, remember: bool = True) -> None:
    """
    Guarda el refresh token en una cookie httpOnly.

    Con remember=True la cookie es persistente y dura REFRESH_TOKEN_LIFETIME
    (7 días) desde la última actividad -- al rotar en cada refresh, el reloj
    vuelve a partir de cero (sesión deslizante). Con remember=False la cookie
    es de sesión (sin Max-Age): dura hasta que el usuario cierra el navegador.
    """
    secure = settings.COOKIE_SECURE
    samesite = settings.COOKIE_SAMESITE
    # Django lanza ValueError si SameSite="None" sin Secure. Nunca dejamos que
    # eso rompa el login: si no hay Secure configurado, bajamos a Lax.
    if samesite == "None" and not secure:
        samesite = "Lax"
    response.set_cookie(
        REFRESH_COOKIE_NAME,
        refresh_token,
        max_age=(
            int(settings.SIMPLE_JWT["REFRESH_TOKEN_LIFETIME"].total_seconds()) if remember else None
        ),
        httponly=True,
        secure=secure,
        samesite=samesite,
        path="/api/auth/",
    )


def _clear_refresh_cookie(response) -> None:
    response.delete_cookie(REFRESH_COOKIE_NAME, path="/api/auth/")


def _session_response(refresh: RefreshToken, remember: bool, **extra) -> Response:
    """
    La respuesta de todo lo que abre o renueva una sesión: login, Google, refresh
    y cambio de contraseña.

    El refresh lleva la elección de "mantener sesión iniciada", para que siga
    después de rotar, y va siempre en la cookie. En el body va solo si se eligió
    mantenerla: es el respaldo para la PWA de iOS, donde la cookie se limpia al
    relanzar la app. Si no, la sesión tiene que terminar cuando se va la cookie.
    """
    refresh["kmsplit_remember"] = remember
    data = {**extra, "access": str(refresh.access_token)}
    if remember:
        data["refresh"] = str(refresh)
    response = Response(data)
    _set_refresh_cookie(response, str(refresh), remember=remember)
    return response


def _refresh_from_request(request) -> str | None:
    """El refresh token del pedido: la cookie httpOnly (primario) o el body
    (respaldo para la PWA de iOS, donde la cookie se limpia al relanzarla)."""
    return (
        request.COOKIES.get(REFRESH_COOKIE_NAME)
        or str(request.data.get("refresh") or "").strip()
        or None
    )


def _remember_from_token(refresh_token: str | None) -> bool:
    """
    Lee del refresh token si el usuario eligió mantener la sesión iniciada. No
    lo valida: sirve también con uno que ya rotó. Sin token, o si no se puede
    leer, False. Un token sin el claim (emitido antes de esta feature) cuenta
    como True.
    """
    try:
        # JWT = header.payload.signature
        payload = refresh_token.split(".")[1]
        padded = payload + "=" * (-len(payload) % 4)
        claims = json.loads(base64.urlsafe_b64decode(padded))
        return bool(claims.get("kmsplit_remember", True))
    except Exception:
        return False


def _parse_remember(value) -> bool:
    """
    Normaliza el flag "remember" independientemente de cómo llegue:

      - JSON  : True / False  (bool)
      - query : "true" / "false" (str)
      - form  : ["False"] (lista, DRF decodifica así los campos repetidos)

    Si falta el campo, por defecto True (sesión persistente de 7 días).
    """
    if isinstance(value, list):
        value = value[0] if value else ""
    if isinstance(value, str):
        return value.strip().lower() not in ("", "0", "false", "no", "off")
    return bool(value)


class RegisterView(generics.CreateAPIView):
    """POST /api/auth/register/ — alta de usuario. No requiere estar logueado."""

    queryset = User.objects.all()
    serializer_class = RegisterSerializer
    permission_classes = [permissions.AllowAny]
    throttle_classes = [ScopedRateThrottle]
    throttle_scope = "register"

    def perform_create(self, serializer):
        user = serializer.save()
        # Bienvenida: qué se puede hacer en la app y por qué existe. Si el mail
        # falla, el usuario ya quedó creado igual (send_templated_email no
        # levanta).
        send_templated_email(welcome_email, to_email=user.email, name=user.name)


class LockedLoginView(TokenObtainPairView):
    """
    POST /api/auth/login/ — abre la sesión (ver _session_response). Bloquea la
    cuenta por un rato tras varios intentos fallidos.
    """

    throttle_classes = [ScopedRateThrottle]
    throttle_scope = "login"

    def post(self, request, *args, **kwargs):
        email = (request.data.get("email") or "").strip().lower()
        attempts_key = f"login_attempts:{email}"
        lockout_key = f"login_lockout_until:{email}"

        if email:
            lockout_until = cache.get(lockout_key)
            if lockout_until:
                remaining = max(0, int(lockout_until - time.time()))
                if remaining > 0:
                    return Response(
                        {
                            "detail": "Demasiados intentos fallidos. Probá de nuevo más tarde.",
                            "retry_after_seconds": remaining,
                        },
                        status=status.HTTP_429_TOO_MANY_REQUESTS,
                    )
                cache.delete(lockout_key)
                cache.delete(attempts_key)

        try:
            response = super().post(request, *args, **kwargs)
        except Exception:
            if email:
                attempts = cache.get(attempts_key, 0) + 1
                cache.set(attempts_key, attempts, timeout=LOCKOUT_SECONDS)
                if attempts >= MAX_LOGIN_ATTEMPTS:
                    cache.set(lockout_key, time.time() + LOCKOUT_SECONDS, timeout=LOCKOUT_SECONDS)
            raise

        if email:
            cache.delete(attempts_key)
            cache.delete(lockout_key)

        remember = _parse_remember(request.data.get("remember", True))
        return _session_response(RefreshToken(response.data["refresh"]), remember)


class GoogleLoginView(APIView):
    """
    POST /api/auth/google/ — inicia sesión (o registra) con la cuenta de Google.

    Body: {"credential": "<id_token de Google Sign-In>", "remember": true}

    Flujo:
      1. Si GOOGLE_CLIENT_ID no está configurado en el servidor -> 503.
      2. Verifica criptográficamente el id_token (firma, audiencia, emisor).
      3. Busca la cuenta por email. Si no existe, la crea (con la foto de
         Google como avatar). Si existe, entra a esa MISMA cuenta y carga todo
         lo que ya tenía (viajes, grupos, vehículos).
      4. Sincroniza la foto de Google: solo sobrescribe avatar_url si el
         usuario no tiene foto propia (vacía) o si la actual todavía es la que
         vino de Google. Si la cambió dentro de la app, se respeta.
      5. Emite el mismo par access+refresh (y cookie httpOnly) del login.
    """

    permission_classes = [permissions.AllowAny]

    def post(self, request):
        client_id = settings.GOOGLE_CLIENT_ID
        if not client_id:
            return Response(
                {"detail": "El login con Google no está habilitado en este servidor."},
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )

        serializer = GoogleLoginSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)

        try:
            info = id_token.verify_oauth2_token(
                serializer.validated_data["credential"],
                requests.Request(),
                client_id,
                clock_skew_in_seconds=settings.GOOGLE_CLOCK_SKEW_SECONDS,
            )
        except ValueError as exc:
            # La librería rechaza por varias razones: firma inválida, audiencia
            # distinta a nuestro client_id, token vencido, issuer inesperado o
            # reloj del servidor corrido ("Token used too early/late").
            # Loggeamos el motivo para poder diagnosticar (sin revelarlo al
            # usuario ni al frontend).
            logger.warning("Login con Google rechazado (client_id=%s): %s", client_id, exc)
            return Response(
                {"detail": "La credencial de Google no es válida."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Rechazamos cuentas con email sin verificar: evita hacerse pasar por
        # un email sin confirmar en Google.
        if not info.get("email_verified"):
            return Response(
                {"detail": "Verificá tu email en Google para poder iniciar sesión."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        email = (info.get("email") or "").strip()
        if not email:
            return Response(
                {"detail": "La cuenta de Google no tiene email asociado."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        picture = (info.get("picture") or "").strip()
        # Solo URLs de imagen remotas. Nunca guardamos otra cosa en el avatar.
        if not picture.startswith(("http://", "https://")):
            picture = ""

        google_name = (info.get("name") or info.get("given_name") or email.split("@")[0]).strip()
        first_name = (info.get("given_name") or "").strip()
        last_name = (info.get("family_name") or "").strip()

        try:
            user = User.objects.get_by_natural_key(email)
        except User.DoesNotExist:
            if User.objects.matching_email(email).exists():
                # Más de una cuenta y ninguna coincide exacto: no se elige una
                # al azar ni se crea otra.
                return Response(
                    {"detail": "No pudimos iniciar sesión con Google."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            user = None

        if user is None:
            # Cuenta nueva creada desde Google (sin password: la clave que genera
            # Django es inutilizable, el acceso es vía Google).
            user = User.objects.create_user(
                email=email,
                name=google_name or first_name or "Usuario",
                first_name=first_name,
                last_name=last_name,
                avatar_url=picture,
                google_picture=picture,
            )
            # Cuenta recién creada: es su primera vez, van los mismos comandos
            # de bienvenida que en el registro por email.
            send_templated_email(welcome_email, to_email=user.email, name=user.name)
        else:
            # Cuenta existente: se vincula por email y se actualizan los datos
            # de Google que falten, respetando lo que el usuario tocó en la app.
            fields = {}
            prev_picture = user.google_picture
            if picture and picture != prev_picture:
                fields["google_picture"] = picture
                # la foto mostrada solo se pisa si no hay una foto propia o si
                # la actual es todavía la foto que vino de Google
                if not user.avatar_url or user.avatar_url == prev_picture:
                    fields["avatar_url"] = picture
            if not user.name:
                fields["name"] = google_name or first_name or "Usuario"
            if not user.first_name:
                fields["first_name"] = first_name
            if not user.last_name:
                fields["last_name"] = last_name
            if fields:
                for key, value in fields.items():
                    setattr(user, key, value)
                user.save(update_fields=list(fields))

        remember = _parse_remember(request.data.get("remember", True))
        return _session_response(RefreshToken.for_user(user), remember)


class CookieTokenRefreshView(TokenRefreshView):
    """
    POST /api/auth/refresh/ — renueva la sesión: invalida el refresh token que
    llega (en la cookie o, si falta, en el body) y entrega uno nuevo.

    401 quiere decir una sola cosa: esa sesión ya no sirve, y se borra la cookie.
    Cualquier otra falla es nuestra (la base, por ejemplo) y no dice nada de la
    sesión: 503, que el frontend reintenta, sin tocar la cookie.
    """

    def post(self, request, *args, **kwargs):
        refresh_token = _refresh_from_request(request)
        if not refresh_token:
            return Response(
                {"detail": "No hay sesión activa."}, status=status.HTTP_401_UNAUTHORIZED
            )

        try:
            return self._renew(refresh_token)
        except INVALID_SESSION_ERRORS:
            response = Response(
                {"detail": "La sesión expiró. Volvé a iniciar sesión."},
                status=status.HTTP_401_UNAUTHORIZED,
            )
            _clear_refresh_cookie(response)
            return response
        except Exception as exc:
            self._log_failure(exc)
            return Response(
                {"detail": "No pudimos renovar la sesión. Probá de nuevo en un momento."},
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )

    @staticmethod
    @transaction.atomic
    def _renew(refresh_token: str) -> Response:
        """En una sola transacción: si algo falla antes de tener lista la
        respuesta, el refresh viejo no queda invalidado y se puede reintentar."""
        serializer = SessionRefreshSerializer(data={"refresh": refresh_token})
        serializer.is_valid(raise_exception=True)
        return _session_response(
            RefreshToken(serializer.validated_data["refresh"]),
            remember=_remember_from_token(refresh_token),
        )

    @staticmethod
    def _log_failure(exc: Exception) -> None:
        """Del mensaje va solo la primera línea: las que siguen pueden traer la
        fila que rechazó la base, y ahí está el token."""
        message = str(exc).split("\n", 1)[0]
        where = "".join(traceback.format_tb(exc.__traceback__))
        logger.error(
            "No se pudo renovar una sesión. %s: %s\n%s", type(exc).__name__, message, where
        )


class LogoutView(APIView):
    """
    POST /api/auth/logout/ — invalida el refresh token actual (blacklist) y
    borra la cookie. Se permite sin estar autenticado con JWT porque, en
    este punto, lo único que nos importa es la cookie -- si no hay sesión
    real, simplemente no hay nada que invalidar.
    """

    permission_classes = [permissions.AllowAny]

    def post(self, request):
        refresh_token = _refresh_from_request(request)
        if refresh_token:
            try:
                RefreshToken(refresh_token).blacklist()
            except TokenError:
                pass  # ya estaba vencido o ya en blacklist, no importa

        response = Response({"detail": "Sesión cerrada."})
        _clear_refresh_cookie(response)
        return response


class MeView(APIView):
    """GET/PUT /api/auth/me/ — perfil del usuario logueado (según el token).
    GET lo devuelve; PUT edita apodo (name), nombre, apellido y foto de perfil
    (avatar_url). El email es de solo lectura."""

    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        return Response(UserSerializer(request.user).data)

    def put(self, request):
        serializer = ProfileUpdateSerializer(
            request.user,
            data=request.data,
            context={"request": request},
        )
        serializer.is_valid(raise_exception=True)
        serializer.save()
        return Response(UserSerializer(request.user).data)


class ChangePasswordView(APIView):
    """POST /api/auth/change-password/ — cambia la contraseña del usuario
    logueado. Requiere la contraseña actual y valida la nueva.

    El cambio cierra todas las sesiones de la cuenta. A la que lo pidió se le
    devuelve un par de tokens nuevo (y la cookie), con la misma elección de
    "mantener sesión iniciada" que tenía."""

    permission_classes = [permissions.IsAuthenticated]

    def post(self, request):
        serializer = ChangePasswordSerializer(
            data=request.data,
            context={"user": request.user},
        )
        serializer.is_valid(raise_exception=True)
        request.user.set_password(serializer.validated_data["new_password"])
        request.user.save(update_fields=["password"])

        remember = _remember_from_token(_refresh_from_request(request))
        return _session_response(
            RefreshToken.for_user(request.user), remember, detail="Contraseña actualizada."
        )


class UserDetailView(APIView):
    """GET /api/auth/users/{id}/ — datos de un usuario (nombre, email), solo si
    es uno mismo o alguien con quien se comparte grupo. Si no, 404 igual que
    un id inexistente."""

    permission_classes = [permissions.IsAuthenticated]

    def get(self, request, pk):
        users = User.objects.filter(pk=pk)
        if pk != request.user.pk:
            # cualquier membresía del otro (activa o no: el autor de un viaje
            # viejo puede haberse ido) en un grupo donde quien pregunta está activo
            users = users.filter(
                memberships__group__members__user=request.user,
                memberships__group__members__is_active=True,
            )
        user = users.first()
        if user is None:
            return Response({"detail": "Usuario no encontrado."}, status=status.HTTP_404_NOT_FOUND)
        return Response(UserSerializer(user).data)


def _get_latest_valid_reset(email):
    """Devuelve el PasswordReset vigente del usuario (si existe), o None."""
    try:
        user = User.objects.get_by_natural_key(email)
    except User.DoesNotExist:
        return None
    try:
        latest = user.password_resets.filter(is_used=False).latest("created_at")
    except PasswordReset.DoesNotExist:
        return None
    if latest.is_expired:
        return None
    return latest


def _attempts_key(email):
    return f"password_reset_attempts:{email.strip().lower()}"


TOO_MANY_RESET_ATTEMPTS = "Demasiados intentos. Esperá una hora y pedí un código nuevo."


def _reset_locked(email):
    return cache.get(_attempts_key(email), 0) >= settings.PASSWORD_RESET_MAX_ATTEMPTS


def _register_failed_reset_attempt(email):
    """Suma un código fallido al contador del email (lo comparten verify y
    confirm). La ventana corre desde el primer fallo: `add` solo crea la clave
    y `incr` no renueva el vencimiento. Al llegar al máximo se invalida el
    código vigente. Devuelve True si el email quedó bloqueado."""
    key = _attempts_key(email)
    cache.add(key, 0, timeout=settings.PASSWORD_RESET_LOCK_MINUTES * 60)
    try:
        attempts = cache.incr(key)
    except ValueError:  # venció justo entre add e incr
        cache.set(key, 1, timeout=settings.PASSWORD_RESET_LOCK_MINUTES * 60)
        attempts = 1

    if attempts < settings.PASSWORD_RESET_MAX_ATTEMPTS:
        return False
    PasswordReset.objects.filter(user__in=User.objects.matching_email(email), is_used=False).update(
        is_used=True, used_at=timezone.now()
    )
    return True


def _too_many_reset_attempts():
    return Response(
        {"detail": TOO_MANY_RESET_ATTEMPTS},
        status=status.HTTP_429_TOO_MANY_REQUESTS,
    )


class PasswordResetRequestView(APIView):
    """
    POST /api/auth/password-reset/request/  body: {"email": "..."}
    Genera un código de 6 dígitos, lo guarda y lo envía por email.

    Devuelve siempre 200 aunque el email no exista (para no revelar qué
    cuentas están registradas). El reset se limita por throttle.
    """

    permission_classes = [permissions.AllowAny]
    throttle_classes = [ScopedRateThrottle]
    throttle_scope = "register"  # reutilizamos una tasa por email/h

    def post(self, request):
        email = (request.data.get("email") or "").strip()

        # con el email bloqueado no se emite otro código (si no, pedir uno
        # nuevo permitiría seguir probando); la respuesta es la de siempre
        if _reset_locked(email):
            return Response({"detail": "Si el email existe, te enviamos un código."})

        try:
            user = User.objects.get_by_natural_key(email)
        except User.DoesNotExist:
            # mimo: mismo mensaje de éxito, pero no se envía nada
            return Response({"detail": "Si el email existe, te enviamos un código."})

        # invalidar códigos anteriores sin usar del mismo usuario (el contador
        # de intentos NO se reinicia: solo lo limpia un confirm exitoso)
        user.password_resets.filter(is_used=False).update(is_used=True, used_at=timezone.now())

        reset = PasswordReset.objects.create(
            user=user,
            code=PasswordReset.generate_code(),
            expires_at=timezone.now()
            + timezone.timedelta(minutes=settings.PASSWORD_RESET_CODE_TTL_MINUTES),
        )

        try:
            send_templated_email(
                password_reset_email,
                to_email=user.email,
                name=user.name,
                code=reset.code,
                ttl_minutes=settings.PASSWORD_RESET_CODE_TTL_MINUTES,
            )
        except Exception:
            # send_templated_email ya no levanta por fallos del proveedor, pero
            # un error inesperado (plantilla, settings) tampoco debe tumbar el
            # endpoint ni revelar al usuario que la cuenta existe.
            logger.exception(
                "No se pudo preparar el mail de reset para %s (EMAIL_HOST=%s)",
                user.email,
                settings.EMAIL_HOST,
            )

        return Response({"detail": "Si el email existe, te enviamos un código."})


class PasswordResetVerifyView(APIView):
    """
    POST /api/auth/password-reset/verify/  body: {"email": "...", "code": "123456"}
    Valida que el código sea correcto, esté vigente y no se hayan agotado
    los intentos. Devuelve ok o un mensaje de error.
    """

    permission_classes = [permissions.AllowAny]
    throttle_classes = [ScopedRateThrottle]
    throttle_scope = "password_reset_check"

    def post(self, request):
        email = (request.data.get("email") or "").strip()
        code = (request.data.get("code") or "").strip()

        if _reset_locked(email):
            return _too_many_reset_attempts()

        reset = _get_latest_valid_reset(email)
        if reset is None or reset.code != code:
            if _register_failed_reset_attempt(email):
                return _too_many_reset_attempts()
            return Response(
                {"detail": "Código incorrecto o vencido."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        return Response({"valid": True})


class PasswordResetConfirmView(APIView):
    """
    POST /api/auth/password-reset/confirm/  body:
    {"email": "...", "code": "123456", "new_password": "...", "confirm_password": "..."}
    Revisa el código una vez más y, si es válido, setea la nueva contraseña
    y consume el código (no se puede reutilizar). Cierra todas las sesiones de
    la cuenta y borra la cookie de la que hubiera en este navegador.
    """

    permission_classes = [permissions.AllowAny]
    throttle_classes = [ScopedRateThrottle]
    throttle_scope = "password_reset_check"

    def post(self, request):
        email = (request.data.get("email") or "").strip()
        code = (request.data.get("code") or "").strip()
        new_password = request.data.get("new_password")
        confirm_password = request.data.get("confirm_password")

        if _reset_locked(email):
            return _too_many_reset_attempts()

        reset = _get_latest_valid_reset(email)
        if reset is None or reset.code != code:
            if _register_failed_reset_attempt(email):
                return _too_many_reset_attempts()
            return Response(
                {"detail": "Código incorrecto o vencido. Pedí uno nuevo."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        if not new_password or not confirm_password:
            return Response(
                {"detail": "Completá la nueva contraseña y su confirmación."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        if new_password != confirm_password:
            return Response(
                {"detail": "Las contraseñas no coinciden."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        try:
            validate_password(new_password, user=reset.user)
        except DjangoValidationError as exc:
            return Response(
                {"detail": " ".join(exc.messages)},
                status=status.HTTP_400_BAD_REQUEST,
            )

        reset.user.set_password(new_password)
        reset.user.save()

        reset.is_used = True
        reset.used_at = timezone.now()
        reset.save(update_fields=["is_used", "used_at"])

        # invalidar códigos residuales del mismo usuario
        reset.user.password_resets.filter(is_used=False).update(
            is_used=True, used_at=timezone.now()
        )
        cache.delete(_attempts_key(email))

        response = Response({"detail": "Contraseña actualizada. Ya podés iniciar sesión."})
        _clear_refresh_cookie(response)
        return response
