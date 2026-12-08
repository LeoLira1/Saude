// Tela Treinos com um servidor falso: marcar, desmarcar, dia anterior, falha volta ao estado anterior.
// Com SCREENSHOTS=pasta, salva PNGs (tamanho do Galaxy A12, 720×1600, 2x).
import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:saude/data/armazenamento.dart';
import 'package:saude/data/modelos.dart';
import 'package:saude/saude/agregador.dart';
import 'package:saude/ui/estado_app.dart';
import 'package:saude/ui/tela_treinos.dart';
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

/// Servidor falso com a mesma regra do Worker (semana de segunda a domingo, sem data futura).
class _Servidor {
  final Map<String, Set<String>> dias = {};
  bool falhar = false;
  final List<Map<String, dynamic>> posts = [];

  String get hoje => dataBrasilia(DateTime.now());

  Map<String, dynamic> resumo() {
    final h = DateTime.utc(int.parse(hoje.substring(0, 4)), int.parse(hoje.substring(5, 7)), int.parse(hoje.substring(8)));
    final seg = somarDiasData(hoje, -(h.weekday - 1));
    final dom = somarDiasData(seg, 6);
    final semana = dias.entries.where((e) => e.value.isNotEmpty && e.key.compareTo(seg) >= 0 && e.key.compareTo(dom) <= 0).length;
    int? desde(String g) {
      final ds = dias.entries.where((e) => e.value.contains(g) && e.key.compareTo(hoje) <= 0).map((e) => e.key).toList()..sort();
      if (ds.isEmpty) return null;
      final u = ds.last;
      return DateTime.utc(h.year, h.month, h.day)
          .difference(DateTime.utc(int.parse(u.substring(0, 4)), int.parse(u.substring(5, 7)), int.parse(u.substring(8))))
          .inDays;
    }

    return {
      'hoje': hoje,
      'treinou_hoje': [...?dias[hoje]],
      'semana': {'dias_treinados': semana, 'meta': 4},
      'por_grupo': {
        for (final g in ['costas', 'peito', 'inferiores']) g: {'ultimo': null, 'dias_desde': desde(g)},
      },
    };
  }

  late final cliente = MockClient((r) async {
    if (falhar) return http.Response('{"erro":"fora do ar"}', 500);
    if (r.method == 'GET') {
      final mes = r.url.queryParameters['mes']!;
      return http.Response(
          jsonEncode({
            'mes': mes,
            'dias': [
              for (final e in dias.entries)
                if (e.key.startsWith('$mes-') && e.value.isNotEmpty) {'data': e.key, 'grupos': e.value.toList()},
            ],
            'resumo': resumo(),
          }),
          200);
    }
    final b = jsonDecode(r.body) as Map<String, dynamic>;
    posts.add(b);
    final data = b['data'] as String;
    if (data.compareTo(hoje) > 0) return http.Response('{"erro":"data futura"}', 400);
    final s = dias.putIfAbsent(data, () => {});
    b['feito'] == true ? s.add(b['grupo'] as String) : s.remove(b['grupo']);
    return http.Response(
        jsonEncode({
          'ok': true,
          'dia': {'data': data, 'grupos': s.toList()},
          'resumo': resumo(),
        }),
        200);
  });
}

