import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { DDL } from "../src/db.ts";
import {
	acharPessoa,
	apagarManual,
	BLOQUEIO_MS,
	cartaoLeitura,
	CONVITE_MS,
	criarConvite,
	diasSeguidos,
	entrar,
	estadoLeitura,
	juntar,
	livroAtual,
	marcarExplicadas,
	MAX_BLOQUEIOS,
	pessoaDoToken,
	registrarManual,
	resumoLeitura,
	sairAparelho,
	sincronizar,
	trocarPin,
	usarConvite,
	validarSessao,
	verLeituras,
	verMarcacoes,
} from "../src/leitura.ts";

const SEGREDO = "segredo-de-teste";
const AGORA = Date.parse("2027-01-10T15:00:00Z"); // 12:00 em Brasília
const pastas: string[] = [];
after(() => pastas.forEach((p) => rmSync(p, { recursive: true, force: true })));

// Banco em arquivo: o ":memory:" perde as tabelas quando há transação.
async function banco() {
	const pasta = mkdtempSync(join(tmpdir(), "leitura-"));
	pastas.push(pasta);
	const db = createClient({ url: `file:${join(pasta, "t.db")}` });
	await db.batch(DDL, "write");
	return db;
}

async function comPin(pessoa: string, pin: string, db?: Awaited<ReturnType<typeof banco>>) {
	const d = db ?? (await banco());
	const r = await usarConvite(d, SEGREDO, { pessoa, codigo: await criarConvite(d, pessoa, AGORA), pin }, AGORA);
	return { db: d, ...r };
}

const livro = (mudar = {}) => ({
	id: "L1", titulo: "Dom Casmurro", autor: "Machado", tipo: "epub", total: 300_000, pos: 3000, progresso: 0.01, //
	aberto_em: "2027-01-10 10:00:00", terminado_em: null, ...mudar,
});
const sessao = (mudar = {}) => ({
	id: "S1", livro_id: "L1", inicio: "2027-01-10 10:00:00", fim: "2027-01-10 10:10:00", segundos: 600, //
	pos_inicial: 0, pos_final: 3000, trechos: [[0, 1500], [1500, 3000]], ...mudar,
});

test("criar as tabelas duas vezes não muda nada e Leo e Fran já existem com meta de 30", async () => {
	const db = await banco();
	await db.batch(DDL, "write");
	assert.deepEqual(await acharPessoa(db), { pessoa: "leo", nome: "Leo", meta_min: 30 });
	assert.equal((await acharPessoa(db, " FRAN ")).pessoa, "fran");
	await assert.rejects(acharPessoa(db, "Maria"), /Leo ou Fran/);
});

test("convite: uso único, só da pessoa certa, vence em 24 h e o novo cancela o antigo", async () => {
	const db = await banco();
	const usar = (pessoa: string, codigo: string, agora = AGORA) => usarConvite(db, SEGREDO, { pessoa, codigo, pin: "1234" }, agora);
	const c = await criarConvite(db, "leo", AGORA);
	assert.match(c, /^[2-9A-Z]{4}-[2-9A-Z]{4}$/);
	await assert.rejects(usar("fran", c), /inválido/);
	await usar("leo", ` ${c.toLowerCase().replace("-", " ")} `); // aceita minúsculas e espaço
	await assert.rejects(usar("leo", c), /já usado/);
	const velho = await criarConvite(db, "leo", AGORA);
	const novo = await criarConvite(db, "leo", AGORA);
	await assert.rejects(usar("leo", velho), /inválido/);
	await assert.rejects(usar("leo", novo, AGORA + CONVITE_MS + 1), /vencido/);
	await assert.rejects(usarConvite(db, SEGREDO, { pessoa: "leo", codigo: novo, pin: "12a4" }, AGORA), /4 números/);
	await usar("leo", novo); // PIN inválido não gastou o código
});

test("nem PIN, nem convite, nem token ficam legíveis no banco", async () => {
	const { db, token } = await comPin("leo", "4821");
	const c = await criarConvite(db, "fran", AGORA);
	const tudo = JSON.stringify([
		(await db.execute("SELECT * FROM leitura_pessoas")).rows,
		(await db.execute("SELECT * FROM leitura_convites")).rows,
		(await db.execute("SELECT * FROM leitura_aparelhos")).rows,
	]);
	for (const s of ["4821", c.replace("-", ""), token]) assert.ok(!tudo.includes(`"${s}"`));
});

