/**
 * Leitura de livros (app Leitura): pessoas com PIN, aparelhos, livros e sessões.
 * Só tabelas próprias (leitura_*). Cada consulta é filtrada pela pessoa dona do aparelho, nunca por um nome vindo do app.
 */
import type { Client, Transaction } from "@libsql/client/web";
import { diasEntre, inicioSemana, somarDias } from "./analise.ts";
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
	// Palavras e trechos marcados no app. inicio/fim: EPUB = caracteres desde o começo do livro; PDF = página x 100.000 + letra na página.
	// Removida: fica só a linha, sem o texto, para um reenvio atrasado não trazer a marcação de volta.
	`CREATE TABLE IF NOT EXISTS leitura_marcacoes (
		pessoa TEXT NOT NULL REFERENCES leitura_pessoas(pessoa),
		id TEXT NOT NULL,
		livro_id TEXT NOT NULL,
		livro TEXT NOT NULL,
		autor TEXT NOT NULL DEFAULT '',
		capitulo TEXT NOT NULL DEFAULT '',
		pagina INTEGER NOT NULL,
		inicio INTEGER NOT NULL,
		fim INTEGER NOT NULL,
		tipo TEXT NOT NULL CHECK (tipo IN ('palavra', 'trecho')),
		texto TEXT NOT NULL,
		contexto TEXT NOT NULL DEFAULT '',
		criada_em TEXT NOT NULL,
		status TEXT NOT NULL DEFAULT 'nova' CHECK (status IN ('nova', 'explicada')),
		resumo TEXT NOT NULL DEFAULT '',
		explicada_em TEXT,
		removida_em TEXT,
		PRIMARY KEY (pessoa, id)
	)`,
	// O mesmo lugar do livro só tem uma marcação, mesmo salva em dois aparelhos.
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_leitura_marcacoes_lugar ON leitura_marcacoes(pessoa, livro_id, inicio, fim) WHERE removida_em IS NULL`,
	`CREATE INDEX IF NOT EXISTS idx_leitura_marcacoes_status ON leitura_marcacoes(pessoa, status, criada_em)`,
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
/** Posição de marcação: no PDF é página x 100.000 + letra. */
const MAX_POSICAO = 100_000_000_000;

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

export type MarcacaoEnviada = {
	id: string; livro_id: string; livro: string; autor: string; capitulo: string; pagina: number; inicio: number; fim: number; //
	tipo: "palavra" | "trecho"; texto: string; contexto: string; criada_em: string;
};

export const MAX_TEXTO_MARCACAO = 20_000;

export function validarMarcacao(v: unknown): MarcacaoEnviada {
	const o = (v ?? {}) as Record<string, unknown>;
	if (o.tipo !== "palavra" && o.tipo !== "trecho") throw new ErroValidacao("tipo deve ser palavra ou trecho");
	const inicio = inteiro(o.inicio, "inicio", 0, MAX_POSICAO);
	return {
		id: textoCurto(o.id, "id da marcação", 64),
		livro_id: textoCurto(o.livro_id, "livro_id", 64),
		livro: textoCurto(o.livro, "livro", 300),
		autor: textoCurto(o.autor, "autor", 300, true),
		capitulo: textoCurto(o.capitulo, "capitulo", 300, true),
		pagina: inteiro(o.pagina, "pagina", 1, MAX_TOTAL),
		inicio,
		fim: inteiro(o.fim, "fim", inicio + 1, MAX_POSICAO),
		tipo: o.tipo,
		texto: textoCurto(o.texto, "texto", MAX_TEXTO_MARCACAO),
		contexto: textoCurto(o.contexto, "contexto", MAX_TEXTO_MARCACAO, true),
		criada_em: quando(o.criada_em, "criada_em"),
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
export async function sincronizar(db: Client, pessoa: string, d: { livros?: unknown; sessoes?: unknown; marcacoes?: unknown; marcacoes_removidas?: unknown; meta_min?: unknown }, agora = Date.now()) {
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
	const marcacoes = validos(lista(d.marcacoes, "marcacoes"), validarMarcacao);
	const removidas = lista(d.marcacoes_removidas, "marcacoes_removidas").filter((id) => typeof id === "string");

	if (livros.length || sessoes.length || marcacoes.length || removidas.length) {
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
			// Remoções antes: tirar e marcar de novo o mesmo lugar chega no mesmo pacote.
			for (const id of removidas) {
				await tx.execute({
					sql: `UPDATE leitura_marcacoes SET removida_em = datetime('now', '-3 hours'), texto = '', contexto = '', resumo = ''
						WHERE pessoa = ? AND id = ? AND removida_em IS NULL`,
					args: [pessoa, id as string],
				});
			}
			for (const m of marcacoes) {
				// Reenvio (mesmo id, até de uma já removida) ou mesmo lugar do livro: fica a que já existe.
				await tx.execute({
					sql: `INSERT INTO leitura_marcacoes (pessoa, id, livro_id, livro, autor, capitulo, pagina, inicio, fim, tipo, texto, contexto, criada_em)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
					args: [pessoa, m.id, m.livro_id, m.livro, m.autor, m.capitulo, m.pagina, m.inicio, m.fim, m.tipo, m.texto, m.contexto, m.criada_em],
				});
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
	const [p, dias, livros, marcacoes] = await db.batch(
		[
			{ sql: "SELECT nome, meta_min FROM leitura_pessoas WHERE pessoa = ?", args: [pessoa] },
			{ sql: "SELECT data, SUM(segundos) AS segundos, SUM(paginas) AS paginas FROM leitura_sessoes WHERE pessoa = ? GROUP BY data ORDER BY data", args: [pessoa] },
			{ sql: "SELECT livro_id, titulo, autor, tipo, lido, terminado_em FROM leitura_livros WHERE pessoa = ?", args: [pessoa] },
			{ sql: "SELECT id, livro_id, inicio, fim FROM leitura_marcacoes WHERE pessoa = ? AND removida_em IS NULL ORDER BY criada_em, rowid", args: [pessoa] },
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
		// Só o lugar: é o que o app precisa para sublinhar, inclusive o que foi marcado em outro aparelho.
		marcacoes: marcacoes!.rows.map((r) => ({ id: String(r.id), livro_id: String(r.livro_id), inicio: Number(r.inicio), fim: Number(r.fim) })),
	};
}

