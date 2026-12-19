import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/foundation.dart';

import '../models/chat_models.dart';
import 'sse_parser.dart';

/// Default loopback brain server URL reached over `adb reverse` on Android.
const String defaultBrainBaseUrl = 'http://127.0.0.1:8080';

const Set<String> _loopbackHosts = <String>{
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
};

/// Validates the brain server base URL.
///
/// Plain `http://` is permitted strictly for loopback addresses so local USB
/// debugging via `adb reverse` works without allowing remote cleartext traffic.
Uri validateBrainBaseUrl(Uri baseUrl) {
  if (baseUrl.scheme != 'http' && baseUrl.scheme != 'https') {
    throw ArgumentError('Brain base URL must use http or https.');
  }
  if (baseUrl.host.isEmpty) {
    throw ArgumentError('Brain base URL must include a host.');
  }
  if (baseUrl.userInfo.isNotEmpty) {
    throw ArgumentError('Brain base URL must not embed credentials.');
  }
  if (baseUrl.hasQuery || baseUrl.hasFragment) {
    throw ArgumentError(
      'Brain base URL must not contain query parameters or fragments.',
    );
  }
  if (baseUrl.scheme == 'http' &&
      !_loopbackHosts.contains(baseUrl.host.toLowerCase())) {
    throw ArgumentError(
      'Plain http:// is permitted only for loopback hosts; use https:// for '
      'remote hosts.',
    );
  }
  return baseUrl;
}

/// Exception thrown by [ChatTransport] with a normalized, sanitized [error].
class BrainTransportException implements Exception {
  const BrainTransportException(
    this.error, {
    this.statusCode,
    this.snapshotUrl,
  });

  final ChatError error;
  final int? statusCode;
  final String? snapshotUrl;

  @override
  String toString() =>
      'BrainTransportException(${error.code}, status=$statusCode)';
}

/// Metadata returned when creating a session on the brain server.
@immutable
class BrainSession {
  const BrainSession({
    required this.sessionId,
    required this.lastEventId,
    required this.providerConfigured,
    this.maxInputLength,
  });

  factory BrainSession.fromJson(Map<String, dynamic> json) {
    final Object? sessionId = json['session_id'];
    final Object? lastEventId = json['last_event_id'];
    if (sessionId is! String || sessionId.isEmpty) {
      throw const FormatException('Session response missing session_id.');
    }
    if (lastEventId is! int || lastEventId < 0) {
      throw const FormatException('Session response missing last_event_id.');
    }
    final Object? limits = json['limits'];
    int? maxInputLength;
    if (limits is Map<String, dynamic> && limits['max_input_length'] is int) {
      maxInputLength = limits['max_input_length'] as int;
    }
    return BrainSession(
      sessionId: sessionId,
      lastEventId: lastEventId,
      providerConfigured: json['provider_configured'] == true,
      maxInputLength: maxInputLength,
    );
  }

  final String sessionId;
  final int lastEventId;
  final bool providerConfigured;
  final int? maxInputLength;
}

/// Receipt returned from `POST /v1/sessions/{sessionId}/turns`.
@immutable
class BrainTurnReceipt {
  const BrainTurnReceipt({
    required this.sessionId,
    required this.turnId,
    required this.status,
    required this.firstAvailableEventId,
    required this.lastEventId,
    this.duplicate = false,
    this.error,
  });

  factory BrainTurnReceipt.fromJson(Map<String, dynamic> json) {
    final Object? sessionId = json['session_id'];
    final Object? turnId = json['turn_id'];
    final Object? status = json['status'];
    if (sessionId is! String || turnId is! String || status is! String) {
      throw const FormatException('Turn receipt is missing required fields.');
    }
    final Object? errorJson = json['error'];
    return BrainTurnReceipt(
      sessionId: sessionId,
      turnId: turnId,
      status: status,
      firstAvailableEventId: json['first_available_event_id'] is int
          ? json['first_available_event_id'] as int
          : 0,
      lastEventId: json['last_event_id'] is int
          ? json['last_event_id'] as int
          : 0,
      duplicate: json['duplicate'] == true,
      error: errorJson is Map<String, dynamic>
          ? ChatError.fromJson(errorJson)
          : null,
    );
  }

