import { Hono, type MiddlewareHandler } from "hono";
import { abrir, inserirMedicoes, lerAtividade, lerMedicoes, upsertAtividade } from "./db.ts";
import { hojeBRT } from "./analise.ts";
import { aguaDoDia } from "./agua.ts";
import { cartaoLeitura } from "./leitura.ts";
import { pratoDoDia } from "./refeicoes.ts";
import { agruparPorDia, desmarcarTreino, gruposDoDia, lerTreinos, marcarTreino, normalizarGrupo, resumoTreinos, validarDataTreino } from "./treinos.ts";
import { chaveConfere, ErroValidacao, lista, validarAtividade, validarMedicao } from "./validar.ts";

const MAX_ITENS = 500;

/** Endpoints do app Android. Protegidos pela chave APP_API_KEY (header Authorization: Bearer <chave> ou X-Api-Key). */
export const api = new Hono<{ Bindings: Env }>();

const chaveApp: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
	const auth = c.req.header("authorization");
	const chave = auth?.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : c.req.header("x-api-key");
	if (!c.env.APP_API_KEY) return c.json({ erro: "APP_API_KEY não configurada no Worker" }, 500);
	if (!chaveConfere(chave, c.env.APP_API_KEY)) return c.json({ erro: "chave inválida" }, 401);
	await next();
};

api.onError((e, c) => {
	if (e instanceof ErroValidacao) return c.json({ erro: e.message }, 400);
	console.error(e);
	return c.json({ erro: e instanceof Error ? e.message : String(e) }, 500);
});

async function corpo(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
	try {
		return await c.req.json();
	} catch {
		throw new ErroValidacao("corpo precisa ser JSON");
	}
}

api.post("/medicao", chaveApp, async (c) => {
	const itens = lista(await corpo(c), "medicoes");
	if (!itens.length || itens.length > MAX_ITENS) throw new ErroValidacao(`envie de 1 a ${MAX_ITENS} medições`);
	const medicoes = itens.map((m) => validarMedicao(m));
	const db = await abrir(c.env);
	const r = await inserirMedicoes(db, medicoes);
	return c.json({
		ok: true,
		inseridas: r.inseridas.length,
		duplicadas: r.duplicadas.length,
		ignoradas: r.ignoradas.length,
		ids: r.inseridas,
		detalhes_ignoradas: r.ignoradas,
	});
});

api.post("/atividade", chaveApp, async (c) => {
	const itens = lista(await corpo(c), "dias");
	if (!itens.length || itens.length > MAX_ITENS) throw new ErroValidacao(`envie de 1 a ${MAX_ITENS} dias`);
	const dias = itens.map(validarAtividade);
	const db = await abrir(c.env);
	const r = await upsertAtividade(db, dias);
	return c.json({ ok: true, ...r });
});

/** Para o app recuperar o histórico (ex.: depois de reinstalar). */
api.get("/medicoes", chaveApp, async (c) => {
	const desde = c.req.query("desde") ?? "1900-01-01";
	const db = await abrir(c.env);
	return c.json({ medicoes: await lerMedicoes(db, desde, hojeBRT()) });
});

api.get("/atividade", chaveApp, async (c) => {
	const desde = c.req.query("desde") ?? "1900-01-01";
	const db = await abrir(c.env);
	return c.json({ dias: await lerAtividade(db, desde, hojeBRT()) });
});

/** Card "Hoje no prato": calorias e macros das refeições do dia, horário da última refeição e água (total e meta). */
api.get("/prato", chaveApp, async (c) => {
	const data = c.req.query("data") ?? hojeBRT();
	if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new ErroValidacao("data deve ser AAAA-MM-DD");
	const db = await abrir(c.env);
	const [prato, agua] = await Promise.all([pratoDoDia(db, data), aguaDoDia(db, data)]);
	return c.json({ ...prato, agua_ml: agua.total_ml, meta_agua_ml: agua.meta_ml ?? null });
});

/** Tela Treinos: dias treinados do mês (com os grupos) e o resumo de hoje (semana x meta, dias desde o último de cada grupo). */
api.get("/treinos", chaveApp, async (c) => {
	const hoje = hojeBRT();
	const mes = c.req.query("mes") ?? hoje.slice(0, 7);
	if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) throw new ErroValidacao("mes deve ser AAAA-MM");
	const db = await abrir(c.env);
	const [regs, resumo] = await Promise.all([lerTreinos(db, `${mes}-01`, `${mes}-31`), resumoTreinos(db, hoje)]);
	return c.json({ mes, dias: agruparPorDia(regs), resumo });
});

/** Marca (feito = true) ou desmarca (feito = false) um grupo num dia. Recusa data futura. */
api.post("/treinos", chaveApp, async (c) => {
	const b = (await corpo(c)) as Record<string, unknown> | null;
	if (!b || typeof b !== "object") throw new ErroValidacao("corpo precisa ser um objeto JSON");
	if (typeof b.feito !== "boolean") throw new ErroValidacao("feito deve ser true (marcar) ou false (desmarcar)");
	const hoje = hojeBRT();
	const data = validarDataTreino(b.data, hoje);
	const grupo = normalizarGrupo(b.grupo);
	const db = await abrir(c.env);
	const alterado = b.feito ? await marcarTreino(db, data, grupo) : await desmarcarTreino(db, data, grupo);
	const [dia, resumo] = await Promise.all([gruposDoDia(db, data), resumoTreinos(db, hoje)]);
	return c.json({ ok: true, alterado, dia, resumo });
});

/** Cartão "Leitura": semana, meta e livro atual do Leo. O registro em si chega pelas rotas /leitura/*. */
api.get("/cartao-leitura", chaveApp, async (c) => c.json(await cartaoLeitura(await abrir(c.env), hojeBRT())));

api.get("/ping", chaveApp, (c) => c.json({ ok: true, hoje: hojeBRT() }));