// ── Consultas (conector MCP) ───────────────────────────────────────────────

const minutos = (segundos: number) => Math.round(segundos / 6) / 10;
const umaCasa = (n: number) => Math.round(n * 10) / 10;

/** Dias seguidos com pelo menos 1 minuto. O dia de hoje só quebra a sequência amanhã. Mesma regra do app. */
export function diasSeguidos(segundosPorDia: Map<string, number>, hoje: string): number {
	const leu = (d: string) => (segundosPorDia.get(d) ?? 0) >= 60;
	let d = leu(hoje) ? hoje : somarDias(hoje, -1);
	let n = 0;
	for (; leu(d); d = somarDias(d, -1)) n++;
	return n;
}

const NOME_TIPO: Record<string, string> = { epub: "EPUB", pdf: "PDF", papel: "livro de papel" };

/** Livro lido por último e ainda não terminado. */
async function linhaLivroAtual(db: Client, pessoa: string) {
	const rs = await db.execute({
		sql: `SELECT l.*, s.segundos, s.ultima, s.sessoes FROM leitura_livros l
			LEFT JOIN (SELECT livro_id, SUM(segundos) AS segundos, MAX(fim) AS ultima, COUNT(*) AS sessoes
				FROM leitura_sessoes WHERE pessoa = ? GROUP BY livro_id) s ON s.livro_id = l.livro_id
			WHERE l.pessoa = ? AND l.terminado_em IS NULL
			ORDER BY MAX(COALESCE(s.ultima, ''), COALESCE(l.aberto_em, '')) DESC LIMIT 1`,
		args: [pessoa, pessoa],
	});
	return rs.rows[0] ?? null;
}