  final String sessionId;
  final String turnId;
  final String status;
  final int firstAvailableEventId;
  final int lastEventId;
  final bool duplicate;
  final ChatError? error;
}

/// Snapshot returned from `GET /v1/sessions/{sessionId}/turns/{turnId}`.
@immutable
class BrainTurnSnapshot {
  const BrainTurnSnapshot({
    required this.sessionId,
    required this.turnId,
    required this.status,
    required this.userText,
    required this.assistantText,
    required this.committed,
    required this.lastEventId,
    this.replayTruncated = false,
    this.error,
    this.historyTruncated = false,
    this.droppedMessageCount = 0,
  });

  factory BrainTurnSnapshot.fromJson(Map<String, dynamic> json) {
    final Object? sessionId = json['session_id'];
    final Object? turnId = json['turn_id'];
    final Object? status = json['status'];
    if (sessionId is! String || turnId is! String || status is! String) {
      throw const FormatException('Turn snapshot is missing required fields.');
    }
    final Object? errorJson = json['error'];
    return BrainTurnSnapshot(
      sessionId: sessionId,
      turnId: turnId,
      status: status,
      userText: json['user_text'] is String ? json['user_text'] as String : '',
      assistantText: json['assistant_text'] is String
          ? json['assistant_text'] as String
          : '',
      committed: json['committed'] == true,
      lastEventId: json['last_event_id'] is int
          ? json['last_event_id'] as int
          : 0,
      replayTruncated: json['replay_truncated'] == true,
      error: errorJson is Map<String, dynamic>
          ? ChatError.fromJson(errorJson)
          : null,
      historyTruncated: json['history_truncated'] == true,
      droppedMessageCount: json['dropped_message_count'] is int
          ? json['dropped_message_count'] as int
          : 0,
    );
  }

  final String sessionId;
  final String turnId;
  final String status;
  final String userText;
  final String assistantText;
  final bool committed;
  final int lastEventId;
  final bool replayTruncated;
  final ChatError? error;
  final bool historyTruncated;
  final int droppedMessageCount;
}

/// Normalized streaming event emitted by the brain server SSE endpoint.
@immutable
class BrainTurnEvent {
  const BrainTurnEvent({
    required this.sessionId,
    required this.turnId,
    required this.eventId,
    required this.type,
    required this.data,
  });

  factory BrainTurnEvent.fromSseFrame(SseFrame frame) {
    final Object? decoded = jsonDecode(frame.data);
    if (decoded is! Map<String, dynamic>) {
      throw const FormatException('SSE event payload must be a JSON object.');
    }
    final Object? sessionId = decoded['session_id'];
    final Object? turnId = decoded['turn_id'];
    final Object? eventId = decoded['event_id'];
    final Object? type = decoded['type'];
    final Object? data = decoded['data'];
    if (sessionId is! String ||
        turnId is! String ||
        eventId is! int ||
        eventId < 1 ||
        type is! String) {
      throw const FormatException('SSE event envelope is malformed.');
    }
    return BrainTurnEvent(
      sessionId: sessionId,
      turnId: turnId,
      eventId: eventId,
      type: type,
      data: data is Map<String, dynamic> ? data : const <String, dynamic>{},
    );
  }

  final String sessionId;
  final String turnId;
  final int eventId;
  final String type;
  final Map<String, dynamic> data;

  String? get deltaText =>
      data['text'] is String ? data['text'] as String : null;
}

/// Result returned from `POST /v1/stt/transcriptions`.
@immutable
class SttTranscriptionResult {
  const SttTranscriptionResult({
    required this.text,
    this.language,
    this.durationMs,
  });

  factory SttTranscriptionResult.fromJson(Map<String, dynamic> json) {
    final Object? text = json['text'];
    if (text is! String) {
      throw const FormatException('STT response missing text.');
    }
    final Object? language = json['language'];
    final Object? durationMs = json['duration_ms'];
    return SttTranscriptionResult(
      text: text,
      language: language is String ? language : null,
      durationMs: durationMs is int ? durationMs : null,
    );
  }

