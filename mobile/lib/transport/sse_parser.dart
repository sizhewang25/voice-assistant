import 'package:flutter/foundation.dart';

/// Parsed Server-Sent Events (SSE) frame.
@immutable
class SseFrame {
  const SseFrame({this.id, this.event, required this.data});

  final String? id;
  final String? event;
  final String data;

  @override
  bool operator ==(Object other) {
    return identical(this, other) ||
        (other is SseFrame &&
            other.id == id &&
            other.event == event &&
            other.data == data);
  }

  @override
  int get hashCode => Object.hash(id, event, data);
}

/// Incremental, bounded SSE parser handling arbitrary chunk boundaries.
class SseParser {
  SseParser({this.maxBufferBytes = defaultMaxBufferBytes})
    : assert(maxBufferBytes > 0);

  static const int defaultMaxBufferBytes = 256 * 1024;

  final int maxBufferBytes;
  final StringBuffer _lineBuffer = StringBuffer();
  final List<String> _dataLines = <String>[];
  String? _eventId;
  String? _eventType;
  int _bufferedChars = 0;
  bool _pendingCarriageReturn = false;

  /// Feeds the next decoded text chunk and returns any completed frames.
  List<SseFrame> addChunk(String chunk) {
    final List<SseFrame> frames = <SseFrame>[];
    int index = 0;

    if (_pendingCarriageReturn) {
      _pendingCarriageReturn = false;
      if (chunk.isNotEmpty && chunk.codeUnitAt(0) == 0x0A) {
        index = 1;
      }
    }

    while (index < chunk.length) {
      final int codeUnit = chunk.codeUnitAt(index);
      if (codeUnit == 0x0D) {
        _processLine(_consumeLine(), frames);
        if (index + 1 < chunk.length) {
          if (chunk.codeUnitAt(index + 1) == 0x0A) {
            index += 2;
          } else {
            index += 1;
          }
        } else {
          _pendingCarriageReturn = true;
          index += 1;
        }
        continue;
      }
      if (codeUnit == 0x0A) {
        _processLine(_consumeLine(), frames);
        index += 1;
        continue;
      }

      if (_lineBuffer.length + _bufferedChars >= maxBufferBytes) {
        throw const FormatException('SSE event exceeded buffer limit.');
      }
      _lineBuffer.writeCharCode(codeUnit);
      index += 1;
    }

    return frames;
  }

  /// Flushes any trailing line or pending frame when the stream ends.
  List<SseFrame> close() {
    final List<SseFrame> frames = <SseFrame>[];
    _pendingCarriageReturn = false;
    if (_lineBuffer.isNotEmpty) {
      _processLine(_consumeLine(), frames);
    }
    _dispatch(frames);
    return frames;
  }

  String _consumeLine() {
    final String line = _lineBuffer.toString();
    _lineBuffer.clear();
    return line;
  }

  void _processLine(String line, List<SseFrame> frames) {
    if (line.isEmpty) {
      _dispatch(frames);
      return;
    }
    if (line.startsWith(':')) {
      return;
    }

    final int colonIndex = line.indexOf(':');
    final String field = colonIndex == -1
        ? line
        : line.substring(0, colonIndex);
    String value = colonIndex == -1 ? '' : line.substring(colonIndex + 1);
    if (value.startsWith(' ')) {
      value = value.substring(1);
    }

    switch (field) {
      case 'id':
        _eventId = value;
      case 'event':
        _eventType = value;
      case 'data':
        final int nextBufferedChars = _bufferedChars + value.length + 1;
        if (nextBufferedChars > maxBufferBytes) {
          throw const FormatException('SSE data payload exceeded limit.');
        }
        _bufferedChars = nextBufferedChars;
        _dataLines.add(value);
      default:
        break;
    }
  }

  void _dispatch(List<SseFrame> frames) {
    if (_dataLines.isEmpty) {
      _eventId = null;
      _eventType = null;
      _bufferedChars = 0;
      return;
    }

    frames.add(
      SseFrame(id: _eventId, event: _eventType, data: _dataLines.join('\n')),
    );
    _dataLines.clear();
    _eventId = null;
    _eventType = null;
    _bufferedChars = 0;
  }
}
