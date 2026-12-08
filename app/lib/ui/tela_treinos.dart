import 'package:material_ui/material_ui.dart';

import '../data/modelos.dart';
import '../saude/agregador.dart';
import 'estado_app.dart';
import 'tema.dart';

/// Cor de cada grupo (no botão, no calendário e no resumo).
Color corDoGrupo(GrupoTreino g) => switch (g) {
      GrupoTreino.costas => Cores.ciano,
      GrupoTreino.peito => Cores.ambar,
      GrupoTreino.inferiores => Cores.violeta,
    };

IconData iconeDoGrupo(GrupoTreino g) => switch (g) {
      GrupoTreino.costas => Icons.rowing,
      GrupoTreino.peito => Icons.fitness_center,
      GrupoTreino.inferiores => Icons.directions_run,
    };

const _meses = [
  'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', //
  'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro',
];
const _semana = ['seg', 'ter', 'qua', 'qui', 'sex', 'sáb', 'dom'];

DateTime _dt(String data) {
  final p = data.split('-').map(int.parse).toList();
  return DateTime.utc(p[0], p[1], p.length > 2 ? p[2] : 1);
}

/// "Hoje", "Ontem" ou "qua, 03/12" (com o ano se não for o ano de hoje).
String rotuloDia(String data, String hoje) {
  if (data == hoje) return 'Hoje';
  if (data == somarDiasData(hoje, -1)) return 'Ontem';
  final d = _dt(data);
  final ano = data.substring(0, 4) == hoje.substring(0, 4) ? '' : '/${d.year}';
  return '${_semana[d.weekday - 1]}, ${d.day.toString().padLeft(2, '0')}/${d.month.toString().padLeft(2, '0')}$ano';
}

/// "hoje", "ontem", "há 5 dias" ou "nunca".
String haQuanto(int? dias) => switch (dias) {
      null => 'nunca',
      0 => 'hoje',
      1 => 'ontem',
      _ => 'há $dias dias',
    };

class TelaTreinos extends StatefulWidget {
  const TelaTreinos({super.key, required this.app, required this.irParaAjustes});
  final EstadoApp app;
  final VoidCallback irParaAjustes;

  @override
  State<TelaTreinos> createState() => _TelaTreinosState();
}

class _TelaTreinosState extends State<TelaTreinos> {
  late String _dia; // AAAA-MM-DD selecionado
  late String _mes; // AAAA-MM no calendário

  String get _hoje => dataBrasilia(DateTime.now());

