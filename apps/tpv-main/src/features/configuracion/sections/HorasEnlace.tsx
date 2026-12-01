// src/features/configuracion/sections/HorasEnlace.tsx
//
// SEC-SESION · Cuántas horas trabaja una Handy desde que se vincula (`Horas_Enlace_Handy`, de 1 a 720,
// 8 por defecto). Pasado ese plazo la Handy no trabaja ni ficha hasta que la vuelvan a vincular aquí.
// La nube guarda las horas con cada código de vinculación, así que cambiarlas vale para las Handys
// que se vinculen a partir de ahora: las que ya lo están siguen con su plazo.
//
// Sólo lo ve un administrador (Configuración lo es, y la sección es de la Main), y quien lo comprueba
// de verdad es `config_patch_business_settings`. Se guarda con su botón y sólo este campo
// (`useBusinessSettings.guardar`): un número a medio teclear no se manda solo.
import { useState } from "react";
import { toAppError } from "@tpv/client";

import { leerHorasEnlace, MSG_HORAS_ENLACE } from "../../../shared/lib/horasEnlace";
import { useBusinessSettings } from "../../../shared/stores/useBusinessSettings";
import { useBorrador } from "../hooks/useBorrador";
import { PrimaryButton } from "../ui/Buttons";
import { CambioDeOtroEquipo } from "../ui/CambioDeOtroEquipo";
import { ErrorDeAjustes } from "../ui/ErrorDeAjustes";
import { Field } from "../ui/Field";
import { Panel } from "../ui/Panel";
import { TextInput } from "../ui/Inputs";

const CAMPOS = ["horas"] as const;

export function HorasEnlace() {
	const ready = useBusinessSettings((s) => s.ready);
	const errorDeLectura = useBusinessSettings((s) => s.error);
	const releer = useBusinessSettings((s) => s.init);
	const guardadas = useBusinessSettings((s) => s.horas_enlace_handy);
	const guardar = useBusinessSettings((s) => s.guardar);

	// El texto del campo es un borrador sobre lo guardado (CFG-INC-01): si otro equipo lo cambia
	// mientras se escribe, se avisa junto al campo.
	const borrador = useBorrador({ horas: String(guardadas) }, CAMPOS);
	const horas = leerHorasEnlace(borrador.borrador.horas);
	const [guardando, setGuardando] = useState(false);
	const [errorAlGuardar, setErrorAlGuardar] = useState<string | null>(null);

	async function onGuardar() {
		if (horas === null) return;
		setGuardando(true);
		setErrorAlGuardar(null);
		try {
			await guardar({ horas_enlace_handy: horas });
			// «08» se guarda como 8: el campo enseña lo guardado. Mientras se guardaba no se ha podido
			// tocar (está deshabilitado), así que lo que hay es lo que se mandó y no se pisa nada.
			borrador.cambiar({ horas: String(horas) });
		} catch (e) {
			setErrorAlGuardar(toAppError(e).message);
		} finally {
			setGuardando(false);
		}
	}

	return (
		<Panel
			title="Duración de la vinculación"
			subtitle="Cuántas horas puede trabajar una Handy desde que la vinculas. Pasado ese tiempo no deja entrar ni fichar hasta que la vuelvas a vincular desde aquí."
		>
			{errorDeLectura ? (
				<div className="mb-4">
					<ErrorDeAjustes
						titulo={ready ? "No se han podido volver a leer las horas de la vinculación" : "No se han podido leer las horas de la vinculación"}
						motivo={errorDeLectura}
						detalle={ready ? "Lo que ves puede no ser lo último que se guardó." : undefined}
						onReintentar={releer}
					/>
				</div>
			) : null}

			{/* CFG-INC-02: sin leerlas no se enseña el valor por defecto como si fuera el guardado. */}
			{ready ? (
				<div className="flex flex-col gap-3">
					<div className="flex flex-wrap items-end gap-2">
						<div className="min-w-0 flex-1 sm:max-w-xs">
							<Field label="Horas que dura la vinculación" hint="De 1 a 720 (un mes)">
								<TextInput
									type="number"
									inputMode="numeric"
									min={1}
									max={720}
									step={1}
									value={borrador.borrador.horas}
									// SEC-SESION: mientras se guarda no se edita. Lo que se tecleara entonces lo
									// pisaría lo guardado al terminar, y se perdería sin que nadie lo viera.
									disabled={guardando}
									onChange={(e) => {
										setErrorAlGuardar(null);
										borrador.cambiar({ horas: e.target.value });
									}}
								/>
							</Field>
						</div>
						<PrimaryButton
							onClick={() => void onGuardar()}
							disabled={!borrador.dirty || horas === null || guardando}
						>
							{guardando ? "Guardando..." : "Guardar"}
						</PrimaryButton>
					</div>
					<CambioDeOtroEquipo
						valor={borrador.choques.horas}
						texto={borrador.choques.horas !== undefined ? `En otro equipo lo han cambiado a ${borrador.choques.horas} horas.` : undefined}
					/>
					{borrador.dirty && horas === null ? (
						<p role="alert" className="text-sm text-danger">
							{MSG_HORAS_ENLACE}
						</p>
					) : null}
					{errorAlGuardar ? (
						<p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger">
							No se han podido guardar las horas de la vinculación: {errorAlGuardar}
						</p>
					) : null}
					<p className="text-xs text-fg-muted">
						Vale para las Handys que vincules a partir de ahora. Cambiarlo no toca las que ya están
						vinculadas: cada una sigue con las horas que tenía cuando la vinculaste, hasta que la
						vuelvas a vincular.
					</p>
				</div>
			) : null}
		</Panel>
	);
}
