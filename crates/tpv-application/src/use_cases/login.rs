//! Casos de uso de login / auth / fichaje. Validan/normalizan la entrada y delegan en el
//! puerto, que verifica el PIN dentro del adaptador (local o nube). Las escrituras "OK"
//! devuelven `()` (el comando mapea).

use tpv_contracts::login::{
    CompleteInitialSetupInput, LoginUserArgs, PunchInput, PunchStatus, PunchStatusArgs,
    SetupPendiente, UserListItem,
};
use tpv_domain::login::{pin_de_teclado, validar_fichaje};
use tpv_domain::notificaciones::{Destino, NuevaNotificacion, Severidad, ADMIN_ROL_ID};

use crate::error::{AppError, AppResult};
use crate::ports::login::{LoginConcedido, LoginRepository, TokenSesionPersonal};
use crate::ports::notificaciones::Notifier;

/// Umbral de intentos de PIN fallidos consecutivos que dispara el aviso de seguridad.
const UMBRAL_LOGIN_FALLIDOS: i64 = 5;

pub async fn list_login_users(repo: &dyn LoginRepository) -> AppResult<Vec<UserListItem>> {
    repo.list_login_users().await
}

pub async fn setup_pendiente(repo: &dyn LoginRepository) -> AppResult<SetupPendiente> {
    repo.setup_pendiente().await
}

/// Verifica el PIN y la regla del fichaje (RI-83). Devuelve, con los datos de la sesión, la
/// credencial de la sesión personal que la nube abre a una Handy (SEC-SESION): la instala el
/// comando con la sesión.
///
/// Si RI-83 no deja entrar, la sesión que la nube acaba de abrir sobra: se le da a `cerrar_aparte`,
/// que la cierra en la nube SIN que el login la espere (el comando la lanza en segundo plano, como
/// el `logout`). Ese camino casi sólo se da por un fallo de red al leer el fichaje —la nube ya aplica
/// RI-83 antes de abrirla—, y esperar al cierre por la misma red doblaba lo que tardaba el error. Sin
/// red, la sesión de la nube caduca sola.
pub async fn login_user(
    repo: &dyn LoginRepository,
    notifier: Option<&dyn Notifier>,
    args: LoginUserArgs,
    cerrar_aparte: &(dyn Fn(TokenSesionPersonal) + Send + Sync),
) -> AppResult<LoginConcedido> {
    let res = repo.login(&args.id_usuario, &args.pin).await;

    // Aviso de seguridad a admins EXACTAMENTE al alcanzar el umbral de fallos consecutivos (una vez
    // por racha; el 6º, 7º… no re-emiten, y un login correcto resetea el contador). Best-effort.
    if res.is_err() {
        if let Some(notifier) = notifier {
            if let Ok(n) = repo.intentos_fallidos(&args.id_usuario).await {
                if n == UMBRAL_LOGIN_FALLIDOS {
                    let _ = notifier
                        .emitir(NuevaNotificacion {
                            tipo: "login_fallidos".to_string(),
                            severidad: Severidad::Aviso,
                            titulo: "Varios intentos de acceso fallidos".to_string(),
                            cuerpo: Some(format!(
                                "Se han registrado {UMBRAL_LOGIN_FALLIDOS} intentos de PIN fallidos seguidos."
                            )),
                            destino: Destino::Rol(ADMIN_ROL_ID.to_string()),
                            accion: None,
                            payload: None,
                            clave_dedupe: None,
                            expira_en: None,
                        })
                        .await;
                }
            }
        }
    }

    let concedido = res?;
    // El comando establece la sesión sólo cuando este caso de uso termina correctamente.
    // Se consulta tras verificar el PIN, también si el frontend invoca directamente por IPC.
    if let Err(e) = acceso_por_fichaje(repo, &concedido.ok.id_usuario).await {
        // SEC-SESION: la nube ya la abrió; no se deja viva una sesión que nadie va a usar. Sin esperar.
        if let Some(token) = concedido.sesion_personal {
            cerrar_aparte(token);
        }
        return Err(e);
    }
    Ok(concedido)
}