  final String text;
  final String? language;
  final int? durationMs;
}

/// Cooperative cancellation token for in-flight STT audio uploads.
class SttCancelToken {
  bool _cancelled = false;
  VoidCallback? _onCancel;

  bool get isCancelled => _cancelled;

  void attach(VoidCallback onCancel) {
    if (_cancelled) {
      onCancel();
      return;
    }
    _onCancel = onCancel;
  }

  void detach() {
    _onCancel = null;
  }

  void cancel() {
    if (_cancelled) {
      return;
    }
    _cancelled = true;
    final VoidCallback? callback = _onCancel;
    _onCancel = null;
    callback?.call();
  }
}

/// Optional speech-to-text upload capability exposed by the brain server.
abstract class SttTransport {
  Future<SttTranscriptionResult> transcribeAudio({
    required Uint8List audioBytes,
    String contentType = 'audio/wav',
    String? language,
    SttCancelToken? cancelToken,
  });
}

/// Abstract transport interface enabling local `HttpServer` and injected tests.
abstract class ChatTransport {
  Future<BrainSession> createSession();

  Future<BrainTurnReceipt> submitTurn({
    required String sessionId,
    required String turnId,
    required String text,
  });

  Stream<BrainTurnEvent> streamTurnEvents({
    required String sessionId,
    required String turnId,
    required int lastEventId,
  });

  Future<BrainTurnSnapshot> cancelTurn({
    required String sessionId,
    required String turnId,
  });

  Future<BrainTurnSnapshot> fetchTurnSnapshot({
    required String sessionId,
    required String turnId,
  });

  void close();
}

/// Dependency-free `dart:io` [HttpClient] implementation of [ChatTransport].
///
/// Connects only to the brain server (default `http://127.0.0.1:8080`), never
/// directly to Ollama or any model provider, and sends no provider credentials.
class HttpChatTransport implements ChatTransport, SttTransport {
  HttpChatTransport({
    Uri? baseUrl,
    this.requestTimeout = const Duration(seconds: 15),
    this.maxResponseBytes = 256 * 1024,
    HttpClient? httpClient,
  }) : baseUrl = validateBrainBaseUrl(
         baseUrl ?? Uri.parse(defaultBrainBaseUrl),
       ),
       _httpClient = httpClient ?? HttpClient() {
    _httpClient.connectionTimeout = requestTimeout;
  }

  final Uri baseUrl;
  final Duration requestTimeout;
  final int maxResponseBytes;
  final HttpClient _httpClient;

  Uri _endpoint(String path) {
    final String prefix = baseUrl.path.endsWith('/')
        ? baseUrl.path.substring(0, baseUrl.path.length - 1)
        : baseUrl.path;
    final String suffix = path.startsWith('/') ? path : '/$path';
    return baseUrl.replace(path: '$prefix$suffix');
  }

  @override
  Future<BrainSession> createSession() async {
    final Map<String, dynamic> json = await _sendJson(
      method: 'POST',
      path: '/v1/sessions',
      body: const <String, dynamic>{},
      expectedStatusCodes: const <int>{201},
    );
    return _parseOrThrow(() => BrainSession.fromJson(json));
  }

  @override
  Future<BrainTurnReceipt> submitTurn({
    required String sessionId,
    required String turnId,
    required String text,
  }) async {
    final Map<String, dynamic> json = await _sendJson(
      method: 'POST',
      path: '/v1/sessions/${Uri.encodeComponent(sessionId)}/turns',
      body: <String, dynamic>{'turn_id': turnId, 'text': text},
      expectedStatusCodes: const <int>{200, 202},
    );
    return _parseOrThrow(() => BrainTurnReceipt.fromJson(json));
  }

  @override
  Future<BrainTurnSnapshot> cancelTurn({
    required String sessionId,
    required String turnId,
  }) async {
    final Map<String, dynamic> json = await _sendJson(
      method: 'POST',
      path:
          '/v1/sessions/${Uri.encodeComponent(sessionId)}'
          '/turns/${Uri.encodeComponent(turnId)}/cancel',
      body: const <String, dynamic>{},
      expectedStatusCodes: const <int>{200},
    );
    return _parseOrThrow(() => BrainTurnSnapshot.fromJson(json));
  }

