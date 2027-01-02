// Renderiza as 3 telas com dados de exemplo no tamanho do Galaxy A12 (720×1600, 2x).
// Falha se houver erro de layout (ex.: texto estourando). Com SCREENSHOTS=pasta, salva PNGs.
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:saude/balanca/servico_balanca.dart';
import 'package:saude/core/composicao.dart';
import 'package:saude/core/metas.dart';
import 'package:saude/core/mi_scale_parser.dart';
import 'package:saude/data/armazenamento.dart';
import 'package:saude/data/modelos.dart';
import 'package:saude/saude/agregador.dart';
import 'package:saude/ui/estado_app.dart';
import 'package:saude/ui/tela_ajustes.dart';
import 'package:saude/ui/tela_historico.dart';
import 'package:saude/ui/tela_inicio.dart';
import 'package:saude/ui/tema.dart';

Future<void> _fontes() async {
  final base = '${Platform.environment['FLUTTER_ROOT'] ?? '/home/user/flutter'}/bin/cache/artifacts/material_fonts';
  if (!Directory(base).existsSync()) return;
  final roboto = FontLoader('Roboto');
  for (final f in ['Roboto-Regular.ttf', 'Roboto-Medium.ttf', 'Roboto-Bold.ttf', 'Roboto-Black.ttf']) {
    roboto.addFont(Future.value(ByteData.sublistView(File('$base/$f').readAsBytesSync())));
  }
  await roboto.load();
  final icones = FontLoader('MaterialIcons')
    ..addFont(Future.value(ByteData.sublistView(File('$base/MaterialIcons-Regular.otf').readAsBytesSync())));
  await icones.load();
}

Future<EstadoApp> _estado(Directory dir) async {
  final arm = await Armazenamento.abrir(pasta: dir);
  final perfil = Perfil(alturaCm: 178, nascimento: DateTime(1988, 4, 10), masculino: true);
  arm.perfil = perfil;
  arm.apiKey = 'x';
  final hoje = DateTime.now();
  for (var i = 45; i >= 0; i -= 1) {
    final d = DateTime(hoje.year, hoje.month, hoje.day, 7, 12).subtract(Duration(days: i));
    final peso = 84.0 - i * -0.06 - (i % 3) * 0.2;
    final imp = 480 + (i % 5) * 6;
    final c = calcularComposicao(peso: peso, impedancia: imp.toDouble(), perfil: perfil, data: d);
    arm.adicionarMedicao(Medicao(
      medidoEm: formatarDataHora(d),
      peso: double.parse(peso.toStringAsFixed(2)),
      impedancia: imp,
      imc: c.imc,
      gorduraPct: c.gorduraPct,
      aguaPct: c.aguaPct,
      musculoKg: c.musculoKg,
      ossoKg: c.ossoKg,
      visceral: c.visceral,
      metabolismoKcal: c.metabolismoKcal,
      proteinaPct: c.proteinaPct,
    ));
    final dia = '${d.year}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
    arm.gravarAtividade([
      AtividadeDia(
        data: dia,
        passos: 6000 + (i * 937) % 7000,
        calorias: 300 + (i * 41) % 300,
        fcRepouso: 58 + (i % 6).toDouble(),
        fcMedia: 74,
        sonoMin: 330 + (i * 23) % 150,
        sonoProfundoMin: 80,
        sonoLeveMin: 220,
        sonoRemMin: 85,
        acordadoMin: 12,
        spo2Medio: 96,
      ),
    ]);
  }
  arm.marcarAtividadeEnviada(arm.atividadePendente());
  arm.tirarDaFila(arm.filaMedicoes);
  arm.ultimaSincSaude = DateTime.now();
  final app = EstadoApp()
    ..arm = arm
    ..pronto = true
    ..permissaoBluetooth = true
    ..hcDisponivel = true
    ..hcPermissao = true;
  final u = arm.ultimaMedicao!;
  app.balanca = StatusBalanca(EstadoBalanca.finalizado,
      leitura: LeituraBalanca(
          pesoKg: u.peso, impedancia: u.impedancia, estabilizado: true, removido: true, temImpedancia: true, medidoEm: u.data));
  app.salvaAgora = u.medidoEm;
  app.prato = PratoDia(
      data: dataBrasilia(DateTime.now()), refeicoes: 3, kcal: 1850, proteinaG: 85.4, carboG: 210, gorduraG: 62.3, ultimaRefeicao: '${dataBrasilia(DateTime.now())} 20:15:00', aguaMl: 1750, metaAguaMl: 2500);
  return app;
}

