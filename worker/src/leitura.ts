/**
 * Leitura de livros (app Leitura): pessoas com PIN, aparelhos, livros e sessões.
 * Só tabelas próprias (leitura_*). Cada consulta é filtrada pela pessoa dona do aparelho, nunca por um nome vindo do app.
 */
import type { Client, Transaction } from "@libsql/client/web";
import { ErroValidacao } from "./validar.ts";

/** Acrescentado às tabelas do sistema em db.ts. */
export const DDL_LEITURA = [
	`CREATE TABLE IF NOT EXISTS leitura_pessoas (
		pessoa TEXT PRIMARY KEY,
		nome TEXT NOT NULL,
		pin_hash TEXT,
		pin_sal TEXT,
		erros INTEGER NOT NULL DEFAULT 0,
		bloqueios INTEGER NOT NULL DEFAULT 0,
		bloqueado_ate INTEGER NOT NULL DEFAULT 0,
		meta_min INTEGER NOT NULL DEFAULT 30,
		criado_em TEXT NOT NULL DEFAULT (datetime('now', '-3 hours'))
	)`,
	`INSERT OR IGNORE INTO leitura_pessoas (pessoa, nome) VALUES ('leo', 'Leo'), ('fran', 'Fran')`,
	// Códigos de convite (só o hash). Uso único; servem para criar o PIN e para redefinir.
	`CREATE TABLE IF NOT EXISTS leitura_convites (
		codigo_hash TEXT PRIMARY KEY,
		pessoa TEXT NOT NULL REFERENCES leitura_pessoas(pessoa),
		expira_em INTEGER NOT NULL,
		criado_em TEXT NOT NULL DEFAULT (datetime('now', '-3 hours'))
	)`,
	// Um acesso por aparelho (só o hash do token).
	`CREATE TABLE IF NOT EXISTS leitura_aparelhos (
		token_hash TEXT PRIMARY KEY,
		pessoa TEXT NOT NULL REFERENCES leitura_pessoas(pessoa),
		criado_em TEXT NOT NULL DEFAULT (datetime('now', '-3 hours'))
	)`,
	// unidade: EPUB = caracteres; PDF e papel = páginas. lido = trechos já lidos, [[de, ate], ...].
	`CREATE TABLE IF NOT EXISTS leitura_livros (
		pessoa TEXT NOT NULL REFERENCES leitura_pessoas(pessoa),
		livro_id TEXT NOT NULL,
		titulo TEXT NOT NULL,
		autor TEXT NOT NULL DEFAULT '',
		tipo TEXT NOT NULL CHECK (tipo IN ('epub', 'pdf', 'papel')),
		total INTEGER NOT NULL DEFAULT 0,
		pos INTEGER NOT NULL DEFAULT 0,
		progresso REAL NOT NULL DEFAULT 0,
		lido TEXT NOT NULL DEFAULT '[]',
		aberto_em TEXT,
		terminado_em TEXT,
		PRIMARY KEY (pessoa, livro_id)
	)`,
	`CREATE TABLE IF NOT EXISTS leitura_sessoes (
		pessoa TEXT NOT NULL REFERENCES leitura_pessoas(pessoa),
		id TEXT NOT NULL,
		livro_id TEXT NOT NULL,
		data TEXT NOT NULL,
		inicio TEXT NOT NULL,
		fim TEXT NOT NULL,
		segundos INTEGER NOT NULL,
		pos_inicial INTEGER NOT NULL DEFAULT 0,
		pos_final INTEGER NOT NULL DEFAULT 0,
		paginas REAL NOT NULL DEFAULT 0,
		origem TEXT NOT NULL DEFAULT 'app' CHECK (origem IN ('app', 'manual')),
		criado_em TEXT NOT NULL DEFAULT (datetime('now', '-3 hours')),
		PRIMARY KEY (pessoa, id)
	)`,
	`CREATE INDEX IF NOT EXISTS idx_leitura_sessoes_data ON leitura_sessoes(pessoa, data)`,
	// Minutos por dia de cada pessoa (ex.: para o app Pódio).
	`CREATE VIEW IF NOT EXISTS leitura_por_dia AS
		SELECT pessoa, data, SUM(segundos) / 60.0 AS minutos, SUM(paginas) AS paginas, COUNT(*) AS sessoes
		FROM leitura_sessoes GROUP BY pessoa, data`,
];

