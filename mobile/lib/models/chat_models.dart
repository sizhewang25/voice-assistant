import 'package:flutter/foundation.dart';

/// Role of a message stored in local chat state.
///
/// Only [user] exists in this offline slice because no model provider or
/// assistant reply generation is implemented yet.
enum ChatRole { user }

/// Honest connection/request state for the local chat client.
///
/// There is intentionally no `connected` or `streaming` state in this slice.
enum ConnectionStatus { notConfigured, pending, cancelled, error }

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
    this.errorCode,
  });

  final String id;
  final ChatRole role;
  final String text;
  final DateTime createdAt;
  final bool isLocalOnly;
  final String? errorCode;

  ChatMessage copyWith({
    String? id,
    ChatRole? role,
    String? text,
    DateTime? createdAt,
    bool? isLocalOnly,
    String? errorCode,
    bool clearErrorCode = false,
  }) {
    return ChatMessage(
      id: id ?? this.id,
      role: role ?? this.role,
      text: text ?? this.text,
      createdAt: createdAt ?? this.createdAt,
      isLocalOnly: isLocalOnly ?? this.isLocalOnly,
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
            other.errorCode == errorCode);
  }

  @override
  int get hashCode =>
      Object.hash(id, role, text, createdAt, isLocalOnly, errorCode);
}

/// Immutable snapshot of the chat screen state.
@immutable
class ChatState {
  ChatState({
    required List<ChatMessage> messages,
    required this.connectionStatus,
    this.isSending = false,
    this.historyTruncated = false,
    this.droppedMessageCount = 0,
    this.activeTurnId,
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
  final bool historyTruncated;
  final int droppedMessageCount;
  final String? activeTurnId;
  final ChatError? lastError;
  final String? inputError;

  ChatState copyWith({
    List<ChatMessage>? messages,
    ConnectionStatus? connectionStatus,
    bool? isSending,
    bool? historyTruncated,
    int? droppedMessageCount,
    String? activeTurnId,
    bool clearActiveTurnId = false,
    ChatError? lastError,
    bool clearLastError = false,
    String? inputError,
    bool clearInputError = false,
  }) {
    return ChatState(
      messages: messages ?? this.messages,
      connectionStatus: connectionStatus ?? this.connectionStatus,
      isSending: isSending ?? this.isSending,
      historyTruncated: historyTruncated ?? this.historyTruncated,
      droppedMessageCount: droppedMessageCount ?? this.droppedMessageCount,
      activeTurnId: clearActiveTurnId
          ? null
          : (activeTurnId ?? this.activeTurnId),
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
            other.historyTruncated == historyTruncated &&
            other.droppedMessageCount == droppedMessageCount &&
            other.activeTurnId == activeTurnId &&
            other.lastError == lastError &&
            other.inputError == inputError);
  }

  @override
  int get hashCode => Object.hash(
    Object.hashAll(messages),
    connectionStatus,
    isSending,
    historyTruncated,
    droppedMessageCount,
    activeTurnId,
    lastError,
    inputError,
  );
}
