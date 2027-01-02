/// Medição da balança (ou manual), no mesmo formato da tabela `medicoes` do Worker.
class Medicao {
  final String medidoEm; // "AAAA-MM-DD HH:MM:SS", horário local
  final double peso;
  final int? impedancia;
  final double? imc;
  final double? gorduraPct;
  final double? aguaPct;
  final double? musculoKg;
  final double? ossoKg;
  final double? visceral;
  final double? metabolismoKcal;
  final double? proteinaPct;
  final String origem;

  const Medicao({
    required this.medidoEm,
    required this.peso,
    this.impedancia,
    this.imc,
    this.gorduraPct,
    this.aguaPct,
    this.musculoKg,
    this.ossoKg,
    this.visceral,
    this.metabolismoKcal,
    this.proteinaPct,
    this.origem = 'balanca',
  });

  DateTime get data => DateTime.parse(medidoEm.replaceFirst(' ', 'T'));

  Map<String, dynamic> toJson() => {
        'medido_em': medidoEm,
        'peso': peso,
        'impedancia': impedancia,
        'imc': imc,
        'gordura_pct': gorduraPct,
        'agua_pct': aguaPct,
        'musculo_kg': musculoKg,
        'osso_kg': ossoKg,
        'visceral': visceral,
        'metabolismo_kcal': metabolismoKcal,
        'proteina_pct': proteinaPct,
        'origem': origem,
      };

  static double? _d(dynamic v) => v is num ? v.toDouble() : null;

  factory Medicao.fromJson(Map<String, dynamic> j) => Medicao(
        medidoEm: '${j['medido_em']}',
        peso: (j['peso'] as num).toDouble(),
        impedancia: (j['impedancia'] as num?)?.round(),
        imc: _d(j['imc']),
        gorduraPct: _d(j['gordura_pct']),
        aguaPct: _d(j['agua_pct']),
        musculoKg: _d(j['musculo_kg']),
        ossoKg: _d(j['osso_kg']),
        visceral: _d(j['visceral']),
        metabolismoKcal: _d(j['metabolismo_kcal']),
        proteinaPct: _d(j['proteina_pct']),
        origem: '${j['origem'] ?? 'balanca'}',
      );
}

/// Resumo de um dia da pulseira, no formato da tabela `atividade_diaria`.
/// O sono fica na data em que você acordou.
class AtividadeDia {
  final String data; // AAAA-MM-DD
  final int? passos;
  final double? calorias;
  final double? fcRepouso;

  /// true = FC de repouso calculada pelo app (o Mi Fitness não mandou a dele); false = a do Health Connect.
  final bool? fcRepousoEstimada;
  final double? fcMedia;
  final double? sonoMin;
  final double? sonoProfundoMin;
  final double? sonoLeveMin;
  final double? sonoRemMin;
  final double? acordadoMin;
  final double? spo2Medio;

  const AtividadeDia({
    required this.data,
    this.passos,
    this.calorias,
    this.fcRepouso,
    this.fcRepousoEstimada,
    this.fcMedia,
    this.sonoMin,
    this.sonoProfundoMin,
    this.sonoLeveMin,
    this.sonoRemMin,
    this.acordadoMin,
    this.spo2Medio,
  });

  /// Junta com o que já estava salvo: campo que veio vazio nesta leitura mantém o valor anterior
  /// (ex.: uma leitura em segundo plano que falhou só para passos não apaga os passos do dia).
  AtividadeDia mesclarSobre(AtividadeDia? antigo) {
    if (antigo == null) return this;
    final usaFcNova = fcRepouso != null;
    return AtividadeDia(
      data: data,
      passos: passos ?? antigo.passos,
      calorias: calorias ?? antigo.calorias,
      fcRepouso: usaFcNova ? fcRepouso : antigo.fcRepouso,
      fcRepousoEstimada: usaFcNova ? fcRepousoEstimada : antigo.fcRepousoEstimada,
      fcMedia: fcMedia ?? antigo.fcMedia,
      sonoMin: sonoMin ?? antigo.sonoMin,
      sonoProfundoMin: sonoMin != null ? sonoProfundoMin : antigo.sonoProfundoMin,
      sonoLeveMin: sonoMin != null ? sonoLeveMin : antigo.sonoLeveMin,
      sonoRemMin: sonoMin != null ? sonoRemMin : antigo.sonoRemMin,
      acordadoMin: sonoMin != null ? acordadoMin : antigo.acordadoMin,
      spo2Medio: spo2Medio ?? antigo.spo2Medio,
    );
  }

