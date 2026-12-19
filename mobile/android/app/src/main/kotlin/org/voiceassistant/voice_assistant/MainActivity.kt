package org.voiceassistant.voice_assistant

import android.Manifest
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean

class MainActivity : FlutterActivity() {
    companion object {
        private const val CHANNEL = "org.voiceassistant/audio_capture"
        private const val REQUEST_RECORD_AUDIO = 4102
        private const val SAMPLE_RATE_HZ = 16000
        private const val CHANNELS = 1
        private const val BITS_PER_SAMPLE = 16
        // 30 seconds of 16kHz mono PCM16 (~960 KB, safely under server 5 MiB cap).
        private const val MAX_PCM_BYTES = SAMPLE_RATE_HZ * CHANNELS * (BITS_PER_SAMPLE / 8) * 30
    }

    private var pendingPermissionResult: MethodChannel.Result? = null
    private var audioRecord: AudioRecord? = null
    private var recordingThread: Thread? = null
    private val isRecording = AtomicBoolean(false)
    private var pcmBuffer = ByteArrayOutputStream()
    private val bufferLock = Any()
    private val recorderLock = Any()

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, CHANNEL)
            .setMethodCallHandler { call: MethodCall, result: MethodChannel.Result ->
                when (call.method) {
                    "startRecording" -> handleStartRecording(result)
                    "stopRecording" -> handleStopRecording(result)
                    "cancelRecording" -> handleCancelRecording(result)
                    else -> result.notImplemented()
                }
            }
    }

    private fun handleStartRecording(result: MethodChannel.Result) {
        if (isRecording.get()) {
            result.error("already_recording", "Recording is already in progress.", null)
            return
        }
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            if (pendingPermissionResult != null) {
                result.error("permission_pending", "Microphone permission request is already pending.", null)
                return
            }
            pendingPermissionResult = result
            ActivityCompat.requestPermissions(
                this,
                arrayOf(Manifest.permission.RECORD_AUDIO),
                REQUEST_RECORD_AUDIO
            )
            return
        }
        startAudioRecord(result)
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_RECORD_AUDIO) {
            return
        }
        val result = pendingPermissionResult ?: return
        pendingPermissionResult = null
        if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            startAudioRecord(result)
        } else {
            result.error("permission_denied", "Microphone permission was denied.", null)
        }
    }

    private fun startAudioRecord(result: MethodChannel.Result) {
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE_HZ,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        )
        if (minBuf <= 0) {
            result.error("recorder_unavailable", "AudioRecord is not supported on this device.", null)
            return
        }
        val bufferSize = maxOf(minBuf * 2, 4096)
        val recorder = try {
            AudioRecord(
                MediaRecorder.AudioSource.MIC,
                SAMPLE_RATE_HZ,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                bufferSize
            )
        } catch (e: SecurityException) {
            result.error("permission_denied", "Microphone permission is required.", null)
            return
        } catch (e: IllegalArgumentException) {
            result.error("recorder_unavailable", "Unable to initialize AudioRecord.", null)
            return
        }

        if (recorder.state != AudioRecord.STATE_INITIALIZED) {
            recorder.release()
            result.error("recorder_unavailable", "AudioRecord failed to initialize.", null)
            return
        }

        synchronized(bufferLock) {
            pcmBuffer = ByteArrayOutputStream()
        }
        audioRecord = recorder
        isRecording.set(true)
        recorder.startRecording()

        val chunk = ByteArray(bufferSize)
        val thread = Thread {
            while (isRecording.get()) {
                val read = recorder.read(chunk, 0, chunk.size)
                if (read > 0) {
                    synchronized(bufferLock) {
                        val remaining = MAX_PCM_BYTES - pcmBuffer.size()
                        if (remaining <= 0) {
                            isRecording.set(false)
                        } else {
                            pcmBuffer.write(chunk, 0, minOf(read, remaining))
                        }
                    }
                }
            }
        }
        thread.name = "va-audio-capture"
        thread.start()
        recordingThread = thread
        result.success(null)
    }

    private fun stopInternal(): ByteArray {
        val thread: Thread?
        val recorder: AudioRecord?
        synchronized(recorderLock) {
            isRecording.set(false)
            thread = recordingThread
            recordingThread = null
            recorder = audioRecord
            audioRecord = null
        }
        try {
            recorder?.stop()
        } catch (_: IllegalStateException) {
            // Already stopped or never started cleanly.
        }
        try {
            thread?.join(1000)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        recorder?.release()
        return synchronized(bufferLock) {
            val data = pcmBuffer.toByteArray()
            pcmBuffer.reset()
            data
        }
    }

    private fun handleStopRecording(result: MethodChannel.Result) {
        val active = synchronized(recorderLock) {
            audioRecord != null || isRecording.get()
        }
        if (!active) {
            result.error("not_recording", "No active recording to stop.", null)
            return
        }
        val pcm = stopInternal()
        if (pcm.isEmpty()) {
            result.error("empty_audio", "No audio was captured.", null)
            return
        }
        result.success(encodeWav(pcm))
    }

    private fun handleCancelRecording(result: MethodChannel.Result) {
        stopInternal()
        result.success(null)
    }

    private fun encodeWav(pcm: ByteArray): ByteArray {
        val byteRate = SAMPLE_RATE_HZ * CHANNELS * (BITS_PER_SAMPLE / 8)
        val blockAlign = CHANNELS * (BITS_PER_SAMPLE / 8)
        val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
        header.put("RIFF".toByteArray(Charsets.US_ASCII))
        header.putInt(36 + pcm.size)
        header.put("WAVE".toByteArray(Charsets.US_ASCII))
        header.put("fmt ".toByteArray(Charsets.US_ASCII))
        header.putInt(16) // PCM chunk size
        header.putShort(1) // AudioFormat = PCM
        header.putShort(CHANNELS.toShort())
        header.putInt(SAMPLE_RATE_HZ)
        header.putInt(byteRate)
        header.putShort(blockAlign.toShort())
        header.putShort(BITS_PER_SAMPLE.toShort())
        header.put("data".toByteArray(Charsets.US_ASCII))
        header.putInt(pcm.size)
        val out = ByteArray(44 + pcm.size)
        System.arraycopy(header.array(), 0, out, 0, 44)
        System.arraycopy(pcm, 0, out, 44, pcm.size)
        return out
    }

    override fun onDestroy() {
        stopInternal()
        val pending = pendingPermissionResult
        pendingPermissionResult = null
        pending?.error("permission_cancelled", "Activity destroyed before permission result.", null)
        super.onDestroy()
    }
}
