//! Dominio de **login / auth / fichaje**: cripto del PIN (PBKDF2-HMAC-SHA256),
//! validaciones puras y value objects internos. Sin DB, red ni Tauri.

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use pbkdf2::pbkdf2_hmac;
use rand::rngs::SysRng;
use rand::TryRng as _;
use sha2::Sha256;
use subtle::ConstantTimeEq;

const PBKDF2_PREFIX: &str = "$pbkdf2-sha256$";
// Tope IMPUESTO por Cloudflare Workers: su `crypto.subtle` PBKDF2 no admite más de 100.000
// iteraciones (límite del runtime, NO del plan). Como los hashes de PIN viajan por la sync y el
// worker los VERIFICA en el login de Handy (que no tiene BD local), el número tiene que ser uno
// que ambos runtimes acepten → 100k es el techo común. Espejo de `DEFAULT_ITERS` en el worker
// (login.crypto.ts). Para PINs numéricos la protección real es el rate-limit, no las iteraciones.
// Son las de los hashes NUEVOS: subirlo rompería el login de la Handy y el alta del administrador del
// negocio, y los hashes con menos migran solos al iniciar sesión (`hash_needs_upgrade`).
const PBKDF2_ITERS: u32 = 100_000;
const SALT_LEN: usize = 16;
const DK_LEN: usize = 32;

/* =========================================================
   Validaciones
========================================================= */

pub use crate::texto::requerido;

pub use crate::texto::limpiar_opcional;

/// El PIN que se puede teclear en el login: de 4 a 6 cifras. El teclado del login sólo tiene
/// cifras y no admite más de 6, así que un PIN fuera de eso deja a su dueño sin poder entrar
/// (RI-63: el alta de trabajador aceptaba siete cifras). Devuelve el PIN sin espacios en los
/// extremos. Espejo de `pinSchema` en el worker (`trabajadores.schemas.ts`).
pub fn pin_de_teclado(input: &str) -> Result<String, String> {
    let p = input.trim();
    if !(4..=6).contains(&p.len()) || !p.chars().all(|ch| ch.is_ascii_digit()) {
        return Err("El PIN tiene que tener entre 4 y 6 cifras".into());
    }
    Ok(p.to_string())
}

/// Lo que no cabe en **una** dirección: separa una lista (`,` `;`), abre un nombre (`<` `>`), un
/// comentario (`(` `)`), una IP (`[` `]`), una cita (`"` `\`) o un grupo (`:`).
const NO_CABE_EN_UNA_DIRECCION: &[char] = &[',', ';', '<', '>', '(', ')', '[', ']', '"', ':', '\\'];

/// Un correo, y uno solo (AUD-39): entre 6 y 254 caracteres, una única `@` con algo delante y un
/// dominio con un punto que no lo empieza ni lo acaba, y ningún espacio (Unicode), carácter de
/// control ni de los que separan o adornan direcciones. La dirección va al `to` de los correos:
/// una lista o un salto de línea serían varios destinatarios o una cabecera más. Admite lo
/// legítimo: `+`, subdominios, mayúsculas, letras no ASCII y dominios internacionales. Espejo de
/// `isValidEmail` en el worker (`clientes.schemas.ts`); los casos, en `validacion_casos.json`.
pub fn validate_email_basic(email: &str) -> bool {
    let e = email.trim();
    if !(6..=254).contains(&e.chars().count()) {
        return false;
    }
    if e.chars().any(|c| c.is_whitespace() || c.is_control() || NO_CABE_EN_UNA_DIRECCION.contains(&c)) {
        return false;
    }
    let Some((local, dominio)) = e.split_once('@') else { return false };
    !local.is_empty()
        && !dominio.contains('@')
        && dominio.contains('.')
        && !dominio.starts_with('.')
        && !dominio.ends_with('.')
}

/// RI-83: haber fichado la entrada permite acceder también después de la salida final.
/// La pausa de un turno partido requiere su segunda entrada; iniciar sesión nunca ficha.
/// SEC-SESION: el login de la Handy en la nube decide igual; los casos, en `acceso_fichaje_casos.json`.
pub fn validar_acceso_por_fichaje(
    entrada_1: bool,
    salida_1: bool,
    turno_partido: bool,
    entrada_2: bool,
) -> Result<(), String> {
    if !entrada_1 {
        return Err("Debes fichar entrada antes de entrar".into());
    }
    if turno_partido && salida_1 && !entrada_2 {
        return Err("Debes fichar la segunda entrada antes de entrar".into());
    }
    Ok(())
}

