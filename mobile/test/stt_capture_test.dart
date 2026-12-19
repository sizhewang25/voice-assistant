import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:voice_assistant/screens/chat_screen.dart';
import 'package:voice_assistant/transport/audio_capture_service.dart';
import 'package:voice_assistant/transport/chat_transport.dart';

class _FakeAudioCapture implements AudioCaptureService {
  int starts = 0;
  int stops = 0;
  int cancels = 0;
  Uint8List bytesToReturn = Uint8List.fromList(<int>[1, 2, 3, 4]);
  Object? startError;
  Completer<void>? startGate;

  @override
  Future<void> startRecording() async {
    starts += 1;
    if (startGate != null) {
      await startGate!.future;
    }
    if (startError != null) {
      throw startError!;
    }
  }

  @override
  Future<Uint8List> stopRecording() async {
    stops += 1;
    return bytesToReturn;
  }

  @override
  Future<void> cancelRecording() async {
    cancels += 1;
  }
}

class _FakeSttTransport implements SttTransport {
  _FakeSttTransport({this.result});

  final SttTranscriptionResult? result;
  int calls = 0;

  @override
  Future<SttTranscriptionResult> transcribeAudio({
    required Uint8List audioBytes,
    String contentType = 'audio/wav',
    String? language,
    SttCancelToken? cancelToken,
  }) async {
    calls += 1;
    return result!;
  }
}

void main() {
  testWidgets(
    'Mic flow records, transcribes into editable input without auto-send',
    (WidgetTester tester) async {
      final _FakeAudioCapture capture = _FakeAudioCapture();
      final _FakeSttTransport stt = _FakeSttTransport(
        result: const SttTranscriptionResult(
          text: 'Check Boston weather',
          language: 'en',
          durationMs: 250,
        ),
      );

      await tester.pumpWidget(
        MaterialApp(
          home: ChatScreen(audioCaptureService: capture, sttTransport: stt),
        ),
      );

      expect(find.text('Mic'), findsOneWidget);
      await tester.tap(find.byKey(const Key('voice_record_button')));
      await tester.pumpAndSettle();

      expect(capture.starts, 1);
      expect(find.text('Stop'), findsOneWidget);
      expect(find.textContaining('Recording...'), findsOneWidget);

      await tester.tap(find.byKey(const Key('voice_record_button')));
      await tester.pumpAndSettle();

      expect(capture.stops, 1);
      expect(stt.calls, 1);
      expect(find.text('Check Boston weather'), findsOneWidget);
      expect(find.byKey(const Key('voice_status_text')), findsOneWidget);
      // Editable in TextField, never auto-sent as a message bubble.
      expect(find.byKey(const Key('empty_conversation')), findsOneWidget);
    },
  );

  testWidgets('Mic permission denial shows honest inline error', (
    WidgetTester tester,
  ) async {
    final _FakeAudioCapture capture = _FakeAudioCapture()
      ..startError = const AudioCaptureException(
        'permission_denied',
        'Microphone permission was denied.',
      );
    final _FakeSttTransport stt = _FakeSttTransport(
      result: const SttTranscriptionResult(text: 'unused'),
    );

    await tester.pumpWidget(
      MaterialApp(
        home: ChatScreen(audioCaptureService: capture, sttTransport: stt),
      ),
    );

    await tester.tap(find.byKey(const Key('voice_record_button')));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('voice_error_text')), findsOneWidget);
    expect(find.textContaining('permission_denied'), findsOneWidget);
    expect(stt.calls, 0);
  });

  testWidgets(
    'Empty transcript surfaces honest error without modifying input',
    (WidgetTester tester) async {
      final _FakeAudioCapture capture = _FakeAudioCapture();
      final _FakeSttTransport stt = _FakeSttTransport(
        result: const SttTranscriptionResult(text: '   '),
      );

      await tester.pumpWidget(
        MaterialApp(
          home: ChatScreen(audioCaptureService: capture, sttTransport: stt),
        ),
      );

      await tester.tap(find.byKey(const Key('voice_record_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('voice_record_button')));
      await tester.pumpAndSettle();

      expect(find.textContaining('No speech detected'), findsOneWidget);
      expect(find.byKey(const Key('empty_conversation')), findsOneWidget);
    },
  );

  testWidgets('Disposing while startRecording is pending cancels leaked mic', (
    WidgetTester tester,
  ) async {
    final Completer<void> gate = Completer<void>();
    final _FakeAudioCapture capture = _FakeAudioCapture()..startGate = gate;
    final _FakeSttTransport stt = _FakeSttTransport(
      result: const SttTranscriptionResult(text: 'unused'),
    );

    await tester.pumpWidget(
      MaterialApp(
        home: ChatScreen(audioCaptureService: capture, sttTransport: stt),
      ),
    );

    await tester.tap(find.byKey(const Key('voice_record_button')));
    await tester.pump();
    // Dispose while startRecording is still in flight.
    await tester.pumpWidget(const MaterialApp(home: SizedBox.shrink()));
    expect(capture.cancels, 1);

    gate.complete();
    await tester.pumpAndSettle();
    // Guarded post-await cancel ensures mic is never left open.
    expect(capture.cancels, 2);
  });
}
