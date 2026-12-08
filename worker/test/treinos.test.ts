import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { DDL } from "../src/db.ts";
import {
	agruparPorDia,
	desmarcarTreino,
	diasDesdeUltimo,
	gravarMetaTreinos,
	gruposDoDia,
	lerMetaTreinos,
	lerTreinos,
	marcarTreino,
	normalizarGrupo,
	resumoTreinos,
	semanaDe,
	semanasDoPeriodo,
	validarDataTreino,
	validarMetaTreinos,
} from "../src/treinos.ts";

test("normaliza grupos e apelidos (com e sem acento)", () => {
	assert.equal(normalizarGrupo("Costas"), "costas");
	assert.equal(normalizarGrupo("bíceps"), "costas");
	assert.equal(normalizarGrupo("Costas/Bíceps"), "costas");
	assert.equal(normalizarGrupo("PEITO"), "peito");
	assert.equal(normalizarGrupo("tríceps"), "peito");
	assert.equal(normalizarGrupo(" ombros "), "peito");
	assert.equal(normalizarGrupo("perna"), "inferiores");
	assert.equal(normalizarGrupo("Membros inferiores"), "inferiores");
	assert.throws(() => normalizarGrupo("abdômen"), /costas, peito ou inferiores/);
	assert.throws(() => normalizarGrupo(undefined), /costas, peito ou inferiores/);
});

test("data do treino: formato, data real e sem futuro", () => {
	const hoje = "2026-12-08";
	assert.equal(validarDataTreino("2026-12-08", hoje), "2026-12-08");
	assert.equal(validarDataTreino("2025-01-31", hoje), "2025-01-31");
	assert.throws(() => validarDataTreino("2026-12-09", hoje), /futura/);
	assert.throws(() => validarDataTreino("2026-02-30", hoje), /AAAA-MM-DD/);
	assert.throws(() => validarDataTreino("08/12/2026", hoje), /AAAA-MM-DD/);
	assert.throws(() => validarDataTreino(undefined, hoje), /AAAA-MM-DD/);
});

test("meta de 1 a 7", () => {
	assert.equal(validarMetaTreinos(1), 1);
	assert.equal(validarMetaTreinos(7), 7);
	assert.throws(() => validarMetaTreinos(0), /1 a 7/);
	assert.throws(() => validarMetaTreinos(8), /1 a 7/);
	assert.throws(() => validarMetaTreinos(3.5), /1 a 7/);
});

test("agrupa por dia com os grupos em ordem fixa", () => {
	assert.deepEqual(
		agruparPorDia([
			{ data: "2026-12-02", grupo: "peito" },
			{ data: "2026-12-01", grupo: "inferiores" },
			{ data: "2026-12-01", grupo: "costas" },
			{ data: "2026-12-01", grupo: "costas" },
		]),
		[
			{ data: "2026-12-01", grupos: ["costas", "inferiores"] },
			{ data: "2026-12-02", grupos: ["peito"] },
		],
	);
});

test("semana de segunda a domingo conta dias, não grupos", () => {
	// 2026-12-07 é segunda; 2026-12-13 é domingo.
	const datas = ["2026-12-06", "2026-12-07", "2026-12-07", "2026-12-09", "2026-12-13", "2026-12-14"];
	assert.deepEqual(semanaDe(datas, "2026-12-08", 4), {
		inicio: "2026-12-07",
		fim: "2026-12-13",
		dias_treinados: 3,
		meta: 4,
		meta_batida: false,
		faltam: 1,
	});
	assert.equal(semanaDe(datas, "2026-12-13", 3).meta_batida, true);
	// Domingo 06 pertence à semana anterior.
	assert.equal(semanaDe(datas, "2026-12-06", 4).inicio, "2026-11-30");
	assert.equal(semanaDe(datas, "2026-12-06", 4).dias_treinados, 1);

	const semanas = semanasDoPeriodo(datas, "2026-12-01", "2026-12-14", 4);
	assert.deepEqual(
		semanas.map((s) => [s.inicio, s.dias_treinados]),
		[
			["2026-11-30", 1],
			["2026-12-07", 3],
			["2026-12-14", 1],
		],
	);
});