  @override
  Future<BrainTurnSnapshot> fetchTurnSnapshot({
    required String sessionId,
    required String turnId,
  }) async {
    final Map<String, dynamic> json = await _sendJson(
      method: 'GET',
      path:
          '/v1/sessions/${Uri.encodeComponent(sessionId)}'
          '/turns/${Uri.encodeComponent(turnId)}',
      expectedStatusCodes: const <int>{200},
    );
    return _parseOrThrow(() => BrainTurnSnapshot.fromJson(json));
  }

  @override
  Stream<BrainTurnEvent> streamTurnEvents({
    required String sessionId,
    required String turnId,
    required int lastEventId,
  }) {
    if (lastEventId < 0) {
      throw ArgumentError.value(
        lastEventId,
        'lastEventId',
        'Cursor must be non-negative.',
      );
    }

    final Uri uri = _endpoint(
      '/v1/sessions/${Uri.encodeComponent(sessionId)}'
      '/turns/${Uri.encodeComponent(turnId)}/events',
    );
    late StreamController<BrainTurnEvent> controller;
    HttpClientRequest? activeRequest;
    StreamSubscription<String>? activeSubscription;
    bool cancelled = false;

    void safeClose() {
      if (!controller.isClosed) {
        unawaited(controller.close());
      }
    }

    void safeError(Object error) {
      if (!cancelled && !controller.isClosed) {
        controller.addError(error);
      }
    }

    controller = StreamController<BrainTurnEvent>(
      onListen: () async {
        try {
          final HttpClientRequest request = await _httpClient
              .getUrl(uri)
              .timeout(requestTimeout);
          activeRequest = request;
          if (cancelled) {
            request.abort();
            return;
          }

          request.headers.set(HttpHeaders.acceptHeader, 'text/event-stream');
          request.headers.set(HttpHeaders.acceptEncodingHeader, 'identity');
          request.headers.set(HttpHeaders.cacheControlHeader, 'no-cache');
          request.headers.set('Last-Event-ID', '$lastEventId');

          final HttpClientResponse response = await request.close().timeout(
            requestTimeout,
          );
          if (cancelled) {
            await response.drain<void>();
            return;
          }

          if (response.statusCode != HttpStatus.ok) {
            final String errorBody = await _readBoundedBody(response);
            throw _buildHttpException(response.statusCode, errorBody);
          }

          final SseParser parser = SseParser(maxBufferBytes: maxResponseBytes);
          activeSubscription = response
              .transform(utf8.decoder)
              .listen(
                (String chunk) {
                  if (cancelled) {
                    return;
                  }
                  try {
                    final List<SseFrame> frames = parser.addChunk(chunk);
                    for (final SseFrame frame in frames) {
                      if (cancelled || controller.isClosed) {
                        return;
                      }
                      controller.add(BrainTurnEvent.fromSseFrame(frame));
                    }
                  } on FormatException {
                    safeError(
                      const BrainTransportException(
                        ChatError(
                          code: 'invalid_stream',
                          message:
                              'Received malformed stream data from server.',
                          retryable: true,
                        ),
                      ),
                    );
                    safeClose();
                  }
                },
                onError: (Object error) {
                  if (cancelled) {
                    return;
                  }
                  safeError(_mapTransportError(error));
                  safeClose();
                },
                onDone: () {
                  if (cancelled) {
                    return;
                  }
                  try {
                    final List<SseFrame> trailing = parser.close();
                    for (final SseFrame frame in trailing) {
                      if (cancelled || controller.isClosed) {
                        return;
                      }
                      controller.add(BrainTurnEvent.fromSseFrame(frame));
                    }
                  } on FormatException {
                    safeError(
                      const BrainTransportException(
                        ChatError(
                          code: 'invalid_stream',
                          message:
                              'Received malformed stream data from server.',
                          retryable: true,
                        ),
                      ),
                    );
                  }
                  safeClose();
                },
                cancelOnError: true,
              );
        } on BrainTransportException catch (error) {
          safeError(error);
          safeClose();
        } catch (error) {
          safeError(_mapTransportError(error));
          safeClose();
        }
      },
      onCancel: () async {
        cancelled = true;
        final StreamSubscription<String>? sub = activeSubscription;
        activeSubscription = null;
        if (sub != null) {
          await sub.cancel();
        }
        final HttpClientRequest? req = activeRequest;
        activeRequest = null;
        if (req != null) {
          req.abort();
        }
      },
    );

    return controller.stream;
  }

