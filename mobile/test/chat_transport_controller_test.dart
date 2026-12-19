import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:voice_assistant/controllers/chat_controller.dart';
import 'package:voice_assistant/models/chat_models.dart';
import 'package:voice_assistant/transport/chat_transport.dart';

/// Deterministic injected transport fixture strictly for unit testing.
/// Outputs produced by this fixture are test doubles, not real chat replies.
class _FakeTestTransport implements ChatTransport {
  _FakeTestTransport({
    required this.streamFactory,
    this.createSessionHandler,
    this.snapshotHandler,
  });

  final Stream<BrainTurnEvent> Function(
    String sessionId,
    String turnId,
    int lastEventId,
  )
  streamFactory;
  final Future<BrainSession> Function()? createSessionHandler;
  final Future<BrainTurnSnapshot> Function(String sid, String tid)?
  snapshotHandler;

  final List<int> requestedCursors = <int>[];
  final List<String> cancelledTurnIds = <String>[];

  @override
  Future<BrainSession> createSession() {
    if (createSessionHandler != null) {
      return createSessionHandler!();
    }
    return Future<BrainSession>.value(
      const BrainSession(
        sessionId: 'sess_test',
        lastEventId: 0,
        providerConfigured: true,
      ),
    );
  }

  @override
  Future<BrainTurnReceipt> submitTurn({
    required String sessionId,
    required String turnId,
    required String text,
  }) {
    return Future<BrainTurnReceipt>.value(
      BrainTurnReceipt(
        sessionId: sessionId,
        turnId: turnId,
        status: 'running',
        firstAvailableEventId: 1,
        lastEventId: 1,
      ),
    );
  }

  @override
  Stream<BrainTurnEvent> streamTurnEvents({
    required String sessionId,
    required String turnId,
    required int lastEventId,
  }) {
    requestedCursors.add(lastEventId);
    return streamFactory(sessionId, turnId, lastEventId);
  }

  @override
  Future<BrainTurnSnapshot> cancelTurn({
    required String sessionId,
    required String turnId,
  }) {
    cancelledTurnIds.add(turnId);
    return Future<BrainTurnSnapshot>.value(
      BrainTurnSnapshot(
        sessionId: sessionId,
        turnId: turnId,
        status: 'cancelled',
        userText: '',
        assistantText: '',
        committed: false,
        lastEventId: 0,
      ),
    );
  }

  @override
  Future<BrainTurnSnapshot> fetchTurnSnapshot({
    required String sessionId,
    required String turnId,
  }) {
    return snapshotHandler!(sessionId, turnId);
  }

  @override
  void close() {}
}

BrainTurnEvent _ev(int id, String type, [Map<String, dynamic>? data]) {
  return BrainTurnEvent(
    sessionId: 'sess_test',
    turnId: 'turn_1',
    eventId: id,
    type: type,
    data: data ?? const <String, dynamic>{},
  );
}

