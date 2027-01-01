package br.leolira.saude

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import io.flutter.embedding.android.FlutterFragmentActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

// FlutterFragmentActivity: o Health Connect precisa dela para abrir a tela de permissões.
class MainActivity : FlutterFragmentActivity() {
    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "br.leolira.saude/leitura").setMethodCallHandler { chamada, resposta ->
            when (chamada.method) {
                "abrir" -> resposta.success(abrirLeitura(chamada.arguments as String?))
                else -> resposta.notImplemented()
            }
        }
    }

    /** Abre o app Leitura no livro; se não estiver instalado, abre o link para baixar. */
    private fun abrirLeitura(livro: String?): Boolean {
        val app = packageManager.getLaunchIntentForPackage("br.leolira.leitura")
            ?.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
            ?.putExtra("livro", livro)
        val baixar = Intent(Intent.ACTION_VIEW, Uri.parse("https://github.com/LeoLira1/Leitura/releases/download/app-latest/Leitura.apk"))
        return try {
            startActivity(app ?: baixar)
            true
        } catch (_: ActivityNotFoundException) {
            false
        }
    }
}
