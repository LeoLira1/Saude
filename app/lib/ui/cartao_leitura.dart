import 'dart:async';
import 'dart:math';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../data/modelos.dart';
import 'tema.dart';

/// Minutos de hoje, semana e livro atual do app Leitura. Tocar abre o Leitura no livro.
class CartaoLeitura extends StatelessWidget {
  const CartaoLeitura({super.key, required this.leitura});

  /// null: ainda não carregou (ou sem conexão).
  final LeituraSemana? leitura;

  static const canal = MethodChannel('br.leolira.saude/leitura');

  Future<void> _abrir(BuildContext context) async {
    bool ok;
    try {
      ok = await canal.invokeMethod<bool>('abrir', leitura?.livroId) ?? false;
    } catch (_) {
      ok = false;
    }
    if (!ok && context.mounted) {
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(const SnackBar(content: Text('Não consegui abrir o app Leitura.')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = leitura;
    final livro = l?.livro;
    final bateu = l != null && l.minutosHoje >= l.metaMin;
    return Card(
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: () => unawaited(_abrir(context)),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(18, 16, 18, 16),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              const Icon(Icons.auto_stories_outlined, color: Cores.ambar, size: 22),
              const SizedBox(width: 10),
              const Text('Leitura', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
              const SizedBox(width: 12),
              Expanded(
                child: Text.rich(
                  TextSpan(children: [
                    TextSpan(text: l == null ? '—' : '${l.minutosHoje}', style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
                    if (l != null) TextSpan(text: ' de ${l.metaMin} min', style: const TextStyle(color: Cores.suave)),
                  ]),
                  textAlign: TextAlign.right,
                ),
              ),
              if (bateu) const Padding(padding: EdgeInsets.only(left: 6), child: Icon(Icons.check_circle, color: Cores.ambar, size: 18)),
            ]),
            if (l != null) ...[
              const SizedBox(height: 12),
              ClipRRect(
                borderRadius: BorderRadius.circular(6),
                child: LinearProgressIndicator(
                  value: min(1, l.minutosHoje / l.metaMin),
                  minHeight: 10,
                  color: Cores.ambar,
                  backgroundColor: Cores.cartao2,
                ),
              ),
              const SizedBox(height: 16),
              _Semana(l),
            ],
            const SizedBox(height: 12),
            Row(children: [
              Expanded(
                child: Text(
                  l == null ? 'Toque para abrir o Leitura' : (livro ?? 'Nenhum livro em andamento'),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(color: livro == null ? Cores.suave : Cores.texto),
                ),
              ),
              if (l?.progressoPct != null) Text('  ${l!.progressoPct}%', style: const TextStyle(color: Cores.suave)),
              const Icon(Icons.chevron_right, color: Cores.suave, size: 20),
            ]),
          ]),
        ),
      ),
    );
  }
}

/// Minutos de cada dia, com a linha da meta. O número vai em cima da barra, porque o toque abre o Leitura.
class _Semana extends StatelessWidget {
  const _Semana(this.l);
  final LeituraSemana l;

  static const _nomes = ['segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado', 'domingo'];

  @override
  Widget build(BuildContext context) {
    const altura = 64.0, rotulo = 18.0;
    final maximo = max(l.metaMin, l.semana.reduce(max));
    return Semantics(
      label: 'Semana: ${[for (var i = 0; i <= l.diaDaSemana; i++) '${_nomes[i]} ${l.semana[i]} minutos'].join(', ')}',
      child: ExcludeSemantics(
        child: MediaQuery.withNoTextScaling(
          child: Column(children: [
            SizedBox(
              height: altura + rotulo,
              child: Stack(children: [
                Positioned(left: 0, right: 0, bottom: altura * l.metaMin / maximo, child: CustomPaint(size: const Size(double.infinity, 1), painter: _Tracejado())),
                Positioned(left: 0, right: 0, bottom: 0, child: Container(height: 1, color: Cores.borda)),
                Row(crossAxisAlignment: CrossAxisAlignment.end, children: [
                  for (var i = 0; i < 7; i++)
                    Expanded(
                      child: l.semana[i] == 0
                          ? const SizedBox()
                          : Column(mainAxisSize: MainAxisSize.min, children: [
                              // Fundo do cartão: a linha da meta não passa por trás do número.
                              Container(
                                color: Cores.cartao,
                                padding: const EdgeInsets.symmetric(horizontal: 3),
                                child: Text(
                                  '${l.semana[i]}',
                                  style: TextStyle(fontSize: 11, height: 1.3, color: i == l.diaDaSemana ? Cores.texto : Cores.suave),
                                ),
                              ),
                              const SizedBox(height: 2),
                              Container(
                                width: 20,
                                height: max(3, altura * l.semana[i] / maximo),
                                decoration: BoxDecoration(
                                  color: i == l.diaDaSemana ? Cores.ambar : const Color(0xFFA8783C),
                                  borderRadius: const BorderRadius.vertical(top: Radius.circular(4)),
                                ),
                              ),
                            ]),
                    ),
                ]),
              ]),
            ),
            const SizedBox(height: 6),
            Row(children: [
              for (var i = 0; i < 7; i++)
                Expanded(
                  child: Text(
                    _nomes[i][0].toUpperCase(),
                    textAlign: TextAlign.center,
                    style: TextStyle(
                      fontSize: 12,
                      color: i == l.diaDaSemana ? Cores.texto : Cores.suave,
                      fontWeight: i == l.diaDaSemana ? FontWeight.w700 : FontWeight.w400,
                    ),
                  ),
                ),
            ]),
          ]),
        ),
      ),
    );
  }
}

class _Tracejado extends CustomPainter {
  @override
  void paint(Canvas canvas, Size size) {
    final p = Paint()
      ..color = Cores.suave
      ..strokeWidth = 1;
    for (var x = 0.0; x < size.width; x += 7) {
      canvas.drawLine(Offset(x, 0), Offset(min(x + 4, size.width), 0), p);
    }
  }

  @override
  bool shouldRepaint(_Tracejado o) => false;
}
