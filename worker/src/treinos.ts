/**
 * Treinos: um registro por grupo muscular treinado num dia (tabela treinos, chave data + grupo)
 * e a meta de dias treinados por semana (tabela config, chave meta_treinos_semana; padrão 4).
 * Semana de segunda a domingo; conta DIAS treinados (2 grupos no mesmo dia = 1 treino).
 */
import type { Client } from "@libsql/client/web";
import { diasEntre, inicioSemana, somarDias } from "./analise.ts";
import { linhas } from "./db.ts";
import { ErroValidacao } from "./validar.ts";

export const GRUPOS = ["costas", "peito", "inferiores"] as const;
export type Grupo = (typeof GRUPOS)[number];

export const NOMES_GRUPO: Record<Grupo, string> = {
	costas: "Costas + bíceps",
	peito: "Peito + tríceps + ombros",
	inferiores: "Inferiores",
};

export const META_TREINOS_PADRAO = 4;
export const META_TREINOS_MIN = 1;
export const META_TREINOS_MAX = 7;
const CHAVE_META = "meta_treinos_semana";

export type RegistroTreino = { data: string; grupo: Grupo; criado_em?: string };
export type DiaTreino = { data: string; grupos: Grupo[] };

// ── Funções puras (testadas em test/treinos.test.ts) ────────────────────────

const APELIDOS: Record<string, Grupo> = {
	costas: "costas",
	costa: "costas",
	biceps: "costas",
	"costas e biceps": "costas",
	"costas + biceps": "costas",
	"costas/biceps": "costas",
	peito: "peito",
	triceps: "peito",
	ombro: "peito",
	ombros: "peito",
	"peito e triceps": "peito",
	"peito + triceps": "peito",
	"peito/triceps": "peito",
	"peito, triceps e ombros": "peito",
	"peito + triceps + ombros": "peito",
	inferiores: "inferiores",
	inferior: "inferiores",
	perna: "inferiores",
	pernas: "inferiores",
	membros_inferiores: "inferiores",
	"membros inferiores": "inferiores",
	gluteo: "inferiores",
	gluteos: "inferiores",
};