test("dias desde o último treino de cada grupo", () => {
	assert.deepEqual(diasDesdeUltimo({ costas: "2026-12-06", inferiores: "2026-12-08" }, "2026-12-08"), {
		costas: { nome: "Costas + bíceps", ultimo: "2026-12-06", dias_desde: 2 },
		peito: { nome: "Peito + tríceps + ombros", ultimo: null, dias_desde: null },
		inferiores: { nome: "Inferiores", ultimo: "2026-12-08", dias_desde: 0 },
	});
});

test("migração não mexe em dados existentes; marcar, desmarcar, meta e resumo", async () => {
	const db = createClient({ url: ":memory:" });
	// Banco "antigo": todas as tabelas menos treinos, com dados (inclusive a meta de água no config).
	await db.batch(DDL.filter((d) => !/\btreinos\b/.test(d)), "write");
	await db.execute("INSERT INTO medicoes (medido_em, peso) VALUES ('2026-11-22 07:00:00', 86.4)");
	await db.execute("INSERT INTO config (chave, valor) VALUES ('meta_agua_ml', '2500')");
	await db.batch(DDL, "write");
	await db.batch(DDL, "write"); // rodar de novo não faz nada
	assert.equal((await db.execute("SELECT peso FROM medicoes")).rows[0].peso, 86.4);
	assert.equal((await db.execute("SELECT valor FROM config WHERE chave = 'meta_agua_ml'")).rows[0].valor, "2500");

	const c = db as never as Parameters<typeof marcarTreino>[0];
	assert.equal(await lerMetaTreinos(c), 4); // padrão

	assert.equal(await marcarTreino(c, "2026-12-07", "costas"), true);
	assert.equal(await marcarTreino(c, "2026-12-07", "costas"), false); // não duplica
	assert.equal(await marcarTreino(c, "2026-12-07", "peito"), true);
	assert.equal(await marcarTreino(c, "2026-12-01", "inferiores"), true);
	assert.equal(await marcarTreino(c, "2026-12-08", "inferiores"), true);
	await assert.rejects(c.execute("INSERT INTO treinos (data, grupo) VALUES ('2026-12-08', 'abdomen')"));

	assert.deepEqual(await gruposDoDia(c, "2026-12-07"), { data: "2026-12-07", grupos: ["costas", "peito"] });
	assert.deepEqual(await gruposDoDia(c, "2026-12-05"), { data: "2026-12-05", grupos: [] });
	assert.equal((await lerTreinos(c, "2026-12-01", "2026-12-31")).length, 4);

	let r = await resumoTreinos(c, "2026-12-08");
	assert.deepEqual(r.treinou_hoje, ["inferiores"]);
	assert.equal(r.semana.dias_treinados, 2);
	assert.equal(r.semana.meta, 4);
	assert.equal(r.por_grupo.costas.dias_desde, 1);
	assert.equal(r.por_grupo.peito.dias_desde, 1);
	assert.equal(r.por_grupo.inferiores.dias_desde, 0);

	assert.equal(await desmarcarTreino(c, "2026-12-08", "inferiores"), true);
	assert.equal(await desmarcarTreino(c, "2026-12-08", "inferiores"), false);
	r = await resumoTreinos(c, "2026-12-08");
	assert.deepEqual(r.treinou_hoje, []);
	assert.equal(r.semana.dias_treinados, 1);
	assert.equal(r.por_grupo.inferiores.ultimo, "2026-12-01");
	assert.equal(r.por_grupo.inferiores.dias_desde, 7);

	assert.deepEqual(await gravarMetaTreinos(c, 5), { anterior: 4, atual: 5 });
	assert.equal(await lerMetaTreinos(c), 5);
	assert.equal((await resumoTreinos(c, "2026-12-08")).semana.faltam, 4);
	// Meta de água intacta.
	assert.equal((await db.execute("SELECT valor FROM config WHERE chave = 'meta_agua_ml'")).rows[0].valor, "2500");
});
