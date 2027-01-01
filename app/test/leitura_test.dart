// Cartão "Leitura": números, semana, livro e toque. Com SCREENSHOTS=pasta, salva PNGs (Galaxy A12).
import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:saude/data/api.dart';
import 'package:saude/data/modelos.dart';
import 'package:saude/ui/cartao_leitura.dart';
import 'package:saude/ui/tema.dart';

// 2027-01-13 é quarta.
Map<String, dynamic> resposta({List<int> semana = const [34, 48, 18, 0, 0, 0, 0], Object? livro = const {'id': 'L1', 'titulo': 'Neuromancer', 'progresso_pct': 12}}) =>
    {'hoje': '2027-01-13', 'meta_min': 30, 'semana': semana, 'livro': livro};

void main() {
  final chave = GlobalKey();
  setUpAll(() async {
    final base = '${Platform.environment['FLUTTER_ROOT'] ?? '/opt/fl/flutter'}/bin/cache/artifacts/material_fonts';
    if (!Directory(base).existsSync()) return;
    for (final (nome, fs) in [('Roboto', ['Roboto-Regular.ttf', 'Roboto-Medium.ttf', 'Roboto-Bold.ttf']), ('MaterialIcons', ['MaterialIcons-Regular.otf'])]) {
      final l = FontLoader(nome);
      for (final f in fs) {
        l.addFont(Future.value(ByteData.sublistView(File('$base/$f').readAsBytesSync())));
      }
      await l.load();
    }
  });

  Future<void> mostrar(WidgetTester t, String nome, LeituraSemana? l) async {
    t.view
      ..physicalSize = const Size(360, 290)
      ..devicePixelRatio = 1;
    addTearDown(t.view.reset);
    await t.pumpWidget(RepaintBoundary(
      key: chave,
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: temaEscuro(),
        home: Scaffold(body: ListView(padding: const EdgeInsets.all(16), children: [CartaoLeitura(leitura: l)])),
      ),
    ));
    final pasta = Platform.environment['SCREENSHOTS'];
    if (pasta == null) return;
    await t.runAsync(() async {
      final img = await (chave.currentContext!.findRenderObject()! as RenderRepaintBoundary).toImage(pixelRatio: 2);
      final png = await img.toByteData(format: ui.ImageByteFormat.png);
      File('$pasta/$nome.png').writeAsBytesSync(png!.buffer.asUint8List());
    });
  }

  test('lê a resposta do servidor, com e sem livro', () async {
    http.Request? pedido;
    final api = ApiSaude('http://x', 'chave', cliente: MockClient((r) async {
      pedido = r;
      return http.Response(jsonEncode(resposta()), 200);
    }));
    final l = await api.baixarLeitura();
    expect(pedido!.url.path, '/cartao-leitura');
    expect((l.minutosHoje, l.metaMin, l.livroId, l.livro, l.progressoPct), (18, 30, 'L1', 'Neuromancer', 12));
    final v = LeituraSemana.fromJson(resposta(livro: null));
    expect((v.livro, v.progressoPct), (null, null));
  });

  testWidgets('mostra hoje, semana e livro; tocar pede o livro ao Leitura', (t) async {
    final pedidos = <Object?>[];
    var instalado = true;
    final msg = t.binding.defaultBinaryMessenger;
    msg.setMockMethodCallHandler(CartaoLeitura.canal, (m) async {
      pedidos.add(m.arguments);
      return instalado;
    });
    addTearDown(() => msg.setMockMethodCallHandler(CartaoLeitura.canal, null));
    await mostrar(t, 'leitura', LeituraSemana.fromJson(resposta()));
    expect(find.text('18 de 30 min', findRichText: true), findsOneWidget);
    expect(find.text('Neuromancer'), findsOneWidget);
    expect(find.text('48'), findsOneWidget);
    expect(find.byIcon(Icons.check_circle), findsNothing);
    await t.tap(find.text('Leitura'));
    await t.pump();
    expect(pedidos, ['L1']);
    instalado = false;
    await t.tap(find.text('Leitura'));
    await t.pumpAndSettle();
    expect(find.text('Não consegui abrir o app Leitura.'), findsOneWidget);
  });

  testWidgets('meta batida, sem livro e sem conexão', (t) async {
    const longo = {'id': 'x', 'titulo': 'Um título de livro bem comprido que não cabe na linha do cartão', 'progresso_pct': 100};
    await mostrar(t, 'leitura_meta', LeituraSemana.fromJson(resposta(semana: [5, 130, 30, 0, 0, 0, 0], livro: longo)));
    expect(find.byIcon(Icons.check_circle), findsOneWidget);
    await mostrar(t, 'leitura_vazia', LeituraSemana.fromJson(resposta(semana: [0, 0, 0, 0, 0, 0, 0], livro: null)));
    expect(find.text('Nenhum livro em andamento'), findsOneWidget);
    await mostrar(t, 'leitura_offline', null);
    expect(find.text('Toque para abrir o Leitura'), findsOneWidget);
  });
}
