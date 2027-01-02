import 'dart:async';

import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:permission_handler/permission_handler.dart';

import '../balanca/servico_balanca.dart';
import '../core/composicao.dart';
import '../core/metas.dart';
import '../core/mi_scale_parser.dart';
import '../data/api.dart';
import '../data/armazenamento.dart';
import '../data/background.dart';
import '../data/modelos.dart';
import '../data/sincronizacao.dart';
import '../saude/agregador.dart';
import '../saude/health_sync.dart';

/// Estado do app inteiro (um só, criado no main).
class EstadoApp extends ChangeNotifier {
  late Armazenamento arm;
  bool pronto = false;

  StatusBalanca balanca = const StatusBalanca(EstadoBalanca.parado);
  bool permissaoBluetooth = false;
  bool? hcDisponivel;
  bool hcPermissao = false;

  /// Leitura com o app fechado (permissão de segundo plano do Health Connect).
  bool hcSegundoPlanoDisponivel = false;
  bool hcSegundoPlanoAutorizado = false;
  bool sincronizando = false;
  String? avisoSinc;

  /// Refeições e água de hoje (card "Hoje no prato"). Fica só na memória; recarrega ao abrir e ao puxar a tela.
  PratoDia? prato;
  bool carregandoPrato = false;

  /// Treinos (tela Treinos). Ficam só na memória: a fonte é o servidor, o mesmo que o conector do Claude usa.
  /// Dia (AAAA-MM-DD) → grupos treinados, de todos os meses já buscados.
  final Map<String, List<GrupoTreino>> diasTreino = {};
  final Set<String> mesesTreino = {};
  ResumoTreinos? resumoTreinos;
  String? erroTreinos;

  /// Marcações a caminho do servidor ("AAAA-MM-DD|grupo").
  final Set<String> salvandoTreino = {};
  final Map<String, Future<void>> _buscandoMes = {};

  /// Cliente HTTP dos treinos (os testes trocam por um falso).
  http.Client? clienteHttp;
  ApiSaude get _apiTreinos => ApiSaude(arm.apiUrl, arm.apiKey, cliente: clienteHttp);
  bool get carregandoTreinos => _buscandoMes.isNotEmpty;

  /// Medição esperando o "É você?".
  Medicao? aConfirmar;

  /// Última medição recém-salva (para o cartão mostrar "Salvo ✓").
  String? salvaAgora;

  StreamSubscription<StatusBalanca>? _subStatus;
  StreamSubscription<LeituraBalanca>? _subFinal;

  Future<void> iniciar() async {
    arm = await Armazenamento.abrir();
    pronto = true;
    final sb = ServicoBalanca.instancia;
    sb.marcarVistas(arm.chavesVistas);
    _subStatus = sb.status.listen((s) {
      balanca = s;
      notifyListeners();
    });
    _subFinal = sb.medicoesFinais.listen(_aoMedir);
    notifyListeners();
    await verificarPermissoes();
  }

  @override
  void dispose() {
    _subStatus?.cancel();
    _subFinal?.cancel();
    super.dispose();
  }

  Future<void> verificarPermissoes() async {
    final scan = await Permission.bluetoothScan.status;
    final loc = await Permission.locationWhenInUse.status;
    permissaoBluetooth = scan.isGranted && loc.isGranted;
    try {
      hcDisponivel = await HealthSync.instancia.disponivel();
      hcPermissao = hcDisponivel == true && await HealthSync.instancia.temPermissao();
      if (hcPermissao) {
        final sp = await HealthSync.instancia.segundoPlano();
        hcSegundoPlanoDisponivel = sp.disponivel;
        hcSegundoPlanoAutorizado = sp.autorizada;
      }
    } catch (_) {
      hcDisponivel = false;
    }
    notifyListeners();
  }

  /// Bluetooth (Android 12) + Localização (Android 11 exige para achar aparelhos BLE).
  Future<bool> pedirBluetooth() async {
    final r = await [Permission.bluetoothScan, Permission.bluetoothConnect, Permission.locationWhenInUse].request();
    permissaoBluetooth =
        (r[Permission.bluetoothScan]?.isGranted ?? false) && (r[Permission.locationWhenInUse]?.isGranted ?? false);
    notifyListeners();
    if (permissaoBluetooth) await ligarBalanca();
    return permissaoBluetooth;
  }

