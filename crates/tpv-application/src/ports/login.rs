//! Puerto de **login / auth / fichaje**.
//!
//! Operaciones **gruesas**: la verificación del PIN forma parte de cada operación y ocurre
//! dentro del adaptador — en local (`tpv-infra-sqlite`) con la cripto del dominio, o delegada
//! al worker (`tpv-infra-http`) en modo Handy, que la verifica server-side y nunca expone el
//! hash. Por eso el puerto no devuelve el `password_hash`.

use std::fmt;

use async_trait::async_trait;

use tpv_contracts::login::{LoginOk, PunchStatus, SetupPendiente, UserListItem};

use crate::error::{AppError, AppResult};

/// SEC-SESION · El token de la **sesión personal** que abre la nube cuando una Handy acierta el PIN
/// (o toca el nombre de quien entra sin PIN). Con él la nube sabe quién es y qué puede en cada
/// petición: va en la cabecera `X-Sesion-Personal` y vale sólo con la firma del aparato que lo
/// recibió.
///
/// Es una credencial: **no cruza a la webview** (no es un DTO de specta, RI-20/57) y su `Debug` no
/// la enseña, para que no acabe en `tracing` ni en Sentry. La Main no tiene ninguno: su login es
/// local y su rol en la nube es el del aparato.
#[derive(Clone, PartialEq, Eq)]
pub struct TokenSesionPersonal(String);

impl TokenSesionPersonal {
    pub fn new(token: impl Into<String>) -> Self {
        Self(token.into())
    }

    /// El token tal cual, para la cabecera. Nada más debería pedirlo.
    pub fn secreto(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for TokenSesionPersonal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("TokenSesionPersonal(«oculto»)")
    }
}

/// SEC-SESION · Lo que devuelve un login que ha entrado: los datos de la sesión, que ve la pantalla,
/// y la credencial de la nube (`None` en la Main, y en una Handy si el worker no la manda), que no.
#[derive(Debug, Clone)]
pub struct LoginConcedido {
    pub ok: LoginOk,
    pub sesion_personal: Option<TokenSesionPersonal>,
}

impl LoginConcedido {
    /// Un login local, sin sesión en la nube (la Main).
    pub fn local(ok: LoginOk) -> Self {
        Self { ok, sesion_personal: None }
    }
}

#[async_trait]
pub trait LoginRepository: Send + Sync {
    /* Lecturas */
    async fn list_login_users(&self) -> AppResult<Vec<UserListItem>>;
    /// ¿Hay un usuario con el setup inicial pendiente? Lectura sin sesión: decide la primera
    /// pantalla del arranque.
    async fn setup_pendiente(&self) -> AppResult<SetupPendiente>;
    async fn get_today_punch_status(&self, id_usuario: &str) -> AppResult<PunchStatus>;

    /* Operaciones que verifican el PIN dentro del adaptador */
    /// Verifica el PIN y devuelve los datos de sesión y, en la Handy, la credencial de la sesión
    /// personal que la nube acaba de abrir (SEC-SESION). El adaptador no la guarda: la instala el
    /// comando junto con la sesión, y sólo si el login termina bien.
    async fn login(&self, id_usuario: &str, pin: &str) -> AppResult<LoginConcedido>;

    /// SEC-SESION · Cierra en la nube la sesión personal de ese token (`POST /v1/login/logout`). Se
    /// manda **ese** token, el que se acaba de quitar, y no el que haya puesto cuando salga: si
    /// otra persona ha entrado entretanto, su sesión no se toca. Por defecto no hace nada: la Main
    /// no abre sesiones en la nube.
    async fn cerrar_sesion_personal(&self, _token: &TokenSesionPersonal) -> AppResult<()> {
        Ok(())
    }

    /// Nº de intentos de PIN fallidos consecutivos del usuario (0 si no hay racha). Por defecto 0:
    /// los adaptadores que no lo rastrean (p. ej. HTTP/Handy) no disparan el aviso de seguridad.
    async fn intentos_fallidos(&self, _id_usuario: &str) -> AppResult<i64> {
        Ok(0)
    }

    /// Comprueba el email y aplica el setup inicial (cambia PIN + email). El permiso es
    /// `Requiere_Setup = 1`, que se apaga al aplicarlo: la operación se cierra sola tras el primer
    /// uso.
    ///
    /// REV-06: **es de la Main, y por defecto falla** —igual que `restablecer_pin_admin`—, así que
    /// la Handy no lo implementa. Lo hacía, contra una ruta del worker que verificaba el PIN sin
    /// límite de intentos: diez mil combinaciones y el PIN del administrador. Y no cubría ningún
    /// caso real, porque una Handy no puede llegar aquí — una Main con el setup pendiente no pasa
    /// de su propia pantalla de setup (`App.tsx`), así que no llega a Configuración y no puede
    /// vincular ninguna Handy.
    async fn complete_initial_setup(
        &self,
        _id_usuario: &str,
        _pin_nuevo: &str,
    ) -> AppResult<()> {
        Err(AppError::validation(
            "El PIN inicial se elige desde el TPV principal",
        ))
    }

    /// Verifica el PIN y aplica, en una sola escritura, el fichaje (`tipo`: `entrada` o `salida`) y
    /// el turno partido del día (`turno_partido`); al menos uno de los dos. Devuelve el estado de la
    /// jornada.
    ///
    /// SEC-SESION (9.8): el turno partido se escribe ANTES de mirar qué parte toca, en el día del
    /// fichaje (hoy en una entrada; el de la jornada en curso en una salida o sin fichaje), y no se
    /// puede quitar con una segunda parte registrada: entonces no se escribe nada, tampoco el fichaje.
    async fn punch(
        &self,
        id_usuario: &str,
        pin: &str,
        tipo: Option<&str>,
        turno_partido: Option<bool>,
    ) -> AppResult<PunchStatus>;

    /// Fija un PIN nuevo a un **administrador activo** tras recuperar el acceso por correo
    /// (LOGIN-07). No pide el PIN actual: quien autoriza es el código que la nube acaba de dar por
    /// bueno. Sólo tiene sentido donde el PIN se guarda, que es la Main; por defecto falla, y eso es
    /// lo que hace la Handy.
    async fn restablecer_pin_admin(&self, _id_usuario: &str, _pin_nuevo: &str) -> AppResult<()> {
        Err(AppError::validation("El PIN se recupera desde el TPV principal"))
    }

    // SEC-SESION (9.8): aquí estaba `set_turno_partido`, que cambiaba la casilla sin PIN y con el
    // usuario de los argumentos: cualquiera le marcaba el turno partido a cualquiera. Va en `punch`.
}
