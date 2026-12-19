import 'package:flutter_test/flutter_test.dart';
import 'package:voice_assistant/transport/sse_parser.dart';

void main() {
  group('SseParser', () {
    test('parses single-character chunks and split CRLF delimiters', () {
      final SseParser parser = SseParser();
      const String payload =
          ': keepalive\r\n'
          'id: 4\r\n'
          'event: message.delta\r\n'
          'data: {"text":"hi"}\r\n'
          '\r\n'
          'id: 5\n'
          'event: turn.completed\n'
          'data: {"length":2}\n'
          '\n';

      final List<SseFrame> frames = <SseFrame>[];
      for (int i = 0; i < payload.length; i += 1) {
        frames.addAll(parser.addChunk(payload[i]));
      }
      frames.addAll(parser.close());

      expect(frames, hasLength(2));
      expect(frames[0].id, '4');
      expect(frames[0].event, 'message.delta');
      expect(frames[0].data, '{"text":"hi"}');
      expect(frames[1].id, '5');
      expect(frames[1].event, 'turn.completed');
      expect(frames[1].data, '{"length":2}');
    });

    test('joins multi-line data fields and ignores trailing space rule', () {
      final SseParser parser = SseParser();
      final List<SseFrame> frames = parser.addChunk(
        'id: 9\n'
        'event: custom\n'
        'data: line 1\n'
        'data:  line 2\n'
        '\n',
      );
      expect(frames, hasLength(1));
      expect(frames.single.data, 'line 1\n line 2');
    });

    test('flushes trailing frame on close without blank line', () {
      final SseParser parser = SseParser();
      expect(parser.addChunk('id: 1\ndata: {"ok":true}'), isEmpty);
      final List<SseFrame> flushed = parser.close();
      expect(flushed, hasLength(1));
      expect(flushed.single.id, '1');
      expect(flushed.single.data, '{"ok":true}');
    });

    test('rejects oversized buffered SSE event', () {
      final SseParser parser = SseParser(maxBufferBytes: 16);
      expect(
        () => parser.addChunk('data: 12345678901234567890\n\n'),
        throwsFormatException,
      );
    });
  });
}
