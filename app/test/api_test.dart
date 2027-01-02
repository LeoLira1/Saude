import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:saude/data/api.dart';
import 'package:saude/data/modelos.dart';

void main() {
  test('envia com Bearer e no formato do Worker', () async {
    late http.Request pedido;
    final api = ApiSaude('https://x.dev', 'chave1', cliente: MockClient((r) async {
      pedido = r;
      return http.Response('{"ok":true,"inseridas":1,"duplicadas":0}', 200);
    }));
    await api.enviarMedicoes([const Medicao(medidoEm: '2026-11-22 07:15:03', peso: 80.2, impedancia: 500)]);
    expect(pedido.url.toString(), 'https://x.dev/medicao');
    expect(pedido.headers['Authorization'], 'Bearer chave1');
    final corpo = jsonDecode(pedido.body) as Map<String, dynamic>;
    expect((corpo['medicoes'] as List).single['medido_em'], '2026-11-22 07:15:03');
    expect((corpo['medicoes'] as List).single['origem'], 'balanca');
  });

  test('401 vira mensagem clara', () async {
    final api = ApiSaude('https://x.dev', 'errada', cliente: MockClient((_) async => http.Response('{"erro":"chave inválida"}', 401)));
    expect(() => api.ping(), throwsA(isA<ErroApi>().having((e) => e.mensagem, 'msg', contains('Chave'))));
  });

  test('sem chave nem tenta', () async {
    final api = ApiSaude('https://x.dev', '', cliente: MockClient((_) async => fail('não devia chamar')));
    expect(() => api.ping(), throwsA(isA<ErroApi>()));
  });

  test('GET /prato vira PratoDia (sem refeição: última = null)', () async {
    late http.Request pedido;
    final api = ApiSaude('https://x.dev', 'k', cliente: MockClient((r) async {
      pedido = r;
      return http.Response(
          '{"data":"2026-11-23","refeicoes":2,"kcal":1234.5,"proteina_g":85.4,"carbo_g":120,"gordura_g":null,"ultima_refeicao":"2026-11-23 13:05:00","agua_ml":900,"meta_agua_ml":2500}', 200);
    }));
    final p = await api.baixarPrato('2026-11-23');
    expect(pedido.url.toString(), 'https://x.dev/prato?data=2026-11-23');
    expect(p.temRefeicao, isTrue);
    expect(p.kcal, 1234.5);
    expect([p.proteinaG, p.carboG, p.gorduraG], [85.4, 120, 0]);
    expect(p.ultimaRefeicao, '2026-11-23 13:05:00');
    expect(p.metaAguaMl, 2500);
    final vazio = PratoDia.fromJson({'data': '2026-11-23', 'refeicoes': 0, 'kcal': 0, 'ultima_refeicao': null, 'agua_ml': 0, 'meta_agua_ml': null});
    expect(vazio.temRefeicao, isFalse);
    expect(vazio.metaAguaMl, isNull);
    expect(vazio.pctMacros, (proteina: 0, carbo: 0, gordura: 0));
  });

  test('% das calorias por macro (4/4/9) sempre soma 100', () {
    PratoDia prato(double p, double c, double g) =>
        PratoDia(data: '2026-11-23', refeicoes: 1, kcal: 0, proteinaG: p, carboG: c, gorduraG: g);
    // 360 + 720 + 720 = 1800 kcal
    expect(prato(90, 180, 80).pctMacros, (proteina: 20, carbo: 40, gordura: 40));
    expect(prato(50, 0, 0).pctMacros, (proteina: 100, carbo: 0, gordura: 0));
    // Três partes iguais: 33,3 cada, que arredondadas dariam 99.
    expect(prato(9, 9, 4).pctMacros, (proteina: 34, carbo: 33, gordura: 33));
    for (var i = 1; i < 200; i++) {
      final m = prato(i * 1.3, i * 7.7 % 50, i * 3.1 % 20).pctMacros;
      expect(m.proteina + m.carbo + m.gordura, 100);
    }
  });

  test('gasto estimado = basal + ativas', () {
    expect(gastoEstimado(basal: 1700, ativas: 450), 2150);
    expect(gastoEstimado(basal: 1700), 1700);
    expect(gastoEstimado(ativas: 450), isNull);
  });

  const jsonResumo = {
    'hoje': '2026-12-08',
    'treinou_hoje': ['inferiores'],
    'semana': {'inicio': '2026-12-07', 'fim': '2026-12-13', 'dias_treinados': 2, 'meta': 4, 'meta_batida': false, 'faltam': 2},
    'por_grupo': {
      'costas': {'nome': 'Costas + bíceps', 'ultimo': '2026-12-07', 'dias_desde': 1},
      'peito': {'nome': 'Peito + tríceps + ombros', 'ultimo': null, 'dias_desde': null},
      'inferiores': {'nome': 'Inferiores', 'ultimo': '2026-12-08', 'dias_desde': 0},
    },
  };

  test('GET /treinos vira TreinosMes (grupos em ordem fixa, desconhecido ignorado)', () async {
    late http.Request pedido;
    final api = ApiSaude('https://x.dev', 'k', cliente: MockClient((r) async {
      pedido = r;
      return http.Response(
          jsonEncode({
            'mes': '2026-12',
            'dias': [
              {'data': '2026-12-07', 'grupos': ['peito', 'costas']},
              {'data': '2026-12-08', 'grupos': ['inferiores', 'abdomen']},
            ],
            'resumo': jsonResumo,
          }),
          200);
    }));
    final t = await api.baixarTreinos('2026-12');
    expect(pedido.url.toString(), 'https://x.dev/treinos?mes=2026-12');
    expect(t.dias['2026-12-07'], [GrupoTreino.costas, GrupoTreino.peito]);
    expect(t.dias['2026-12-08'], [GrupoTreino.inferiores]);
    expect(t.resumo.diasSemana, 2);
    expect(t.resumo.meta, 4);
    expect(t.resumo.metaBatida, isFalse);
    expect(t.resumo.treinouHoje, [GrupoTreino.inferiores]);
    expect(t.resumo.diasDesde[GrupoTreino.costas], 1);
    expect(t.resumo.diasDesde[GrupoTreino.peito], isNull);
  });

  test('POST /treinos manda data, grupo e feito', () async {
    late http.Request pedido;
    final api = ApiSaude('https://x.dev', 'k', cliente: MockClient((r) async {
      pedido = r;
      return http.Response(
          jsonEncode({
            'ok': true,
            'alterado': true,
            'dia': {'data': '2026-12-05', 'grupos': ['costas']},
            'resumo': jsonResumo,
          }),
          200);
    }));
    final r = await api.marcarTreino('2026-12-05', GrupoTreino.costas, true);
    expect(pedido.method, 'POST');
    expect(pedido.url.path, '/treinos');
    expect(jsonDecode(pedido.body), {'data': '2026-12-05', 'grupo': 'costas', 'feito': true});
    expect(r.data, '2026-12-05');
    expect(r.grupos, [GrupoTreino.costas]);
  });

  test('data futura recusada vira ErroApi', () async {
    final api = ApiSaude('https://x.dev', 'k',
        cliente: MockClient((_) async => http.Response('{"erro":"Não dá para registrar treino em data futura"}', 400)));
    expect(() => api.marcarTreino('2099-01-01', GrupoTreino.peito, true), throwsA(isA<ErroApi>()));
  });

  test('somar dias e meses no calendário', () {
    expect(somarDiasData('2026-12-31', 1), '2027-01-01');
    expect(somarDiasData('2026-03-01', -1), '2026-02-28');
    expect(somarMeses('2026-12', 1), '2027-01');
    expect(somarMeses('2026-01', -1), '2025-12');
  });
}
