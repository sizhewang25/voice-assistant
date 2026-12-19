import 'package:flutter/foundation.dart';

/// Role of a message stored in chat state.
enum ChatRole { user, assistant }

/// Honest connection and request lifecycle state for the chat client.
enum ConnectionStatus {
  notConfigured,
  connecting,
  connected,
  streaming,
  reconnecting,
  cancelling,
  pending,
  cancelled,
  offline,
  error,
}

/// Immutable error value displayed visibly in the UI.
@immutable
class ChatError {
  const ChatError({
    required this.code,
    required this.message,
    required this.retryable,
  });

  /// Canonical unconfigured-provider error matching `docs/protocol.md`.
  static const ChatError modelProviderNotConfigured = ChatError(
    code: 'auth_not_configured',
    message:
        'Model provider not configured. Message was stored locally only; '
        'no backend request was sent and no assistant reply was generated.',
    retryable: false,
  );

  /// Parses a normalized error envelope returned by the brain server.
  factory ChatError.fromJson(
    Map<String, dynamic> json, {
    String fallbackCode = 'internal_error',
    String fallbackMessage = 'Request failed with an unexpected error.',
    bool fallbackRetryable = false,
  }) {
    final Object? nested = json['error'];
    final Map<String, dynamic> map = nested is Map<String, dynamic>
        ? nested
        : json;
    final String code =
        map['code'] is String && (map['code'] as String).isNotEmpty
        ? map['code'] as String
        : fallbackCode;
    final String message =
        map['message'] is String && (map['message'] as String).isNotEmpty
        ? map['message'] as String
        : fallbackMessage;
    final bool retryable = map['retryable'] is bool
        ? map['retryable'] as bool
        : fallbackRetryable;
    return ChatError(code: code, message: message, retryable: retryable);
  }

  final String code;
  final String message;
  final bool retryable;

  @override
  bool operator ==(Object other) {
    return identical(this, other) ||
        (other is ChatError &&
            other.code == code &&
            other.message == message &&
            other.retryable == retryable);
  }

  @override
  int get hashCode => Object.hash(code, message, retryable);
}

/// Immutable message item stored in bounded local history.
@immutable
class ChatMessage {
  const ChatMessage({
    required this.id,
    required this.role,
    required this.text,
    required this.createdAt,
    this.isLocalOnly = true,
    this.isStreaming = false,
    this.errorCode,
  });

  final String id;
  final ChatRole role;
  final String text;
  final DateTime createdAt;
  final bool isLocalOnly;
  final bool isStreaming;
  final String? errorCode;

  ChatMessage copyWith({
    String? id,
    ChatRole? role,
    String? text,
    DateTime? createdAt,
    bool? isLocalOnly,
    bool? isStreaming,
    String? errorCode,
    bool clearErrorCode = false,
  }) {
    return ChatMessage(
      id: id ?? this.id,
      role: role ?? this.role,
      text: text ?? this.text,
      createdAt: createdAt ?? this.createdAt,
      isLocalOnly: isLocalOnly ?? this.isLocalOnly,
      isStreaming: isStreaming ?? this.isStreaming,
      errorCode: clearErrorCode ? null : (errorCode ?? this.errorCode),
    );
  }

  @override
  bool operator ==(Object other) {
    return identical(this, other) ||
        (other is ChatMessage &&
            other.id == id &&
            other.role == role &&
            other.text == text &&
            other.createdAt == createdAt &&
            other.isLocalOnly == isLocalOnly &&
            other.isStreaming == isStreaming &&
            other.errorCode == errorCode);
  }

  @override
  int get hashCode => Object.hash(
    id,
    role,
    text,
    createdAt,
    isLocalOnly,
    isStreaming,
    errorCode,
  );
}

/// Immutable snapshot of the chat screen state.
@immutable
class ChatState {
  ChatState({
    required List<ChatMessage> messages,
    required this.connectionStatus,
    this.isSending = false,
    this.isCancelling = false,
    this.historyTruncated = false,
    this.droppedMessageCount = 0,
    this.activeTurnId,
    this.sessionId,
    this.lastEventId = 0,
    this.reconnectAttempt = 0,
    this.lastError,
    this.inputError,
  }) : messages = List<ChatMessage>.unmodifiable(messages);

  factory ChatState.initial() {
    return ChatState(
      messages: const <ChatMessage>[],
      connectionStatus: ConnectionStatus.notConfigured,
    );
  }

  final List<ChatMessage> messages;
  final ConnectionStatus connectionStatus;
  final bool isSending;
  final bool isCancelling;
  final bool historyTruncated;
  final int droppedMessageCount;
  final String? activeTurnId;
  final String? sessionId;
  final int lastEventId;
  final int reconnectAttempt;
  final ChatError? lastError;
  final String? inputError;

  ChatState copyWith({
    List<ChatMessage>? messages,
    ConnectionStatus? connectionStatus,
    bool? isSending,
    bool? isCancelling,
    bool? historyTruncated,
    int? droppedMessageCount,
    String? activeTurnId,
    bool clearActiveTurnId = false,
    String? sessionId,
    bool clearSessionId = false,
    int? lastEventId,
    int? reconnectAttempt,
    ChatError? lastError,
    bool clearLastError = false,
    String? inputError,
    bool clearInputError = false,
  }) {
    return ChatState(
      messages: messages ?? this.messages,
      connectionStatus: connectionStatus ?? this.connectionStatus,
      isSending: isSending ?? this.isSending,
      isCancelling: isCancelling ?? this.isCancelling,
      historyTruncated: historyTruncated ?? this.historyTruncated,
      droppedMessageCount: droppedMessageCount ?? this.droppedMessageCount,
      activeTurnId: clearActiveTurnId
          ? null
          : (activeTurnId ?? this.activeTurnId),
      sessionId: clearSessionId ? null : (sessionId ?? this.sessionId),
      lastEventId: lastEventId ?? this.lastEventId,
      reconnectAttempt: reconnectAttempt ?? this.reconnectAttempt,
      lastError: clearLastError ? null : (lastError ?? this.lastError),
      inputError: clearInputError ? null : (inputError ?? this.inputError),
    );
  }

  @override
  bool operator ==(Object other) {
    return identical(this, other) ||
        (other is ChatState &&
            listEquals(other.messages, messages) &&
            other.connectionStatus == connectionStatus &&
            other.isSending == isSending &&
            other.isCancelling == isCancelling &&
            other.historyTruncated == historyTruncated &&
            other.droppedMessageCount == droppedMessageCount &&
            other.activeTurnId == activeTurnId &&
            other.sessionId == sessionId &&
            other.lastEventId == lastEventId &&
            other.reconnectAttempt == reconnectAttempt &&
            other.lastError == lastError &&
            other.inputError == inputError);
  }

  @override
  int get hashCode => Object.hash(
    Object.hashAll(messages),
    connectionStatus,
    isSending,
    isCancelling,
    historyTruncated,
    droppedMessageCount,
    activeTurnId,
    sessionId,
    lastEventId,
    reconnectAttempt,
    lastError,
    inputError,
  );
}