test("PIN errado 5 vezes bloqueia por 15 min, até com o PIN certo; depois libera", async () => {
	const { db } = await comPin("leo", "1234");
	await comPin("fran", "9999", db);
	const tenta = (pin: string, agora = AGORA) => entrar(db, SEGREDO, { pessoa: "leo", pin }, agora);
	await assert.rejects(tenta("0000"), /Restam 4/);
	for (const r of [/Restam 3/, /Restam 2/, /Resta 1/]) await assert.rejects(tenta("0000"), r);
	await assert.rejects(tenta("0000"), { status: 429 });
	await assert.rejects(tenta("1234"), /15 min/);
	await entrar(db, SEGREDO, { pessoa: "fran", pin: "9999" }, AGORA); // a outra pessoa não é afetada
	await assert.rejects(tenta("1234", AGORA + BLOQUEIO_MS - 1000), /1 min/);
	const depois = AGORA + BLOQUEIO_MS + 1;
	await assert.rejects(tenta("0000", depois), /Restam 4/);
	assert.ok((await tenta("1234", depois)).token);
	await assert.rejects(tenta("0000", depois), /Restam 4/); // acertar zera a conta
});

test("muitos pedidos ao mesmo tempo não passam de 5 tentativas; insistir demais exige convite", async () => {
	const { db } = await comPin("leo", "1234");
	const rs = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => entrar(db, SEGREDO, { pessoa: "leo", pin: String(5000 + i) }, AGORA)));
	const motivos = rs.map((r) => (r.status === "rejected" ? String(r.reason.message) : "entrou"));
	assert.equal(motivos.filter((m) => m.startsWith("PIN errado")).length, 5);
	let t = AGORA;
	for (let n = 1; n < MAX_BLOQUEIOS; n++) {
		t += BLOQUEIO_MS + 1;
		for (let i = 0; i < 5; i++) await assert.rejects(entrar(db, SEGREDO, { pessoa: "leo", pin: "0000" }, t));
	}
	t += BLOQUEIO_MS * 10;
	await assert.rejects(entrar(db, SEGREDO, { pessoa: "leo", pin: "1234" }, t), /convite/);
	await usarConvite(db, SEGREDO, { pessoa: "leo", codigo: await criarConvite(db, "leo", t), pin: "1234" }, t);
	assert.ok((await entrar(db, SEGREDO, { pessoa: "leo", pin: "1234" }, t)).token);
});

test("redefinir e trocar o PIN desligam os outros aparelhos; sair desliga só este", async () => {
	const { db, token: celular } = await comPin("leo", "1234");
	const { token: tablet } = await entrar(db, SEGREDO, { pessoa: "leo", pin: "1234" }, AGORA);
	assert.equal(await pessoaDoToken(db, tablet), "leo");
	await assert.rejects(trocarPin(db, SEGREDO, celular, { pin_atual: "0000", pin_novo: "5678" }, AGORA), /PIN errado/);
	await trocarPin(db, SEGREDO, celular, { pin_atual: "1234", pin_novo: "5678" }, AGORA);
	assert.equal(await pessoaDoToken(db, celular), "leo");
	await assert.rejects(pessoaDoToken(db, tablet), { status: 401 });
	await assert.rejects(entrar(db, SEGREDO, { pessoa: "leo", pin: "1234" }, AGORA), /PIN errado/);
	await sairAparelho(db, celular);
	await assert.rejects(pessoaDoToken(db, celular), { status: 401 });
	await assert.rejects(pessoaDoToken(db, "' OR 1=1"), { status: 401 });
});

test("sincronizar repetido não duplica; sessão que cresce só soma a diferença", async () => {
	const db = await banco();
	const envio = { livros: [livro()], sessoes: [sessao()] };
	const r1 = await sincronizar(db, "leo", envio, AGORA);
	assert.deepEqual(r1.dias, [{ data: "2027-01-10", segundos: 600, paginas: 2 }]);
	assert.deepEqual(await sincronizar(db, "leo", envio, AGORA), r1);
	const maior = sessao({ fim: "2027-01-10 10:20:00", segundos: 1200, pos_final: 6000, trechos: [[0, 6000]] });
	const r2 = await sincronizar(db, "leo", { sessoes: [maior] }, AGORA);
	assert.deepEqual(r2.dias, [{ data: "2027-01-10", segundos: 1200, paginas: 4 }]);
	// Chega atrasada a versão antiga: nada diminui nem soma.
	assert.deepEqual((await sincronizar(db, "leo", envio, AGORA)).dias, r2.dias);
	assert.equal((await db.execute("SELECT COUNT(*) n FROM leitura_sessoes")).rows[0]!.n, 1);
});