/** "Costas/bíceps", "PERNA", "tríceps" → grupo canônico. Erro de validação se não reconhecer. */
export function normalizarGrupo(texto: unknown): Grupo {
	const t = String(texto ?? "")
		.normalize("NFD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase()
		.trim()
		.replace(/\s+/g, " ");
	const g = APELIDOS[t];
	if (!g) throw new ErroValidacao(`grupo deve ser costas, peito ou inferiores (recebi "${String(texto ?? "")}").`);
	return g;
}

/** "AAAA-MM-DD" válida e não futura (hoje = data de Brasília). */
export function validarDataTreino(data: unknown, hoje: string): string {
	const d = String(data ?? "").trim();
	if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`)) || new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) !== d) {
		throw new ErroValidacao(`data deve ser AAAA-MM-DD (recebi "${d}").`);
	}
	if (d > hoje) throw new ErroValidacao(`Não dá para registrar treino em data futura (${d}; hoje é ${hoje}).`);
	return d;
}

export function validarMetaTreinos(n: number): number {
	if (!Number.isInteger(n) || n < META_TREINOS_MIN || n > META_TREINOS_MAX) {
		throw new ErroValidacao(`A meta deve ser de ${META_TREINOS_MIN} a ${META_TREINOS_MAX} dias por semana (recebi ${n}).`);
	}
	return n;
}

/** Registros → um item por dia com os grupos em ordem fixa (costas, peito, inferiores), dias em ordem crescente. */
export function agruparPorDia(regs: { data: string; grupo: Grupo }[]): DiaTreino[] {
	const m = new Map<string, Set<Grupo>>();
	for (const r of regs) {
		const s = m.get(r.data) ?? new Set<Grupo>();
		s.add(r.grupo);
		m.set(r.data, s);
	}
	return [...m.entries()]
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([data, s]) => ({ data, grupos: GRUPOS.filter((g) => s.has(g)) }));
}

/** Dias treinados na semana (segunda a domingo) que contém [dia]. */
export function semanaDe(datasTreinadas: Iterable<string>, dia: string, meta: number) {
	const inicio = inicioSemana(dia);
	const fim = somarDias(inicio, 6);
	const dias = new Set([...datasTreinadas].filter((d) => d >= inicio && d <= fim)).size;
	return { inicio, fim, dias_treinados: dias, meta, meta_batida: dias >= meta, faltam: Math.max(0, meta - dias) };
}

/** Totais por semana (segunda a domingo) das semanas que tocam [inicio, fim], em ordem crescente. */
export function semanasDoPeriodo(datasTreinadas: Iterable<string>, inicio: string, fim: string, meta: number) {
	const datas = [...datasTreinadas];
	const out = [];
	for (let s = inicioSemana(inicio); s <= fim; s = somarDias(s, 7)) out.push(semanaDe(datas, s, meta));
	return out;
}

/** Último treino de cada grupo (até hoje) e há quantos dias foi. Grupo nunca treinado: null. */
export function diasDesdeUltimo(ultimos: Partial<Record<Grupo, string | null>>, hoje: string) {
	return Object.fromEntries(
		GRUPOS.map((g) => {
			const u = ultimos[g] ?? null;
			return [g, { nome: NOMES_GRUPO[g], ultimo: u, dias_desde: u ? diasEntre(u, hoje) : null }];
		}),
	) as Record<Grupo, { nome: string; ultimo: string | null; dias_desde: number | null }>;
}

// ── Banco ───────────────────────────────────────────────────────────────────

export async function lerMetaTreinos(db: Client): Promise<number> {
	const rs = await db.execute({ sql: "SELECT valor FROM config WHERE chave = ?", args: [CHAVE_META] });
	const v = Number(linhas<{ valor: string }>(rs)[0]?.valor);
	return Number.isInteger(v) && v >= META_TREINOS_MIN && v <= META_TREINOS_MAX ? v : META_TREINOS_PADRAO;
}

export async function gravarMetaTreinos(db: Client, n: number) {
	const anterior = await lerMetaTreinos(db);
	await db.execute({
		sql: `INSERT INTO config (chave, valor) VALUES (?, ?)
			ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor, atualizado_em = datetime('now', '-3 hours')`,
		args: [CHAVE_META, String(validarMetaTreinos(n))],
	});
	return { anterior, atual: n };
}

/** Marca o grupo no dia. Devolve false se já estava marcado (não duplica). */
export async function marcarTreino(db: Client, data: string, grupo: Grupo): Promise<boolean> {
	const rs = await db.execute({ sql: "INSERT OR IGNORE INTO treinos (data, grupo) VALUES (?, ?)", args: [data, grupo] });
	return rs.rowsAffected > 0;
}

/** Desmarca o grupo no dia. Devolve false se não estava marcado. */
export async function desmarcarTreino(db: Client, data: string, grupo: Grupo): Promise<boolean> {
	const rs = await db.execute({ sql: "DELETE FROM treinos WHERE data = ? AND grupo = ?", args: [data, grupo] });
	return rs.rowsAffected > 0;
}

export async function lerTreinos(db: Client, inicio: string, fim: string): Promise<RegistroTreino[]> {
	const rs = await db.execute({
		sql: "SELECT data, grupo, criado_em FROM treinos WHERE data BETWEEN ? AND ? ORDER BY data, grupo",
		args: [inicio, fim],
	});
	return linhas<RegistroTreino>(rs);
}

export async function gruposDoDia(db: Client, data: string): Promise<DiaTreino> {
	return agruparPorDia(await lerTreinos(db, data, data))[0] ?? { data, grupos: [] };
}

/** Resumo para hoje: semana atual x meta, dias desde o último treino de cada grupo e grupos de hoje. */
export async function resumoTreinos(db: Client, hoje: string) {
	const inicio = inicioSemana(hoje);
	const [semana, ultimosRs, meta] = await Promise.all([
		lerTreinos(db, inicio, somarDias(inicio, 6)),
		db.execute({ sql: "SELECT grupo, MAX(data) AS ultimo FROM treinos WHERE data <= ? GROUP BY grupo", args: [hoje] }),
		lerMetaTreinos(db),
	]);
	const ultimos = Object.fromEntries(linhas<{ grupo: Grupo; ultimo: string }>(ultimosRs).map((r) => [r.grupo, r.ultimo]));
	return {
		hoje,
		treinou_hoje: GRUPOS.filter((g) => semana.some((r) => r.data === hoje && r.grupo === g)),
		semana: semanaDe(
			semana.map((r) => r.data),
			hoje,
			meta,
		),
		por_grupo: diasDesdeUltimo(ultimos, hoje),
	};
}