/// RI-83: con la jornada de hoy, ¿puede entrar? La nube lo comprueba también antes de abrir la
/// sesión personal de una Handy (SEC-SESION), con la misma tabla de casos.
async fn acceso_por_fichaje(repo: &dyn LoginRepository, id_usuario: &str) -> AppResult<()> {
    let estado = repo.get_today_punch_status(id_usuario).await?;
    let primera = estado.partes.iter().find(|p| p.parte == 1);
    let segunda = estado.partes.iter().find(|p| p.parte == 2);
    tpv_domain::login::validar_acceso_por_fichaje(
        primera.is_some_and(|p| p.entrada.is_some()),
        primera.is_some_and(|p| p.salida.is_some()),
        estado.turno_partido == 1,
        segunda.is_some_and(|p| p.entrada.is_some()),
    ).map_err(AppError::validation)
}

/// SEC-SESION · Cierra en la nube la sesión personal de ese token. Ni bloquea a quien sale ni puede
/// fallar: sin red, la sesión caduca sola en la nube (por inactividad o por su tope), y lo que
/// importa —que este equipo deje de mandarla— ya ha pasado al quitarla.
pub async fn cerrar_sesion_personal(repo: &dyn LoginRepository, token: &TokenSesionPersonal) {
    let _ = repo.cerrar_sesion_personal(token).await;
}

pub async fn get_today_punch_status(
    repo: &dyn LoginRepository,
    args: PunchStatusArgs,
) -> AppResult<PunchStatus> {
    repo.get_today_punch_status(&args.id_usuario).await
}

pub async fn complete_initial_setup(
    repo: &dyn LoginRepository,
    input: CompleteInitialSetupInput,
) -> AppResult<()> {
    // RI-63: el mismo PIN que se puede teclear en el login, no sólo «al menos 4».
    let pin_nuevo = pin_de_teclado(&input.pin_nuevo).map_err(AppError::validation)?;

    if input.id_usuario.trim().is_empty() {
        return Err(AppError::validation("Falta el usuario."));
    }

    repo.complete_initial_setup(&input.id_usuario, &pin_nuevo).await
}