export const CARACTERES_POR_PAGINA = 1500;
export const MAX_ERROS = 5;
export const BLOQUEIO_MS = 15 * 60_000;
/** 5 erros a cada 15 min ainda permitiriam testar os 10 mil PINs com paciência: depois disto, só com convite. */
export const MAX_BLOQUEIOS = 10;
export const CONVITE_MS = 24 * 3600_000;
export const META_LEITURA_MIN = 5;
export const META_LEITURA_MAX = 600;

/** Recusa de acesso: vira 401 (ou 429, quando bloqueado) na API. */
export class ErroAcesso extends Error {
	status: 401 | 429;
	constructor(mensagem: string, status: 401 | 429 = 401) {
		super(mensagem);
		this.status = status;
	}
}

// ── Textos secretos ────────────────────────────────────────────────────────

const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b as ArrayBuffer)].map((x) => x.toString(16).padStart(2, "0")).join("");
const bytes = (t: string) => new TextEncoder().encode(t);
const sha256 = async (t: string) => hex(await crypto.subtle.digest("SHA-256", bytes(t)));
const aleatorio = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/**
 * PIN de 4 números é fácil de adivinhar por quem tiver o hash. Por isso entra também um segredo do Worker
 * que não fica no banco: uma cópia do banco sozinha não serve para descobrir o PIN.
 */
async function hashPin(pin: string, sal: string, segredo: string): Promise<string> {
	const k = await crypto.subtle.importKey("raw", bytes(segredo), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const misturado = await crypto.subtle.sign("HMAC", k, bytes(`leitura-pin:${pin}`));
	const base = await crypto.subtle.importKey("raw", misturado, "PBKDF2", false, ["deriveBits"]);
	return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: bytes(sal), iterations: 20_000 }, base, 256));
}

function iguais(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let d = 0;
	for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return d === 0;
}

export function validarPin(v: unknown): string {
	if (typeof v !== "string" || !/^\d{4}$/.test(v)) throw new ErroValidacao("o PIN tem 4 números");
	return v;
}

// ── Pessoas, convites e aparelhos ──────────────────────────────────────────

const semAcento = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();

export type Pessoa = { pessoa: string; nome: string; meta_min: number };

/** Acha a pessoa pelo nome ("Leo", "fran"). Sem nome = Leo. */
export async function acharPessoa(db: Client, nome?: unknown): Promise<Pessoa> {
	const rs = await db.execute("SELECT pessoa, nome, meta_min FROM leitura_pessoas ORDER BY rowid");
	const todas = rs.rows.map((r) => ({ pessoa: String(r.pessoa), nome: String(r.nome), meta_min: Number(r.meta_min) }));
	const alvo = semAcento(typeof nome === "string" && nome.trim() ? nome : "leo");
	const p = todas.find((x) => x.pessoa === alvo || semAcento(x.nome) === alvo);
	if (!p) throw new ErroValidacao(`pessoa deve ser ${todas.map((x) => x.nome).join(" ou ")}`);
	return p;
}

/** Sem 0/O, 1/I/L e U, que se confundem ao digitar. */
const LETRAS = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const limparCodigo = (v: unknown) => String(v ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "");

/** Código de uso único, válido por 24 h. Um novo convite cancela o anterior da mesma pessoa. */
export async function criarConvite(db: Client, pessoa: string, agora = Date.now()): Promise<string> {
	let c = "";
	while (c.length < 8) for (const b of aleatorio(16)) if (b < 240 && c.length < 8) c += LETRAS[b % LETRAS.length];
	await db.batch(
		[
			{ sql: "DELETE FROM leitura_convites WHERE pessoa = ? OR expira_em < ?", args: [pessoa, agora] },
			{ sql: "INSERT INTO leitura_convites (codigo_hash, pessoa, expira_em) VALUES (?, ?, ?)", args: [await sha256(c), pessoa, agora + CONVITE_MS] },
		],
		"write",
	);
	return `${c.slice(0, 4)}-${c.slice(4)}`;
}

