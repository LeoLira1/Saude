import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:saude/core/metas.dart';
import 'package:saude/data/armazenamento.dart';
import 'package:saude/data/modelos.dart';
import 'package:saude/saude/agregador.dart';
import 'package:saude/ui/estado_app.dart';

void main() {
  group('gasto médio', () {
    double gasto(Map<String, double?> ativas, {double? basal = 1800}) =>
        gastoMedio(hoje: '2027-01-02', basal: basal, ativasPorDia: ativas);

    test('7 dias completos, sem hoje nem o 8º dia para trás (vira o ano)', () {
      expect(
        gasto({
          '2027-01-02': 9000, // hoje
          '2027-01-01': 400,
          '2026-12-31': 500,
          '2026-12-30': 600,
          '2026-12-29': 700,
          '2026-12-28': 800,
          '2026-12-27': 900,
          '2026-12-26': 1000,
          '2026-12-25': 9000, // 8º dia
        }),
        2500,
      );
    });

    test('dia sem calorias ativas (vazio ou 0) não entra na média', () {
      expect(gasto({'2027-01-01': 400, '2026-12-31': null, '2026-12-30': 0, '2026-12-29': 500, '2026-12-28': 600}), 2300);
    });

    test('menos de 3 dias válidos ou sem metabolismo: 2800', () {
      expect(gasto({'2027-01-01': 400, '2026-12-31': 500, '2026-12-30': 0}), 2800);
      expect(gasto({}), 2800);
      expect(gasto({'2027-01-01': 400, '2026-12-31': 500, '2026-12-30': 600}, basal: null), 2800);
    });
  });

  group('meta do dia', () {
    test('padrão: 2 g/kg, +200 kcal e 25% de gordura', () {
      final m = MetaDia.calcular(const BaseMeta(data: '2027-01-02', gastoMedio: 2800, peso: 85.5));
      expect(m.kcal, 3000);
      expect(m.proteinaG, 171);
      expect(m.gorduraG, closeTo(83.33, 0.01));
      expect(m.carboG, closeTo(391.5, 0.001));
      expect(m.proteinaG * 4 + m.carboG * 4 + m.gorduraG * 9, closeTo(3000, 0.001));
    });

    test('calorias arredondam para a dezena', () {
      double kcal(double g) => MetaDia.calcular(BaseMeta(data: '', gastoMedio: g, peso: 80)).kcal;
      expect(kcal(2334), 2530);
      expect(kcal(2336), 2540);
    });

    test('ajustes editados; carboidrato nunca fica negativo', () {
      const base = BaseMeta(data: '', gastoMedio: 2500, peso: 80);
      final m = MetaDia.calcular(base, const AjustesMeta(proteinaPorKg: 1.5, kcalExtras: -300, gorduraPct: 30));
      expect(m.kcal, 2200);
      expect(m.proteinaG, 120);
      expect(m.gorduraG, closeTo(73.33, 0.01));
      expect(m.carboG, closeTo(265, 0.001));
      final x = MetaDia.calcular(const BaseMeta(data: '', gastoMedio: 1500, peso: 120), const AjustesMeta(proteinaPorKg: 4));
      expect(x.carboG, 0);
    });

    test('texto: faltam, batida e passou, com os valores arredondados da tela', () {
      expect(situacaoMeta(85.4, 171), 'faltam 86 g');
      expect(situacaoMeta(170.6, 171), 'meta batida');
      expect(situacaoMeta(183, 171), '+12 g');
    });
  });

  group('guardado no celular', () {
    late Directory dir;
    setUp(() => dir = Directory.systemTemp.createTempSync('metas'));
    tearDown(() => dir.deleteSync(recursive: true));

    test('meta fica fixa no dia, mesmo com pesagem nova; ajuste vale na hora', () async {
      final arm = await Armazenamento.abrir(pasta: dir);
      final app = EstadoApp()..arm = arm;
      final hoje = dataBrasilia(DateTime.now());

      await EstadoApp.fixarMeta(arm);
      expect(arm.baseMeta, isNull);
      expect(app.metaDeHoje, isNull); // sem peso

      // Base de ontem não vale para hoje.
      arm.baseMeta = const BaseMeta(data: '2026-01-01', gastoMedio: 5000, peso: 200);
      arm.adicionarMedicao(Medicao(medidoEm: '$hoje 00:00:01', peso: 85, metabolismoKcal: 1800));
      expect(app.metaDeHoje!.proteinaG, 170);

      await EstadoApp.fixarMeta(arm);
      arm.adicionarMedicao(Medicao(medidoEm: '$hoje 00:40:00', peso: 90, metabolismoKcal: 1900));
      await EstadoApp.fixarMeta(arm);
      expect(app.metaDeHoje!.proteinaG, 170);

      await app.salvarAjustesMeta(const AjustesMeta(proteinaPorKg: 1.8));
      expect(app.metaDeHoje!.proteinaG, closeTo(153, 0.001));

      // Reabrir o app mantém tudo.
      app.arm = await Armazenamento.abrir(pasta: dir);
      expect(app.metaDeHoje!.proteinaG, closeTo(153, 0.001));
    });

    test('base usa o último peso e o último metabolismo conhecido', () async {
      final arm = await Armazenamento.abrir(pasta: dir);
      arm.adicionarMedicao(const Medicao(medidoEm: '2026-12-30 07:00:00', peso: 86, metabolismoKcal: 1800));
      arm.adicionarMedicao(const Medicao(medidoEm: '2027-01-01 07:00:00', peso: 85, origem: 'manual'));
      arm.gravarAtividade(const [
        AtividadeDia(data: '2026-12-30', calorias: 400),
        AtividadeDia(data: '2026-12-31', calorias: 500),
        AtividadeDia(data: '2027-01-01', calorias: 600),
      ]);
      final b = arm.calcularBaseMeta('2027-01-02')!;
      expect(b.peso, 85);
      expect(b.gastoMedio, 2300);
    });
  });
}