export async function livroAtual(db: Client, pessoa: string) {
	const l = await linhaLivroAtual(db, pessoa);
	if (!l) return null;
	const porPagina = l.tipo === "epub" ? CARACTERES_POR_PAGINA : 1;
	const total = Math.ceil(Number(l.total) / porPagina);
	return {
		titulo: String(l.titulo),
		autor: String(l.autor) || null,
		tipo: NOME_TIPO[String(l.tipo)],
		pagina: l.tipo === "epub" ? Math.floor(Number(l.pos) / porPagina) + 1 : Number(l.pos) || null,
		total_paginas: total || null,
		progresso_pct: total ? Math.floor(Number(l.progresso) * 100) : null,
		minutos_lidos: minutos(Number(l.segundos ?? 0)),
		sessoes: Number(l.sessoes ?? 0),
		ultima_leitura: l.ultima == null ? (l.aberto_em == null ? null : String(l.aberto_em)) : String(l.ultima),
	};
}

/** Cartão "Leitura" do app Saúde: minutos de cada dia da semana (segunda a domingo), meta e livro atual. */
export async function cartaoLeitura(db: Client, hoje: string) {
	const p = await acharPessoa(db);
	const segunda = inicioSemana(hoje);
	const [dias, l] = await Promise.all([
		db.execute({
			sql: "SELECT data, SUM(segundos) AS segundos FROM leitura_sessoes WHERE pessoa = ? AND data BETWEEN ? AND ? GROUP BY data",
			args: [p.pessoa, segunda, somarDias(segunda, 6)],
		}),
		linhaLivroAtual(db, p.pessoa),
	]);
	const porDia = new Map(dias.rows.map((r) => [String(r.data), Number(r.segundos)]));
	return {
		hoje,
		meta_min: p.meta_min,
		// Minutos inteiros, arredondados para baixo como no app Leitura.
		semana: Array.from({ length: 7 }, (_, i) => Math.floor((porDia.get(somarDias(segunda, i)) ?? 0) / 60)),
		livro: l && {
			id: String(l.livro_id),
			titulo: String(l.titulo),
			progresso_pct: Number(l.total) > 0 ? Math.floor(Number(l.progresso) * 100) : null,
		},
	};
}

async function diasDe(db: Client, pessoa: string) {
	const rs = await db.execute({
		sql: "SELECT data, SUM(segundos) AS segundos, SUM(paginas) AS paginas FROM leitura_sessoes WHERE pessoa = ? GROUP BY data ORDER BY data",
		args: [pessoa],
	});
	return rs.rows.map((r) => ({ data: String(r.data), segundos: Number(r.segundos), paginas: Number(r.paginas) }));
}

const MAX_SESSOES = 200;

/** Sessões do período, da mais recente para a mais antiga, com o total de cada livro. */
export async function verLeituras(db: Client, pessoa: string, inicio: string, fim: string) {
	const [sessoes, livros] = await db.batch(
		[
			{
				sql: `SELECT s.*, l.titulo, l.tipo FROM leitura_sessoes s JOIN leitura_livros l ON l.pessoa = s.pessoa AND l.livro_id = s.livro_id
					WHERE s.pessoa = ? AND s.data BETWEEN ? AND ? ORDER BY s.inicio DESC LIMIT ${MAX_SESSOES + 1}`,
				args: [pessoa, inicio, fim],
			},
			{
				sql: `SELECT l.titulo, l.tipo, SUM(s.segundos) AS segundos, SUM(s.paginas) AS paginas, COUNT(*) AS sessoes
					FROM leitura_sessoes s JOIN leitura_livros l ON l.pessoa = s.pessoa AND l.livro_id = s.livro_id
					WHERE s.pessoa = ? AND s.data BETWEEN ? AND ? GROUP BY l.livro_id ORDER BY segundos DESC`,
				args: [pessoa, inicio, fim],
			},
		],
		"read",
	);
	return {
		livros: livros!.rows.map((r) => ({
			titulo: String(r.titulo),
			tipo: NOME_TIPO[String(r.tipo)],
			minutos: minutos(Number(r.segundos)),
			paginas: umaCasa(Number(r.paginas)),
			sessoes: Number(r.sessoes),
		})),
		sessoes: sessoes!.rows.slice(0, MAX_SESSOES).map((r) => ({
			data: String(r.data),
			inicio: String(r.inicio).slice(11, 16),
			fim: String(r.fim).slice(11, 16),
			livro: String(r.titulo),
			minutos: minutos(Number(r.segundos)),
			paginas: umaCasa(Number(r.paginas)),
			// Só as manuais podem ser apagadas.
			...(r.origem === "manual" ? { manual: true, id: String(r.id) } : {}),
		})),
		cortado: sessoes!.rows.length > MAX_SESSOES ? `só as ${MAX_SESSOES} sessões mais recentes` : undefined,
	};
}