async function novoAparelho(db: Client | Transaction, pessoa: string): Promise<string> {
	const token = hex(aleatorio(32));
	await db.execute({ sql: "INSERT INTO leitura_aparelhos (token_hash, pessoa) VALUES (?, ?)", args: [await sha256(token), pessoa] });
	return token;
}

async function gravarPin(db: Client | Transaction, pessoa: string, pin: string, segredo: string) {
	const sal = hex(aleatorio(16));
	await db.execute({
		sql: "UPDATE leitura_pessoas SET pin_hash = ?, pin_sal = ?, erros = 0, bloqueios = 0, bloqueado_ate = 0 WHERE pessoa = ?",
		args: [await hashPin(pin, sal, segredo), sal, pessoa],
	});
}

/** Primeiro acesso ou PIN esquecido: gasta o convite, grava o PIN e desliga os aparelhos antigos. O histórico fica. */
export async function usarConvite(db: Client, segredo: string, d: { pessoa: unknown; codigo: unknown; pin: unknown }, agora = Date.now()) {
	const pin = validarPin(d.pin);
	const p = await acharPessoa(db, d.pessoa);
	const codigo = await sha256(limparCodigo(d.codigo));
	const tx = await db.transaction("write");
	try {
		const r = await tx.execute({
			sql: "DELETE FROM leitura_convites WHERE codigo_hash = ? AND pessoa = ? AND expira_em > ?",
			args: [codigo, p.pessoa, agora],
		});
		if (!r.rowsAffected) throw new ErroAcesso(`Código inválido, vencido ou já usado para ${p.nome}.`);
		await gravarPin(tx, p.pessoa, pin, segredo);
		await tx.execute({ sql: "DELETE FROM leitura_aparelhos WHERE pessoa = ?", args: [p.pessoa] });
		const token = await novoAparelho(tx, p.pessoa);
		await tx.commit();
		return { token, pessoa: p.pessoa, nome: p.nome };
	} finally {
		tx.close();
	}
}

/**
 * Confere o PIN. A tentativa é contada ANTES da conferência, numa instrução só: muitos pedidos ao mesmo tempo
 * não passam de 5 tentativas.
 */
async function conferirPin(db: Client, segredo: string, pessoa: string, pinDado: unknown, agora: number) {
	const pin = validarPin(pinDado);
	const rs = await db.execute({
		sql: `UPDATE leitura_pessoas SET
				erros = CASE WHEN erros >= ${MAX_ERROS} THEN 1 ELSE erros + 1 END,
				bloqueios = bloqueios + (CASE WHEN erros = ${MAX_ERROS - 1} THEN 1 ELSE 0 END),
				bloqueado_ate = CASE WHEN erros = ${MAX_ERROS - 1} THEN ? ELSE 0 END
			WHERE pessoa = ? AND bloqueado_ate <= ? AND bloqueios < ${MAX_BLOQUEIOS} AND pin_hash IS NOT NULL
			RETURNING pin_hash, pin_sal, erros`,
		args: [agora + BLOQUEIO_MS, pessoa, agora],
	});
	const l = rs.rows[0];
	if (!l) {
		const s = (await db.execute({ sql: "SELECT pin_hash, bloqueios, bloqueado_ate FROM leitura_pessoas WHERE pessoa = ?", args: [pessoa] })).rows[0];
		if (!s?.pin_hash) throw new ErroAcesso("Ainda não há PIN. Use o código de convite no primeiro acesso.");
		const faltam = Math.ceil((Number(s.bloqueado_ate) - agora) / 60_000);
		if (Number(s.bloqueios) >= MAX_BLOQUEIOS) throw new ErroAcesso("Erros demais: peça um novo código de convite para redefinir o PIN.", 429);
		throw new ErroAcesso(`Muitos erros. Tente de novo em ${Math.max(1, faltam)} min.`, 429);
	}
	if (!iguais(await hashPin(pin, String(l.pin_sal), segredo), String(l.pin_hash))) {
		const restam = MAX_ERROS - Number(l.erros);
		if (restam <= 0) throw new ErroAcesso("PIN errado 5 vezes. Bloqueado por 15 minutos.", 429);
		throw new ErroAcesso(`PIN errado. ${restam === 1 ? "Resta 1 tentativa" : `Restam ${restam} tentativas`}.`);
	}
	await db.execute({ sql: "UPDATE leitura_pessoas SET erros = 0, bloqueios = 0, bloqueado_ate = 0 WHERE pessoa = ?", args: [pessoa] });
}