test("reler conta minutos, não páginas; pular não conta o meio", async () => {
	const db = await banco();
	await sincronizar(db, "leo", { livros: [livro()], sessoes: [sessao()] }, AGORA);
	const r = await sincronizar(db, "leo", { sessoes: [
		sessao({ id: "S2", inicio: "2027-01-10 11:00:00", fim: "2027-01-10 11:05:00", segundos: 300 }),
		sessao({ id: "S3", inicio: "2027-01-10 11:10:00", fim: "2027-01-10 11:11:00", segundos: 60, pos_final: 151_500, trechos: [[150_000, 151_500]] }),
	] }, AGORA);
	assert.deepEqual(r.dias, [{ data: "2027-01-10", segundos: 960, paginas: 3 }]);
	assert.deepEqual(r.livros[0]!.lido, [[0, 3000], [150_000, 151_500]]);
});

test("PDF conta páginas reais", async () => {
	const db = await banco();
	const r = await sincronizar(db, "leo", { livros: [livro({ id: "P", tipo: "pdf", total: 90 })], sessoes: [sessao({ livro_id: "P", trechos: [[0, 1], [1, 2], [6, 7]] })] }, AGORA);
	assert.equal(r.dias[0]!.paginas, 3);
});

test("Leo e Fran separados: mesmo livro e mesmo id de sessão não se misturam", async () => {
	const db = await banco();
	await sincronizar(db, "leo", { livros: [livro()], sessoes: [sessao()], meta_min: 45 }, AGORA);
	const vazia = await estadoLeitura(db, "fran");
	assert.deepEqual([vazia.dias, vazia.livros, vazia.meta_min], [[], [], 30]);
	const f = await sincronizar(db, "fran", { livros: [livro({ titulo: "Da Fran" })], sessoes: [sessao({ segundos: 120 })] }, AGORA);
	assert.deepEqual(f.dias, [{ data: "2027-01-10", segundos: 120, paginas: 2 }]);
	const l = await estadoLeitura(db, "leo");
	assert.deepEqual([l.dias[0]!.segundos, l.livros[0]!.titulo, l.meta_min], [600, "Dom Casmurro", 45]);
	const v = await db.execute("SELECT pessoa, minutos FROM leitura_por_dia ORDER BY pessoa");
	assert.deepEqual(v.rows.map((r) => [r.pessoa, r.minutos]), [["fran", 2], ["leo", 10]]);
});

test("item com defeito é recusado sem travar os outros", async () => {
	const db = await banco();
	const r = await sincronizar(db, "leo", { livros: [livro(), livro({ id: "X", tipo: "mobi" })], sessoes: [
		sessao({ id: "A", segundos: 9999 }), sessao({ id: "B", livro_id: "nao-existe" }), sessao({ id: "C", inicio: "2027-02-30 10:00:00" }), sessao(),
	] }, AGORA);
	assert.deepEqual(r.recusadas.map((x) => x.id).sort(), ["A", "B", "C", "X"]);
	assert.equal(r.dias[0]!.segundos, 600);
	await assert.rejects(sincronizar(db, "leo", { meta_min: 0 }, AGORA), /meta/);
	assert.throws(() => validarSessao(sessao({ inicio: "2027-01-15 10:00:00", fim: "2027-01-15 10:10:00" }), AGORA), /futuro/);
	validarSessao(sessao({ inicio: "2027-01-09 23:50:00", fim: "2027-01-10 00:00:00" }), AGORA); // até a meia-noite vale
	assert.throws(() => validarSessao(sessao({ inicio: "2027-01-09 23:50:00", fim: "2027-01-10 00:01:00" }), AGORA), /impossível/);
});

test("a posição mais recente vence entre dois aparelhos", async () => {
	const db = await banco();
	await sincronizar(db, "leo", { livros: [livro({ pos: 9000, aberto_em: "2027-01-10 11:00:00" })] }, AGORA);
	await sincronizar(db, "leo", { livros: [livro({ pos: 100, aberto_em: "2027-01-09 11:00:00" })] }, AGORA);
	assert.equal((await db.execute("SELECT pos FROM leitura_livros")).rows[0]!.pos, 9000);
});