/// SEC-SESION (9.8): lo que se ficha. `tipo` es `entrada` o `salida` (sin que importen las mayúsculas
/// ni los espacios de alrededor) y se devuelve así; uno en blanco es no fichar, y entonces tiene que
/// venir la casilla del turno partido, que puede ir sola. Igual en el worker (`punchSchema`); los
/// casos, en `validacion_casos.json` (dominio `fichaje`).
pub fn validar_fichaje(tipo: Option<&str>, turno_partido: Option<bool>) -> Result<Option<String>, String> {
    let tipo = tipo.map(str::trim).filter(|t| !t.is_empty()).map(str::to_lowercase);
    match &tipo {
        Some(t) if t != "entrada" && t != "salida" => {
            Err("Tipo inválido (usa 'entrada' o 'salida')".into())
        }
        None if turno_partido.is_none() => Err("Falta si es entrada o salida.".into()),
        _ => Ok(tipo),
    }
}

/// Una segunda parte registrada no puede ocultarse desmarcando la jornada partida.
pub fn validar_cambio_turno_partido(partido: bool, hay_segunda_parte: bool) -> Result<(), String> {
    if !partido && hay_segunda_parte {
        return Err("No puedes quitar el turno partido: ya hay un segundo tramo registrado".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests_acceso_por_fichaje {
    use super::*;

    #[test]
    fn no_abre_acceso_sin_entrada_ni_durante_la_pausa_partida() {
        assert!(validar_acceso_por_fichaje(false, false, false, false).is_err());
        assert!(validar_acceso_por_fichaje(true, true, true, false).is_err());
    }

    #[test]
    fn permite_acceder_durante_el_trabajo_y_tras_la_salida_final() {
        assert!(validar_acceso_por_fichaje(true, false, false, false).is_ok());
        assert!(validar_acceso_por_fichaje(true, true, false, false).is_ok());
        assert!(validar_acceso_por_fichaje(true, true, true, true).is_ok());
    }

    /// SEC-SESION: la tabla que comparte con el login de la Handy en la nube, caso a caso y con la
    /// frase exacta del rechazo.
    #[test]
    fn el_acceso_cuadra_con_la_tabla_compartida() {
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Caso {
            nombre: String,
            entrada_1: bool,
            salida_1: bool,
            turno_partido: bool,
            entrada_2: bool,
            error: Option<String>,
        }
        #[derive(serde::Deserialize)]
        struct Tabla {
            casos: Vec<Caso>,
        }
        let tabla: Tabla = serde_json::from_str(include_str!("acceso_fichaje_casos.json"))
            .expect("acceso_fichaje_casos.json no tiene la forma de la tabla");
        let mut vistas = std::collections::BTreeSet::new();
        for caso in &tabla.casos {
            let entradas = (caso.entrada_1, caso.salida_1, caso.turno_partido, caso.entrada_2);
            assert!(vistas.insert(entradas), "{}: combinación repetida", caso.nombre);
            assert_eq!(
                validar_acceso_por_fichaje(caso.entrada_1, caso.salida_1, caso.turno_partido, caso.entrada_2).err(),
                caso.error,
                "{}",
                caso.nombre
            );
        }
        assert_eq!(vistas.len(), 16, "la tabla tiene que traer las dieciséis combinaciones");
    }

    #[test]
    fn una_segunda_parte_no_se_puede_ocultar() {
        assert!(validar_cambio_turno_partido(false, true).is_err());
        assert!(validar_cambio_turno_partido(false, false).is_ok());
        assert!(validar_cambio_turno_partido(true, true).is_ok());
    }
}

/* =========================================================
   Anti brute-force (LOGIN-01): política de bloqueo por intentos
========================================================= */

/// Intentos fallidos consecutivos "gratis" antes de empezar a bloquear.
pub const LOGIN_INTENTOS_LIBRES: u32 = 5;

/// Milisegundos de bloqueo tras `intentos_fallidos` fallos consecutivos. Escalado:
/// hasta 5 fallos → sin bloqueo; luego 30 s, 1 min, 5 min y 15 min (tope). Al acertar se resetea.
/// Función pura: la capa de aplicación la usa para fijar `Bloqueado_Hasta_Ms = now + este valor`.
pub fn login_bloqueo_ms(intentos_fallidos: u32) -> i64 {
    if intentos_fallidos <= LOGIN_INTENTOS_LIBRES {
        return 0;
    }
    match intentos_fallidos - LOGIN_INTENTOS_LIBRES {
        1 => 30_000,
        2 => 60_000,
        3 => 5 * 60_000,
        _ => 15 * 60_000,
    }
}

/* =========================================================
   Cripto del PIN (PBKDF2)
========================================================= */

fn timing_safe_eq(a: &[u8], b: &[u8]) -> bool {
    bool::from(a.ct_eq(b))
}

fn parse_pbkdf2_phc(phc: &str) -> Result<(u32, Vec<u8>, Vec<u8>), String> {
    // RI-37: validar antes de reservar memoria o ejecutar trabajo controlado por la réplica.
    if phc.len() > 128 {
        return Err("Hash almacenado mal formado".into());
    }
    let h = phc.trim();

    if h.starts_with("$argon2") || h.starts_with("argon2") {
        return Err("HASH_ARGON2_NO_SOPORTADO: rehash Password_Hash a pbkdf2-sha256".into());
    }

    if !h.starts_with(PBKDF2_PREFIX) {
        return Err("HASH_DESCONOCIDO: Password_Hash no es pbkdf2-sha256".into());
    }

    let parts: Vec<&str> = h.split('$').collect();

    if parts.len() != 5 {
        return Err("Hash almacenado mal formado".into());
    }

    let iter_part = parts[2].trim();
    let iters = iter_part
        .strip_prefix("i=")
        .ok_or_else(|| "Hash params i inválido".to_string())?
        .parse::<u32>()
        .map_err(|_| "Hash params i inválido".to_string())?;

    if iters == 0 || iters > PBKDF2_ITERS {
        return Err("Hash params i inválido".into());
    }

    let salt_b64 = parts[3].trim();
    let dk_b64 = parts[4].trim();

    let salt = B64
        .decode(salt_b64)
        .map_err(|_| "Hash almacenado mal formado".to_string())?;

    let dk = B64
        .decode(dk_b64)
        .map_err(|_| "Hash almacenado mal formado".to_string())?;

    if salt.len() != SALT_LEN || dk.len() != DK_LEN {
        return Err("Hash almacenado mal formado".into());
    }

    Ok((iters, salt, dk))
}

/// Genera el hash PHC pbkdf2-sha256 de un PIN (salt aleatorio).
pub fn hash_pin(pin: &str) -> Result<String, String> {
    let p = pin.trim();

    if p.len() < 4 {
        return Err("PIN demasiado corto".into());
    }

    let mut salt = [0u8; SALT_LEN];
    SysRng
        .try_fill_bytes(&mut salt)
        .map_err(|e| format!("No se pudo obtener azar del sistema: {e}"))?;

    let mut dk = [0u8; DK_LEN];
    pbkdf2_hmac::<Sha256>(p.as_bytes(), &salt, PBKDF2_ITERS, &mut dk);

    let salt_b64 = B64.encode(salt);
    let dk_b64 = B64.encode(dk);

    Ok(format!(
        "{}i={}${}${}",
        PBKDF2_PREFIX, PBKDF2_ITERS, salt_b64, dk_b64
    ))
}

/// `true` si el hash almacenado usa **menos** iteraciones que el objetivo actual → conviene
/// recomputarlo (rehash-en-login) con el PIN ya verificado. Solo debe llamarse tras un `verify_pin`
/// exitoso (entonces el hash es pbkdf2 válido y parseable).
pub fn hash_needs_upgrade(stored_hash: &str) -> bool {
    match parse_pbkdf2_phc(stored_hash) {
        Ok((iters, _, _)) => iters < PBKDF2_ITERS,
        // Ilegible/no-pbkdf2: no forzamos rehash aquí (no debería ocurrir tras verificar).
        Err(_) => false,
    }
}

/// Verifica un PIN contra un hash PHC almacenado (comparación en tiempo constante).
pub fn verify_pin(pin: &str, stored_hash: &str) -> Result<(), String> {
    let p = pin.trim();

    if p.len() < 4 {
        return Err("PIN incorrecto".into());
    }

    let (iters, salt, expected_dk) = parse_pbkdf2_phc(stored_hash)?;

    let mut actual = vec![0u8; expected_dk.len()];
    pbkdf2_hmac::<Sha256>(p.as_bytes(), &salt, iters, &mut actual);

    if !timing_safe_eq(&actual, &expected_dk) {
        return Err("PIN incorrecto".into());
    }

    Ok(())
}

/* =========================================================
   Value objects internos (no cruzan a la UI; portan password_hash)
========================================================= */

/// Registro de usuario para el flujo de login (incluye el hash, que NO sale a la UI).
#[derive(Debug, Clone)]
pub struct LoginUserRecord {
    pub id_usuario: String,
    pub id_trabajador: Option<String>,
    pub nombre: String,
    pub apellido: Option<String>,
    pub email: String,
    pub password_hash: String,
    pub requiere_setup: i64,
    pub rol: String,
    /// `Usuarios.Sin_PIN`: el login y el fichaje no le piden PIN.
    pub sin_pin: bool,
}

/// Información mínima para el setup inicial.
#[derive(Debug, Clone)]
pub struct SetupInfo {
    pub password_hash: String,
    pub requiere_setup: i64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parametros_de_replica_no_pueden_amplificar_el_coste() {
        let hash = hash_pin("1234").unwrap();
        for iters in [100_001u32, 1_000_000, 4_000_000_000] {
            let alterado = hash.replace("i=100000", &format!("i={iters}"));
            assert!(verify_pin("1234", &alterado).is_err());
        }
        let partes: Vec<_> = hash.split('$').collect();
        for (sal, derivada) in [("AA==", partes[4]), (partes[3], "AA==")] {
            assert!(verify_pin("1234", &format!("$pbkdf2-sha256$i=100000${sal}${derivada}")).is_err());
        }
        assert!(verify_pin("1234", &"x".repeat(129)).is_err());
    }

    #[test]
    fn textos_requeridos_y_opcionales_se_limpian() {
        assert_eq!(requerido(" admin ", "rol").unwrap(), "admin");
        assert_eq!(requerido(" ", "Elige un rol.").unwrap_err(), "Elige un rol.");
        assert_eq!(limpiar_opcional(Some(" Ana ".into())), Some("Ana".into()));
        assert_eq!(limpiar_opcional(Some("\t".into())), None);
        assert_eq!(limpiar_opcional(None), None);
    }

    #[test]
    fn email_basico_acepta_y_rechaza_casos_representativos() {
        for email in ["a@b.es", " usuario@example.com ", "A.B+tag@EXAMPLE.COM"] { assert!(validate_email_basic(email)); }
        for email in ["", "a@b", "abcdef", "a b@c.es", "@.com", "a@.c"] { assert!(!validate_email_basic(email), "deberia rechazar {email}"); }
    }

    /// AUD-39: lo que llegaba al `to` de los correos de reservas web. El resto de casos, en
    /// `validacion_casos.json` (dominio `cliente`), que lee también el worker.
    #[test]
    fn email_basico_es_una_sola_direccion() {
        for email in [
            "ana@correo.test,otra@correo.test",
            "ana@correo.test;otra@correo.test",
            "<ana@correo.test>,<otra@correo.test>",
            "ana@correo.test\r\nbcc:otra@correo.test",
            "ana@correo.test\totra@correo.test",
            "ana@otra@correo.test",
            "pepe<ana@correo.test>",
        ] {
            assert!(!validate_email_basic(email), "deberia rechazar {email:?}");
        }
        for email in ["ana+reservas@sub.correo.es", "José@añoranza.es", "o'brien@correo.ie"] {
            assert!(validate_email_basic(email), "deberia aceptar {email:?}");
        }
    }

    #[test]
    fn bloqueo_escala_en_los_limites_definidos() {
        for intentos in 0..=LOGIN_INTENTOS_LIBRES { assert_eq!(login_bloqueo_ms(intentos), 0); }
        assert_eq!(login_bloqueo_ms(6), 30_000);
        assert_eq!(login_bloqueo_ms(7), 60_000);
        assert_eq!(login_bloqueo_ms(8), 300_000);
        assert_eq!(login_bloqueo_ms(9), 900_000);
        assert_eq!(login_bloqueo_ms(u32::MAX), 900_000);
    }

    #[test]
    fn comparacion_constante_cubre_igualdad_diferencia_y_longitud() {
        assert!(timing_safe_eq(&[], &[]));
        assert!(timing_safe_eq(&[1, 2, 3], &[1, 2, 3]));
        assert!(!timing_safe_eq(&[1, 2, 3], &[1, 2, 4]));
        assert!(!timing_safe_eq(&[1], &[1, 0]));
    }

    #[test]
    fn hash_nuevo_usa_formato_iteraciones_y_tamanos_correctos() {
        let hash = hash_pin("Abc123!").unwrap();
        assert!(hash.starts_with("$pbkdf2-sha256$i=100000$"));
        let (iters, salt, dk) = parse_pbkdf2_phc(&hash).unwrap();
        assert_eq!(iters, PBKDF2_ITERS);
        assert_eq!(salt.len(), SALT_LEN);
        assert_eq!(dk.len(), DK_LEN);
    }

    #[test]
    fn hash_usa_salt_aleatorio_y_verifica_pin_alfanumerico() {
        let h1 = hash_pin("Abc123!").unwrap();
        let h2 = hash_pin("Abc123!").unwrap();
        assert_ne!(h1, h2);
        assert!(verify_pin("Abc123!", &h1).is_ok());
        assert!(verify_pin("abc123!", &h1).is_err());
        assert!(verify_pin("Abc124!", &h1).is_err());
    }

    #[test]
    fn pin_recorta_extremos_pero_conserva_espacios_interiores() {
        let hash = hash_pin("  cafe 2026  ").unwrap();
        assert!(verify_pin("cafe 2026", &hash).is_ok());
        assert!(verify_pin(" cafe 2026 ", &hash).is_ok());
        assert!(verify_pin("cafe2026", &hash).is_err());
    }

    #[test]
    fn el_pin_de_teclado_son_de_4_a_6_cifras() {
        for pin in ["1234", "123456", " 0000 "] {
            assert!(pin_de_teclado(pin).is_ok(), "{pin:?} debería valer");
        }
        assert_eq!(pin_de_teclado(" 1234 ").unwrap(), "1234");
        // Siete cifras no caben en el teclado del login; letras, tampoco.
        for pin in ["", "123", "1234567", "12a4", "12 34", "１２３４"] {
            assert!(pin_de_teclado(pin).is_err(), "{pin:?} no debería valer");
        }
    }

    #[test]
    fn pin_alfanumerico_distingue_mayusculas_y_minusculas() {
        let hash = hash_pin("Clave9X").unwrap();
        assert!(verify_pin("Clave9X", &hash).is_ok());
        assert!(verify_pin("clave9x", &hash).is_err());
        assert!(verify_pin("CLAVE9X", &hash).is_err());
    }

    #[test]
    fn pin_admite_simbolos_sin_perder_entropia() {
        let hash = hash_pin("Barra#27!").unwrap();
        assert!(verify_pin("Barra#27!", &hash).is_ok());
        assert!(verify_pin("Barra27", &hash).is_err());
        assert!(verify_pin("Barra#27?", &hash).is_err());
    }

    #[test]
    fn pin_unicode_se_verifica_sin_normalizaciones_ocultas() {
        // REV-25: el hash y la verificación tratan los caracteres multibyte como la misma secuencia
        // de bytes en los dos sentidos.
        let hash = hash_pin("Café42ñ").unwrap();
        assert!(verify_pin("Café42ñ", &hash).is_ok());
        assert!(verify_pin("Cafe42n", &hash).is_err());
        // Y que no se normaliza por detrás: «é» compuesta no es «é» precompuesta.
        assert!(verify_pin("Cafe\u{301}42ñ", &hash).is_err());
    }

    #[test]
    fn pin_corto_se_rechaza_al_crear_y_verificar() {
        for pin in ["", "1", "a1", "abc"] { assert!(hash_pin(pin).is_err()); }
        let hash = hash_pin("1234").unwrap();
        assert!(verify_pin("12", &hash).is_err());
    }

    #[test]
    fn parser_rechaza_algoritmos_y_hashes_malformados() {
        let casos = [
            "$argon2id$v=19$m=1$sal$hash", "argon2$loquesea", "texto plano",
            "$pbkdf2-sha256$", "$pbkdf2-sha256$x=100$aA==$aA==",
            "$pbkdf2-sha256$i=0$aA==$aA==", "$pbkdf2-sha256$i=abc$aA==$aA==",
            "$pbkdf2-sha256$i=1$%%%$aA==", "$pbkdf2-sha256$i=1$aA==$%%%",
        ];
        for hash in casos { assert!(parse_pbkdf2_phc(hash).is_err(), "deberia rechazar {hash}"); }
    }

    #[test]
    fn detecta_hash_antiguo_que_necesita_upgrade() {
        let hash = hash_pin("1234").unwrap();
        let antiguo = hash.replacen("i=100000", "i=99999", 1);
        assert!(!hash_needs_upgrade(&hash));
        assert!(hash_needs_upgrade(&antiguo));
        assert!(!hash_needs_upgrade("hash desconocido"));
    }
}
