import { Hono, type Context } from "hono";
import { abrir } from "./db.ts";
import { entrar, ErroAcesso, pessoaDoToken, sairAparelho, sincronizar, trocarPin, usarConvite } from "./leitura.ts";
import { ErroValidacao } from "./validar.ts";

/**
 * API do app Leitura. Não usa a chave APP_API_KEY do app Saúde: cada aparelho recebe um acesso próprio depois do PIN,
 * que só enxerga a leitura da pessoa dona dele.
 */
export const leituraApi = new Hono<{ Bindings: Env }>();

type C = Context<{ Bindings: Env }>;

leituraApi.onError((e, c) => {
	if (e instanceof ErroAcesso) return c.json({ erro: e.message }, e.status);
	if (e instanceof ErroValidacao) return c.json({ erro: e.message }, 400);
	console.error(e);
	return c.json({ erro: "erro no servidor" }, 500);
});

async function corpo(c: C): Promise<Record<string, unknown>> {
	let j: unknown = null;
	try {
		j = await c.req.json();
	} catch {}
	if (!j || typeof j !== "object" || Array.isArray(j)) throw new ErroValidacao("corpo precisa ser um objeto JSON");
	return j as Record<string, unknown>;
}

function segredo(c: C): string {
	if (!c.env.COOKIE_ENCRYPTION_KEY) throw new Error("COOKIE_ENCRYPTION_KEY não configurada no Worker");
	return c.env.COOKIE_ENCRYPTION_KEY;
}

const token = (c: C) => /^bearer (.+)$/i.exec(c.req.header("authorization") ?? "")?.[1]?.trim() ?? "";

leituraApi.post("/primeiro-acesso", async (c) => {
	const b = await corpo(c);
	return c.json(await usarConvite(await abrir(c.env), segredo(c), { pessoa: b.pessoa, codigo: b.codigo, pin: b.pin }));
});

leituraApi.post("/entrar", async (c) => {
	const b = await corpo(c);
	return c.json(await entrar(await abrir(c.env), segredo(c), { pessoa: b.pessoa, pin: b.pin }));
});

leituraApi.post("/trocar-pin", async (c) => {
	const b = await corpo(c);
	await trocarPin(await abrir(c.env), segredo(c), token(c), { pin_atual: b.pin_atual, pin_novo: b.pin_novo });
	return c.json({ ok: true });
});

leituraApi.post("/sair", async (c) => {
	await sairAparelho(await abrir(c.env), token(c));
	return c.json({ ok: true });
});

leituraApi.post("/sincronizar", async (c) => {
	const db = await abrir(c.env);
	const pessoa = await pessoaDoToken(db, token(c));
	return c.json(await sincronizar(db, pessoa, await corpo(c)));
});