  /// Por que o sono deste dia é impossível (o servidor recusaria), ou null se está ok.
  /// Regras: cada campo entre 0 e 1440 min, e profundo + leve + REM não passa do total (tolerância de
  /// arredondamento). O total já não inclui o tempo acordado.
  String? get problemaSono {
    final campos = {
      'sono_min': sonoMin,
      'sono_profundo_min': sonoProfundoMin,
      'sono_leve_min': sonoLeveMin,
      'sono_rem_min': sonoRemMin,
      'acordado_min': acordadoMin,
    };
    for (final e in campos.entries) {
      final v = e.value;
      if (v != null && (v.isNaN || v < 0 || v > 1440)) return '${e.key} fora da faixa (0–1440): ${v.round()}';
    }
    final estagios = (sonoProfundoMin ?? 0) + (sonoLeveMin ?? 0) + (sonoRemMin ?? 0);
    if (sonoMin != null && estagios > sonoMin! + 3) {
      return 'estágios (${estagios.round()} min) passam do total (${sonoMin!.round()} min)';
    }
    return null;
  }

  /// O mesmo dia sem os campos de sono (os outros campos seguem).
  AtividadeDia semSono() => AtividadeDia(
        data: data,
        passos: passos,
        calorias: calorias,
        fcRepouso: fcRepouso,
        fcRepousoEstimada: fcRepousoEstimada,
        fcMedia: fcMedia,
        spo2Medio: spo2Medio,
      );

  bool get vazio =>
      passos == null &&
      calorias == null &&
      fcRepouso == null &&
      fcMedia == null &&
      sonoMin == null &&
      spo2Medio == null;

  Map<String, dynamic> toJson() => {
        'data': data,
        'passos': passos,
        'calorias': calorias,
        'fc_repouso': fcRepouso,
        'fc_repouso_estimada': fcRepousoEstimada == null ? null : (fcRepousoEstimada! ? 1 : 0),
        'fc_media': fcMedia,
        'sono_min': sonoMin,
        'sono_profundo_min': sonoProfundoMin,
        'sono_leve_min': sonoLeveMin,
        'sono_rem_min': sonoRemMin,
        'acordado_min': acordadoMin,
        'spo2_medio': spo2Medio,
      };

  static double? _d(dynamic v) => v is num ? v.toDouble() : null;

  factory AtividadeDia.fromJson(Map<String, dynamic> j) => AtividadeDia(
        data: '${j['data']}',
        passos: (j['passos'] as num?)?.round(),
        calorias: _d(j['calorias']),
        fcRepouso: _d(j['fc_repouso']),
        fcRepousoEstimada: j['fc_repouso_estimada'] == null ? null : (j['fc_repouso_estimada'] == 1 || j['fc_repouso_estimada'] == true),
        fcMedia: _d(j['fc_media']),
        sonoMin: _d(j['sono_min']),
        sonoProfundoMin: _d(j['sono_profundo_min']),
        sonoLeveMin: _d(j['sono_leve_min']),
        sonoRemMin: _d(j['sono_rem_min']),
        acordadoMin: _d(j['acordado_min']),
        spo2Medio: _d(j['spo2_medio']),
      );
}

/// Refeições e água de um dia, vindas do Worker (GET /prato). As refeições são as que o conector Saúde grava.
class PratoDia {
  const PratoDia({
    required this.data,
    required this.refeicoes,
    required this.kcal,
    this.proteinaG = 0,
    this.carboG = 0,
    this.gorduraG = 0,
    this.ultimaRefeicao,
    this.aguaMl = 0,
    this.metaAguaMl,
  });

  final String data; // AAAA-MM-DD
  final int refeicoes;
  final double kcal;
  final double proteinaG;
  final double carboG;
  final double gorduraG;

