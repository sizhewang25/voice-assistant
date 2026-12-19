import 'dart:async';
import 'dart:math';

import 'package:flutter/foundation.dart';

import '../models/chat_models.dart';
import '../transport/chat_transport.dart';

/// Bounds governing chat input, retained history, and stream reconnect retries.
@immutable
class ChatConfig {
  const ChatConfig({
    this.maxInputLength = defaultMaxInputLength,
    this.maxHistoryLength = defaultMaxHistoryLength,
    this.maxReconnectAttempts = defaultMaxReconnectAttempts,
    this.baseReconnectDelay = defaultBaseReconnectDelay,
    this.maxReconnectDelay = defaultMaxReconnectDelay,
  }) : assert(maxInputLength > 0),
       assert(maxHistoryLength > 0),
       assert(maxReconnectAttempts >= 0);

  static const int defaultMaxInputLength = 500;
  static const int defaultMaxHistoryLength = 20;
  static const int defaultMaxReconnectAttempts = 3;
  static const Duration defaultBaseReconnectDelay = Duration(milliseconds: 250);
  static const Duration defaultMaxReconnectDelay = Duration(seconds: 2);

  final int maxInputLength;
  final int maxHistoryLength;
  final int maxReconnectAttempts;
  final Duration baseReconnectDelay;
  final Duration maxReconnectDelay;
}

/// Optional async hook injected in tests to exercise pending/cancel paths.
///
/// The default offline controller leaves this `null` so send actions fail
/// immediately and honestly with [ChatError.modelProviderNotConfigured].
typedef PendingSubmitGate = Future<void> Function(String turnId);

/// Controller managing immutable [ChatState] for both offline mode and real
/// loopback brain server transport.
class ChatController extends ChangeNotifier {
  ChatController({
    this.config = const ChatConfig(),
    DateTime Function()? clock,
    PendingSubmitGate? pendingSubmitGate,
    ChatTransport? transport,
    this.ownsTransport = false,
  }) : _clock = clock ?? DateTime.now,
       // Keep public named parameters without exposing private names.
       // ignore: prefer_initializing_formals
       _pendingSubmitGate = pendingSubmitGate,
       // ignore: prefer_initializing_formals
       _transport = transport,
       _state = ChatState.initial();

  final ChatConfig config;
  final DateTime Function() _clock;
  final PendingSubmitGate? _pendingSubmitGate;
  final ChatTransport? _transport;
  final bool ownsTransport;

  ChatState _state;
  int _nextMessageSequence = 1;
  int _nextTurnSequence = 1;
  int _turnGeneration = 0;
  bool _cancelRequested = false;
  bool _disposed = false;
  String? _sessionId;
  int _lastEventId = 0;
  String? _activeUserMessageId;
  String? _activeAssistantMessageId;
  StreamSubscription<BrainTurnEvent>? _activeSubscription;
  Timer? _reconnectTimer;
  Completer<void>? _reconnectWaiter;

  ChatState get state => _state;

  bool get hasTransport => _transport != null;

  /// Validates and submits a user message.
  ///
  /// Returns `true` if the message was accepted into local state, or `false`
  /// if validation rejected the input or a turn is already active.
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

    final ChatTransport? transport = _transport;
    final PendingSubmitGate? gate = _pendingSubmitGate;
    final String messageId = 'msg_${_nextMessageSequence++}';
    final String turnId = 'turn_${_nextTurnSequence++}';
    final bool isLocalOnly = transport == null;

    final ChatMessage userMessage = ChatMessage(
      id: messageId,
      role: ChatRole.user,
      text: trimmed,
      createdAt: _clock(),
      isLocalOnly: isLocalOnly,
      errorCode: (transport == null && gate == null)
          ? ChatError.modelProviderNotConfigured.code
          : null,
    );

    final _HistoryUpdate history = _appendMessage(_state.messages, userMessage);

