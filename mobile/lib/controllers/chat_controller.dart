import 'package:flutter/foundation.dart';

import '../models/chat_models.dart';

/// Bounds governing local chat input and retained history.
@immutable
class ChatConfig {
  const ChatConfig({
    this.maxInputLength = defaultMaxInputLength,
    this.maxHistoryLength = defaultMaxHistoryLength,
  }) : assert(maxInputLength > 0),
       assert(maxHistoryLength > 0);

  static const int defaultMaxInputLength = 500;
  static const int defaultMaxHistoryLength = 20;

  final int maxInputLength;
  final int maxHistoryLength;
}

/// Optional async hook injected in tests to exercise pending/cancel paths.
///
/// The default app leaves this `null` so send actions fail immediately and
/// honestly with [ChatError.modelProviderNotConfigured].
typedef PendingSubmitGate = Future<void> Function(String turnId);

/// Controller managing immutable local [ChatState].
///
/// No network calls, model providers, or fabricated assistant replies exist in
/// this slice.
class ChatController extends ChangeNotifier {
  ChatController({
    this.config = const ChatConfig(),
    DateTime Function()? clock,
    PendingSubmitGate? pendingSubmitGate,
  }) : _clock = clock ?? DateTime.now,
       // Keep the public named parameter without exposing a private name in
       // the constructor signature.
       // ignore: prefer_initializing_formals
       _pendingSubmitGate = pendingSubmitGate,
       _state = ChatState.initial();

  final ChatConfig config;
  final DateTime Function() _clock;
  final PendingSubmitGate? _pendingSubmitGate;

  ChatState _state;
  int _nextMessageSequence = 1;
  int _nextTurnSequence = 1;
  bool _disposed = false;

  ChatState get state => _state;

  /// Validates and submits a local user message.
  ///
  /// Returns `true` if the message was accepted and appended locally, or
  /// `false` if validation rejected the input or a turn is already pending.
  bool submit(String rawText) {
    if (_disposed || _state.isSending) {
      return false;
    }

    final String trimmed = rawText.trim();
    if (trimmed.isEmpty) {
      _updateState(_state.copyWith(inputError: 'Message cannot be empty.'));
      return false;
    }

    if (trimmed.length > config.maxInputLength) {
      _updateState(
        _state.copyWith(
          inputError:
              'Message exceeds the ${config.maxInputLength}-character limit '
              '(${trimmed.length}/${config.maxInputLength}).',
        ),
      );
      return false;
    }

    final PendingSubmitGate? gate = _pendingSubmitGate;
    final String messageId = 'msg_${_nextMessageSequence++}';
    final String turnId = 'turn_${_nextTurnSequence++}';
    final ChatMessage userMessage = ChatMessage(
      id: messageId,
      role: ChatRole.user,
      text: trimmed,
      createdAt: _clock(),
      errorCode: gate == null
          ? ChatError.modelProviderNotConfigured.code
          : null,
    );

    final List<ChatMessage> nextMessages = <ChatMessage>[
      ..._state.messages,
      userMessage,
    ];
    int droppedNow = 0;
    if (nextMessages.length > config.maxHistoryLength) {
      droppedNow = nextMessages.length - config.maxHistoryLength;
      nextMessages.removeRange(0, droppedNow);
    }

    if (gate == null) {
      _updateState(
        _state.copyWith(
          messages: nextMessages,
          connectionStatus: ConnectionStatus.error,
          isSending: false,
          historyTruncated: _state.historyTruncated || droppedNow > 0,
          droppedMessageCount: _state.droppedMessageCount + droppedNow,
          clearActiveTurnId: true,
          lastError: ChatError.modelProviderNotConfigured,
          clearInputError: true,
        ),
      );
      return true;
    }

    _updateState(
      _state.copyWith(
        messages: nextMessages,
        connectionStatus: ConnectionStatus.pending,
        isSending: true,
        historyTruncated: _state.historyTruncated || droppedNow > 0,
        droppedMessageCount: _state.droppedMessageCount + droppedNow,
        activeTurnId: turnId,
        clearLastError: true,
        clearInputError: true,
      ),
    );
    _awaitGateThenFail(turnId, messageId, gate);
    return true;
  }

  List<ChatMessage> _withMessageErrorCode(String messageId, String errorCode) {
    return _state.messages
        .map(
          (ChatMessage msg) =>
              msg.id == messageId ? msg.copyWith(errorCode: errorCode) : msg,
        )
        .toList();
  }

  Future<void> _awaitGateThenFail(
    String turnId,
    String messageId,
    PendingSubmitGate gate,
  ) async {
    try {
      await gate(turnId);
    } catch (_) {
      // Never swallow an error silently: fall through to visible error state
      // below if this turn is still active.
    }

    if (_disposed || !_state.isSending || _state.activeTurnId != turnId) {
      return;
    }

    _updateState(
      _state.copyWith(
        messages: _withMessageErrorCode(
          messageId,
          ChatError.modelProviderNotConfigured.code,
        ),
        connectionStatus: ConnectionStatus.error,
        isSending: false,
        clearActiveTurnId: true,
        lastError: ChatError.modelProviderNotConfigured,
      ),
    );
  }

  /// Cancels the active pending turn if one exists.
  ///
  /// Idempotent: returns `false` when no turn is currently pending.
  bool cancelActiveTurn() {
    if (_disposed || !_state.isSending || _state.activeTurnId == null) {
      return false;
    }

    final List<ChatMessage> updatedMessages = _state.messages.isEmpty
        ? _state.messages
        : _withMessageErrorCode(_state.messages.last.id, 'cancelled');

    _updateState(
      _state.copyWith(
        messages: updatedMessages,
        connectionStatus: ConnectionStatus.cancelled,
        isSending: false,
        clearActiveTurnId: true,
        clearLastError: true,
      ),
    );
    return true;
  }

  /// Clears inline input validation feedback when the user edits the draft.
  void clearInputError() {
    if (_disposed || _state.inputError == null) {
      return;
    }
    _updateState(_state.copyWith(clearInputError: true));
  }

  /// Dismisses the visible error banner while keeping connection state honest.
  void dismissError() {
    if (_disposed || _state.lastError == null) {
      return;
    }
    _updateState(
      _state.copyWith(
        connectionStatus: _state.isSending
            ? ConnectionStatus.pending
            : ConnectionStatus.notConfigured,
        clearLastError: true,
      ),
    );
  }

  /// Clears locally stored messages and resets history truncation metadata.
  void clearHistory() {
    if (_disposed) {
      return;
    }
    _updateState(
      ChatState(
        messages: const <ChatMessage>[],
        connectionStatus: _state.isSending
            ? ConnectionStatus.pending
            : ConnectionStatus.notConfigured,
        isSending: _state.isSending,
        activeTurnId: _state.activeTurnId,
        lastError: _state.lastError,
        inputError: _state.inputError,
      ),
    );
  }

  void _updateState(ChatState nextState) {
    if (_disposed) {
      return;
    }
    _state = nextState;
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}