export async function entrar(db: Client, segredo: string, d: { pessoa: unknown; pin: unknown }, agora = Date.now()) {
	const p = await acharPessoa(db, d.pessoa);
	await conferirPin(db, segredo, p.pessoa, d.pin, agora);
	return { token: await novoAparelho(db, p.pessoa), pessoa: p.pessoa, nome: p.nome };
}

/** Dono do aparelho, ou erro 401. */
export async function pessoaDoToken(db: Client, token: unknown): Promise<string> {
	if (typeof token === "string" && /^[0-9a-f]{64}$/.test(token)) {
		const rs = await db.execute({ sql: "SELECT pessoa FROM leitura_aparelhos WHERE token_hash = ?", args: [await sha256(token)] });
		if (rs.rows[0]) return String(rs.rows[0].pessoa);
	}
	throw new ErroAcesso("Este aparelho saiu da conta. Entre de novo com o PIN.");
}

/** Troca o PIN e desliga os outros aparelhos da pessoa. */
export async function trocarPin(db: Client, segredo: string, token: string, d: { pin_atual: unknown; pin_novo: unknown }, agora = Date.now()) {
	const pessoa = await pessoaDoToken(db, token);
	const novo = validarPin(d.pin_novo);
	await conferirPin(db, segredo, pessoa, d.pin_atual, agora);
	await gravarPin(db, pessoa, novo, segredo);
	await db.execute({ sql: "DELETE FROM leitura_aparelhos WHERE pessoa = ? AND token_hash <> ?", args: [pessoa, await sha256(token)] });
}

export async function sairAparelho(db: Client, token: string) {
	await db.execute({ sql: "DELETE FROM leitura_aparelhos WHERE token_hash = ?", args: [await sha256(token)] });
}

// ── Trechos lidos ──────────────────────────────────────────────────────────

export type Trecho = [number, number];

/** Ordena e junta trechos que se tocam. */
export function juntar(trechos: Trecho[]): Trecho[] {
	const r: Trecho[] = [];
	for (const [a, b] of trechos.filter((t) => t[1] > t[0]).sort((x, y) => x[0] - y[0])) {
		const u = r[r.length - 1];
		if (u && a <= u[1]) u[1] = Math.max(u[1], b);
		else r.push([a, b]);
	}
	return r;
}

export const tamanho = (t: Trecho[]) => t.reduce((s, [a, b]) => s + b - a, 0);

// ── Sincronização ──────────────────────────────────────────────────────────

const RE_QUANDO = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

function quando(v: unknown, campo: string): string {
	const m = typeof v === "string" ? RE_QUANDO.exec(v) : null;
	const d = m ? new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) : null;
	if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== m![1]) throw new ErroValidacao(`${campo} deve ser AAAA-MM-DD HH:MM:SS`);
	return v as string;
}

function inteiro(v: unknown, campo: string, min: number, max: number): number {
	if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new ErroValidacao(`${campo} inválido`);
	return v;
}

function textoCurto(v: unknown, campo: string, max: number, vazio = false): string {
	const t = typeof v === "string" ? v.trim().slice(0, max) : "";
	if (!t && !vazio) throw new ErroValidacao(`${campo} vazio`);
	return t;
}

const MAX_TOTAL = 200_000_000;

export type LivroEnviado = {
	id: string; titulo: string; autor: string; tipo: "epub" | "pdf"; total: number; pos: number; progresso: number; //
	aberto_em: string | null; terminado_em: string | null;
};

export function validarLivro(v: unknown): LivroEnviado {
	const o = (v ?? {}) as Record<string, unknown>;
	if (o.tipo !== "epub" && o.tipo !== "pdf") throw new ErroValidacao("tipo deve ser epub ou pdf");
	if (typeof o.progresso !== "number" || !(o.progresso >= 0 && o.progresso <= 1)) throw new ErroValidacao("progresso deve ser de 0 a 1");
	return {
		id: textoCurto(o.id, "id do livro", 64),
		titulo: textoCurto(o.titulo, "titulo", 300),
		autor: textoCurto(o.autor, "autor", 300, true),
		tipo: o.tipo,
		total: inteiro(o.total, "total", 0, MAX_TOTAL),
		pos: inteiro(o.pos, "pos", 0, MAX_TOTAL),
		progresso: o.progresso,
		aberto_em: o.aberto_em == null ? null : quando(o.aberto_em, "aberto_em"),
		terminado_em: o.terminado_em == null ? null : quando(o.terminado_em, "terminado_em"),
	};
}

