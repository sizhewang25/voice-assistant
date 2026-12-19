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
    this.submitTurnHandler,
    this.cancelTurnHandler,
    this.snapshotHandler,
  });

  final Stream<BrainTurnEvent> Function(
    String sessionId,
    String turnId,
    int lastEventId,
  )
  streamFactory;
  final Future<BrainSession> Function()? createSessionHandler;
  final Future<BrainTurnReceipt> Function(String sid, String tid, String text)?
  submitTurnHandler;
  final Future<BrainTurnSnapshot> Function(String sid, String tid)?
  cancelTurnHandler;
  final Future<BrainTurnSnapshot> Function(String sid, String tid)?
  snapshotHandler;

  final List<int> requestedCursors = <int>[];
  final List<String> submittedTurnIds = <String>[];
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
    submittedTurnIds.add(turnId);
    if (submitTurnHandler != null) {
      return submitTurnHandler!(sessionId, turnId, text);
    }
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
    if (cancelTurnHandler != null) {
      return cancelTurnHandler!(sessionId, turnId);
    }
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

    test('waits for delayed cancel ack, isolates late events, and confirms cancelled', () async {
      final StreamController<BrainTurnEvent> sc =
          StreamController<BrainTurnEvent>.broadcast();
      final Completer<BrainTurnSnapshot> cancelAck =
          Completer<BrainTurnSnapshot>();
      final _FakeTestTransport transport = _FakeTestTransport(
        streamFactory: (_, _, _) => sc.stream,
        cancelTurnHandler: (_, _) => cancelAck.future,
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
      expect(controller.state.connectionStatus, ConnectionStatus.cancelling);
      expect(controller.state.isSending, isTrue);
      expect(controller.state.isCancelling, isTrue);
      expect(controller.state.messages[1].isStreaming, isFalse);
      expect(controller.state.messages[1].errorCode, isNull);
      expect(controller.submit('blocked while cancelling'), isFalse);
      expect(controller.cancelActiveTurn(), isFalse);
      expect(transport.cancelledTurnIds, <String>['turn_1']);

      // Late events arriving before cancel ack must be isolated.
      sc.add(_ev(3, 'message.delta', <String, dynamic>{'text': 'LATE'}));
      sc.add(_ev(4, 'turn.completed', <String, dynamic>{'length': 11}));
      await pumpEventQueue();

      expect(controller.state.connectionStatus, ConnectionStatus.cancelling);
      expect(controller.state.messages[1].text, 'partial');

      cancelAck.complete(
        const BrainTurnSnapshot(
          sessionId: 'sess_test',
          turnId: 'turn_1',
          status: 'cancelled',
          userText: 'stop',
          assistantText: 'partial',
          committed: false,
          lastEventId: 3,
        ),
      );
      await pumpEventQueue();

      expect(controller.state.connectionStatus, ConnectionStatus.cancelled);
      expect(controller.state.isSending, isFalse);
      expect(controller.state.isCancelling, isFalse);
      expect(controller.state.messages[1].text, 'partial');
      expect(controller.state.messages[1].errorCode, 'cancelled');
      expect(controller.state.messages[1].isStreaming, isFalse);
      expect(controller.state.lastError, isNull);
    });

    test(
      'surfaces cancellation_unknown on failed cancel and allows retry',
      () async {
        int cancelAttempts = 0;
        final StreamController<BrainTurnEvent> sc =
            StreamController<BrainTurnEvent>.broadcast();
        final _FakeTestTransport transport = _FakeTestTransport(
          streamFactory: (_, _, _) => sc.stream,
          cancelTurnHandler: (String sid, String tid) async {
            cancelAttempts += 1;
            if (cancelAttempts == 1) {
              throw const BrainTransportException(
                ChatError(
                  code: 'backend_unavailable',
                  message: 'Local brain server is unavailable.',
                  retryable: true,
                ),
              );
            }
            return BrainTurnSnapshot(
              sessionId: sid,
              turnId: tid,
              status: 'cancelled',
              userText: 'stop',
              assistantText: 'partial',
              committed: false,
              lastEventId: 3,
            );
          },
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
        await pumpEventQueue();

        expect(controller.state.connectionStatus, ConnectionStatus.offline);
        expect(controller.state.isSending, isTrue);
        expect(controller.state.isCancelling, isFalse);
        expect(controller.state.lastError?.code, 'cancellation_unknown');
        expect(controller.state.lastError?.retryable, isTrue);
        expect(controller.state.messages[1].errorCode, isNull);
        expect(controller.submit('blocked while unconfirmed'), isFalse);

        // Retry cancel succeeds and transitions honestly to cancelled.
        expect(controller.cancelActiveTurn(), isTrue);
        await pumpEventQueue();
        expect(cancelAttempts, 2);
        expect(controller.state.connectionStatus, ConnectionStatus.cancelled);
        expect(controller.state.isSending, isFalse);
        expect(controller.state.lastError, isNull);
      },
    );

    test(
      'reconciles completed-before-cancel race honestly from snapshot',
      () async {
        final StreamController<BrainTurnEvent> sc =
            StreamController<BrainTurnEvent>.broadcast();
        final _FakeTestTransport transport = _FakeTestTransport(
          streamFactory: (_, _, _) => sc.stream,
          cancelTurnHandler: (String sid, String tid) async =>
              BrainTurnSnapshot(
                sessionId: sid,
                turnId: tid,
                status: 'completed',
                userText: 'stop',
                assistantText: 'full completed output',
                committed: true,
                lastEventId: 5,
              ),
        );
        final ChatController controller = ChatController(transport: transport);
        addTearDown(controller.dispose);
        addTearDown(sc.close);

        expect(controller.submit('stop'), isTrue);
        await pumpEventQueue();
        sc.add(_ev(1, 'turn.started'));
        sc.add(_ev(2, 'message.delta', <String, dynamic>{'text': 'full '}));
        await pumpEventQueue();

        expect(controller.cancelActiveTurn(), isTrue);
        await pumpEventQueue();

        expect(controller.state.connectionStatus, ConnectionStatus.connected);
        expect(controller.state.isSending, isFalse);
        expect(controller.state.isCancelling, isFalse);
        expect(controller.state.lastEventId, 5);
        expect(controller.state.lastError, isNull);
        expect(controller.state.messages[0].errorCode, isNull);
        expect(controller.state.messages[1].text, 'full completed output');
        expect(controller.state.messages[1].errorCode, isNull);
        expect(controller.state.messages[1].isStreaming, isFalse);
      },
    );

    test(
      'cancel before createSession completes never calls submitTurn',
      () async {
        final Completer<BrainSession> sessionGate = Completer<BrainSession>();
        final _FakeTestTransport transport = _FakeTestTransport(
          createSessionHandler: () => sessionGate.future,
          streamFactory: (_, _, _) => const Stream<BrainTurnEvent>.empty(),
        );
        final ChatController controller = ChatController(transport: transport);
        addTearDown(controller.dispose);

        expect(controller.submit('hello'), isTrue);
        expect(controller.cancelActiveTurn(), isTrue);
        expect(controller.state.connectionStatus, ConnectionStatus.cancelled);
        expect(controller.state.isSending, isFalse);

        sessionGate.complete(
          const BrainSession(
            sessionId: 'sess_late',
            lastEventId: 0,
            providerConfigured: true,
          ),
        );
        await pumpEventQueue();

        expect(transport.submittedTurnIds, isEmpty);
        expect(transport.cancelledTurnIds, isEmpty);
        expect(controller.state.connectionStatus, ConnectionStatus.cancelled);
      },
    );

    test(
      'cancel while submitTurn is in flight waits to reconcile and skips SSE',
      () async {
        final Completer<BrainTurnReceipt> submitGate =
            Completer<BrainTurnReceipt>();
        final _FakeTestTransport transport = _FakeTestTransport(
          submitTurnHandler: (_, _, _) => submitGate.future,
          streamFactory: (_, _, _) => const Stream<BrainTurnEvent>.empty(),
          cancelTurnHandler: (String sid, String tid) async =>
              BrainTurnSnapshot(
                sessionId: sid,
                turnId: tid,
                status: 'cancelled',
                userText: 'race',
                assistantText: '',
                committed: false,
                lastEventId: 2,
              ),
        );
        final ChatController controller = ChatController(transport: transport);
        addTearDown(controller.dispose);

        expect(controller.submit('race'), isTrue);
        await pumpEventQueue();

        expect(controller.cancelActiveTurn(), isTrue);
        expect(controller.state.connectionStatus, ConnectionStatus.cancelling);
        expect(controller.state.isSending, isTrue);
        // Must not fire premature cancel before submitTurn settles.
        expect(transport.cancelledTurnIds, isEmpty);

        submitGate.complete(
          const BrainTurnReceipt(
            sessionId: 'sess_test',
            turnId: 'turn_1',
            status: 'running',
            firstAvailableEventId: 1,
            lastEventId: 1,
          ),
        );
        await pumpEventQueue();

        expect(transport.requestedCursors, isEmpty);
        expect(transport.cancelledTurnIds, <String>['turn_1']);
        expect(controller.state.connectionStatus, ConnectionStatus.cancelled);
        expect(controller.state.isSending, isFalse);
        expect(controller.state.isCancelling, isFalse);
      },
    );

    test('reconciles error-before-cancel race honestly', () async {
      final StreamController<BrainTurnEvent> sc =
          StreamController<BrainTurnEvent>.broadcast();
      final _FakeTestTransport transport = _FakeTestTransport(
        streamFactory: (_, _, _) => sc.stream,
        cancelTurnHandler: (String sid, String tid) async => BrainTurnSnapshot(
          sessionId: sid,
          turnId: tid,
          status: 'error',
          userText: 'stop',
          assistantText: 'partial',
          committed: false,
          lastEventId: 3,
          error: const ChatError(
            code: 'provider_unavailable',
            message: 'Upstream model stream timed out.',
            retryable: true,
          ),
        ),
      );
      final ChatController controller = ChatController(transport: transport);
      addTearDown(controller.dispose);
      addTearDown(sc.close);

      expect(controller.submit('stop'), isTrue);
      await pumpEventQueue();
      sc.add(_ev(1, 'turn.started'));
      await pumpEventQueue();

      expect(controller.cancelActiveTurn(), isTrue);
      await pumpEventQueue();

      expect(controller.state.connectionStatus, ConnectionStatus.error);
      expect(controller.state.isSending, isFalse);
      expect(controller.state.lastError?.code, 'provider_unavailable');
      expect(controller.state.messages[1].errorCode, 'provider_unavailable');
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