    if (transport != null) {
      final int generation = ++_turnGeneration;
      _cancelRequested = false;
      _activeUserMessageId = messageId;
      _activeAssistantMessageId = null;

      _updateState(
        _state.copyWith(
          messages: history.messages,
          connectionStatus: ConnectionStatus.connecting,
          isSending: true,
          historyTruncated: _state.historyTruncated || history.droppedCount > 0,
          droppedMessageCount:
              _state.droppedMessageCount + history.droppedCount,
          activeTurnId: turnId,
          reconnectAttempt: 0,
          clearLastError: true,
          clearInputError: true,
        ),
      );
      unawaited(
        _runTransportTurn(
          transport: transport,
          generation: generation,
          turnId: turnId,
          userMessageId: messageId,
          text: trimmed,
        ),
      );
      return true;
    }

    if (gate == null) {
      _updateState(
        _state.copyWith(
          messages: history.messages,
          connectionStatus: ConnectionStatus.error,
          isSending: false,
          historyTruncated: _state.historyTruncated || history.droppedCount > 0,
          droppedMessageCount:
              _state.droppedMessageCount + history.droppedCount,
          clearActiveTurnId: true,
          lastError: ChatError.modelProviderNotConfigured,
          clearInputError: true,
        ),
      );
      return true;
    }