export type SessaoEnviada = {
	id: string; livro_id: string; inicio: string; fim: string; segundos: number; pos_inicial: number; pos_final: number; trechos: Trecho[]; //
};

const ms = (q: string) => Date.parse(`${q.replace(" ", "T")}Z`);

/** Uma sessão é sempre de um dia só (o app divide à meia-noite de Brasília). */
export function validarSessao(v: unknown, agora = Date.now()): SessaoEnviada {
	const o = (v ?? {}) as Record<string, unknown>;
	const inicio = quando(o.inicio, "inicio");
	const fim = quando(o.fim, "fim");
	const duracao = (ms(fim) - ms(inicio)) / 1000;
	// O fim pode ser a meia-noite do dia seguinte.
	if (duracao < 0 || (fim.slice(0, 10) !== inicio.slice(0, 10) && !(fim.endsWith("00:00:00") && duracao <= 86_400))) throw new ErroValidacao("sessão com horário impossível");
	if (ms(inicio) > agora - 3 * 3600_000 + 24 * 3600_000) throw new ErroValidacao("sessão no futuro");
	const segundos = inteiro(o.segundos, "segundos", 0, 86_400);
	if (segundos > duracao + 60) throw new ErroValidacao("sessão com mais tempo do que durou");
	if (!Array.isArray(o.trechos) || o.trechos.length > 2000) throw new ErroValidacao("trechos inválidos");
	return {
		id: textoCurto(o.id, "id da sessão", 64),
		livro_id: textoCurto(o.livro_id, "livro_id", 64),
		inicio,
		fim,
		segundos,
		pos_inicial: inteiro(o.pos_inicial, "pos_inicial", 0, MAX_TOTAL),
		pos_final: inteiro(o.pos_final, "pos_final", 0, MAX_TOTAL),
		trechos: juntar(o.trechos.map((t) => {
			const [a, b] = Array.isArray(t) ? t : [];
			return [inteiro(a, "trecho", 0, MAX_TOTAL), inteiro(b, "trecho", 0, MAX_TOTAL)] as Trecho;
		})),
	};
}

export async function gravarMetaLeitura(db: Client, pessoa: string, minutos: unknown): Promise<number> {
	const m = inteiro(minutos, "meta (5 a 600 minutos)", META_LEITURA_MIN, META_LEITURA_MAX);
	await db.execute({ sql: "UPDATE leitura_pessoas SET meta_min = ? WHERE pessoa = ?", args: [m, pessoa] });
	return m;
}

/**
 * Recebe o que mudou no aparelho. Pode chegar repetido ou aos pedaços: a mesma sessão (mesmo id) só cresce,
 * e página já lida não soma de novo. Item com defeito é devolvido em "recusadas", sem travar os outros.
 */