test("juntar trechos", () => {
	assert.deepEqual(juntar([[5, 9], [0, 3], [3, 5], [20, 20], [30, 40], [32, 35]]), [[0, 9], [30, 40]]);
});

// ── Conector MCP ──

const HOJE = "2027-01-10";

test("livro atual: último lido e não terminado, com página e %", async () => {
	const db = await banco();
	assert.equal(await livroAtual(db, "leo"), null);
	await sincronizar(db, "leo", { livros: [
		livro({ pos: 75_000, progresso: 0.25 }),
		livro({ id: "L2", titulo: "Terminado", aberto_em: "2027-01-10 11:30:00", terminado_em: "2027-01-10 11:30:00" }),
		livro({ id: "L3", titulo: "Antigo", aberto_em: "2027-01-02 10:00:00" }),
	], sessoes: [sessao()] }, AGORA);
	const a = (await livroAtual(db, "leo"))!;
	assert.deepEqual([a.titulo, a.tipo, a.pagina, a.total_paginas, a.progresso_pct, a.minutos_lidos, a.ultima_leitura], ["Dom Casmurro", "EPUB", 51, 200, 25, 10, "2027-01-10 10:10:00"]);
	await registrarManual(db, "leo", { livro: "Duna", minutos: 20, pagina_inicial: 1, pagina_final: 30, total_paginas: 600 }, AGORA);
	const b = (await livroAtual(db, "leo"))!;
	assert.deepEqual([b.titulo, b.tipo, b.pagina, b.progresso_pct], ["Duna", "livro de papel", 30, 5]);
	assert.equal(await livroAtual(db, "fran"), null);
});

test("resumo: média desde o primeiro registro, dias seguidos, meta e terminados", async () => {
	const db = await banco();
	const ler = (data: string, minutos: number, mais = {}) => registrarManual(db, "leo", { livro: "Duna", minutos, paginas: 10, data, ...mais }, AGORA);
	await ler("2027-01-07", 30);
	await ler("2027-01-09", 40);
	await ler(HOJE, 10, { terminou: true });
	const p = await acharPessoa(db);
	const r = await resumoLeitura(db, p, "2026-12-12", HOJE, HOJE);
	assert.deepEqual(
		[r.minutos, r.paginas, r.dias_contados, r.media_minutos_por_dia, r.media_paginas_por_dia, r.dias_com_leitura, r.dias_com_meta_batida, r.dias_seguidos],
		[80, 30, 4, 20, 7.5, 3, 2, 2],
	);
	assert.deepEqual(r.livros_terminados.map((l) => l.titulo), ["Duna"]);
	assert.deepEqual(r.hoje, { data: HOJE, minutos: 10, meta: 30, faltam: 20, meta_batida: false });
	const vazio = await resumoLeitura(db, await acharPessoa(db, "fran"), "2026-12-12", HOJE, HOJE);
	assert.deepEqual([vazio.minutos, vazio.media_minutos_por_dia, vazio.dias_seguidos, vazio.livros_terminados], [0, 0, 0, []]);
	assert.equal((await resumoLeitura(db, p, "2026-01-01", "2026-01-31", HOJE)).dias_contados, 0);
});

test("dias seguidos: hoje sem ler ainda não quebra; menos de 1 min não conta", () => {
	assert.equal(diasSeguidos(new Map([["2027-01-09", 60], ["2027-01-08", 600], ["2027-01-07", 59]]), HOJE), 2);
	assert.equal(diasSeguidos(new Map([["2027-01-08", 600]]), HOJE), 0);
});

