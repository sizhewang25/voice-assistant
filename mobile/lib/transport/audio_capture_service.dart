import 'package:flutter/services.dart';

/// Normalized error raised by [AudioCaptureService].
class AudioCaptureException implements Exception {
  const AudioCaptureException(this.code, this.message);

  final String code;
  final String message;

  @override
  String toString() => 'AudioCaptureException($code): $message';
}

/// Injectable microphone capture interface (16 kHz mono PCM16 WAV on Android).
abstract class AudioCaptureService {
  Future<void> startRecording();

  Future<Uint8List> stopRecording();

  Future<void> cancelRecording();
}

/// Platform MethodChannel implementation backed by native Android AudioRecord.
class MethodChannelAudioCaptureService implements AudioCaptureService {
  MethodChannelAudioCaptureService({MethodChannel? channel})
    : _channel = channel ?? const MethodChannel(_channelName);

  static const String _channelName = 'org.voiceassistant/audio_capture';
  final MethodChannel _channel;

  @override
  Future<void> startRecording() async {
    try {
      await _channel.invokeMethod<void>('startRecording');
    } on PlatformException catch (error) {
      throw AudioCaptureException(
        error.code,
        error.message ?? 'Unable to start microphone recording.',
      );
    } on MissingPluginException {
      throw const AudioCaptureException(
        'unsupported_platform',
        'Microphone recording is not available on this platform yet.',
      );
    }
  }

  @override
  Future<Uint8List> stopRecording() async {
    try {
      final Uint8List? bytes = await _channel.invokeMethod<Uint8List>(
        'stopRecording',
      );
      if (bytes == null || bytes.isEmpty) {
        throw const AudioCaptureException(
          'empty_audio',
          'No audio was captured.',
        );
      }
      return bytes;
    } on PlatformException catch (error) {
      throw AudioCaptureException(
        error.code,
        error.message ?? 'Unable to stop microphone recording.',
      );
    } on MissingPluginException {
      throw const AudioCaptureException(
        'unsupported_platform',
        'Microphone recording is not available on this platform yet.',
      );
    }
  }

  @override
  Future<void> cancelRecording() async {
    try {
      await _channel.invokeMethod<void>('cancelRecording');
    } on PlatformException {
      // Best-effort cleanup.
    } on MissingPluginException {
      // No-op when unsupported.
    }
  }
}
