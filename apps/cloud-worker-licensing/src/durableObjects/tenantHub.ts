import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { MotorTenantHub } from "./tenantHub.motor";
import type {
	ApplyParams,
	BaseDevuelta,
	CopiaRestaurada,
	EstadoDeLaBase,
	IdentidadDelWorker,
	PersonaAutorizada,
	ResultadoAplicacion,
	ResultadoDeAdministracion,
	VueltaAplicada,
	VueltaEnCurso,
	VueltaPreparada,
} from "./tenantHub.rpc";
import type { Exigencia } from "../lib/permisos";
import type { CopiaHecha } from "./tenantHub.copia";
import type { ModoDeVuelta } from "./tenantHub.instante";
import type { LecturaWeb, RespuestaDeLecturaWeb } from "../domains/reservas_web/lecturasDeLaWeb";
import { comoPeticionDeSentry } from "../observability/sentry";

/** RI-45: solo este adaptador es RPC. Los helpers del motor no pertenecen a su prototipo. */
export class TenantHub extends DurableObject<Env> {
	// Los campos de instancia no son visibles por RPC. El motor se crea de nuevo al despertar;
	// las sesiones siguen en sus attachments, y la base del negocio y quién es la Main, en storage.
	private readonly motor: MotorTenantHub;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.motor = new MotorTenantHub(ctx, env);
	}

	aplicar(params: ApplyParams): Promise<ResultadoAplicacion> {
		return this.motor.aplicar(params);
	}

	/**
	 * Una ruta de negocio entera, ejecutada aquí al lado de la base (`lib/enElHub.ts`). Para Sentry
	 * es una petición: su propio ámbito y su propio cliente (`comoPeticionDeSentry`).
	 */
	ejecutarRuta(peticion: Request, identidad: IdentidadDelWorker): Promise<Response> {
		return comoPeticionDeSentry(this.env, this.ctx, peticion, () =>
			this.motor.ejecutarRuta(peticion, identidad),
		);
	}

	/**
	 * Una lectura de la agenda de reservas web o de la API pública de la reserva, entera, con la base
	 * al lado (`domains/reservas_web/lecturasDeLaWeb.ts`). Sólo lee.
	 */
	leerParaLaWeb(tenantId: string, lectura: LecturaWeb): Promise<RespuestaDeLecturaWeb> {
		return this.motor.leerParaLaWeb(tenantId, lectura);
	}

	/** El alta del negocio crea aquí su esquema y su administrador inicial. */
	aprovisionar(tenantId: string): Promise<{ reused: boolean }> {
		return this.motor.aprovisionar(tenantId);
	}

	estaAprovisionado(): boolean {
		return this.motor.estaAprovisionado();
	}

	/** Retirar un negocio de pruebas: cierra sus sesiones y borra todo lo guardado. */
	borrarTodo(): Promise<void> {
		return this.motor.borrarTodo();
	}

	/** DO-03 · La alarma: la copia diaria de la base a R2 (`tenantHub.copia.ts`). */
	alarm(): Promise<void> {
		return this.motor.alarma();
	}

	/** DO-03 · La copia de hoy, ahora (administración). */
	copiarAhora(tenantId: string): Promise<ResultadoDeAdministracion<CopiaHecha>> {
		return this.motor.copiarAhora(tenantId);
	}

	/** DO-03 · Cómo está la base (administración). Sólo lee. */
	estadoDeLaBase(tenantId: string): Promise<ResultadoDeAdministracion<EstadoDeLaBase>> {
		return this.motor.estadoDeLaBase(tenantId);
	}

	/** DO-SUBIDA · Reabre una subida completa agotada, caducada o huérfana (administración). */
	reabrirSubida(tenantId: string): Promise<ResultadoDeAdministracion<{ antes: string }>> {
		return this.motor.reabrirSubida(tenantId);
	}

	/**
	 * DO-03 · Devolver la base a un instante, en tres llamadas (`domains/admin/basesDeNegocios.ts`):
	 * preparar, reiniciar (el objeto vuelve al arrancar, si la vuelta preparada es la de ese
	 * `deshacer`) y, ya vuelto, abrir el log.
	 */
	prepararVuelta(params: {
		tenantId: string;
		instanteMs?: number;
		marcador?: string;
		modo: ModoDeVuelta;
	}): Promise<ResultadoDeAdministracion<VueltaPreparada>> {
		return this.motor.prepararVuelta(params);
	}

	/** VUELTA-REPETIR · Si la base está cerrada, y la vuelta preparada, si es por una. Sólo lee. */
	cierreDeLaBase(tenantId: string): Promise<ResultadoDeAdministracion<{ vueltaEnCurso: boolean; vuelta: VueltaEnCurso | null }>> {
		return this.motor.cierreDeLaBase(tenantId);
	}

	reiniciarParaAplicar(tenantId: string, deshacer: string): Promise<ResultadoDeAdministracion<object>> {
		return this.motor.reiniciarParaAplicar(tenantId, deshacer);
	}

	trasVolver(params: {
		tenantId: string;
		seqAntes: number;
		modo: ModoDeVuelta;
	}): Promise<ResultadoDeAdministracion<VueltaAplicada>> {
		return this.motor.trasVolver(params);
	}

	/**
	 * DO-PERDIDA · Darle base a un objeto vacío de un negocio que ya nació (administración,
	 * `domains/admin/basesDeNegocios.ts`): una vacía, o la de una copia diaria de R2. `seqConocido`
	 * es hasta dónde numeró el log que se perdió, según lo que sobrevive al objeto.
	 */
	crearBaseVacia(params: {
		tenantId: string;
		modo: ModoDeVuelta;
		seqConocido?: number;
	}): Promise<ResultadoDeAdministracion<BaseDevuelta>> {
		return this.motor.crearBaseVacia(params);
	}

	restaurarDesdeCopia(params: {
		tenantId: string;
		clave: string;
		modo: ModoDeVuelta;
		seqConocido?: number;
	}): Promise<ResultadoDeAdministracion<CopiaRestaurada>> {
		return this.motor.restaurarDesdeCopia(params);
	}

	revocarDispositivo(deviceId: string): Promise<void> {
		return this.motor.revocarDispositivo(deviceId);
	}

	/**
	 * SEC-SESION · La persona de la sesión personal de una Handy, para una ruta que se queda en el
	 * Worker: el actor, o el rechazo con el mismo identificador que los middlewares de la sesión.
	 */
	autorizarPersona(
		tenantId: string,
		deviceId: string,
		token: string | null,
		exigencia: Exigencia | null,
	): Promise<PersonaAutorizada> {
		return this.motor.autorizarPersona(tenantId, deviceId, token, exigencia);
	}

	/** AUD-02: la licencia del negocio ha cambiado; que vuelva a leer quién es la Main. */
	releerMain(tenantId: string): Promise<void> {
		return this.motor.releerMain(tenantId);
	}

	avisarEmparejamiento(): void {
		this.motor.avisarEmparejamiento();
	}

	/** La agenda de reservas web tiene algo para la Main (docs/estudios/reservas-web.md §4.4). */
	avisarReservasWeb(): void {
		this.motor.avisarReservasWeb();
	}

	fetch(request: Request): Promise<Response> {
		return this.motor.fetch(request);
	}

	webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
		return this.motor.webSocketMessage(ws, message);
	}

	webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
		return this.motor.webSocketClose(ws, code, reason, wasClean);
	}

	webSocketError(ws: WebSocket, error: unknown): Promise<void> {
		return this.motor.webSocketError(ws, error);
	}
}