test("livro de papel: repetir o pedido não duplica, reler não soma página e continua de onde parou", async () => {
	const db = await banco();
	const r1 = await registrarManual(db, "leo", { livro: "Duna", minutos: 20, pagina_inicial: 1, pagina_final: 30 }, AGORA);
	assert.ok(r1.gravado && r1.livro_novo && r1.paginas_novas === 30);
	// Nova tentativa minutos depois.
	assert.equal((await registrarManual(db, "leo", { livro: "duna ", minutos: 20, pagina_inicial: 1, pagina_final: 30 }, AGORA + 120_000)).gravado, false);
	const r2 = await registrarManual(db, "leo", { livro: " DUNA", minutos: 15, pagina_inicial: 21, pagina_final: 40, hora: "11:00" }, AGORA);
	assert.ok(r2.gravado && !r2.livro_novo && r2.livro === "Duna");
	const r3 = await registrarManual(db, "leo", { livro: "Duna", minutos: 5, pagina_final: 50, total_paginas: 50 }, AGORA + 3600_000);
	assert.ok(r3.gravado && r3.terminado);
	const v = await verLeituras(db, "leo", HOJE, HOJE);
	assert.deepEqual([v.livros.length, v.livros[0]!.minutos, v.livros[0]!.paginas, v.sessoes.length], [1, 40, 50, 3]);
	assert.ok(v.sessoes.every((s) => s.manual && s.id));
	const novo = await registrarManual(db, "leo", { livro: "Duna Messias", minutos: 5 }, AGORA);
	assert.ok(novo.gravado);
	assert.deepEqual(novo.outros_livros_de_papel, ["Duna"]);
});

test("apagar leitura manual refaz páginas e % e não toca nas do app nem nas da outra pessoa", async () => {
	const db = await banco();
	await sincronizar(db, "leo", { livros: [livro()], sessoes: [sessao()] }, AGORA);
	const a = await registrarManual(db, "leo", { livro: "Duna", minutos: 20, pagina_inicial: 1, pagina_final: 30, hora: "08:00" }, AGORA);
	const b = await registrarManual(db, "leo", { livro: "Duna", minutos: 20, pagina_inicial: 21, pagina_final: 100, total_paginas: 100, hora: "09:00" }, AGORA);
	assert.equal(await apagarManual(db, "fran", a.id), null);
	assert.equal(await apagarManual(db, "leo", "S1"), null);
	assert.deepEqual(await apagarManual(db, "leo", a.id), { livro: "Duna", data: HOJE, minutos: 20 });
	assert.equal((await verLeituras(db, "leo", HOJE, HOJE)).livros.find((l) => l.titulo === "Duna")!.paginas, 80);
	await apagarManual(db, "leo", b.id);
	const e = await estadoLeitura(db, "leo");
	assert.deepEqual(e.livros.map((l) => l.titulo), ["Dom Casmurro"]);
	assert.deepEqual(e.dias, [{ data: HOJE, segundos: 600, paginas: 2 }]);
});

test("apagar a leitura que terminou o livro reabre o livro", async () => {
	const db = await banco();
	await registrarManual(db, "leo", { livro: "Duna", minutos: 20, paginas: 5, data: "2027-01-08" }, AGORA);
	const f = await registrarManual(db, "leo", { livro: "Duna", minutos: 20, paginas: 5, data: "2027-01-09", terminou: true }, AGORA);
	assert.equal(await livroAtual(db, "leo"), null);
	await apagarManual(db, "leo", f.id);
	assert.equal((await livroAtual(db, "leo"))!.titulo, "Duna");
});

test("leitura manual com dado impossível é recusada", async () => {
	const db = await banco();
	const tenta = (d: object) => registrarManual(db, "leo", { livro: "Duna", minutos: 20, ...d }, AGORA);
	await assert.rejects(tenta({ data: "2027-01-11" }), /futuro/);
	await assert.rejects(tenta({ data: "2027-02-30" }), /data/);
	await assert.rejects(tenta({ hora: "18:00" }), /ainda não chegou/);
	await assert.rejects(tenta({ paginas: 5, pagina_final: 9 }), /não os dois/);
	await assert.rejects(tenta({ pagina_final: 9 }), /pagina_inicial/);
	await assert.rejects(tenta({ pagina_inicial: 9, pagina_final: 3 }), /antes da inicial/);
	await tenta({ minutos: 900, data: "2027-01-08" });
	await assert.rejects(tenta({ minutos: 600, data: "2027-01-08" }), /24 horas/);
	assert.equal((await verLeituras(db, "leo", "2027-01-01", HOJE)).sessoes.length, 1);
	// Perto da meia-noite fica tudo no mesmo dia.
	await tenta({ data: "2027-01-09", hora: "23:50" });
	assert.equal((await verLeituras(db, "leo", "2027-01-09", "2027-01-09")).sessoes[0]!.fim, "00:00");
});