export async function resumoLeitura(db: Client, p: Pessoa, inicio: string, fim: string, hoje: string) {
	const todos = await diasDe(db, p.pessoa);
	const dias = todos.filter((d) => d.data >= inicio && d.data <= fim);
	const soma = (f: (d: (typeof dias)[number]) => number) => dias.reduce((s, d) => s + f(d), 0);
	const segundos = soma((d) => d.segundos);
	const paginas = soma((d) => d.paginas);
	// Média a partir do primeiro registro: dias antes de existir leitura não puxam a média para baixo.
	const primeiro = todos[0]?.data;
	const de = primeiro && primeiro > inicio ? primeiro : inicio;
	const ate = fim < hoje ? fim : hoje;
	const nDias = primeiro && de <= ate ? diasEntre(de, ate) + 1 : 0;
	const porDia = new Map(todos.map((d) => [d.data, d.segundos]));
	const terminados = await db.execute({
		sql: "SELECT titulo, autor, terminado_em FROM leitura_livros WHERE pessoa = ? AND substr(terminado_em, 1, 10) BETWEEN ? AND ? ORDER BY terminado_em DESC",
		args: [p.pessoa, inicio, fim],
	});
	const hojeSeg = porDia.get(hoje) ?? 0;
	return {
		minutos: minutos(segundos),
		paginas: umaCasa(paginas),
		dias_com_leitura: dias.filter((d) => d.segundos >= 60).length,
		dias_contados: nDias,
		media_minutos_por_dia: nDias ? minutos(segundos / nDias) : 0,
		media_paginas_por_dia: nDias ? umaCasa(paginas / nDias) : 0,
		dias_com_meta_batida: dias.filter((d) => d.segundos >= p.meta_min * 60).length,
		dias_seguidos: diasSeguidos(porDia, hoje),
		livros_terminados: terminados.rows.map((r) => ({ titulo: String(r.titulo), autor: String(r.autor) || null, data: String(r.terminado_em).slice(0, 10) })),
		hoje: {
			data: hoje,
			minutos: minutos(hojeSeg),
			meta: p.meta_min,
			faltam: minutos(Math.max(0, p.meta_min * 60 - hojeSeg)),
			meta_batida: hojeSeg >= p.meta_min * 60,
		},
	};
}

// ── Livro de papel ─────────────────────────────────────────────────────────

export type LeituraManual = {
	livro: string; minutos: number; autor?: string; data?: string; hora?: string; paginas?: number; //
	pagina_inicial?: number; pagina_final?: number; total_paginas?: number; terminou?: boolean;
};

const MAX_PAGINAS = 20_000;