  Future<void> ligarBalanca() async {
    if (!permissaoBluetooth) return;
    await ServicoBalanca.instancia.iniciar();
  }

  Future<void> desligarBalanca() => ServicoBalanca.instancia.parar();

  /// Ao abrir/voltar ao app: relê o arquivo (o segundo plano pode ter gravado), liga a balança e sincroniza.
  Future<void> aoRetomar() async {
    if (!pronto) return;
    arm = await Armazenamento.abrir();
    ServicoBalanca.instancia.marcarVistas(arm.chavesVistas);
    notifyListeners();
    await verificarPermissoes();
    await ligarBalanca();
    unawaited(sincronizar(origem: 'ao abrir'));
    unawaited(agendarNoturna(arm).catchError((_) {}));
  }

  DateTime? _ultimaAoSair;

  /// App foi para segundo plano: pede ao WorkManager uma sincronização logo em seguida
  /// (no máximo 1 a cada 2 minutos, para não repetir quando você entra e sai rápido).
  Future<void> aoSair() async {
    await desligarBalanca();
    final agora = DateTime.now();
    if (_ultimaAoSair != null && agora.difference(_ultimaAoSair!) < const Duration(minutes: 2)) return;
    _ultimaAoSair = agora;
    try {
      await agendarAoSair();
    } catch (_) {}
  }

  Future<void>? _buscandoPrato;

  /// Busca no Worker as refeições e a água de hoje. Sem conexão, mantém o que já tinha.
  /// Chamadas seguidas reaproveitam a busca em andamento.
  Future<void> atualizarPrato() {
    if (arm.apiKey.isEmpty) return Future.value();
    return _buscandoPrato ??= _buscarPrato().whenComplete(() => _buscandoPrato = null);
  }

  Future<void> _buscarPrato() async {
    carregandoPrato = true;
    notifyListeners();
    try {
      prato = await ApiSaude(arm.apiUrl, arm.apiKey).baixarPrato(dataBrasilia(DateTime.now()));
    } catch (_) {
      // Sem rede ou servidor fora: o card segue com o último valor.
    } finally {
      carregandoPrato = false;
      notifyListeners();
    }
  }

  /// O prato só vale para o dia de hoje (o app pode ficar aberto de um dia para o outro).
  PratoDia? get pratoDeHoje {
    final p = prato;
    return p != null && p.data == dataBrasilia(DateTime.now()) ? p : null;
  }

  /// Meta de hoje. Até a primeira sincronização do dia terminar é provisória; depois fica fixa (ver [fixarMeta]).
  /// Sem peso registrado: null.
  MetaDia? get metaDeHoje {
    final hoje = dataBrasilia(DateTime.now());
    final fixa = arm.baseMeta;
    final base = fixa?.data == hoje ? fixa : arm.calcularBaseMeta(hoje);
    return base == null ? null : MetaDia.calcular(base, arm.ajustesMeta);
  }

  /// Grava o gasto médio e o peso que valem para a meta de hoje, uma vez por dia.
  /// Roda no fim da sincronização, quando os dados de ontem da pulseira já chegaram.
  static Future<void> fixarMeta(Armazenamento arm) async {
    final hoje = dataBrasilia(DateTime.now());
    if (arm.baseMeta?.data == hoje) return;
    final base = arm.calcularBaseMeta(hoje);
    if (base == null) return;
    arm.baseMeta = base;
    await arm.salvar();
  }

  /// Os ajustes valem na hora, sobre a mesma base do dia.
  Future<void> salvarAjustesMeta(AjustesMeta a) async {
    arm.ajustesMeta = a;
    await arm.salvar();
    notifyListeners();
  }

  /// Resumo do app Leitura. Fica só na memória, como o prato.
  LeituraSemana? _leitura;
  Future<void>? _buscandoLeitura;

  LeituraSemana? get leituraDeHoje {
    final l = _leitura;
    return l != null && l.hoje == dataBrasilia(DateTime.now()) ? l : null;
  }

  /// Sem conexão, mantém o que já tinha.
  Future<void> atualizarLeitura() {
    if (arm.apiKey.isEmpty) return Future.value();
    return _buscandoLeitura ??= _buscarLeitura().whenComplete(() => _buscandoLeitura = null);
  }