  @override
  void initState() {
    super.initState();
    _dia = _hoje;
    _mes = _dia.substring(0, 7);
    // Depois do primeiro quadro: a busca avisa os ouvintes, o que não pode acontecer durante o build.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) widget.app.carregarMesTreinos(_mes);
    });
  }

  void _irParaDia(String d) {
    if (d.compareTo(_hoje) > 0) return;
    setState(() {
      _dia = d;
      _mes = d.substring(0, 7);
    });
    widget.app.carregarMesTreinos(_mes);
  }

  void _irParaMes(String m) {
    if (m.compareTo(_hoje.substring(0, 7)) > 0) return;
    setState(() => _mes = m);
    widget.app.carregarMesTreinos(m);
  }

  Future<void> _alternar(GrupoTreino g) async {
    final erro = await widget.app.alternarTreino(_dia, g);
    if (erro != null && mounted) {
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(SnackBar(content: Text('Não salvou: $erro')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final app = widget.app;
    return ListenableBuilder(
      listenable: app,
      builder: (context, _) {
        final hoje = _hoje;
        if (_dia.compareTo(hoje) > 0) _dia = hoje; // segurança (não deveria acontecer)
        return RefreshIndicator(
          color: Cores.ciano,
          onRefresh: () => Future.wait([
            app.carregarMesTreinos(_mes, forcar: true),
            if (_dia.substring(0, 7) != _mes) app.carregarMesTreinos(_dia.substring(0, 7), forcar: true),
          ]),
          child: ListView(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
            children: [
              if (app.arm.apiKey.isEmpty)
                Padding(
                  padding: const EdgeInsets.only(bottom: 14),
                  child: Card(
                    child: ListTile(
                      leading: const Icon(Icons.key_outlined, color: Cores.ambar),
                      title: const Text('Os treinos ficam no servidor. Configure a chave da API em Ajustes.'),
                      trailing: TextButton(onPressed: widget.irParaAjustes, child: const Text('Ajustes')),
                    ),
                  ),
                ),
              _CartaoDia(
                app: app,
                dia: _dia,
                hoje: hoje,
                anterior: () => _irParaDia(somarDiasData(_dia, -1)),
                seguinte: _dia == hoje ? null : () => _irParaDia(somarDiasData(_dia, 1)),
                alternar: _alternar,
              ),
              const SizedBox(height: 14),
              _CartaoResumo(resumo: app.resumoTreinos, carregando: app.carregandoTreinos),
              const SizedBox(height: 14),
              _Calendario(
                app: app,
                mes: _mes,
                hoje: hoje,
                selecionado: _dia,
                aoTocar: _irParaDia,
                anterior: () => _irParaMes(somarMeses(_mes, -1)),
                seguinte: _mes == hoje.substring(0, 7) ? null : () => _irParaMes(somarMeses(_mes, 1)),
              ),
              if (app.erroTreinos != null) ...[
                const SizedBox(height: 12),
                Text(app.erroTreinos!, style: const TextStyle(color: Cores.suave, fontSize: 12), textAlign: TextAlign.center),
              ],
            ],
          ),
        );
      },
    );
  }
}

class _CartaoDia extends StatelessWidget {
  const _CartaoDia({
    required this.app,
    required this.dia,
    required this.hoje,
    required this.anterior,
    required this.seguinte,
    required this.alternar,
  });
  final EstadoApp app;
  final String dia;
  final String hoje;
  final VoidCallback anterior;
  final VoidCallback? seguinte;
  final void Function(GrupoTreino) alternar;

  @override
  Widget build(BuildContext context) {
    final grupos = app.diasTreino[dia] ?? const <GrupoTreino>[];
    final carregado = app.mesesTreino.contains(dia.substring(0, 7));
    return Card(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(8, 8, 8, 14),
        child: Column(children: [
          Row(children: [
            IconButton(onPressed: anterior, icon: const Icon(Icons.chevron_left), tooltip: 'Dia anterior'),
            Expanded(
              child: Column(children: [
                Text(rotuloDia(dia, hoje), style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 18)),
                const SizedBox(height: 2),
                Text(
                  grupos.isEmpty ? (carregado ? 'Toque no que você treinou' : 'Carregando…') : '${grupos.length} grupo${grupos.length > 1 ? 's' : ''} treinado${grupos.length > 1 ? 's' : ''}',
                  style: const TextStyle(color: Cores.suave, fontSize: 12),
                ),
              ]),
            ),
            IconButton(onPressed: seguinte, icon: const Icon(Icons.chevron_right), tooltip: 'Dia seguinte'),
          ]),
          const SizedBox(height: 6),
          for (final g in GrupoTreino.values)
            Padding(
              padding: const EdgeInsets.fromLTRB(8, 5, 8, 5),
              child: _BotaoGrupo(
                grupo: g,
                marcado: grupos.contains(g),
                salvando: app.salvandoTreino.contains('$dia|${g.chave}'),
                aoTocar: () => alternar(g),
              ),
            ),
        ]),
      ),
    );
  }
}

class _BotaoGrupo extends StatelessWidget {
  const _BotaoGrupo({required this.grupo, required this.marcado, required this.salvando, required this.aoTocar});
  final GrupoTreino grupo;
  final bool marcado;
  final bool salvando;
  final VoidCallback aoTocar;