/** Refaz os números do livro de papel a partir das sessões: página repetida conta uma vez só. */
async function recalcularPapel(tx: Transaction, pessoa: string, livro: string) {
	const ss = (await tx.execute({ sql: "SELECT * FROM leitura_sessoes WHERE pessoa = ? AND livro_id = ? ORDER BY inicio, criado_em, id", args: [pessoa, livro] })).rows;
	let lido: Trecho[] = [];
	let pos = 0;
	for (const s of ss) {
		// Sessão com só a quantidade de páginas: vale o que foi dito.
		if (!Number(s.pos_final)) continue;
		const antes = tamanho(lido);
		lido = juntar([...lido, [Number(s.pos_inicial) - 1, Number(s.pos_final)]]);
		pos = Number(s.pos_final);
		await tx.execute({ sql: "UPDATE leitura_sessoes SET paginas = ? WHERE pessoa = ? AND id = ?", args: [tamanho(lido) - antes, pessoa, String(s.id)] });
	}
	await tx.execute({
		sql: `UPDATE leitura_livros SET lido = ?, pos = ?, aberto_em = ?,
			progresso = CASE WHEN terminado_em IS NOT NULL THEN 1 WHEN total > 0 THEN MIN(1.0, ? * 1.0 / total) ELSE 0 END
			WHERE pessoa = ? AND livro_id = ?`,
		args: [JSON.stringify(lido), pos, ss.reduce<string | null>((m, s) => (m == null || String(s.fim) > m ? String(s.fim) : m), null), pos, pessoa, livro],
	});
}

export async function registrarManual(db: Client, pessoa: string, d: LeituraManual, agora = Date.now()) {
	const local = new Date(agora - 3 * 3600_000).toISOString().slice(0, 19).replace("T", " ");
	const hoje = local.slice(0, 10);
	const titulo = textoCurto(d.livro, "livro", 300);
	const min = inteiro(d.minutos, "minutos (1 a 960)", 1, 960);
	const data = d.data ?? hoje;
	quando(`${data} 00:00:00`, "data");
	if (data > hoje || data < "2000-01-01") throw new ErroValidacao("a data não pode ser no futuro nem antes de 2000");
	if (d.hora != null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(d.hora)) throw new ErroValidacao("hora deve ser HH:MM");
	const pag = (v: number | undefined, nome: string) => (v == null ? null : inteiro(v, nome, 1, MAX_PAGINAS));
	const quantas = pag(d.paginas, "paginas");
	let de = pag(d.pagina_inicial, "pagina_inicial");
	const ate = pag(d.pagina_final, "pagina_final");
	const total = pag(d.total_paginas, "total_paginas");
	if (quantas != null && (de != null || ate != null)) throw new ErroValidacao("informe a quantidade de páginas OU a página inicial e a final, não os dois");
	if (de != null && ate == null) throw new ErroValidacao("falta a pagina_final");

	// Sem hora: hoje, acabou agora; em outro dia, meio-dia.
	const meiaNoite = ms(`${data} 00:00:00`);
	const ini = d.hora != null ? ms(`${data} ${d.hora}:00`) : data === hoje ? Math.max(meiaNoite, ms(local) - min * 60_000) : meiaNoite + 12 * 3600_000;
	const texto = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");
	const inicio = texto(ini);
	const fim = texto(Math.min(ini + min * 60_000, meiaNoite + 86_400_000));
	if (ini > ms(local)) throw new ErroValidacao("a hora ainda não chegou");

	const chave = semAcento(titulo).replace(/\s+/g, " ");
	const livro = `papel-${(await sha256(chave)).slice(0, 32)}`;
	// Mesmo pedido repetido tem o mesmo id: não registra duas vezes.
	const id = `manual-${(await sha256(JSON.stringify([livro, data, d.hora ?? null, min, quantas, d.pagina_inicial ?? null, ate]))).slice(0, 32)}`;

	const tx = await db.transaction("write");
	try {
		const ja = (await tx.execute({ sql: "SELECT 1 FROM leitura_sessoes WHERE pessoa = ? AND id = ?", args: [pessoa, id] })).rows[0];
		if (ja) return { gravado: false as const, id, motivo: "esta leitura já estava registrada; se foi outra igual no mesmo dia, informe a hora de início" };
		const velho = (await tx.execute({ sql: "SELECT titulo, pos FROM leitura_livros WHERE pessoa = ? AND livro_id = ?", args: [pessoa, livro] })).rows[0];
		if (ate != null && de == null) {
			if (!Number(velho?.pos)) throw new ErroValidacao("não sei de onde a leitura começou: informe também a pagina_inicial");
			de = Number(velho!.pos) + 1;
		}
		if (de != null && de > ate!) throw new ErroValidacao(`a página final (${ate}) vem antes da inicial (${de})`);
		const doDia = Number((await tx.execute({ sql: "SELECT COALESCE(SUM(segundos), 0) AS s FROM leitura_sessoes WHERE pessoa = ? AND data = ?", args: [pessoa, data] })).rows[0]!.s);
		if (doDia + min * 60 > 86_400) throw new ErroValidacao(`o dia ${data} passaria de 24 horas de leitura`);

		const terminou = d.terminou === true || (total != null && ate != null && ate >= total);
		await tx.execute({
			sql: `INSERT INTO leitura_livros (pessoa, livro_id, titulo, autor, tipo, total, terminado_em) VALUES (?, ?, ?, ?, 'papel', ?, ?)
				ON CONFLICT (pessoa, livro_id) DO UPDATE SET
					autor = CASE WHEN excluded.autor <> '' THEN excluded.autor ELSE autor END,
					total = CASE WHEN excluded.total > 0 THEN excluded.total ELSE total END,
					terminado_em = COALESCE(excluded.terminado_em, terminado_em)`,
			args: [pessoa, livro, titulo, textoCurto(d.autor, "autor", 300, true), total ?? 0, terminou ? fim : null],
		});
		await tx.execute({
			sql: `INSERT INTO leitura_sessoes (pessoa, id, livro_id, data, inicio, fim, segundos, pos_inicial, pos_final, paginas, origem)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual')`,
			args: [pessoa, id, livro, data, inicio, fim, min * 60, de ?? 0, ate ?? 0, quantas ?? 0],
		});
		await recalcularPapel(tx, pessoa, livro);
		const s = (await tx.execute({ sql: "SELECT paginas FROM leitura_sessoes WHERE pessoa = ? AND id = ?", args: [pessoa, id] })).rows[0]!;
		const outros = velho ? [] : (await tx.execute({ sql: "SELECT titulo FROM leitura_livros WHERE pessoa = ? AND tipo = 'papel' AND livro_id <> ?", args: [pessoa, livro] })).rows;
		await tx.commit();
		return {
			gravado: true as const,
			id,
			livro: velho ? String(velho.titulo) : titulo,
			livro_novo: !velho,
			// Ajuda a notar o mesmo livro escrito de outro jeito.
			outros_livros_de_papel: outros.length ? outros.map((r) => String(r.titulo)) : undefined,
			data,
			minutos: min,
			paginas_novas: Number(s.paginas),
			terminado: terminou,
		};
	} finally {
		tx.close();
	}
}