void main() {
  group('ChatController with injected test transport', () {
    test(
      'appends incremental deltas and deduplicates repeated event_id',
      () async {
        final _FakeTestTransport transport = _FakeTestTransport(
          streamFactory: (_, _, _) =>
              Stream<BrainTurnEvent>.fromIterable(<BrainTurnEvent>[
                _ev(1, 'turn.started'),
                _ev(2, 'message.delta', <String, dynamic>{'text': 'Hel'}),
                _ev(2, 'message.delta', <String, dynamic>{'text': 'DUPLICATE'}),
                _ev(1, 'turn.started'),
                _ev(3, 'message.delta', <String, dynamic>{'text': 'lo'}),
                _ev(4, 'turn.completed', <String, dynamic>{'length': 5}),
                _ev(4, 'turn.completed', <String, dynamic>{'length': 5}),
              ]),
        );
        final ChatController controller = ChatController(
          config: const ChatConfig(
            baseReconnectDelay: Duration.zero,
            maxReconnectDelay: Duration.zero,
          ),
          transport: transport,
        );
        addTearDown(controller.dispose);

        expect(controller.submit('ping'), isTrue);
        await pumpEventQueue();

        expect(controller.state.connectionStatus, ConnectionStatus.connected);
        expect(controller.state.isSending, isFalse);
        expect(controller.state.lastEventId, 4);
        expect(controller.state.messages, hasLength(2));
        expect(controller.state.messages[0].role, ChatRole.user);
        expect(controller.state.messages[0].isLocalOnly, isFalse);
        expect(controller.state.messages[1].role, ChatRole.assistant);
        expect(controller.state.messages[1].text, 'Hello');
        expect(controller.state.messages[1].isStreaming, isFalse);
      },
    );

    test(
      'reconnects with bounded backoff and fails offline honestly',
      () async {
        int streamCalls = 0;
        final _FakeTestTransport transport = _FakeTestTransport(
          streamFactory: (_, _, _) {
            streamCalls += 1;
            final StreamController<BrainTurnEvent> sc =
                StreamController<BrainTurnEvent>();
            if (streamCalls == 1) {
              sc.add(_ev(1, 'turn.started'));
              sc.add(
                _ev(2, 'message.delta', <String, dynamic>{'text': 'part'}),
              );
            }
            sc.addError(
              const BrainTransportException(
                ChatError(
                  code: 'backend_unavailable',
                  message: 'Connection dropped.',
                  retryable: true,
                ),
              ),
            );
            unawaited(sc.close());
            return sc.stream;
          },
        );

        final ChatController controller = ChatController(
          config: const ChatConfig(
            maxReconnectAttempts: 2,
            baseReconnectDelay: Duration.zero,
            maxReconnectDelay: Duration.zero,
          ),
          transport: transport,
        );
        addTearDown(controller.dispose);

        expect(controller.submit('hello'), isTrue);
        await pumpEventQueue();

        expect(streamCalls, 3); // initial + 2 retries
        expect(transport.requestedCursors, <int>[0, 2, 2]);
        expect(controller.state.connectionStatus, ConnectionStatus.offline);
        expect(controller.state.isSending, isFalse);
        expect(controller.state.lastError, isNotNull);
        expect(
          controller.state.lastError!.message,
          contains('Reconnect failed after 2 attempts'),
        );
      },
    );

    test('resyncs from snapshot when replay_window_expired occurs', () async {
      final _FakeTestTransport transport = _FakeTestTransport(
        streamFactory: (_, _, _) {
          final StreamController<BrainTurnEvent> sc =
              StreamController<BrainTurnEvent>();
          sc.addError(
            const BrainTransportException(
              ChatError(
                code: 'replay_window_expired',
                message: 'Replay expired.',
                retryable: false,
              ),
              statusCode: 410,
            ),
          );
          unawaited(sc.close());
          return sc.stream;
        },
        snapshotHandler: (String sid, String tid) async => BrainTurnSnapshot(
          sessionId: sid,
          turnId: tid,
          status: 'completed',
          userText: 'hello',
          assistantText: 'snapshot recovered',
          committed: true,
          lastEventId: 15,
        ),
      );

      final ChatController controller = ChatController(transport: transport);
      addTearDown(controller.dispose);

      expect(controller.submit('hello'), isTrue);
      await pumpEventQueue();

      expect(controller.state.connectionStatus, ConnectionStatus.connected);
      expect(controller.state.lastEventId, 15);
      expect(controller.state.messages[1].text, 'snapshot recovered');
      expect(controller.state.messages[1].isStreaming, isFalse);
    });

    test('cancel isolates late deltas, completions, and errors', () async {
      final StreamController<BrainTurnEvent> sc =
          StreamController<BrainTurnEvent>.broadcast();
      final _FakeTestTransport transport = _FakeTestTransport(
        streamFactory: (_, _, _) => sc.stream,
      );
      final ChatController controller = ChatController(transport: transport);
      addTearDown(controller.dispose);
      addTearDown(sc.close);

      expect(controller.submit('stop'), isTrue);
      await pumpEventQueue();

      sc.add(_ev(1, 'turn.started'));
      sc.add(_ev(2, 'message.delta', <String, dynamic>{'text': 'partial'}));
      await pumpEventQueue();

      expect(controller.cancelActiveTurn(), isTrue);
      expect(controller.state.connectionStatus, ConnectionStatus.cancelled);
      expect(transport.cancelledTurnIds, <String>['turn_1']);

      // Late events arriving after cancel must not mutate state.
      sc.add(_ev(3, 'message.delta', <String, dynamic>{'text': 'LATE'}));
      sc.add(_ev(4, 'turn.completed', <String, dynamic>{'length': 11}));
      await pumpEventQueue();

      expect(controller.state.connectionStatus, ConnectionStatus.cancelled);
      expect(controller.state.messages[1].text, 'partial');
      expect(controller.state.messages[1].errorCode, 'cancelled');
      expect(controller.state.messages[1].isStreaming, isFalse);
      expect(controller.state.lastError, isNull);
    });

    test('surfaces offline state honestly when createSession fails', () async {
      final _FakeTestTransport transport = _FakeTestTransport(
        createSessionHandler: () async {
          throw const BrainTransportException(
            ChatError(
              code: 'backend_unavailable',
              message: 'Local brain server is unavailable.',
              retryable: true,
            ),
          );
        },
        streamFactory: (_, _, _) => const Stream<BrainTurnEvent>.empty(),
      );

      final ChatController controller = ChatController(transport: transport);
      addTearDown(controller.dispose);

      expect(controller.submit('hello'), isTrue);
      await pumpEventQueue();

      expect(controller.state.connectionStatus, ConnectionStatus.offline);
      expect(controller.state.isSending, isFalse);
      expect(controller.state.lastError?.code, 'backend_unavailable');
      expect(controller.state.messages.single.errorCode, 'backend_unavailable');
    });
  });
}