  @override
  Widget build(BuildContext context) {
    final cor = corDoGrupo(grupo);
    return Semantics(
      button: true,
      toggled: marcado,
      label: '${grupo.nome}, inclui ${grupo.inclui}',
      child: Material(
        color: marcado ? cor.withValues(alpha: 0.16) : Cores.cartao2,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(16),
          side: BorderSide(color: marcado ? cor : Cores.borda, width: marcado ? 1.5 : 1),
        ),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: aoTocar,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
            child: Row(children: [
              Icon(iconeDoGrupo(grupo), color: cor, size: 26),
              const SizedBox(width: 14),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(grupo.nome, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
                  Text('+ ${grupo.inclui}', style: const TextStyle(color: Cores.suave, fontSize: 12)),
                ]),
              ),
              SizedBox(
                width: 28,
                height: 28,
                child: salvando
                    ? Padding(padding: const EdgeInsets.all(5), child: CircularProgressIndicator(strokeWidth: 2, color: cor))
                    : Icon(marcado ? Icons.check_circle : Icons.radio_button_unchecked, color: marcado ? cor : Cores.suave, size: 28),
              ),
            ]),
          ),
        ),
      ),
    );
  }
}

class _CartaoResumo extends StatelessWidget {
  const _CartaoResumo({required this.resumo, required this.carregando});
  final ResumoTreinos? resumo;
  final bool carregando;

  @override
  Widget build(BuildContext context) {
    final r = resumo;
    final frac = r == null || r.meta == 0 ? 0.0 : (r.diasSemana / r.meta).clamp(0, 1).toDouble();
    final corMeta = r != null && r.metaBatida ? Cores.verde : Cores.ciano;
    return Card(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(18, 16, 18, 16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            const Text('Esta semana', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
            const Spacer(),
            if (carregando) const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2)),
          ]),
          const SizedBox(height: 10),
          Row(crossAxisAlignment: CrossAxisAlignment.end, children: [
            Text(r == null ? '—' : '${r.diasSemana}',
                style: TextStyle(fontSize: 40, fontWeight: FontWeight.w800, height: 1, color: corMeta, letterSpacing: -1)),
            Padding(
              padding: const EdgeInsets.only(left: 6, bottom: 4),
              child: Text(r == null ? '' : 'de ${r.meta} treinos', style: const TextStyle(color: Cores.suave, fontSize: 15)),
            ),
            const Spacer(),
            if (r != null)
              Padding(
                padding: const EdgeInsets.only(bottom: 4),
                child: Text(
                  r.metaBatida ? 'Meta batida ✓' : 'faltam ${r.meta - r.diasSemana}',
                  style: TextStyle(color: r.metaBatida ? Cores.verde : Cores.suave, fontWeight: FontWeight.w600),
                ),
              ),
          ]),
          const SizedBox(height: 10),
          ClipRRect(
            borderRadius: BorderRadius.circular(6),
            child: LinearProgressIndicator(value: frac, minHeight: 10, color: corMeta, backgroundColor: Cores.cartao2),
          ),
          const SizedBox(height: 4),
          const Text('segunda a domingo · dias com treino', style: TextStyle(color: Cores.suave, fontSize: 11)),
          const SizedBox(height: 14),
          const Text('Último treino', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 14)),
          const SizedBox(height: 4),
          for (final g in GrupoTreino.values)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 5),
              child: Row(children: [
                Container(width: 10, height: 10, decoration: BoxDecoration(color: corDoGrupo(g), shape: BoxShape.circle)),
                const SizedBox(width: 12),
                Text(g.nome, style: const TextStyle(color: Cores.suave)),
                const Spacer(),
                Text(
                  r == null ? '—' : haQuanto(r.diasDesde[g]),
                  style: TextStyle(
                    fontWeight: FontWeight.w700,
                    fontSize: 15,
                    color: (r?.diasDesde[g] ?? 0) >= 7 ? Cores.ambar : null,
                  ),
                ),
              ]),
            ),
        ]),
      ),
    );
  }
}

class _Calendario extends StatelessWidget {
  const _Calendario({
    required this.app,
    required this.mes,
    required this.hoje,
    required this.selecionado,
    required this.aoTocar,
    required this.anterior,
    required this.seguinte,
  });
  final EstadoApp app;
  final String mes;
  final String hoje;
  final String selecionado;
  final void Function(String) aoTocar;
  final VoidCallback anterior;
  final VoidCallback? seguinte;