/** Apaga uma leitura registrada à mão. As medidas pelo app não são apagadas por aqui. */
export async function apagarManual(db: Client, pessoa: string, id: string) {
	const tx = await db.transaction("write");
	try {
		const s = (
			await tx.execute({
				sql: `SELECT s.livro_id, s.data, s.fim, s.segundos, l.titulo FROM leitura_sessoes s JOIN leitura_livros l ON l.pessoa = s.pessoa AND l.livro_id = s.livro_id
					WHERE s.pessoa = ? AND s.id = ? AND s.origem = 'manual'`,
				args: [pessoa, id],
			})
		).rows[0];
		if (!s) return null;
		const livro = String(s.livro_id);
		await tx.execute({ sql: "DELETE FROM leitura_sessoes WHERE pessoa = ? AND id = ?", args: [pessoa, id] });
		await tx.execute({ sql: "UPDATE leitura_livros SET terminado_em = NULL WHERE pessoa = ? AND livro_id = ? AND terminado_em = ?", args: [pessoa, livro, String(s.fim)] });
		await recalcularPapel(tx, pessoa, livro);
		// Livro de papel sem nenhuma leitura some.
		await tx.execute({
			sql: "DELETE FROM leitura_livros WHERE pessoa = ? AND livro_id = ? AND NOT EXISTS (SELECT 1 FROM leitura_sessoes WHERE pessoa = ? AND livro_id = ?)",
			args: [pessoa, livro, pessoa, livro],
		});
		await tx.commit();
		return { livro: String(s.titulo), data: String(s.data), minutos: minutos(Number(s.segundos)) };
	} finally {
		tx.close();
	}
}