void main() {
  late Directory dir;
  setUpAll(_fontes);
  setUp(() => dir = Directory.systemTemp.createTempSync('telas'));
  tearDown(() => dir.deleteSync(recursive: true));

  final chave = GlobalKey();
  late EstadoApp appDoTeste;

  Future<void> foto(WidgetTester t, String nome) async {
    final pasta = Platform.environment['SCREENSHOTS'];
    if (pasta == null) return;
    await t.runAsync(() async {
      final img = await (chave.currentContext!.findRenderObject()! as RenderRepaintBoundary).toImage(pixelRatio: 2);
      final png = await img.toByteData(format: ui.ImageByteFormat.png);
      File('$pasta/$nome.png').writeAsBytesSync(png!.buffer.asUint8List());
    });
  }

  Future<void> render(WidgetTester t, String nome, String titulo, Widget Function(EstadoApp) tela, {double altura = 1600}) async {
    t.view.physicalSize = Size(720, altura);
    t.view.devicePixelRatio = 2;
    addTearDown(t.view.reset);
    final app = await t.runAsync(() => _estado(dir));
    appDoTeste = app!;
    await t.pumpWidget(RepaintBoundary(
      key: chave,
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: temaEscuro(),
        home: Scaffold(
          appBar: AppBar(title: Text(titulo)),
          body: tela(app),
          bottomNavigationBar: NavigationBar(selectedIndex: 0, destinations: const [
            NavigationDestination(icon: Icon(Icons.monitor_weight_outlined), label: 'Início'),
            NavigationDestination(icon: Icon(Icons.show_chart), label: 'Histórico'),
            NavigationDestination(icon: Icon(Icons.tune), label: 'Ajustes'),
          ]),
        ),
      ),
    ));
    await t.pump(const Duration(milliseconds: 600));
    await foto(t, nome);
  }

  /// Toca no card e espera a animação (pumpAndSettle não serve: a animação da balança não para).
  Future<void> tocarPrato(WidgetTester t) async {
    await t.tap(find.text('Hoje no prato'));
    await t.pump();
    await t.pump(const Duration(seconds: 1));
    await t.pump(const Duration(seconds: 1));
  }

  testWidgets('início', (t) async {
    await render(t, 'inicio', 'Saúde', (a) => TelaInicio(app: a, irParaAjustes: () {}), altura: 3000);
    expect(find.text('É você?'), findsNothing);
    expect(find.textContaining('Salvo'), findsOneWidget);
    expect(find.text('Hoje no prato'), findsOneWidget);
    expect(find.text('1.850 kcal'), findsOneWidget);
    expect(find.text('1.750 / 2.500 ml'), findsOneWidget);
    expect(find.text('atualizado 20:15'), findsOneWidget);
  });

  testWidgets('prato: um toque mostra os macros, outro recolhe', (t) async {
    await render(t, 'inicio_recolhido', 'Saúde', (a) => TelaInicio(app: a, irParaAjustes: () {}), altura: 3600);
    expect(find.textContaining('Meta do dia'), findsNothing);
    await tocarPrato(t);
    await foto(t, 'inicio_macros');
    // Os nomes Proteína e Gordura também aparecem nos dados da balança.
    expect(find.text('Proteína'), findsNWidgets(2));
    expect(find.text('Gordura'), findsNWidgets(2));
    // Último peso 84 kg: proteína 168 g. Basal + média das ativas + 200, na dezena.
    final arm = appDoTeste.arm;
    final m = appDoTeste.metaDeHoje!;
    final ativas = [for (var i = 1; i <= 7; i++) 300 + (i * 41) % 300];
    final kcal = ((arm.ultimaMedicao!.metabolismoKcal! + ativas.reduce((a, b) => a + b) / 7 + 200) / 10).round() * 10;
    expect(m.kcal, kcal);
    expect(find.text('Meta do dia: 1.850 de ${milhar(kcal)} kcal'), findsOneWidget);
    expect(find.text('85 de 168 g'), findsOneWidget);
    expect(find.text('faltam 83 g'), findsOneWidget);
    expect(find.text('210 de ${m.carboG.round()} g'), findsOneWidget);
    expect(find.text('62 de ${m.gorduraG.round()} g'), findsOneWidget);
    expect(find.text('1.850 kcal'), findsOneWidget);
    await tocarPrato(t);
    expect(find.textContaining('Meta do dia'), findsNothing);
  });

  testWidgets('prato: meta batida e meta passada', (t) async {
    final hoje = dataBrasilia(DateTime.now());
    // Base fixada no dia: 2800 + 200 = 3000 kcal; 168 / 394,5 / 83,3 g.
    await render(t, 'inicio_meta_passada', 'Saúde', (a) {
      a.arm.baseMeta = BaseMeta(data: hoje, gastoMedio: 2800, peso: 84);
      a.prato = PratoDia(data: hoje, refeicoes: 4, kcal: 3100, proteinaG: 180, carboG: 395, gorduraG: 60);
      return TelaInicio(app: a, irParaAjustes: () {});
    }, altura: 3600);
    await tocarPrato(t);
    await foto(t, 'inicio_meta_passada');
    for (final s in ['Meta do dia: 3.100 de 3.000 kcal', '180 de 168 g', '+12 g', '395 de 395 g', 'meta batida', '60 de 83 g', 'faltam 23 g']) {
      expect(find.text(s), findsOneWidget, reason: s);
    }
    final barras = t.widgetList<LinearProgressIndicator>(find.byType(LinearProgressIndicator)).where((b) => b.minHeight == 5);
    expect(barras.first.value, 1);
  });

  testWidgets('prato sem peso registrado: só os gramas', (t) async {
    await render(t, 'inicio_sem_peso', 'Saúde', (a) {
      for (final m in a.arm.medicoes) {
        a.arm.removerMedicaoLocal(m.medidoEm);
      }
      a.prato = PratoDia(data: dataBrasilia(DateTime.now()), refeicoes: 4, kcal: 3100, proteinaG: 180, carboG: 396, gorduraG: 60);
      return TelaInicio(app: a, irParaAjustes: () {});
    }, altura: 3600);
    await tocarPrato(t);
    expect(find.textContaining('Meta do dia'), findsNothing);
    expect(find.text('180 g'), findsOneWidget);
    expect(find.textContaining('faltam'), findsNothing);
  });

  testWidgets('início sem refeição hoje', (t) async {
    await render(t, 'inicio_sem_refeicao', 'Saúde', (a) {
      a.prato = PratoDia(data: dataBrasilia(DateTime.now()), refeicoes: 0, kcal: 0, aguaMl: 0, metaAguaMl: 2500);
      return TelaInicio(app: a, irParaAjustes: () {});
    }, altura: 3000);
    expect(find.text('Nenhuma refeição registrada'), findsOneWidget);
    expect(find.textContaining('atualizado 20'), findsNothing);
    await tocarPrato(t);
    expect(find.text('Nenhuma refeição registrada hoje'), findsOneWidget);
    expect(find.textContaining('Meta do dia: 0 de'), findsOneWidget);
    expect(find.textContaining('faltam'), findsNothing);
  });

  testWidgets('histórico', (t) async {
    await render(t, 'historico', 'Histórico', (a) => TelaHistorico(app: a), altura: 2400);
    expect(find.text('Peso'), findsOneWidget);
  });

  testWidgets('histórico: rótulos de data sem repetir nem colidir em todos os períodos', (t) async {
    await render(t, 'historico_rotulos', 'Histórico', (a) {
      // Medições antigas (2x por semana, ~2 anos) para "1 ano" e "Tudo" terem eixo longo.
      final hoje = DateTime.now();
      for (var i = 50; i < 730; i += 3) {
        final d = DateTime(hoje.year, hoje.month, hoje.day, 21, 40).subtract(Duration(days: i));
        a.arm.adicionarMedicao(Medicao(medidoEm: formatarDataHora(d), peso: 86 - i * 0.002, gorduraPct: 22 + (i % 7) * 0.1));
      }
      return TelaHistorico(app: a);
    }, altura: 2400);
    final dataRe = RegExp(r'^\d{2}/\d{2}$');
    for (final periodo in ['7d', '30d', '90d', '1 ano', 'Tudo']) {
      await t.tap(find.text(periodo));
      await t.pump(const Duration(milliseconds: 600));
      for (final titulo in ['Peso', 'Gordura', 'Passos', 'Sono']) {
        final cartao = find.ancestor(of: find.text(titulo), matching: find.byType(Card));
        final rotulos = find.descendant(of: cartao, matching: find.byWidgetPredicate((w) => w is Text && dataRe.hasMatch(w.data ?? '')));
        final textos = [for (final e in rotulos.evaluate()) (e.widget as Text).data!];
        expect(textos, isNotEmpty, reason: '$periodo/$titulo sem rótulo de data');
        expect(textos.toSet().length, textos.length, reason: '$periodo/$titulo repetiu data: $textos');
        final caixas = [for (final e in rotulos.evaluate()) t.getRect(find.byElementPredicate((x) => x == e))]
          ..sort((a, b) => a.left.compareTo(b.left));
        for (var i = 1; i < caixas.length; i++) {
          expect(caixas[i].left - caixas[i - 1].right, greaterThanOrEqualTo(6), reason: '$periodo/$titulo rótulos colidindo: $textos');
        }
      }
    }
  });

  testWidgets('ajustes', (t) async {
    await render(t, 'ajustes', 'Ajustes', (a) => TelaAjustes(app: a), altura: 2400);
    expect(find.text('Salvar perfil'), findsOneWidget);
    Future<void> salvar(String rotulo, String v) async {
      await t.enterText(find.widgetWithText(TextField, rotulo), v);
      await t.runAsync(() async {
        await t.tap(find.text('Salvar metas'));
        await Future<void>.delayed(const Duration(milliseconds: 100));
      });
      await t.pump();
    }

    await salvar('Proteína por kg de peso (g)', '1,8');
    expect(appDoTeste.arm.ajustesMeta.proteinaPorKg, 1.8);
    await salvar('Calorias extras sobre o gasto médio (kcal)', '-300');
    expect(appDoTeste.arm.ajustesMeta.kcalExtras, -300);
    await salvar('Gordura (% das calorias)', '90'); // fora da faixa: não salva
    expect(appDoTeste.arm.ajustesMeta.gorduraPct, 25);
  });
}
