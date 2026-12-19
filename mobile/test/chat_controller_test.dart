import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:voice_assistant/controllers/chat_controller.dart';
import 'package:voice_assistant/models/chat_models.dart';

void main() {
  final DateTime fixedTime = DateTime.utc(2026, 12, 19, 12, 0);

  group('ChatController', () {
    test('starts offline with unconfigured status and empty history', () {
      final ChatController controller = ChatController(clock: () => fixedTime);
      addTearDown(controller.dispose);

      expect(controller.state.messages, isEmpty);
      expect(controller.state.connectionStatus, ConnectionStatus.notConfigured);
      expect(controller.state.isSending, isFalse);
      expect(controller.state.historyTruncated, isFalse);
      expect(controller.state.droppedMessageCount, 0);
      expect(controller.state.lastError, isNull);
      expect(controller.state.inputError, isNull);
    });

    test('rejects blank and whitespace-only input', () {
      final ChatController controller = ChatController(clock: () => fixedTime);
      addTearDown(controller.dispose);

      expect(controller.submit(''), isFalse);
      expect(controller.state.inputError, isNotNull);
      expect(controller.state.messages, isEmpty);
      expect(controller.state.lastError, isNull);

      expect(controller.submit('   \n\t  '), isFalse);
      expect(controller.state.inputError, isNotNull);
      expect(controller.state.messages, isEmpty);
      expect(controller.state.lastError, isNull);
    });

    test('rejects oversized input and accepts exact boundary length', () {
      final ChatController controller = ChatController(
        config: const ChatConfig(maxInputLength: 10, maxHistoryLength: 5),
        clock: () => fixedTime,
      );
      addTearDown(controller.dispose);

      expect(controller.submit('12345678901'), isFalse);
      expect(controller.state.inputError, contains('10-character limit'));
      expect(controller.state.messages, isEmpty);

      expect(controller.submit('1234567890'), isTrue);
      expect(controller.state.inputError, isNull);
      expect(controller.state.messages, hasLength(1));
      expect(controller.state.messages.single.text, '1234567890');
    });

    test('appends local user message and shows honest unconfigured error', () {
      final ChatController controller = ChatController(clock: () => fixedTime);
      addTearDown(controller.dispose);

      final bool accepted = controller.submit('  Hello local check  ');

      expect(accepted, isTrue);
      expect(controller.state.messages, hasLength(1));
      final ChatMessage msg = controller.state.messages.single;
      expect(msg.role, ChatRole.user);
      expect(msg.text, 'Hello local check');
      expect(msg.createdAt, fixedTime);
      expect(msg.isLocalOnly, isTrue);
      expect(msg.errorCode, 'auth_not_configured');
      expect(controller.state.connectionStatus, ConnectionStatus.error);
      expect(controller.state.lastError, ChatError.modelProviderNotConfigured);
      expect(
        controller.state.lastError!.message,
        contains('Model provider not configured'),
      );
      expect(() => controller.state.messages.add(msg), throwsUnsupportedError);
    });

    test('blocks duplicate submit while a turn is pending', () async {
      final Completer<void> gate = Completer<void>();
      final ChatController controller = ChatController(
        clock: () => fixedTime,
        pendingSubmitGate: (_) => gate.future,
      );
      addTearDown(controller.dispose);

      expect(controller.submit('First message'), isTrue);
      expect(controller.state.isSending, isTrue);
      expect(controller.state.connectionStatus, ConnectionStatus.pending);
      expect(controller.state.messages.single.errorCode, isNull);

      expect(controller.submit('Duplicate message'), isFalse);
      expect(controller.state.messages, hasLength(1));
      expect(controller.state.messages.single.text, 'First message');

      gate.complete();
      await pumpEventQueue();

      expect(controller.state.isSending, isFalse);
      expect(controller.state.connectionStatus, ConnectionStatus.error);
      expect(controller.state.lastError, ChatError.modelProviderNotConfigured);
      expect(controller.state.messages.single.errorCode, 'auth_not_configured');
    });

    test('cancel stops pending turn and ignores late completion', () async {
      final Completer<void> gate = Completer<void>();
      final ChatController controller = ChatController(
        clock: () => fixedTime,
        pendingSubmitGate: (_) => gate.future,
      );
      addTearDown(controller.dispose);

      expect(controller.cancelActiveTurn(), isFalse);

      expect(controller.submit('Cancel me'), isTrue);
      expect(controller.state.isSending, isTrue);
      expect(controller.state.activeTurnId, isNotNull);

      expect(controller.cancelActiveTurn(), isTrue);
      expect(controller.state.isSending, isFalse);
      expect(controller.state.activeTurnId, isNull);
      expect(controller.state.connectionStatus, ConnectionStatus.cancelled);
      expect(controller.state.lastError, isNull);
      expect(controller.state.messages.single.errorCode, 'cancelled');

      // Cancelling again is idempotent.
      expect(controller.cancelActiveTurn(), isFalse);

      // Late completion must not overwrite cancelled state with an error.
      gate.complete();
      await pumpEventQueue();

      expect(controller.state.connectionStatus, ConnectionStatus.cancelled);
      expect(controller.state.lastError, isNull);
      expect(controller.state.messages.single.errorCode, 'cancelled');
    });

    test('bounds history deterministically by dropping oldest messages', () {
      final ChatController controller = ChatController(
        config: const ChatConfig(maxInputLength: 100, maxHistoryLength: 3),
        clock: () => fixedTime,
      );
      addTearDown(controller.dispose);

      expect(controller.submit('msg 1'), isTrue);
      expect(controller.submit('msg 2'), isTrue);
      expect(controller.submit('msg 3'), isTrue);
      expect(controller.state.historyTruncated, isFalse);
      expect(controller.state.droppedMessageCount, 0);

      expect(controller.submit('msg 4'), isTrue);
      expect(controller.submit('msg 5'), isTrue);

      expect(controller.state.historyTruncated, isTrue);
      expect(controller.state.droppedMessageCount, 2);
      expect(
        controller.state.messages.map((ChatMessage m) => m.text).toList(),
        <String>['msg 3', 'msg 4', 'msg 5'],
      );
    });

    test('clearHistory resets messages and truncation flags honestly', () {
      final ChatController controller = ChatController(
        config: const ChatConfig(maxInputLength: 100, maxHistoryLength: 2),
        clock: () => fixedTime,
      );
      addTearDown(controller.dispose);

      controller.submit('one');
      controller.submit('two');
      controller.submit('three');
      expect(controller.state.historyTruncated, isTrue);

      controller.clearHistory();
      expect(controller.state.messages, isEmpty);
      expect(controller.state.historyTruncated, isFalse);
      expect(controller.state.droppedMessageCount, 0);
      expect(controller.state.connectionStatus, ConnectionStatus.notConfigured);
    });

    test('dismissError clears banner without pretending connected', () {
      final ChatController controller = ChatController(clock: () => fixedTime);
      addTearDown(controller.dispose);

      controller.submit('Hello');
      expect(controller.state.lastError, isNotNull);

      controller.dismissError();
      expect(controller.state.lastError, isNull);
      expect(controller.state.connectionStatus, ConnectionStatus.notConfigured);
    });
  });
}