test("cartão do Saúde: semana de segunda a domingo, meta e livro, só do Leo", async () => {
	const db = await banco();
	assert.deepEqual(await cartaoLeitura(db, HOJE), { hoje: HOJE, meta_min: 30, semana: [0, 0, 0, 0, 0, 0, 0], livro: null });
	await sincronizar(db, "leo", { livros: [livro({ progresso: 0.129 })], sessoes: [
		sessao({ segundos: 599 }), // domingo
		sessao({ id: "S2", inicio: "2027-01-04 10:00:00", fim: "2027-01-04 11:00:00", segundos: 3600 }), // segunda
		sessao({ id: "S3", inicio: "2027-01-03 10:00:00", fim: "2027-01-03 11:00:00", segundos: 3600 }), // semana anterior
	] }, AGORA);
	await sincronizar(db, "fran", { livros: [livro({ titulo: "Da Fran" })], sessoes: [sessao({ segundos: 300 })] }, AGORA);
	assert.deepEqual(await cartaoLeitura(db, HOJE), { hoje: HOJE, meta_min: 30, semana: [60, 0, 0, 0, 0, 0, 9], livro: { id: "L1", titulo: "Dom Casmurro", progresso_pct: 12 } });
	assert.deepEqual((await cartaoLeitura(db, "2027-01-11")).semana, [0, 0, 0, 0, 0, 0, 0]); // segunda: semana nova
});

// ── Marcações ──

const marca = (mudar = {}) => ({
	id: "M1", livro_id: "L1", livro: "Dom Casmurro", autor: "Machado", capitulo: "Capítulo um", pagina: 2, inicio: 1600, fim: 1607, tipo: "palavra", //
	texto: "ressaca", contexto: "Olhos de ressaca.", criada_em: "2027-01-10 10:05:00", ...mudar,
});

test("marcação: reenvio e mesmo lugar não duplicam; não mexe na contagem de leitura", async () => {
	const db = await banco();
	const antes = await sincronizar(db, "leo", { livros: [livro()], sessoes: [sessao()] }, AGORA);
	const r = await sincronizar(db, "leo", { marcacoes: [marca()] }, AGORA);
	assert.deepEqual(r.marcacoes, [{ id: "M1", livro_id: "L1", inicio: 1600, fim: 1607 }]);
	assert.deepEqual([r.dias, r.livros, r.recusadas], [antes.dias, antes.livros, []]);
	// Mesmo id de novo, e o mesmo lugar marcado em outro aparelho.
	const r2 = await sincronizar(db, "leo", { marcacoes: [marca(), marca({ id: "M2" })] }, AGORA);
	assert.deepEqual(r2.marcacoes, r.marcacoes);
	const v = await verMarcacoes(db, "leo");
	assert.deepEqual(v.marcacoes, [{
		id: "M1", tipo: "palavra", texto: "ressaca", contexto: "Olhos de ressaca.", livro: "Dom Casmurro", autor: "Machado", capitulo: "Capítulo um", pagina: 2, //
		data: "2027-01-10 10:05:00", status: "nova", resumo: null,
	}]);
});

test("marcação removida some, apaga o texto e não volta num reenvio atrasado; o lugar pode ser marcado de novo", async () => {
	const db = await banco();
	await sincronizar(db, "leo", { marcacoes: [marca()] }, AGORA);
	assert.deepEqual((await sincronizar(db, "leo", { marcacoes_removidas: ["M1", "nao-existe"] }, AGORA)).marcacoes, []);
	assert.deepEqual((await sincronizar(db, "leo", { marcacoes: [marca()], marcacoes_removidas: ["M1"] }, AGORA)).marcacoes, []);
	assert.deepEqual((await db.execute("SELECT texto, contexto FROM leitura_marcacoes")).rows.map((r) => [r.texto, r.contexto]), [["", ""]]);
	assert.equal((await verMarcacoes(db, "leo", { status: "todas" })).total, 0);
	assert.deepEqual((await sincronizar(db, "leo", { marcacoes: [marca({ id: "M3" })] }, AGORA)).marcacoes.map((m) => m.id), ["M3"]);
	// Tirou e marcou de novo sem internet: os dois pedidos chegam juntos.
	assert.deepEqual((await sincronizar(db, "leo", { marcacoes: [marca({ id: "M4" })], marcacoes_removidas: ["M3"] }, AGORA)).marcacoes.map((m) => m.id), ["M4"]);
});