  Future<void> _buscarLeitura() async {
    try {
      _leitura = await ApiSaude(arm.apiUrl, arm.apiKey, cliente: clienteHttp).baixarLeitura();
      notifyListeners();
    } catch (_) {
      // O cartão segue com o último valor.
    }
  }

  // ── Treinos ──────────────────────────────────────────────────────────────

  /// Busca o mês [mes] (AAAA-MM) no Worker. Sem [forcar], não busca de novo um mês já carregado.
  Future<void> carregarMesTreinos(String mes, {bool forcar = false}) {
    if (arm.apiKey.isEmpty) return Future.value();
    if (!forcar && mesesTreino.contains(mes) && !_buscandoMes.containsKey(mes)) return Future.value();
    final f = _buscandoMes[mes] ??= _buscarMesTreinos(mes).whenComplete(() {
      _buscandoMes.remove(mes);
      notifyListeners();
    });
    notifyListeners();
    return f;
  }

  Future<void> _buscarMesTreinos(String mes) async {
    try {
      final t = await _apiTreinos.baixarTreinos(mes);
      // Dias com marcação a caminho ficam como estão (a resposta dela atualiza).
      final ocupados = salvandoTreino.map((k) => k.split('|').first).toSet();
      diasTreino.removeWhere((d, _) => d.startsWith('$mes-') && !ocupados.contains(d));
      t.dias.forEach((d, g) {
        if (!ocupados.contains(d)) diasTreino[d] = g;
      });
      mesesTreino.add(mes);
      resumoTreinos = t.resumo;
      erroTreinos = null;
    } catch (e) {
      erroTreinos = '$e';
    }
  }

  void _definirDia(String data, Iterable<GrupoTreino> grupos) {
    final l = grupos.toSet().toList()..sort((a, b) => a.index - b.index);
    if (l.isEmpty) {
      diasTreino.remove(data);
    } else {
      diasTreino[data] = l;
    }
  }

  /// Marca/desmarca [g] no dia [data] na hora e salva no servidor.
  /// Se o servidor recusar ou não houver conexão, volta ao estado anterior e devolve a mensagem de erro.
  Future<String?> alternarTreino(String data, GrupoTreino g) async {
    if (arm.apiKey.isEmpty) return 'Chave da API não configurada (Ajustes).';
    final chave = '$data|${g.chave}';
    if (salvandoTreino.contains(chave)) return null;
    final antes = diasTreino[data] ?? const <GrupoTreino>[];
    final feito = !antes.contains(g);
    _definirDia(data, feito ? [...antes, g] : antes.where((x) => x != g));
    salvandoTreino.add(chave);
    notifyListeners();
    try {
      final r = await _apiTreinos.marcarTreino(data, g, feito);
      salvandoTreino.remove(chave);
      // O servidor manda o dia inteiro; grupos deste dia ainda a caminho mantêm o estado local.
      final local = diasTreino[data] ?? const <GrupoTreino>[];
      _definirDia(data, [
        for (final x in GrupoTreino.values)
          if (salvandoTreino.contains('$data|${x.chave}') ? local.contains(x) : r.grupos.contains(x)) x,
      ]);
      resumoTreinos = r.resumo;
      return null;
    } catch (e) {
      salvandoTreino.remove(chave);
      final atual = diasTreino[data] ?? const <GrupoTreino>[];
      _definirDia(data, feito ? atual.where((x) => x != g) : [...atual, g]);
      return '$e';
    } finally {
      notifyListeners();
    }
  }

  void _limparTreinos() {
    diasTreino.clear();
    mesesTreino.clear();
    resumoTreinos = null;
    erroTreinos = null;
  }

  Future<void> sincronizar({bool lerSaude = true, String? origem}) async {
    if (lerSaude) {
      unawaited(atualizarPrato());
      unawaited(atualizarLeitura());
    }
    if (sincronizando) return;
    sincronizando = true;
    notifyListeners();
    // O mesmo arquivo do começo ao fim: aoRetomar pode trocar o [arm] no meio.
    final a = arm;
    try {
      final r = await Sincronizacao(a).tudo(lerSaude: lerSaude && hcPermissao, origem: lerSaude ? origem : null);
      avisoSinc = r.erro;
      await fixarMeta(a);
    } catch (e) {
      avisoSinc = '$e';
    } finally {
      sincronizando = false;
      notifyListeners();
    }
  }