// ── Marcações (conector MCP) ───────────────────────────────────────────────

export const MARCACOES_PADRAO = 20;
export const MARCACOES_MAX = 100;
/** Trechos longos: a resposta para antes de ficar grande demais para a conversa. */
const MAX_LETRAS_RESPOSTA = 60_000;

export type FiltroMarcacoes = {
	livro?: string; inicio?: string; fim?: string; tipo?: "palavra" | "trecho"; //
	status?: "nova" | "explicada" | "todas"; limite?: number;
};

/** Marcações da pessoa, da mais antiga para a mais recente. Sem filtro, só as novas. */
export async function verMarcacoes(db: Client, pessoa: string, f: FiltroMarcacoes = {}) {
	const onde = ["pessoa = ?", "removida_em IS NULL"];
	const args: (string | number)[] = [pessoa];
	const status = f.status ?? "nova";
	if (status !== "todas") {
		onde.push("status = ?");
		args.push(status);
	}
	if (f.tipo) {
		onde.push("tipo = ?");
		args.push(f.tipo);
	}
	if (f.inicio && f.fim) {
		onde.push("substr(criada_em, 1, 10) BETWEEN ? AND ?");
		args.push(f.inicio, f.fim);
	}
	if (f.livro?.trim()) {
		// O SQLite não ignora acento: compara aqui.
		const alvo = semAcento(f.livro);
		const nomes = (await db.execute({ sql: "SELECT DISTINCT livro FROM leitura_marcacoes WHERE pessoa = ? AND removida_em IS NULL", args: [pessoa] })).rows
			.map((r) => String(r.livro))
			.filter((n) => semAcento(n).includes(alvo));
		onde.push(`livro IN (${nomes.map(() => "?").join(", ")})`);
		args.push(...nomes);
	}
	const filtro = onde.join(" AND ");
	const limite = Math.min(f.limite ?? MARCACOES_PADRAO, MARCACOES_MAX);
	const [conta, rs] = await db.batch(
		[
			{ sql: `SELECT COUNT(*) AS n FROM leitura_marcacoes WHERE ${filtro}`, args },
			{ sql: `SELECT * FROM leitura_marcacoes WHERE ${filtro} ORDER BY criada_em, rowid LIMIT ?`, args: [...args, limite] },
		],
		"read",
	);
	const total = Number(conta!.rows[0]!.n);
	const marcacoes = [];
	let letras = 0;
	for (const r of rs!.rows) {
		letras += String(r.texto).length + String(r.contexto).length;
		if (marcacoes.length && letras > MAX_LETRAS_RESPOSTA) break;
		marcacoes.push({
			id: String(r.id),
			tipo: String(r.tipo),
			texto: String(r.texto),
			contexto: String(r.contexto) || null,
			livro: String(r.livro),
			autor: String(r.autor) || null,
			capitulo: String(r.capitulo) || null,
			pagina: Number(r.pagina),
			data: String(r.criada_em),
			status: String(r.status),
			resumo: String(r.resumo) || null,
		});
	}
	const faltam = total - marcacoes.length;
	return { total, mostradas: marcacoes.length, aviso: faltam > 0 ? `há mais ${faltam} além destas` : undefined, marcacoes };
}

/** Grava o resumo de cada uma e muda para "explicada". Devolve os ids que não são da pessoa, não existem ou foram removidos. */
export async function marcarExplicadas(db: Client, pessoa: string, itens: { id: string; resumo: string }[]) {
	const rs = await db.batch(
		itens.map((i) => ({
			sql: `UPDATE leitura_marcacoes SET status = 'explicada', resumo = ?, explicada_em = datetime('now', '-3 hours')
				WHERE pessoa = ? AND id = ? AND removida_em IS NULL`,
			args: [textoCurto(i.resumo, "resumo", 1000), pessoa, i.id],
		})),
		"write",
	);
	const nao_encontradas = itens.filter((_, n) => !rs[n]!.rowsAffected).map((i) => i.id);
	return { explicadas: itens.length - nao_encontradas.length, nao_encontradas };
}
