import 'package:material_ui/material_ui.dart';

import 'controllers/chat_controller.dart';
import 'screens/chat_screen.dart';

void main() {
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