  void _aoMedir(LeituraBalanca l) {
    final perfil = arm.perfil;
    if (perfil == null) {
      avisoSinc = 'Preencha o perfil (altura, nascimento, sexo) em Ajustes para calcular a composição.';
      notifyListeners();
      return;
    }
    final quando = l.medidoEm ?? DateTime.now();
    final chave = formatarDataHora(quando);
    if (arm.chavesVistas.contains(chave)) return;
    final c = calcularComposicao(peso: l.pesoKg, impedancia: l.impedancia!.toDouble(), perfil: perfil, data: quando);
    final m = Medicao(
      medidoEm: chave,
      peso: l.pesoKg,
      impedancia: l.impedancia,
      imc: c.imc,
      gorduraPct: c.gorduraPct,
      aguaPct: c.aguaPct,
      musculoKg: c.musculoKg,
      ossoKg: c.ossoKg,
      visceral: c.visceral,
      metabolismoKcal: c.metabolismoKcal,
      proteinaPct: c.proteinaPct,
    );
    final ultima = arm.ultimaMedicao;
    if (ultima != null && (m.peso - ultima.peso).abs() > 5) {
      aConfirmar = m; // a tela pergunta "É você?"
      notifyListeners();
      return;
    }
    unawaited(_salvar(m));
  }

  Future<void> responderEVoce(bool souEu) async {
    final m = aConfirmar;
    aConfirmar = null;
    if (m == null) return;
    if (souEu) {
      await _salvar(m);
    } else {
      arm.recusar(m.medidoEm);
      ServicoBalanca.instancia.marcarVistas([m.medidoEm]);
      await arm.salvar();
      notifyListeners();
    }
  }

  Future<void> _salvar(Medicao m) async {
    if (!arm.adicionarMedicao(m)) {
      // Repetição da balança: não salva e não pergunta de novo.
      arm.recusar(m.medidoEm);
      ServicoBalanca.instancia.marcarVistas([m.medidoEm]);
      await arm.salvar();
      return;
    }
    ServicoBalanca.instancia.marcarVistas([m.medidoEm]);
    salvaAgora = m.medidoEm;
    await arm.salvar();
    notifyListeners();
    await sincronizar(lerSaude: false);
  }

  Future<void> salvarPerfil(Perfil p) async {
    arm.perfil = p;
    await arm.salvar();
    notifyListeners();
  }

  Future<void> salvarApi(String url, String chave) async {
    arm.apiUrl = url;
    arm.apiKey = chave;
    arm.historicoRecuperado = false;
    await arm.salvar();
    _limparTreinos();
    notifyListeners();
    await sincronizar(lerSaude: false);
  }

  Future<void> pedirSegundoPlano() async {
    await HealthSync.instancia.pedirSegundoPlano();
    await verificarPermissoes();
  }

  Future<void> conectarHealthConnect() async {
    final hs = HealthSync.instancia;
    if (!await hs.disponivel()) {
      await hs.instalar(); // abre a página do Health Connect na Play Store
      return;
    }
    await Permission.activityRecognition.request();
    await hs.pedirPermissao();
    await verificarPermissoes();
    if (hcPermissao) await sincronizar(origem: 'manual');
  }

  // ── Dados para as telas ──────────────────────────────────────────────────
  /// Sem as repetições da balança (peso e impedância idênticos em até 30 min).
  List<Medicao> get medicoes => arm.medicoesDistintas;

  Medicao? get ultima {
    final l = medicoes;
    return l.isEmpty ? null : l.last;
  }

  /// A medição imediatamente anterior à última (já sem repetições).
  Medicao? get anterior {
    final l = medicoes;
    return l.length < 2 ? null : l[l.length - 2];
  }

  /// A medição mais recente feita 30 dias (ou mais) antes da última.
  Medicao? get de30Dias {
    final l = medicoes;
    if (l.isEmpty) return null;
    final limite = l.last.data.subtract(const Duration(days: 30));
    Medicao? r;
    for (final m in l) {
      if (!m.data.isAfter(limite)) r = m;
    }
    return r;
  }

  AtividadeDia? atividadeDe(DateTime d) => arm.atividade[dataBrasilia(d)];

  int get pendentes => arm.filaMedicoes.length + arm.atividadePendente().length;
}