export async function sincronizar(db: Client, pessoa: string, d: { livros?: unknown; sessoes?: unknown; meta_min?: unknown }, agora = Date.now()) {
	const lista = (v: unknown, campo: string) => {
		if (v == null) return [];
		if (!Array.isArray(v) || v.length > 500) throw new ErroValidacao(`${campo} deve ser uma lista de até 500`);
		return v as unknown[];
	};
	const recusadas: { id: unknown; motivo: string }[] = [];
	const validos = <T>(itens: unknown[], f: (v: unknown) => T) =>
		itens.flatMap((v) => {
			try {
				return [f(v)];
			} catch (e) {
				if (!(e instanceof ErroValidacao)) throw e;
				recusadas.push({ id: (v as { id?: unknown } | null)?.id ?? null, motivo: e.message });
				return [];
			}
		});
	const livros = validos(lista(d.livros, "livros"), validarLivro);
	const sessoes = validos(lista(d.sessoes, "sessoes"), (v) => validarSessao(v, agora));

	if (livros.length || sessoes.length) {
		const tx = await db.transaction("write");
		try {
			for (const l of livros) {
				// A posição mais recente vence (a pessoa pode ler o mesmo livro em dois aparelhos).
				await tx.execute({
					sql: `INSERT INTO leitura_livros (pessoa, livro_id, titulo, autor, tipo, total, pos, progresso, aberto_em, terminado_em)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
						ON CONFLICT (pessoa, livro_id) DO UPDATE SET titulo = excluded.titulo, autor = excluded.autor, total = excluded.total,
							pos = excluded.pos, progresso = excluded.progresso, aberto_em = excluded.aberto_em, terminado_em = excluded.terminado_em
						WHERE COALESCE(excluded.aberto_em, '') >= COALESCE(aberto_em, '')`,
					args: [pessoa, l.id, l.titulo, l.autor, l.tipo, l.total, l.pos, l.progresso, l.aberto_em, l.terminado_em],
				});
			}
			for (const s of sessoes) {
				const livro = (await tx.execute({ sql: "SELECT tipo, lido FROM leitura_livros WHERE pessoa = ? AND livro_id = ?", args: [pessoa, s.livro_id] })).rows[0];
				if (!livro) {
					recusadas.push({ id: s.id, motivo: "livro desconhecido" });
					continue;
				}
				const antes = JSON.parse(String(livro.lido)) as Trecho[];
				const antesTam = tamanho(antes);
				const depois = juntar([...antes.map(([a, b]) => [a, b] as Trecho), ...s.trechos]);
				const novas = (tamanho(depois) - antesTam) / (livro.tipo === "epub" ? CARACTERES_POR_PAGINA : 1);
				await tx.execute({
					sql: `INSERT INTO leitura_sessoes (pessoa, id, livro_id, data, inicio, fim, segundos, pos_inicial, pos_final, paginas)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
						ON CONFLICT (pessoa, id) DO UPDATE SET
							paginas = paginas + excluded.paginas,
							pos_final = CASE WHEN excluded.segundos >= segundos THEN excluded.pos_final ELSE pos_final END,
							fim = MAX(fim, excluded.fim),
							segundos = MAX(segundos, excluded.segundos)`,
					args: [pessoa, s.id, s.livro_id, s.inicio.slice(0, 10), s.inicio, s.fim, s.segundos, s.pos_inicial, s.pos_final, novas],
				});
				if (novas > 0) {
					await tx.execute({ sql: "UPDATE leitura_livros SET lido = ? WHERE pessoa = ? AND livro_id = ?", args: [JSON.stringify(depois), pessoa, s.livro_id] });
				}
			}
			await tx.commit();
		} finally {
			tx.close();
		}
	}
	if (d.meta_min != null) await gravarMetaLeitura(db, pessoa, d.meta_min);
	return { ...(await estadoLeitura(db, pessoa)), recusadas };
}

/** Tudo que o app precisa para a tela de progresso, inclusive o que veio de outro aparelho ou do Claude. */
export async function estadoLeitura(db: Client, pessoa: string) {
	const [p, dias, livros] = await db.batch(
		[
			{ sql: "SELECT nome, meta_min FROM leitura_pessoas WHERE pessoa = ?", args: [pessoa] },
			{ sql: "SELECT data, SUM(segundos) AS segundos, SUM(paginas) AS paginas FROM leitura_sessoes WHERE pessoa = ? GROUP BY data ORDER BY data", args: [pessoa] },
			{ sql: "SELECT livro_id, titulo, autor, tipo, lido, terminado_em FROM leitura_livros WHERE pessoa = ?", args: [pessoa] },
		],
		"read",
	);
	return {
		pessoa,
		nome: String(p!.rows[0]?.nome),
		meta_min: Number(p!.rows[0]?.meta_min),
		dias: dias!.rows.map((r) => ({ data: String(r.data), segundos: Number(r.segundos), paginas: Number(r.paginas) })),
		livros: livros!.rows.map((r) => ({
			id: String(r.livro_id),
			titulo: String(r.titulo),
			autor: String(r.autor),
			tipo: String(r.tipo),
			lido: JSON.parse(String(r.lido)) as Trecho[],
			terminado_em: r.terminado_em == null ? null : String(r.terminado_em),
		})),
	};
}
