/// Metas diárias de calorias e macros (card "Hoje no prato"). Só cálculo: sem banco e sem tela.
library;

/// Ajustes editáveis da meta.
class AjustesMeta {
  const AjustesMeta({this.proteinaPorKg = 2, this.kcalExtras = 200, this.gorduraPct = 25});
  final double proteinaPorKg;
  final double kcalExtras;
  final double gorduraPct;

  factory AjustesMeta.fromJson(Map<String, dynamic>? j) {
    const p = AjustesMeta();
    return AjustesMeta(
      proteinaPorKg: (j?['proteina_por_kg'] as num?)?.toDouble() ?? p.proteinaPorKg,
      kcalExtras: (j?['kcal_extras'] as num?)?.toDouble() ?? p.kcalExtras,
      gorduraPct: (j?['gordura_pct'] as num?)?.toDouble() ?? p.gorduraPct,
    );
  }

  Map<String, dynamic> toJson() => {'proteina_por_kg': proteinaPorKg, 'kcal_extras': kcalExtras, 'gordura_pct': gorduraPct};
}

/// Gasto médio e peso usados na meta de um dia. Ficam gravados para a meta não mudar durante o dia.
class BaseMeta {
  const BaseMeta({required this.data, required this.gastoMedio, required this.peso});
  final String data; // AAAA-MM-DD
  final double gastoMedio;
  final double peso;

  static BaseMeta? fromJson(Map<String, dynamic>? j) => j == null
      ? null
      : BaseMeta(data: '${j['data']}', gastoMedio: (j['gasto_medio'] as num).toDouble(), peso: (j['peso'] as num).toDouble());

  Map<String, dynamic> toJson() => {'data': data, 'gasto_medio': gastoMedio, 'peso': peso};
}

/// Usado quando há menos de [diasMinimos] dias válidos (ou nenhuma medição com metabolismo).
const double gastoPadrao = 2800;
const int diasMinimos = 3;

/// Média de (basal + calorias ativas) dos 7 dias antes de [hoje] (AAAA-MM-DD). Dia sem calorias ativas não entra.
/// [ativasPorDia]: AAAA-MM-DD → calorias ativas.
double gastoMedio({required String hoje, required double? basal, required Map<String, double?> ativasPorDia}) {
  if (basal == null) return gastoPadrao;
  final d = DateTime.parse(hoje);
  final ativas = <double>[];
  for (var i = 1; i <= 7; i++) {
    final dia = DateTime.utc(d.year, d.month, d.day - i).toIso8601String().substring(0, 10);
    final a = ativasPorDia[dia];
    if (a != null && a > 0) ativas.add(a);
  }
  if (ativas.length < diasMinimos) return gastoPadrao;
  return basal + ativas.reduce((a, b) => a + b) / ativas.length;
}

class MetaDia {
  const MetaDia({required this.kcal, required this.proteinaG, required this.carboG, required this.gorduraG});
  final double kcal;
  final double proteinaG;
  final double carboG;
  final double gorduraG;

  factory MetaDia.calcular(BaseMeta base, [AjustesMeta ajustes = const AjustesMeta()]) {
    final kcal = ((base.gastoMedio + ajustes.kcalExtras) / 10).round() * 10.0;
    final proteina = ajustes.proteinaPorKg * base.peso;
    final gordura = kcal * ajustes.gorduraPct / 100 / 9;
    final carbo = (kcal - proteina * 4 - gordura * 9) / 4;
    // Ajustes extremos podem não deixar calorias para o carboidrato.
    return MetaDia(kcal: kcal, proteinaG: proteina, carboG: carbo < 0 ? 0 : carbo, gorduraG: gordura);
  }
}

/// "faltam 86 g", "meta batida" ou "+12 g". Usa os valores arredondados, iguais aos que aparecem na tela.
String situacaoMeta(double gramas, double meta) {
  final falta = meta.round() - gramas.round();
  if (falta > 0) return 'faltam $falta g';
  return falta == 0 ? 'meta batida' : '+${-falta} g';
}