  @override
  Widget build(BuildContext context) {
    final primeiro = _dt(mes);
    final diasNoMes = DateTime.utc(primeiro.year, primeiro.month + 1, 0).day;
    final vazios = primeiro.weekday - 1; // semana começa na segunda
    final celulas = <String?>[
      for (var i = 0; i < vazios; i++) null,
      for (var d = 1; d <= diasNoMes; d++) '$mes-${d.toString().padLeft(2, '0')}',
    ];
    while (celulas.length % 7 != 0) {
      celulas.add(null);
    }
    final treinados = celulas.where((d) => d != null && app.diasTreino.containsKey(d)).length;
    return Card(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(8, 8, 8, 14),
        child: Column(children: [
          Row(children: [
            IconButton(onPressed: anterior, icon: const Icon(Icons.chevron_left), tooltip: 'Mês anterior'),
            Expanded(
              child: Column(children: [
                Text('${_meses[primeiro.month - 1]} ${primeiro.year}', style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
                Text('$treinados dia${treinados == 1 ? '' : 's'} treinado${treinados == 1 ? '' : 's'}',
                    style: const TextStyle(color: Cores.suave, fontSize: 12)),
              ]),
            ),
            IconButton(onPressed: seguinte, icon: const Icon(Icons.chevron_right), tooltip: 'Mês seguinte'),
          ]),
          const SizedBox(height: 6),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 6),
            child: Column(children: [
              Row(children: [
                for (final s in _semana)
                  Expanded(child: Center(child: Text(s, style: const TextStyle(color: Cores.suave, fontSize: 11)))),
              ]),
              const SizedBox(height: 6),
              for (var l = 0; l < celulas.length; l += 7)
                Row(children: [
                  for (final d in celulas.sublist(l, l + 7))
                    Expanded(
                      child: d == null
                          ? const SizedBox(height: 48)
                          : _Dia(
                              data: d,
                              grupos: app.diasTreino[d] ?? const [],
                              hoje: d == hoje,
                              selecionado: d == selecionado,
                              futuro: d.compareTo(hoje) > 0,
                              aoTocar: () => aoTocar(d),
                            ),
                    ),
                ]),
            ]),
          ),
          const SizedBox(height: 10),
          Wrap(spacing: 14, runSpacing: 4, alignment: WrapAlignment.center, children: [
            for (final g in GrupoTreino.values)
              Row(mainAxisSize: MainAxisSize.min, children: [
                Container(width: 8, height: 8, decoration: BoxDecoration(color: corDoGrupo(g), shape: BoxShape.circle)),
                const SizedBox(width: 5),
                Text(g.nome, style: const TextStyle(color: Cores.suave, fontSize: 11)),
              ]),
          ]),
        ]),
      ),
    );
  }
}

class _Dia extends StatelessWidget {
  const _Dia({
    required this.data,
    required this.grupos,
    required this.hoje,
    required this.selecionado,
    required this.futuro,
    required this.aoTocar,
  });
  final String data;
  final List<GrupoTreino> grupos;
  final bool hoje;
  final bool selecionado;
  final bool futuro;
  final VoidCallback aoTocar;

  @override
  Widget build(BuildContext context) {
    final treinou = grupos.isNotEmpty;
    return Padding(
      padding: const EdgeInsets.all(2),
      child: Material(
        color: selecionado ? Cores.cartao2 : Colors.transparent,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(12),
          side: hoje ? const BorderSide(color: Cores.ciano, width: 1.2) : BorderSide.none,
        ),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: futuro ? null : aoTocar,
          child: SizedBox(
            height: 44,
            child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
              Text(
                '${int.parse(data.substring(8))}',
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: treinou ? FontWeight.w700 : FontWeight.w400,
                  color: futuro ? Cores.borda : (treinou ? Cores.texto : Cores.suave),
                ),
              ),
              const SizedBox(height: 4),
              SizedBox(
                height: 6,
                child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                  for (final g in grupos)
                    Container(
                      width: 6,
                      height: 6,
                      margin: const EdgeInsets.symmetric(horizontal: 1.5),
                      decoration: BoxDecoration(color: corDoGrupo(g), shape: BoxShape.circle),
                    ),
                ]),
              ),
            ]),
          ),
        ),
      ),
    );
  }
}