  /// "AAAA-MM-DD HH:MM:SS" da última refeição do dia (null se não houve).
  final String? ultimaRefeicao;
  final int aguaMl;
  final int? metaAguaMl;

  bool get temRefeicao => refeicoes > 0;

  /// % das calorias que vem de cada macro, em inteiros que somam 100.
  ({int proteina, int carbo, int gordura}) get pctMacros {
    final p = percentuaisInteiros([proteinaG * 4, carboG * 4, gorduraG * 9]);
    return (proteina: p[0], carbo: p[1], gordura: p[2]);
  }

  factory PratoDia.fromJson(Map<String, dynamic> j) => PratoDia(
        data: '${j['data']}',
        refeicoes: (j['refeicoes'] as num?)?.round() ?? 0,
        kcal: (j['kcal'] as num?)?.toDouble() ?? 0,
        proteinaG: (j['proteina_g'] as num?)?.toDouble() ?? 0,
        carboG: (j['carbo_g'] as num?)?.toDouble() ?? 0,
        gorduraG: (j['gordura_g'] as num?)?.toDouble() ?? 0,
        ultimaRefeicao: j['ultima_refeicao'] as String?,
        aguaMl: (j['agua_ml'] as num?)?.round() ?? 0,
        metaAguaMl: (j['meta_agua_ml'] as num?)?.round(),
      );
}

/// Parte de cada valor no total, em % inteira. Arredondar um a um pode dar 99 ou 101; aqui os pontos
/// que faltam vão para as maiores sobras, e a soma é sempre 100. Total zero: tudo 0.
List<int> percentuaisInteiros(List<double> valores) {
  final total = valores.fold<double>(0, (s, v) => s + v);
  if (total <= 0) return List.filled(valores.length, 0);
  final exatos = [for (final v in valores) v / total * 100];
  final r = [for (final e in exatos) e.floor()];
  final porSobra = List.generate(valores.length, (i) => i)..sort((a, b) => (exatos[b] - r[b]).compareTo(exatos[a] - r[a]));
  final faltam = 100 - r.fold<int>(0, (s, v) => s + v);
  for (final i in porSobra.take(faltam)) {
    r[i]++;
  }
  return r;
}

/// Gasto estimado do dia = metabolismo basal (última pesagem) + calorias ativas da pulseira.
/// Sem basal não há estimativa; sem pulseira conta só o basal.
double? gastoEstimado({double? basal, double? ativas}) => basal == null ? null : basal + (ativas ?? 0);

// ── Treinos ──────────────────────────────────────────────────────────────────

/// Grupos do treino. [chave] é o valor gravado no servidor.
enum GrupoTreino {
  costas('costas', 'Costas', 'bíceps'),
  peito('peito', 'Peito', 'tríceps e ombros'),
  inferiores('inferiores', 'Inferiores', 'pernas e glúteos');

  const GrupoTreino(this.chave, this.nome, this.inclui);
  final String chave;
  final String nome;
  final String inclui;

  static GrupoTreino? daChave(Object? c) {
    for (final g in values) {
      if (g.chave == c) return g;
    }
    return null;
  }
}

List<GrupoTreino> _grupos(Object? l) =>
    ((l as List?) ?? const []).map(GrupoTreino.daChave).whereType<GrupoTreino>().toSet().toList()..sort((a, b) => a.index - b.index);

/// Resumo de hoje: dias treinados na semana (segunda a domingo) x meta e dias desde o último treino de cada grupo.
class ResumoTreinos {
  const ResumoTreinos({
    required this.hoje,
    required this.diasSemana,
    required this.meta,
    this.treinouHoje = const [],
    this.ultimo = const {},
    this.diasDesde = const {},
  });

  final String hoje;
  final int diasSemana;
  final int meta;
  final List<GrupoTreino> treinouHoje;
  final Map<GrupoTreino, String?> ultimo;
  final Map<GrupoTreino, int?> diasDesde;

  bool get metaBatida => diasSemana >= meta;

