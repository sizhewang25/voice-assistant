import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:voice_assistant/transport/chat_transport.dart';

void main() {
  test(
    'HttpChatTransport.transcribeAudio posts WAV and parses result/errors',
    () async {
      int mode = 0;
      final HttpServer server = await HttpServer.bind('127.0.0.1', 0);
      server.listen((HttpRequest req) async {
        final List<int> body = await req.fold<List<int>>(
          <int>[],
          (List<int> acc, List<int> chunk) => acc..addAll(chunk),
        );
        expect(req.method, 'POST');
        expect(req.uri.path, '/v1/stt/transcriptions');
        expect(body, <int>[82, 73, 70, 70]);
        if (mode == 0) {
          req.response.statusCode = 200;
          req.response.headers.contentType = ContentType.json;
          req.response.write(
            jsonEncode(<String, dynamic>{
              'text': 'hello pixel',
              'language': 'en',
              'duration_ms': 42,
            }),
          );
        } else {
          req.response.statusCode = 503;
          req.response.headers.contentType = ContentType.json;
          req.response.write(
            jsonEncode(<String, dynamic>{
              'error': <String, dynamic>{
                'code': 'stt_not_configured',
                'message': 'No STT configured.',
                'retryable': false,
              },
            }),
          );
        }
        await req.response.close();
      });

      final HttpChatTransport transport = HttpChatTransport(
        baseUrl: Uri.parse('http://127.0.0.1:${server.port}'),
      );
      try {
        final SttTranscriptionResult ok = await transport.transcribeAudio(
          audioBytes: Uint8List.fromList(<int>[82, 73, 70, 70]),
          language: 'en',
        );
        expect(ok.text, 'hello pixel');
        expect(ok.language, 'en');
        expect(ok.durationMs, 42);

        mode = 1;
        await expectLater(
          transport.transcribeAudio(
            audioBytes: Uint8List.fromList(<int>[82, 73, 70, 70]),
          ),
          throwsA(
            isA<BrainTransportException>().having(
              (BrainTransportException e) => e.error.code,
              'code',
              'stt_not_configured',
            ),
          ),
        );

        await expectLater(
          transport.transcribeAudio(audioBytes: Uint8List(0)),
          throwsA(
            isA<BrainTransportException>().having(
              (BrainTransportException e) => e.error.code,
              'code',
              'empty_audio',
            ),
          ),
        );

        await expectLater(
          transport.transcribeAudio(
            audioBytes: Uint8List(HttpChatTransport.maxAudioUploadBytes + 1),
          ),
          throwsA(
            isA<BrainTransportException>().having(
              (BrainTransportException e) => e.error.code,
              'code',
              'payload_too_large',
            ),
          ),
        );

        final SttCancelToken preCancelled = SttCancelToken()..cancel();
        await expectLater(
          transport.transcribeAudio(
            audioBytes: Uint8List.fromList(<int>[82, 73, 70, 70]),
            cancelToken: preCancelled,
          ),
          throwsA(
            isA<BrainTransportException>().having(
              (BrainTransportException e) => e.error.code,
              'code',
              'turn_cancelled',
            ),
          ),
        );
      } finally {
        transport.close();
        await server.close(force: true);
      }
    },
  );
}