  Future<Map<String, dynamic>> _sendJson({
    required String method,
    required String path,
    Map<String, dynamic>? body,
    required Set<int> expectedStatusCodes,
  }) async {
    final Uri uri = _endpoint(path);
    try {
      final HttpClientRequest request = await _httpClient
          .openUrl(method, uri)
          .timeout(requestTimeout);
      request.headers.set(HttpHeaders.acceptHeader, 'application/json');
      if (body != null) {
        final List<int> bytes = utf8.encode(jsonEncode(body));
        request.headers.contentType = ContentType.json;
        request.contentLength = bytes.length;
        request.add(bytes);
      }

      final HttpClientResponse response = await request.close().timeout(
        requestTimeout,
      );
      final String text = await _readBoundedBody(response);

      if (!expectedStatusCodes.contains(response.statusCode)) {
        throw _buildHttpException(response.statusCode, text);
      }

      final Object? decoded = jsonDecode(text);
      if (decoded is! Map<String, dynamic>) {
        throw const BrainTransportException(
          ChatError(
            code: 'invalid_response',
            message: 'Brain server returned an unexpected response shape.',
            retryable: false,
          ),
        );
      }
      return decoded;
    } on BrainTransportException {
      rethrow;
    } on FormatException {
      throw const BrainTransportException(
        ChatError(
          code: 'invalid_response',
          message: 'Brain server returned invalid JSON.',
          retryable: false,
        ),
      );
    } catch (error) {
      throw _mapTransportError(error);
    }
  }

  Future<String> _readBoundedBody(HttpClientResponse response) async {
    final BytesBuilder builder = BytesBuilder(copy: false);
    await for (final List<int> chunk in response.timeout(requestTimeout)) {
      if (builder.length + chunk.length > maxResponseBytes) {
        throw const BrainTransportException(
          ChatError(
            code: 'invalid_response',
            message: 'Brain server response exceeded the size limit.',
            retryable: false,
          ),
        );
      }
      builder.add(chunk);
    }
    return utf8.decode(builder.takeBytes(), allowMalformed: true);
  }

  BrainTransportException _buildHttpException(int statusCode, String body) {
    String? snapshotUrl;
    if (body.trim().isNotEmpty) {
      try {
        final Object? decoded = jsonDecode(body);
        if (decoded is Map<String, dynamic>) {
          if (decoded['snapshot_url'] is String) {
            snapshotUrl = decoded['snapshot_url'] as String;
          }
          final ChatError error = ChatError.fromJson(
            decoded,
            fallbackCode: statusCode == HttpStatus.gone
                ? 'replay_window_expired'
                : 'provider_unavailable',
            fallbackMessage: 'Brain server returned HTTP $statusCode.',
            fallbackRetryable: statusCode >= 500 || statusCode == 429,
          );
          return BrainTransportException(
            error,
            statusCode: statusCode,
            snapshotUrl: snapshotUrl,
          );
        }
      } on FormatException {
        // Fall through to generic sanitized HTTP error below.
      }
    }

    return BrainTransportException(
      ChatError(
        code: statusCode == HttpStatus.gone
            ? 'replay_window_expired'
            : 'provider_unavailable',
        message: 'Brain server returned HTTP $statusCode.',
        retryable: statusCode >= 500 || statusCode == 429,
      ),
      statusCode: statusCode,
    );
  }

