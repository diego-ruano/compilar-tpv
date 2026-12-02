// La sesión personal de la Handy sintética (SEC-SESION) contra un servidor de mentira: la cabecera
// sale en lo firmado tras entrar, no en el ticket del socket ni en lo que no se firma, y un
// `sesion_caducada` se arregla volviendo a entrar, sin que el freno pare la tanda.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { Equipo } from "./cliente.mjs";
import { nuevaIdentidad } from "./firma.mjs";
import { FrenoDeSeguridad, Registro } from "./registro.mjs";

/** Lo que ha llegado al servidor: método, ruta y las cabeceras que importan. */
let llegadas = [];
/** Cuántas veces más contesta `sesion_caducada` la ruta de prueba. */
let caducadas = 0;
let tokens = 0;
let servidor;
let base;
let carpeta;

before(async () => {
  carpeta = mkdtempSync(join(tmpdir(), "carga-cliente-"));
  servidor = createServer((req, res) => {
    let cuerpo = "";
    req.on("data", t => (cuerpo += t));
    req.on("end", () => {
      llegadas.push({
        metodo: req.method,
        ruta: req.url,
        sesion: req.headers["x-sesion-personal"] ?? null,
        clave: req.headers["x-idempotency-key"] ?? null,
        cuerpo: cuerpo ? JSON.parse(cuerpo) : null,
      });
      const json = (status, datos) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(datos));
      };
      if (req.url === "/v1/login/login") {
        tokens += 1;
        return json(200, { id_usuario: "u", enlace_hasta_ms: Date.now() + 8 * 3_600_000, sesion_personal: { token: `t${tokens}` } });
      }
      if (req.url === "/v1/mesas/lineas" && caducadas > 0) {
        caducadas -= 1;
        return json(403, { ok: false, code: "sesion_caducada", error: "sesion_caducada" });
      }
      return json(200, { ok: true });
    });
  });
  await new Promise(ok => servidor.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${servidor.address().port}`;
});

after(() => {
  servidor.close();
  rmSync(carpeta, { recursive: true, force: true });
});

function handy() {
  const registro = new Registro({ carpeta, tope: 1000 });
  registro.fase = "carga";
  const equipo = new Equipo({ nombre: "handy", rol: "handy", base, identidad: nuevaIdentidad(), registro });
  equipo.token = "jwt";
  return equipo;
}

test("antes de entrar no hay cabecera; después va en lo firmado, y no en el ticket del socket ni en lo que no se firma", async () => {
  llegadas = [];
  const h = handy();
  await h.pedir("GET", "/v1/login/users");
  await h.entrar("u", "");
  await h.pedir("GET", "/v1/mesas/layout");
  await h.pedir("POST", "/v1/ws/ticket", { cuerpo: {}, sesion: false });
  await h.pedir("OPTIONS", "/v1/mesas/layout", { firmada: false, horaCliente: false });
  assert.deepEqual(
    llegadas.map(l => [l.ruta, l.sesion]),
    [
      ["/v1/login/users", null],
      ["/v1/login/login", null],
      ["/v1/mesas/layout", "t1"],
      ["/v1/ws/ticket", null],
      ["/v1/mesas/layout", null],
    ],
  );
  assert.deepEqual(llegadas[1].cuerpo, { id_usuario: "u", pin: "" });
});

test("con sesion_caducada vuelve a entrar con la misma persona y repite la escritura con la misma clave", async () => {
  llegadas = [];
  const h = handy();
  await h.entrar("u", "1234");
  const antes = h.sesionPersonal.token;
  caducadas = 1;
  const r = await h.pedir("POST", "/v1/mesas/lineas", { cuerpo: { id_comanda: "c" }, escritura: true });
  assert.equal(r.ok, true);
  const [, primera, login, repetida] = llegadas;
  assert.equal(primera.sesion, antes);
  assert.deepEqual(login.cuerpo, { id_usuario: "u", pin: "1234" });
  assert.notEqual(primera.sesion, repetida.sesion);
  assert.equal(repetida.sesion, h.sesionPersonal.token);
  assert.equal(primera.clave, repetida.clave);
  assert.ok(primera.clave);
  assert.equal(h.registro.avisos.length, 1);
});

test("sin sesión abierta, sesion_caducada no se renueva: frena la tanda", async () => {
  llegadas = [];
  const h = handy();
  caducadas = 1;
  await assert.rejects(h.pedir("POST", "/v1/mesas/lineas", { cuerpo: {}, escritura: true }), FrenoDeSeguridad);
  assert.equal(llegadas.length, 1);
});

test("si vuelve a caducar justo después de renovar, no insiste: frena la tanda", async () => {
  llegadas = [];
  const h = handy();
  await h.entrar("u", "");
  caducadas = 2;
  await assert.rejects(h.pedir("POST", "/v1/mesas/lineas", { cuerpo: {}, escritura: true }), FrenoDeSeguridad);
  assert.deepEqual(llegadas.map(l => l.ruta), ["/v1/login/login", "/v1/mesas/lineas", "/v1/login/login", "/v1/mesas/lineas"]);
  caducadas = 0;
});