void main() {
  late Directory dir;
  setUpAll(_fontes);
  setUp(() => dir = Directory.systemTemp.createTempSync('treinos'));
  tearDown(() => dir.deleteSync(recursive: true));

  Future<(EstadoApp, GlobalKey)> abrir(WidgetTester t, _Servidor srv, {double altura = 2200}) async {
    t.view.physicalSize = Size(720, altura);
    t.view.devicePixelRatio = 2;
    addTearDown(t.view.reset);
    final arm = await t.runAsync(() => Armazenamento.abrir(pasta: dir));
    arm!.apiKey = 'x';
    final app = EstadoApp()
      ..arm = arm
      ..pronto = true
      ..clienteHttp = srv.cliente;
    final chave = GlobalKey();
    await t.pumpWidget(RepaintBoundary(
      key: chave,
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: temaEscuro(),
        home: Scaffold(
          appBar: AppBar(title: const Text('Treinos')),
          body: TelaTreinos(app: app, irParaAjustes: () {}),
          bottomNavigationBar: NavigationBar(selectedIndex: 2, destinations: const [
            NavigationDestination(icon: Icon(Icons.monitor_weight_outlined), label: 'Início'),
            NavigationDestination(icon: Icon(Icons.show_chart), label: 'Histórico'),
            NavigationDestination(icon: Icon(Icons.fitness_center), label: 'Treinos'),
            NavigationDestination(icon: Icon(Icons.tune), label: 'Ajustes'),
          ]),
        ),
      ),
    ));
    await t.pumpAndSettle();
    return (app, chave);
  }

  Future<void> foto(WidgetTester t, GlobalKey chave, String nome) async {
    final pasta = Platform.environment['SCREENSHOTS'];
    if (pasta == null) return;
    await t.runAsync(() async {
      final img = await (chave.currentContext!.findRenderObject()! as RenderRepaintBoundary).toImage(pixelRatio: 2);
      final png = await img.toByteData(format: ui.ImageByteFormat.png);
      File('$pasta/$nome.png').writeAsBytesSync(png!.buffer.asUint8List());
    });
  }

  testWidgets('mostra o mês, o resumo e marca/desmarca com um toque', (t) async {
    final srv = _Servidor();
    final hoje = srv.hoje;
    final ontem = somarDiasData(hoje, -1);
    srv.dias[ontem] = {'costas', 'peito'};
    srv.dias[somarDiasData(hoje, -9)] = {'inferiores'};
    final (app, chave) = await abrir(t, srv);

    expect(find.text('Hoje'), findsOneWidget);
    expect(find.text('Esta semana'), findsOneWidget);
    expect(find.text('Costas'), findsWidgets);
    // (no dia 1º, ontem é do mês anterior, que a tela ainda não buscou)
    if (ontem.substring(0, 7) == hoje.substring(0, 7)) expect(app.diasTreino[ontem], [GrupoTreino.costas, GrupoTreino.peito]);
    expect(find.text('há 9 dias'), findsOneWidget); // inferiores

    // Marca inferiores hoje.
    await t.tap(find.text('Inferiores').first);
    await t.pumpAndSettle();
    expect(srv.posts.last, {'data': hoje, 'grupo': 'inferiores', 'feito': true});
    expect(app.diasTreino[hoje], [GrupoTreino.inferiores]);
    expect(app.resumoTreinos!.diasDesde[GrupoTreino.inferiores], 0);

    // Mais um grupo no mesmo dia.
    await t.tap(find.text('Peito').first);
    await t.pumpAndSettle();
    expect(app.diasTreino[hoje], [GrupoTreino.peito, GrupoTreino.inferiores]);
    await foto(t, chave, 'treinos');

    // Desmarca.
    await t.tap(find.text('Peito').first);
    await t.pumpAndSettle();
    expect(srv.posts.last['feito'], false);
    expect(app.diasTreino[hoje], [GrupoTreino.inferiores]);

    // Não dá para ir para amanhã.
    expect(t.widget<IconButton>(find.widgetWithIcon(IconButton, Icons.chevron_right).first).onPressed, isNull);
  });

  testWidgets('registra dia anterior pelas setas', (t) async {
    final srv = _Servidor();
    final (app, _) = await abrir(t, srv);
    await t.tap(find.widgetWithIcon(IconButton, Icons.chevron_left).first);
    await t.pumpAndSettle();
    expect(find.text('Ontem'), findsOneWidget);
    await t.tap(find.text('Costas').first);
    await t.pumpAndSettle();
    final ontem = somarDiasData(srv.hoje, -1);
    expect(srv.posts.last, {'data': ontem, 'grupo': 'costas', 'feito': true});
    expect(app.diasTreino[ontem], [GrupoTreino.costas]);
    expect(app.diasTreino[srv.hoje], isNull);
  });

  testWidgets('sem servidor: volta ao estado anterior e avisa', (t) async {
    final srv = _Servidor();
    final (app, _) = await abrir(t, srv);
    srv.falhar = true;
    await t.tap(find.text('Costas').first);
    await t.pumpAndSettle();
    expect(app.diasTreino[srv.hoje], isNull);
    expect(find.textContaining('Não salvou'), findsOneWidget);
  });
}
