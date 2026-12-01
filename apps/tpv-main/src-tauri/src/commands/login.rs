//! Comandos Tauri de login / auth / fichaje (capa fina hexagonal).
//! Local-First: sin op_id ni outbox. Mismos nombres de invoke que el monolito previo.

use tauri::State;

use tpv_application::ports::login::TokenSesionPersonal;
use tpv_application::use_cases::login as uc;
use tpv_contracts::login::{
    CompleteInitialSetupInput, LoginOk, LoginUserArgs, PunchInput, PunchStatus, PunchStatusArgs,
    SetupPendiente, UserListItem,
};

use crate::{AppState, Sesion};
use tpv_contracts::errors::AppErrorDto;

#[tauri::command]
#[specta::specta]
pub async fn list_login_users(state: State<'_, AppState>) -> Result<Vec<UserListItem>, AppErrorDto> {
    let repo = state.login_repo().await?;
    Ok(uc::list_login_users(repo.as_ref()).await?)
}

/// ¿Queda por elegir el PIN del primer arranque? Lo pregunta la app ANTES del login para saber
/// qué pantalla enseñar.
#[tauri::command]
#[specta::specta]
pub async fn setup_pendiente(state: State<'_, AppState>) -> Result<SetupPendiente, AppErrorDto> {
    let repo = state.login_repo().await?;
    Ok(uc::setup_pendiente(repo.as_ref()).await?)
}

/// Valida el PIN y **establece la sesión del backend** (SEC-01).
///
/// El rol que se guarda es el que devuelve el repositorio —SQLite en la Main, el worker en la
/// Handy—, nunca uno que venga en `args`: es todo el sentido del gate. Los dos modos pasan por
/// aquí, así que un comando gateado funciona igual en la Handy que en la Main.
#[tauri::command]
#[specta::specta]
pub async fn login_user(
    state: State<'_, AppState>,
    args: LoginUserArgs,
) -> Result<LoginOk, AppErrorDto> {
    let repo = state.login_repo().await?;
    let notifier = state.notifier().await.ok();
    // SEC-SESION: la sesión que la nube abrió y que RI-83 no deja usar se cierra en segundo plano,
    // como en `logout`: el error del login no espera a la nube.
    let cerrar_aparte = {
        let repo = repo.clone();
        move |token: TokenSesionPersonal| {
            let repo = repo.clone();
            tauri::async_runtime::spawn(async move {
                uc::cerrar_sesion_personal(repo.as_ref(), &token).await;
            });
        }
    };
    let concedido = uc::login_user(repo.as_ref(), notifier.as_deref(), args, &cerrar_aparte).await?;
    let ok = concedido.ok;

    // SEC-SESION: en la Handy, con la credencial de la sesión personal que la nube acaba de abrir.
    // Se queda en Rust: a la pantalla sólo vuelve `LoginOk`.
    state
        .iniciar_sesion(
            Sesion {
                id_usuario: ok.id_usuario.clone(),
                id_trabajador: ok.id_trabajador.clone(),
                rol: ok.rol.clone(),
                iniciada_en: chrono::Utc::now().timestamp_millis(),
            },
            concedido.sesion_personal,
        )
        .await;

    Ok(ok)
}

/// Cierra la sesión del backend.
///
/// Lo llaman `useAuth.logout()` (y con él el cierre por inactividad) y el arranque del
/// frontend. Esto último no es cosmético: si el webview se recarga (F5), el store de Zustand se
/// vacía y la UI vuelve al login, pero la sesión de aquí seguiría puesta — quedaría una sesión
/// de administrador viva detrás de una pantalla de login.
///
/// No falla nunca ni exige haber iniciado sesión: cerrar lo que ya está cerrado es un no-op, y
/// un error aquí sólo serviría para que el frontend no se atreviera a llamarlo.
///
/// SEC-SESION: en la Handy, además, cierra en la nube la sesión personal. Saca el token al cerrar
/// la sesión de aquí y manda **ése** (`POST /v1/login/logout`), sin esperar a la nube ni fallar si
/// no contesta: si otra persona entra mientras tanto, su sesión no se toca, y sin red la de la nube
/// caduca sola. El arranque del frontend (F5) pasa por aquí, así que también la cierra.
#[tauri::command]
#[specta::specta]
pub async fn logout(state: State<'_, AppState>) -> Result<(), AppErrorDto> {
    if let Some(credencial) = state.cerrar_sesion().await {
        if let Ok(repo) = state.login_repo().await {
            tauri::async_runtime::spawn(async move {
                uc::cerrar_sesion_personal(repo.as_ref(), credencial.token()).await;
            });
        }
    }
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn get_today_punch_status(
    state: State<'_, AppState>,
    args: PunchStatusArgs,
) -> Result<PunchStatus, AppErrorDto> {
    let repo = state.login_repo().await?;
    Ok(uc::get_today_punch_status(repo.as_ref(), args).await?)
}

// SEC-SESION (9.8): aquí estaba `set_turno_partido_hoy`, que cambiaba el turno partido de cualquiera
// sin PIN. La casilla va ahora en `punch`, con el PIN y su freno, y sola si no hay fichaje que la lleve.

#[tauri::command]
#[specta::specta]
pub async fn complete_initial_setup(
    state: State<'_, AppState>,
    args: CompleteInitialSetupInput,
) -> Result<String, AppErrorDto> {
    let repo = state.login_repo().await?;
    uc::complete_initial_setup(repo.as_ref(), args).await?;
    Ok("OK".to_string())
}

#[tauri::command]
#[specta::specta]
pub async fn punch(
    state: State<'_, AppState>,
    args: PunchInput,
) -> Result<PunchStatus, AppErrorDto> {
    let repo = state.login_repo().await?;
    Ok(uc::punch(repo.as_ref(), args).await?)
}
