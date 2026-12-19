import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:voice_assistant/transport/chat_transport.dart';

void main() {
  group('validateBrainBaseUrl', () {
    test('permits loopback http and remote https', () {
      expect(
        validateBrainBaseUrl(Uri.parse('http://127.0.0.1:8080')).host,
        '127.0.0.1',
      );
      expect(
        validateBrainBaseUrl(Uri.parse('http://localhost:8080')).host,
        'localhost',
      );
      expect(
        validateBrainBaseUrl(Uri.parse('https://brain.example.invalid')).scheme,
        'https',
      );
    });

    test('rejects remote http, credentials, query, and fragment', () {
      expect(
        () => validateBrainBaseUrl(Uri.parse('http://example.invalid:8080')),
        throwsArgumentError,
      );
      expect(
        () => validateBrainBaseUrl(
          Uri.parse('https://user:pass@example.invalid'),
        ),
        throwsArgumentError,
      );
      expect(
        () => validateBrainBaseUrl(Uri.parse('http://127.0.0.1:8080?x=1')),
        throwsArgumentError,
      );
      expect(
        () => validateBrainBaseUrl(Uri.parse('http://127.0.0.1:8080#frag')),
        throwsArgumentError,
      );
    });
  });

  group('HttpChatTransport (local HttpServer fixture)', () {
    late HttpServer server;
    late HttpChatTransport transport;
    String? lastAuthHeader;
    String? lastEventIdHeader;
    Map<String, dynamic>? lastTurnBody;

    setUp(() async {
      lastAuthHeader = null;
      lastEventIdHeader = null;
      lastTurnBody = null;
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      transport = HttpChatTransport(
        baseUrl: Uri.parse('http://127.0.0.1:${server.port}'),
        requestTimeout: const Duration(seconds: 3),
      );
    });

    tearDown(() async {
      transport.close();
      await server.close(force: true);
    });

    test('streams chunked UTF-8 SSE frames and sends no auth header', () async {
      server.listen((HttpRequest req) async {
        lastAuthHeader = req.headers.value(HttpHeaders.authorizationHeader);
        if (req.method == 'POST' && req.uri.path == '/v1/sessions') {
          req.response.statusCode = HttpStatus.created;
          req.response.headers.contentType = ContentType.json;
          req.response.write(
            jsonEncode(<String, dynamic>{
              'session_id': 'sess_local_test',
              'last_event_id': 0,
              'provider_configured': true,
            }),
          );
          await req.response.close();
          return;
        }
        if (req.method == 'POST' &&
            req.uri.path == '/v1/sessions/sess_local_test/turns') {
          final String raw = await utf8.decoder.bind(req).join();
          lastTurnBody = jsonDecode(raw) as Map<String, dynamic>;
          req.response.statusCode = HttpStatus.accepted;
          req.response.headers.contentType = ContentType.json;
          req.response.write(
            jsonEncode(<String, dynamic>{
              'session_id': 'sess_local_test',
              'turn_id': lastTurnBody!['turn_id'],
              'status': 'running',
              'first_available_event_id': 1,
              'last_event_id': 1,
            }),
          );
          await req.response.close();
          return;
        }
        if (req.method == 'GET' &&
            req.uri.path ==
                '/v1/sessions/sess_local_test/turns/turn_1/events') {
          lastEventIdHeader = req.headers.value('Last-Event-ID');
          req.response.statusCode = HttpStatus.ok;
          req.response.headers.contentType = ContentType(
            'text',
            'event-stream',
            charset: 'utf-8',
          );
          final String frame1 =
              'id: 1\n'
              'event: message.delta\n'
              'data: {"session_id":"sess_local_test","turn_id":"turn_1",'
              '"event_id":1,"type":"message.delta","data":{"text":"He\u2603"}}\n'
              '\n';
          final String frame2 =
              'id: 2\n'
              'event: turn.completed\n'
              'data: {"session_id":"sess_local_test","turn_id":"turn_1",'
              '"event_id":2,"type":"turn.completed","data":{"length":3}}\n\n';
          final List<int> bytes = utf8.encode(frame1);
          req.response.add(bytes.sublist(0, bytes.length - 7));
          await req.response.flush();
          req.response.add(bytes.sublist(bytes.length - 7));
          req.response.add(utf8.encode(frame2));
          await req.response.close();
          return;
        }
        req.response.statusCode = HttpStatus.notFound;
        await req.response.close();
      });

      final BrainSession session = await transport.createSession();
      expect(session.sessionId, 'sess_local_test');
      expect(lastAuthHeader, isNull);

      final BrainTurnReceipt receipt = await transport.submitTurn(
        sessionId: session.sessionId,
        turnId: 'turn_1',
        text: 'Hello',
      );
      expect(receipt.turnId, 'turn_1');
      expect(lastTurnBody, <String, dynamic>{
        'turn_id': 'turn_1',
        'text': 'Hello',
      });

      final List<BrainTurnEvent> events = await transport
          .streamTurnEvents(
            sessionId: session.sessionId,
            turnId: 'turn_1',
            lastEventId: 0,
          )
          .toList();

      expect(lastEventIdHeader, '0');
      expect(events, hasLength(2));
      expect(events[0].deltaText, 'He\u2603');
      expect(events[1].type, 'turn.completed');
      expect(lastAuthHeader, isNull);
    });

    test('maps 410 replay_window_expired and fetches snapshot', () async {
      server.listen((HttpRequest req) async {
        if (req.uri.path.endsWith('/events')) {
          req.response.statusCode = HttpStatus.gone;
          req.response.headers.contentType = ContentType.json;
          req.response.write(
            jsonEncode(<String, dynamic>{
              'error': <String, dynamic>{
                'code': 'replay_window_expired',
                'message': 'Replay expired.',
                'retryable': false,
              },
              'snapshot_url': '/v1/sessions/sess_1/turns/turn_1',
            }),
          );
          await req.response.close();
          return;
        }
        req.response.statusCode = HttpStatus.ok;
        req.response.headers.contentType = ContentType.json;
        req.response.write(
          jsonEncode(<String, dynamic>{
            'session_id': 'sess_1',
            'turn_id': 'turn_1',
            'status': 'completed',
            'user_text': 'hi',
            'assistant_text': 'recovered text',
            'committed': true,
            'last_event_id': 12,
          }),
        );
        await req.response.close();
      });

      await expectLater(
        transport
            .streamTurnEvents(
              sessionId: 'sess_1',
              turnId: 'turn_1',
              lastEventId: 2,
            )
            .toList(),
        throwsA(
          isA<BrainTransportException>().having(
            (BrainTransportException e) => e.error.code,
            'error.code',
            'replay_window_expired',
          ),
        ),
      );

      final BrainTurnSnapshot snapshot = await transport.fetchTurnSnapshot(
        sessionId: 'sess_1',
        turnId: 'turn_1',
      );
      expect(snapshot.assistantText, 'recovered text');
      expect(snapshot.lastEventId, 12);
    });

    test('reports explicit backend_unavailable when server is down', () async {
      await server.close(force: true);
      await expectLater(
        transport.createSession(),
        throwsA(
          isA<BrainTransportException>().having(
            (BrainTransportException e) => e.error.code,
            'error.code',
            'backend_unavailable',
          ),
        ),
      );
    });
  });
}
