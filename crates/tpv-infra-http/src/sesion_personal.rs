//! SEC-SESION · La sesión personal de quien usa la Handy, tal como la lleva el transporte.
//!
//! La abre la nube cuando alguien acierta el PIN (`POST /v1/login/login`) y la reconoce en cada
//! petición por la cabecera `X-Sesion-Personal`, junto con la firma del aparato: con ella la nube
//! sabe quién es y qué puede, y no se fía de lo que diga la Handy.
//!
//! La credencial vive en Rust y **no cruza a la webview**. Hay una sola por proceso, compartida
//! entre el `AppState` del shell, que la pone y la quita a la vez que la sesión y con su cerrojo
//! cogido, y el `CloudClient`, que la manda en cada petición. Por eso se crea una vez, al arrancar, y
//! se le pasa a cada cliente que se construya.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock, RwLockReadGuard, RwLockWriteGuard};

use tpv_application::ports::login::TokenSesionPersonal;

/// La sesión personal puesta: de quién es, su token y su generación.
///
/// La generación distingue una credencial de la siguiente aunque sea de la misma persona: cada
/// petición recuerda con cuál salió, y un rechazo de la nube sólo cierra la sesión si la puesta
/// sigue siendo ésa (lo que llega tarde de Ana no echa a Pedro, que acaba de entrar).
///
/// `Debug` no enseña el token (`TokenSesionPersonal` lo oculta).
#[derive(Debug)]
pub struct CredencialPersonal {
    id_usuario: String,
    token: TokenSesionPersonal,
    generacion: u64,
}

impl CredencialPersonal {
    /// Una credencial nueva, con una generación que no ha tenido ninguna otra en este proceso.
    pub fn nueva(id_usuario: impl Into<String>, token: TokenSesionPersonal) -> Self {
        static SIGUIENTE: AtomicU64 = AtomicU64::new(1);
        Self { id_usuario: id_usuario.into(), token, generacion: SIGUIENTE.fetch_add(1, Ordering::Relaxed) }
    }

    pub fn id_usuario(&self) -> &str {
        &self.id_usuario
    }

    pub fn token(&self) -> &TokenSesionPersonal {
        &self.token
    }

    pub fn generacion(&self) -> u64 {
        self.generacion
    }
}

/// La credencial de la sesión personal, compartida entre el `AppState` y el `CloudClient`.
///
/// Quien la pone y la quita es el shell, con el cerrojo de la sesión cogido: así un comando no
/// puede pasar el gate como una persona y salir a la nube con la credencial de otra.
#[derive(Debug, Clone, Default)]
pub struct CredencialCompartida(Arc<RwLock<Option<CredencialPersonal>>>);

/// Lo que lleva una petición: la cabecera, de quién es y la generación de la credencial. Y el vínculo
/// del equipo con el que sale, que no es de la credencial: lo pone el `CloudClient`.
#[derive(Clone, Default)]
pub(crate) struct SesionDeLaPeticion {
    pub(crate) token: Option<String>,
    pub(crate) id_usuario: Option<String>,
    pub(crate) generacion: Option<u64>,
    pub(crate) vinculo: Option<u64>,
}

impl CredencialCompartida {
    fn leer(&self) -> RwLockReadGuard<'_, Option<CredencialPersonal>> {
        self.0.read().unwrap_or_else(|e| e.into_inner())
    }

    fn escribir(&self) -> RwLockWriteGuard<'_, Option<CredencialPersonal>> {
        self.0.write().unwrap_or_else(|e| e.into_inner())
    }

    /// Pone la credencial (o ninguna) y devuelve la que hubiera.
    pub fn poner(&self, credencial: Option<CredencialPersonal>) -> Option<CredencialPersonal> {
        std::mem::replace(&mut *self.escribir(), credencial)
    }

    /// La quita y la devuelve: es la que el logout manda a cerrar en la nube.
    pub fn quitar(&self) -> Option<CredencialPersonal> {
        self.escribir().take()
    }

    /// La generación de la puesta, o `None` si no hay ninguna.
    pub fn generacion(&self) -> Option<u64> {
        self.leer().as_ref().map(|c| c.generacion)
    }

    /// De quién es la puesta.
    pub fn id_usuario(&self) -> Option<String> {
        self.leer().as_ref().map(|c| c.id_usuario.clone())
    }

    /// La quita sólo si la puesta es la de esa generación (`None`: que no haya ninguna). Devuelve si
    /// lo era. Para cuando nadie más tiene que cerrar nada (el `CloudClient` sin shell que avisar).
    pub fn quitar_si_es(&self, generacion: Option<u64>) -> bool {
        let mut puesta = self.escribir();
        if puesta.as_ref().map(|c| c.generacion) != generacion {
            return false;
        }
        *puesta = None;
        true
    }

    /// Con qué sale una petición: una foto de la puesta, que no cambia aunque otra persona entre
    /// mientras la petición va y vuelve.
    pub(crate) fn para_una_peticion(&self) -> SesionDeLaPeticion {
        match self.leer().as_ref() {
            Some(c) => SesionDeLaPeticion {
                token: Some(c.token.secreto().to_string()),
                id_usuario: Some(c.id_usuario.clone()),
                generacion: Some(c.generacion),
                vinculo: None,
            },
            None => SesionDeLaPeticion::default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn de(id: &str, token: &str) -> CredencialPersonal {
        CredencialPersonal::nueva(id, TokenSesionPersonal::new(token))
    }

    #[test]
    fn cada_credencial_tiene_su_generacion_aunque_sea_de_la_misma_persona() {
        let a = de("ana", "t1");
        let b = de("ana", "t2");
        assert_ne!(a.generacion(), b.generacion());
    }

    #[test]
    fn el_debug_no_ensena_el_token() {
        let compartida = CredencialCompartida::default();
        compartida.poner(Some(de("ana", "secreto-de-ana")));
        assert!(!format!("{compartida:?}").contains("secreto"));
        assert!(format!("{compartida:?}").contains("ana"));
    }

    #[test]
    fn quitar_si_es_solo_quita_la_de_esa_generacion() {
        let compartida = CredencialCompartida::default();
        let ana = de("ana", "t-ana");
        let de_ana = ana.generacion();
        compartida.poner(Some(ana));
        let pedro = de("pedro", "t-pedro");
        let de_pedro = pedro.generacion();
        compartida.poner(Some(pedro));

        assert!(!compartida.quitar_si_es(Some(de_ana)), "lo de Ana no toca a Pedro");
        assert!(!compartida.quitar_si_es(None));
        assert_eq!(compartida.generacion(), Some(de_pedro));
        assert!(compartida.quitar_si_es(Some(de_pedro)));
        assert_eq!(compartida.generacion(), None);
        assert!(compartida.quitar_si_es(None), "sin ninguna puesta, «ninguna» es la puesta");
    }

    #[test]
    fn una_peticion_sale_con_la_foto_de_la_puesta() {
        let compartida = CredencialCompartida::default();
        assert!(compartida.para_una_peticion().token.is_none());
        compartida.poner(Some(de("ana", "t-ana")));
        let foto = compartida.para_una_peticion();
        compartida.quitar();
        assert_eq!(foto.token.as_deref(), Some("t-ana"));
        assert_eq!(foto.id_usuario.as_deref(), Some("ana"));
        assert!(foto.generacion.is_some());
    }
}
