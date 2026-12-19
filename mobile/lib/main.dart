import 'package:material_ui/material_ui.dart';

import 'controllers/chat_controller.dart';
import 'screens/chat_screen.dart';
import 'transport/chat_transport.dart';

const bool _brainEnabled = bool.fromEnvironment('BRAIN_ENABLED');
const String _brainBaseUrl = String.fromEnvironment('BRAIN_BASE_URL');

void main() {
  if (_brainEnabled || _brainBaseUrl.isNotEmpty) {
    final Uri baseUrl = _brainBaseUrl.isNotEmpty
        ? Uri.parse(_brainBaseUrl)
        : Uri.parse(defaultBrainBaseUrl);
    final HttpChatTransport transport = HttpChatTransport(baseUrl: baseUrl);
    final ChatController controller = ChatController(
      transport: transport,
      ownsTransport: true,
    );
    runApp(VoiceAssistantApp(controller: controller));
    return;
  }
  runApp(const VoiceAssistantApp());
}

/// Root widget for the voice-assistant Flutter client.
class VoiceAssistantApp extends StatelessWidget {
  const VoiceAssistantApp({super.key, this.controller});

  final ChatController? controller;

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Voice Assistant',
      theme: ThemeData(
        colorScheme: ColorScheme.fromSeed(seedColor: Colors.blueGrey),
      ),
      home: ChatScreen(controller: controller),
    );
  }
}