  BrainTransportException _mapTransportError(Object error) {
    if (error is BrainTransportException) {
      return error;
    }
    if (error is TimeoutException) {
      return const BrainTransportException(
        ChatError(
          code: 'backend_unavailable',
          message: 'Timed out connecting to the local brain server.',
          retryable: true,
        ),
      );
    }
    if (error is SocketException ||
        error is HttpException ||
        error is HandshakeException) {
      return const BrainTransportException(
        ChatError(
          code: 'backend_unavailable',
          message: 'Local brain server is unavailable.',
          retryable: true,
        ),
      );
    }
    return const BrainTransportException(
      ChatError(
        code: 'internal_error',
        message: 'Unexpected transport error occurred.',
        retryable: false,
      ),
    );
  }

  T _parseOrThrow<T>(T Function() parse) {
    try {
      return parse();
    } on FormatException {
      throw const BrainTransportException(
        ChatError(
          code: 'invalid_response',
          message: 'Brain server returned an unexpected response shape.',
          retryable: false,
        ),
      );
    }
  }

  static const int maxAudioUploadBytes = 5 * 1024 * 1024;

  @override
  Future<SttTranscriptionResult> transcribeAudio({
    required Uint8List audioBytes,
    String contentType = 'audio/wav',
    String? language,
    SttCancelToken? cancelToken,
  }) async {
    if (cancelToken?.isCancelled == true) {
      throw const BrainTransportException(
        ChatError(
          code: 'turn_cancelled',
          message: 'Audio upload was cancelled.',
          retryable: false,
        ),
      );
    }
    if (audioBytes.isEmpty) {
      throw const BrainTransportException(
        ChatError(
          code: 'empty_audio',
          message: 'No audio was captured to transcribe.',
          retryable: false,
        ),
      );
    }
    if (audioBytes.length > maxAudioUploadBytes) {
      throw const BrainTransportException(
        ChatError(
          code: 'payload_too_large',
          message: 'Audio recording exceeds the maximum upload size.',
          retryable: false,
        ),
      );
    }
    Uri uri = _endpoint('/v1/stt/transcriptions');
    if (language != null && language.trim().isNotEmpty) {
      uri = uri.replace(
        queryParameters: <String, String>{'language': language.trim()},
      );
    }
    HttpClientRequest? activeRequest;
    try {
      final HttpClientRequest request = await _httpClient
          .postUrl(uri)
          .timeout(const Duration(seconds: 25));
      activeRequest = request;
      cancelToken?.attach(() {
        request.abort();
      });
      if (cancelToken?.isCancelled == true) {
        request.abort();
        throw const BrainTransportException(
          ChatError(
            code: 'turn_cancelled',
            message: 'Audio upload was cancelled.',
            retryable: false,
          ),
        );
      }
      request.followRedirects = false;
      request.headers.set(HttpHeaders.acceptHeader, 'application/json');
      request.headers.set(HttpHeaders.contentTypeHeader, contentType);
      request.headers.set(
        HttpHeaders.contentLengthHeader,
        audioBytes.length.toString(),
      );
      request.add(audioBytes);
      final HttpClientResponse response = await request.close().timeout(
        const Duration(seconds: 25),
      );
      final String bodyText = await _readBoundedBody(response);
      if (response.statusCode != 200) {
        throw _buildHttpException(response.statusCode, bodyText);
      }
      final Object? decoded = jsonDecode(bodyText);
      if (decoded is! Map<String, dynamic>) {
        throw const FormatException('Expected JSON object from STT endpoint.');
      }
      final SttTranscriptionResult result = _parseOrThrow(
        () => SttTranscriptionResult.fromJson(decoded),
      );
      return result;
    } on FormatException {
      throw const BrainTransportException(
        ChatError(
          code: 'invalid_response',
          message: 'STT endpoint returned an unexpected response.',
          retryable: false,
        ),
      );
    } catch (error) {
      if (cancelToken?.isCancelled == true) {
        throw const BrainTransportException(
          ChatError(
            code: 'turn_cancelled',
            message: 'Audio upload was cancelled.',
            retryable: false,
          ),
        );
      }
      throw _mapTransportError(error);
    } finally {
      cancelToken?.detach();
      activeRequest = null;
      assert(activeRequest == null);
    }
  }

  @override
  void close() {
    _httpClient.close(force: true);
  }
}