  factory ResumoTreinos.fromJson(Map<String, dynamic> j) {
    final semana = Map<String, dynamic>.from((j['semana'] as Map?) ?? const {});
    final por = Map<String, dynamic>.from((j['por_grupo'] as Map?) ?? const {});
    final ultimo = <GrupoTreino, String?>{};
    final desde = <GrupoTreino, int?>{};
    for (final g in GrupoTreino.values) {
      final x = por[g.chave] as Map?;
      ultimo[g] = x?['ultimo'] as String?;
      desde[g] = (x?['dias_desde'] as num?)?.round();
    }
    return ResumoTreinos(
      hoje: '${j['hoje']}',
      diasSemana: (semana['dias_treinados'] as num?)?.round() ?? 0,
      meta: (semana['meta'] as num?)?.round() ?? 4,
      treinouHoje: _grupos(j['treinou_hoje']),
      ultimo: ultimo,
      diasDesde: desde,
    );
  }
}

/// GET /treinos?mes=AAAA-MM: grupos de cada dia treinado do mês + resumo de hoje.
class TreinosMes {
  const TreinosMes({required this.mes, required this.dias, required this.resumo});
  final String mes; // AAAA-MM
  final Map<String, List<GrupoTreino>> dias; // AAAA-MM-DD → grupos (só dias treinados)
  final ResumoTreinos resumo;

  factory TreinosMes.fromJson(Map<String, dynamic> j) => TreinosMes(
        mes: '${j['mes']}',
        dias: {
          for (final d in (j['dias'] as List?) ?? const [])
            '${(d as Map)['data']}': _grupos(d['grupos']),
        }..removeWhere((_, g) => g.isEmpty),
        resumo: ResumoTreinos.fromJson(Map<String, dynamic>.from((j['resumo'] as Map?) ?? const {})),
      );
}

/// POST /treinos: grupos que ficaram no dia + resumo atualizado.
class RespostaTreino {
  const RespostaTreino({required this.data, required this.grupos, required this.resumo});
  final String data;
  final List<GrupoTreino> grupos;
  final ResumoTreinos resumo;

  factory RespostaTreino.fromJson(Map<String, dynamic> j) {
    final dia = Map<String, dynamic>.from((j['dia'] as Map?) ?? const {});
    return RespostaTreino(
      data: '${dia['data']}',
      grupos: _grupos(dia['grupos']),
      resumo: ResumoTreinos.fromJson(Map<String, dynamic>.from((j['resumo'] as Map?) ?? const {})),
    );
  }
}

/// "AAAA-MM-DD" + n dias (calendário puro, sem fuso).
String somarDiasData(String data, int n) {
  final p = data.split('-').map(int.parse).toList();
  final d = DateTime.utc(p[0], p[1], p[2] + n);
  return '${d.year}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
}

/// "AAAA-MM" + n meses.
String somarMeses(String mes, int n) {
  final p = mes.split('-').map(int.parse).toList();
  final d = DateTime.utc(p[0], p[1] + n);
  return '${d.year}-${d.month.toString().padLeft(2, '0')}';
}

/// Cartão "Leitura": resumo do app Leitura (GET /cartao-leitura).
class LeituraSemana {
  const LeituraSemana({required this.hoje, required this.metaMin, required this.semana, this.livroId, this.livro, this.progressoPct});

  /// Dia a que os dados se referem (AAAA-MM-DD, Brasília).
  final String hoje;
  final int metaMin;

  /// Minutos de segunda a domingo.
  final List<int> semana;
  final String? livroId;
  final String? livro;
  final int? progressoPct;

  int get diaDaSemana => DateTime.parse(hoje).weekday - 1;
  int get minutosHoje => semana[diaDaSemana];

  factory LeituraSemana.fromJson(Map<String, dynamic> j) {
    final l = j['livro'] as Map?;
    return LeituraSemana(
      hoje: j['hoje'] as String,
      metaMin: (j['meta_min'] as num).toInt(),
      semana: [for (final m in j['semana'] as List) (m as num).toInt()],
      livroId: l?['id'] as String?,
      livro: l?['titulo'] as String?,
      progressoPct: (l?['progresso_pct'] as num?)?.toInt(),
    );
  }
}