/// Fichar, y con el fichaje o sin él, la casilla del turno partido (SEC-SESION 9.8): las dos cosas
/// van con el PIN y su freno, en una sola escritura. Sin fichaje ni casilla no hay nada que hacer.
pub async fn punch(repo: &dyn LoginRepository, input: PunchInput) -> AppResult<PunchStatus> {
    if input.id_usuario.trim().is_empty() {
        return Err(AppError::validation("Falta el usuario."));
    }

    let tipo = validar_fichaje(input.tipo.as_deref(), input.turno_partido)
        .map_err(AppError::validation)?;

    repo.punch(&input.id_usuario, &input.pin, tipo.as_deref(), input.turno_partido)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use std::sync::Mutex;

    struct FakeLogin {
        fallidos: i64,
    }
    #[async_trait]
    impl LoginRepository for FakeLogin {
        async fn list_login_users(&self) -> AppResult<Vec<UserListItem>> {
            Ok(vec![])
        }
        async fn setup_pendiente(&self) -> AppResult<SetupPendiente> {
            unimplemented!("no usado")
        }
        async fn get_today_punch_status(&self, _: &str) -> AppResult<PunchStatus> {
            unimplemented!("no usado")
        }
        async fn login(&self, _: &str, _: &str) -> AppResult<LoginConcedido> {
            Err(AppError::validation("PIN incorrecto"))
        }
        async fn intentos_fallidos(&self, _: &str) -> AppResult<i64> {
            Ok(self.fallidos)
        }
        async fn complete_initial_setup(&self, _: &str, _: &str) -> AppResult<()> {
            unimplemented!("no usado")
        }
        async fn punch(&self, _: &str, _: &str, _: Option<&str>, _: Option<bool>) -> AppResult<PunchStatus> {
            unimplemented!("no usado")
        }
    }

    #[derive(Default)]
    struct FakeNotifier {
        emitidas: Mutex<Vec<NuevaNotificacion>>,
    }
    #[async_trait]
    impl Notifier for FakeNotifier {
        async fn emitir(&self, n: NuevaNotificacion) -> AppResult<String> {
            self.emitidas.lock().unwrap().push(n);
            Ok("n".into())
        }
        async fn resolver_por_clave(&self, _: &str) -> AppResult<bool> {
            Ok(false)
        }
    }

    #[tokio::test]
    async fn login_emite_aviso_al_quinto_fallo() {
        let repo = FakeLogin { fallidos: 5 };
        let notifier = FakeNotifier::default();
        let args = LoginUserArgs { id_usuario: "u1".into(), pin: "0000".into() };
        assert!(login_user(&repo, Some(&notifier), args, &|_| {}).await.is_err());

        let e = notifier.emitidas.lock().unwrap();
        assert_eq!(e.len(), 1);
        assert_eq!(e[0].tipo, "login_fallidos");
        assert_eq!(e[0].destino, Destino::Rol(ADMIN_ROL_ID.to_string()));
    }

    #[tokio::test]
    async fn login_no_emite_antes_del_umbral() {
        let repo = FakeLogin { fallidos: 4 };
        let notifier = FakeNotifier::default();
        let args = LoginUserArgs { id_usuario: "u1".into(), pin: "0000".into() };
        assert!(login_user(&repo, Some(&notifier), args, &|_| {}).await.is_err());
        assert!(notifier.emitidas.lock().unwrap().is_empty());
    }

    /// SEC-SESION: una nube que acepta el PIN y abre una sesión personal, con la jornada de hoy que
    /// se le diga. Anota qué sesiones le mandan cerrar; cerrarlas no contesta nunca (sin red).
    struct NubeQueAbre {
        fichado: bool,
        cerradas: Mutex<Vec<TokenSesionPersonal>>,
    }
    #[async_trait]
    impl LoginRepository for NubeQueAbre {
        async fn list_login_users(&self) -> AppResult<Vec<UserListItem>> {
            Ok(vec![])
        }
        async fn setup_pendiente(&self) -> AppResult<SetupPendiente> {
            unimplemented!("no usado")
        }
        async fn get_today_punch_status(&self, _: &str) -> AppResult<PunchStatus> {
            let partes = if self.fichado {
                vec![tpv_contracts::login::PunchParte { parte: 1, entrada: Some("09:00".into()), salida: None, estado: "abierta".into() }]
            } else {
                vec![]
            };
            Ok(PunchStatus { fecha: "2026-12-01".into(), turno_partido: 0, partes, jornada_anterior: false })
        }
        async fn login(&self, id: &str, _: &str) -> AppResult<LoginConcedido> {
            Ok(LoginConcedido {
                ok: tpv_contracts::login::LoginOk {
                    id_usuario: id.into(),
                    id_trabajador: None,
                    nombre: "Ana".into(),
                    apellido: None,
                    rol: "Camarero".into(),
                    email: String::new(),
                    requiere_setup: 0,
                    enlace_hasta_ms: None,
                },
                sesion_personal: Some(TokenSesionPersonal::new("token-de-ana")),
            })
        }
        async fn cerrar_sesion_personal(&self, token: &TokenSesionPersonal) -> AppResult<()> {
            self.cerradas.lock().unwrap().push(token.clone());
            std::future::pending().await
        }
        async fn punch(&self, _: &str, _: &str, _: Option<&str>, _: Option<bool>) -> AppResult<PunchStatus> {
            unimplemented!("no usado")
        }
    }

    /// SEC-SESION: la credencial de la nube sale con el login, para que el comando la instale con
    /// la sesión; y si RI-83 no deja entrar, la sesión que la nube abrió se manda cerrar, pero sin
    /// esperar a la nube: con ella sin contestar, el error del login sale igual, y ya.
    #[tokio::test]
    async fn la_sesion_personal_sale_con_el_login_y_se_cierra_aparte_si_ri83_no_deja_entrar() {
        let args = || LoginUserArgs { id_usuario: "u1".into(), pin: "1234".into() };
        let aparte = Mutex::new(Vec::new());
        let cerrar_aparte = |token: TokenSesionPersonal| aparte.lock().unwrap().push(token);

        let nube = NubeQueAbre { fichado: true, cerradas: Mutex::default() };
        let concedido = login_user(&nube, None, args(), &cerrar_aparte).await.expect("ha fichado: entra");
        assert_eq!(concedido.sesion_personal, Some(TokenSesionPersonal::new("token-de-ana")));
        assert!(aparte.lock().unwrap().is_empty());

        let nube = NubeQueAbre { fichado: false, cerradas: Mutex::default() };
        let e = tokio::time::timeout(std::time::Duration::from_secs(5), login_user(&nube, None, args(), &cerrar_aparte))
            .await
            .expect("el login no espera al cierre en la nube")
            .expect_err("sin fichar no entra");
        assert!(matches!(e, AppError::Validation(_)), "{e:?}");
        assert_eq!(*aparte.lock().unwrap(), vec![TokenSesionPersonal::new("token-de-ana")]);
        assert!(nube.cerradas.lock().unwrap().is_empty(), "el caso de uso no la cierra él mismo");
    }

    /// Un repositorio que apunta con qué le piden fichar.
    #[derive(Default)]
    struct FichajesApuntados {
        pedidos: Mutex<Vec<(Option<String>, Option<bool>)>>,
    }
    #[async_trait]
    impl LoginRepository for FichajesApuntados {
        async fn list_login_users(&self) -> AppResult<Vec<UserListItem>> {
            Ok(vec![])
        }
        async fn setup_pendiente(&self) -> AppResult<SetupPendiente> {
            unimplemented!("no usado")
        }
        async fn get_today_punch_status(&self, _: &str) -> AppResult<PunchStatus> {
            unimplemented!("no usado")
        }
        async fn login(&self, _: &str, _: &str) -> AppResult<LoginConcedido> {
            unimplemented!("no usado")
        }
        async fn punch(&self, _: &str, _: &str, tipo: Option<&str>, turno_partido: Option<bool>) -> AppResult<PunchStatus> {
            self.pedidos.lock().unwrap().push((tipo.map(str::to_string), turno_partido));
            Ok(PunchStatus { fecha: "2026-12-01".into(), turno_partido: 0, partes: vec![], jornada_anterior: false })
        }
    }

    /// SEC-SESION (9.8): el turno partido viaja con el fichaje, o solo; sin ninguno de los dos no se
    /// pide nada, y un tipo que no es entrada ni salida tampoco.
    #[tokio::test]
    async fn fichar_lleva_el_tipo_el_turno_partido_o_los_dos() {
        let repo = FichajesApuntados::default();
        let fichar = |tipo: Option<&str>, turno_partido: Option<bool>| PunchInput {
            id_usuario: "u1".into(),
            pin: "1234".into(),
            tipo: tipo.map(str::to_string),
            turno_partido,
        };

        punch(&repo, fichar(Some(" Entrada "), Some(true))).await.unwrap();
        punch(&repo, fichar(Some("salida"), None)).await.unwrap();
        punch(&repo, fichar(None, Some(false))).await.unwrap();
        punch(&repo, fichar(Some("  "), Some(true))).await.unwrap();
        assert_eq!(
            *repo.pedidos.lock().unwrap(),
            vec![
                (Some("entrada".into()), Some(true)),
                (Some("salida".into()), None),
                (None, Some(false)),
                (None, Some(true)),
            ]
        );

        for (tipo, turno) in [(None, None), (Some(" "), None), (Some("descanso"), Some(true))] {
            let e = punch(&repo, fichar(tipo, turno)).await.expect_err("no hay nada que fichar");
            assert!(matches!(e, AppError::Validation(_)), "{e:?}");
        }
        assert_eq!(repo.pedidos.lock().unwrap().len(), 4, "lo rechazado no llega al repositorio");
    }

    /// El token es una credencial: su `Debug` no la enseña (acabaría en `tracing` o en Sentry).
    #[test]
    fn el_token_no_sale_en_el_debug() {
        let token = TokenSesionPersonal::new("secreto-de-verdad");
        assert!(!format!("{token:?}").contains("secreto"));
        let concedido = LoginConcedido { ok: tpv_contracts::login::LoginOk {
            id_usuario: "u1".into(), id_trabajador: None, nombre: "Ana".into(), apellido: None,
            rol: "Camarero".into(), email: String::new(), requiere_setup: 0, enlace_hasta_ms: None,
        }, sesion_personal: Some(token) };
        assert!(!format!("{concedido:?}").contains("secreto"));
    }
}