test("marcações de Leo e Fran separadas: nem ver, nem explicar, nem remover a da outra pessoa", async () => {
	const db = await banco();
	await sincronizar(db, "leo", { marcacoes: [marca()] }, AGORA);
	await sincronizar(db, "fran", { marcacoes: [marca({ texto: "da Fran" })] }, AGORA); // mesmo id e mesmo lugar
	await sincronizar(db, "leo", { marcacoes: [marca({ id: "SoLeo", inicio: 1, fim: 5 })] }, AGORA);
	await sincronizar(db, "fran", { marcacoes_removidas: ["SoLeo"] }, AGORA);
	assert.deepEqual((await verMarcacoes(db, "fran")).marcacoes.map((m) => m.texto), ["da Fran"]);
	assert.deepEqual(await marcarExplicadas(db, "fran", [{ id: "SoLeo", resumo: "x" }, { id: "M1", resumo: "y" }]), { explicadas: 1, nao_encontradas: ["SoLeo"] });
	assert.equal((await verMarcacoes(db, "leo")).total, 2);
	assert.equal((await verMarcacoes(db, "fran")).total, 0);
});

test("ver marcações: filtros, ordem, limite com aviso e explicadas", async () => {
	const db = await banco();
	await sincronizar(db, "leo", { marcacoes: [
		marca({ id: "C", inicio: 30, criada_em: "2027-01-10 09:00:00", tipo: "trecho", texto: "um trecho bem comprido" }),
		marca({ id: "A", inicio: 10, criada_em: "2027-01-08 09:00:00" }),
		marca({ id: "B", inicio: 20, criada_em: "2027-01-09 23:59:59", livro: "Memórias Póstumas" }),
	] }, AGORA);
	const ids = async (f = {}) => (await verMarcacoes(db, "leo", f)).marcacoes.map((m) => m.id);
	assert.deepEqual(await ids(), ["A", "B", "C"]);
	assert.deepEqual(await ids({ livro: "memorias" }), ["B"]);
	assert.deepEqual(await ids({ livro: "Duna" }), []);
	assert.deepEqual(await ids({ tipo: "trecho" }), ["C"]);
	assert.deepEqual(await ids({ inicio: "2027-01-09", fim: "2027-01-09" }), ["B"]);
	const p = await verMarcacoes(db, "leo", { limite: 2 });
	assert.deepEqual([p.total, p.mostradas, p.aviso], [3, 2, "há mais 1 além destas"]);
	assert.deepEqual(await marcarExplicadas(db, "leo", [{ id: "A", resumo: "mar que puxa" }]), { explicadas: 1, nao_encontradas: [] });
	assert.deepEqual(await ids(), ["B", "C"]);
	assert.deepEqual(await ids({ status: "explicada" }), ["A"]);
	assert.equal((await verMarcacoes(db, "leo", { status: "explicada" })).marcacoes[0]!.resumo, "mar que puxa");
	assert.deepEqual(await ids({ status: "todas" }), ["A", "B", "C"]);
	// O app reenviar não desfaz a explicação.
	await sincronizar(db, "leo", { marcacoes: [marca({ id: "A", inicio: 10 })] }, AGORA);
	assert.deepEqual(await ids({ status: "explicada" }), ["A"]);
	// Trechos enormes: para antes e avisa.
	await sincronizar(db, "leo", { marcacoes: [1, 2, 3, 4].map((n) => marca({ id: `G${n}`, inicio: 100 + n, tipo: "trecho", texto: "x".repeat(19_000) })) }, AGORA);
	const g = await verMarcacoes(db, "leo", { tipo: "trecho" });
	assert.deepEqual([g.total, g.mostradas], [5, 4]);
});

test("marcação com defeito é recusada sem travar as outras; posição de PDF cabe", async () => {
	const db = await banco();
	const r = await sincronizar(db, "leo", { marcacoes: [
		marca({ id: "X", tipo: "nota" }), marca({ id: "Y", fim: 1600 }), marca({ id: "Z", texto: " " }), marca({ id: "P", inicio: 250_000_010, fim: 250_100_020 }), //
	] }, AGORA);
	assert.deepEqual(r.recusadas.map((x) => x.id), ["X", "Y", "Z"]);
	assert.deepEqual(r.marcacoes.map((m) => m.fim), [250_100_020]);
});