    _updateState(
      _state.copyWith(
        messages: history.messages,
        connectionStatus: ConnectionStatus.pending,
        isSending: true,
        historyTruncated: _state.historyTruncated || history.droppedCount > 0,
        droppedMessageCount: _state.droppedMessageCount + history.droppedCount,
        activeTurnId: turnId,
        clearLastError: true,
        clearInputError: true,
      ),
    );
    unawaited(_awaitGateThenFail(turnId, messageId, gate));
    return true;
  }

  bool _isStaleTurn(int generation, String turnId) {
    return _disposed ||
        _cancelRequested ||
        _turnGeneration != generation ||
        !_state.isSending ||
        _state.activeTurnId != turnId;
  }

  _HistoryUpdate _appendMessage(
    List<ChatMessage> current,
    ChatMessage message,
  ) {
    final List<ChatMessage> next = <ChatMessage>[...current, message];
    int droppedNow = 0;
    if (next.length > config.maxHistoryLength) {
      droppedNow = next.length - config.maxHistoryLength;
      next.removeRange(0, droppedNow);
    }
    return _HistoryUpdate(next, droppedNow);
  }

  List<ChatMessage> _withMessageErrorCode(
    List<ChatMessage> messages,
    String? messageId,
    String errorCode, {
    bool stopStreaming = false,
  }) {
    if (messageId == null) {
      return messages;
    }
    return messages
        .map(
          (ChatMessage msg) => msg.id == messageId
              ? msg.copyWith(
                  errorCode: errorCode,
                  isStreaming: stopStreaming ? false : msg.isStreaming,
                )
              : msg,
        )
        .toList();
  }

  void _upsertAssistantText(String text, {required bool isStreaming}) {
    final String? existingId = _activeAssistantMessageId;
    if (existingId != null) {
      final int idx = _state.messages.indexWhere(
        (ChatMessage msg) => msg.id == existingId,
      );
      if (idx != -1) {
        final List<ChatMessage> next = List<ChatMessage>.of(_state.messages);
        next[idx] = next[idx].copyWith(text: text, isStreaming: isStreaming);
        _updateState(_state.copyWith(messages: next));
        return;
      }
    }

    final String assistantId = 'msg_${_nextMessageSequence++}';
    _activeAssistantMessageId = assistantId;
    final ChatMessage assistantMsg = ChatMessage(
      id: assistantId,
      role: ChatRole.assistant,
      text: text,
      createdAt: _clock(),
      isLocalOnly: false,
      isStreaming: isStreaming,
    );
    final _HistoryUpdate history = _appendMessage(
      _state.messages,
      assistantMsg,
    );
    _updateState(
      _state.copyWith(
        messages: history.messages,
        historyTruncated: _state.historyTruncated || history.droppedCount > 0,
        droppedMessageCount: _state.droppedMessageCount + history.droppedCount,
      ),
    );
  }

  void _appendAssistantDelta(String delta) {
    if (delta.isEmpty) {
      return;
    }
    final String? existingId = _activeAssistantMessageId;
    if (existingId != null) {
      final int idx = _state.messages.indexWhere(
        (ChatMessage msg) => msg.id == existingId,
      );
      if (idx != -1) {
        final ChatMessage current = _state.messages[idx];
        _upsertAssistantText('${current.text}$delta', isStreaming: true);
        return;
      }
    }
    _upsertAssistantText(delta, isStreaming: true);
  }

  Future<void> _runTransportTurn({
    required ChatTransport transport,
    required int generation,
    required String turnId,
    required String userMessageId,
    required String text,
  }) async {
    try {
      String? sessionId = _sessionId;
      if (sessionId == null) {
        final BrainSession session = await transport.createSession();
        if (_isStaleTurn(generation, turnId)) {
          return;
        }
        sessionId = session.sessionId;
        _sessionId = sessionId;
        _lastEventId = max(_lastEventId, session.lastEventId);
        _updateState(
          _state.copyWith(
            sessionId: sessionId,
            lastEventId: _lastEventId,
            connectionStatus: ConnectionStatus.connected,
          ),
        );
      }

      final BrainTurnReceipt receipt = await transport.submitTurn(
        sessionId: sessionId,
        turnId: turnId,
        text: text,
      );
      if (_isStaleTurn(generation, turnId)) {
        return;
      }

      if (receipt.error != null) {
        _lastEventId = max(_lastEventId, receipt.lastEventId);
        _finishWithError(receipt.error!, userMessageId: userMessageId);
        return;
      }

      await _consumeTurnStreamWithReconnect(
        transport: transport,
        generation: generation,
        sessionId: sessionId,
        turnId: turnId,
        userMessageId: userMessageId,
      );
    } on BrainTransportException catch (error) {
      if (_isStaleTurn(generation, turnId)) {
        return;
      }
      _finishWithError(error.error, userMessageId: userMessageId);
    } catch (_) {
      if (_isStaleTurn(generation, turnId)) {
        return;
      }
      _finishWithError(
        const ChatError(
          code: 'internal_error',
          message: 'Unexpected client error while sending message.',
          retryable: false,
        ),
        userMessageId: userMessageId,
      );
    }
  }

  Future<void> _consumeTurnStreamWithReconnect({
    required ChatTransport transport,
    required int generation,
    required String sessionId,
    required String turnId,
    required String userMessageId,
  }) async {
    int attempt = 0;

    while (!_isStaleTurn(generation, turnId)) {
      bool sawTerminal = false;
      Object? streamError;
      final Completer<void> done = Completer<void>();

      Stream<BrainTurnEvent>? stream;
      try {
        stream = transport.streamTurnEvents(
          sessionId: sessionId,
          turnId: turnId,
          lastEventId: _lastEventId,
        );
      } catch (error) {
        streamError = error;
        if (!done.isCompleted) {
          done.complete();
        }
      }

      if (streamError == null && stream != null) {
        _activeSubscription = stream.listen(
          (BrainTurnEvent event) {
            if (_isStaleTurn(generation, turnId)) {
              return;
            }
            if (event.eventId <= _lastEventId) {
              return;
            }
            _lastEventId = event.eventId;

            switch (event.type) {
              case 'turn.started':
                _updateState(
                  _state.copyWith(
                    connectionStatus: ConnectionStatus.streaming,
                    lastEventId: _lastEventId,
                    reconnectAttempt: 0,
                  ),
                );
              case 'message.delta':
                final String? chunk = event.deltaText;
                if (chunk != null && chunk.isNotEmpty) {
                  _appendAssistantDelta(chunk);
                }
                _updateState(
                  _state.copyWith(
                    connectionStatus: ConnectionStatus.streaming,
                    lastEventId: _lastEventId,
                    reconnectAttempt: 0,
                  ),
                );
              case 'turn.completed':
                sawTerminal = true;
                _completeActiveTurn();
                if (!done.isCompleted) {
                  done.complete();
                }
              case 'turn.cancelled':
                sawTerminal = true;
                _markTurnCancelled(userMessageId);
                if (!done.isCompleted) {
                  done.complete();
                }
              case 'turn.error':
                sawTerminal = true;
                _finishWithError(
                  ChatError.fromJson(event.data),
                  userMessageId: userMessageId,
                );
                if (!done.isCompleted) {
                  done.complete();
                }
              default:
                _updateState(_state.copyWith(lastEventId: _lastEventId));
            }
          },
          onError: (Object error) {
            streamError = error;
            if (!done.isCompleted) {
              done.complete();
            }
          },
          onDone: () {
            if (!done.isCompleted) {
              done.complete();
            }
          },
          cancelOnError: true,
        );
      }

      await done.future;
      await _cancelActiveSubscription();

      if (sawTerminal || _isStaleTurn(generation, turnId)) {
        return;
      }

      final Object? capturedError = streamError;
      if (capturedError is BrainTransportException &&
          capturedError.error.code == 'replay_window_expired') {
        final bool shouldContinue = await _resyncFromSnapshot(
          transport: transport,
          generation: generation,
          sessionId: sessionId,
          turnId: turnId,
          userMessageId: userMessageId,
        );
        if (!shouldContinue) {
          return;
        }
        attempt = 0;
        continue;
      }

      final BrainTransportException? transportError =
          capturedError is BrainTransportException ? capturedError : null;
      final bool retryable =
          capturedError == null ||
          (transportError != null && transportError.error.retryable);
      if (!retryable) {
        final ChatError error =
            transportError?.error ??
            const ChatError(
              code: 'provider_unavailable',
              message: 'Stream failed unexpectedly.',
              retryable: false,
            );
        _finishWithError(error, userMessageId: userMessageId);
        return;
      }

      if (attempt >= config.maxReconnectAttempts) {
        final ChatError baseError =
            transportError?.error ??
            const ChatError(
              code: 'backend_unavailable',
              message: 'Stream disconnected before completion.',
              retryable: true,
            );
        _finishWithError(
          ChatError(
            code: baseError.code,
            message:
                '${baseError.message} Reconnect failed after '
                '${config.maxReconnectAttempts} attempts.',
            retryable: true,
          ),
          userMessageId: userMessageId,
          forceOffline: true,
        );
        return;
      }

      attempt += 1;
      final Duration delay = _backoffDelay(attempt);
      _updateState(
        _state.copyWith(
          connectionStatus: ConnectionStatus.reconnecting,
          reconnectAttempt: attempt,
        ),
      );
      await _waitReconnectDelay(delay);
    }
  }

  Future<bool> _resyncFromSnapshot({
    required ChatTransport transport,
    required int generation,
    required String sessionId,
    required String turnId,
    required String userMessageId,
  }) async {
    try {
      final BrainTurnSnapshot snapshot = await transport.fetchTurnSnapshot(
        sessionId: sessionId,
        turnId: turnId,
      );
      if (_isStaleTurn(generation, turnId)) {
        return false;
      }

      _lastEventId = max(_lastEventId, snapshot.lastEventId);
      if (snapshot.assistantText.isNotEmpty) {
        _upsertAssistantText(
          snapshot.assistantText,
          isStreaming: snapshot.status == 'running',
        );
      }

      switch (snapshot.status) {
        case 'completed':
          _completeActiveTurn();
          return false;
        case 'cancelled':
          _markTurnCancelled(userMessageId);
          return false;
        case 'error':
          _finishWithError(
            snapshot.error ??
                const ChatError(
                  code: 'provider_unavailable',
                  message: 'Turn failed on the brain server.',
                  retryable: false,
                ),
            userMessageId: userMessageId,
          );
          return false;
        default:
          _updateState(
            _state.copyWith(
              connectionStatus: ConnectionStatus.streaming,
              lastEventId: _lastEventId,
              reconnectAttempt: 0,
            ),
          );
          return true;
      }
    } on BrainTransportException catch (error) {
      if (_isStaleTurn(generation, turnId)) {
        return false;
      }
      _finishWithError(
        error.error,
        userMessageId: userMessageId,
        forceOffline: error.error.code == 'backend_unavailable',
      );
      return false;
    }
  }

  Duration _backoffDelay(int attempt) {
    final int multiplier = 1 << (attempt - 1);
    final int rawMs = config.baseReconnectDelay.inMilliseconds * multiplier;
    final int cappedMs = min(rawMs, config.maxReconnectDelay.inMilliseconds);
    return Duration(milliseconds: cappedMs);
  }

  Future<void> _waitReconnectDelay(Duration delay) async {
    if (delay <= Duration.zero) {
      return;
    }
    final Completer<void> waiter = Completer<void>();
    _reconnectWaiter = waiter;
    _reconnectTimer = Timer(delay, () {
      if (!waiter.isCompleted) {
        waiter.complete();
      }
    });
    await waiter.future;
    _reconnectTimer = null;
    _reconnectWaiter = null;
  }

  void _abortReconnectWait() {
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    final Completer<void>? waiter = _reconnectWaiter;
    _reconnectWaiter = null;
    if (waiter != null && !waiter.isCompleted) {
      waiter.complete();
    }
  }

  Future<void> _cancelActiveSubscription() async {
    final StreamSubscription<BrainTurnEvent>? sub = _activeSubscription;
    _activeSubscription = null;
    if (sub != null) {
      await sub.cancel();
    }
  }

  void _completeActiveTurn() {
    final String? assistantId = _activeAssistantMessageId;
    List<ChatMessage> updated = _state.messages;
    if (assistantId != null) {
      updated = updated
          .map(
            (ChatMessage msg) => msg.id == assistantId
                ? msg.copyWith(isStreaming: false, clearErrorCode: true)
                : msg,
          )
          .toList();
    }
    _activeUserMessageId = null;
    _activeAssistantMessageId = null;
    _updateState(
      _state.copyWith(
        messages: updated,
        connectionStatus: ConnectionStatus.connected,
        isSending: false,
        lastEventId: _lastEventId,
        reconnectAttempt: 0,
        clearActiveTurnId: true,
        clearLastError: true,
      ),
    );
  }

  void _markTurnCancelled(String? userMessageId) {
    List<ChatMessage> updated = _withMessageErrorCode(
      _state.messages,
      userMessageId,
      'cancelled',
    );
    updated = _withMessageErrorCode(
      updated,
      _activeAssistantMessageId,
      'cancelled',
      stopStreaming: true,
    );
    _activeUserMessageId = null;
    _activeAssistantMessageId = null;
    _updateState(
      _state.copyWith(
        messages: updated,
        connectionStatus: ConnectionStatus.cancelled,
        isSending: false,
        lastEventId: _lastEventId,
        reconnectAttempt: 0,
        clearActiveTurnId: true,
        clearLastError: true,
      ),
    );
  }

  void _finishWithError(
    ChatError error, {
    required String? userMessageId,
    bool forceOffline = false,
  }) {
    List<ChatMessage> updated = _withMessageErrorCode(
      _state.messages,
      userMessageId,
      error.code,
    );
    updated = _withMessageErrorCode(
      updated,
      _activeAssistantMessageId,
      error.code,
      stopStreaming: true,
    );
    final bool isOffline = forceOffline || error.code == 'backend_unavailable';
    _activeUserMessageId = null;
    _activeAssistantMessageId = null;
    _updateState(
      _state.copyWith(
        messages: updated,
        connectionStatus: isOffline
            ? ConnectionStatus.offline
            : ConnectionStatus.error,
        isSending: false,
        lastEventId: _lastEventId,
        reconnectAttempt: 0,
        clearActiveTurnId: true,
        lastError: error,
      ),
    );
  }

  Future<void> _awaitGateThenFail(
    String turnId,
    String messageId,
    PendingSubmitGate gate,
  ) async {
    try {
      await gate(turnId);
    } catch (_) {
      // Never swallow an error silently: fall through to visible error state.
    }

    if (_disposed || !_state.isSending || _state.activeTurnId != turnId) {
      return;
    }

    _updateState(
      _state.copyWith(
        messages: _withMessageErrorCode(
          _state.messages,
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

  /// Cancels the active turn if one exists.
  ///
  /// Idempotent: returns `false` when no turn is currently active. Immediately
  /// isolates the cancelled turn from any late streaming or reconnect events.
  bool cancelActiveTurn() {
    final String? turnId = _state.activeTurnId;
    if (_disposed || !_state.isSending || turnId == null) {
      return false;
    }

    final String? userMsgId =
        _activeUserMessageId ??
        (_state.messages.isEmpty ? null : _state.messages.last.id);
    final String? sessionId = _sessionId;
    final ChatTransport? transport = _transport;

    _turnGeneration += 1;
    _cancelRequested = true;
    _abortReconnectWait();
    unawaited(_cancelActiveSubscription());
    _markTurnCancelled(userMsgId);

    if (transport != null && sessionId != null) {
      unawaited(_sendCancelBestEffort(transport, sessionId, turnId));
    }
    return true;
  }

  Future<void> _sendCancelBestEffort(
    ChatTransport transport,
    String sessionId,
    String turnId,
  ) async {
    try {
      await transport.cancelTurn(sessionId: sessionId, turnId: turnId);
    } catch (_) {
      // Cancel state is already isolated locally; ignore late backend errors.
    }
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
    final ConnectionStatus nextStatus;
    if (_state.isSending) {
      nextStatus = _transport != null
          ? ConnectionStatus.streaming
          : ConnectionStatus.pending;
    } else if (_transport == null) {
      nextStatus = ConnectionStatus.notConfigured;
    } else if (_state.connectionStatus == ConnectionStatus.offline) {
      nextStatus = ConnectionStatus.offline;
    } else if (_sessionId != null) {
      nextStatus = ConnectionStatus.connected;
    } else {
      nextStatus = ConnectionStatus.notConfigured;
    }
    _updateState(
      _state.copyWith(connectionStatus: nextStatus, clearLastError: true),
    );
  }

  /// Clears locally stored messages and resets history truncation metadata.
  void clearHistory() {
    if (_disposed) {
      return;
    }
    _activeUserMessageId = null;
    _activeAssistantMessageId = null;
    final ConnectionStatus nextStatus;
    if (_state.isSending) {
      nextStatus = _transport != null
          ? ConnectionStatus.streaming
          : ConnectionStatus.pending;
    } else if (_transport != null && _sessionId != null) {
      nextStatus = ConnectionStatus.connected;
    } else {
      nextStatus = ConnectionStatus.notConfigured;
    }
    _updateState(
      ChatState(
        messages: const <ChatMessage>[],
        connectionStatus: nextStatus,
        isSending: _state.isSending,
        activeTurnId: _state.activeTurnId,
        sessionId: _sessionId,
        lastEventId: _lastEventId,
        reconnectAttempt: _state.reconnectAttempt,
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
    _turnGeneration += 1;
    _cancelRequested = true;
    _abortReconnectWait();
    unawaited(_cancelActiveSubscription());
    if (ownsTransport) {
      _transport?.close();
    }
    super.dispose();
  }
}

class _HistoryUpdate {
  const _HistoryUpdate(this.messages, this.droppedCount);

  final List<ChatMessage> messages;
  final int droppedCount;
}
